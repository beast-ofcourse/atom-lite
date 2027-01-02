import type { AgentLimits, ModelVariant } from "../types.js";
export type { AgentLimits };
import type { Message } from "../types.js";
import type { ProviderAdapter } from "../providers/types.js";
import type { Tool } from "../tools/types.js";
import type { ApprovalContext } from "../runtime/approvals.js";
import type { QuestionContext } from "../runtime/questions.js";
import type { ContextManager } from "../context/manager.js";
import type { WebConfig } from "../config/schema.js";
import type { UsageAttribution, UsageLedger } from "../usage/ledger.js";
import type { AtomEvent } from "../extensions/types.js";
import type { LockManager } from "../runtime/locks.js";
import type { CodeModeSurface } from "../codemode/selection.js";
import type { JobKind } from "../runtime/background-tasks.js";
import type {
  AgentTurnPhase,
  SteeringSource,
  TurnOutcome,
  TurnStateSnapshot,
} from "./state-machine.js";
import type { LoopGuardKind, LoopGuardOptions } from "./guards.js";

/** Timing for one model call within a turn. Contains no prompt, tool, or answer text. */
export interface TurnStepTiming {
  buildMs: number;
  postBatchTailMs: number;
  requestSentOffsetMs: number;
  firstTokenMs: number | null;
}

/** One turn's timing and spend. Contains no prompt, tool, or answer text. */
export interface TurnTiming {
  turnId: number;
  requestId: string;
  modelCalls: number;
  queuedMs: number;
  preflightMs: number;
  contextBuildMs: number;
  serializeMs: number;
  requestSentAt: number | null;
  firstTokenMs: number | null;
  firstToolStartMs: number | null;
  toolBatchMs: number;
  postTurnMs: number;
  steps: TurnStepTiming[];
  fixedPromptTokens: number;
  historyTokens: number;
  toolResultTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export type AgentEvent =
  | {
      type: "provider_retry";
      attempt: number;
      delayMs: number;
      at?: number;
      status?: number;
      reason: string;
      kind?: string;
    }
  | { type: "turn_timing"; timing: TurnTiming }
  | { type: "assistant_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "assistant_text"; text: string }
  | {
      type: "tool_call";
      id: string;
      name: string;
      args: Record<string, unknown>;
    }
  | {
      type: "tool_output";
      toolCallId: string;
      name: string;
      stream: "stdout" | "stderr";
      text: string;
    }
  | {
      type: "tool_diff";
      toolCallId: string;
      name: string;
      lines: string[];
    }
  | {
      type: "tool_result";
      toolCallId: string;
      name: string;
      content: string;
      isError?: boolean;
      diff?: string[];
      details?: unknown;
    }
  | { type: "final"; text: string }
  | {
      type: "usage";
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      cost?: number;
      model?: string;
      elapsedMs?: number;
      thinkingMs?: number;
    }
  | {
      type: "context_usage";
      used?: number;
      window?: number;
      tokens?: number | null;
      contextWindow?: number | null;
      percent?: number | null;
      details?: ContextDetails;
    }
  | { type: "model_switched"; provider: string; model: string }
  | { type: "skill_loaded"; name: string }
  | {
      type: "instructions_updated";
      added: string[];
      changed: string[];
      removed: string[];
    }
  | {
      type: "budget_warning";
      scope: "turn" | "session";
      used: number;
      limit: number;
    }
  | {
      type: "background_task_complete";
      id: string;
      kind: JobKind;
      status: string;
      exitCode: number | null;
    }
  | {
      type: "subagent_event";
      taskId: string;
      childSessionId?: string;
      event: AgentEvent;
    }
  | {
      type: "stop_gate_nudge";
      round: number;
      tool: string;
      evidence: string;
    }
  | {
      type: "goal_state";
      goal: import("../runtime/goal.js").GoalState | null;
    }
  | { type: "goal_review_started"; round: number; tier?: "checks" | "reviewer" }
  | {
      type: "goal_review_verdict";
      verdict: import("../runtime/goal.js").GoalReviewVerdict;
      round: number;
      summary?: string;
      reason?: string;
      findings?: import("../runtime/goal-review.js").GoalFinding[];
      exhausted?: boolean;
      deterministic?: boolean;
    }
  | { type: "compaction_continuation"; text: string }
  | {
      type: "context_compaction_started";
      model: string;
      strategy: string;
    }
  | {
      type: "context_compaction_failed";
      model: string;
      strategy: string;
      reason: string;
    }
  | { type: "request_id"; requestId: string }
  | { type: "response_truncated"; model: string }
  | {
      type: "model_error";
      provider: string;
      model: string;
      requestId: string;
      turnId: number;
      attempt: number;
      reason: string;
      message: string;
      retry: boolean;
      kind?: string;
      status?: number;
    }
  | { type: "user_message_retry"; retry_of: unknown; reason: string }
  | {
      type: "turn_start";
      turnId: number;
      requestId: string;
      input: string;
    }
  | {
      type: "turn_end";
      turnId: number;
      requestId: string;
      outcome: TurnOutcome;
      steps: number;
      elapsedMs: number;
      reason?: string;
    }
  | {
      type: "step_start";
      turnId: number;
      step: number;
    }
  | {
      type: "step_end";
      turnId: number;
      step: number;
      toolCallCount: number;
      hasFinalAnswer: boolean;
    }
  | {
      type: "phase_change";
      turnId: number;
      from: AgentTurnPhase;
      to: AgentTurnPhase;
      step: number;
      previousPhaseDurationMs: number;
      detail?: string;
    }
  | {
      type: "execution_progress";
      toolCallId: string;
      name: string;
      status: "started" | "completed" | "blocked";
      step: number;
      durationMs?: number;
      isError?: boolean;
    }
  | {
      type: "steering_injected";
      turnId: number;
      count: number;
      sources: SteeringSource[];
    }
  | {
      type: "loop_guard";
      kind: LoopGuardKind;
      action: "warn" | "stop";
      step: number;
      detail: string;
      blocks: number;
    }
  | { type: "error"; message: string };

/**
 * Immutable per-call view of the runtime handed to the host when a produced
 * subagent job starts. The host merges its own services (provider factory,
 * persona registry, worktree service, session store) into a start context.
 */
export interface SubagentStartInfo {
  workspace: string;
  session: {
    id?: string;
    parentSession?: string;
    filePath?: string;
  };
  provider: ProviderAdapter;
  model: string;
  tools: Tool[];
  mode: "plan" | "yolo";
  limits: AgentLimits;
  web?: WebConfig;
  shell?: import("../security/process.js").ShellConfig;
  formatter?: import("../config/schema.js").FormatterConfig;
  systemPrompt: string;
  instructions: string[];
  goal?: { statement: string; criteria?: string[] };
  maxTokensPerTurn?: number | null;
  supportsVision?: boolean;
  /** User-disabled tool names at capture time (/tools). */
  disabledTools?: string[];
  /** Live source of user-disabled tool names; survives later toggles. */
  getDisabledTools?: () => readonly string[];
}

export interface AgentRuntimeOptions {
  provider: ProviderAdapter;
  model?: string;
  workspace?: string;
  tools: Tool[];
  limits?: Partial<AgentLimits>;
  systemPrompt?: string;
  /** Active primary persona. Applies its prompt, temperature, and permissions. */
  persona?: import("../agents/registry.js").AgentPersona;
  approvals?: ApprovalContext;
  /** Interactive question bridge. Absent clients cannot ask the user. */
  questions?: QuestionContext;
  /** Initial agent mode. Defaults to yolo for programmatic use. */
  mode?: "plan" | "yolo";
  /** Start with only the shell tool offered and every other tool blocked. */
  bashOnly?: boolean;
  /** Optional per-call usage ledger. Inert when absent. */
  usageLedger?: UsageLedger;
  /** Recent-tail token budget for a default context manager. */
  keepTokens?: number;
  /** Configured instruction entries for a default context manager. */
  instructions?: string[];
  /** Pre-fetched content for configured instruction URLs. */
  instructionUrlContent?: ReadonlyMap<string, string>;
  /** Prepare summaries ahead of the trigger in a default context manager. */
  background?: boolean;
  /** Opt-in cache keep-alive settings; provider/model `cache.warming` overrides it. */
  warming?: import("../config/schema.js").Config["context"]["warming"];
  /** Whether this runtime may warm its provider cache. Child runtimes pass false. */
  allowWarming?: boolean;
  /** Resolved compaction policy for a default context manager. */
  compactionStrategy?: "auto" | "summary" | "native";
  /** Compaction reserve for a default context manager. */
  buffer?: string | number | null;
  /** Prompt-cache layout mode for a default context manager. */
  cacheMode?: "off" | "automatic" | "explicit";
  /** Web tool settings from config, passed to every tool call. */
  web?: WebConfig;
  /** Shell settings from user config, passed to every tool call. */
  shell?: import("../security/process.js").ShellConfig;
  /** Formatter settings from config, passed to every tool call. */
  formatter?: import("../config/schema.js").FormatterConfig;
  /** Optional session token budget (hard stop when exceeded). */
  maxTokensPerSession?: number | null;
  /** Optional per-turn token soft warning threshold. */
  maxTokensPerTurn?: number | null;
  /**
   * Wall-clock budget for the session in seconds. When set, the agent is told
   * how much time remains each turn so it can prioritize delivering.
   */
  timeBudgetSec?: number | null;
  contextManager?: ContextManager;
  onEvent?: (event: AgentEvent) => void;
  effort?: string;
  reasoning?: string;
  /** Selected variant id; resolved against `variants` for each turn. */
  variant?: string;
  variants?: ModelVariant[];
  bashConcurrency?: "serial" | "parallel";
  /** Selected model's context window, when known. */
  contextWindow?: number;
  /** Whether the selected model supports vision input. */
  supportsVision?: boolean;
  /** Background task manager override (defaults to a new manager). */
  backgroundTasks?:
    import("../runtime/background-tasks.js").BackgroundTaskManager | null;
  /** Host that adopts foreground shells without exposing full background task access. */
  foregroundShellHost?: import("../runtime/background-tasks.js").ForegroundShellHost;
  /**
   * Host hook that captures an immutable start context for a produced
   * subagent job. Called when `task` starts a subagent, never later.
   */
  subagentStartContext?: (
    info: SubagentStartInfo,
  ) => Record<string, unknown> | undefined;
  /** Ledger session id override for child runtimes (defaults to affinity). */
  usageSessionId?: string;
  /** Extra attribution carried on every usage record of this runtime. */
  usageAttribution?: UsageAttribution;
  /** Code Mode execution limits. */
  codeMode?: {
    enabled?: boolean;
    /** Surface: `direct` lists direct, model-only, and loaded tools; `hybrid` keeps edit/write/bash direct; `execute` is catalog-first. Default `direct`. */
    mode?: CodeModeSurface;
    timeoutMs?: number;
    maxToolCalls?: number;
    maxOutputBytes?: number;
  };
  /** Shared lock manager for cross-batch tool exclusion (defaults to a new one). */
  lockManager?: LockManager;
  /** Goal store override (defaults to a new in-memory store). */
  goalStore?: import("../runtime/goal.js").GoalStore;
  /** Independent goal reviewer; absent keeps legacy goal completion. */
  goalReviewer?: import("../runtime/goal-review.js").GoalReviewerSpawner;
  /** Optional goal verification configuration overrides. */
  goalConfig?: Partial<import("../config/schema.js").GoalConfig>;
  /** Optional steering queue drained into the turn between iterations. */
  steeringQueue?: string[];
  /** Retry policy overrides for provider calls (tests/tuning). */
  retry?: Partial<import("../providers/retry.js").ProviderRetryOptions>;
  /** Optional product-telemetry emitter. Inert when absent. */
  telemetry?: import("../telemetry/client.js").TelemetryEmitter;
  /** Optional dispatcher for typed extension events. */
  extensionDispatch?: (
    event: AtomEvent,
    payload: any,
  ) => Promise<any[]> | any[];
  /** Stream incremental write/edit diff lines to the UI. */
  streamToolDiffs?: boolean;
  /** Tool names the user disabled via /tools (initial snapshot). */
  disabledTools?: Iterable<string>;
  /** Live source of user-disabled tool names; overrides disabledTools when provided. */
  getDisabledTools?: () => readonly string[];
  /** Optional safety cap on loop iterations per turn (overrides limits.maxSteps). */
  maxSteps?: number | null;
  /** Optional bounded ring buffer size for recent event envelopes on the event bus. */
  eventHistoryLimit?: number;
  /** Optional fault-isolation callback invoked when an event listener throws. */
  onEventListenerError?: (error: unknown, event: AgentEvent) => void;
  /** Optional doom-loop guard tuning overrides. */
  loopGuard?: LoopGuardOptions;
}

/** A session event read back from the durable log. Event shapes are additive. */
export interface SessionEventLike {
  type?: string;
  [key: string]: unknown;
}

/** The session surface an agent turn mutates. Replaces ad-hoc `as any` shapes. */
export interface AgentSession {
  id?: string;
  /** Source session id when this session was forked or cloned from another. */
  parentSession?: string;
  /** Durable log path, when the session is backed by a file. */
  filePath?: string;
  messages: Message[];
  events?: SessionEventLike[];
  appendMessage(m: Message): void;
  appendEvent?(partial: Record<string, unknown>): unknown;
  flush?(): Promise<void> | void;
}

export interface ContextBreakdown {
  systemPrompt: number;
  projectInstructions: number;
  toolDefinitions: number;
  sessionMemory: number;
  history: number;
  reserveOutput: number;
}

export interface ContextCumulativeUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  cacheHitRate?: number;
  cumulativeCacheHitRate?: number;
}

export interface ContextCompactionPolicy {
  /** Effective minimum input budget after reserving provider output tokens. */
  inputBudgetTokens: number;
  /** Effective occupancy threshold, including the configured safety buffer. */
  scheduledAtPercent: number;
  /** Whether summaries are scheduled in the background. */
  background: boolean;
}

export interface ContextDetails {
  used?: number;
  window?: number;
  reserveOutputTokens: number;
  compaction: ContextCompactionPolicy;
  breakdown: ContextBreakdown | null;
  cumulative: ContextCumulativeUsage;
}

export interface ContextUsage {
  /** Tokens occupied after the latest assistant response, when known. */
  used?: number;
  /** Selected model's context window, when known. */
  window?: number;
  tokens?: number | null;
  contextWindow?: number | null;
  percent?: number | null;
}

export interface RunAgentTurnOptions {
  requestId?: string;
  queuedMs?: number;
  preflightMs?: number;
}

export interface StreamAgentTurnOptions extends RunAgentTurnOptions {
  /** Max buffered high-frequency delta events before dropping oldest deltas. Default 256. */
  maxBufferedDeltas?: number;
}

/**
 * Live handle returned by `AgentRuntime.streamAgentTurn(...)`.
 * Consumers can iterate `for await (const event of stream)`, await `stream.result`,
 * inspect `stream.getState()`, or push mid-turn guidance via `stream.steer(...)`.
 */
export interface AgentTurnStream extends AsyncIterable<AgentEvent> {
  readonly turnId: number;
  readonly requestId: string;
  /** Resolves with the turn's final text (or rejects on error/abort). */
  readonly result: Promise<string>;
  /** Inject a mid-turn steering message into the running turn. */
  steer(message: string, source?: SteeringSource): void;
  /** Current immutable snapshot of the turn finite state machine. */
  getState(): TurnStateSnapshot;
  /** Count of high-frequency delta events dropped due to slow consumption. */
  readonly droppedDeltas: number;
  /** Close the consumer event stream early without aborting the turn. */
  close(): void;
}

export interface RunTurnParams {
  input: string;
  session: { messages: Message[]; append(m: Message): void };
  signal: AbortSignal;
}
