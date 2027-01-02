import type {
  AgentEvent,
  AgentRuntimeOptions,
  AgentSession,
  AgentTurnStream,
  ContextUsage,
  RunAgentTurnOptions,
  StreamAgentTurnOptions,
} from "./types.js";
import { DEFAULT_LIMITS } from "../types.js";
import type {
  AgentLimits,
  Message,
  ModelVariant,
  ToolDefinition,
} from "../types.js";
import { DEFAULT_VARIANT_ID } from "../providers/model-catalog.js";
import {
  withProviderRetry,
  type ProviderRetryOptions,
} from "../providers/retry.js";
import type { Tool, ToolContext, ToolSearchOutcome } from "../tools/types.js";
import type { CodeModeSurface } from "../codemode/selection.js";
import { randomUUID } from "node:crypto";
import { BASH_ONLY_INSTRUCTION } from "../runtime/modes.js";
import { LockManager } from "../runtime/locks.js";
import {
  ContextManager,
  type SummaryRequestShape,
} from "../context/manager.js";
import { discoverInstructionPaths } from "../context/instructions.js";
import { CacheWarmer } from "../context/warming.js";
import { CacheFingerprintTracker } from "../context/cache-diagnostics.js";
import type { InstructionBaselineState } from "../context/instruction-baseline.js";
import {
  DEFAULT_SYSTEM_PROMPT,
  withRuntimeEnvironment,
} from "./system-prompt.js";
import { defaultShell, shellDisplayName } from "../security/process.js";
import {
  BackgroundTaskManager,
  type BackgroundTask,
  type ForegroundShellHost,
} from "../runtime/background-tasks.js";
import { formatSubagentCompletionNotice } from "../runtime/subagent-envelope.js";
import type {
  GoalCriterionInput,
  GoalHistoryEntry,
  GoalState,
} from "../runtime/goal.js";
import { modelRequestOptions, runModelTurn } from "./model-turn.js";
import { costForUsage } from "../usage/pricing.js";
import type { TelemetryEmitter } from "../telemetry/client.js";
import type { ToolVia } from "../telemetry/events.js";
import type { AgentPersona } from "../agents/registry.js";
import { composePersonaSystemPrompt } from "../agents/persona.js";
import {
  AgentEventBus,
  AsyncEventChannel,
  type AgentEventEnvelope,
  type AgentEventEnvelopeListener,
  type AgentEventListener,
} from "./event-bus.js";
import {
  TurnCommandInbox,
  TurnConcurrencyError,
  TurnSingleFlightGuard,
  TurnStateMachine,
  type SteeringSource,
  type TurnStateSnapshot,
} from "./state-machine.js";
import type { LoopGuardOptions } from "./guards.js";
import {
  activeFilesFromSession,
  activeSessionEvents,
  computeRestoredUsageTotals,
  foldInstructionBaselineOnCompaction,
  latestSessionEvent,
  sessionAffinityId,
  sessionCompactionMemory,
  sessionContextMessages,
  sessionSelectionForSession,
  type SessionCompactionMemory,
} from "./session-sync.js";
import { GoalGateController, type GoalEventSession } from "./goal-gate.js";
import {
  ToolCatalog,
  type ExtensionDispatchFn,
  type ExtensionDispatchProbe,
} from "./tool-catalog.js";
import { executeAgentTurn, type TurnEngineHost } from "./turn-engine.js";

// Re-export session projection helpers and probe type for backward compatibility.
export {
  activeSessionEvents,
  sessionContextMessages,
  sessionCompactionMemory,
  sessionAffinityId,
  sessionSelectionForSession,
  type SessionCompactionMemory,
  type ExtensionDispatchProbe,
};

/** Cache-relevant settings captured when a real request is dispatched. */
interface RequestSettingsSnapshot {
  sessionId?: string;
  model: string;
  tools: ToolDefinition[];
  variant?: ModelVariant;
  options: Record<string, unknown>;
}

export class AgentRuntime {
  /** Typed multi-subscriber event bus backing all runtime events and streams. */
  readonly events: AgentEventBus<AgentEvent>;

  private provider: AgentRuntimeOptions["provider"];
  private model: string;
  private readonly initialModel: string;
  private workspace: string;
  private approvals: AgentRuntimeOptions["approvals"];
  private questions: AgentRuntimeOptions["questions"];
  private web: AgentRuntimeOptions["web"];
  private shell: AgentRuntimeOptions["shell"];
  private formatter: AgentRuntimeOptions["formatter"];
  private readonly promptShell: string;
  private mode: "plan" | "yolo";
  private maxTokensPerSession: number | null;
  private maxTokensPerTurn: number | null;
  private timeBudgetSec: number | null;
  private deadline: number | null = null;
  private totalTokensUsed = 0;
  private contextManager: ContextManager;
  private pendingCompactionFailure: {
    model: string;
    strategy: string;
    reason?: string;
  } | null = null;
  private lastCompactionOutcome: {
    status: "success" | "failed" | "noop";
    reason?: string;
  } = { status: "noop" };
  /** System prompt without host environment or persona, used when recomposing. */
  private rawSystemPrompt: string;
  /** System prompt without any persona body, used when recomposing. */
  private baseSystemPrompt: string;
  private persona: AgentPersona | undefined;
  private streamToolDiffs: boolean;
  private effort: string;
  private reasoning: string;
  private variantId: string;
  private variants: ModelVariant[];
  private bashConcurrency: "serial" | "parallel";
  private limits: AgentLimits;
  private maxSteps: number | null;
  private retryOptions: Partial<ProviderRetryOptions> | undefined;
  private loopGuardOptions: LoopGuardOptions | undefined;
  private usageLedger: AgentRuntimeOptions["usageLedger"];
  private lockManager: LockManager;
  private telemetry: TelemetryEmitter | undefined;
  private subagentStartContext: AgentRuntimeOptions["subagentStartContext"];
  private usageSessionId: string | undefined;
  private usageAttribution: AgentRuntimeOptions["usageAttribution"];
  private turnToolRuns = 0;
  private turnActive = false;
  private turnIndex = 0;

  private contextWindow: number | undefined;
  private contextUsed: number | undefined;
  private cumulativeInput = 0;
  private cumulativeOutput = 0;
  private cumulativeCacheRead = 0;
  private cumulativeCacheWrite = 0;
  private cumulativeCost = 0;
  private latestCacheHitRate: number | undefined;
  private cumulativeCacheHitRate: number | undefined;
  private supportsVision: boolean | undefined;
  private backgroundTasks: BackgroundTaskManager | undefined;
  private foregroundShellHost: ForegroundShellHost | undefined;
  private currentSession?: Pick<
    AgentSession,
    "appendMessage" | "appendEvent" | "id" | "parentSession"
  >;
  private warmer: CacheWarmer | null = null;
  private lastRequestSettings: RequestSettingsSnapshot | null = null;
  private readonly cacheTracker = new CacheFingerprintTracker();

  // Composed event-driven subsystems.
  private readonly fsm: TurnStateMachine;
  private readonly singleFlight = new TurnSingleFlightGuard();
  private readonly inbox: TurnCommandInbox;
  private hasExternalSteeringQueue = false;
  private readonly goalGate: GoalGateController;
  private readonly toolCatalog: ToolCatalog;

  constructor(options: AgentRuntimeOptions) {
    this.events = new AgentEventBus<AgentEvent>({
      primarySink: options.onEvent,
      maxHistory: options.eventHistoryLimit,
      onListenerError: options.onEventListenerError,
    });

    this.fsm = new TurnStateMachine({
      onTransition: (transition) => {
        if (!this.events.isObserved()) return;
        this.events.emit({
          type: "phase_change",
          turnId: transition.turnId,
          from: transition.from,
          to: transition.to,
          step: transition.step,
          previousPhaseDurationMs: transition.previousPhaseDurationMs,
          ...(transition.detail !== undefined
            ? { detail: transition.detail }
            : {}),
        });
      },
    });

    this.inbox = new TurnCommandInbox({
      externalQueue: options.steeringQueue,
    });
    this.hasExternalSteeringQueue = options.steeringQueue !== undefined;

    this.provider = options.provider;
    this.model = options.model ?? options.provider.model ?? "default";
    this.initialModel = this.model;
    this.workspace = options.workspace ?? process.cwd();
    this.approvals = options.approvals;
    this.questions = options.questions;
    this.web = options.web;
    this.shell = options.shell;
    this.formatter = options.formatter;
    this.promptShell = options.shell?.shellPath
      ? shellDisplayName(options.shell)
      : defaultShell();
    this.mode = options.mode ?? "yolo";
    this.maxTokensPerSession = options.maxTokensPerSession ?? null;
    this.maxTokensPerTurn = options.maxTokensPerTurn ?? null;
    this.timeBudgetSec = options.timeBudgetSec ?? null;
    this.streamToolDiffs = options.streamToolDiffs === true;
    this.effort = options.effort ?? "medium";
    this.reasoning = options.reasoning ?? options.effort ?? "medium";
    this.variantId = options.variant ?? DEFAULT_VARIANT_ID;
    this.variants = options.variants ?? [];
    this.bashConcurrency = options.bashConcurrency ?? "parallel";
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) };
    this.maxSteps =
      options.maxSteps !== undefined
        ? options.maxSteps
        : (this.limits.maxSteps ?? null);
    this.retryOptions = options.retry;
    this.loopGuardOptions = options.loopGuard;
    this.usageLedger = options.usageLedger;
    this.lockManager = options.lockManager ?? new LockManager();
    this.telemetry = options.telemetry;
    this.subagentStartContext = options.subagentStartContext;
    this.usageSessionId = options.usageSessionId;
    this.usageAttribution = options.usageAttribution;
    this.contextWindow = options.contextWindow;
    this.supportsVision = options.supportsVision;

    this.contextManager =
      options.contextManager ??
      new ContextManager({
        systemPrompt: options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
        maxInputTokens: null,
        reserveOutputTokens: 4096,
        compactAtPercent: 85,
        maxProjectInstructionBytes: 30000,
        provider: options.provider,
        model: options.model ?? options.provider.model ?? "default",
        usageLedger: options.usageLedger,
        keepTokens: options.keepTokens,
        instructions: options.instructions,
        instructionUrlContent: options.instructionUrlContent,
        buffer: options.buffer,
        background: options.background,
        compactionStrategy: options.compactionStrategy,
        cacheMode: options.cacheMode,
      });
    this.contextManager.setCompactionLifecycleCallback((phase, detail) => {
      if (phase === "started") {
        this.emitEvent({ type: "context_compaction_started", ...detail });
      } else {
        this.pendingCompactionFailure = {
          model: detail.model,
          strategy: detail.strategy,
          reason: detail.reason,
        };
      }
    });

    this.rawSystemPrompt =
      options.systemPrompt ?? this.contextManager.getSystemPrompt();
    this.baseSystemPrompt = withRuntimeEnvironment(
      this.rawSystemPrompt,
      this.workspace,
      this.promptShell,
    );
    this.contextManager.setSystemPrompt(this.baseSystemPrompt);
    this.persona = options.persona;
    if (this.persona) {
      this.contextManager.setSystemPrompt(
        composePersonaSystemPrompt(this.baseSystemPrompt, this.persona),
      );
    }

    this.backgroundTasks =
      options.backgroundTasks === null
        ? undefined
        : (options.backgroundTasks ?? new BackgroundTaskManager());
    this.foregroundShellHost =
      options.foregroundShellHost ?? this.backgroundTasks;
    this.backgroundTasks?.setOnComplete((t) =>
      this.notifyBackgroundCompletion(t),
    );

    this.goalGate = new GoalGateController({
      workspace: this.workspace,
      goalStore: options.goalStore,
      goalReviewer: options.goalReviewer,
      goalConfig: options.goalConfig,
      shellPath: options.shell?.shellPath,
      emitEvent: (ev) => this.emitEvent(ev),
    });

    this.toolCatalog = new ToolCatalog({
      tools: options.tools,
      codeMode: options.codeMode,
      bashOnly: options.bashOnly,
      disabledTools: options.disabledTools,
      getDisabledTools: options.getDisabledTools,
      hasQuestions: () => this.questions !== undefined,
      lockManager: this.lockManager,
      bashConcurrency: this.bashConcurrency,
      extensionDispatch: options.extensionDispatch as
        ExtensionDispatchFn | undefined,
      emitEvent: (ev) => this.emitEvent(ev),
      onToolTokenOverheadChanged: (overhead) => {
        this.contextManager.setToolTokenOverhead?.(overhead);
      },
      onPromptSuffixChanged: (suffix) => {
        this.contextManager.setPromptSuffix(suffix);
      },
      onToolRunTelemetry: (name, isError, durationMs, via) => {
        this.reportToolRun(name, isError, durationMs, via);
      },
      getCurrentSession: () => this.currentSession,
    });

    this.contextManager.setModelContextWindow(options.contextWindow);
    if (options.allowWarming !== false) {
      this.warmer = new CacheWarmer({
        provider: this.provider,
        warming: options.warming,
      });
      this.contextManager.setModelRequestObserver({
        onStart: (request) => this.warmer?.beginRequest(request),
        onEnd: () => {
          void this.warmer?.endRequest();
        },
      });
    }
  }

  /**
   * Backward-compatible accessor for legacy tests assigning `(runtime as any).onEvent = fn`.
   * Delegates to the primary sink slot on `this.events`.
   */
  private get onEvent(): AgentRuntimeOptions["onEvent"] {
    return this.events.getPrimarySink();
  }

  private set onEvent(sink: AgentRuntimeOptions["onEvent"]) {
    this.events.setPrimarySink(sink);
  }

  /** Backward-compatible accessor for tests inspecting `runtime["tools"]`. */
  private get tools(): Tool[] {
    return this.toolCatalog.getTools();
  }

  private emitEvent(event: AgentEvent): void {
    this.events.emit(event);
  }

  // ---------------------------------------------------------------------------
  // Event-driven subscription, state inspection, steering, and lifecycle APIs
  // ---------------------------------------------------------------------------

  /**
   * Replace the primary event consumer. The TUI uses this at startup; the web
   * server uses it when it owns the runtime. Additional subscribers registered
   * via `subscribe()`, `on()`, `once()`, or `streamAgentTurn()` remain intact.
   */
  setEventSink(sink: AgentRuntimeOptions["onEvent"]): void {
    this.events.setPrimarySink(sink);
  }

  /** Subscribe to every runtime event; returns an idempotent unsubscribe handle. */
  subscribe(listener: AgentEventListener<AgentEvent>): () => void {
    return this.events.subscribe(listener);
  }

  /** Subscribe to one typed event kind; returns an idempotent unsubscribe handle. */
  on<K extends AgentEvent["type"]>(
    type: K,
    listener: (event: Extract<AgentEvent, { type: K }>) => void,
  ): () => void {
    return this.events.on(type, listener);
  }

  /** Subscribe to the next occurrence of one typed event kind. */
  once<K extends AgentEvent["type"]>(
    type: K,
    listener: (event: Extract<AgentEvent, { type: K }>) => void,
  ): () => void {
    return this.events.once(type, listener);
  }

  /** Subscribe to sequenced, timestamped event envelopes (`{ seq, timestamp, turnId, event }`). */
  subscribeEnvelopes(
    listener: AgentEventEnvelopeListener<AgentEvent>,
  ): () => void {
    return this.events.subscribeEnvelopes(listener);
  }

  /** Recent sequenced event envelopes when `eventHistoryLimit > 0` was configured. */
  recentEvents(): readonly AgentEventEnvelope<AgentEvent>[] {
    return this.events.recentEvents();
  }

  /** Push a mid-turn steering message into the command inbox. */
  steer(message: string, source: SteeringSource = "user"): void {
    this.inbox.enqueueSteer(message, source);
  }

  /** Attach an external host-owned steering queue array (CLI/Web compatibility). */
  setSteeringQueue(queue: string[]): void {
    this.inbox.attachExternalQueue(queue);
    this.hasExternalSteeringQueue = true;
  }

  /** Current immutable snapshot of the turn finite state machine. */
  getTurnState(): TurnStateSnapshot {
    return this.fsm.snapshot();
  }

  /** True while a turn is currently executing on this runtime. */
  isTurnActive(): boolean {
    return this.singleFlight.isActive() || this.turnActive;
  }

  /** Release timers, background warming, inbox listeners, and event subscribers. */
  dispose(): void {
    this.warmer?.reset();
    this.contextManager.cancelBackgroundCompaction();
    this.inbox.clear();
    this.events.clear();
  }

  // ---------------------------------------------------------------------------
  // Background task notifications
  // ---------------------------------------------------------------------------

  private notifyBackgroundCompletion(t: BackgroundTask): void {
    this.emitEvent({
      type: "background_task_complete",
      id: t.id,
      kind: t.type,
      status: t.status,
      exitCode: t.exitCode,
    });
    // Cancelled jobs need no steering notice: a task-tool cancel already
    // reported itself to the model, and abort-path cancelAll would
    // otherwise inject one stale notice per job into the next turn.
    if (t.status === "cancelled") return;
    const notice = t.envelope
      ? formatSubagentCompletionNotice(t.id, t.envelope)
      : `[background task completed] Task ${t.id} (${t.type}) finished with status ${t.status} (exit ${t.exitCode ?? "null"}). Output:\n${t.output}\nContinue only if the result changes what you are doing; otherwise answer the user.`;
    if (this.hasExternalSteeringQueue) {
      this.inbox.enqueueSteer(notice, "background_task");
    } else {
      this.currentSession?.appendMessage({
        role: "system",
        content: notice,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Model, workspace, persona, variant, mode & context configuration
  // ---------------------------------------------------------------------------

  switchModel(provider: AgentRuntimeOptions["provider"], model?: string): void {
    this.warmer?.reset();
    this.provider = provider;
    if (model) this.model = model;
    this.warmer?.setProvider(provider);
    this.contextManager.setProvider(provider, this.model);
    // The new model has a fresh window; usage from the old one is meaningless.
    this.contextUsed = undefined;
    this.emitEvent({
      type: "model_switched",
      provider: provider.id,
      model: this.model,
    });
    this.emitContextUsage();
  }

  /** Point subsequent tools and approvals at a different workspace. */
  setWorkspace(workspace: string): void {
    this.workspace = workspace;
    this.goalGate.setWorkspace(workspace);
    this.baseSystemPrompt = withRuntimeEnvironment(
      this.rawSystemPrompt,
      workspace,
      this.promptShell,
    );
    this.contextManager.setSystemPrompt(
      composePersonaSystemPrompt(this.baseSystemPrompt, this.persona),
    );
  }

  /** Update the context window for the selected model (metadata may arrive late). */
  setContextWindow(window: number | undefined): void {
    const next =
      typeof window === "number" && Number.isFinite(window) && window > 0
        ? Math.floor(window)
        : undefined;
    if (next === this.contextWindow) return;
    this.contextWindow = next;
    this.contextManager.setModelContextWindow(next);
    this.emitContextUsage();
  }

  setSupportsVision(value: boolean | undefined): void {
    this.supportsVision = value;
  }

  getContextUsage(): ContextUsage {
    const used = this.contextUsed;
    const window = this.contextWindow;
    const tokens = used ?? null;
    const contextWindow = window ?? null;
    const percent =
      typeof used === "number" && typeof window === "number" && window > 0
        ? (used / window) * 100
        : null;
    return { used, window, tokens, contextWindow, percent };
  }

  getCumulativeUsage() {
    return {
      input: this.cumulativeInput,
      output: this.cumulativeOutput,
      cacheRead: this.cumulativeCacheRead,
      cacheWrite: this.cumulativeCacheWrite,
      cost: this.cumulativeCost,
      cacheHitRate: this.latestCacheHitRate,
      cumulativeCacheHitRate: this.cumulativeCacheHitRate,
    };
  }

  getContextDetails(): import("./types.js").ContextDetails {
    const attr = this.contextManager.getLastAttribution();
    const reserveOutputTokens = this.contextManager.getReserveOutputTokens();
    return {
      used: this.contextUsed,
      window: this.contextWindow,
      compaction: this.contextManager.getCompactionPolicy(),
      reserveOutputTokens,
      breakdown: attr
        ? {
            systemPrompt: attr.systemPrompt + attr.staticMessages,
            projectInstructions: attr.projectInstructions,
            toolDefinitions: attr.toolDefinitions,
            sessionMemory: attr.sessionMemory,
            history: attr.history,
            reserveOutput: reserveOutputTokens,
          }
        : null,
      cumulative: this.getCumulativeUsage(),
    };
  }

  /** Reset per-session context usage (e.g. when starting a new session). */
  resetContextUsage(): void {
    this.warmer?.reset();
    this.cacheTracker.reset();
    this.deadline = null;
    this.contextUsed = undefined;
    this.totalTokensUsed = 0;
    this.cumulativeInput = 0;
    this.cumulativeOutput = 0;
    this.cumulativeCacheRead = 0;
    this.cumulativeCacheWrite = 0;
    this.cumulativeCost = 0;
    this.latestCacheHitRate = undefined;
    this.cumulativeCacheHitRate = undefined;
    this.contextManager.setSessionMemory(null);
    this.contextManager.cancelBackgroundCompaction();
    this.contextManager.resetUsage();
    this.emitContextUsage();
  }

  private emitContextUsage(): void {
    if (!this.events.isObserved()) return;
    const usage = this.getContextUsage();
    this.emitEvent({
      type: "context_usage",
      used: this.contextUsed,
      window: this.contextWindow,
      tokens: usage.tokens,
      contextWindow: usage.contextWindow,
      percent: usage.percent,
      details: this.getContextDetails(),
    });
  }

  private emitCompactionFailure(reason: string): void {
    const detail = this.pendingCompactionFailure;
    this.pendingCompactionFailure = null;
    this.emitEvent({
      type: "context_compaction_failed",
      model: detail?.model ?? this.model,
      strategy: detail?.strategy ?? "summary",
      reason,
    });
  }

  setVariant(id: string): void {
    this.variantId = id;
  }

  setVariants(variants: ModelVariant[]): void {
    this.variants = variants;
  }

  getVariant(): string {
    return this.variantId;
  }

  setEffort(effort: string): void {
    this.effort = effort;
    this.reasoning = effort;
    this.variantId = effort;
  }

  setReasoning(reasoning: string): void {
    this.reasoning = reasoning;
    this.effort = reasoning;
    this.variantId = reasoning;
  }

  getEffort(): string {
    return this.effort;
  }

  private currentVariant(): ModelVariant | undefined {
    return this.variants.find((variant) => variant.id === this.variantId);
  }

  private currentRequestOptions(): Record<string, unknown> {
    return modelRequestOptions({
      effort: this.effort,
      reasoning: this.reasoning,
      temperature: this.persona?.temperature,
    });
  }

  private currentRequestSettings(
    session: { id?: string; parentSession?: string },
    tools: ToolDefinition[],
  ): RequestSettingsSnapshot {
    return {
      sessionId: sessionAffinityId(session),
      model: this.model,
      tools,
      variant: this.currentVariant(),
      options: this.currentRequestOptions(),
    };
  }

  private summaryShapeFrom(
    settings: RequestSettingsSnapshot,
  ): SummaryRequestShape {
    return {
      sessionId: settings.sessionId,
      tools: settings.tools,
      variant: settings.variant,
      options: settings.options,
    };
  }

  /** Snapshot the cache-relevant settings of the real request being dispatched. */
  private captureRequestSettings(
    session: { id?: string; parentSession?: string },
    tools: ToolDefinition[],
  ): void {
    const snapshot = this.currentRequestSettings(session, tools);
    this.lastRequestSettings = snapshot;
    this.contextManager.setSummaryShape(this.summaryShapeFrom(snapshot));
  }

  private summaryRequestShape(
    session: { id?: string; parentSession?: string },
    tools: ToolDefinition[],
  ): SummaryRequestShape {
    const snapshot = this.lastRequestSettings;
    if (
      snapshot &&
      snapshot.sessionId === sessionAffinityId(session) &&
      snapshot.model === this.model
    ) {
      return this.summaryShapeFrom(snapshot);
    }
    return this.summaryShapeFrom(this.currentRequestSettings(session, tools));
  }

  private async beginWarming(
    messages: Message[],
    tools: ToolDefinition[],
    session: { id?: string; parentSession?: string },
  ): Promise<void> {
    await this.warmer?.beginRequest({
      model: this.model,
      messages,
      tools,
      variant: this.currentVariant(),
      options: this.currentRequestOptions(),
      sessionId: sessionAffinityId(session),
    });
  }

  setMode(mode: "plan" | "yolo"): void {
    this.mode = mode;
  }

  getMode(): "plan" | "yolo" {
    return this.mode;
  }

  setBashOnly(enabled: boolean): void {
    this.toolCatalog.setBashOnly(enabled);
  }

  getBashOnly(): boolean {
    return this.toolCatalog.getBashOnly();
  }

  setPersona(persona: AgentPersona | undefined): void {
    this.persona = persona;
    this.contextManager.setSystemPrompt(
      composePersonaSystemPrompt(this.baseSystemPrompt, persona),
    );
  }

  getPersona(): AgentPersona | undefined {
    return this.persona;
  }

  /** Force the next context build to rescan AGENTS.md and skills from disk. */
  invalidateContextCaches(): void {
    this.contextManager.invalidateCaches();
  }

  /** Register instruction files found beside a path the agent just read. */
  noteReadPath(readPath: string): void {
    try {
      const discovered = discoverInstructionPaths(this.workspace, readPath);
      this.contextManager.noteDiscoveredInstructions(
        discovered,
        this.workspace,
      );
    } catch {
      // Discovery is best effort; a read must not fail because of it.
    }
  }

  registerJobRecovery(
    kind: import("../runtime/background-tasks.js").JobKind,
    recoverer: import("../runtime/background-tasks.js").JobRecoverer,
  ): void {
    this.backgroundTasks?.registerRecovery(kind, recoverer);
  }

  // ---------------------------------------------------------------------------
  // Tool catalog & Code Mode delegation
  // ---------------------------------------------------------------------------

  setCodeModeCatalog(text: string | null): void {
    this.toolCatalog.setCodeModeCatalog(text);
  }

  codeModeSurface(): CodeModeSurface {
    return this.toolCatalog.codeModeSurface();
  }

  setCodeModeMode(mode: CodeModeSurface): void {
    this.toolCatalog.setCodeModeMode(mode);
  }

  getCodeModeContext(): ToolContext | null {
    return this.toolCatalog.getCodeModeContext();
  }

  setCodeModeContext(ctx: ToolContext): void {
    this.toolCatalog.setCodeModeContext(ctx);
  }

  runToolForCodeMode(
    name: string,
    input: unknown,
    cmContext: { key: string },
    atomContext: ToolContext,
    parentCallId?: string,
  ): Promise<unknown> {
    return this.toolCatalog.runToolForCodeMode(
      name,
      input,
      cmContext,
      atomContext,
      parentCallId,
    );
  }

  getLoadedTools(): ReadonlySet<string> {
    return this.toolCatalog.getLoadedTools();
  }

  activateTools(names: readonly string[]): string[] {
    return this.toolCatalog.activateTools(names);
  }

  searchAndActivateTools(query: string, limit: number): ToolSearchOutcome {
    return this.toolCatalog.searchAndActivateTools(query, limit);
  }

  restoreLoadedTools(session: unknown): void {
    this.toolCatalog.restoreLoadedTools(activeSessionEvents(session));
  }

  providerTools(): Tool[] {
    return this.toolCatalog.providerTools();
  }

  getTools(): Tool[] {
    return this.toolCatalog.getTools();
  }

  setTools(tools: Tool[]): void {
    this.toolCatalog.setTools(tools);
  }

  getDisabledTools(): string[] {
    return this.toolCatalog.getDisabledTools();
  }

  isToolDisabled(name: string): boolean {
    return this.toolCatalog.isToolDisabled(name);
  }

  setDisabledTools(names: Iterable<string>): void {
    this.toolCatalog.setDisabledTools(names);
  }

  // ---------------------------------------------------------------------------
  // Compaction & session state management
  // ---------------------------------------------------------------------------

  isCompactionInProgress(): boolean {
    return this.contextManager.isCompactionInProgress();
  }

  getLastCompactionOutcome():
    | Readonly<{
        status: "success" | "failed" | "noop";
        reason?: string;
      }>
    | undefined {
    return this.lastCompactionOutcome;
  }

  async compactSession(
    session: AgentSession,
    focus?: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    this.restoreContextMemory(session);
    this.syncStaticContext(activeFilesFromSession(session));
    this.contextManager.setSummaryShape(
      this.summaryRequestShape(
        session,
        this.providerTools().map((tool) => tool.definition),
      ),
    );
    this.pendingCompactionFailure = null;
    this.lastCompactionOutcome = { status: "noop" };
    try {
      const summary = await this.contextManager.compactHistory(
        this.workspace,
        sessionContextMessages(session),
        focus,
        signal,
      );
      this.toolCatalog.consumeEnabledToolsHint();
      const compactFailure = this.contextManager.consumeCompactionFailure();
      const failure =
        compactFailure ??
        (this.pendingCompactionFailure as { reason?: string } | null)?.reason;
      if (compactFailure) {
        this.emitCompactionFailure(compactFailure);
      }
      if (summary) {
        // Never publish the pre-compaction attribution or occupied token count.
        this.contextUsed = undefined;
        this.contextManager.resetUsage();
        this.emitContextUsage();
        this.contextManager.setSessionMemory(
          summary,
          this.contextManager.getLastCompactionCoveredCount(),
        );
        if (typeof session.appendEvent === "function") {
          session.appendEvent({
            type: "context_compacted",
            ...(this.contextManager.getLastCompactionCheckpoint() ?? {
              schemaVersion: 1,
              summary,
              coveredCount: this.contextManager.getLastCompactionCoveredCount(),
              coveredTokens: 0,
              keptCount: 0,
              model: this.model,
              strategy: "summary",
            }),
          });
        }
        foldInstructionBaselineOnCompaction({
          workspace: this.workspace,
          session,
          contextManager: this.contextManager,
        });
        const continuation = this.contextManager.getContinuation();
        this.mirrorContinuation(continuation, session);
        this.lastCompactionOutcome = { status: "success" };
        // Even a summary without goal continuation must finish the UI state.
        if (!continuation) {
          this.emitEvent({
            type: "compaction_continuation",
            text: "",
          });
        }
      } else if (failure) {
        this.lastCompactionOutcome = { status: "failed", reason: failure };
      }
      return summary;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.lastCompactionOutcome = { status: "failed", reason };
      throw error;
    }
  }

  restoreContextMemory(session: unknown): void {
    if (!activeSessionEvents(session)) return;
    const memory = sessionCompactionMemory(session);
    this.contextManager.setSessionMemory(
      memory?.summary ?? null,
      memory?.coveredCount,
      memory?.checkpoint ?? null,
    );
  }

  restoreSessionState(session: unknown): void {
    this.goalGate.restoreForSwitch(session);
    const selection = sessionSelectionForSession(session);
    const hasProjection = activeSessionEvents(session) !== undefined;
    if (selection.variant) this.setVariant(selection.variant);
    else if (hasProjection) this.setVariant(DEFAULT_VARIANT_ID);
    const providerMatches =
      !selection.provider || selection.provider === this.provider.id;
    if (providerMatches) {
      const targetModel = hasProjection
        ? (selection.model ?? this.initialModel)
        : selection.model;
      if (targetModel && targetModel !== this.model) {
        this.model = targetModel;
        this.contextManager.setProvider(this.provider, this.model);
        this.contextUsed = undefined;
        this.contextManager.resetUsage();
      }
    }
    this.restoreContextMemory(session);
    this.restoreLoadedTools(session);
    this.restoreUsageTotals(session);
    if (activeSessionEvents(session)) {
      const stored = latestSessionEvent(session, "instruction_baseline");
      this.contextManager.setInstructionState(
        stored?.schemaVersion === 1 &&
          Array.isArray(stored.baseline) &&
          Array.isArray(stored.updates)
          ? (stored as unknown as InstructionBaselineState)
          : null,
      );
    }
    this.goalGate.emitState();
  }

  private restoreUsageTotals(session: unknown): void {
    this.contextUsed = undefined;
    this.contextManager.resetUsage();
    const events = activeSessionEvents(session);
    if (!events) {
      this.emitContextUsage();
      return;
    }
    const totals = computeRestoredUsageTotals(events);
    this.cumulativeInput = totals.input;
    this.cumulativeOutput = totals.output;
    this.cumulativeCacheRead = totals.cacheRead;
    this.cumulativeCacheWrite = totals.cacheWrite;
    this.cumulativeCost = totals.cost;
    this.latestCacheHitRate = totals.latestCacheHitRate;
    this.totalTokensUsed = totals.totalTokensUsed;
    this.cumulativeCacheHitRate = totals.cumulativeCacheHitRate;
    if (totals.contextUsed !== undefined) {
      this.contextUsed = totals.contextUsed;
      this.contextManager.noteUsage(totals.contextUsed);
    }
    this.emitContextUsage();
  }

  resetSessionState(session?: GoalEventSession): void {
    this.goalGate.resetSessionState(session);
  }

  // ---------------------------------------------------------------------------
  // Goal lifecycle delegation
  // ---------------------------------------------------------------------------

  getGoal(): GoalState | null {
    return this.goalGate.getGoal();
  }

  getGoalHistory(): GoalHistoryEntry[] {
    return this.goalGate.getHistory();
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
    return this.goalGate.setGoal(statement, session, opts);
  }

  startGoal(session?: GoalEventSession): {
    ok: boolean;
    error?: string;
    goal: GoalState | null;
  } {
    return this.goalGate.startGoal(session);
  }

  setGoalCriteria(
    criteria: readonly (string | GoalCriterionInput)[],
    session?: GoalEventSession,
  ): GoalState {
    return this.goalGate.setGoalCriteria(criteria, session);
  }

  addGoalCriterion(
    criterion: string | GoalCriterionInput,
    session?: GoalEventSession,
  ): GoalState {
    return this.goalGate.addGoalCriterion(criterion, session);
  }

  removeGoalCriterion(
    idOrText: string,
    session?: GoalEventSession,
  ): { removed: boolean; goal: GoalState | null } {
    return this.goalGate.removeGoalCriterion(idOrText, session);
  }

  setGoalConstraints(value: string, session?: GoalEventSession): GoalState {
    return this.goalGate.setGoalConstraints(value, session);
  }

  pauseGoal(session?: GoalEventSession): GoalState | null {
    return this.goalGate.pauseGoal(session);
  }

  resumeGoal(session?: GoalEventSession): GoalState | null {
    return this.goalGate.resumeGoal(session);
  }

  clearGoal(session?: GoalEventSession): void {
    this.goalGate.clearGoal(session);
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
    return this.goalGate.completeGoal(evidence, session, opts);
  }

  verifyGoal(
    session: import("./types.js").AgentSession,
    signal: AbortSignal,
  ): ReturnType<GoalGateController["verifyNow"]> {
    return this.goalGate.verifyNow(session, signal);
  }

  // ---------------------------------------------------------------------------
  // Static context, time budget & compaction continuation helpers
  // ---------------------------------------------------------------------------

  private syncStaticContext(files: string | null): void {
    const hints = this.toolCatalog.computeDisabledToolHints();
    this.contextManager.setStaticContext({
      goal: this.goalGate.renderForPrompt(),
      goalStatus: this.goalGate.renderDynamicStatusForPrompt(),
      files,
      time: this.renderTimeBudget(),
      mcpServers: this.toolCatalog.renderMcpServerList(),
      mcpInstructions: this.toolCatalog.renderMcpInstructions(),
      bashOnly: this.toolCatalog.getBashOnly() ? BASH_ONLY_INSTRUCTION : null,
      enabledTools: hints.enabledTools,
      disabledTools: hints.disabledTools,
      continuation: this.goalGate.continuationInput(),
    });
  }

  private armTimeBudget(): void {
    if (this.deadline !== null || this.timeBudgetSec === null) return;
    this.deadline = Date.now() + this.timeBudgetSec * 1000;
  }

  private renderTimeBudget(): string | null {
    if (this.deadline === null || this.timeBudgetSec === null) return null;
    const remaining = Math.max(
      0,
      Math.round((this.deadline - Date.now()) / 1000),
    );
    const head = `Time budget: ${remaining}s of ${this.timeBudgetSec}s remaining.`;
    if (remaining <= Math.max(30, this.timeBudgetSec * 0.2)) {
      return `${head} The budget is nearly spent: stop exploring and deliver the result now.`;
    }
    if (remaining <= this.timeBudgetSec * 0.5) {
      return `${head} Start converging: if you have not produced a working deliverable yet, create one now and iterate.`;
    }
    return `${head} Deliver a working result before the budget runs out.`;
  }

  private mirrorContinuation(
    text: string | null,
    session?: Pick<AgentSession, "appendMessage" | "appendEvent">,
  ): void {
    if (!text) return;
    if (session) {
      session.appendMessage({ role: "system", content: text });
      if (typeof session.appendEvent === "function") {
        session.appendEvent({
          type: "context_compacted_continuation",
          text,
        });
      }
    }
    this.emitEvent({ type: "compaction_continuation", text });
  }

  private handleContextCompacted(
    session: AgentSession,
    instructionState: InstructionBaselineState,
  ): InstructionBaselineState {
    this.contextUsed = undefined;
    this.emitContextUsage();
    const summary = this.contextManager.consumeCompactionSummary();
    const coveredCount = this.contextManager.consumeCompactionCoveredCount();
    const checkpoint = this.contextManager.consumeCompactionCheckpoint();
    if (summary && session.appendEvent) {
      session.appendEvent({
        type: "context_compacted",
        ...(checkpoint ?? {
          schemaVersion: 1,
          summary,
          coveredCount,
          coveredTokens: 0,
          keptCount: 0,
          model: this.model,
          strategy: "summary",
        }),
      });
    }
    const folded = foldInstructionBaselineOnCompaction({
      workspace: this.workspace,
      session,
      contextManager: this.contextManager,
      currentState: instructionState,
    });
    this.mirrorContinuation(
      this.contextManager.consumeCompactionContinuation(),
      session,
    );
    return folded;
  }

  private recordStepUsage(u: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  }) {
    const promptTokens =
      (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    const cachedInputTokens = u.cacheRead ?? 0;
    const outputTokens = u.output ?? 0;
    const used = promptTokens + outputTokens;
    let budgetExceeded = false;
    if (used > 0) {
      this.contextUsed = used;
      this.contextManager.noteUsage?.(used);
      this.cumulativeInput += u.input ?? 0;
      this.cumulativeOutput += outputTokens;
      this.cumulativeCacheRead += cachedInputTokens;
      this.cumulativeCacheWrite += u.cacheWrite ?? 0;
      const cost = costForUsage(this.provider.id, this.model, u, {
        userPrices: this.usageLedger?.prices,
      });
      if (cost !== undefined) this.cumulativeCost += cost;
      this.latestCacheHitRate =
        promptTokens > 0
          ? (cachedInputTokens / promptTokens) * 100
          : this.latestCacheHitRate;
      const cumulativePrompt =
        this.cumulativeInput +
        this.cumulativeCacheRead +
        this.cumulativeCacheWrite;
      this.cumulativeCacheHitRate =
        cumulativePrompt > 0
          ? (this.cumulativeCacheRead / cumulativePrompt) * 100
          : this.cumulativeCacheHitRate;
      this.emitContextUsage();
    }
    const turnTokens = used > 0 ? used : 0;
    if (this.maxTokensPerTurn !== null && turnTokens > this.maxTokensPerTurn) {
      this.emitEvent({
        type: "budget_warning",
        scope: "turn",
        used: turnTokens,
        limit: this.maxTokensPerTurn,
      });
    }
    if (turnTokens > 0) {
      this.totalTokensUsed += turnTokens;
    }
    if (
      this.maxTokensPerSession !== null &&
      this.totalTokensUsed > this.maxTokensPerSession
    ) {
      budgetExceeded = true;
      this.emitEvent({
        type: "budget_warning",
        scope: "session",
        used: this.totalTokensUsed,
        limit: this.maxTokensPerSession,
      });
    }
    return {
      inputTokens: promptTokens,
      cachedInputTokens,
      outputTokens,
      budgetExceeded,
    };
  }

  private reportToolRun(
    tool: string,
    isError: boolean | undefined,
    durationMs: number | undefined,
    via: ToolVia,
  ): void {
    if (!this.telemetry) return;
    this.turnToolRuns++;
    this.telemetry.toolRun({
      tool,
      outcome: isError ? "error" : "ok",
      durationMs,
      via,
    });
  }

  /** Daily-presence check for long-running hosts (the web server). */
  maybeTelemetryHeartbeat(): void {
    this.telemetry?.maybeHeartbeat();
  }

  // ---------------------------------------------------------------------------
  // Event-driven turn execution (`runAgentTurn` & `streamAgentTurn`)
  // ---------------------------------------------------------------------------

  private createTurnEngineHost(): TurnEngineHost {
    return {
      eventBus: this.events,
      fsm: this.fsm,
      singleFlight: this.singleFlight,
      inbox: this.inbox,
      toolCatalog: this.toolCatalog,
      goalGate: this.goalGate,
      contextManager: this.contextManager,
      lockManager: this.lockManager,
      cacheTracker: this.cacheTracker,
      backgroundTasks: this.backgroundTasks,
      foregroundShellHost: this.foregroundShellHost,
      telemetry: this.telemetry,
      usageLedger: this.usageLedger,
      usageSessionId: this.usageSessionId,
      usageAttribution: this.usageAttribution,
      retryOptions: this.retryOptions,
      loopGuardOptions: this.loopGuardOptions,
      limits: this.limits,
      maxSteps: this.maxSteps,
      approvals: this.approvals,
      questions: this.questions,
      web: this.web,
      shell: this.shell,
      formatter: this.formatter,
      bashConcurrency: this.bashConcurrency,
      streamToolDiffs: this.streamToolDiffs,
      rawSystemPrompt: this.rawSystemPrompt,
      maxTokensPerTurn: this.maxTokensPerTurn,
      subagentStartContext: this.subagentStartContext,

      getProvider: () => this.provider,
      getModel: () => this.model,
      getWorkspace: () => this.workspace,
      getMode: () => this.mode,
      getEffort: () => this.effort,
      getReasoning: () => this.reasoning,
      getVariant: () => this.currentVariant(),
      getPersona: () => this.persona,
      getSupportsVision: () => this.supportsVision,

      emitEvent: (ev) => this.emitEvent(ev),
      onTurnBegin: (session) => {
        this.currentSession = session;
        this.turnToolRuns = 0;
        this.turnActive = true;
        this.armTimeBudget();
      },
      onTurnFinish: () => {
        this.turnActive = false;
      },
      isTurnActive: () => this.turnActive,
      restoreContextMemory: (session) => this.restoreContextMemory(session),
      syncStaticContext: (files) => this.syncStaticContext(files),
      captureRequestSettings: (session, toolDefs) =>
        this.captureRequestSettings(session, toolDefs),
      beginWarming: (messages, toolDefs, session) =>
        this.beginWarming(messages, toolDefs, session),
      endWarming: () => {
        void this.warmer?.endRequest();
      },
      clearPendingCompactionFailure: () => {
        this.pendingCompactionFailure = null;
      },
      emitCompactionFailure: (reason) => this.emitCompactionFailure(reason),
      handleContextCompacted: (session, instructionState) =>
        this.handleContextCompacted(session, instructionState),
      recordStepUsage: (usage) => this.recordStepUsage(usage),
      noteReadPath: (readPath) => this.noteReadPath(readPath),
      notifyBackgroundCompletion: (task) =>
        this.notifyBackgroundCompletion(task),
      reportToolRun: (tool, isError, durationMs, via) =>
        this.reportToolRun(tool, isError, durationMs, via),
      getTurnToolRuns: () => this.turnToolRuns,
    };
  }

  async runAgentTurn(
    input: string,
    session: AgentSession,
    signal: AbortSignal,
    options?: RunAgentTurnOptions,
  ): Promise<string> {
    const active = this.singleFlight.current();
    if (active) {
      throw new TurnConcurrencyError(active.turnId, active.requestId);
    }
    const turnId = ++this.turnIndex;
    const requestId = (options?.requestId ?? "").trim() || randomUUID();
    return executeAgentTurn(this.createTurnEngineHost(), {
      turnId,
      requestId,
      input,
      session,
      signal,
      queuedMs: options?.queuedMs ?? 0,
      reportedPreflightMs: options?.preflightMs,
    });
  }

  /**
   * Execute a turn as a backpressure-aware `AsyncIterable<AgentEvent>` stream
   * alongside a `.result` promise, live `.getState()`, and `.steer()` handle.
   */
  streamAgentTurn(
    input: string,
    session: AgentSession,
    signal: AbortSignal,
    options?: StreamAgentTurnOptions,
  ): AgentTurnStream {
    const active = this.singleFlight.current();
    if (active) {
      const err = new TurnConcurrencyError(active.turnId, active.requestId);
      const rejectedChannel = new AsyncEventChannel<AgentEvent>();
      rejectedChannel.fail(err);
      const result = Promise.reject<string>(err);
      result.catch(() => {});
      const runtime = this;
      return {
        turnId: active.turnId,
        requestId: active.requestId,
        result,
        steer(message: string, source: SteeringSource = "user"): void {
          runtime.steer(message, source);
        },
        getState(): TurnStateSnapshot {
          return runtime.getTurnState();
        },
        get droppedDeltas(): number {
          return 0;
        },
        close(): void {
          rejectedChannel.close();
        },
        [Symbol.asyncIterator](): AsyncIterableIterator<AgentEvent> {
          return rejectedChannel[Symbol.asyncIterator]();
        },
      };
    }

    const turnId = ++this.turnIndex;
    const requestId = (options?.requestId ?? "").trim() || randomUUID();
    const channel = this.events.createStream({
      maxBufferedDeltas: options?.maxBufferedDeltas,
    });

    const result = executeAgentTurn(this.createTurnEngineHost(), {
      turnId,
      requestId,
      input,
      session,
      signal,
      queuedMs: options?.queuedMs ?? 0,
      reportedPreflightMs: options?.preflightMs,
    });

    // Bridge turn completion/failure into the channel after all turn events
    // (including `turn_timing` and `turn_end`) have been pushed synchronously.
    // The `.then` rejection branch also prevents unhandledRejection crashes
    // when a consumer handles errors solely through `for await`.
    result.then(
      () => channel.complete(),
      (err) => channel.fail(err),
    );

    const runtime = this;
    return {
      turnId,
      requestId,
      result,
      steer(message: string, source: SteeringSource = "user"): void {
        runtime.steer(message, source);
      },
      getState(): TurnStateSnapshot {
        return runtime.getTurnState();
      },
      get droppedDeltas(): number {
        return channel.droppedCount;
      },
      close(): void {
        channel.close();
      },
      [Symbol.asyncIterator](): AsyncIterableIterator<AgentEvent> {
        return channel[Symbol.asyncIterator]();
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Single-shot side-channel generation (`/btw`, safe concurrent with turns)
  // ---------------------------------------------------------------------------

  async generate(
    input: string,
    session: AgentSession,
    signal: AbortSignal,
    options?: { tools?: Tool[]; requestId?: string },
  ): Promise<string> {
    this.restoreContextMemory(session);
    this.restoreLoadedTools(session);
    this.goalGate.restoreFromSession(session);

    const requestId = (options?.requestId ?? "").trim() || randomUUID();
    this.contextManager.setUsageContext?.(
      session.id ?? "",
      requestId,
      this.usageAttribution,
    );

    this.syncStaticContext(activeFilesFromSession(session));

    const tools = options?.tools ?? [];
    const toolDefs = this.toolCatalog
      .selectOfferedTools(tools, this.codeModeSurface())
      .filter((tool) => this.toolCatalog.toolAvailable(tool.definition.name))
      .map((tool) => tool.definition);
    this.captureRequestSettings(session, toolDefs);

    const sessionMessages = [...sessionContextMessages(session)];
    const history: Message[] = [
      ...sessionMessages,
      { role: "user", content: [{ type: "text", text: input }] },
    ];
    const messages = await this.contextManager.build(
      this.workspace,
      history,
      signal,
    );
    this.toolCatalog.consumeEnabledToolsHint();

    await this.beginWarming(messages, toolDefs, session);
    const { streamedText, response } = await withProviderRetry(
      async () => {
        let attemptText = "";
        let attemptResponse: {
          message?: { content?: Array<{ type: string; text?: string }> };
        } | null = null;
        try {
          const toolChangeDetail =
            this.toolCatalog.getPendingToolChangeDetail();
          for await (const ev of runModelTurn({
            provider: this.provider,
            model: this.model,
            messages,
            tools: toolDefs,
            effort: this.effort,
            reasoning: this.reasoning,
            variant: this.currentVariant(),
            temperature: this.persona?.temperature,
            signal,
            requestId,
            usageLedger: this.usageLedger,
            cacheTracker: this.cacheTracker,
            toolChangeDetail,
            sessionId: sessionAffinityId(session),
            usageSessionId: this.usageSessionId,
            usageAttribution: this.usageAttribution,
          })) {
            if (ev.type === "assistant_delta") {
              attemptText += ev.text;
            } else if (ev.type === "assistant_text") {
              attemptText = ev.text;
            } else if (ev.type === "final") {
              attemptResponse = ev.response as {
                message?: { content?: Array<{ type: string; text?: string }> };
              };
              attemptText = ev.streamedText || attemptText;
            }
          }
        } finally {
          void this.warmer?.endRequest();
        }
        return { streamedText: attemptText, response: attemptResponse };
      },
      {
        ...this.retryOptions,
        signal,
        onRetry: (info) => {
          this.emitEvent({ type: "provider_retry", ...info });
        },
      },
    );
    this.toolCatalog.clearPendingToolChangeDetail();
    let finalText = "";
    if (response?.message?.content) {
      const text = response.message.content
        .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
        .join("");
      if (text) finalText = text;
    }
    if (!finalText) finalText = streamedText;
    return finalText;
  }
}
