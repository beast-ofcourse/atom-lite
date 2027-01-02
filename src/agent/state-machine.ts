export type AgentTurnPhase =
  | "idle"
  | "preparing"
  | "building_context"
  | "streaming_model"
  | "retrying_model"
  | "executing_tools"
  | "verifying_stop"
  | "reviewing_goal"
  | "settling"
  | "completed"
  | "aborted"
  | "failed";

export type TurnOutcome =
  | "completed"
  | "aborted"
  | "failed"
  | "budget_reached"
  | "goal_paused"
  | "loop_stopped"
  | "terminated";

export interface TurnPhaseTransition {
  readonly turnId: number;
  readonly from: AgentTurnPhase;
  readonly to: AgentTurnPhase;
  readonly step: number;
  readonly timestamp: number;
  readonly previousPhaseDurationMs: number;
  readonly detail?: string;
}

export interface TurnStateSnapshot {
  readonly turnId: number;
  readonly requestId: string;
  readonly phase: AgentTurnPhase;
  readonly step: number;
  readonly modelCalls: number;
  readonly toolCallsExecuted: number;
  readonly startedAt: number | null;
  readonly phaseStartedAt: number | null;
  readonly activeToolCallIds: readonly string[];
  readonly phaseDurationsMs: Readonly<Record<AgentTurnPhase, number>>;
  readonly outcome?: TurnOutcome;
  readonly reason?: string;
}

export interface TurnStateMachineOptions {
  onTransition?: (transition: TurnPhaseTransition) => void;
  now?: () => number;
}

export const VALID_TURN_TRANSITIONS: Readonly<
  Record<AgentTurnPhase, readonly AgentTurnPhase[]>
> = Object.freeze({
  idle: Object.freeze(["preparing"] as const),
  preparing: Object.freeze([
    "building_context",
    "settling",
    "aborted",
    "failed",
  ] as const),
  building_context: Object.freeze([
    "streaming_model",
    "settling",
    "aborted",
    "failed",
  ] as const),
  streaming_model: Object.freeze([
    "retrying_model",
    "building_context",
    "executing_tools",
    "verifying_stop",
    "settling",
    "aborted",
    "failed",
  ] as const),
  retrying_model: Object.freeze([
    "building_context",
    "streaming_model",
    "settling",
    "aborted",
    "failed",
  ] as const),
  executing_tools: Object.freeze([
    "building_context",
    "settling",
    "aborted",
    "failed",
  ] as const),
  verifying_stop: Object.freeze([
    "building_context",
    "reviewing_goal",
    "settling",
    "aborted",
    "failed",
  ] as const),
  reviewing_goal: Object.freeze([
    "building_context",
    "settling",
    "aborted",
    "failed",
  ] as const),
  settling: Object.freeze(["completed", "aborted", "failed"] as const),
  completed: Object.freeze(["idle"] as const),
  aborted: Object.freeze(["idle"] as const),
  failed: Object.freeze(["idle"] as const),
});

function createZeroPhaseDurations(): Record<AgentTurnPhase, number> {
  return {
    idle: 0,
    preparing: 0,
    building_context: 0,
    streaming_model: 0,
    retrying_model: 0,
    executing_tools: 0,
    verifying_stop: 0,
    reviewing_goal: 0,
    settling: 0,
    completed: 0,
    aborted: 0,
    failed: 0,
  };
}

function isTerminalPhase(phase: AgentTurnPhase): boolean {
  return phase === "completed" || phase === "aborted" || phase === "failed";
}

function outcomeToTerminalPhase(outcome: TurnOutcome): AgentTurnPhase {
  if (outcome === "aborted") return "aborted";
  if (outcome === "failed") return "failed";
  return "completed";
}

export class InvalidTurnTransitionError extends Error {
  readonly code = "INVALID_TURN_TRANSITION" as const;
  readonly from: AgentTurnPhase;
  readonly to: AgentTurnPhase;

  constructor(from: AgentTurnPhase, to: AgentTurnPhase) {
    super(`Invalid turn phase transition: ${from} -> ${to}`);
    this.name = "InvalidTurnTransitionError";
    this.from = from;
    this.to = to;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class TurnStateMachine {
  private readonly onTransition?: (transition: TurnPhaseTransition) => void;
  private readonly now: () => number;

  private _phase: AgentTurnPhase = "idle";
  private turnId = 0;
  private requestId = "";
  private step = 0;
  private modelCalls = 0;
  private toolCallsExecuted = 0;
  private startedAt: number | null = null;
  private phaseStartedAt: number | null = null;
  private readonly activeToolCallIds = new Set<string>();
  private phaseDurations: Record<AgentTurnPhase, number> =
    createZeroPhaseDurations();
  private outcome: TurnOutcome | undefined;
  private reason: string | undefined;

  constructor(options: TurnStateMachineOptions = {}) {
    this.onTransition = options.onTransition;
    this.now = options.now ?? (() => Date.now());
  }

  get phase(): AgentTurnPhase {
    return this._phase;
  }

  startTurn(turnId: number, requestId: string): TurnStateSnapshot {
    if (!VALID_TURN_TRANSITIONS[this._phase].includes("preparing")) {
      throw new InvalidTurnTransitionError(this._phase, "preparing");
    }

    const timestamp = this.now();
    const from = this._phase;

    this.turnId = turnId;
    this.requestId = requestId;
    this.step = 0;
    this.modelCalls = 0;
    this.toolCallsExecuted = 0;
    this.startedAt = timestamp;
    this.phaseStartedAt = timestamp;
    this.activeToolCallIds.clear();
    this.phaseDurations = createZeroPhaseDurations();
    this.outcome = undefined;
    this.reason = undefined;
    this._phase = "preparing";

    const transition: TurnPhaseTransition = Object.freeze({
      turnId: this.turnId,
      from,
      to: "preparing",
      step: this.step,
      timestamp,
      previousPhaseDurationMs: 0,
    });
    this.emitTransition(transition);

    return this.snapshot();
  }

  nextStep(): number {
    this.step += 1;
    return this.step;
  }

  transition(to: AgentTurnPhase, detail?: string): TurnPhaseTransition {
    const from = this._phase;
    if (!VALID_TURN_TRANSITIONS[from].includes(to)) {
      throw new InvalidTurnTransitionError(from, to);
    }

    const timestamp = this.now();
    const previousPhaseDurationMs =
      this.phaseStartedAt !== null
        ? Math.max(0, timestamp - this.phaseStartedAt)
        : 0;

    this.phaseDurations[from] += previousPhaseDurationMs;
    this._phase = to;
    this.phaseStartedAt = to === "idle" ? null : timestamp;

    const transition: TurnPhaseTransition = Object.freeze({
      turnId: this.turnId,
      from,
      to,
      step: this.step,
      timestamp,
      previousPhaseDurationMs,
      ...(detail !== undefined ? { detail } : {}),
    });
    this.emitTransition(transition);

    return transition;
  }

  recordModelCall(): number {
    this.modelCalls += 1;
    return this.modelCalls;
  }

  markToolStarted(toolCallId: string): void {
    this.activeToolCallIds.add(toolCallId);
  }

  markToolCompleted(toolCallId: string): void {
    if (this.activeToolCallIds.delete(toolCallId)) {
      this.toolCallsExecuted += 1;
    }
  }

  finish(outcome: TurnOutcome, reason?: string): TurnStateSnapshot {
    const targetPhase = outcomeToTerminalPhase(outcome);

    if (this._phase === "idle") {
      throw new InvalidTurnTransitionError("idle", targetPhase);
    }

    if (isTerminalPhase(this._phase)) {
      this.activeToolCallIds.clear();
      if (this.outcome === undefined) {
        this.outcome = outcome;
        if (reason !== undefined) {
          this.reason = reason;
        }
      }
      return this.snapshot();
    }

    if (this._phase !== "settling" && targetPhase === "completed") {
      this.transition("settling", reason);
    }

    this.activeToolCallIds.clear();
    this.outcome = outcome;
    this.reason = reason;
    this.transition(targetPhase, reason);

    return this.snapshot();
  }

  resetToIdle(): void {
    if (this._phase === "idle") {
      this.activeToolCallIds.clear();
      return;
    }
    if (!VALID_TURN_TRANSITIONS[this._phase].includes("idle")) {
      throw new InvalidTurnTransitionError(this._phase, "idle");
    }
    this.activeToolCallIds.clear();
    this.transition("idle");
  }

  snapshot(): TurnStateSnapshot {
    return Object.freeze({
      turnId: this.turnId,
      requestId: this.requestId,
      phase: this._phase,
      step: this.step,
      modelCalls: this.modelCalls,
      toolCallsExecuted: this.toolCallsExecuted,
      startedAt: this.startedAt,
      phaseStartedAt: this.phaseStartedAt,
      activeToolCallIds: Object.freeze([...this.activeToolCallIds]),
      phaseDurationsMs: Object.freeze({ ...this.phaseDurations }),
      ...(this.outcome !== undefined ? { outcome: this.outcome } : {}),
      ...(this.reason !== undefined ? { reason: this.reason } : {}),
    });
  }

  private emitTransition(transition: TurnPhaseTransition): void {
    if (!this.onTransition) return;
    try {
      this.onTransition(transition);
    } catch {
      // Observer exceptions must never corrupt FSM state.
    }
  }
}

export class TurnConcurrencyError extends Error {
  readonly code = "TURN_ALREADY_ACTIVE" as const;
  readonly activeTurnId: number;
  readonly activeRequestId: string;

  constructor(activeTurnId: number, activeRequestId: string) {
    super(
      `Turn already active (turnId=${activeTurnId}, requestId=${activeRequestId})`,
    );
    this.name = "TurnConcurrencyError";
    this.activeTurnId = activeTurnId;
    this.activeRequestId = activeRequestId;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class TurnSingleFlightGuard {
  private active: {
    readonly turnId: number;
    readonly requestId: string;
  } | null = null;
  private generation = 0;

  acquire(turnId: number, requestId: string): () => void {
    if (this.active !== null) {
      throw new TurnConcurrencyError(this.active.turnId, this.active.requestId);
    }
    const token = ++this.generation;
    this.active = Object.freeze({ turnId, requestId });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.generation === token) {
        this.active = null;
      }
    };
  }

  isActive(): boolean {
    return this.active !== null;
  }

  current(): { turnId: number; requestId: string } | null {
    return this.active
      ? { turnId: this.active.turnId, requestId: this.active.requestId }
      : null;
  }
}

export type SteeringSource = "user" | "background_task" | "system";

export interface SteeringMessage {
  readonly text: string;
  readonly source: SteeringSource;
  readonly enqueuedAt: number;
}

export interface TurnCommandInboxOptions {
  now?: () => number;
  externalQueue?: string[];
}

interface ExternalQueueEntry {
  readonly text: string;
  readonly meta?: {
    readonly source: SteeringSource;
    readonly enqueuedAt: number;
  };
}

const LCS_CELL_BUDGET = 10_000;

/**
 * Reconcile our tracked metadata entries against the current contents of a
 * host-owned `string[]` steering queue.
 *
 * Matching common prefix first ensures that when duplicate texts exist and the
 * host recalls the newest item (`pop()` / `lastIndexOf()`), the earlier entry
 * preserves its metadata while the recalled entry's metadata is discarded.
 */
function reconcileExternalEntries(
  prev: readonly ExternalQueueEntry[],
  curr: readonly string[],
): ExternalQueueEntry[] {
  if (curr.length === 0) return [];
  if (prev.length === 0) return curr.map((text) => ({ text }));

  // Fast path: identical length and texts.
  if (prev.length === curr.length) {
    let identical = true;
    for (let i = 0; i < curr.length; i++) {
      if (prev[i]!.text !== curr[i]) {
        identical = false;
        break;
      }
    }
    if (identical) return prev.slice();
  }

  // Match common prefix first.
  let prefixLen = 0;
  while (
    prefixLen < prev.length &&
    prefixLen < curr.length &&
    prev[prefixLen]!.text === curr[prefixLen]
  ) {
    prefixLen++;
  }

  // Match common suffix from the remaining slices.
  let prevEnd = prev.length;
  let currEnd = curr.length;
  while (
    prevEnd > prefixLen &&
    currEnd > prefixLen &&
    prev[prevEnd - 1]!.text === curr[currEnd - 1]
  ) {
    prevEnd--;
    currEnd--;
  }

  const result: ExternalQueueEntry[] = [];
  for (let i = 0; i < prefixLen; i++) {
    result.push(prev[i]!);
  }

  const prevMidLen = prevEnd - prefixLen;
  const currMidLen = currEnd - prefixLen;

  if (prevMidLen === 0) {
    for (let j = prefixLen; j < currEnd; j++) {
      result.push({ text: curr[j]! });
    }
  } else if (currMidLen > 0) {
    if (prevMidLen * currMidLen <= LCS_CELL_BUDGET) {
      // Bottom-up LCS over middle slices.
      const cols = currMidLen + 1;
      const dp = new Int32Array((prevMidLen + 1) * cols);
      for (let i = prevMidLen - 1; i >= 0; i--) {
        const pText = prev[prefixLen + i]!.text;
        const row = i * cols;
        const nextRow = (i + 1) * cols;
        for (let j = currMidLen - 1; j >= 0; j--) {
          if (pText === curr[prefixLen + j]) {
            dp[row + j] = dp[nextRow + j + 1]! + 1;
          } else {
            const skipPrev = dp[nextRow + j]!;
            const skipCurr = dp[row + j + 1]!;
            dp[row + j] = skipPrev >= skipCurr ? skipPrev : skipCurr;
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < prevMidLen && j < currMidLen) {
        const pEntry = prev[prefixLen + i]!;
        const cText = curr[prefixLen + j]!;
        if (pEntry.text === cText) {
          result.push(pEntry);
          i++;
          j++;
        } else if (dp[i * cols + (j + 1)]! >= dp[(i + 1) * cols + j]!) {
          result.push({ text: cText });
          j++;
        } else {
          i++;
        }
      }
      while (j < currMidLen) {
        result.push({ text: curr[prefixLen + j]! });
        j++;
      }
    } else {
      // Fallback for unusually large queues: greedy FIFO per-text match.
      const byText = new Map<string, ExternalQueueEntry[]>();
      for (let i = prefixLen; i < prevEnd; i++) {
        const entry = prev[i]!;
        let bucket = byText.get(entry.text);
        if (!bucket) {
          bucket = [];
          byText.set(entry.text, bucket);
        }
        bucket.push(entry);
      }
      for (let j = prefixLen; j < currEnd; j++) {
        const text = curr[j]!;
        const bucket = byText.get(text);
        const matched = bucket && bucket.length > 0 ? bucket.shift()! : null;
        result.push(matched ?? { text });
      }
    }
  }

  for (let i = prevEnd; i < prev.length; i++) {
    result.push(prev[i]!);
  }

  return result;
}

export class TurnCommandInbox {
  private readonly now: () => number;
  private readonly internalQueue: SteeringMessage[] = [];
  private readonly listeners = new Set<(msg: SteeringMessage) => void>();
  private externalQueue: string[] | undefined;
  private externalEntries: ExternalQueueEntry[] = [];

  constructor(options: TurnCommandInboxOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    if (options.externalQueue) {
      this.attachExternalQueue(options.externalQueue);
    }
  }

  attachExternalQueue(queue: string[] | undefined): void {
    if (queue === this.externalQueue) {
      return;
    }
    this.externalQueue = queue;
    this.externalEntries = [];
    if (queue) {
      this.externalEntries = queue.map((text) => ({ text }));
      if (this.internalQueue.length > 0) {
        for (const msg of this.internalQueue) {
          queue.push(msg.text);
          this.externalEntries.push({
            text: msg.text,
            meta: { source: msg.source, enqueuedAt: msg.enqueuedAt },
          });
        }
        this.internalQueue.length = 0;
      }
    }
  }

  enqueueSteer(text: string, source: SteeringSource = "user"): SteeringMessage {
    const enqueuedAt = this.now();
    const message: SteeringMessage = Object.freeze({
      text,
      source,
      enqueuedAt,
    });

    if (this.externalQueue) {
      this.externalEntries = reconcileExternalEntries(
        this.externalEntries,
        this.externalQueue,
      );
      this.externalQueue.push(text);
      this.externalEntries.push({
        text,
        meta: { source, enqueuedAt },
      });
    } else {
      this.internalQueue.push(message);
    }

    const snapshot = [...this.listeners];
    for (const listener of snapshot) {
      if (!this.listeners.has(listener)) continue;
      try {
        listener(message);
      } catch {
        // Listener errors must never block delivery or break other listeners.
      }
    }

    return message;
  }

  drainSteering(): SteeringMessage[] {
    if (this.externalQueue) {
      const synced = reconcileExternalEntries(
        this.externalEntries,
        this.externalQueue,
      );
      const drained: SteeringMessage[] = [];
      let index = 0;
      while (this.externalQueue.length > 0) {
        const text = this.externalQueue.shift()!;
        const entry = synced[index++];
        if (entry && entry.text === text && entry.meta) {
          drained.push(
            Object.freeze({
              text,
              source: entry.meta.source,
              enqueuedAt: entry.meta.enqueuedAt,
            }),
          );
        } else {
          drained.push(
            Object.freeze({
              text,
              source: "user",
              enqueuedAt: this.now(),
            }),
          );
        }
      }
      this.externalEntries = [];
      return drained;
    }

    if (this.internalQueue.length === 0) {
      return [];
    }
    const drained = this.internalQueue.slice();
    this.internalQueue.length = 0;
    return drained;
  }

  hasPendingSteering(): boolean {
    return this.pendingCount() > 0;
  }

  pendingCount(): number {
    if (this.externalQueue) {
      this.externalEntries = reconcileExternalEntries(
        this.externalEntries,
        this.externalQueue,
      );
      return this.externalQueue.length;
    }
    return this.internalQueue.length;
  }

  clear(): void {
    this.internalQueue.length = 0;
    this.externalEntries = [];
    if (this.externalQueue) {
      this.externalQueue.length = 0;
    }
  }

  onSteer(listener: (msg: SteeringMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
