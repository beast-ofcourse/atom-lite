import type { TodoItem } from "./todos.js";

export const GOAL_STATUSES = ["active", "paused", "complete"] as const;

export type GoalStatus = (typeof GOAL_STATUSES)[number];

export type GoalReviewStateName =
  "armed" | "verifying" | "passed" | "exhausted" | "forced" | "user-completed";

export type GoalReviewVerdict = "PROMISE-DONE" | "NOT-YET" | "INCONCLUSIVE";

export interface GoalReviewState {
  state: GoalReviewStateName;
  attempts: number;
  fingerprint?: string;
  lastVerdict?: GoalReviewVerdict;
  lastSummary?: string;
  pendingEvidence?: string;
  updatedAt?: string;
}

export interface GoalState {
  /** Single-line, user-owned statement of the task. */
  statement: string;
  /** User-owned success criteria that define "done". */
  criteria: string[];
  status: GoalStatus;
  /** Optional user-owned constraints on how the task may be approached. */
  constraints?: string;
  review?: GoalReviewState;
}

const STATUSES: ReadonlySet<GoalStatus> = new Set(GOAL_STATUSES);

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

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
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
  const updatedAt = trimmedString(record.updatedAt);
  if (updatedAt) review.updatedAt = updatedAt;
  return review;
}

function copyReview(
  review: GoalReviewState | undefined,
): GoalReviewState | undefined {
  return review ? { ...review } : undefined;
}

function freshReviewState(): GoalReviewState {
  return { state: "armed", attempts: 0, updatedAt: new Date().toISOString() };
}

/** One-line rendering shared by the panel and status output. */
export function formatGoalReviewLine(review: GoalReviewState): string {
  const label =
    review.state === "armed" && review.lastVerdict
      ? `failed (${review.lastVerdict})`
      : review.state;
  const parts = [label];
  if (review.state !== "armed" && review.lastVerdict)
    parts.push(review.lastVerdict);
  if (review.attempts > 0) parts.push(`attempts ${review.attempts}`);
  return parts.join(" · ");
}

function normalizeLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function normalizeStatus(value: unknown): GoalStatus {
  return typeof value === "string" && STATUSES.has(value as GoalStatus)
    ? (value as GoalStatus)
    : "active";
}

/**
 * Durable statement of what a long-running task is and what success means.
 *
 * The goal is session state, independent of message history. It is owned by
 * the user through the `/goal` command; the model may only read it and mark it
 * complete with evidence. Keeping it separate from the task ledger is
 * deliberate: an anchor that can be edited like an ordinary todo drifts.
 */
export class GoalStore {
  private state: GoalState | null = null;

  get(): GoalState | null {
    if (!this.state) return null;
    const copy: GoalState = {
      ...this.state,
      criteria: [...this.state.criteria],
    };
    const review = copyReview(this.state.review);
    if (review) copy.review = review;
    else delete copy.review;
    return copy;
  }

  get status(): GoalStatus | null {
    return this.state?.status ?? null;
  }

  get isEmpty(): boolean {
    return this.state === null;
  }

  set(statement: string): GoalState {
    const next = normalizeLine(statement);
    this.state = {
      statement: next,
      criteria: this.state?.criteria ? [...this.state.criteria] : [],
      status: "active",
      ...(this.state?.constraints
        ? { constraints: this.state.constraints }
        : {}),
      review: { state: "armed", attempts: 0 },
    };
    return this.get()!;
  }

  setCriteria(values: string[]): GoalState {
    const criteria = values
      .flatMap((value) => String(value).split(/\r?\n/))
      .map((value) => normalizeLine(value))
      .filter(
        (value, index, all) => value !== "" && all.indexOf(value) === index,
      );
    const base: GoalState = this.state
      ? { ...this.state, criteria: [...this.state.criteria] }
      : { statement: "", criteria: [], status: "active" };
    const review = copyReview(base.review);
    this.state = {
      statement: base.statement,
      criteria,
      status: base.status === "paused" ? "paused" : "active",
      ...(base.constraints ? { constraints: base.constraints } : {}),
      ...(review ? { review } : {}),
    };
    return this.get()!;
  }

  setConstraints(value: string): GoalState {
    const constraints = normalizeLine(value);
    const base: GoalState = this.state
      ? { ...this.state, criteria: [...this.state.criteria] }
      : { statement: "", criteria: [], status: "active" };
    const review = copyReview(base.review);
    this.state = {
      statement: base.statement,
      criteria: base.criteria,
      status: base.status,
      ...(constraints ? { constraints } : {}),
      ...(review ? { review } : {}),
    };
    return this.get()!;
  }

  pause(): GoalState | null {
    if (!this.state || this.state.status !== "active") return this.get();
    this.state = { ...this.state, status: "paused" };
    return this.get();
  }

  resume(): GoalState | null {
    if (!this.state) return this.get();
    const exhausted = this.state.review?.state === "exhausted";
    if (this.state.status === "paused" || exhausted) {
      this.state = {
        ...this.state,
        status: "active",
        ...(exhausted ? { review: freshReviewState() } : {}),
      };
    }
    return this.get();
  }

  complete(opts?: {
    provenance?: "reviewed" | "user-completed" | "forced";
  }): GoalState | null {
    if (!this.state) return null;
    const review: GoalReviewState = {
      ...(copyReview(this.state.review) ?? { state: "armed", attempts: 0 }),
      state:
        opts?.provenance === "forced"
          ? "forced"
          : opts?.provenance === "user-completed"
            ? "user-completed"
            : "passed",
      updatedAt: new Date().toISOString(),
    };
    delete review.pendingEvidence;
    this.state = { ...this.state, status: "complete", review };
    return this.get();
  }

  recordReview(patch: Partial<GoalReviewState>): GoalState {
    if (!this.state) {
      this.state = { statement: "", criteria: [], status: "active" };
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
    const record = review as unknown as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (record[key] === undefined) delete record[key];
    }
    this.state = { ...this.state, review };
    return this.get()!;
  }

  requestCompletion(evidence?: string): GoalState {
    if (!this.state) {
      this.state = { statement: "", criteria: [], status: "active" };
    }
    const review: GoalReviewState = copyReview(this.state.review) ?? {
      state: "armed",
      attempts: 0,
    };
    const pendingEvidence = normalizeLine(evidence ?? "");
    if (pendingEvidence) review.pendingEvidence = pendingEvidence;
    else delete review.pendingEvidence;
    review.updatedAt = new Date().toISOString();
    this.state = { ...this.state, review };
    return this.get()!;
  }

  rearmReview(): GoalState {
    if (!this.state) {
      this.state = { statement: "", criteria: [], status: "active" };
    }
    this.state = { ...this.state, review: freshReviewState() };
    return this.get()!;
  }

  clear(): void {
    this.state = null;
  }

  replace(value: unknown): void {
    this.state = GoalStore.fromJSON(value).get();
  }

  renderForPrompt(): string | null {
    if (!this.state) return null;
    const lines = [
      "## Current goal",
      `Statement: ${this.state.statement}`,
      `Status: ${this.state.status}`,
      "Success criteria:",
      ...(this.state.criteria.length
        ? this.state.criteria.map((criterion) => `- ${criterion}`)
        : ["- (none declared)"]),
    ];
    if (this.state.constraints) {
      lines.push(`Constraints: ${this.state.constraints}`);
    }
    if (this.state.status === "paused") {
      lines.push(
        "The goal is paused: do not start new work until the user resumes it.",
      );
    }
    if (this.state.review?.pendingEvidence) {
      lines.push(
        "Completion has been requested and is pending independent review.",
      );
    }
    if (this.state.review?.state === "exhausted") {
      lines.push(
        "Independent goal review is exhausted: do not claim the goal is complete; the user must resume, complete, or clear it.",
      );
    }
    lines.push(
      "The statement, criteria, status, and constraints are user-owned. Do not rewrite them; use the goal tool to read the goal or to request completion with evidence; an independent review must approve completion before the goal closes.",
    );
    return lines.join("\n");
  }

  toJSON(): GoalState | null {
    return this.get();
  }

  static fromJSON(value: unknown): GoalStore {
    const store = new GoalStore();
    if (!value || typeof value !== "object") return store;
    const record = value as Record<string, unknown>;
    const statement = normalizeLine(record.statement);
    const criteria = Array.isArray(record.criteria) ? record.criteria : [];
    const review = normalizeReview(record.review);
    store.state = {
      statement,
      criteria: criteria.map((c) => normalizeLine(c)).filter((c) => c !== ""),
      status: normalizeStatus(record.status),
      ...(typeof record.constraints === "string" && record.constraints.trim()
        ? { constraints: normalizeLine(record.constraints) }
        : {}),
      ...(review ? { review } : {}),
    };
    return store;
  }
}

export interface CompletionCheck {
  complete: boolean;
  /** Criteria with neither a completed todo nor supporting evidence. */
  unmet: string[];
}

function normalized(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * One criterion is satisfied by a completed todo that names it (in content or
 * verification) or by explicit evidence that names it. Shared by the goal
 * tool's completion gate and the TUI panel's progress markers.
 */
export function criterionSatisfied(
  criterion: string,
  todos: TodoItem[],
  evidence?: string,
): boolean {
  const needle = normalized(criterion);
  if (!needle) return false;
  return (
    todos.some(
      (item) =>
        item.status === "completed" &&
        (normalized(item.content) === needle ||
          normalized(item.verification ?? "").includes(needle)),
    ) || normalized(evidence ?? "").includes(needle)
  );
}

/**
 * Soft completion gate. A criterion is satisfied when a completed todo
 * describes it, that todo's verification names it, or the caller supplies
 * explicit evidence that names it. The gate blocks the completion call, not
 * the run.
 */
export function checkGoalCompletion(
  goal: GoalState | null,
  todos: TodoItem[],
  evidence?: string,
): CompletionCheck {
  if (!goal) return { complete: false, unmet: [] };
  const unmet = goal.criteria.filter(
    (criterion) => !criterionSatisfied(criterion, todos, evidence),
  );
  return { complete: unmet.length === 0, unmet };
}
