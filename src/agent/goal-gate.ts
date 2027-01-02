import type { AgentEvent, AgentSession, SessionEventLike } from "./types.js";
import type { ContextStaticState } from "../context/manager.js";
import {
  GoalStore,
  checkGoalCompletion,
  type GoalState,
} from "../runtime/goal.js";
import {
  buildGoalReviewPacket,
  collectChangeEvidence,
  computeWorkFingerprint,
  parseGoalVerdict,
  validateGoalVerdict,
  type GoalReviewerSpawner,
  type ValidatedGoalVerdict,
} from "../runtime/goal-review.js";

export const MAX_GOAL_REVIEW_ROUNDS = 2;
export const MAX_GOAL_LOCAL_NUDGES = 3;

/** The minimal session surface needed to append goal state events. */
export type GoalEventSession = Pick<AgentSession, "appendEvent">;

export type GoalReviewGateDecision =
  | { readonly action: "deliver"; readonly text: string }
  | { readonly action: "continue" };

export interface GoalMutationSnapshot {
  readonly status: GoalState["status"] | null;
  readonly reviewJson: string;
}

export interface GoalGateControllerOptions {
  workspace: string;
  goalStore?: GoalStore;
  goalReviewer?: GoalReviewerSpawner;
  emitEvent: (event: AgentEvent) => void;
}

export interface GoalReviewGateParams {
  session: AgentSession;
  finalText: string;
  signal: AbortSignal;
  changedPaths: ReadonlySet<string> | readonly string[];
  bashCommands: readonly string[];
  budget: { localNudges: number };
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

function latestGoalEvent(session: unknown): { goal?: unknown } | undefined {
  const events = activeSessionEvents(session);
  if (!events) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === "goal_updated") {
      return events[i] as { goal?: unknown };
    }
  }
  return undefined;
}

/**
 * Encapsulates goal lifecycle management, session persistence/restoration,
 * tool-batch mutation syncing, and the independent goal review gate.
 */
export class GoalGateController {
  private workspace: string;
  private goalStore: GoalStore;
  private readonly goalStoreInjected: boolean;
  private readonly goalReviewer: GoalReviewerSpawner | undefined;
  private readonly emitEvent: (event: AgentEvent) => void;

  constructor(options: GoalGateControllerOptions) {
    this.workspace = options.workspace;
    this.goalStore = options.goalStore ?? new GoalStore();
    this.goalStoreInjected = options.goalStore !== undefined;
    this.goalReviewer = options.goalReviewer;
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

  getGoal(): GoalState | null {
    return this.goalStore.get();
  }

  renderForPrompt(): string | null {
    return this.goalStore.renderForPrompt();
  }

  continuationInput(): ContextStaticState["continuation"] {
    const goal = this.goalStore.get();
    if (!goal) return null;
    return {
      statement: goal.statement,
      criteria: goal.criteria,
      nextAction: goal.statement,
    };
  }

  restoreFromSession(session: unknown): void {
    const latest = latestGoalEvent(session);
    if (!latest) return;
    if (this.goalStoreInjected) this.goalStore.replace(latest.goal);
    else this.goalStore = GoalStore.fromJSON(latest.goal);
  }

  restoreForSwitch(session: unknown): void {
    const goalEvent = latestGoalEvent(session);
    if (this.goalStoreInjected) {
      this.goalStore.replace(goalEvent?.goal ?? null);
    } else {
      this.goalStore = goalEvent
        ? GoalStore.fromJSON(goalEvent.goal)
        : new GoalStore();
    }
  }

  persist(session: GoalEventSession): void {
    if (typeof session.appendEvent !== "function") return;
    session.appendEvent({
      type: "goal_updated",
      goal: this.goalStore.toJSON(),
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

  setGoal(statement: string, session?: GoalEventSession): GoalState {
    this.goalStore.set(statement);
    return this.commit(session)!;
  }

  setGoalCriteria(criteria: string[], session?: GoalEventSession): GoalState {
    this.goalStore.setCriteria(criteria);
    return this.commit(session)!;
  }

  setGoalConstraints(value: string, session?: GoalEventSession): GoalState {
    this.goalStore.setConstraints(value);
    return this.commit(session)!;
  }

  pauseGoal(session?: GoalEventSession): GoalState | null {
    const before = this.goalStore.status;
    const goal = this.goalStore.pause();
    if (before !== "paused" && goal?.status === "paused") {
      this.commit(session);
    }
    return goal;
  }

  resumeGoal(session?: GoalEventSession): GoalState | null {
    const before = this.goalStore.status;
    const reviewBefore = this.goalStore.get()?.review?.state;
    const goal = this.goalStore.resume();
    if (
      (before === "paused" && goal?.status === "active") ||
      reviewBefore === "exhausted"
    ) {
      this.commit(session);
    }
    return goal;
  }

  clearGoal(session?: GoalEventSession): void {
    this.goalStore.clear();
    this.commit(session);
  }

  completeGoal(
    evidence?: string,
    session?: GoalEventSession,
    opts?: { force?: boolean },
  ): {
    ok: boolean;
    unmet: string[];
    goal: GoalState | null;
  } {
    const goal = this.goalStore.get();
    if (!goal) return { ok: false, unmet: [], goal: null };
    if (!opts?.force) {
      const check = checkGoalCompletion(goal, evidence);
      if (!check.complete) {
        return { ok: false, unmet: check.unmet, goal };
      }
    }
    const complete = this.goalStore.complete({
      provenance: opts?.force ? "forced" : "user-completed",
    });
    this.commit(session);
    return { ok: true, unmet: [], goal: complete };
  }

  /** Clear the goal for `/new`. */
  resetSessionState(session?: GoalEventSession): void {
    this.goalStore.clear();
    if (session) this.persist(session);
    this.emitState();
  }

  captureSnapshot(): GoalMutationSnapshot {
    return {
      status: this.goalStore.status,
      reviewJson: JSON.stringify(this.goalStore.get()?.review ?? null),
    };
  }

  syncIfMutated(
    before: GoalMutationSnapshot,
    session: GoalEventSession,
  ): boolean {
    if (
      before.status === this.goalStore.status &&
      before.reviewJson === JSON.stringify(this.goalStore.get()?.review ?? null)
    ) {
      return false;
    }
    this.persist(session);
    this.emitState();
    return true;
  }

  // The held answer cannot self-approve completion: only a validated
  // PROMISE-DONE verdict (or no review applying) releases it.
  async runReviewGate(
    params: GoalReviewGateParams,
  ): Promise<GoalReviewGateDecision> {
    const { session, finalText, signal, changedPaths, bashCommands, budget } =
      params;
    const spawner = this.goalReviewer;
    const goal = this.goalStore.get();
    if (!spawner || !goal || goal.status !== "active") {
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

    const local = checkGoalCompletion(
      goal,
      review.pendingEvidence ?? finalText,
    );
    if (!local.complete) {
      if (budget.localNudges < MAX_GOAL_LOCAL_NUDGES) {
        budget.localNudges += 1;
        session.appendMessage({
          role: "user",
          content: [
            {
              type: "text",
              text: `Goal criteria are not yet met: ${local.unmet.join("; ")}. Keep working on the goal and finish each criterion with verifiable work before stopping.`,
            },
          ],
        });
        return { action: "continue" };
      }
      return {
        action: "deliver",
        text:
          finalText +
          `\n\nGoal not complete: criteria unmet (${local.unmet.join("; ")}). The goal remains active.`,
      };
    }

    const changedList = [...changedPaths];
    const fingerprint = computeWorkFingerprint(this.workspace, [
      ...changedList,
      // Bash edits are invisible to path tracking outside git; the command
      // strings themselves distinguish changed work from restated claims.
      ...bashCommands.map((command) => `bash:${command}`),
    ]);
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
    if (review.attempts >= MAX_GOAL_REVIEW_ROUNDS) {
      escalate(review.attempts, review.lastSummary, review.lastVerdict);
      return {
        action: "deliver",
        text:
          finalText +
          goalReviewExhaustedText(review.attempts, review.lastSummary),
      };
    }

    const round = review.attempts + 1;
    this.goalStore.recordReview({
      state: "verifying",
      attempts: review.attempts,
    });
    this.commit(session);
    this.emitEvent({ type: "goal_review_started", round });

    let validated: ValidatedGoalVerdict;
    try {
      const packet = buildGoalReviewPacket({
        goal,
        finalClaim: finalText,
        changeEvidence: collectChangeEvidence(this.workspace, changedList),
      });
      const raw = await spawner(packet, signal);
      validated = validateGoalVerdict(parseGoalVerdict(raw), goal.criteria);
    } catch (err) {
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

    if (validated.verdict === "PROMISE-DONE") {
      this.goalStore.recordReview({
        state: "passed",
        attempts: round,
        fingerprint,
        lastVerdict: "PROMISE-DONE",
        lastSummary: validated.summary || undefined,
        pendingEvidence: undefined,
      });
      this.goalStore.complete({ provenance: "reviewed" });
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

    const exhausted = round >= MAX_GOAL_REVIEW_ROUNDS;
    this.goalStore.requestCompletion("");
    this.goalStore.recordReview({
      state: exhausted ? "exhausted" : "armed",
      attempts: round,
      fingerprint,
      lastVerdict: validated.verdict,
      lastSummary: validated.summary || validated.reason,
      pendingEvidence: undefined,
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
          goalReviewExhaustedText(round, validated.summary || validated.reason),
      };
    }
    session.appendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `Independent goal review round ${round} returned ${validated.verdict}. Fix the following, then finish again; do not merely restate the criteria.\n${formatGoalReviewFindings(validated)}`,
        },
      ],
    });
    return { action: "continue" };
  }
}
