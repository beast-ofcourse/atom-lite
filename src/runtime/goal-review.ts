import { createHash } from "node:crypto";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { GoalCriterion, GoalReviewVerdict, GoalState } from "./goal.js";

export interface GoalCriterionVerdict {
  id?: string;
  criterion: string;
  met: boolean;
  evidence: string;
}

export interface GoalFinding {
  severity: "P0" | "P1" | "P2" | "P3";
  file?: string;
  line?: number;
  issue: string;
  fix?: string;
}

export interface ValidatedGoalVerdict {
  verdict: GoalReviewVerdict;
  criteria: GoalCriterionVerdict[];
  findings: GoalFinding[];
  summary: string;
  reason?: string;
}

export interface GoalCheckResult {
  criterionId: string;
  criterionText: string;
  command: string;
  passed: boolean;
  exitCode: number | null;
  durationMs: number;
  outputTail: string;
  timedOut?: boolean;
}

export interface GoalReviewPacket {
  statement: string;
  criteria: string[];
  criteriaItems?: Array<{
    id: string;
    text: string;
    check?: string;
    status?: string;
  }>;
  constraints?: string;
  finalClaim: string;
  criteriaEvidence?: Record<string, string>;
  changeEvidence: string;
  baseHead?: string;
  currentHead?: string;
  checkResults?: GoalCheckResult[];
  previousFindings?: GoalFinding[];
  round?: number;
}

export type GoalReviewerSpawner = (
  packet: GoalReviewPacket,
  signal: AbortSignal,
) => Promise<string>;

const VERDICTS: ReadonlySet<GoalReviewVerdict> = new Set([
  "PROMISE-DONE",
  "NOT-YET",
  "INCONCLUSIVE",
]);

const SEVERITIES = new Set(["P0", "P1", "P2", "P3"]);
const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
const MAX_CHECK_OUTPUT_BYTES = 16_384;
const CHECK_TAIL_CHARS = 4_000;

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function trimmedOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function buildGoalReviewPacket(input: {
  goal: GoalState;
  finalClaim: string;
  changeEvidence: string;
  criteriaEvidence?: Record<string, string>;
  currentHead?: string;
  checkResults?: GoalCheckResult[];
  previousFindings?: GoalFinding[];
  round?: number;
}): GoalReviewPacket {
  const criteriaItems =
    Array.isArray(input.goal.items) && input.goal.items.length > 0
      ? input.goal.items.map((item) => ({
          id: item.id,
          text: item.text,
          ...(item.check ? { check: item.check.command } : {}),
          status: item.status,
        }))
      : undefined;

  return {
    statement: input.goal.statement,
    criteria: [...input.goal.criteria],
    ...(criteriaItems ? { criteriaItems } : {}),
    ...(input.goal.constraints ? { constraints: input.goal.constraints } : {}),
    finalClaim: input.finalClaim,
    ...(input.criteriaEvidence && Object.keys(input.criteriaEvidence).length > 0
      ? { criteriaEvidence: { ...input.criteriaEvidence } }
      : {}),
    changeEvidence: input.changeEvidence,
    ...(input.goal.baseHead ? { baseHead: input.goal.baseHead } : {}),
    ...(input.currentHead ? { currentHead: input.currentHead } : {}),
    ...(input.checkResults && input.checkResults.length > 0
      ? { checkResults: input.checkResults.map((c) => ({ ...c })) }
      : {}),
    ...(input.previousFindings && input.previousFindings.length > 0
      ? { previousFindings: input.previousFindings.map((f) => ({ ...f })) }
      : {}),
    ...(input.round !== undefined ? { round: input.round } : {}),
  };
}

function runGitAsync(
  workspace: string,
  args: string[],
  signal?: AbortSignal,
  timeoutMs = 5000,
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, stdout: "" });
      return;
    }
    execFile(
      "git",
      ["-C", workspace, ...args],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        signal,
      },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, stdout: "" });
          return;
        }
        resolve({ ok: true, stdout: typeof stdout === "string" ? stdout : "" });
      },
    );
  });
}

/** Capture current git HEAD commit SHA asynchronously (undefined outside git). */
export async function captureGitHeadAsync(
  workspace: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const res = await runGitAsync(workspace, ["rev-parse", "HEAD"], signal);
  const sha = res.ok ? res.stdout.trim() : "";
  return sha || undefined;
}

/** Non-blocking workspace change evidence for the reviewer packet, including commits since baseHead and bounded unified diff hunks. */
export async function collectChangeEvidenceAsync(
  workspace: string,
  changedPaths: readonly string[],
  opts?: { baseHead?: string; signal?: AbortSignal },
): Promise<{ changeEvidence: string; currentHead?: string }> {
  const signal = opts?.signal;
  const probe = await runGitAsync(
    workspace,
    ["rev-parse", "--is-inside-work-tree"],
    signal,
  );
  const isGit = probe.ok && probe.stdout.includes("true");
  if (!isGit) {
    return {
      changeEvidence:
        changedPaths.length > 0
          ? `Changed paths this turn:\n${[...changedPaths].sort().join("\n")}`
          : "(no change evidence available)",
    };
  }

  const headRes = await runGitAsync(workspace, ["rev-parse", "HEAD"], signal);
  const currentHead = headRes.ok
    ? headRes.stdout.trim() || undefined
    : undefined;
  const diffBase =
    opts?.baseHead && currentHead && opts.baseHead !== currentHead
      ? opts.baseHead
      : "HEAD";

  const [statusRes, logRes, diffStatRes, diffHunksRes] = await Promise.all([
    runGitAsync(workspace, ["status", "--porcelain"], signal),
    opts?.baseHead && currentHead && opts.baseHead !== currentHead
      ? runGitAsync(
          workspace,
          ["log", "--oneline", "-n", "25", `${opts.baseHead}..HEAD`],
          signal,
        )
      : Promise.resolve({ ok: false, stdout: "" }),
    runGitAsync(workspace, ["diff", "--stat", diffBase], signal),
    runGitAsync(workspace, ["diff", "--no-color", "-U3", diffBase], signal),
  ]);

  const parts: string[] = [];
  if (currentHead) {
    parts.push(
      opts?.baseHead && opts.baseHead !== currentHead
        ? `git HEAD: ${currentHead} (base: ${opts.baseHead})`
        : `git HEAD: ${currentHead}`,
    );
  }
  if (logRes.ok && logRes.stdout.trim()) {
    parts.push(
      `Commits since goal start (${opts?.baseHead}..HEAD):\n${logRes.stdout.trim().slice(0, 8_000)}`,
    );
  }
  if (statusRes.ok && statusRes.stdout.trim()) {
    parts.push(
      `git status --porcelain:\n${statusRes.stdout.trim().slice(0, 12_000)}`,
    );
  }
  if (diffStatRes.ok && diffStatRes.stdout.trim()) {
    parts.push(
      `git diff --stat ${diffBase}:\n${diffStatRes.stdout.trim().slice(0, 12_000)}`,
    );
  }
  if (diffHunksRes.ok && diffHunksRes.stdout.trim()) {
    const rawDiff = diffHunksRes.stdout.trim();
    const capped =
      rawDiff.length > 24_000
        ? `${rawDiff.slice(0, 24_000)}\n... (diff truncated at 24000 chars; inspect full diff with git diff)`
        : rawDiff;
    parts.push(`git diff ${diffBase}:\n${capped}`);
  }
  if (parts.length > 0) {
    return { changeEvidence: parts.join("\n\n"), currentHead };
  }
  return {
    changeEvidence:
      changedPaths.length > 0
        ? `Changed paths this turn:\n${[...changedPaths].sort().join("\n")}`
        : "(no change evidence available)",
    currentHead,
  };
}

/** Synchronous compatibility helper; prefer `collectChangeEvidenceAsync` on daemon paths. */
export function collectChangeEvidence(
  workspace: string,
  changedPaths: string[],
  baseHead?: string,
): string {
  try {
    const run = (args: string[]) =>
      spawnSync("git", ["-C", workspace, ...args], {
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 1_000_000,
      });
    const status = run(["status", "--porcelain"]);
    if (status.status === 0) {
      const head = run(["rev-parse", "HEAD"]);
      const currentHead = head.status === 0 ? head.stdout?.trim() : "";
      const diffBase =
        baseHead && currentHead && baseHead !== currentHead ? baseHead : "HEAD";
      const parts: string[] = [];
      if (currentHead) {
        parts.push(
          baseHead && baseHead !== currentHead
            ? `git HEAD: ${currentHead} (base: ${baseHead})`
            : `git HEAD: ${currentHead}`,
        );
      }
      if (baseHead && currentHead && baseHead !== currentHead) {
        const log = run(["log", "--oneline", "-n", "25", `${baseHead}..HEAD`]);
        if (log.status === 0 && log.stdout?.trim()) {
          parts.push(
            `Commits since goal start:\n${log.stdout.trim().slice(0, 8_000)}`,
          );
        }
      }
      if (status.stdout?.trim()) {
        parts.push(
          `git status --porcelain:\n${status.stdout.trim().slice(0, 20_000)}`,
        );
      }
      const diffstat = run(["diff", "--stat", diffBase]);
      if (diffstat.status === 0 && diffstat.stdout?.trim()) {
        parts.push(
          `git diff --stat ${diffBase}:\n${diffstat.stdout.trim().slice(0, 20_000)}`,
        );
      }
      if (parts.length > 0) return parts.join("\n\n");
    }
  } catch {
    // Non-git or unavailable git: fall back to changed paths below.
  }
  return changedPaths.length > 0
    ? `Changed paths this turn:\n${[...changedPaths].sort().join("\n")}`
    : "(no change evidence available)";
}

/** Execute one deterministic Tier-1 command check with bounded output and process-group abort cleanup. */
function runSingleCommandCheck(
  workspace: string,
  command: string,
  timeoutMs: number,
  signal: AbortSignal,
  shellPath?: string,
): Promise<{
  exitCode: number | null;
  outputTail: string;
  durationMs: number;
  timedOut: boolean;
}> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("USER_CANCELLED"));
      return;
    }
    const startedAt = Date.now();
    const isWin = process.platform === "win32";
    const shell =
      shellPath || (isWin ? process.env.ComSpec || "cmd.exe" : "/bin/sh");
    const args = isWin ? ["/d", "/s", "/c", command] : ["-lc", command];

    const child = spawn(shell, args, {
      cwd: workspace,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !isWin,
      env: process.env,
    });

    const chunks: Buffer[] = [];
    let bufferedBytes = 0;
    const appendChunk = (chunk: Buffer): void => {
      chunks.push(chunk);
      bufferedBytes += chunk.length;
      while (bufferedBytes > MAX_CHECK_OUTPUT_BYTES && chunks.length > 1) {
        const dropped = chunks.shift()!;
        bufferedBytes -= dropped.length;
      }
    };
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);

    let timedOut = false;
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;
    let hardDeadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const sendTreeSignal = (sig: NodeJS.Signals): void => {
      if (!child.pid) return;
      if (isWin) {
        if (sig === "SIGKILL") {
          spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
            stdio: "ignore",
          });
        } else {
          try {
            child.kill(sig);
          } catch {
            // ignore
          }
        }
        return;
      }
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      }
    };

    const killChildWithEscalation = (forceResolveOnDeadline: boolean): void => {
      sendTreeSignal("SIGTERM");
      if (killEscalationTimer) return;
      killEscalationTimer = setTimeout(() => {
        sendTreeSignal("SIGKILL");
        if (forceResolveOnDeadline) {
          hardDeadlineTimer = setTimeout(() => {
            finish(null, "check timed out and force-killed");
          }, 500);
          hardDeadlineTimer.unref?.();
        }
      }, 1_000);
      killEscalationTimer.unref?.();
    };

    const clearTimers = (): void => {
      clearTimeout(timer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = undefined;
      }
      if (hardDeadlineTimer) {
        clearTimeout(hardDeadlineTimer);
        hardDeadlineTimer = undefined;
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChildWithEscalation(true);
    }, timeoutMs);
    timer.unref?.();

    const onAbort = (): void => {
      killChildWithEscalation(false);
      if (!settled) {
        settled = true;
        clearTimers();
        reject(new Error("USER_CANCELLED"));
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const finish = (exitCode: number | null, errText?: string): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      signal.removeEventListener("abort", onAbort);
      const rawOutput =
        Buffer.concat(chunks).toString("utf8") +
        (errText ? `\n${errText}` : "");
      const trimmed = rawOutput.trim();
      const outputTail =
        trimmed.length > CHECK_TAIL_CHARS
          ? `…${trimmed.slice(-CHECK_TAIL_CHARS)}`
          : trimmed;
      resolve({
        exitCode,
        outputTail,
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    };

    child.on("error", (err) => {
      finish(null, err.message);
    });
    child.on("close", (code) => {
      finish(code);
    });
  });
}

export interface RunGoalChecksOptions {
  workspace: string;
  items: readonly GoalCriterion[];
  signal: AbortSignal;
  defaultTimeoutMs?: number;
  shellPath?: string;
  onCriterionStart?: (item: GoalCriterion) => void;
  onCriterionResult?: (item: GoalCriterion, result: GoalCheckResult) => void;
}

/**
 * Tier-1 deterministic verification runner.
 * Runs every criterion that defines an executable `check.command` sequentially
 * so workspace tests/builds never contend on locks, streaming per-criterion
 * updates live.
 */
export async function runGoalChecks(options: RunGoalChecksOptions): Promise<{
  results: GoalCheckResult[];
  allPassed: boolean;
  ranCount: number;
}> {
  const checkable = options.items.filter(
    (item) => item.check?.kind === "command" && item.check.command.trim(),
  );
  if (checkable.length === 0) {
    return { results: [], allPassed: true, ranCount: 0 };
  }

  const results: GoalCheckResult[] = [];
  for (const item of checkable) {
    if (options.signal.aborted) {
      throw new Error("USER_CANCELLED");
    }
    const command = item.check!.command;
    const timeoutMs =
      item.check!.timeoutMs ??
      options.defaultTimeoutMs ??
      DEFAULT_CHECK_TIMEOUT_MS;
    options.onCriterionStart?.(item);
    const outcome = await runSingleCommandCheck(
      options.workspace,
      command,
      timeoutMs,
      options.signal,
      options.shellPath,
    );
    const passed = !outcome.timedOut && outcome.exitCode === 0;
    const result: GoalCheckResult = {
      criterionId: item.id,
      criterionText: item.text,
      command,
      passed,
      exitCode: outcome.exitCode,
      durationMs: outcome.durationMs,
      outputTail: outcome.outputTail,
      ...(outcome.timedOut ? { timedOut: true } : {}),
    };
    results.push(result);
    options.onCriterionResult?.(item, result);
  }

  return {
    results,
    allPassed: results.every((r) => r.passed),
    ranCount: results.length,
  };
}

function findBalancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function parseGoalVerdict(output: string): unknown | null {
  const spans: string[] = [];
  let index = 0;
  while (index < output.length) {
    if (output[index] !== "{") {
      index++;
      continue;
    }
    const end = findBalancedEnd(output, index);
    if (end === -1) {
      index++;
      continue;
    }
    spans.push(output.slice(index, end + 1));
    index = end + 1;
  }

  let fallback: unknown = null;
  let hasFallback = false;
  const verdictObjects: unknown[] = [];
  for (let i = spans.length - 1; i >= 0; i--) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(spans[i]!);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      continue;
    }
    if ("verdict" in parsed) verdictObjects.push(parsed);
    else if (!hasFallback) {
      fallback = parsed;
      hasFallback = true;
    }
  }
  // The contract is exactly one verdict object; several is not trustworthy.
  if (verdictObjects.length > 1) return null;
  if (verdictObjects.length === 1) return verdictObjects[0];
  return hasFallback ? fallback : null;
}

function normalizeCriteria(raw: unknown): GoalCriterionVerdict[] {
  if (!Array.isArray(raw)) return [];
  const byKey = new Map<string, GoalCriterionVerdict>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = trimmedOrEmpty(entry.id) || undefined;
    const criterion =
      typeof entry.criterion === "string" ? entry.criterion.trim() : "";
    if (!id && !criterion) continue;
    const key = id
      ? `id:${normalizeText(id)}`
      : `text:${normalizeText(criterion)}`;
    byKey.set(key, {
      ...(id ? { id } : {}),
      criterion: criterion || id!,
      met: entry.met === true,
      evidence: trimmedOrEmpty(entry.evidence),
    });
  }
  return [...byKey.values()];
}

function hasDuplicateCriteria(raw: unknown): boolean {
  if (!Array.isArray(raw)) return false;
  const seenIds = new Set<string>();
  const seenTexts = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = trimmedOrEmpty(entry.id);
    const criterion = trimmedOrEmpty(entry.criterion);
    if (id) {
      const k = normalizeText(id);
      if (seenIds.has(k)) return true;
      seenIds.add(k);
    }
    if (criterion) {
      const k = normalizeText(criterion);
      if (seenTexts.has(k)) return true;
      seenTexts.add(k);
    }
  }
  return false;
}

function normalizeFindings(raw: unknown): {
  findings: GoalFinding[];
  malformed: boolean;
} {
  if (!Array.isArray(raw)) return { findings: [], malformed: false };
  const findings: GoalFinding[] = [];
  let malformed = false;
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const issue = trimmedOrEmpty(entry.issue);
    if (!issue) continue;
    const severityText = String(entry.severity ?? "")
      .trim()
      .toUpperCase();
    if (!SEVERITIES.has(severityText)) malformed = true;
    const finding: GoalFinding = {
      severity: SEVERITIES.has(severityText)
        ? (severityText as GoalFinding["severity"])
        : "P2",
      issue,
    };
    const file = trimmedOrEmpty(entry.file);
    if (file) finding.file = file;
    if (
      typeof entry.line === "number" &&
      Number.isFinite(entry.line) &&
      entry.line > 0
    ) {
      finding.line = Math.floor(entry.line);
    }
    const fix = trimmedOrEmpty(entry.fix);
    if (fix) finding.fix = fix;
    findings.push(finding);
  }
  return { findings, malformed };
}

type ExpectedCriterion = string | { id: string; text: string };

function normalizeExpectedCriteria(
  criteria: readonly ExpectedCriterion[],
): Array<{ id?: string; text: string }> {
  return criteria.map((entry) =>
    typeof entry === "string"
      ? { text: entry }
      : { id: entry.id, text: entry.text },
  );
}

/**
 * Canonicalize each submitted criterion entry onto at most ONE expected
 * criterion index. Rejects cross-aliased entries (where `id` matches one
 * expected criterion and `criterion` text matches a different one) as well as
 * duplicate mappings to the same expected criterion, preventing forged passes.
 */
function mapEntriesToExpected(
  entries: readonly GoalCriterionVerdict[],
  expected: readonly { id?: string; text: string }[],
): {
  byExpectedIndex: Map<number, GoalCriterionVerdict>;
  conflictReason?: string;
} {
  const byExpectedIndex = new Map<number, GoalCriterionVerdict>();
  const idIndex = new Map<string, number>();
  const textIndex = new Map<string, number>();
  for (let i = 0; i < expected.length; i++) {
    const exp = expected[i]!;
    if (exp.id) idIndex.set(normalizeText(exp.id), i);
    textIndex.set(normalizeText(exp.text), i);
  }

  for (const entry of entries) {
    const idMatch = entry.id ? idIndex.get(normalizeText(entry.id)) : undefined;
    const textMatch = entry.criterion
      ? (textIndex.get(normalizeText(entry.criterion)) ??
        idIndex.get(normalizeText(entry.criterion)))
      : undefined;

    if (
      idMatch !== undefined &&
      textMatch !== undefined &&
      idMatch !== textMatch
    ) {
      return {
        byExpectedIndex,
        conflictReason: `ambiguous criterion entry: id "${entry.id}" conflicts with criterion "${entry.criterion}"`,
      };
    }

    const canonical = idMatch ?? textMatch;
    if (canonical === undefined) continue;
    if (byExpectedIndex.has(canonical)) {
      return {
        byExpectedIndex,
        conflictReason: "duplicate criterion entries",
      };
    }
    byExpectedIndex.set(canonical, entry);
  }

  return { byExpectedIndex };
}

export function validateGoalVerdict(
  raw: unknown,
  criteria: readonly ExpectedCriterion[],
): ValidatedGoalVerdict {
  const expected = normalizeExpectedCriteria(criteria);

  if (!isRecord(raw)) {
    return {
      verdict: "INCONCLUSIVE",
      criteria: [],
      findings: [],
      summary: "",
      reason: "reviewer output was not a verdict object",
    };
  }

  const token = String(raw.verdict ?? "")
    .trim()
    .toUpperCase();

  if (!VERDICTS.has(token as GoalReviewVerdict)) {
    return {
      verdict: "INCONCLUSIVE",
      criteria: normalizeCriteria(raw.criteria),
      findings: normalizeFindings(raw.findings).findings,
      summary: trimmedOrEmpty(raw.summary),
      reason: "unknown verdict token",
    };
  }

  const verdict = token as GoalReviewVerdict;
  const normalizedCriteria = normalizeCriteria(raw.criteria);
  const normalized = normalizeFindings(raw.findings);
  const findings = normalized.findings;
  const summary = trimmedOrEmpty(raw.summary);

  if (normalized.malformed || hasDuplicateCriteria(raw.criteria)) {
    return {
      verdict: "INCONCLUSIVE",
      criteria: normalizedCriteria,
      findings,
      summary,
      reason: normalized.malformed
        ? "finding with invalid severity"
        : "duplicate criterion entries",
    };
  }

  const mapped = mapEntriesToExpected(normalizedCriteria, expected);
  if (mapped.conflictReason) {
    return {
      verdict: "INCONCLUSIVE",
      criteria: normalizedCriteria,
      findings,
      summary,
      reason: mapped.conflictReason,
    };
  }

  if (verdict === "PROMISE-DONE") {
    for (let i = 0; i < expected.length; i++) {
      const item = expected[i]!;
      const entry = mapped.byExpectedIndex.get(i);
      if (!entry) {
        return {
          verdict: "INCONCLUSIVE",
          criteria: normalizedCriteria,
          findings,
          summary,
          reason: `missing criterion entry: ${item.text}`,
        };
      }
      if (entry.met !== true) {
        return {
          verdict: "INCONCLUSIVE",
          criteria: normalizedCriteria,
          findings,
          summary,
          reason: `criterion not met: ${item.text}`,
        };
      }
      if (entry.evidence === "") {
        return {
          verdict: "INCONCLUSIVE",
          criteria: normalizedCriteria,
          findings,
          summary,
          reason: `criterion lacks evidence: ${item.text}`,
        };
      }
    }
    if (
      findings.some(
        (finding) => finding.severity === "P0" || finding.severity === "P1",
      )
    ) {
      return {
        verdict: "INCONCLUSIVE",
        criteria: normalizedCriteria,
        findings,
        summary,
        reason: "blocking findings present",
      };
    }
    return {
      verdict: "PROMISE-DONE",
      criteria: normalizedCriteria,
      findings,
      summary,
    };
  }

  if (verdict === "NOT-YET") {
    const resultFindings = [...findings];
    if (resultFindings.length === 0) {
      for (let i = 0; i < expected.length; i++) {
        const item = expected[i]!;
        const entry = mapped.byExpectedIndex.get(i);
        const met = !!entry && entry.met === true && entry.evidence !== "";
        if (!met) {
          resultFindings.push({
            severity: "P2",
            issue: `Criterion not met: ${item.text}`,
            fix: "Fix the work for this criterion and present verifiable evidence.",
          });
        }
      }
      if (resultFindings.length === 0) {
        resultFindings.push({
          severity: "P2",
          issue: "Reviewer returned NOT-YET without findings",
          fix: "Re-check the work against the criteria and restate evidence.",
        });
      }
    }
    return {
      verdict: "NOT-YET",
      criteria: normalizedCriteria,
      findings: resultFindings,
      summary,
    };
  }

  return {
    verdict: "INCONCLUSIVE",
    criteria: normalizedCriteria,
    findings,
    summary,
  };
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function collectStatusPaths(
  statusLines: readonly string[],
  changedPaths: readonly string[],
): string[] {
  const paths = new Set<string>(changedPaths);
  for (const line of statusLines) {
    const rest = line.slice(3);
    if (!rest) continue;
    if (rest.includes(" -> ")) {
      for (const part of rest.split(" -> ")) {
        const cleaned = stripQuotes(part);
        if (cleaned) paths.add(cleaned);
      }
    } else {
      const cleaned = stripQuotes(rest);
      if (cleaned) paths.add(cleaned);
    }
  }
  return [...paths].sort();
}

function hashPathsSync(
  hash: ReturnType<typeof createHash>,
  workspace: string,
  paths: readonly string[],
): void {
  for (const path of [...new Set(paths)].sort()) {
    const resolved = isAbsolute(path) ? path : join(workspace, path);
    try {
      if (existsSync(resolved) && statSync(resolved).isFile()) {
        const bytes = readFileSync(resolved).subarray(0, 512 * 1024);
        hash.update(`content:${path}\0`);
        hash.update(bytes);
        hash.update("\0");
      } else {
        hash.update(`missing:${path}\0`);
      }
    } catch {
      hash.update(`missing:${path}\0`);
    }
  }
}

function hashFileStreaming(
  hash: ReturnType<typeof createHash>,
  resolved: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const stream = createReadStream(resolved);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
}

function hashGitDiffStreaming(
  hash: ReturnType<typeof createHash>,
  workspace: string,
  diffBase: string,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const child = spawn("git", ["-C", workspace, "diff", diffBase], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 10_000);
    timer.unref?.();
    const onAbort = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      hash.update(chunk);
    });
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    child.on("error", done);
    child.on("close", done);
  });
}

async function hashPathsAsync(
  hash: ReturnType<typeof createHash>,
  workspace: string,
  paths: readonly string[],
): Promise<void> {
  for (const path of [...new Set(paths)].sort()) {
    const resolved = isAbsolute(path) ? path : join(workspace, path);
    try {
      const st = await stat(resolved);
      if (st.isFile()) {
        hash.update(`content:${path}\0`);
        await hashFileStreaming(hash, resolved);
        hash.update("\0");
      } else {
        hash.update(`missing:${path}\0`);
      }
    } catch {
      hash.update(`missing:${path}\0`);
    }
  }
}

/**
 * Non-blocking work fingerprint that hashes git HEAD SHA, porcelain status,
 * complete streaming diff against baseHead (or HEAD), and complete streaming
 * file contents (no truncation blindspots).
 */
export async function computeWorkFingerprintAsync(
  workspace: string,
  changedPaths: readonly string[] = [],
  opts?: { baseHead?: string; signal?: AbortSignal },
): Promise<string> {
  try {
    const probe = await runGitAsync(
      workspace,
      ["rev-parse", "--is-inside-work-tree"],
      opts?.signal,
    );
    const isGit = probe.ok && probe.stdout.includes("true");
    if (!isGit) {
      const hash = createHash("sha256");
      await hashPathsAsync(hash, workspace, changedPaths);
      return hash.digest("hex");
    }

    const [headRes, statusRes] = await Promise.all([
      runGitAsync(workspace, ["rev-parse", "HEAD"], opts?.signal),
      runGitAsync(workspace, ["status", "--porcelain"], opts?.signal),
    ]);
    const currentHead = headRes.ok ? headRes.stdout.trim() : "";
    const diffBase =
      opts?.baseHead && currentHead && opts.baseHead !== currentHead
        ? opts.baseHead
        : "HEAD";

    const hash = createHash("sha256");
    hash.update("head\0");
    hash.update(currentHead);
    hash.update("\0");

    const statusLines = statusRes.stdout
      .split(/\r?\n/)
      .filter((line) => line !== "");
    hash.update("status\0");
    hash.update([...statusLines].sort().join("\n"));
    hash.update("\0");

    hash.update("diff\0");
    await hashGitDiffStreaming(hash, workspace, diffBase, opts?.signal);
    hash.update("\0");

    await hashPathsAsync(
      hash,
      workspace,
      collectStatusPaths(statusLines, changedPaths),
    );
    return hash.digest("hex");
  } catch {
    const hash = createHash("sha256");
    try {
      await hashPathsAsync(hash, workspace, changedPaths);
    } catch {
      // ignore
    }
    return hash.digest("hex");
  }
}

/** Synchronous compatibility helper (also hashes HEAD SHA); prefer `computeWorkFingerprintAsync`. */
export function computeWorkFingerprint(
  workspace: string,
  changedPaths: string[] = [],
  baseHead?: string,
): string {
  try {
    const probe = spawnSync(
      "git",
      ["-C", workspace, "rev-parse", "--is-inside-work-tree"],
      { timeout: 5000, encoding: "utf8" },
    );
    const isGit =
      probe.status === 0 &&
      typeof probe.stdout === "string" &&
      probe.stdout.includes("true");

    if (!isGit) {
      const hash = createHash("sha256");
      hashPathsSync(hash, workspace, changedPaths);
      return hash.digest("hex");
    }

    const hash = createHash("sha256");

    const headResult = spawnSync(
      "git",
      ["-C", workspace, "rev-parse", "HEAD"],
      {
        timeout: 5000,
        encoding: "utf8",
      },
    );
    const currentHead =
      headResult.status === 0 && typeof headResult.stdout === "string"
        ? headResult.stdout.trim()
        : "";
    hash.update("head\0");
    hash.update(currentHead);
    hash.update("\0");

    const statusResult = spawnSync(
      "git",
      ["-C", workspace, "status", "--porcelain"],
      { timeout: 5000, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
    );
    const statusText =
      typeof statusResult.stdout === "string" ? statusResult.stdout : "";
    const statusLines = statusText.split(/\r?\n/).filter((line) => line !== "");
    hash.update("status\0");
    hash.update([...statusLines].sort().join("\n"));
    hash.update("\0");

    const diffBase =
      baseHead && currentHead && baseHead !== currentHead ? baseHead : "HEAD";
    const diffResult = spawnSync("git", ["-C", workspace, "diff", diffBase], {
      timeout: 5000,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    const diffText =
      typeof diffResult.stdout === "string" ? diffResult.stdout : "";
    hash.update("diff\0");
    hash.update(diffText.slice(0, 1_000_000));
    hash.update("\0");

    hashPathsSync(
      hash,
      workspace,
      collectStatusPaths(statusLines, changedPaths),
    );

    return hash.digest("hex");
  } catch {
    try {
      const hash = createHash("sha256");
      hashPathsSync(hash, workspace, changedPaths);
      return hash.digest("hex");
    } catch {
      return createHash("sha256").digest("hex");
    }
  }
}
