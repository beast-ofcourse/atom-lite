import type { AgentEvent, AgentSession, SessionEventLike } from "./types.js";
import type { ContextStaticState } from "../context/manager.js";
import type { GoalConfig } from "../config/schema.js";
import { GOAL_FEEDBACK_ENTRY_TYPE } from "../sessions/tree.js";
import {
  GoalStore,
  checkGoalCompletion,
  type GoalCriterionInput,
  type GoalHistoryEntry,
  type GoalState,
} from "../runtime/goal.js";
import {
  buildGoalReviewPacket,
  captureGitHeadAsync,
  collectChangeEvidenceAsync,
  computeWorkFingerprintAsync,
  parseGoalVerdict,
  runGoalChecks,
  validateGoalVerdict,
  type GoalCheckResult,
  type GoalReviewerSpawner,
  type ValidatedGoalVerdict,
} from "../runtime/goal-review.js";

export const MAX_GOAL_REVIEW_ROUNDS = 2;
export const MAX_GOAL_LOCAL_NUDGES = 3;
export const MAX_GOAL_CHECK_FIX_ROUNDS = 3;

/** The minimal session surface needed to append goal state events. */
export type GoalEventSession = Pick<AgentSession, "appendEvent">;

export type GoalReviewGateDecision =
  | { readonly action: "deliver"; readonly text: string }
  | { readonly action: "continue" }
  | { readonly action: "paused" };

export interface GoalMutationSnapshot {
  readonly status: GoalState["status"] | null;
  readonly phase: GoalState["phase"] | null;
  readonly reviewJson: string;
}

export interface GoalGateControllerOptions {
  workspace: string;
  goalStore?: GoalStore;
  goalReviewer?: GoalReviewerSpawner;
  goalConfig?: Partial<GoalConfig>;
  shellPath?: string;
  emitEvent: (event: AgentEvent) => void;
}

export interface GoalReviewGateParams {
  session: AgentSession;
  finalText: string;
  signal: AbortSignal;
  changedPaths: ReadonlySet<string> | readonly string[];
  bashCommands: readonly string[];
  budget: { localNudges: number; checkFixRounds?: number };
}

export function goalReviewExhaustedText(
  rounds: number,
  summary?: string,
): string {
  return `\n\nGoal not verified: independent review did not pass after ${rounds} round(s)${summary ? ` — ${summary}` : ""}. The goal remains active. Run /goal resume to re-verify, /goal complete to accept as-is, or /goal clear to drop it.`;
}

export function formatGoalReviewFindings(
  verdict: ValidatedGoalVerdict,
): string {
  const lines: string[] = [];
  if (verdict.reason) lines.push(`Reason: ${verdict.reason}`);
  for (const finding of verdict.findings) {
    const where = finding.file
      ? `${finding.file}${finding.line ? `:${finding.line}` : ""}`
      : "workspace";
    lines.push(
      `[${finding.severity}] ${where}: ${finding.issue}${finding.fix ? ` Fix: ${finding.fix}` : ""}`,
    );
  }
  for (const criterion of verdict.criteria) {
    if (!criterion.met) lines.push(`Unmet criterion: ${criterion.criterion}`);
  }
  if (lines.length === 0)
    lines.push(verdict.summary || "No findings supplied.");
  return lines.join("\n");
}

function formatCheckFailures(results: readonly GoalCheckResult[]): string {
  const failed = results.filter((r) => !r.passed);
  return failed
    .map((r) => {
      const code = r.timedOut ? "timed out" : `exit ${r.exitCode ?? "null"}`;
      return [
        `- [${r.criterionId}] ${r.criterionText} (\`${r.command}\` failed: ${code})`,
        ...(r.outputTail ? [`  Output:\n${r.outputTail.slice(0, 1500)}`] : []),
      ].join("\n");
    })
    .join("\n");
}

function activeSessionEvents(session: unknown): SessionEventLike[] | undefined {
  const events = (session as { events?: unknown } | null | undefined)?.events;
  if (Array.isArray(events)) return events as SessionEventLike[];
  const getActivePath = (
    session as { getActivePath?: unknown } | null | undefined
  )?.getActivePath;
  if (typeof getActivePath === "function") {
    try {
      const path = (getActivePath as () => unknown).call(session);
      if (Array.isArray(path)) return path as SessionEventLike[];
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function latestGoalEvent(
  session: unknown,
): { goal?: unknown; history?: unknown } | undefined {
  const events = activeSessionEvents(session);
  if (!events) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === "goal_updated") {
      return events[i] as { goal?: unknown; history?: unknown };
    }
  }
  return undefined;
}

/**
 * Append goal verification feedback into model context without polluting
 * human `session.messages` (preserves `/undo`, exports, and turn counts).
 * Falls back to `appendMessage` only for minimal mock sessions that lack `appendEvent`.
 */
function appendGoalFeedback(
  session: AgentSession,
  kind: "nudge" | "check_failed" | "review_findings",
  text: string,
): void {
  const hasEventsProjection =
    Array.isArray((session as { events?: unknown }).events) ||
    typeof (session as { getContextMessages?: unknown }).getContextMessages ===
      "function";
  if (typeof session.appendEvent === "function" && hasEventsProjection) {
    session.appendEvent({
      type: GOAL_FEEDBACK_ENTRY_TYPE,
      kind,
      content: text,
    });
    return;
  }
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text }],
  });
}

/**
 * Encapsulates goal lifecycle management, session persistence/restoration,
 * tool-batch mutation syncing, Tier-1 deterministic checks, and the Tier-2
 * independent CodeMode goal review gate.
 */
export class GoalGateController {
  private workspace: string;
  private goalStore: GoalStore;
  private readonly goalStoreInjected: boolean;
  private readonly goalReviewer: GoalReviewerSpawner | undefined;
  private readonly maxReviewRounds: number;
  private readonly maxCheckFixRounds: number;
  private readonly shellPath: string | undefined;
  private readonly emitEvent: (event: AgentEvent) => void;
  private activeVerificationController: AbortController | null = null;

  constructor(options: GoalGateControllerOptions) {
    this.workspace = options.workspace;
    this.goalStore = options.goalStore ?? new GoalStore();
    this.goalStoreInjected = options.goalStore !== undefined;
    this.goalReviewer = options.goalReviewer;
    this.maxReviewRounds =
      options.goalConfig?.maxReviewRounds ?? MAX_GOAL_REVIEW_ROUNDS;
    this.maxCheckFixRounds =
      options.goalConfig?.maxCheckFixRounds ?? MAX_GOAL_CHECK_FIX_ROUNDS;
    this.shellPath = options.shellPath;
    this.emitEvent = options.emitEvent;
  }

  setWorkspace(workspace: string): void {
    this.workspace = workspace;
  }

  getStore(): GoalStore {
    return this.goalStore;
  }

  hasReviewer(): boolean {
    return this.goalReviewer !== undefined;
  }

  getStatus(): GoalState["status"] | null {
    return this.goalStore.status;
  }

  getPhase(): GoalState["phase"] | null {
    return this.goalStore.phase;
  }

  getGoal(): GoalState | null {
    return this.goalStore.get();
  }

  getHistory(): GoalHistoryEntry[] {
    return this.goalStore.getHistory();
  }

  /** True when the settle path should enter `reviewing_goal`. */
  shouldRunGate(): boolean {
    const goal = this.goalStore.get();
    if (!goal || goal.phase !== "active" || !goal.statement) return false;
    const hasChecks = goal.items.some((i) => i.check?.kind === "command");
    return hasChecks || this.goalReviewer !== undefined;
  }

  renderForPrompt(): string | null {
    return this.goalStore.renderForPrompt();
  }

  renderDynamicStatusForPrompt(): string | null {
    return this.goalStore.renderDynamicStatusForPrompt();
  }

  continuationInput(): ContextStaticState["continuation"] {
    const goal = this.goalStore.get();
    if (!goal) return null;
    const lastRound = goal.review?.rounds?.at(-1);
    const blockingFinding =
      lastRound && lastRound.verdict !== "PROMISE-DONE"
        ? (lastRound.findings?.find(
            (f) => f.severity === "P0" || f.severity === "P1",
          ) ?? lastRound.findings?.[0])
        : undefined;
    const failedItem = goal.items.find((i) => i.status === "failed");
    const pendingItem = goal.items.find((i) => i.status === "pending");

    const nextAction = blockingFinding
      ? `Fix [${blockingFinding.severity}] ${blockingFinding.file ? `${blockingFinding.file}: ` : ""}${blockingFinding.issue}`
      : failedItem
        ? `Fix failing criterion [${failedItem.id}]: ${failedItem.text}`
        : pendingItem
          ? `Complete criterion [${pendingItem.id}]: ${pendingItem.text}`
          : goal.statement;

    return {
      statement: goal.statement,
      criteria: goal.criteria,
      nextAction,
    };
  }

  private cancelInFlightVerification(): void {
    this.activeVerificationController?.abort();
  }

  private captureBaseHeadInBackground(goalId: string): void {
    void captureGitHeadAsync(this.workspace).then((sha) => {
      if (!sha) return;
      const cur = this.goalStore.get();
      if (cur && cur.id === goalId && !cur.baseHead) {
        this.goalStore.setBaseHead(sha);
      }
    });
  }

  restoreFromSession(session: unknown): void {
    const latest = latestGoalEvent(session);
    if (!latest) return;
    if (this.goalStoreInjected) {
      this.goalStore.replace(latest.goal, latest.history);
    } else {
      this.goalStore = GoalStore.fromJSON(latest.goal, latest.history);
    }
    this.goalStore.recoverInterruptedReview();
  }

  restoreForSwitch(session: unknown): void {
    this.cancelInFlightVerification();
    const goalEvent = latestGoalEvent(session);
    if (this.goalStoreInjected) {
      this.goalStore.replace(goalEvent?.goal ?? null, goalEvent?.history);
    } else {
      this.goalStore = goalEvent
        ? GoalStore.fromJSON(goalEvent.goal, goalEvent.history)
        : new GoalStore();
    }
    this.goalStore.recoverInterruptedReview();
  }

  persist(session: GoalEventSession): void {
    if (typeof session.appendEvent !== "function") return;
    const history = this.goalStore.getHistory();
    session.appendEvent({
      type: "goal_updated",
      goal: this.goalStore.toJSON(),
      ...(history.length > 0 ? { history } : {}),
    });
  }

  emitState(): void {
    this.emitEvent({ type: "goal_state", goal: this.goalStore.get() });
  }

  commit(session?: GoalEventSession): GoalState | null {
    if (session) this.persist(session);
    this.emitState();
    return this.goalStore.get();
  }

  setGoal(
    statement: string,
    session?: GoalEventSession,
    opts?: {
      criteria?: readonly (string | GoalCriterionInput)[];
      constraints?: string;
      draft?: boolean;
      baseHead?: string;
    },
  ): GoalState {
    this.cancelInFlightVerification();
    const goal = this.goalStore.set(statement, opts);
    if (goal.phase === "active" && !goal.baseHead) {
      this.captureBaseHeadInBackground(goal.id);
    }
    return this.commit(session)!;
  }

  startGoal(session?: GoalEventSession): {
    ok: boolean;
    error?: string;
    goal: GoalState | null;
  } {
    const res = this.goalStore.start();
    if (res.ok && res.goal) {
      if (!res.goal.baseHead) {
        this.captureBaseHeadInBackground(res.goal.id);
      }
      this.commit(session);
    }
    return res;
  }

  setGoalCriteria(
    criteria: readonly (string | GoalCriterionInput)[],
    session?: GoalEventSession,
  ): GoalState {
    this.cancelInFlightVerification();
    this.goalStore.setCriteria(criteria);
    return this.commit(session)!;
  }

  addGoalCriterion(
    criterion: string | GoalCriterionInput,
    session?: GoalEventSession,
  ): GoalState {
    this.cancelInFlightVerification();
    this.goalStore.addCriterion(criterion);
    return this.commit(session)!;
  }

  removeGoalCriterion(
    idOrText: string,
    session?: GoalEventSession,
  ): { removed: boolean; goal: GoalState | null } {
    this.cancelInFlightVerification();
    const res = this.goalStore.removeCriterion(idOrText);
    if (res.removed) this.commit(session);
    return res;
  }

  setGoalConstraints(value: string, session?: GoalEventSession): GoalState {
    this.cancelInFlightVerification();
    this.goalStore.setConstraints(value);
    return this.commit(session)!;
  }

  pauseGoal(session?: GoalEventSession): GoalState | null {
    const before = this.goalStore.phase;
    this.cancelInFlightVerification();
    const goal = this.goalStore.pause();
    if (before !== "paused" && goal?.phase === "paused") {
      this.commit(session);
    }
    return goal;
  }

  resumeGoal(session?: GoalEventSession): GoalState | null {
    const beforePhase = this.goalStore.phase;
    const reviewBefore = this.goalStore.get()?.review?.state;
    const goal = this.goalStore.resume();
    if (
      (beforePhase === "paused" && goal?.phase === "active") ||
      beforePhase === "needs_attention" ||
      reviewBefore === "exhausted"
    ) {
      this.commit(session);
    }
    return goal;
  }

  clearGoal(session?: GoalEventSession): void {
    this.cancelInFlightVerification();
    this.goalStore.clear();
    this.commit(session);
  }

  completeGoal(
    evidence?: string,
    session?: GoalEventSession,
    opts?: { force?: boolean; criteriaEvidence?: Record<string, string> },
  ): {
    ok: boolean;
    unmet: string[];
    goal: GoalState | null;
  } {
    const goal = this.goalStore.get();
    if (!goal) return { ok: false, unmet: [], goal: null };
    if (!opts?.force) {
      const check = checkGoalCompletion(goal, evidence, {
        criteriaEvidence: opts?.criteriaEvidence,
      });
      if (!check.complete) {
        return { ok: false, unmet: check.unmet, goal };
      }
    }
    this.cancelInFlightVerification();
    const complete = this.goalStore.complete({
      provenance: opts?.force ? "forced" : "user-completed",
    });
    this.commit(session);
    return { ok: true, unmet: [], goal: complete };
  }

  /** Clear the goal for `/new`. */
  resetSessionState(session?: GoalEventSession): void {
    this.cancelInFlightVerification();
    this.goalStore = new GoalStore();
    if (session) this.persist(session);
    this.emitState();
  }

  captureSnapshot(): GoalMutationSnapshot {
    return {
      status: this.goalStore.status,
      phase: this.goalStore.phase,
      reviewJson: JSON.stringify(this.goalStore.get()?.review ?? null),
    };
  }

  syncIfMutated(
    before: GoalMutationSnapshot,
    session: GoalEventSession,
  ): boolean {
    if (
      before.status === this.goalStore.status &&
      before.phase === this.goalStore.phase &&
      before.reviewJson === JSON.stringify(this.goalStore.get()?.review ?? null)
    ) {
      return false;
    }
    this.persist(session);
    this.emitState();
    return true;
  }

  private applyValidatedCriteriaToStore(
    goal: GoalState,
    validated: ValidatedGoalVerdict,
  ): void {
    const now = new Date().toISOString();
    for (const item of goal.items) {
      const idKey = item.id.toLowerCase();
      const textKey = item.text.replace(/\s+/g, " ").trim().toLowerCase();
      const match = validated.criteria.find(
        (c) =>
          (c.id && c.id.trim().toLowerCase() === idKey) ||
          c.criterion.replace(/\s+/g, " ").trim().toLowerCase() === textKey,
      );
      if (!match) continue;
      // Preserve trusted deterministic check pass unless reviewer explicitly failed it.
      if (
        item.source === "deterministic" &&
        item.status === "passed" &&
        match.met
      ) {
        continue;
      }
      this.goalStore.updateCriterionStatus(item.id, {
        status: match.met ? "passed" : "failed",
        evidence: match.evidence || undefined,
        source: "reviewer",
        checkedAt: now,
      });
    }
  }

  /**
   * Check whether the goal was paused, cleared, completed, or edited while an
   * async verification step was running. Pause/edit ALWAYS wins.
   */
  private staleVerificationOutcome(
    capturedId: string,
    capturedRevision: number,
    finalText: string,
  ): GoalReviewGateDecision | null {
    const current = this.goalStore.get();
    if (!current) return { action: "deliver", text: finalText };
    if (current.phase === "paused") return { action: "paused" };
    if (current.id !== capturedId || current.revision !== capturedRevision) {
      return { action: "deliver", text: finalText };
    }
    return null;
  }

  // The held answer cannot self-approve completion: only deterministic Tier-1
  // short-circuit or a validated Tier-2 PROMISE-DONE verdict closes the goal.
  async runReviewGate(
    params: GoalReviewGateParams,
  ): Promise<GoalReviewGateDecision> {
    const { session, finalText, signal, changedPaths, bashCommands, budget } =
      params;
    const spawner = this.goalReviewer;
    const goal = this.goalStore.get();
    if (!goal || goal.phase !== "active" || !goal.statement) {
      return { action: "deliver", text: finalText };
    }
    const hasChecks = goal.items.some((i) => i.check?.kind === "command");
    if (!hasChecks && !spawner) {
      return { action: "deliver", text: finalText };
    }
    const review = goal.review ?? { state: "armed" as const, attempts: 0 };
    if (
      review.state === "exhausted" ||
      review.state === "passed" ||
      review.state === "forced" ||
      review.state === "user-completed"
    ) {
      return { action: "deliver", text: finalText };
    }

    const capturedId = goal.id;
    const capturedRevision = goal.revision;

    // Link external abort signal with internal controller so /goal pause or edit cancels cleanly.
    const verifyController = new AbortController();
    this.activeVerificationController = verifyController;
    const onExternalAbort = () => verifyController.abort();
    signal.addEventListener("abort", onExternalAbort, { once: true });
    if (signal.aborted) verifyController.abort();

    try {
      // -----------------------------------------------------------------------
      // Tier 1: Deterministic command checks (zero LLM reviewer tokens)
      // -----------------------------------------------------------------------
      let checkResults: GoalCheckResult[] = [];
      if (hasChecks) {
        this.goalStore.recordReview({
          state: "verifying",
          attempts: review.attempts,
        });
        this.commit(session);
        this.emitEvent({
          type: "goal_review_started",
          round: review.attempts + 1,
          tier: "checks",
        });

        try {
          const run = await runGoalChecks({
            workspace: this.workspace,
            items: goal.items,
            signal: verifyController.signal,
            shellPath: this.shellPath,
            onCriterionStart: (item) => {
              this.goalStore.updateCriterionStatus(item.id, {
                status: "running",
              });
              this.emitState();
            },
            onCriterionResult: (item, res) => {
              this.goalStore.updateCriterionStatus(item.id, {
                status: res.passed ? "passed" : "failed",
                evidence:
                  res.outputTail ||
                  (res.passed
                    ? `exit 0 (${res.durationMs}ms)`
                    : `exit ${res.exitCode ?? "null"}`),
                source: "deterministic",
                checkedAt: new Date().toISOString(),
                exitCode: res.exitCode,
                durationMs: res.durationMs,
              });
              this.emitState();
            },
          });
          checkResults = run.results;
        } catch {
          const stale = this.staleVerificationOutcome(
            capturedId,
            capturedRevision,
            finalText,
          );
          if (stale) return stale;
          if (signal.aborted) {
            this.goalStore.recordReview({
              state: "armed",
              attempts: review.attempts,
            });
            this.commit(session);
            throw new Error("USER_CANCELLED");
          }
          this.goalStore.recordReview({
            state: "armed",
            attempts: review.attempts,
          });
          this.commit(session);
          return { action: "deliver", text: finalText };
        }

        const staleAfterChecks = this.staleVerificationOutcome(
          capturedId,
          capturedRevision,
          finalText,
        );
        if (staleAfterChecks) return staleAfterChecks;

        if (checkResults.some((r) => !r.passed)) {
          const checkRounds = (budget.checkFixRounds ?? 0) + 1;
          budget.checkFixRounds = checkRounds;
          const failureText = formatCheckFailures(checkResults);
          if (checkRounds <= this.maxCheckFixRounds) {
            this.goalStore.recordReview({
              state: "armed",
              attempts: review.attempts,
              lastVerdict: "NOT-YET",
              lastSummary: "Deterministic goal check(s) failed",
            });
            this.commit(session);
            this.emitEvent({
              type: "goal_review_verdict",
              verdict: "NOT-YET",
              round: review.attempts + 1,
              summary: "Deterministic goal check(s) failed",
              deterministic: true,
            });
            appendGoalFeedback(
              session,
              "check_failed",
              `Deterministic goal check(s) failed (attempt ${checkRounds}/${this.maxCheckFixRounds}). Fix the failures and verify before stopping:\n${failureText}`,
            );
            return { action: "continue" };
          }
          this.goalStore.requestCompletion("");
          this.goalStore.recordReview({
            state: "exhausted",
            attempts: review.attempts,
            lastVerdict: "NOT-YET",
            lastSummary: "Deterministic checks still failing after fix budget",
          });
          this.commit(session);
          this.emitEvent({
            type: "goal_review_verdict",
            verdict: "NOT-YET",
            round: review.attempts,
            summary: "Deterministic checks still failing after fix budget",
            exhausted: true,
            deterministic: true,
          });
          return {
            action: "deliver",
            text:
              finalText +
              `\n\nGoal not verified: deterministic checks still failing after ${this.maxCheckFixRounds} fix round(s).\n${failureText}\nThe goal remains active. Run /goal resume to retry, /goal complete to accept as-is, or /goal clear to drop it.`,
          };
        }

        // Deterministic short-circuit: every criterion is a passing command check and no constraints exist.
        const updatedGoal = this.goalStore.get()!;
        const allDeterministic =
          updatedGoal.items.length > 0 &&
          updatedGoal.items.every(
            (i) => i.check?.kind === "command" && i.status === "passed",
          ) &&
          !updatedGoal.constraints;

        if (allDeterministic) {
          const summary = `All ${checkResults.length} deterministic check(s) passed`;
          this.goalStore.complete({
            provenance: "deterministic",
            summary,
          });
          this.commit(session);
          this.emitEvent({
            type: "goal_review_verdict",
            verdict: "PROMISE-DONE",
            round: review.attempts + 1,
            summary,
            deterministic: true,
          });
          session.appendEvent?.({
            type: "goal_review",
            verdict: "PROMISE-DONE",
            round: review.attempts + 1,
            summary,
            deterministic: true,
          });
          return {
            action: "deliver",
            text: finalText + `\n\nGoal verified: ${summary}.`,
          };
        }

        // Reset verifying -> armed before semantic pre-filter / Tier-2.
        this.goalStore.recordReview({
          state: "armed",
          attempts: review.attempts,
        });
        if (!spawner) {
          this.commit(session);
          return { action: "deliver", text: finalText };
        }
      }

      if (!spawner) {
        return { action: "deliver", text: finalText };
      }

      // -----------------------------------------------------------------------
      // Cheap local pre-filter for remaining semantic criteria
      // -----------------------------------------------------------------------
      const currentGoal = this.goalStore.get()!;
      const local = checkGoalCompletion(
        currentGoal,
        review.pendingEvidence ?? finalText,
        {
          criteriaEvidence: review.pendingCriteriaEvidence,
          skipCommandChecks: true,
        },
      );
      if (!local.complete) {
        if (budget.localNudges < MAX_GOAL_LOCAL_NUDGES) {
          budget.localNudges += 1;
          appendGoalFeedback(
            session,
            "nudge",
            `Goal criteria are not yet met: ${local.unmet.join("; ")}. Keep working on the goal and finish each criterion with verifiable work before stopping.`,
          );
          return { action: "continue" };
        }
        return {
          action: "deliver",
          text:
            finalText +
            `\n\nGoal not complete: criteria unmet (${local.unmet.join("; ")}). The goal remains active.`,
        };
      }

      // -----------------------------------------------------------------------
      // Async git-commit-aware work fingerprint & budget checks
      // -----------------------------------------------------------------------
      const changedList = [...changedPaths];
      const fingerprint = await computeWorkFingerprintAsync(
        this.workspace,
        [...changedList, ...bashCommands.map((command) => `bash:${command}`)],
        { baseHead: currentGoal.baseHead, signal: verifyController.signal },
      );

      const staleAfterFp = this.staleVerificationOutcome(
        capturedId,
        capturedRevision,
        finalText,
      );
      if (staleAfterFp) return staleAfterFp;
      if (signal.aborted) {
        throw new Error("USER_CANCELLED");
      }

      const escalate = (
        round: number,
        summary?: string,
        verdict: ValidatedGoalVerdict["verdict"] = "NOT-YET",
      ) => {
        this.goalStore.requestCompletion("");
        this.goalStore.recordReview({
          state: "exhausted",
          attempts: round,
          fingerprint,
          lastVerdict: verdict,
          lastSummary: summary,
        });
        this.commit(session);
        this.emitEvent({
          type: "goal_review_verdict",
          verdict,
          round,
          summary,
          exhausted: true,
        });
        session.appendEvent?.({
          type: "goal_review",
          verdict,
          round,
          summary,
          exhausted: true,
        });
      };

      if (review.fingerprint && review.fingerprint === fingerprint) {
        escalate(review.attempts, review.lastSummary, review.lastVerdict);
        return {
          action: "deliver",
          text:
            finalText +
            goalReviewExhaustedText(review.attempts, review.lastSummary),
        };
      }
      if (review.attempts >= this.maxReviewRounds) {
        escalate(review.attempts, review.lastSummary, review.lastVerdict);
        return {
          action: "deliver",
          text:
            finalText +
            goalReviewExhaustedText(review.attempts, review.lastSummary),
        };
      }

      // -----------------------------------------------------------------------
      // Tier 2: Independent CodeMode read-only reviewer
      // -----------------------------------------------------------------------
      const round = review.attempts + 1;
      this.goalStore.recordReview({
        state: "verifying",
        attempts: review.attempts,
      });
      this.commit(session);
      this.emitEvent({
        type: "goal_review_started",
        round,
        tier: "reviewer",
      });

      let validated: ValidatedGoalVerdict;
      try {
        const evidenceResult = await collectChangeEvidenceAsync(
          this.workspace,
          changedList,
          { baseHead: currentGoal.baseHead, signal: verifyController.signal },
        );
        if (verifyController.signal.aborted) {
          throw new Error("aborted");
        }
        const previousFindings = currentGoal.review?.rounds?.at(-1)?.findings;
        const packet = buildGoalReviewPacket({
          goal: currentGoal,
          finalClaim: finalText,
          criteriaEvidence: review.pendingCriteriaEvidence,
          changeEvidence: evidenceResult.changeEvidence,
          currentHead: evidenceResult.currentHead,
          checkResults,
          previousFindings,
          round,
        });
        const raw = await spawner(packet, verifyController.signal);
        const staleAfterReview = this.staleVerificationOutcome(
          capturedId,
          capturedRevision,
          finalText,
        );
        if (staleAfterReview) return staleAfterReview;

        validated = validateGoalVerdict(
          parseGoalVerdict(raw),
          currentGoal.items,
        );
      } catch (err) {
        const staleAfterErr = this.staleVerificationOutcome(
          capturedId,
          capturedRevision,
          finalText,
        );
        if (staleAfterErr) return staleAfterErr;

        if (signal.aborted) {
          this.goalStore.recordReview({
            state: "armed",
            attempts: review.attempts,
          });
          this.commit(session);
          throw new Error("USER_CANCELLED");
        }
        validated = {
          verdict: "INCONCLUSIVE",
          criteria: [],
          findings: [],
          summary: "",
          reason: `reviewer failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      // Final race guard before committing verdict state.
      const staleBeforeCommit = this.staleVerificationOutcome(
        capturedId,
        capturedRevision,
        finalText,
      );
      if (staleBeforeCommit) return staleBeforeCommit;

      this.applyValidatedCriteriaToStore(currentGoal, validated);
      this.goalStore.appendReviewRound({
        round,
        verdict: validated.verdict,
        ...(validated.summary ? { summary: validated.summary } : {}),
        ...(validated.reason ? { reason: validated.reason } : {}),
        ...(validated.findings.length > 0
          ? { findings: validated.findings }
          : {}),
        at: new Date().toISOString(),
      });

      if (validated.verdict === "PROMISE-DONE") {
        this.goalStore.recordReview({
          state: "passed",
          attempts: round,
          fingerprint,
          lastVerdict: "PROMISE-DONE",
          lastSummary: validated.summary || undefined,
          pendingEvidence: undefined,
          pendingCriteriaEvidence: undefined,
        });
        this.goalStore.complete({
          provenance: "reviewed",
          summary: validated.summary || undefined,
        });
        this.commit(session);
        this.emitEvent({
          type: "goal_review_verdict",
          verdict: "PROMISE-DONE",
          round,
          summary: validated.summary || undefined,
        });
        session.appendEvent?.({
          type: "goal_review",
          verdict: "PROMISE-DONE",
          round,
          summary: validated.summary,
          findings: validated.findings,
        });
        return {
          action: "deliver",
          text:
            finalText +
            `\n\nGoal review: PROMISE-DONE (round ${round})${validated.summary ? ` — ${validated.summary}` : ""}`,
        };
      }

      const exhausted = round >= this.maxReviewRounds;
      this.goalStore.requestCompletion("");
      this.goalStore.recordReview({
        state: exhausted ? "exhausted" : "armed",
        attempts: round,
        fingerprint,
        lastVerdict: validated.verdict,
        lastSummary: validated.summary || validated.reason,
        pendingEvidence: undefined,
        pendingCriteriaEvidence: undefined,
      });
      this.commit(session);
      this.emitEvent({
        type: "goal_review_verdict",
        verdict: validated.verdict,
        round,
        summary: validated.summary || undefined,
        reason: validated.reason,
        findings: validated.findings,
        exhausted,
      });
      session.appendEvent?.({
        type: "goal_review",
        verdict: validated.verdict,
        round,
        summary: validated.summary,
        reason: validated.reason,
        findings: validated.findings,
        exhausted,
      });
      if (exhausted) {
        return {
          action: "deliver",
          text:
            finalText +
            goalReviewExhaustedText(
              round,
              validated.summary || validated.reason,
            ),
        };
      }
      appendGoalFeedback(
        session,
        "review_findings",
        `Independent goal review round ${round} returned ${validated.verdict}. Fix the following, then finish again; do not merely restate the criteria.\n${formatGoalReviewFindings(validated)}`,
      );
      return { action: "continue" };
    } finally {
      signal.removeEventListener("abort", onExternalAbort);
      if (this.activeVerificationController === verifyController) {
        this.activeVerificationController = null;
      }
    }
  }

  /**
   * On-demand `/goal verify` — runs Tier-1 checks + Tier-2 reviewer directly
   * against the current workspace without forcing a worker LLM turn first.
   */
  async verifyNow(
    session: AgentSession,
    signal: AbortSignal,
  ): Promise<{
    ok: boolean;
    verdict: ValidatedGoalVerdict["verdict"] | "UNAVAILABLE";
    summary: string;
    goal: GoalState | null;
  }> {
    const goal = this.goalStore.get();
    if (!goal) {
      return {
        ok: false,
        verdict: "UNAVAILABLE",
        summary: "no goal set",
        goal: null,
      };
    }
    if (!goal.statement) {
      return {
        ok: false,
        verdict: "UNAVAILABLE",
        summary: "draft goal has no statement yet",
        goal,
      };
    }
    // Temporarily ensure goal is armed for an explicit user verification request.
    if (
      goal.phase === "needs_attention" ||
      goal.review?.state === "exhausted"
    ) {
      this.goalStore.rearmReview();
    } else if (goal.phase === "draft") {
      this.goalStore.start();
    }
    const armed = this.goalStore.get()!;
    if (armed.phase !== "active") {
      return {
        ok: false,
        verdict: "UNAVAILABLE",
        summary: `goal cannot be verified in phase: ${armed.phase}`,
        goal: armed,
      };
    }

    // Supply criterion names as pending evidence so on-demand verify proceeds directly to checks & reviewer.
    const manualClaim =
      armed.criteria.length > 0
        ? `User requested manual verification for criteria: ${armed.criteria.join("; ")}`
        : `User requested manual verification for goal: ${armed.statement}`;
    this.goalStore.requestCompletion(manualClaim);
    const decision = await this.runReviewGate({
      session,
      finalText: manualClaim,
      signal,
      changedPaths: [],
      bashCommands: [],
      budget: {
        localNudges: MAX_GOAL_LOCAL_NUDGES,
        checkFixRounds: this.maxCheckFixRounds,
      },
    });
    const after = this.goalStore.get();
    if (after?.phase === "complete") {
      return {
        ok: true,
        verdict: "PROMISE-DONE",
        summary: after.review?.lastSummary ?? "Goal verified",
        goal: after,
      };
    }
    return {
      ok: false,
      verdict: after?.review?.lastVerdict ?? "NOT-YET",
      summary:
        after?.review?.lastSummary ??
        (decision.action === "deliver"
          ? decision.text.trim()
          : "Verification did not pass"),
      goal: after,
    };
  }
}
