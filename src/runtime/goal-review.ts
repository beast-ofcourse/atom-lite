import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { GoalState, GoalReviewVerdict } from "./goal.js";
import type { TodoItem } from "./todos.js";

export interface GoalCriterionVerdict {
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

export interface GoalReviewPacket {
  statement: string;
  criteria: string[];
  constraints?: string;
  finalClaim: string;
  todos: TodoItem[];
  changeEvidence: string;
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
  todos: TodoItem[];
  changeEvidence: string;
}): GoalReviewPacket {
  return {
    statement: input.goal.statement,
    criteria: [...input.goal.criteria],
    ...(input.goal.constraints ? { constraints: input.goal.constraints } : {}),
    finalClaim: input.finalClaim,
    todos: input.todos.map((todo) => ({ ...todo })),
    changeEvidence: input.changeEvidence,
  };
}

/** Capped workspace change evidence for the reviewer packet. */
export function collectChangeEvidence(
  workspace: string,
  changedPaths: string[],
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
      const parts: string[] = [];
      if (status.stdout?.trim()) {
        parts.push(
          `git status --porcelain:\n${status.stdout.trim().slice(0, 20_000)}`,
        );
      }
      const diffstat = run(["diff", "--stat", "HEAD"]);
      if (diffstat.status === 0 && diffstat.stdout?.trim()) {
        parts.push(
          `git diff --stat HEAD:\n${diffstat.stdout.trim().slice(0, 20_000)}`,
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
  const byText = new Map<string, GoalCriterionVerdict>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const criterion =
      typeof entry.criterion === "string" ? entry.criterion.trim() : "";
    if (!criterion) continue;
    byText.set(normalizeText(criterion), {
      criterion,
      met: entry.met === true,
      evidence: trimmedOrEmpty(entry.evidence),
    });
  }
  return [...byText.values()];
}

function hasDuplicateCriteria(raw: unknown): boolean {
  if (!Array.isArray(raw)) return false;
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.criterion !== "string") continue;
    const key = normalizeText(entry.criterion);
    if (!key) continue;
    if (seen.has(key)) return true;
    seen.add(key);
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

function criterionEntry(
  entries: GoalCriterionVerdict[],
  criterion: string,
): GoalCriterionVerdict | undefined {
  const key = normalizeText(criterion);
  return entries.find((entry) => normalizeText(entry.criterion) === key);
}

function criterionSatisfied(
  entries: GoalCriterionVerdict[],
  criterion: string,
): boolean {
  const entry = criterionEntry(entries, criterion);
  return !!entry && entry.met === true && entry.evidence !== "";
}

export function validateGoalVerdict(
  raw: unknown,
  criteria: string[],
): ValidatedGoalVerdict {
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

  if (verdict === "PROMISE-DONE") {
    for (const criterion of criteria) {
      const entry = criterionEntry(normalizedCriteria, criterion);
      if (!entry) {
        return {
          verdict: "INCONCLUSIVE",
          criteria: normalizedCriteria,
          findings,
          summary,
          reason: `missing criterion entry: ${criterion}`,
        };
      }
      if (entry.met !== true) {
        return {
          verdict: "INCONCLUSIVE",
          criteria: normalizedCriteria,
          findings,
          summary,
          reason: `criterion not met: ${criterion}`,
        };
      }
      if (entry.evidence === "") {
        return {
          verdict: "INCONCLUSIVE",
          criteria: normalizedCriteria,
          findings,
          summary,
          reason: `criterion lacks evidence: ${criterion}`,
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
      for (const criterion of criteria) {
        if (!criterionSatisfied(normalizedCriteria, criterion)) {
          resultFindings.push({
            severity: "P2",
            issue: `Criterion not met: ${criterion}`,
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

function hashPaths(
  hash: ReturnType<typeof createHash>,
  workspace: string,
  paths: string[],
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

function hashChangedPathsOnly(
  workspace: string,
  changedPaths: string[],
): string {
  const hash = createHash("sha256");
  hashPaths(hash, workspace, changedPaths);
  return hash.digest("hex");
}

export function computeWorkFingerprint(
  workspace: string,
  changedPaths: string[] = [],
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
      return hashChangedPathsOnly(workspace, changedPaths);
    }

    const hash = createHash("sha256");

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

    const diffResult = spawnSync("git", ["-C", workspace, "diff", "HEAD"], {
      timeout: 5000,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    const diffText =
      typeof diffResult.stdout === "string" ? diffResult.stdout : "";
    hash.update("diff\0");
    hash.update(diffText.slice(0, 1_000_000));
    hash.update("\0");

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
    hashPaths(hash, workspace, [...paths]);

    return hash.digest("hex");
  } catch {
    try {
      return hashChangedPathsOnly(workspace, changedPaths);
    } catch {
      return createHash("sha256").digest("hex");
    }
  }
}
