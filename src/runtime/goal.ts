import { randomBytes } from "node:crypto";

export const GOAL_STATUSES = ["active", "paused", "complete"] as const;

export type GoalStatus = (typeof GOAL_STATUSES)[number];

export const GOAL_PHASES = [
  "draft",
  "active",
  "verifying",
  "paused",
  "needs_attention",
  "complete",
] as const;

export type GoalPhase = (typeof GOAL_PHASES)[number];

export type GoalReviewStateName =
  "armed" | "verifying" | "passed" | "exhausted" | "forced" | "user-completed";

export type GoalReviewVerdict = "PROMISE-DONE" | "NOT-YET" | "INCONCLUSIVE";

export type GoalCompletionProvenance =
  "reviewed" | "deterministic" | "user-completed" | "forced";

export type GoalCriterionStatus = "pending" | "running" | "passed" | "failed";

export interface GoalCriterionCheck {
  kind: "command";
  command: string;
  timeoutMs?: number;
}

export interface GoalCriterion {
  id: string;
  text: string;
  check?: GoalCriterionCheck;
  status: GoalCriterionStatus;
  evidence?: string;
  source?: "deterministic" | "reviewer" | "user";
  checkedAt?: string;
  exitCode?: number | null;
  durationMs?: number;
}

export interface GoalCriterionInput {
  id?: string;
  text: string;
  check?: GoalCriterionCheck;
}

export interface GoalReviewFindingSummary {
  severity: "P0" | "P1" | "P2" | "P3";
  file?: string;
  line?: number;
  issue: string;
  fix?: string;
}

export interface GoalReviewRoundRecord {
  round: number;
  verdict: GoalReviewVerdict;
  summary?: string;
  reason?: string;
  findings?: GoalReviewFindingSummary[];
  at: string;
}

export interface GoalReviewState {
  state: GoalReviewStateName;
  attempts: number;
  fingerprint?: string;
  lastVerdict?: GoalReviewVerdict;
  lastSummary?: string;
  pendingEvidence?: string;
  pendingCriteriaEvidence?: Record<string, string>;
  provenance?: GoalCompletionProvenance;
  rounds?: GoalReviewRoundRecord[];
  interruptedAt?: string;
  updatedAt?: string;
}

export interface GoalHistoryEntry {
  id: string;
  statement: string;
  criteriaCount: number;
  provenance: GoalCompletionProvenance;
  completedAt: string;
  summary?: string;
}

export interface GoalState {
  /** Stable identifier for this goal instance. */
  id: string;
  /** Monotonic revision incremented on contract/lifecycle mutations. */
  revision: number;
  /** Single-line, user-owned statement of the task. */
  statement: string;
  /** Plain text view of criteria (always synced with `items.map(i => i.text)`). */
  criteria: string[];
  /** Structured criteria with stable IDs, optional Tier-1 checks, and live status. */
  items: GoalCriterion[];
  /** Authoritative 6-phase lifecycle FSM state. */
  phase: GoalPhase;
  /** Legacy compatibility status derived deterministically from `phase`. */
  status: GoalStatus;
  /** Optional user-owned constraints on how the task may be approached. */
  constraints?: string;
  /** Git HEAD commit SHA captured when the goal became active (for commit-aware diffs). */
  baseHead?: string;
  /** Independent review / deterministic check metadata. */
  review?: GoalReviewState;
  /** Bounded archive of previously completed goals in this session. */
  history?: GoalHistoryEntry[];
}

export type ParsedGoalCommand =
  | { kind: "status" }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "start" }
  | { kind: "verify" }
  | { kind: "clear" }
  | { kind: "history" }
  | { kind: "compose" }
  | {
      kind: "set";
      statement: string;
      criteria?: GoalCriterionInput[];
      constraints?: string;
      draft?: boolean;
    }
  | { kind: "criteria"; criteria: GoalCriterionInput[] }
  | { kind: "add_criterion"; criterion: GoalCriterionInput }
  | { kind: "remove_criterion"; id: string }
  | { kind: "constraints"; constraints: string }
  | { kind: "complete"; force: boolean; evidence?: string }
  | { kind: "error"; message: string };

export const MAX_GOAL_HISTORY = 20;
export const MAX_GOAL_REVIEW_HISTORY_ROUNDS = 5;

const STATUSES: ReadonlySet<GoalStatus> = new Set(GOAL_STATUSES);
const PHASES: ReadonlySet<GoalPhase> = new Set(GOAL_PHASES);
const CRITERION_STATUSES: ReadonlySet<GoalCriterionStatus> = new Set([
  "pending",
  "running",
  "passed",
  "failed",
]);
const CRITERION_SOURCES = new Set(["deterministic", "reviewer", "user"]);
const PROVENANCES: ReadonlySet<GoalCompletionProvenance> = new Set([
  "reviewed",
  "deterministic",
  "user-completed",
  "forced",
]);
const REVIEW_STATES: ReadonlySet<GoalReviewStateName> = new Set([
  "armed",
  "verifying",
  "passed",
  "exhausted",
  "forced",
  "user-completed",
]);
const REVIEW_VERDICTS: ReadonlySet<GoalReviewVerdict> = new Set([
  "PROMISE-DONE",
  "NOT-YET",
  "INCONCLUSIVE",
]);
const SEVERITIES = new Set(["P0", "P1", "P2", "P3"]);

function newGoalId(): string {
  return `g_${randomBytes(4).toString("hex")}`;
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function normalizeStatus(value: unknown): GoalStatus {
  return typeof value === "string" && STATUSES.has(value as GoalStatus)
    ? (value as GoalStatus)
    : "active";
}

export function statusFromPhase(phase: GoalPhase): GoalStatus {
  if (phase === "paused") return "paused";
  if (phase === "complete") return "complete";
  return "active";
}

function derivePhaseFromLegacy(
  statement: string,
  status: GoalStatus,
  review?: GoalReviewState,
): GoalPhase {
  if (status === "complete") return "complete";
  if (status === "paused") return "paused";
  if (!statement) return "draft";
  if (review?.state === "verifying") return "verifying";
  if (review?.state === "exhausted") return "needs_attention";
  return "active";
}

function normalizeCheck(value: unknown): GoalCriterionCheck | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const command = trimmedString(rec.command);
  if (!command) return undefined;
  const check: GoalCriterionCheck = { kind: "command", command };
  if (
    typeof rec.timeoutMs === "number" &&
    Number.isFinite(rec.timeoutMs) &&
    rec.timeoutMs > 0
  ) {
    check.timeoutMs = Math.floor(rec.timeoutMs);
  }
  return check;
}

/**
 * Parse inline `[cmd: <command>]` suffix on a criterion string.
 * Example: `"Tests pass [cmd: npm test]"` -> `{ text: "Tests pass", check: { kind: "command", command: "npm test" } }`.
 */
export function parseCriterionString(raw: string): GoalCriterionInput | null {
  const cleaned = normalizeLine(raw);
  if (!cleaned) return null;
  const match = /^(.*?)\s*\[cmd:\s*([^\]]+)\]\s*$/i.exec(cleaned);
  if (match) {
    const command = normalizeLine(match[2]);
    const label = normalizeLine(match[1]) || command;
    if (command) {
      return {
        text: label,
        check: { kind: "command", command },
      };
    }
  }
  return { text: cleaned };
}

function buildCriteriaItems(
  inputs: readonly (string | GoalCriterionInput)[],
  existing: readonly GoalCriterion[] = [],
): GoalCriterion[] {
  const existingByText = new Map<string, GoalCriterion>();
  const usedIds = new Set<string>();
  for (const item of existing) {
    existingByText.set(normalizeLine(item.text).toLowerCase(), item);
  }

  const parsed: GoalCriterionInput[] = [];
  for (const entry of inputs) {
    if (typeof entry === "string") {
      for (const piece of entry.split(/\r?\n/)) {
        const item = parseCriterionString(piece);
        if (item) parsed.push(item);
      }
    } else if (entry && typeof entry === "object") {
      const text = normalizeLine(entry.text);
      const check = normalizeCheck(entry.check);
      if (text) {
        parsed.push({
          ...(trimmedString(entry.id) ? { id: trimmedString(entry.id) } : {}),
          text,
          ...(check ? { check } : {}),
        });
      }
    }
  }

  const deduped: GoalCriterion[] = [];
  const seenKeys = new Set<string>();
  let nextNum = 1;
  const allocId = (preferred?: string): string => {
    if (preferred && !usedIds.has(preferred)) {
      usedIds.add(preferred);
      return preferred;
    }
    while (usedIds.has(`c${nextNum}`)) nextNum++;
    const id = `c${nextNum++}`;
    usedIds.add(id);
    return id;
  };

  for (const item of parsed) {
    const key = `${item.text.toLowerCase()}\0${item.check?.command ?? ""}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const prev = existingByText.get(item.text.toLowerCase());
    const id = allocId(item.id ?? prev?.id);
    deduped.push({
      id,
      text: item.text,
      ...(item.check ? { check: { ...item.check } } : {}),
      status: "pending",
    });
  }
  return deduped;
}

function normalizeCriterionItem(
  value: unknown,
  fallbackIndex: number,
  usedIds: Set<string>,
): GoalCriterion | null {
  if (typeof value === "string") {
    const parsed = parseCriterionString(value);
    if (!parsed) return null;
    let id = `c${fallbackIndex + 1}`;
    let n = fallbackIndex + 1;
    while (usedIds.has(id)) id = `c${++n}`;
    usedIds.add(id);
    return {
      id,
      text: parsed.text,
      ...(parsed.check ? { check: { ...parsed.check } } : {}),
      status: "pending",
    };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  const text = normalizeLine(rec.text);
  if (!text) return null;
  let id = trimmedString(rec.id) ?? `c${fallbackIndex + 1}`;
  let n = fallbackIndex + 1;
  while (usedIds.has(id)) id = `c${++n}`;
  usedIds.add(id);
  const status =
    typeof rec.status === "string" &&
    CRITERION_STATUSES.has(rec.status as GoalCriterionStatus)
      ? (rec.status as GoalCriterionStatus)
      : "pending";
  const check = normalizeCheck(rec.check);
  const evidence = trimmedString(rec.evidence);
  const source =
    typeof rec.source === "string" && CRITERION_SOURCES.has(rec.source)
      ? (rec.source as GoalCriterion["source"])
      : undefined;
  const checkedAt = trimmedString(rec.checkedAt);
  const exitCode =
    rec.exitCode === null
      ? null
      : typeof rec.exitCode === "number" && Number.isFinite(rec.exitCode)
        ? Math.trunc(rec.exitCode)
        : undefined;
  const durationMs =
    typeof rec.durationMs === "number" &&
    Number.isFinite(rec.durationMs) &&
    rec.durationMs >= 0
      ? Math.round(rec.durationMs)
      : undefined;

  return {
    id,
    text,
    ...(check ? { check } : {}),
    status,
    ...(evidence ? { evidence } : {}),
    ...(source ? { source } : {}),
    ...(checkedAt ? { checkedAt } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function copyCriterion(item: GoalCriterion): GoalCriterion {
  return {
    ...item,
    ...(item.check ? { check: { ...item.check } } : {}),
  };
}

function normalizeFindingSummary(
  value: unknown,
): GoalReviewFindingSummary | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  const issue = trimmedString(rec.issue);
  if (!issue) return null;
  const sev = String(rec.severity ?? "P2")
    .trim()
    .toUpperCase();
  const severity = SEVERITIES.has(sev)
    ? (sev as GoalReviewFindingSummary["severity"])
    : "P2";
  const file = trimmedString(rec.file);
  const line =
    typeof rec.line === "number" && Number.isFinite(rec.line) && rec.line > 0
      ? Math.floor(rec.line)
      : undefined;
  const fix = trimmedString(rec.fix);
  return {
    severity,
    ...(file ? { file } : {}),
    ...(line !== undefined ? { line } : {}),
    issue,
    ...(fix ? { fix } : {}),
  };
}

function normalizeRoundRecord(value: unknown): GoalReviewRoundRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  const round =
    typeof rec.round === "number" && Number.isFinite(rec.round) && rec.round > 0
      ? Math.floor(rec.round)
      : 1;
  const verdict =
    typeof rec.verdict === "string" &&
    REVIEW_VERDICTS.has(rec.verdict as GoalReviewVerdict)
      ? (rec.verdict as GoalReviewVerdict)
      : "INCONCLUSIVE";
  const summary = trimmedString(rec.summary);
  const reason = trimmedString(rec.reason);
  const findings = Array.isArray(rec.findings)
    ? rec.findings
        .map(normalizeFindingSummary)
        .filter((f): f is GoalReviewFindingSummary => f !== null)
    : undefined;
  const at = trimmedString(rec.at) ?? new Date().toISOString();
  return {
    round,
    verdict,
    ...(summary ? { summary } : {}),
    ...(reason ? { reason } : {}),
    ...(findings && findings.length > 0 ? { findings } : {}),
    at,
  };
}

function normalizeCriteriaEvidenceMap(
  value: unknown,
): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = k.trim();
    const val = typeof v === "string" ? normalizeLine(v) : "";
    if (key && val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeReview(value: unknown): GoalReviewState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const state =
    typeof record.state === "string" &&
    REVIEW_STATES.has(record.state as GoalReviewStateName)
      ? (record.state as GoalReviewStateName)
      : "armed";
  const attempts =
    typeof record.attempts === "number" && Number.isFinite(record.attempts)
      ? Math.max(0, Math.floor(record.attempts))
      : 0;
  const review: GoalReviewState = { state, attempts };
  const fingerprint = trimmedString(record.fingerprint);
  if (fingerprint) review.fingerprint = fingerprint;
  if (
    typeof record.lastVerdict === "string" &&
    REVIEW_VERDICTS.has(record.lastVerdict as GoalReviewVerdict)
  ) {
    review.lastVerdict = record.lastVerdict as GoalReviewVerdict;
  }
  const lastSummary = trimmedString(record.lastSummary);
  if (lastSummary) review.lastSummary = lastSummary;
  const pendingEvidence = trimmedString(record.pendingEvidence);
  if (pendingEvidence) review.pendingEvidence = pendingEvidence;
  const pendingCriteriaEvidence = normalizeCriteriaEvidenceMap(
    record.pendingCriteriaEvidence,
  );
  if (pendingCriteriaEvidence) {
    review.pendingCriteriaEvidence = pendingCriteriaEvidence;
  }
  if (
    typeof record.provenance === "string" &&
    PROVENANCES.has(record.provenance as GoalCompletionProvenance)
  ) {
    review.provenance = record.provenance as GoalCompletionProvenance;
  }
  if (Array.isArray(record.rounds)) {
    const rounds = record.rounds
      .map(normalizeRoundRecord)
      .filter((r): r is GoalReviewRoundRecord => r !== null)
      .slice(-MAX_GOAL_REVIEW_HISTORY_ROUNDS);
    if (rounds.length > 0) review.rounds = rounds;
  }
  const interruptedAt = trimmedString(record.interruptedAt);
  if (interruptedAt) review.interruptedAt = interruptedAt;
  const updatedAt = trimmedString(record.updatedAt);
  if (updatedAt) review.updatedAt = updatedAt;
  return review;
}

function copyReview(
  review: GoalReviewState | undefined,
): GoalReviewState | undefined {
  if (!review) return undefined;
  return {
    ...review,
    ...(review.pendingCriteriaEvidence
      ? { pendingCriteriaEvidence: { ...review.pendingCriteriaEvidence } }
      : {}),
    ...(review.rounds
      ? {
          rounds: review.rounds.map((r) => ({
            ...r,
            ...(r.findings
              ? { findings: r.findings.map((f) => ({ ...f })) }
              : {}),
          })),
        }
      : {}),
  };
}

function normalizeHistoryEntry(value: unknown): GoalHistoryEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  const statement = normalizeLine(rec.statement);
  if (!statement) return null;
  const id = trimmedString(rec.id) ?? newGoalId();
  const criteriaCount =
    typeof rec.criteriaCount === "number" && Number.isFinite(rec.criteriaCount)
      ? Math.max(0, Math.floor(rec.criteriaCount))
      : 0;
  const provenance =
    typeof rec.provenance === "string" &&
    PROVENANCES.has(rec.provenance as GoalCompletionProvenance)
      ? (rec.provenance as GoalCompletionProvenance)
      : "reviewed";
  const completedAt =
    trimmedString(rec.completedAt) ?? new Date().toISOString();
  const summary = trimmedString(rec.summary);
  return {
    id,
    statement,
    criteriaCount,
    provenance,
    completedAt,
    ...(summary ? { summary } : {}),
  };
}

function freshReviewState(): GoalReviewState {
  return { state: "armed", attempts: 0, updatedAt: new Date().toISOString() };
}

/** One-line rendering shared by the panel and status output. */
export function formatGoalReviewLine(review: GoalReviewState): string {
  if (review.state === "passed" && review.provenance === "deterministic") {
    return "deterministic checks passed";
  }
  const label =
    review.state === "armed" && review.lastVerdict
      ? `failed (${review.lastVerdict})`
      : review.state;
  const parts = [label];
  if (review.state !== "armed" && review.lastVerdict) {
    parts.push(review.lastVerdict);
  }
  if (review.attempts > 0) parts.push(`attempts ${review.attempts}`);
  return parts.join(" · ");
}

/** Format a single criterion row badge for TUI/CLI status output. */
export function criterionBadge(
  item: GoalCriterion,
  goalComplete: boolean,
): string {
  if (item.status === "passed" || goalComplete) return "✓";
  if (item.status === "failed") return "✗";
  if (item.status === "running") return "…";
  return " ";
}

/**
 * Durable statement of what a long-running task is and what success means.
 *
 * Single-source Goal FSM owned by the user via `/goal`; the model may only read
 * it and request completion with evidence.
 */
export class GoalStore {
  private state: GoalState | null = null;
  private history: GoalHistoryEntry[] = [];

  get(): GoalState | null {
    if (!this.state) return null;
    const items = this.state.items.map(copyCriterion);
    const copy: GoalState = {
      id: this.state.id,
      revision: this.state.revision,
      statement: this.state.statement,
      criteria: items.map((item) => item.text),
      items,
      phase: this.state.phase,
      status: statusFromPhase(this.state.phase),
      ...(this.state.constraints
        ? { constraints: this.state.constraints }
        : {}),
      ...(this.state.baseHead ? { baseHead: this.state.baseHead } : {}),
      ...(this.history.length > 0
        ? { history: this.history.map((entry) => ({ ...entry })) }
        : {}),
    };
    const review = copyReview(this.state.review);
    if (review) copy.review = review;
    return copy;
  }

  getHistory(): GoalHistoryEntry[] {
    return this.history.map((entry) => ({ ...entry }));
  }

  get phase(): GoalPhase | null {
    return this.state?.phase ?? null;
  }

  get status(): GoalStatus | null {
    return this.state ? statusFromPhase(this.state.phase) : null;
  }

  get revision(): number {
    return this.state?.revision ?? 0;
  }

  get isEmpty(): boolean {
    return this.state === null;
  }

  /** True only when the goal is active and eligible to run verification gates. */
  isArmed(): boolean {
    return (
      this.state !== null &&
      this.state.phase === "active" &&
      this.state.statement.length > 0
    );
  }

  private archiveIfCompleted(): void {
    if (
      !this.state ||
      this.state.phase !== "complete" ||
      !this.state.statement
    ) {
      return;
    }
    const provenance: GoalCompletionProvenance =
      this.state.review?.provenance ??
      (this.state.review?.state === "forced"
        ? "forced"
        : this.state.review?.state === "user-completed"
          ? "user-completed"
          : "reviewed");
    const entry: GoalHistoryEntry = {
      id: this.state.id,
      statement: this.state.statement,
      criteriaCount: this.state.items.length,
      provenance,
      completedAt: this.state.review?.updatedAt ?? new Date().toISOString(),
      ...(this.state.review?.lastSummary
        ? { summary: this.state.review.lastSummary }
        : {}),
    };
    this.history = [...this.history, entry].slice(-MAX_GOAL_HISTORY);
  }

  set(
    statement: string,
    opts?: {
      criteria?: readonly (string | GoalCriterionInput)[];
      constraints?: string;
      draft?: boolean;
      baseHead?: string;
    },
  ): GoalState {
    const nextStatement = normalizeLine(statement);
    const wasComplete = this.state?.phase === "complete";
    if (wasComplete) {
      this.archiveIfCompleted();
    }

    const carryItems =
      !wasComplete && this.state
        ? this.state.items.map((item) => ({
            ...copyCriterion(item),
            status: "pending" as const,
            evidence: undefined,
            source: undefined,
            checkedAt: undefined,
            exitCode: undefined,
            durationMs: undefined,
          }))
        : [];
    const items = opts?.criteria
      ? buildCriteriaItems(opts.criteria, carryItems)
      : carryItems.map((i) => ({
          id: i.id,
          text: i.text,
          ...(i.check ? { check: { ...i.check } } : {}),
          status: "pending" as const,
        }));

    const constraints =
      opts?.constraints !== undefined
        ? normalizeLine(opts.constraints)
        : !wasComplete
          ? this.state?.constraints
          : undefined;

    const phase: GoalPhase = opts?.draft || !nextStatement ? "draft" : "active";
    const id = wasComplete || !this.state ? newGoalId() : this.state.id;
    const revision = (this.state?.revision ?? 0) + 1;
    const baseHead =
      trimmedString(opts?.baseHead) ??
      (!wasComplete ? this.state?.baseHead : undefined);

    this.state = {
      id,
      revision,
      statement: nextStatement,
      criteria: items.map((i) => i.text),
      items,
      phase,
      status: statusFromPhase(phase),
      ...(constraints ? { constraints } : {}),
      ...(baseHead ? { baseHead } : {}),
      review: { state: "armed", attempts: 0 },
    };
    return this.get()!;
  }

  setBaseHead(head: string | undefined): void {
    if (!this.state) return;
    const cleaned = trimmedString(head);
    if (cleaned) {
      this.state = { ...this.state, baseHead: cleaned };
    }
  }

  start(baseHead?: string): {
    ok: boolean;
    error?: string;
    goal: GoalState | null;
  } {
    if (!this.state) {
      return { ok: false, error: "no goal set", goal: null };
    }
    if (!this.state.statement) {
      return {
        ok: false,
        error: "goal has no statement yet; run /goal <statement>",
        goal: this.get(),
      };
    }
    if (this.state.phase !== "draft") {
      return { ok: true, goal: this.get() };
    }
    const nextHead = trimmedString(baseHead) ?? this.state.baseHead;
    this.state = {
      ...this.state,
      revision: this.state.revision + 1,
      phase: "active",
      status: "active",
      ...(nextHead ? { baseHead: nextHead } : {}),
      review: freshReviewState(),
    };
    return { ok: true, goal: this.get() };
  }

  setCriteria(values: readonly (string | GoalCriterionInput)[]): GoalState {
    const existing = this.state?.items ?? [];
    const items = buildCriteriaItems(values, existing);
    const hasStatement = Boolean(this.state?.statement);
    const nextPhase: GoalPhase =
      !this.state || !hasStatement
        ? "draft"
        : this.state.phase === "paused"
          ? "paused"
          : this.state.phase === "draft"
            ? "draft"
            : "active";
    const revision = (this.state?.revision ?? 0) + 1;
    // Contract changed: invalidate stale review verdict/fingerprint so the new criteria are verified.
    const nextReview =
      this.state?.review !== undefined ? freshReviewState() : undefined;

    this.state = {
      id: this.state?.id ?? newGoalId(),
      revision,
      statement: this.state?.statement ?? "",
      criteria: items.map((i) => i.text),
      items,
      phase: nextPhase,
      status: statusFromPhase(nextPhase),
      ...(this.state?.constraints
        ? { constraints: this.state.constraints }
        : {}),
      ...(this.state?.baseHead ? { baseHead: this.state.baseHead } : {}),
      ...(nextReview ? { review: nextReview } : {}),
    };
    return this.get()!;
  }

  addCriterion(input: string | GoalCriterionInput): GoalState {
    const existing: GoalCriterionInput[] = (this.state?.items ?? []).map(
      (item) => ({
        id: item.id,
        text: item.text,
        ...(item.check ? { check: { ...item.check } } : {}),
      }),
    );
    return this.setCriteria([...existing, input]);
  }

  removeCriterion(idOrText: string): {
    removed: boolean;
    goal: GoalState | null;
  } {
    if (!this.state) return { removed: false, goal: null };
    const key = normalizeLine(idOrText).toLowerCase();
    const filtered = this.state.items.filter(
      (item) =>
        item.id.toLowerCase() !== key &&
        normalizeLine(item.text).toLowerCase() !== key,
    );
    if (filtered.length === this.state.items.length) {
      return { removed: false, goal: this.get() };
    }
    const goal = this.setCriteria(
      filtered.map((item) => ({
        id: item.id,
        text: item.text,
        ...(item.check ? { check: { ...item.check } } : {}),
      })),
    );
    return { removed: true, goal };
  }

  setConstraints(value: string): GoalState {
    const constraints = normalizeLine(value);
    const hasStatement = Boolean(this.state?.statement);
    const nextPhase: GoalPhase =
      !this.state || !hasStatement
        ? "draft"
        : this.state.phase === "paused"
          ? "paused"
          : this.state.phase === "draft"
            ? "draft"
            : "active";
    const revision = (this.state?.revision ?? 0) + 1;
    const nextReview =
      this.state?.review !== undefined ? freshReviewState() : undefined;

    this.state = {
      id: this.state?.id ?? newGoalId(),
      revision,
      statement: this.state?.statement ?? "",
      criteria: this.state ? this.state.items.map((i) => i.text) : [],
      items: this.state ? this.state.items.map(copyCriterion) : [],
      phase: nextPhase,
      status: statusFromPhase(nextPhase),
      ...(constraints ? { constraints } : {}),
      ...(this.state?.baseHead ? { baseHead: this.state.baseHead } : {}),
      ...(nextReview ? { review: nextReview } : {}),
    };
    return this.get()!;
  }

  /** Update a single criterion's live verification result (does not bump contract revision). */
  updateCriterionStatus(
    idOrText: string,
    update: Partial<
      Pick<
        GoalCriterion,
        | "status"
        | "evidence"
        | "source"
        | "checkedAt"
        | "exitCode"
        | "durationMs"
      >
    >,
  ): GoalState | null {
    if (!this.state) return null;
    const needle = normalizeLine(idOrText).toLowerCase();
    let changed = false;
    const nextItems = this.state.items.map((item) => {
      if (
        item.id.toLowerCase() !== needle &&
        normalizeLine(item.text).toLowerCase() !== needle
      ) {
        return copyCriterion(item);
      }
      changed = true;
      const merged: GoalCriterion = {
        ...copyCriterion(item),
        ...update,
      };
      if (update.evidence === undefined && "evidence" in update) {
        delete merged.evidence;
      }
      return merged;
    });
    if (!changed) return this.get();
    this.state = {
      ...this.state,
      items: nextItems,
      criteria: nextItems.map((i) => i.text),
    };
    return this.get();
  }

  pause(): GoalState | null {
    if (!this.state) return null;
    if (
      this.state.phase !== "active" &&
      this.state.phase !== "verifying" &&
      this.state.phase !== "needs_attention"
    ) {
      return this.get();
    }
    const review = copyReview(this.state.review);
    if (review && review.state === "verifying") {
      review.state = "armed";
      review.updatedAt = new Date().toISOString();
    }
    this.state = {
      ...this.state,
      revision: this.state.revision + 1,
      phase: "paused",
      status: "paused",
      ...(review ? { review } : {}),
    };
    return this.get();
  }

  resume(): GoalState | null {
    if (!this.state) return this.get();
    const exhausted =
      this.state.phase === "needs_attention" ||
      this.state.review?.state === "exhausted";
    if (this.state.phase === "paused" || exhausted) {
      this.state = {
        ...this.state,
        revision: this.state.revision + 1,
        phase: "active",
        status: "active",
        ...(exhausted ? { review: freshReviewState() } : {}),
      };
    }
    return this.get();
  }

  complete(opts?: {
    provenance?: GoalCompletionProvenance;
    summary?: string;
  }): GoalState | null {
    if (!this.state) return null;
    const provenance: GoalCompletionProvenance = opts?.provenance ?? "reviewed";
    const reviewState: GoalReviewStateName =
      provenance === "forced"
        ? "forced"
        : provenance === "user-completed"
          ? "user-completed"
          : "passed";
    const now = new Date().toISOString();
    const review: GoalReviewState = {
      ...(copyReview(this.state.review) ?? { state: "armed", attempts: 0 }),
      state: reviewState,
      provenance,
      ...(opts?.summary ? { lastSummary: opts.summary } : {}),
      updatedAt: now,
    };
    delete review.pendingEvidence;
    delete review.pendingCriteriaEvidence;
    const items = this.state.items.map((item) => {
      if (item.status === "passed") return copyCriterion(item);
      if (provenance === "user-completed" || provenance === "forced") {
        return {
          ...copyCriterion(item),
          status: "passed" as const,
          source: "user" as const,
          checkedAt: now,
        };
      }
      return copyCriterion(item);
    });
    this.state = {
      ...this.state,
      revision: this.state.revision + 1,
      items,
      criteria: items.map((i) => i.text),
      phase: "complete",
      status: "complete",
      review,
    };
    return this.get();
  }

  recordReview(patch: Partial<GoalReviewState>): GoalState {
    if (!this.state) {
      this.state = {
        id: newGoalId(),
        revision: 1,
        statement: "",
        criteria: [],
        items: [],
        phase: "draft",
        status: "active",
      };
    }
    const current: GoalReviewState = copyReview(this.state.review) ?? {
      state: "armed",
      attempts: 0,
    };
    const review: GoalReviewState = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    if (
      review.rounds &&
      review.rounds.length > MAX_GOAL_REVIEW_HISTORY_ROUNDS
    ) {
      review.rounds = review.rounds.slice(-MAX_GOAL_REVIEW_HISTORY_ROUNDS);
    }
    const record = review as unknown as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (record[key] === undefined) delete record[key];
    }

    let phase = this.state.phase;
    if (phase !== "paused" && phase !== "complete" && phase !== "draft") {
      if (review.state === "verifying") phase = "verifying";
      else if (review.state === "exhausted") phase = "needs_attention";
      else if (review.state === "armed") phase = "active";
    }

    this.state = {
      ...this.state,
      phase,
      status: statusFromPhase(phase),
      review,
    };
    return this.get()!;
  }

  appendReviewRound(round: GoalReviewRoundRecord): GoalState {
    const existing = this.state?.review?.rounds ?? [];
    const nextRounds = [...existing, round].slice(
      -MAX_GOAL_REVIEW_HISTORY_ROUNDS,
    );
    return this.recordReview({ rounds: nextRounds });
  }

  requestCompletion(
    evidence?: string,
    criteriaEvidence?: Record<string, string>,
  ): GoalState {
    if (!this.state) {
      this.state = {
        id: newGoalId(),
        revision: 1,
        statement: "",
        criteria: [],
        items: [],
        phase: "draft",
        status: "active",
      };
    }
    const review: GoalReviewState = copyReview(this.state.review) ?? {
      state: "armed",
      attempts: 0,
    };
    const pendingEvidence = normalizeLine(evidence ?? "");
    if (pendingEvidence) review.pendingEvidence = pendingEvidence;
    else delete review.pendingEvidence;

    const normalizedMap = normalizeCriteriaEvidenceMap(criteriaEvidence);
    if (normalizedMap) review.pendingCriteriaEvidence = normalizedMap;
    else delete review.pendingCriteriaEvidence;

    review.updatedAt = new Date().toISOString();
    this.state = { ...this.state, review };
    return this.get()!;
  }

  rearmReview(): GoalState {
    if (!this.state) {
      this.state = {
        id: newGoalId(),
        revision: 1,
        statement: "",
        criteria: [],
        items: [],
        phase: "draft",
        status: "active",
      };
    }
    const nextPhase: GoalPhase =
      this.state.phase === "needs_attention" ? "active" : this.state.phase;
    this.state = {
      ...this.state,
      revision: this.state.revision + 1,
      phase: nextPhase,
      status: statusFromPhase(nextPhase),
      review: freshReviewState(),
    };
    return this.get()!;
  }

  /**
   * Crash/reload safety: if a persisted goal was left mid-verification when the
   * daemon or process exited, normalize it cleanly back to `active` + `armed`.
   */
  recoverInterruptedReview(): boolean {
    if (!this.state) return false;
    if (
      this.state.phase !== "verifying" &&
      this.state.review?.state !== "verifying"
    ) {
      return false;
    }
    const now = new Date().toISOString();
    const review: GoalReviewState = {
      ...(copyReview(this.state.review) ?? { state: "armed", attempts: 0 }),
      state: "armed",
      interruptedAt: now,
      updatedAt: now,
    };
    const items = this.state.items.map((item) =>
      item.status === "running"
        ? { ...copyCriterion(item), status: "pending" as const }
        : copyCriterion(item),
    );
    const nextPhase: GoalPhase =
      this.state.phase === "verifying"
        ? this.state.statement
          ? "active"
          : "draft"
        : this.state.phase;
    this.state = {
      ...this.state,
      items,
      criteria: items.map((i) => i.text),
      phase: nextPhase,
      status: statusFromPhase(nextPhase),
      review,
    };
    return true;
  }

  clear(): void {
    if (this.state?.phase === "complete") {
      this.archiveIfCompleted();
    }
    this.state = null;
  }

  replace(value: unknown, history?: unknown): void {
    const loaded = GoalStore.fromJSON(value, history);
    this.state = loaded.state;
    this.history = loaded.history;
  }

  /**
   * Stable user-owned goal contract for the cached system context block.
   * Deliberately omits volatile verification progress so prompt caching holds.
   */
  renderForPrompt(): string | null {
    if (!this.state) return null;
    const lines = [
      "## Current goal",
      `Statement: ${this.state.statement || "(draft — awaiting statement)"}`,
      `Phase: ${this.state.phase} (status: ${statusFromPhase(this.state.phase)})`,
      "Success criteria:",
      ...(this.state.items.length
        ? this.state.items.map(
            (item) =>
              `- [${item.id}] ${item.text}${item.check ? ` (check: \`${item.check.command}\`)` : ""}`,
          )
        : ["- (none declared)"]),
    ];
    if (this.state.constraints) {
      lines.push(`Constraints: ${this.state.constraints}`);
    }
    if (this.state.phase === "draft") {
      lines.push(
        "The goal is currently a draft: do not treat it as an active completion contract until the user starts it.",
      );
    }
    if (this.state.phase === "paused") {
      lines.push(
        "The goal is paused: do not start new work until the user resumes it.",
      );
    }
    if (this.state.phase === "needs_attention") {
      lines.push(
        "Independent goal verification needs user attention: do not claim the goal is complete; the user must resume, complete, or clear it.",
      );
    }
    lines.push(
      "The statement, criteria, status, and constraints are user-owned. Do not rewrite them; use the goal tool to read criteria IDs/statuses or to request completion with per-criterion evidence; deterministic checks and independent review must approve completion before the goal closes.",
    );
    return lines.join("\n");
  }

  /**
   * Volatile verification progress (per-criterion status + latest findings)
   * injected in the dynamic context tail so it never busts the cached prefix.
   */
  renderDynamicStatusForPrompt(): string | null {
    if (!this.state) return null;
    const lines: string[] = [];
    const checkedItems = this.state.items.filter((i) => i.status !== "pending");
    if (checkedItems.length > 0) {
      lines.push("Goal criteria verification status:");
      for (const item of this.state.items) {
        const badge = criterionBadge(item, this.state.phase === "complete");
        lines.push(
          `- [${badge}] ${item.id}: ${item.text} (${item.status})${item.evidence ? ` — ${item.evidence.slice(0, 180)}` : ""}`,
        );
      }
    }
    if (
      this.state.review?.pendingEvidence ||
      this.state.review?.pendingCriteriaEvidence
    ) {
      lines.push("Completion has been requested and is pending verification.");
    }
    const lastRound = this.state.review?.rounds?.at(-1);
    if (
      lastRound &&
      lastRound.verdict !== "PROMISE-DONE" &&
      lastRound.findings &&
      lastRound.findings.length > 0
    ) {
      lines.push(`Open findings from review round ${lastRound.round}:`);
      for (const f of lastRound.findings.slice(0, 8)) {
        const where = f.file
          ? `${f.file}${f.line ? `:${f.line}` : ""}`
          : "workspace";
        lines.push(
          `- [${f.severity}] ${where}: ${f.issue}${f.fix ? ` (fix: ${f.fix})` : ""}`,
        );
      }
    }
    return lines.length > 0 ? lines.join("\n") : null;
  }

  toJSON(): GoalState | null {
    return this.get();
  }

  static fromJSON(value: unknown, historyValue?: unknown): GoalStore {
    const store = new GoalStore();

    const loadHistory = (raw: unknown): void => {
      if (!Array.isArray(raw)) return;
      store.history = raw
        .map(normalizeHistoryEntry)
        .filter((e): e is GoalHistoryEntry => e !== null)
        .slice(-MAX_GOAL_HISTORY);
    };
    loadHistory(historyValue);

    if (!value || typeof value !== "object") return store;
    const record = value as Record<string, unknown>;
    if (!historyValue && Array.isArray(record.history)) {
      loadHistory(record.history);
    }

    const statement = normalizeLine(record.statement);
    const review = normalizeReview(record.review);
    const legacyStatus = normalizeStatus(record.status);
    const phase: GoalPhase =
      typeof record.phase === "string" && PHASES.has(record.phase as GoalPhase)
        ? (record.phase as GoalPhase)
        : derivePhaseFromLegacy(statement, legacyStatus, review);

    const usedIds = new Set<string>();
    const rawItems = Array.isArray(record.items)
      ? record.items
      : Array.isArray(record.criteria)
        ? record.criteria
        : [];
    const items = rawItems
      .map((entry, idx) => normalizeCriterionItem(entry, idx, usedIds))
      .filter((item): item is GoalCriterion => item !== null);

    const id = trimmedString(record.id) ?? newGoalId();
    const revision =
      typeof record.revision === "number" &&
      Number.isFinite(record.revision) &&
      record.revision >= 1
        ? Math.floor(record.revision)
        : 1;
    const baseHead = trimmedString(record.baseHead);

    store.state = {
      id,
      revision,
      statement,
      criteria: items.map((i) => i.text),
      items,
      phase,
      status: statusFromPhase(phase),
      ...(typeof record.constraints === "string" && record.constraints.trim()
        ? { constraints: normalizeLine(record.constraints) }
        : {}),
      ...(baseHead ? { baseHead } : {}),
      ...(review ? { review } : {}),
    };
    return store;
  }
}

export interface CompletionCheck {
  complete: boolean;
  /** Criteria with no supporting evidence. */
  unmet: string[];
}

function normalized(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * One criterion is satisfied by explicit evidence that names it. Shared by
 * the goal tool's completion gate and the runtime's goal review gate.
 */
export function criterionSatisfied(
  criterion: string,
  evidence?: string,
): boolean {
  const needle = normalized(criterion);
  if (!needle) return false;
  return normalized(evidence ?? "").includes(needle);
}

/**
 * Soft local completion pre-filter.
 *
 * A criterion passes when:
 * - it is already verified (`item.status === "passed"`), OR
 * - structured `criteriaEvidence` maps its `id` or `text` to non-empty evidence, OR
 * - legacy `evidence` text names the criterion, OR
 * - `skipCommandChecks` is true and the criterion has a Tier-1 deterministic check
 *   (which will be executed directly rather than demanding verbatim prose).
 */
export function checkGoalCompletion(
  goal: GoalState | null,
  evidence?: string,
  opts?: {
    criteriaEvidence?: Record<string, string>;
    skipCommandChecks?: boolean;
  },
): CompletionCheck {
  if (!goal) return { complete: false, unmet: [] };
  const items: GoalCriterion[] =
    Array.isArray(goal.items) && goal.items.length > 0
      ? goal.items
      : goal.criteria.map((text, idx) => ({
          id: `c${idx + 1}`,
          text,
          status: "pending",
        }));

  const byKey = new Map<string, string>();
  if (opts?.criteriaEvidence) {
    for (const [k, v] of Object.entries(opts.criteriaEvidence)) {
      const cleaned = normalized(v);
      if (cleaned) byKey.set(normalized(k), cleaned);
    }
  }

  const unmet: string[] = [];
  for (const item of items) {
    if (item.status === "passed") continue;
    if (opts?.skipCommandChecks && item.check) continue;
    if (byKey.has(normalized(item.id)) || byKey.has(normalized(item.text))) {
      continue;
    }
    if (criterionSatisfied(item.text, evidence)) continue;
    unmet.push(item.text);
  }
  return { complete: unmet.length === 0, unmet };
}

/**
 * Tokenize inline flags (`--criteria`, `--check`, `--constraints`, `--draft`)
 * out of a `/goal <statement> ...` command line, supporting quoted values.
 */
function parseInlineGoalFlags(raw: string): {
  statement: string;
  criteria: GoalCriterionInput[];
  constraints?: string;
  draft: boolean;
} {
  // Split into tokens respecting single/double quotes while preserving unquoted text.
  const tokens: Array<{ value: string; quoted: boolean }> = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i]!)) i++;
    if (i >= raw.length) break;
    const ch = raw[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let buf = "";
      while (i < raw.length && raw[i] !== quote) {
        if (raw[i] === "\\" && i + 1 < raw.length && raw[i + 1] === quote) {
          buf += quote;
          i += 2;
        } else {
          buf += raw[i++];
        }
      }
      if (i < raw.length && raw[i] === quote) i++;
      tokens.push({ value: buf, quoted: true });
    } else {
      let buf = "";
      while (i < raw.length && !/\s/.test(raw[i]!)) {
        buf += raw[i++];
      }
      tokens.push({ value: buf, quoted: false });
    }
  }

  const statementParts: string[] = [];
  const criteria: GoalCriterionInput[] = [];
  let constraints: string | undefined;
  let draft = false;

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    if (!tok.quoted && tok.value === "--draft") {
      draft = true;
      continue;
    }
    if (!tok.quoted && tok.value === "--criteria" && idx + 1 < tokens.length) {
      const val = tokens[++idx]!.value;
      for (const piece of val.split(/\r?\n|;/)) {
        const parsed = parseCriterionString(piece);
        if (parsed) criteria.push(parsed);
      }
      continue;
    }
    if (!tok.quoted && tok.value === "--check" && idx + 1 < tokens.length) {
      const cmd = normalizeLine(tokens[++idx]!.value);
      if (cmd) {
        criteria.push({
          text: cmd,
          check: { kind: "command", command: cmd },
        });
      }
      continue;
    }
    if (
      !tok.quoted &&
      tok.value === "--constraints" &&
      idx + 1 < tokens.length
    ) {
      constraints = normalizeLine(tokens[++idx]!.value);
      continue;
    }
    statementParts.push(tok.value);
  }

  return {
    statement: normalizeLine(statementParts.join(" ")),
    criteria,
    ...(constraints !== undefined ? { constraints } : {}),
    draft,
  };
}

export const GOAL_COMMAND_USAGE =
  'usage: /goal <statement> [--criteria "a; b"] [--check "cmd"] [--constraints "..."] [--draft] | criteria <list> | add-criterion <text> [--check <cmd>] | rm-criterion <id> | constraints [text] | pause | resume | start | verify | complete [--force] [evidence] | clear | history | new | status';

const SINGLE_WORD_VERBS = new Set([
  "status",
  "pause",
  "resume",
  "start",
  "verify",
  "clear",
  "history",
  "new",
  "edit",
]);

/**
 * Single-source `/goal` command parser shared across daemon, TUI, Web, and CLI.
 *
 * Direct `/goal <statement>` works without typing `set`. Single-word control
 * verbs (`pause`, `resume`, `verify`, `clear`, `start`, `status`, `history`,
 * `new`, `edit`) only trigger when passed alone, so `/goal pause the poller`
 * sets the goal statement `"pause the poller"`.
 */
export function parseGoalCommand(args?: string): ParsedGoalCommand {
  const trimmed = (args ?? "").trim();
  if (!trimmed) return { kind: "status" };

  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  const first = match?.[1] ?? "";
  const firstLower = first.toLowerCase();
  const rest = (match?.[2] ?? "").trim();

  if (SINGLE_WORD_VERBS.has(firstLower) && !rest) {
    if (firstLower === "new" || firstLower === "edit") {
      return { kind: "compose" };
    }
    return {
      kind: firstLower as
        | "status"
        | "pause"
        | "resume"
        | "start"
        | "verify"
        | "clear"
        | "history",
    };
  }

  if (firstLower === "--") {
    if (!rest) return { kind: "error", message: GOAL_COMMAND_USAGE };
    const parsed = parseInlineGoalFlags(rest);
    if (!parsed.statement)
      return { kind: "error", message: GOAL_COMMAND_USAGE };
    return {
      kind: "set",
      statement: parsed.statement,
      ...(parsed.criteria.length > 0 ? { criteria: parsed.criteria } : {}),
      ...(parsed.constraints !== undefined
        ? { constraints: parsed.constraints }
        : {}),
      ...(parsed.draft ? { draft: true } : {}),
    };
  }

  if (firstLower === "set" || firstLower === "draft") {
    if (!rest) return { kind: "error", message: GOAL_COMMAND_USAGE };
    const parsed = parseInlineGoalFlags(rest);
    if (!parsed.statement)
      return { kind: "error", message: GOAL_COMMAND_USAGE };
    return {
      kind: "set",
      statement: parsed.statement,
      ...(parsed.criteria.length > 0 ? { criteria: parsed.criteria } : {}),
      ...(parsed.constraints !== undefined
        ? { constraints: parsed.constraints }
        : {}),
      ...(firstLower === "draft" || parsed.draft ? { draft: true } : {}),
    };
  }

  if (firstLower === "criteria") {
    if (!rest) return { kind: "error", message: GOAL_COMMAND_USAGE };
    const criteria = rest
      .split(/\r?\n|;/)
      .map((line) => parseCriterionString(line))
      .filter((item): item is GoalCriterionInput => item !== null);
    return { kind: "criteria", criteria };
  }

  if (firstLower === "add-criterion") {
    if (!rest) return { kind: "error", message: GOAL_COMMAND_USAGE };
    const checkMatch = /^([\s\S]*?)\s+--check\s+([\s\S]+)$/.exec(rest);
    if (checkMatch) {
      const label = normalizeLine(checkMatch[1]);
      const cmd = normalizeLine(checkMatch[2]!.replace(/^["']|["']$/g, ""));
      if (!cmd) return { kind: "error", message: GOAL_COMMAND_USAGE };
      return {
        kind: "add_criterion",
        criterion: {
          text: label || cmd,
          check: { kind: "command", command: cmd },
        },
      };
    }
    const parsed = parseCriterionString(rest);
    if (!parsed) return { kind: "error", message: GOAL_COMMAND_USAGE };
    return { kind: "add_criterion", criterion: parsed };
  }

  if (firstLower === "rm-criterion") {
    if (!rest) return { kind: "error", message: GOAL_COMMAND_USAGE };
    return { kind: "remove_criterion", id: rest };
  }

  if (firstLower === "constraints") {
    return { kind: "constraints", constraints: rest };
  }

  if (firstLower === "complete") {
    const force = rest === "--force" || rest.startsWith("--force ");
    const evidence = force ? rest.slice("--force".length).trim() : rest;
    return {
      kind: "complete",
      force,
      ...(evidence ? { evidence } : {}),
    };
  }

  // Default: `/goal <statement> [--criteria ...] [--check ...] [--constraints ...] [--draft]`
  const parsed = parseInlineGoalFlags(trimmed);
  if (!parsed.statement) return { kind: "error", message: GOAL_COMMAND_USAGE };
  return {
    kind: "set",
    statement: parsed.statement,
    ...(parsed.criteria.length > 0 ? { criteria: parsed.criteria } : {}),
    ...(parsed.constraints !== undefined
      ? { constraints: parsed.constraints }
      : {}),
    ...(parsed.draft ? { draft: true } : {}),
  };
}

/** Canonical human-readable status rendering shared by CLI, TUI, and daemon. */
export function formatGoalStatus(
  goal: GoalState | null,
  history?: readonly GoalHistoryEntry[],
): string {
  if (!goal) {
    const count = history?.length ?? 0;
    return count > 0
      ? `no active goal (${count} completed in session — run /goal history)`
      : "no goal set";
  }
  const lines = [
    `Goal: ${goal.statement || "(draft — no statement yet)"}`,
    `Status: ${goal.phase === "needs_attention" ? "needs_attention (active)" : goal.phase === "draft" ? "draft" : goal.status}`,
    "Success criteria:",
    ...(goal.items.length
      ? goal.items.map((item) => {
          const badge = criterionBadge(item, goal.phase === "complete");
          const checkTag = item.check ? ` [cmd: ${item.check.command}]` : "";
          return `  [${badge}] (${item.id}) ${item.text}${checkTag}`;
        })
      : ["  - (none declared)"]),
  ];
  if (goal.constraints) lines.push(`Constraints: ${goal.constraints}`);
  if (goal.review) {
    lines.push(`Review: ${formatGoalReviewLine(goal.review)}`);
    if (goal.review.lastSummary) {
      lines.push(`Review summary: ${goal.review.lastSummary}`);
    }
    const lastRound = goal.review.rounds?.at(-1);
    if (
      lastRound &&
      lastRound.verdict !== "PROMISE-DONE" &&
      lastRound.findings &&
      lastRound.findings.length > 0
    ) {
      lines.push("Open findings:");
      for (const f of lastRound.findings.slice(0, 5)) {
        const where = f.file
          ? `${f.file}${f.line ? `:${f.line}` : ""}`
          : "workspace";
        lines.push(`  - [${f.severity}] ${where}: ${f.issue}`);
      }
    }
  }
  if (!goal.items.length) {
    lines.push(
      "Review: no criteria declared — review judges the statement only",
    );
  }
  if (goal.phase === "draft") {
    lines.push(
      "Draft goal: add criteria/constraints or run /goal start (or /goal <statement>) to begin.",
    );
  }
  if (goal.phase === "needs_attention" || goal.review?.state === "exhausted") {
    lines.push(
      "Review exhausted: /goal resume re-verifies, /goal verify re-checks now, /goal complete accepts, /goal clear drops",
    );
  }
  const histCount = (history ?? goal.history)?.length ?? 0;
  if (histCount > 0) {
    lines.push(`History: ${histCount} completed goal(s) (/goal history)`);
  }
  return lines.join("\n");
}

export function formatGoalHistory(
  history: readonly GoalHistoryEntry[],
): string {
  if (history.length === 0) return "no completed goals in this session";
  return [
    "Completed goals:",
    ...history.map(
      (entry, idx) =>
        `  ${idx + 1}. ${entry.statement} [${entry.provenance}, ${entry.criteriaCount} criteria] (${entry.completedAt})${entry.summary ? ` — ${entry.summary}` : ""}`,
    ),
  ].join("\n");
}
