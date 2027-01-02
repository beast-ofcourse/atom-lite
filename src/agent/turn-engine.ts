import type {
  AgentEvent,
  AgentRuntimeOptions,
  AgentSession,
  TurnStepTiming,
  TurnTiming,
} from "./types.js";
import type {
  AgentLimits,
  Message,
  ModelVariant,
  ToolCall,
  ToolDefinition,
} from "../types.js";
import type { ProviderAdapter } from "../providers/types.js";
import type { ProviderRetryOptions } from "../providers/retry.js";
import type { ContextManager } from "../context/manager.js";
import type { InstructionBaselineState } from "../context/instruction-baseline.js";
import type { CacheFingerprintTracker } from "../context/cache-diagnostics.js";
import { estimateMessageTokens } from "../context/budget.js";
import type { LockManager } from "../runtime/locks.js";
import type {
  BackgroundTask,
  BackgroundTaskManager,
  ForegroundShellHost,
} from "../runtime/background-tasks.js";
import type { ToolContext } from "../tools/types.js";
import type { UsageAttribution, UsageLedger } from "../usage/ledger.js";
import type { AgentPersona } from "../agents/registry.js";
import type { TelemetryEmitter } from "../telemetry/client.js";
import {
  classifyError,
  type ErrorClass,
  type ToolVia,
} from "../telemetry/events.js";
import type { AgentEventBus } from "./event-bus.js";
import type {
  TurnCommandInbox,
  TurnOutcome,
  TurnSingleFlightGuard,
  TurnStateMachine,
} from "./state-machine.js";
import {
  LoopGuard,
  repairDanglingToolCalls,
  StopGateTracker,
  truncateToolOutput,
  type LoopGuardOptions,
} from "./guards.js";
import {
  activeFilesFromSession,
  activeSessionEvents,
  findPriorModelErrorForRetry,
  sessionAffinityId,
  sessionContextMessages,
  syncInstructionBaseline,
} from "./session-sync.js";
import type { GoalGateController } from "./goal-gate.js";
import type { ToolCatalog, DispatchDecision } from "./tool-catalog.js";
import {
  createModelRecoveryState,
  executeModelStep,
  resetStepRecoveryCounters,
} from "./model-executor.js";
import { executeToolBatchPipeline } from "./tool-pipeline.js";
import { TurnRecorder } from "./turn-recorder.js";

const MAX_EXTENSION_CONTINUATIONS = 10;

export interface TurnUsageUpdate {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly budgetExceeded: boolean;
}

/**
 * Live runtime host interface consumed by the event-driven turn engine.
 * Mutable settings (provider, model, workspace, mode, persona, variant) are
 * read through getters so mid-turn switches apply on the very next step.
 */
export interface TurnEngineHost {
  readonly eventBus: AgentEventBus<AgentEvent>;
  readonly fsm: TurnStateMachine;
  readonly singleFlight: TurnSingleFlightGuard;
  readonly inbox: TurnCommandInbox;
  readonly toolCatalog: ToolCatalog;
  readonly goalGate: GoalGateController;
  readonly contextManager: ContextManager;
  readonly lockManager: LockManager;
  readonly cacheTracker: CacheFingerprintTracker;
  readonly backgroundTasks: BackgroundTaskManager | undefined;
  readonly foregroundShellHost: ForegroundShellHost | undefined;
  readonly telemetry: TelemetryEmitter | undefined;
  readonly usageLedger: UsageLedger | undefined;
  readonly usageSessionId: string | undefined;
  readonly usageAttribution: UsageAttribution | undefined;
  readonly retryOptions: Partial<ProviderRetryOptions> | undefined;
  readonly loopGuardOptions: LoopGuardOptions | undefined;
  readonly limits: AgentLimits;
  readonly maxSteps: number | null;
  readonly approvals: AgentRuntimeOptions["approvals"];
  readonly questions: AgentRuntimeOptions["questions"];
  readonly web: AgentRuntimeOptions["web"];
  readonly shell: AgentRuntimeOptions["shell"];
  readonly formatter: AgentRuntimeOptions["formatter"];
  readonly bashConcurrency: "serial" | "parallel";
  readonly streamToolDiffs: boolean;
  readonly rawSystemPrompt: string;
  readonly maxTokensPerTurn: number | null;
  readonly subagentStartContext: AgentRuntimeOptions["subagentStartContext"];

  getProvider(): ProviderAdapter;
  getModel(): string;
  getWorkspace(): string;
  getMode(): "plan" | "yolo";
  getEffort(): string;
  getReasoning(): string;
  getVariant(): ModelVariant | undefined;
  getPersona(): AgentPersona | undefined;
  getSupportsVision(): boolean | undefined;

  emitEvent(event: AgentEvent): void;
  onTurnBegin(session: AgentSession): void;
  onTurnFinish(): void;
  isTurnActive(): boolean;
  restoreContextMemory(session: AgentSession): void;
  syncStaticContext(files: string | null): void;
  captureRequestSettings(
    session: { id?: string; parentSession?: string },
    tools: ToolDefinition[],
  ): void;
  beginWarming(
    messages: Message[],
    tools: ToolDefinition[],
    session: { id?: string; parentSession?: string },
  ): Promise<void>;
  endWarming(): void;
  clearPendingCompactionFailure(): void;
  emitCompactionFailure(reason: string): void;
  handleContextCompacted(
    session: AgentSession,
    instructionState: InstructionBaselineState,
  ): InstructionBaselineState;
  recordStepUsage(usage: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  }): TurnUsageUpdate;
  noteReadPath(readPath: string): void;
  notifyBackgroundCompletion(task: BackgroundTask): void;
  reportToolRun(
    tool: string,
    isError: boolean | undefined,
    durationMs: number | undefined,
    via: ToolVia,
  ): void;
  getTurnToolRuns(): number;
}

export interface ExecuteTurnParams {
  turnId: number;
  requestId: string;
  input: string;
  session: AgentSession;
  signal: AbortSignal;
  queuedMs: number;
  reportedPreflightMs?: number;
}

/**
 * Execute one complete event-driven agent turn driven by `TurnStateMachine`,
 * `TurnCommandInbox`, `ModelStepExecutor`, `ToolBatchPipeline`, `StopGateTracker`,
 * `LoopGuard`, and `GoalGateController`.
 */
export async function executeAgentTurn(
  host: TurnEngineHost,
  params: ExecuteTurnParams,
): Promise<string> {
  const { turnId, requestId, input, session, signal, queuedMs } = params;
  const releaseSingleFlight = host.singleFlight.acquire(turnId, requestId);

  const startedAt = Date.now();
  let telemetryOutcome: "completed" | "aborted" | "error" = "completed";
  let errorClass: ErrorClass | undefined;
  let fsmOutcome: TurnOutcome = "completed";
  let fsmReason: string | undefined;

  host.eventBus.setActiveTurnId(turnId);
  host.onTurnBegin(session);
  if (host.eventBus.isObserved()) {
    host.emitEvent({ type: "turn_start", turnId, requestId, input });
  }
  host.fsm.startTurn(turnId, requestId);

  const turnChangedPaths = new Set<string>();
  const turnBashCommands: string[] = [];

  try {
    const result = await runTurnBody(
      host,
      params,
      startedAt,
      turnChangedPaths,
      turnBashCommands,
      (outcome, reason) => {
        fsmOutcome = outcome;
        fsmReason = reason;
      },
    );
    if (signal.aborted) {
      telemetryOutcome = "aborted";
      fsmOutcome = "aborted";
      fsmReason = "USER_CANCELLED";
    }
    return result;
  } catch (err) {
    if (signal.aborted) {
      telemetryOutcome = "aborted";
      fsmOutcome = "aborted";
      fsmReason = err instanceof Error ? err.message : "USER_CANCELLED";
    } else {
      telemetryOutcome = "error";
      errorClass = classifyError(err);
      fsmOutcome = "failed";
      fsmReason = err instanceof Error ? err.message : String(err);
    }
    throw err;
  } finally {
    host.onTurnFinish();

    const finalSnapshot = host.fsm.finish(fsmOutcome, fsmReason);
    host.fsm.resetToIdle();
    if (host.eventBus.isObserved()) {
      host.emitEvent({
        type: "turn_end",
        turnId,
        requestId,
        outcome: fsmOutcome,
        steps: finalSnapshot.step,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        ...(fsmReason !== undefined ? { reason: fsmReason } : {}),
      });
    }

    host.telemetry?.turnEnd({
      outcome: telemetryOutcome,
      durationMs: Date.now() - startedAt,
      errorClass,
      toolCallCount: host.getTurnToolRuns(),
    });
    if (errorClass) {
      host.telemetry?.error({ errorClass, source: "turn" });
    }
    host.telemetry?.maybeHeartbeat();

    releaseSingleFlight();
  }
}

async function runTurnBody(
  host: TurnEngineHost,
  params: ExecuteTurnParams,
  turnStartedAt: number,
  turnChangedPaths: Set<string>,
  turnBashCommands: string[],
  setOutcome: (outcome: TurnOutcome, reason?: string) => void,
): Promise<string> {
  const { turnId, requestId, input, session, signal, queuedMs } = params;
  const reportedPreflightMs = params.reportedPreflightMs;

  let firstBuildStartedAt: number | null = null;
  let contextBuildMs = 0;
  let serializeMs = 0;
  let preflightMs = reportedPreflightMs ?? 0;
  let modelCalls = 0;
  let firstRequestAt: number | null = null;
  let firstTokenMs: number | null = null;
  let firstToolStartMs: number | null = null;
  let toolBatchMs = 0;
  let lastBatchEndedAt: number | null = null;
  const steps: TurnStepTiming[] = [];
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let turnMessages: Message[] = [];
  let postTurnMs = 0;
  let emittedTiming = false;

  // Restore persisted session state before preparing this turn.
  host.restoreContextMemory(session);
  host.toolCatalog.restoreLoadedTools(activeSessionEvents(session));
  host.goalGate.restoreFromSession(session);
  const repaired = repairDanglingToolCalls(session.messages);
  if (repaired.changed) {
    session.messages.splice(0, session.messages.length, ...repaired.messages);
  }

  const syncInstructions = (): InstructionBaselineState =>
    syncInstructionBaseline({
      workspace: host.getWorkspace(),
      session,
      contextManager: host.contextManager,
      onUpdated: (update) => {
        host.emitEvent({
          type: "instructions_updated",
          added: update.added,
          changed: update.changed,
          removed: update.removed,
        });
      },
    });
  let instructionState = syncInstructions();

  host.contextManager.setUsageContext?.(
    session.id ?? "",
    requestId,
    host.usageAttribution,
  );
  session.appendEvent?.({
    type: "model_request_id",
    requestId,
    turn: turnId,
  });
  host.emitEvent({ type: "request_id", requestId });

  const emitTurnTiming = (): void => {
    if (emittedTiming) return;
    emittedTiming = true;
    const toolDefinitionTokens = host.toolCatalog.getToolDefinitionTokens();
    const systemTokens = turnMessages
      .filter((message) => message.role === "system")
      .reduce((sum, message) => sum + estimateMessageTokens(message), 0);
    const historyTokens = turnMessages
      .filter(
        (message) => message.role === "user" || message.role === "assistant",
      )
      .reduce((sum, message) => sum + estimateMessageTokens(message), 0);
    const toolResultTokens = turnMessages
      .filter((message) => message.role === "tool")
      .reduce((sum, message) => sum + estimateMessageTokens(message), 0);
    const timing: TurnTiming = {
      turnId,
      requestId,
      modelCalls,
      queuedMs,
      preflightMs,
      contextBuildMs,
      serializeMs,
      requestSentAt: firstRequestAt,
      firstTokenMs,
      firstToolStartMs,
      toolBatchMs,
      postTurnMs,
      steps,
      fixedPromptTokens: systemTokens + toolDefinitionTokens,
      historyTokens,
      toolResultTokens,
      inputTokens,
      cachedInputTokens,
      outputTokens,
    };
    try {
      session.appendEvent?.({ type: "turn_timing", timing });
    } catch {
      // Timing is observability; never fail a turn because it could not persist.
    }
    try {
      host.emitEvent({ type: "turn_timing", timing });
    } catch {
      // A sink error must not change the turn result.
    }
  };

  host.backgroundTasks?.drainCompleted();

  const priorModelError = findPriorModelErrorForRetry(session, input);
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: input }],
  });
  if (priorModelError) {
    try {
      session.appendEvent?.({
        type: "user_message_retry",
        retry_of: priorModelError.id ?? priorModelError.requestId,
        reason: String(priorModelError.reason ?? priorModelError.message ?? ""),
      });
    } catch {
      // Best-effort retry attribution.
    }
  }

  await host.toolCatalog.dispatchExtension("turn_start", {
    type: "turn_start",
  });

  const stopGate = new StopGateTracker();
  const loopGuard = new LoopGuard({
    ...(host.loopGuardOptions ?? {}),
    maxSteps: host.maxSteps ?? host.loopGuardOptions?.maxSteps ?? null,
  });
  const recovery = createModelRecoveryState();
  const goalReviewBudget = { localNudges: 0, checkFixRounds: 0 };
  let extensionContinuations = 0;
  let budgetExceeded = false;
  const pendingUpdates: Promise<unknown>[] = [];

  const drainPendingUpdates = async (): Promise<void> => {
    if (pendingUpdates.length === 0) return;
    const pending = pendingUpdates.splice(0);
    if (signal.aborted) return;
    const pendingDispatch = Promise.all(pending);
    let onAbort!: () => void;
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve;
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([pendingDispatch, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };

  const dispatchAgentSettled = async (): Promise<void> => {
    await drainPendingUpdates();
    await host.toolCatalog.dispatchExtension("agent_settled", {
      type: "agent_settled",
    });
  };

  const extensionDispatch = host.toolCatalog.getExtensionDispatch();

  try {
    while (true) {
      // Goal pause is enforced between iterations once in-flight work completes.
      if (host.goalGate.getStatus() === "paused") {
        host.goalGate.emitState();
        host.fsm.transition("settling", "goal_paused");
        await dispatchAgentSettled();
        setOutcome("goal_paused", "GOAL_PAUSED");
        return "GOAL_PAUSED";
      }

      // Drain queued steering messages / background completion notices into the session.
      const drainedSteering = host.inbox.drainSteering();
      if (drainedSteering.length > 0) {
        for (const msg of drainedSteering) {
          session.appendMessage({
            role: "user",
            content: [{ type: "text", text: msg.text }],
          });
        }
        if (host.eventBus.isObserved()) {
          host.emitEvent({
            type: "steering_injected",
            turnId,
            count: drainedSteering.length,
            sources: drainedSteering.map((m) => m.source),
          });
        }
      }

      if (signal.aborted) {
        host.backgroundTasks?.cancelExcept("subagent");
        throw new Error("USER_CANCELLED");
      }

      const stepNumber = host.fsm.nextStep();
      const stepBudget = loopGuard.checkStepBudget(stepNumber);
      if (stepBudget.action === "stop") {
        if (host.eventBus.isObserved()) {
          host.emitEvent({
            type: "loop_guard",
            kind: stepBudget.kind,
            action: "stop",
            step: stepNumber,
            detail: stepBudget.detail,
            blocks: stepBudget.blocks,
          });
        }
        host.fsm.transition("settling", "max_steps");
        await dispatchAgentSettled();
        setOutcome("budget_reached", "TASK_BUDGET_REACHED");
        return "TASK_BUDGET_REACHED";
      }

      if (host.eventBus.isObserved()) {
        host.emitEvent({ type: "step_start", turnId, step: stepNumber });
      }

      // Phase: building_context
      host.fsm.transition("building_context");
      instructionState = syncInstructions();
      host.syncStaticContext(activeFilesFromSession(session));
      if (firstBuildStartedAt === null) {
        firstBuildStartedAt = Date.now();
        if (reportedPreflightMs === undefined) {
          preflightMs = firstBuildStartedAt - turnStartedAt;
        }
      }
      const offeredForBuild = host.toolCatalog
        .providerTools()
        .map((tool) => tool.definition);
      host.captureRequestSettings(session, offeredForBuild);
      const buildStartedAt = Date.now();
      const postBatchTailMs =
        lastBatchEndedAt === null ? 0 : buildStartedAt - lastBatchEndedAt;
      host.clearPendingCompactionFailure();
      const messages = await host.contextManager.build(
        host.getWorkspace(),
        sessionContextMessages(session),
        signal,
      );
      host.toolCatalog.consumeEnabledToolsHint();
      const buildMs = Date.now() - buildStartedAt;
      contextBuildMs += buildMs;
      turnMessages = messages;
      await host.toolCatalog.dispatchExtension("context_build", {
        type: "context_build",
        messages,
      });

      const compactionFailure = host.contextManager.consumeCompactionFailure();
      if (compactionFailure) {
        host.emitCompactionFailure(compactionFailure);
      }
      if (host.contextManager.consumeCompaction()) {
        instructionState = host.handleContextCompacted(
          session,
          instructionState,
        );
      }

      // Phase: streaming_model
      host.fsm.transition("streaming_model");
      host.fsm.recordModelCall();
      modelCalls += 1;

      const providerTools = host.toolCatalog.providerTools();
      const providerToolDefinitions = providerTools.map((t) => t.definition);
      const stepOutcome = await executeModelStep({
        provider: host.getProvider(),
        model: host.getModel(),
        messages,
        tools: providerToolDefinitions,
        effort: host.getEffort(),
        reasoning: host.getReasoning(),
        variant: host.getVariant(),
        temperature: host.getPersona()?.temperature,
        signal,
        requestId,
        turnId,
        turnStartedAt,
        buildMs,
        postBatchTailMs,
        session,
        sessionId: sessionAffinityId(session),
        usageSessionId: host.usageSessionId,
        usageAttribution: host.usageAttribution,
        usageLedger: host.usageLedger,
        cacheTracker: host.cacheTracker,
        toolChangeDetail: host.toolCatalog.getPendingToolChangeDetail(),
        retryOptions: host.retryOptions,
        recovery,
        steps,
        emitEvent: (ev) => host.emitEvent(ev),
        dispatchExtension: extensionDispatch,
        onBeforeStream: () =>
          host.beginWarming(messages, providerToolDefinitions, session),
        onAfterStream: () => host.endWarming(),
        onForceCompact: () => host.contextManager.setForceCompact(true),
        onSerialized: (elapsedMs) => {
          serializeMs += elapsedMs;
        },
        onFirstToken: (callFirstTokenMs) => {
          if (firstTokenMs === null) firstTokenMs = callFirstTokenMs;
        },
        onRequestSent: (requestStartedAt) => {
          if (firstRequestAt === null) firstRequestAt = requestStartedAt;
        },
        onEnteringRetry: (detail) => {
          host.fsm.transition("retrying_model", detail);
        },
        onToolChangeDetailConsumed: () => {
          host.toolCatalog.clearPendingToolChangeDetail();
        },
        onUsageRecorded: (response) => {
          if (!response?.usage) return;
          const delta = host.recordStepUsage(response.usage);
          inputTokens += delta.inputTokens;
          cachedInputTokens += delta.cachedInputTokens;
          outputTokens += delta.outputTokens;
          if (delta.budgetExceeded) budgetExceeded = true;
        },
      });

      if (stepOutcome.kind === "retry") {
        if (host.eventBus.isObserved()) {
          host.emitEvent({
            type: "step_end",
            turnId,
            step: stepNumber,
            toolCallCount: 0,
            hasFinalAnswer: false,
          });
        }
        continue;
      }

      const { recordedText: text, toolCalls } = stepOutcome;

      // Branch A: No tool calls -> stop verification, goal review, settle.
      if (toolCalls.length === 0) {
        host.fsm.transition("verifying_stop");

        let continued = false;
        const turnResults = await host.toolCatalog.dispatchExtension(
          "turn_end",
          { type: "turn_end" },
        );
        for (const r of turnResults ?? []) {
          if (r && typeof r === "object" && (r as DispatchDecision).continue) {
            continued = true;
          }
        }
        if (continued && extensionContinuations < MAX_EXTENSION_CONTINUATIONS) {
          extensionContinuations++;
          if (host.eventBus.isObserved()) {
            host.emitEvent({
              type: "step_end",
              turnId,
              step: stepNumber,
              toolCallCount: 0,
              hasFinalAnswer: false,
            });
          }
          continue;
        }

        continued = false;
        const settleResults = await host.toolCatalog.dispatchExtension(
          "agent_before_settle",
          { type: "agent_before_settle" },
        );
        for (const r of settleResults ?? []) {
          if (r && typeof r === "object" && (r as DispatchDecision).continue) {
            continued = true;
          }
        }
        if (continued && extensionContinuations < MAX_EXTENSION_CONTINUATIONS) {
          extensionContinuations++;
          if (host.eventBus.isObserved()) {
            host.emitEvent({
              type: "step_end",
              turnId,
              step: stepNumber,
              toolCallCount: 0,
              hasFinalAnswer: false,
            });
          }
          continue;
        }

        const stopDecision = stopGate.evaluateStop();
        if (stopDecision.shouldNudge) {
          host.emitEvent({
            type: "stop_gate_nudge",
            round: stopDecision.round,
            tool: stopDecision.tool,
            evidence: stopDecision.evidence,
          });
          session.appendMessage({
            role: "user",
            content: [{ type: "text", text: stopDecision.prompt }],
          });
          if (host.eventBus.isObserved()) {
            host.emitEvent({
              type: "step_end",
              turnId,
              step: stepNumber,
              toolCallCount: 0,
              hasFinalAnswer: false,
            });
          }
          continue;
        }

        if (!budgetExceeded) {
          if (host.goalGate.shouldRunGate()) {
            host.fsm.transition("reviewing_goal");
          }
          const gate = await host.goalGate.runReviewGate({
            session,
            finalText: recovery.answerPrefix + text,
            signal,
            changedPaths: turnChangedPaths,
            bashCommands: turnBashCommands,
            budget: goalReviewBudget,
          });
          if (gate.action === "paused") {
            host.goalGate.emitState();
            host.fsm.transition("settling", "goal_paused");
            await dispatchAgentSettled();
            setOutcome("goal_paused", "GOAL_PAUSED");
            return "GOAL_PAUSED";
          }
          if (gate.action === "continue") {
            if (host.eventBus.isObserved()) {
              host.emitEvent({
                type: "step_end",
                turnId,
                step: stepNumber,
                toolCallCount: 0,
                hasFinalAnswer: false,
              });
            }
            continue;
          }
          if (host.eventBus.isObserved()) {
            host.emitEvent({
              type: "step_end",
              turnId,
              step: stepNumber,
              toolCallCount: 0,
              hasFinalAnswer: true,
            });
          }
          host.fsm.transition("settling");
          await dispatchAgentSettled();
          setOutcome("completed");
          return gate.text;
        }

        if (host.eventBus.isObserved()) {
          host.emitEvent({
            type: "step_end",
            turnId,
            step: stepNumber,
            toolCallCount: 0,
            hasFinalAnswer: true,
          });
        }
        host.fsm.transition("settling", "token_budget_reached");
        await dispatchAgentSettled();
        setOutcome("budget_reached", "TOKEN_BUDGET_REACHED");
        return "TOKEN_BUDGET_REACHED";
      }

      // Branch B: Tool calls present -> executing_tools
      host.fsm.transition("executing_tools");

      const toolContext = buildToolContext(
        host,
        session,
        signal,
        pendingUpdates,
      );
      host.toolCatalog.setCodeModeContext(toolContext);

      const goalBeforeTools = host.goalGate.captureSnapshot();
      const wrappedToolMap = host.toolCatalog.directCallToolMap();

      const batchOutcome = await executeToolBatchPipeline({
        step: stepNumber,
        toolCalls,
        workspace: host.getWorkspace(),
        toolMap: wrappedToolMap,
        toolContext,
        maxParallelToolCalls: host.limits.maxParallelToolCalls,
        maxToolOutputBytes: host.limits.maxToolOutputBytes,
        signal,
        lockManager: host.lockManager,
        bashConcurrency: host.bashConcurrency,
        dispatchExtension: extensionDispatch,
        truncateOutput: truncateToolOutput,
        beforeExecute: (execCalls: ToolCall[]) => {
          const decision = loopGuard.evaluateToolBatch(execCalls);
          if (decision.action === "allow") return undefined;
          if (host.eventBus.isObserved()) {
            host.emitEvent({
              type: "loop_guard",
              kind: decision.kind,
              action: decision.action,
              step: stepNumber,
              detail: decision.detail,
              blocks: decision.blocks,
            });
          }
          return {
            skip: true as const,
            toolErrorMessage:
              decision.toolErrorMessage ??
              "REPEATED_TOOL_CALL: identical call repeated without progress; change your approach.",
            stopTurn: decision.action === "stop",
          };
        },
        onProgress: (progress) => {
          if (progress.status === "started") {
            host.fsm.markToolStarted(progress.toolCallId);
          } else if (progress.status === "completed") {
            host.fsm.markToolCompleted(progress.toolCallId);
          }
          if (host.eventBus.isObserved()) {
            host.emitEvent({
              type: "execution_progress",
              ...progress,
            });
          }
        },
        onToolRun: (name, isError, durationMs) => {
          host.reportToolRun(name, isError, durationMs, "direct");
        },
        onChangedPath: (filePath) => {
          turnChangedPaths.add(filePath);
        },
        onBashCommand: (command) => {
          turnBashCommands.push(command);
        },
      });

      if (firstToolStartMs === null && batchOutcome.firstToolStartAt !== null) {
        firstToolStartMs = batchOutcome.firstToolStartAt - turnStartedAt;
      }
      toolBatchMs += batchOutcome.batchDurationMs;

      const recorder = new TurnRecorder({
        session,
        onEvent: (ev) => host.emitEvent(ev as AgentEvent),
        extensionDispatch,
        prices: host.usageLedger?.prices,
        provider: host.getProvider().id,
        model: host.getModel(),
      });

      if (batchOutcome.loopGuarded) {
        for (const r of batchOutcome.orderedResults) {
          recorder.recordToolResult(r);
        }
        lastBatchEndedAt = Date.now();
        if (host.eventBus.isObserved()) {
          host.emitEvent({
            type: "step_end",
            turnId,
            step: stepNumber,
            toolCallCount: toolCalls.length,
            hasFinalAnswer: false,
          });
        }
        if (batchOutcome.stopTurn) {
          host.fsm.transition("settling", "loop_guard_stopped");
          await dispatchAgentSettled();
          setOutcome("loop_stopped", "REPEATED_TOOL_CALL");
          return recovery.answerPrefix + text;
        }
        continue;
      }

      stopGate.recordBatchResults(batchOutcome.orderedResults);
      lastBatchEndedAt = Date.now();
      resetStepRecoveryCounters(recovery);

      for (const r of batchOutcome.orderedResults) {
        recorder.recordToolResult(r);
      }

      if (host.eventBus.isObserved()) {
        host.emitEvent({
          type: "step_end",
          turnId,
          step: stepNumber,
          toolCallCount: toolCalls.length,
          hasFinalAnswer: false,
        });
      }

      // Explicit tool-triggered turn end (e.g. submit_result).
      if (batchOutcome.hasEndTurn) {
        host.fsm.transition("settling", "tool_end_turn");
        await dispatchAgentSettled();
        setOutcome("completed");
        return recovery.answerPrefix + text;
      }

      host.goalGate.syncIfMutated(goalBeforeTools, session);

      if (budgetExceeded) {
        host.fsm.transition("settling", "token_budget_reached");
        await dispatchAgentSettled();
        setOutcome("budget_reached", "TOKEN_BUDGET_REACHED");
        return "TOKEN_BUDGET_REACHED";
      }

      if (batchOutcome.hasQuestionDismissed) {
        host.fsm.transition("settling", "question_dismissed");
        await dispatchAgentSettled();
        setOutcome("completed");
        return recovery.answerPrefix + text;
      }

      host.backgroundTasks?.drainCompleted();

      if (batchOutcome.terminate) {
        host.fsm.transition("settling", "extension_terminated");
        await dispatchAgentSettled();
        setOutcome("terminated");
        return recovery.answerPrefix + text;
      }
    }
  } finally {
    if (signal.aborted) {
      host.backgroundTasks?.cancelExcept("subagent");
    }
    await drainPendingUpdates();
    const postTurnStartedAt = Date.now();
    try {
      await session.flush?.();
    } catch (error) {
      host.emitEvent({
        type: "error",
        message: `session persist failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    postTurnMs = Date.now() - postTurnStartedAt;
    emitTurnTiming();
  }
}

function buildToolContext(
  host: TurnEngineHost,
  session: AgentSession,
  signal: AbortSignal,
  pendingUpdates: Promise<unknown>[],
): ToolContext {
  const foregroundHost = host.foregroundShellHost;
  const hasToolUpdateHandler = host.toolCatalog.extensionHasHandler(
    "tool_execution_update",
  );
  return {
    workspace: host.getWorkspace(),
    mode: host.getMode(),
    bashOnly: host.toolCatalog.getBashOnly(),
    web: host.web,
    shell: host.shell,
    formatter: host.formatter,
    supportsVision: host.getSupportsVision(),
    backgroundTasks: host.backgroundTasks,
    ...(foregroundHost
      ? {
          registerForegroundShell: (handoff: () => boolean) =>
            foregroundHost.registerForegroundShell(handoff),
          adoptForegroundShell: (
            command: string,
            child: ReturnType<typeof import("node:child_process").spawn>,
            priorOutput: string,
            startedAt: number,
          ) =>
            foregroundHost.adopt(
              command,
              child,
              priorOutput,
              startedAt,
              foregroundHost === host.backgroundTasks
                ? undefined
                : {
                    onComplete: (task: BackgroundTask) => {
                      if (!host.isTurnActive()) return false;
                      host.notifyBackgroundCompletion(task);
                      return true;
                    },
                  },
            ),
        }
      : {}),
    goal: host.goalGate.getStore(),
    goalReviewConfigured: host.goalGate.hasReviewer(),
    signal,
    maxBashTimeMs: host.limits.maxBashTimeMs,
    maxToolOutputBytes: host.limits.maxToolOutputBytes,
    onReadPath: (readPath: string) => host.noteReadPath(readPath),
    approvals: host.approvals,
    questions: host.questions,
    toolSearch: (query: string, limit: number) =>
      host.toolCatalog.searchAndActivateTools(query, limit),
    agentPermissions: host.getPersona()?.permissions,
    isToolDisabled: (name: string) => host.toolCatalog.isToolDisabled(name),
    captureProducerContext: host.subagentStartContext
      ? () =>
          host.subagentStartContext?.({
            workspace: host.getWorkspace(),
            session: {
              id: session.id,
              parentSession: session.parentSession,
              filePath: session.filePath,
            },
            provider: host.getProvider(),
            model: host.getModel(),
            tools: host.toolCatalog
              .getTools()
              .filter(
                (tool) =>
                  !host.toolCatalog.isToolDisabled(tool.definition.name),
              ),
            mode: host.getMode(),
            limits: { ...host.limits },
            web: host.web,
            shell: host.shell,
            formatter: host.formatter,
            systemPrompt: host.rawSystemPrompt,
            instructions: [
              ...host.contextManager.getInstructionTexts(host.getWorkspace()),
            ],
            goal: host.goalGate.getGoal()
              ? {
                  statement: host.goalGate.getGoal()!.statement,
                  criteria: [...host.goalGate.getGoal()!.criteria],
                }
              : undefined,
            maxTokensPerTurn: host.maxTokensPerTurn,
            supportsVision: host.getSupportsVision(),
            disabledTools: host.toolCatalog.getDisabledTools(),
            getDisabledTools: () => host.toolCatalog.getDisabledTools(),
          })
      : undefined,
    onToolOutput: (
      call: { id: string; name: string },
      stream: "stdout" | "stderr",
      text: string,
    ) => {
      host.emitEvent({
        type: "tool_output",
        toolCallId: call.id,
        name: call.name,
        stream,
        text,
      });
      if (!hasToolUpdateHandler) return;
      const updateDispatch = Promise.resolve().then(() =>
        host.toolCatalog.dispatchExtension("tool_execution_update", {
          type: "tool_execution_update",
          toolCallId: call.id,
          name: call.name,
          stream,
          text,
        }),
      );
      pendingUpdates.push(updateDispatch);
      updateDispatch.catch(() => {});
    },
    ...(host.streamToolDiffs
      ? {
          onToolDiff: (call: { id: string; name: string }, lines: string[]) => {
            host.emitEvent({
              type: "tool_diff",
              toolCallId: call.id,
              name: call.name,
              lines,
            });
          },
        }
      : {}),
  };
}
