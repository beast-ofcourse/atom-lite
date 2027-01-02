import { existsSync, writeFileSync } from "node:fs";
import type { AgentEvent } from "../agent/types.js";
import { INIT_PROMPT, REVIEW_PROMPT } from "../cli/builtin-prompts.js";
import {
  expandDirectoryPath,
  expandPromptTemplate,
  parseCommandInput,
} from "../cli/commands.js";
import { formatMcpStatus } from "../mcp/format.js";
import type { McpServerStatus } from "../mcp/types.js";
import type { ApprovalDecision } from "../runtime/approvals.js";
import {
  formatGoalHistory,
  formatGoalStatus,
  parseGoalCommand,
} from "../runtime/goal.js";
import type { SubagentTranscript } from "../runtime/subagent-transcript.js";
import type { SubagentView } from "../runtime/subagent-view.js";
import type {
  AttachmentInfo,
  AttachmentUploadBody,
  CreateSessionBody,
  DaemonCommandCatalog,
  DaemonEvent,
  DaemonEventPayloads,
  DirectoryListing,
  GoalMutationBody,
  GoalMutationResponse,
  PendingApprovalView,
  PendingExtensionUiView,
  PendingQuestionView,
  ProviderConnectResult,
  SessionExportResponse,
  SessionState,
  SessionTreeResponse,
  SessionUndoResponse,
  TurnCompletedEventData,
  TurnReplay,
  UsageBreakdownEntry,
  WebAgent,
  WebMcpServer,
  WebModel,
  WebProvider,
  WebSkill,
  WebToolSnapshot,
} from "../server/protocol.js";
import type {
  ServiceLifecycleDeps,
  ServiceStartReason,
} from "../service/interfaces.js";
import type { SessionEvent, SessionSummary } from "../sessions/events.js";
import { isTranscriptFormat } from "../sessions/export.js";
import { SessionLockError, type LockHolder } from "../sessions/lock.js";
import { formatToolInventory } from "../tools/inventory.js";
import {
  AtomLiteApiError,
  AtomLiteClient,
  type EventStreamHandle,
  type ExtensionUiAnswerBody,
  type QuestionAnswerBody,
} from "./client.js";
import { RemoteRuntime, RemoteSession } from "./remote-session.js";
import { resolveServer, type ResolvedServer } from "./resolve-server.js";

export type ConnectionState =
  "connecting" | "connected" | "disconnected" | "reconnected";

export interface TurnEventMeta {
  external: boolean;
}

export type ExtensionNoticeEvent = DaemonEventPayloads["extension.notice"] & {
  formatted: string;
};

export interface ResyncPayload {
  session: SessionState;
  events: SessionEvent[];
  replay?: TurnReplay;
  pending: SessionState["pending"];
}

export type CommandPickerKind =
  | "model"
  | "provider"
  | "variant"
  | "agent"
  | "sessions"
  | "tree"
  | "fork"
  | "mcp"
  | "tools"
  | "subagents"
  | "goal-compose";

export interface CommandExecutionResult {
  handled: boolean;
  name: string;
  output?: string;
  data?: unknown;
  startedTurn?: boolean;
  queued?: boolean;
  turnId?: string;
  needsPicker?: CommandPickerKind;
}

export interface TuiDaemonBridgeHooks {
  onAgentEvent?: (event: AgentEvent) => void;
  onDaemonEvent?: (event: DaemonEvent) => void;
  onSessionUpdated?: (state: SessionState) => void;
  onSessionSwitched?: (
    session: RemoteSession,
    previousSessionId: string,
  ) => void;
  onTurnStarted?: (
    data: DaemonEventPayloads["turn.started"] & TurnEventMeta,
  ) => void;
  onTurnStopping?: (
    data: DaemonEventPayloads["turn.stopping"] & TurnEventMeta,
  ) => void;
  onTurnCompleted?: (data: TurnCompletedEventData & TurnEventMeta) => void;
  onApprovalRequest?: (
    request: PendingApprovalView,
  ) => void | ApprovalDecision | Promise<ApprovalDecision | void>;
  onApprovalResolved?: (data: DaemonEventPayloads["approval.resolved"]) => void;
  onQuestionRequest?: (
    request: PendingQuestionView,
  ) => void | QuestionAnswerBody | Promise<QuestionAnswerBody | void>;
  onQuestionResolved?: (data: DaemonEventPayloads["question.resolved"]) => void;
  onExtensionNotice?: (notice: ExtensionNoticeEvent) => void;
  onExtensionUiRequest?: (
    request: PendingExtensionUiView,
  ) => void | ExtensionUiAnswerBody | Promise<ExtensionUiAnswerBody | void>;
  onExtensionUiResolved?: (
    data: DaemonEventPayloads["extension.ui.resolved"],
  ) => void;
  onConnectionState?: (state: ConnectionState, error?: Error) => void;
  onResync?: (resync: ResyncPayload) => void;
  onNotice?: (message: string) => void;
  onError?: (error: Error) => void;
  onSubagents?: (subagents: SubagentView[]) => void;
  onTools?: (snapshot: WebToolSnapshot) => void;
  onInputQueued?: (data: DaemonEventPayloads["input.queued"]) => void;
  onInputRecalled?: (data: DaemonEventPayloads["input.recalled"]) => void;
}

export interface ConnectTuiToDaemonOptions extends TuiDaemonBridgeHooks {
  /** Pre-constructed client (skips `resolveServer`; ideal for tests). */
  client?: AtomLiteClient;
  /** Pre-resolved server handle (paired with `client` or used directly). */
  resolved?: ResolvedServer;

  // `resolveServer` options
  server?: string;
  standalone?: boolean;
  autostart?: boolean;
  surface?: "cli" | "headless";
  password?: string;
  version?: string;
  stderr?: (text: string) => void;
  fetch?: typeof fetch;
  deps?: Partial<ServiceLifecycleDeps>;
  env?: NodeJS.ProcessEnv;
  onStart?: (reason: ServiceStartReason, previousVersion?: string) => void;

  // SSE options
  reconnectDelayMs?: number;
  subscriberId?: string;
  /** Safety timeout in ms while waiting for the initial SSE open frame. */
  connectTimeoutMs?: number;

  // Initial session options
  sessionId?: string;
  continueLatest?: boolean;
  ephemeral?: boolean;
  /** Alias for `ephemeral` matching CLI `--no-session`. */
  noSession?: boolean;
  workspace?: string;
  title?: string;
  provider?: string;
  model?: string;
  variant?: string;
  mode?: "plan" | "yolo";
  agent?: string;
  tools?: string[];
  noTools?: boolean;
  appendSystemPrompt?: string;
  timeBudgetSec?: number;
  extensions?: { paths?: string[]; npm?: string[]; git?: string[] };
}

interface TuiDaemonBridgeInternalConfig {
  client: AtomLiteClient;
  resolved: ResolvedServer;
  session: RemoteSession;
  hooks: TuiDaemonBridgeHooks;
  reconnectDelayMs?: number;
  subscriberId?: string;
  connectTimeoutMs: number;
  defaultSessionOptions: CreateSessionBody;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const SESSION_LOCK_MESSAGE_RE =
  /^session (.+) is already open in PID (\d+) on (.+)$/;

/**
 * Error surfaced when the daemon refuses a session operation with HTTP 409
 * `session_locked`. Extends `SessionLockError` so existing TUI handlers catch
 * it seamlessly while preserving HTTP status/code metadata and the exact
 * server-formatted lock message.
 */
export class DaemonSessionLockError extends SessionLockError {
  readonly status = 409 as const;
  readonly code = "session_locked" as const;
  override readonly cause?: unknown;

  constructor(
    sessionId: string,
    holder: LockHolder,
    rawMessage?: string,
    cause?: unknown,
  ) {
    super(sessionId, holder);
    if (rawMessage && rawMessage !== this.message) {
      this.message = rawMessage;
    }
    if (cause !== undefined) {
      this.cause = cause;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function toSessionLockError(
  err: unknown,
  fallbackSessionId?: string,
): DaemonSessionLockError | undefined {
  if (err instanceof DaemonSessionLockError) return err;
  if (
    err instanceof AtomLiteApiError &&
    err.status === 409 &&
    err.code === "session_locked"
  ) {
    const match = SESSION_LOCK_MESSAGE_RE.exec(err.message);
    const sessionId = match?.[1] ?? fallbackSessionId ?? "unknown";
    const pid = match ? Number(match[2]) : 0;
    const host = match?.[3] ?? "unknown";
    return new DaemonSessionLockError(
      sessionId,
      {
        pid,
        host,
        sessionId,
        startedAt: "",
      },
      err.message,
      err,
    );
  }
  return undefined;
}

function rethrowIfSessionLocked(err: unknown, sessionId?: string): never {
  const lockErr = toSessionLockError(err, sessionId);
  if (lockErr) throw lockErr;
  throw err;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function eventSessionId(event: DaemonEvent): string | undefined {
  if (typeof event.sessionId === "string" && event.sessionId) {
    return event.sessionId;
  }
  if (event.data && typeof event.data === "object") {
    const record = event.data as Record<string, unknown>;
    if (typeof record.sessionId === "string" && record.sessionId) {
      return record.sessionId;
    }
    if (
      record.session &&
      typeof record.session === "object" &&
      typeof (record.session as Record<string, unknown>).id === "string"
    ) {
      return (record.session as Record<string, unknown>).id as string;
    }
  }
  return undefined;
}

function buildCreateSessionBody(
  options: ConnectTuiToDaemonOptions,
): CreateSessionBody {
  const body: CreateSessionBody = {};
  if (options.workspace !== undefined) body.workspace = options.workspace;
  if (options.title !== undefined) body.title = options.title;
  if (options.provider !== undefined) body.provider = options.provider;
  if (options.model !== undefined) body.model = options.model;
  if (options.variant !== undefined) body.variant = options.variant;
  if (options.mode !== undefined) body.mode = options.mode;
  if (options.agent !== undefined) body.agent = options.agent;
  if (options.tools !== undefined) body.tools = [...options.tools];
  if (options.noTools !== undefined) body.noTools = options.noTools;
  if (options.appendSystemPrompt !== undefined) {
    body.appendSystemPrompt = options.appendSystemPrompt;
  }
  if (options.timeBudgetSec !== undefined) {
    body.timeBudgetSec = options.timeBudgetSec;
  }
  if (options.ephemeral || options.noSession) {
    body.ephemeral = true;
  }
  if (options.extensions !== undefined) {
    body.extensions = {
      ...(options.extensions.paths
        ? { paths: [...options.extensions.paths] }
        : {}),
      ...(options.extensions.npm ? { npm: [...options.extensions.npm] } : {}),
      ...(options.extensions.git ? { git: [...options.extensions.git] } : {}),
    };
  }
  return body;
}

function formatUsageBreakdown(entries: readonly UsageBreakdownEntry[]): string {
  if (entries.length === 0) return "no usage recorded";
  return entries
    .map(
      (entry) =>
        `${entry.key}: ${entry.tokens} tokens ($${entry.cost.toFixed(4)})`,
    )
    .join("\n");
}

function describeCodeMode(mode: string): string {
  return mode === "direct" ? "off (direct)" : `on (${mode})`;
}

function isApprovalDecision(value: unknown): value is ApprovalDecision {
  return value === "approve" || value === "deny" || value === "trust-session";
}

function isQuestionAnswerBody(value: unknown): value is QuestionAnswerBody {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Array.isArray(record.answers) ||
    typeof record.dismiss === "boolean" ||
    typeof record.message === "string"
  );
}

function isExtensionUiAnswerBody(
  value: unknown,
): value is ExtensionUiAnswerBody {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return "value" in record || typeof record.cancelled === "boolean";
}

export class TuiDaemonBridge {
  readonly client: AtomLiteClient;
  readonly resolved: ResolvedServer;

  private _session: RemoteSession;
  private readonly _runtime: RemoteRuntime;
  private hooks: TuiDaemonBridgeHooks;
  private readonly reconnectDelayMs?: number;
  private readonly requestedSubscriberId?: string;
  private readonly connectTimeoutMs: number;
  private readonly defaultSessionOptions: CreateSessionBody;

  private sseHandle: EventStreamHandle | null = null;
  private streamGen = 0;
  private _connectionState: ConnectionState = "connecting";
  private _subscriberId: string | undefined;

  private _turnActive = false;
  private _activeTurnId: string | null = null;
  private _externalTurnId: string | null = null;
  private _turnStopping = false;

  private readonly ownedTurnIds = new Set<string>();
  private readonly startedTurnIds = new Set<string>();
  private readonly unconfirmedTurnIds = new Set<string>();
  private readonly completedTurnIds = new Set<string>();
  private readonly pendingLocalStartTokens: Array<{ consumed: boolean }> = [];
  private readonly localTurnControllers = new Set<AbortController>();

  private cachedTools: WebToolSnapshot | undefined;
  private cachedSubagents: SubagentView[] | undefined;

  private _disposed = false;
  private disposePromise: Promise<void> | undefined;

  private readonly uiPromptQueue: Array<{
    key: string;
    sessionId: string;
    run: () => Promise<void>;
  }> = [];
  private readonly uiPromptActiveKeys = new Set<string>();
  private uiPromptDraining = false;

  constructor(config: TuiDaemonBridgeInternalConfig) {
    this.client = config.client;
    this.resolved = config.resolved;
    this._session = config.session;
    this.hooks = { ...config.hooks };
    this.reconnectDelayMs = config.reconnectDelayMs;
    this.requestedSubscriberId = config.subscriberId;
    this.connectTimeoutMs = config.connectTimeoutMs;
    this.defaultSessionOptions = { ...config.defaultSessionOptions };

    this._runtime = new RemoteRuntime(this.client, this._session, {
      onEvent: (event) => {
        this.safeInvoke(() => this.hooks.onAgentEvent?.(event));
      },
      onEventListenerError: (err) => {
        this.reportError(err);
      },
    });

    this.syncTurnTrackingFromState(this._session.getState());
  }

  // ---------------------------------------------------------------------------
  // State & Inspection
  // ---------------------------------------------------------------------------

  get session(): RemoteSession {
    return this._session;
  }

  get runtime(): RemoteRuntime {
    return this._runtime;
  }

  get sessionId(): string {
    return this._session.id;
  }

  get connectionState(): ConnectionState {
    return this._connectionState;
  }

  get subscriberId(): string | undefined {
    return this._subscriberId;
  }

  get activeTurnId(): string | null {
    return this._activeTurnId;
  }

  get externalTurnId(): string | null {
    return this._externalTurnId;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  isTurnActive(): boolean {
    return this._turnActive || this._runtime.isTurnActive();
  }

  isExternalTurnActive(): boolean {
    return this._turnActive && this._externalTurnId !== null;
  }

  isTurnStopping(): boolean {
    return this._turnStopping;
  }

  getState(): SessionState {
    return this._session.getState();
  }

  setHooks(next: Partial<TuiDaemonBridgeHooks>): void {
    this.hooks = { ...this.hooks, ...next };
  }

  // ---------------------------------------------------------------------------
  // Connection & SSE Lifecycle
  // ---------------------------------------------------------------------------

  /** Open the persistent SSE subscription for the current session and wait for connect. */
  async connectStream(): Promise<void> {
    if (this._disposed) return;
    await this.bindStreamForSession(this._session.id);
    // Dispatch any prompts already pending on a resumed session.
    const state = this._session.getState();
    this.dispatchPendingPrompts(state.pending);
  }

  private async bindStreamForSession(sessionId: string): Promise<void> {
    // Tear down any previous stream silently before creating the next one.
    const gen = ++this.streamGen;
    const prev = this.sseHandle;
    this.sseHandle = null;
    if (prev) {
      prev.close();
      await prev.done.catch(() => {});
    }
    if (this._disposed || gen !== this.streamGen) return;

    let streamOpenCount = 0;
    let disconnectedSinceOpen = false;
    let initialResolved = false;
    let resolveInitial: (() => void) | undefined;

    const initialOpenPromise = new Promise<void>((resolve) => {
      resolveInitial = () => {
        if (initialResolved) return;
        initialResolved = true;
        resolve();
      };
    });

    const timeout =
      this.connectTimeoutMs > 0
        ? setTimeout(() => {
            resolveInitial?.();
          }, this.connectTimeoutMs)
        : undefined;
    timeout?.unref?.();

    const handle = this.client.events({
      sessionId,
      ...(this.requestedSubscriberId !== undefined
        ? { subscriberId: this.requestedSubscriberId }
        : {}),
      ...(this.reconnectDelayMs !== undefined
        ? { reconnectDelayMs: this.reconnectDelayMs }
        : {}),
      onOpen: (payload) => {
        if (this._disposed || gen !== this.streamGen) return;
        this._subscriberId = payload.subscriberId;
        streamOpenCount += 1;
        const isReconnect = streamOpenCount > 1 || disconnectedSinceOpen;
        disconnectedSinceOpen = false;

        if (!isReconnect) {
          const prevState = this._connectionState;
          this._connectionState = "connected";
          if (prevState !== "connected") {
            this.safeInvoke(() => this.hooks.onConnectionState?.("connected"));
          }
          resolveInitial?.();
          return;
        }

        this._connectionState = "reconnected";
        this.safeInvoke(() => this.hooks.onConnectionState?.("reconnected"));
        resolveInitial?.();
        void this.performReconnectResync(gen);
      },
      onEvent: (event) => {
        if (this._disposed || gen !== this.streamGen) return;
        this.handleDaemonEvent(event);
      },
      onError: (err) => {
        if (this._disposed || gen !== this.streamGen) return;
        disconnectedSinceOpen = true;
        this._connectionState = "disconnected";
        this.safeInvoke(() =>
          this.hooks.onConnectionState?.("disconnected", err),
        );
      },
    });

    this.sseHandle = handle;

    try {
      await initialOpenPromise;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  private async performReconnectResync(expectedGen: number): Promise<void> {
    try {
      const payload = await this.resyncInternal(expectedGen);
      if (!payload || this._disposed || expectedGen !== this.streamGen) return;
      this.dispatchPendingPrompts(payload.pending);
      this.safeInvoke(() => this.hooks.onResync?.(payload));
    } catch (err) {
      if (this._disposed || expectedGen !== this.streamGen) return;
      this.reportError(err);
    }
  }

  /** Manually resync session state, events, and replay from the daemon. */
  async resync(): Promise<ResyncPayload> {
    const gen = this.streamGen;
    const payload = await this.resyncInternal(gen);
    if (!payload) {
      const state = this._session.getState();
      return {
        session: state,
        events: [...this._session.events],
        ...(this._session.replay !== undefined
          ? { replay: this._session.replay }
          : {}),
        pending: state.pending,
      };
    }
    this.dispatchPendingPrompts(payload.pending);
    this.safeInvoke(() => this.hooks.onResync?.(payload));
    return payload;
  }

  private async resyncInternal(
    expectedGen: number,
  ): Promise<ResyncPayload | undefined> {
    const synced = await this._session.syncFromServer();
    if (this._disposed || expectedGen !== this.streamGen) return undefined;
    this._runtime.setSession(this._session);
    this.syncTurnTrackingFromState(synced.session);
    this.safeInvoke(() => this.hooks.onSessionUpdated?.(synced.session));
    return {
      session: synced.session,
      events: synced.events,
      ...(synced.replay !== undefined ? { replay: synced.replay } : {}),
      pending: synced.session.pending,
    };
  }

  // ---------------------------------------------------------------------------
  // SSE Event Dispatch
  // ---------------------------------------------------------------------------

  private handleDaemonEvent(event: DaemonEvent): void {
    const sid = eventSessionId(event);
    const forCurrentSession = sid === undefined || sid === this._session.id;

    if (forCurrentSession) {
      switch (event.type) {
        case "session.updated":
        case "session.created": {
          this._runtime.handleDaemonEvent(event);
          const nextState = this._session.getState();
          this.syncTurnTrackingFromState(nextState, true);
          this.safeInvoke(() => this.hooks.onSessionUpdated?.(nextState));
          break;
        }

        case "session.event": {
          this._runtime.handleDaemonEvent(event);
          break;
        }

        case "turn.started": {
          const data = event.data as DaemonEventPayloads["turn.started"];
          const external = this.claimTurnOwnershipOnStart(data.turnId);
          this.startedTurnIds.add(data.turnId);
          this.unconfirmedTurnIds.delete(data.turnId);
          this._turnActive = true;
          this._activeTurnId = data.turnId;
          this._turnStopping = false;
          if (external) {
            this._externalTurnId = data.turnId;
          }
          this._runtime.handleDaemonEvent(event);
          this.safeInvoke(() =>
            this.hooks.onTurnStarted?.({ ...data, external }),
          );
          break;
        }

        case "turn.stopping": {
          const data = event.data as DaemonEventPayloads["turn.stopping"];
          const external = this.isTurnIdExternal(data.turnId);
          this._turnStopping = true;
          this._runtime.handleDaemonEvent(event);
          this.safeInvoke(() =>
            this.hooks.onTurnStopping?.({ ...data, external }),
          );
          break;
        }

        case "turn.completed": {
          const data = event.data as DaemonEventPayloads["turn.completed"];
          const external = this.isTurnIdExternal(data.turnId);
          this.ownedTurnIds.delete(data.turnId);
          this.startedTurnIds.delete(data.turnId);
          this.unconfirmedTurnIds.delete(data.turnId);
          this.recordCompletedTurnId(data.turnId);
          if (
            this._activeTurnId === null ||
            this._activeTurnId === data.turnId
          ) {
            this._turnActive = false;
            this._activeTurnId = null;
            this._turnStopping = false;
          }
          if (this._externalTurnId === data.turnId) {
            this._externalTurnId = null;
          }
          this._runtime.handleDaemonEvent(event);
          this.safeInvoke(() =>
            this.hooks.onTurnCompleted?.({ ...data, external }),
          );
          break;
        }

        case "agent.event": {
          // NOTE: Do NOT spawn continuation turns on `background_task_complete`;
          // SessionHost on the daemon already starts background-task
          // continuations itself and streams them as external turns.
          this._runtime.handleDaemonEvent(event);
          break;
        }

        case "approval.requested": {
          const data = event.data as DaemonEventPayloads["approval.requested"];
          this._runtime.handleDaemonEvent(event);
          this.dispatchApprovalRequest({
            id: data.id,
            turnId: data.turnId,
            request: { ...data.request },
          });
          break;
        }

        case "approval.resolved": {
          const data = event.data as DaemonEventPayloads["approval.resolved"];
          this.cancelQueuedUiPrompt("approval", data.id);
          this._runtime.handleDaemonEvent(event);
          this.safeInvoke(() => this.hooks.onApprovalResolved?.(data));
          break;
        }

        case "question.requested": {
          const data = event.data as DaemonEventPayloads["question.requested"];
          this._runtime.handleDaemonEvent(event);
          this.dispatchQuestionRequest({
            id: data.id,
            turnId: data.turnId,
            questions: data.questions.map((q) => ({
              ...q,
              options: q.options.map((opt) => ({ ...opt })),
            })),
          });
          break;
        }

        case "question.resolved": {
          const data = event.data as DaemonEventPayloads["question.resolved"];
          this.cancelQueuedUiPrompt("question", data.id);
          this._runtime.handleDaemonEvent(event);
          this.safeInvoke(() => this.hooks.onQuestionResolved?.(data));
          break;
        }

        case "extension.notice": {
          const data = event.data as DaemonEventPayloads["extension.notice"];
          const formatted = `[ext] ${data.message}`;
          this.safeInvoke(() =>
            this.hooks.onExtensionNotice?.({ ...data, formatted }),
          );
          break;
        }

        case "extension.ui.requested": {
          const data =
            event.data as DaemonEventPayloads["extension.ui.requested"];
          this._runtime.handleDaemonEvent(event);
          this.dispatchExtensionUiRequest({
            id: data.id,
            kind: data.kind,
            title: data.title,
            ...(data.message !== undefined ? { message: data.message } : {}),
            ...(data.options !== undefined
              ? { options: [...data.options] }
              : {}),
            ...(data.placeholder !== undefined
              ? { placeholder: data.placeholder }
              : {}),
            ...(data.prefill !== undefined ? { prefill: data.prefill } : {}),
          });
          break;
        }

        case "extension.ui.resolved": {
          const data =
            event.data as DaemonEventPayloads["extension.ui.resolved"];
          this.cancelQueuedUiPrompt("extension-ui", data.id);
          this._runtime.handleDaemonEvent(event);
          this.safeInvoke(() => this.hooks.onExtensionUiResolved?.(data));
          break;
        }

        case "subagents": {
          const data = event.data as DaemonEventPayloads["subagents"];
          this.cachedSubagents = data.subagents;
          this.safeInvoke(() => this.hooks.onSubagents?.(data.subagents));
          break;
        }

        case "tools": {
          const data = event.data as DaemonEventPayloads["tools"];
          const snapshot: WebToolSnapshot = {
            entries: data.entries,
            disabledCount: data.disabledCount,
            ...(data.noTools !== undefined ? { noTools: data.noTools } : {}),
          };
          this.cachedTools = snapshot;
          this.safeInvoke(() => this.hooks.onTools?.(snapshot));
          break;
        }

        case "input.queued": {
          const data = event.data as DaemonEventPayloads["input.queued"];
          this.safeInvoke(() => this.hooks.onInputQueued?.(data));
          break;
        }

        case "input.recalled": {
          const data = event.data as DaemonEventPayloads["input.recalled"];
          this.safeInvoke(() => this.hooks.onInputRecalled?.(data));
          break;
        }

        case "notice": {
          const data = event.data as DaemonEventPayloads["notice"];
          this.safeInvoke(() => this.hooks.onNotice?.(data.message));
          break;
        }

        case "error": {
          const data = event.data as DaemonEventPayloads["error"];
          this.reportError(new Error(data.message));
          break;
        }

        default: {
          this._runtime.handleDaemonEvent(event);
          break;
        }
      }
    }

    this.safeInvoke(() => this.hooks.onDaemonEvent?.(event));
  }

  private claimTurnOwnershipOnStart(turnId: string): boolean {
    if (this.ownedTurnIds.has(turnId)) {
      return false;
    }
    if (this.pendingLocalStartTokens.length > 0) {
      const token = this.pendingLocalStartTokens.shift()!;
      token.consumed = true;
      this.ownedTurnIds.add(turnId);
      return false;
    }
    return true;
  }

  private isTurnIdExternal(turnId: string): boolean {
    if (this._externalTurnId !== null && this._externalTurnId === turnId) {
      return true;
    }
    return !this.ownedTurnIds.has(turnId);
  }

  private recordCompletedTurnId(turnId: string): void {
    this.completedTurnIds.add(turnId);
    if (this.completedTurnIds.size > 64) {
      const oldest = this.completedTurnIds.values().next().value;
      if (oldest !== undefined) this.completedTurnIds.delete(oldest);
    }
  }

  private syncTurnTrackingFromState(
    state: SessionState,
    fromSse = false,
  ): void {
    // Protect against an earlier SSE `session.updated` (with `running: false`)
    // arriving after an HTTP response already gave us a newly started turnId.
    if (
      fromSse &&
      !state.running &&
      this._activeTurnId !== null &&
      this.unconfirmedTurnIds.has(this._activeTurnId)
    ) {
      return;
    }
    this._turnActive = state.running;
    this._activeTurnId = state.turnId;
    if (!state.running || state.turnId === null) {
      this._externalTurnId = null;
      this._turnStopping = false;
    } else if (
      !this.ownedTurnIds.has(state.turnId) &&
      this.pendingLocalStartTokens.length === 0
    ) {
      this._externalTurnId = state.turnId;
    }
  }

  private cancelQueuedUiPrompt(
    kind: "approval" | "question" | "extension-ui",
    id: string,
  ): void {
    const key = `${kind}:${id}`;
    const idx = this.uiPromptQueue.findIndex((entry) => entry.key === key);
    if (idx !== -1) {
      this.uiPromptQueue.splice(idx, 1);
      this.uiPromptActiveKeys.delete(key);
    }
  }

  private enqueueUiPrompt(
    kind: "approval" | "question" | "extension-ui",
    id: string,
    sessionId: string,
    run: () => Promise<void>,
  ): void {
    const key = `${kind}:${id}`;
    if (this.uiPromptActiveKeys.has(key)) return;
    this.uiPromptActiveKeys.add(key);
    this.uiPromptQueue.push({ key, sessionId, run });
    if (!this.uiPromptDraining) {
      void this.drainUiPromptQueue();
    }
  }

  private async drainUiPromptQueue(): Promise<void> {
    if (this.uiPromptDraining) return;
    this.uiPromptDraining = true;
    try {
      while (!this._disposed && this.uiPromptQueue.length > 0) {
        const next = this.uiPromptQueue.shift()!;
        try {
          if (this._session.id !== next.sessionId) {
            continue;
          }
          await next.run();
        } finally {
          this.uiPromptActiveKeys.delete(next.key);
        }
      }
    } finally {
      this.uiPromptDraining = false;
      if (!this._disposed && this.uiPromptQueue.length > 0) {
        void this.drainUiPromptQueue();
      }
    }
  }

  private dispatchPendingPrompts(pending: SessionState["pending"]): void {
    for (const approval of pending.approvals) {
      this.dispatchApprovalRequest(approval);
    }
    for (const question of pending.questions) {
      this.dispatchQuestionRequest(question);
    }
    for (const extUi of pending.extensionUi) {
      this.dispatchExtensionUiRequest(extUi);
    }
  }

  private dispatchApprovalRequest(item: PendingApprovalView): void {
    const hook = this.hooks.onApprovalRequest;
    if (!hook) return;
    const sessionId = this._session.id;
    this.enqueueUiPrompt("approval", item.id, sessionId, async () => {
      try {
        const decision = await hook(item);
        if (
          this._disposed ||
          this._session.id !== sessionId ||
          !isApprovalDecision(decision)
        ) {
          return;
        }
        await this.client.approval(sessionId, item.id, decision, item.turnId);
      } catch (err) {
        if (this._disposed) return;
        if (
          err instanceof AtomLiteApiError &&
          err.status === 404 &&
          !this._session.pending.approvals.some((p) => p.id === item.id)
        ) {
          return;
        }
        this.reportError(err);
      }
    });
  }

  private dispatchQuestionRequest(item: PendingQuestionView): void {
    const hook = this.hooks.onQuestionRequest;
    if (!hook) return;
    const sessionId = this._session.id;
    this.enqueueUiPrompt("question", item.id, sessionId, async () => {
      try {
        const answer = await hook(item);
        if (
          this._disposed ||
          this._session.id !== sessionId ||
          !isQuestionAnswerBody(answer)
        ) {
          return;
        }
        await this.client.question(sessionId, item.id, answer);
      } catch (err) {
        if (this._disposed) return;
        if (
          err instanceof AtomLiteApiError &&
          err.status === 404 &&
          !this._session.pending.questions.some((p) => p.id === item.id)
        ) {
          return;
        }
        this.reportError(err);
      }
    });
  }

  private dispatchExtensionUiRequest(item: PendingExtensionUiView): void {
    const hook = this.hooks.onExtensionUiRequest;
    if (!hook) return;
    const sessionId = this._session.id;
    this.enqueueUiPrompt("extension-ui", item.id, sessionId, async () => {
      try {
        const answer = await hook(item);
        if (
          this._disposed ||
          this._session.id !== sessionId ||
          !isExtensionUiAnswerBody(answer)
        ) {
          return;
        }
        await this.client.extensionUi(sessionId, item.id, answer);
      } catch (err) {
        if (this._disposed) return;
        if (
          err instanceof AtomLiteApiError &&
          err.status === 404 &&
          !this._session.pending.extensionUi.some((p) => p.id === item.id)
        ) {
          return;
        }
        this.reportError(err);
      }
    });
  }

  private applyState(next: SessionState): void {
    this._session.updateState(next);
    this._runtime.setSession(this._session);
    this.syncTurnTrackingFromState(next);
    this.safeInvoke(() =>
      this.hooks.onSessionUpdated?.(this._session.getState()),
    );
  }

  private safeInvoke(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.reportError(err);
    }
  }

  private reportError(err: unknown): void {
    const error = toError(err);
    try {
      this.hooks.onError?.(error);
    } catch {
      // Never allow an error hook failure to destabilize the bridge.
    }
  }

  private withLocalStartToken<T>(
    fn: () => Promise<T>,
    extractTurnId?: (result: T) => string | undefined,
  ): Promise<T> {
    const token = { consumed: false };
    this.pendingLocalStartTokens.push(token);
    return fn()
      .then((res) => {
        const turnId = extractTurnId?.(res);
        if (turnId) {
          this.ownedTurnIds.add(turnId);
          if (!this.completedTurnIds.has(turnId)) {
            if (!this.startedTurnIds.has(turnId)) {
              this.unconfirmedTurnIds.add(turnId);
            }
            this._turnActive = true;
            this._activeTurnId = turnId;
          }
          if (this._externalTurnId === turnId) {
            this._externalTurnId = null;
          }
        }
        return res;
      })
      .finally(() => {
        const idx = this.pendingLocalStartTokens.indexOf(token);
        if (idx !== -1) this.pendingLocalStartTokens.splice(idx, 1);
      });
  }

  // ---------------------------------------------------------------------------
  // Interactive Prompt Answers
  // ---------------------------------------------------------------------------

  async answerApproval(
    requestId: string,
    decision: ApprovalDecision,
    turnId?: string,
  ): Promise<void> {
    await this.client.approval(this._session.id, requestId, decision, turnId);
  }

  async answerQuestion(
    requestId: string,
    body: QuestionAnswerBody,
  ): Promise<void> {
    await this.client.question(this._session.id, requestId, body);
  }

  async answerExtensionUi(
    requestId: string,
    body: ExtensionUiAnswerBody,
  ): Promise<void> {
    await this.client.extensionUi(this._session.id, requestId, body);
  }

  // ---------------------------------------------------------------------------
  // Turn Execution, Queuing, Steering, Recall & Stop
  // ---------------------------------------------------------------------------

  /** Submit input and await turn completion via `RemoteRuntime.runAgentTurn`. */
  async runTurn(prompt: string, signal?: AbortSignal): Promise<string> {
    const localController = new AbortController();
    this.localTurnControllers.add(localController);

    let onExternalAbort: (() => void) | undefined;
    if (signal) {
      if (signal.aborted) {
        localController.abort(signal.reason);
      } else {
        onExternalAbort = () => localController.abort(signal.reason);
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const token = { consumed: false };
    this.pendingLocalStartTokens.push(token);
    try {
      return await this._runtime.runAgentTurn(
        prompt,
        this._session,
        localController.signal,
      );
    } finally {
      this.localTurnControllers.delete(localController);
      const idx = this.pendingLocalStartTokens.indexOf(token);
      if (idx !== -1) this.pendingLocalStartTokens.splice(idx, 1);
      if (signal && onExternalAbort) {
        signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  async submitInput(
    text: string,
    opts?: { steer?: boolean },
  ): Promise<{ queued: boolean; turnId?: string }> {
    return this.withLocalStartToken(
      () => this.client.input(this._session.id, text, opts),
      (res) => res.turnId,
    );
  }

  async queueInput(
    text: string,
  ): Promise<{ queued: boolean; turnId?: string }> {
    return this.submitInput(text, { steer: false });
  }

  async steer(text: string): Promise<{ queued: boolean; turnId?: string }> {
    return this.submitInput(text, { steer: true });
  }

  async handoffForegroundShells(): Promise<{
    backgrounded: number;
    failed: number;
  }> {
    return this.client.handoffForegroundShells(this._session.id);
  }

  async recallQueued(text?: string): Promise<string | undefined> {
    try {
      return await this.client.recall(this._session.id, text);
    } catch (err) {
      if (err instanceof AtomLiteApiError && err.status === 404) {
        return undefined;
      }
      throw err;
    }
  }

  /**
   * Stop the currently active turn on this session — including external turns
   * initiated by another client or daemon background-task continuations.
   */
  async stopTurn(): Promise<{ stopped: boolean }> {
    for (const controller of [...this.localTurnControllers]) {
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }
    return this.client.stop(this._session.id);
  }

  /** Alias for `stopTurn()` matching Escape / TUI abort flows. */
  async stop(): Promise<{ stopped: boolean }> {
    return this.stopTurn();
  }

  async editLastPrompt(text: string): Promise<SessionState> {
    const state = await this.withLocalStartToken(
      () => this.client.editLastPrompt(this._session.id, text),
      (s) => s.turnId ?? undefined,
    );
    await this._session.syncFromServer();
    this._runtime.setSession(this._session);
    this.syncTurnTrackingFromState(this._session.getState());
    return state;
  }

  // ---------------------------------------------------------------------------
  // Model, Provider, Agent, Mode, Variant, CodeMode, BashOnly
  // ---------------------------------------------------------------------------

  async listModels(opts?: {
    workspace?: string;
    refresh?: boolean;
  }): Promise<WebModel[]> {
    return this.client.models({
      workspace: opts?.workspace ?? this._session.workspace,
      refresh: opts?.refresh,
    });
  }

  /**
   * Switch model using either `(provider, model)` or a TUI target string
   * (`model`, `provider/model`, or `provider`).
   */
  async switchModel(
    targetOrProvider: string,
    model?: string,
  ): Promise<SessionState> {
    let resolvedProvider: string;
    let resolvedModel: string;

    if (model !== undefined) {
      resolvedProvider = targetOrProvider.trim();
      resolvedModel = model.trim();
    } else {
      const target = targetOrProvider.trim();
      const models = await this.listModels().catch(() => [] as WebModel[]);
      const currentProvider = this._session.provider;

      if (
        models.some((m) => m.provider === currentProvider && m.model === target)
      ) {
        resolvedProvider = currentProvider;
        resolvedModel = target;
      } else {
        const slash = target.indexOf("/");
        const providers =
          slash > 0 || !models.some((m) => m.provider === target)
            ? await this.listProviders().catch(() => [] as WebProvider[])
            : [];
        const isKnownProvider = (candidate: string): boolean =>
          candidate === currentProvider ||
          models.some((m) => m.provider === candidate) ||
          providers.some((p) => p.id === candidate);

        if (slash > 0) {
          const prefix = target.slice(0, slash);
          const rest = target.slice(slash + 1);
          if (isKnownProvider(prefix) && rest) {
            resolvedProvider = prefix;
            resolvedModel = rest;
          } else {
            resolvedProvider = currentProvider;
            resolvedModel = target;
          }
        } else if (isKnownProvider(target) && target !== currentProvider) {
          resolvedProvider = target;
          resolvedModel =
            models.find((m) => m.provider === target)?.model ?? "default";
        } else {
          resolvedProvider = currentProvider;
          resolvedModel = target;
        }
      }
    }

    const state = await this.client.setModel(
      this._session.id,
      resolvedProvider,
      resolvedModel,
    );
    this.applyState(state);
    return state;
  }

  async listProviders(): Promise<WebProvider[]> {
    return this.client.providers();
  }

  async connectProvider(
    id: string,
    apiKey?: string,
  ): Promise<ProviderConnectResult> {
    return this.client.connectProvider(id, apiKey);
  }

  async listAgents(workspace?: string): Promise<WebAgent[]> {
    return this.client.agents(workspace ?? this._session.workspace);
  }

  async switchAgent(name: string | null): Promise<SessionState> {
    const state = await this.client.setAgent(this._session.id, name);
    this.applyState(state);
    return state;
  }

  async setMode(mode: "plan" | "yolo"): Promise<SessionState> {
    const state = await this.client.setMode(this._session.id, mode);
    this.applyState(state);
    return state;
  }

  async setVariant(variant: string): Promise<SessionState> {
    const state = await this.client.setVariant(this._session.id, variant);
    this.applyState(state);
    return state;
  }

  async setCodeMode(
    modeOrArg: "direct" | "hybrid" | "execute" | "on" | "off" | "toggle",
  ): Promise<SessionState> {
    const normalized = modeOrArg.trim().toLowerCase();
    let mode: "direct" | "hybrid" | "execute";
    if (normalized === "on") {
      mode = "hybrid";
    } else if (normalized === "off") {
      mode = "direct";
    } else if (normalized === "toggle") {
      mode = this._session.codeMode === "direct" ? "hybrid" : "direct";
    } else if (
      normalized === "direct" ||
      normalized === "hybrid" ||
      normalized === "execute"
    ) {
      mode = normalized;
    } else {
      throw new Error(
        `unknown codemode mode: ${modeOrArg} (usage: /codemode [on|off|direct|hybrid|execute|status])`,
      );
    }
    const state = await this.client.setCodeMode(this._session.id, mode);
    this.applyState(state);
    return state;
  }

  async setBashOnly(enabled: boolean): Promise<SessionState> {
    const state = await this.client.setBashOnly(this._session.id, enabled);
    this.applyState(state);
    return state;
  }

  // ---------------------------------------------------------------------------
  // Session Lifecycle & History Operations
  // ---------------------------------------------------------------------------

  async listSessions(opts?: {
    workspace?: string;
    query?: string;
  }): Promise<SessionSummary[]> {
    return this.client.listSessions(opts);
  }

  async searchSessions(
    query: string,
    workspace?: string,
  ): Promise<SessionSummary[]> {
    return this.client.listSessions({ query, workspace });
  }

  async newSession(opts?: CreateSessionBody): Promise<SessionState> {
    const body: CreateSessionBody = {
      ...this.defaultSessionOptions,
      workspace: opts?.workspace ?? this._session.workspace,
      ...opts,
    };
    let created: SessionState;
    try {
      created = await this.client.createSession(body);
    } catch (err) {
      rethrowIfSessionLocked(err, body.id);
    }
    return this.switchToSession(created.id);
  }

  /**
   * Switch to another session by ID. Surfaces the exact `SessionLockError`
   * message (as a `DaemonSessionLockError extends SessionLockError`) when the
   * daemon returns HTTP 409 `session_locked`, leaving the current session
   * untouched on failure.
   */
  async switchSession(sessionId: string): Promise<SessionState> {
    return this.switchToSession(sessionId);
  }

  /**
   * Rebind the SSE stream to `newId`, sync `RemoteSession` & `RemoteRuntime`,
   * and update all mirrored turn/prompt state.
   */
  async switchToSession(newId: string): Promise<SessionState> {
    const targetId = newId.trim();
    if (!targetId) {
      throw new Error("session id is required");
    }

    // Validate & fetch target before mutating active session or closing SSE.
    const nextSession = new RemoteSession(this.client, {
      ...this._session.getState(),
      id: targetId,
    });
    try {
      await nextSession.syncFromServer();
    } catch (err) {
      rethrowIfSessionLocked(err, targetId);
    }

    const previousId = this._session.id;
    this._session = nextSession;
    this._runtime.setSession(nextSession);

    this.ownedTurnIds.clear();
    this.startedTurnIds.clear();
    this.unconfirmedTurnIds.clear();
    this.completedTurnIds.clear();
    this.pendingLocalStartTokens.length = 0;
    this._turnStopping = false;
    this.cachedTools = undefined;
    this.cachedSubagents = undefined;

    const nextState = nextSession.getState();
    this.syncTurnTrackingFromState(nextState);

    await this.bindStreamForSession(targetId);

    this.safeInvoke(() =>
      this.hooks.onSessionSwitched?.(this._session, previousId),
    );
    this.safeInvoke(() => this.hooks.onSessionUpdated?.(nextState));
    this.dispatchPendingPrompts(nextState.pending);
    return nextState;
  }

  async renameSession(title: string, id?: string): Promise<SessionState> {
    const targetId = id ?? this._session.id;
    const state = await this.client.renameSession(targetId, title);
    if (state.id === this._session.id) {
      this.applyState(state);
    }
    return state;
  }

  async deleteSession(id: string): Promise<boolean> {
    try {
      return await this.client.deleteSession(id);
    } catch (err) {
      rethrowIfSessionLocked(err, id);
    }
  }

  async changeWorkspace(path: string): Promise<SessionState> {
    const expanded = expandDirectoryPath(path);
    const state = await this.client.setWorkspace(this._session.id, expanded);
    this.applyState(state);
    return state;
  }

  async compact(
    focus?: string,
    opts?: { signal?: AbortSignal },
  ): Promise<{ session: SessionState; summary?: string | null }> {
    const res = await this.client.compact(this._session.id, focus, opts);
    this.applyState(res.session);
    return res;
  }

  async usage(): Promise<UsageBreakdownEntry[]> {
    return this.client.usage();
  }

  async diff(opts?: { stat?: boolean; path?: string }): Promise<string> {
    return this.client.sessionDiff(this._session.id, opts);
  }

  async undo(opts?: { keepFiles?: boolean }): Promise<SessionUndoResponse> {
    const res = await this.client.undo(this._session.id, opts);
    await this._session.syncFromServer();
    this._runtime.setSession(this._session);
    this.syncTurnTrackingFromState(this._session.getState());
    this.safeInvoke(() =>
      this.hooks.onSessionUpdated?.(this._session.getState()),
    );
    return res;
  }

  async redo(): Promise<SessionUndoResponse> {
    const res = await this.client.redo(this._session.id);
    await this._session.syncFromServer();
    this._runtime.setSession(this._session);
    this.syncTurnTrackingFromState(this._session.getState());
    this.safeInvoke(() =>
      this.hooks.onSessionUpdated?.(this._session.getState()),
    );
    return res;
  }

  async btw(
    question: string,
    opts?: { signal?: AbortSignal },
  ): Promise<string> {
    return this.client.btw(this._session.id, question, opts);
  }

  async exportSession(opts?: {
    format?: "md" | "json" | "html";
    redact?: boolean;
    force?: boolean;
    outPath?: string;
  }): Promise<SessionExportResponse & { writtenPath?: string }> {
    if (opts?.outPath && existsSync(opts.outPath) && !opts.force) {
      throw new Error(
        `export refused: ${opts.outPath} already exists (use --force)`,
      );
    }
    const res = await this.client.exportSession(this._session.id, {
      ...(opts?.format !== undefined ? { format: opts.format } : {}),
      ...(opts?.redact !== undefined ? { redact: opts.redact } : {}),
      ...(opts?.force !== undefined ? { force: opts.force } : {}),
    });
    if (opts?.outPath) {
      writeFileSync(opts.outPath, res.content, "utf8");
      return { ...res, writtenPath: opts.outPath };
    }
    return res;
  }

  async attachFile(body: AttachmentUploadBody): Promise<AttachmentInfo> {
    return this.client.attachFile(this._session.id, body);
  }

  async removeAttachment(path: string): Promise<void> {
    await this.client.removeAttachment(this._session.id, path);
  }

  async rewritePrompt(draft: string): Promise<string> {
    return this.client.rewritePrompt(this._session.id, draft);
  }

  // ---------------------------------------------------------------------------
  // Goals
  // ---------------------------------------------------------------------------

  async goal(body: GoalMutationBody): Promise<GoalMutationResponse> {
    const mayStartTurn =
      (body.action === "set" && !body.draft) ||
      body.action === "start" ||
      body.action === "resume";
    const res = mayStartTurn
      ? await this.withLocalStartToken(
          () => this.client.goal(this._session.id, body),
          (r) => r.turnId,
        )
      : await this.client.goal(this._session.id, body);
    this.applyState(res.session);
    return res;
  }

  // ---------------------------------------------------------------------------
  // Tree Flows
  // ---------------------------------------------------------------------------

  async getTree(): Promise<SessionTreeResponse> {
    return this._session.refreshTree();
  }

  async navigateTree(
    entryId: string,
    opts?: { summarize?: boolean; instructions?: string },
  ): Promise<SessionState> {
    await this.client.navigateTree(this._session.id, {
      entryId,
      ...(opts?.summarize !== undefined ? { summarize: opts.summarize } : {}),
      ...(opts?.instructions !== undefined
        ? { instructions: opts.instructions }
        : {}),
    });
    await this._session.syncFromServer();
    this._runtime.setSession(this._session);
    await this._session.refreshTree();
    const state = this._session.getState();
    this.syncTurnTrackingFromState(state);
    this.safeInvoke(() => this.hooks.onSessionUpdated?.(state));
    return state;
  }

  async labelEntry(entryId: string, label: string): Promise<SessionState> {
    const state = await this.client.label(this._session.id, entryId, label);
    this.applyState(state);
    await this._session.refreshTree();
    return state;
  }

  async forkSession(
    entryId: string,
    opts?: { switchTo?: boolean },
  ): Promise<SessionState> {
    const forked = await this.client.fork(this._session.id, entryId);
    if (opts?.switchTo === false) {
      return forked;
    }
    return this.switchToSession(forked.id);
  }

  async cloneSession(opts?: { switchTo?: boolean }): Promise<SessionState> {
    const cloned = await this.client.clone(this._session.id);
    if (opts?.switchTo === false) {
      return cloned;
    }
    return this.switchToSession(cloned.id);
  }

  // ---------------------------------------------------------------------------
  // Extensions, Skills, Commands, MCP, Trust, Tools, LSP, Subagents, Telemetry, Doctor
  // ---------------------------------------------------------------------------

  async listCommands(workspace?: string): Promise<DaemonCommandCatalog> {
    return this.client.commands(workspace ?? this._session.workspace);
  }

  async listSkills(workspace?: string): Promise<WebSkill[]> {
    return this.client.skills(workspace ?? this._session.workspace);
  }

  async loadSkill(name: string, extra?: string): Promise<SessionState> {
    const hasPrompt = Boolean(extra && extra.trim());
    const state = hasPrompt
      ? await this.withLocalStartToken(
          () => this.client.loadSkill(this._session.id, name, extra),
          (s) => s.turnId ?? undefined,
        )
      : await this.client.loadSkill(this._session.id, name, extra);
    this.applyState(state);
    return state;
  }

  async runExtensionCommand(
    name: string,
    args?: string,
  ): Promise<{ output?: string }> {
    return this.client.runCommand(this._session.id, name, args);
  }

  async listMcp(): Promise<WebMcpServer[]> {
    return this.client.mcp();
  }

  async setMcpEnabled(name: string, enabled: boolean): Promise<WebMcpServer[]> {
    return this.client.setMcpEnabled(name, enabled);
  }

  async reconnectMcp(name: string): Promise<WebMcpServer[]> {
    return this.client.reconnectMcp(name);
  }

  async extensionsReport(opts?: {
    workspace?: string;
    format?: string;
  }): Promise<{ report: string; doctor: string; doctorJson: string }> {
    return this.client.extensions({
      workspace: opts?.workspace ?? this._session.workspace,
      format: opts?.format,
    });
  }

  async reloadExtensions(): Promise<void> {
    await this.client.reloadExtensions();
    const synced = await this._session.syncFromServer();
    this._runtime.setSession(this._session);
    this.syncTurnTrackingFromState(synced.session);
    this.safeInvoke(() => this.hooks.onSessionUpdated?.(synced.session));
  }

  async trustWorkspace(
    decision: "allow" | "deny" | "reset",
    workspace?: string,
  ): Promise<void> {
    await this.client.trustWorkspace(
      workspace ?? this._session.workspace,
      decision,
    );
    const synced = await this._session.syncFromServer();
    this._runtime.setSession(this._session);
    this.syncTurnTrackingFromState(synced.session);
    this.safeInvoke(() => this.hooks.onSessionUpdated?.(synced.session));
  }

  async toolsStatus(): Promise<WebToolSnapshot> {
    const snapshot = await this.client.tools(this._session.id);
    this.cachedTools = snapshot;
    return snapshot;
  }

  async setToolEnabled(
    name: string,
    enabled: boolean,
  ): Promise<WebToolSnapshot> {
    const snapshot = await this.client.setToolEnabled(
      name,
      enabled,
      this._session.id,
    );
    this.cachedTools = snapshot;
    return snapshot;
  }

  async toggleTool(
    name: string,
  ): Promise<{ snapshot: WebToolSnapshot; enabled: boolean }> {
    const current = await this.toolsStatus();
    const entry = current.entries.find((item) => item.name === name);
    if (!entry) {
      throw new Error(`unknown tool: ${name}`);
    }
    if (entry.state === "locked") {
      throw new Error(
        `tool ${name} is locked: ${entry.reason ?? "unavailable"}`,
      );
    }
    const nextEnabled = entry.state !== "on";
    const snapshot = await this.setToolEnabled(name, nextEnabled);
    return { snapshot, enabled: nextEnabled };
  }

  async resetTools(): Promise<WebToolSnapshot> {
    let snapshot = await this.toolsStatus();
    const disabled = snapshot.entries.filter(
      (entry) => entry.disabledByUser || entry.state === "off",
    );
    for (const entry of disabled) {
      snapshot = await this.setToolEnabled(entry.name, true);
    }
    return snapshot;
  }

  async lspStatus(): Promise<boolean> {
    return this.client.lspStatus();
  }

  async setLspEnabled(enabled: boolean): Promise<boolean> {
    return this.client.setLsp(enabled);
  }

  async listSubagents(): Promise<SubagentView[]> {
    const views = await this.client.subagents(this._session.id);
    this.cachedSubagents = views;
    return views;
  }

  async subagentTranscript(taskId: string): Promise<SubagentTranscript> {
    return this.client.subagentTranscript(taskId, this._session.id);
  }

  async stopSubagent(id: string): Promise<void> {
    await this.client.stopSubagent(id, this._session.id);
  }

  async stopSubagents(): Promise<void> {
    await this.client.stopSubagents(this._session.id);
  }

  async runTelemetry(args = "status"): Promise<string[]> {
    return this.client.telemetry(args);
  }

  async doctor(): Promise<string> {
    return this.client.doctor(this._session.id);
  }

  async listDirectories(path?: string): Promise<DirectoryListing> {
    return this.client.directories(path);
  }

  getCachedTools(): WebToolSnapshot | undefined {
    return this.cachedTools;
  }

  getCachedSubagents(): SubagentView[] | undefined {
    return this.cachedSubagents;
  }

  // ---------------------------------------------------------------------------
  // Daemon-Backed Slash Command Dispatcher
  // ---------------------------------------------------------------------------

  async executeCommand(
    nameOrInput: string,
    args?: string,
  ): Promise<CommandExecutionResult> {
    let rawName: string;
    let argStr: string;

    if (args === undefined) {
      const trimmed = nameOrInput.trim();
      const parsed = parseCommandInput(trimmed);
      if (parsed) {
        rawName = parsed.name;
        argStr = parsed.args;
      } else {
        const match = /^\/?([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
        if (!match) {
          return { handled: false, name: "" };
        }
        rawName = match[1];
        argStr = (match[2] ?? "").trim();
      }
    } else {
      rawName = nameOrInput.trim().replace(/^\/+/, "");
      argStr = args.trim();
    }

    const cmd = rawName.toLowerCase();
    if (!cmd) {
      return { handled: false, name: "" };
    }

    switch (cmd) {
      // Built-in prompt shortcuts
      case "review": {
        const text = expandPromptTemplate(REVIEW_PROMPT, argStr);
        const res = this.isTurnActive()
          ? await this.steer(text)
          : await this.submitInput(text);
        return {
          handled: true,
          name: "review",
          startedTurn: !res.queued,
          queued: res.queued,
          turnId: res.turnId,
          data: res,
        };
      }

      case "init": {
        const text = expandPromptTemplate(INIT_PROMPT, argStr);
        const res = this.isTurnActive()
          ? await this.steer(text)
          : await this.submitInput(text);
        return {
          handled: true,
          name: "init",
          startedTurn: !res.queued,
          queued: res.queued,
          turnId: res.turnId,
          data: res,
        };
      }

      // Model / provider / persona / mode / variant / codemode / bash-only
      case "model": {
        if (!argStr) {
          const models = await this.listModels();
          return {
            handled: true,
            name: "model",
            needsPicker: "model",
            data: models,
            output: `model: ${this._session.provider}/${this._session.model}`,
          };
        }
        const state = await this.switchModel(argStr);
        return {
          handled: true,
          name: "model",
          data: state,
          output: `model: ${state.provider}/${state.model}`,
        };
      }

      case "provider": {
        if (!argStr) {
          const providers = await this.listProviders();
          return {
            handled: true,
            name: "provider",
            needsPicker: "provider",
            data: providers,
            output: providers.map((p) => `${p.id}: ${p.label}`).join("\n"),
          };
        }
        const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(argStr);
        const providerId = match?.[1] ?? argStr;
        const apiKey = (match?.[2] ?? "").trim() || undefined;
        const res = await this.connectProvider(providerId, apiKey);
        return {
          handled: true,
          name: "provider",
          data: res,
          output: `provider: ${res.provider} · model: ${res.model}`,
        };
      }

      case "variants":
      case "effort":
      case "thinking": {
        if (!argStr) {
          return {
            handled: true,
            name: cmd,
            needsPicker: "variant",
            data: this._session.variant,
            output: `variant: ${this._session.variant}`,
          };
        }
        const state = await this.setVariant(argStr);
        return {
          handled: true,
          name: cmd,
          data: state,
          output: `variant: ${state.variant}`,
        };
      }

      case "mode": {
        const normalized = argStr.toLowerCase();
        if (!normalized || normalized === "status") {
          return {
            handled: true,
            name: "mode",
            data: this._session.mode,
            output: `mode: ${this._session.mode}`,
          };
        }
        let next: "plan" | "yolo";
        if (normalized === "toggle") {
          next = this._session.mode === "plan" ? "yolo" : "plan";
        } else if (normalized === "plan" || normalized === "yolo") {
          next = normalized;
        } else {
          return {
            handled: true,
            name: "mode",
            output: "usage: /mode [plan|yolo|toggle|status]",
          };
        }
        const state = await this.setMode(next);
        return {
          handled: true,
          name: "mode",
          data: state,
          output: `mode: ${state.mode}`,
        };
      }

      case "codemode": {
        const normalized = argStr.toLowerCase();
        if (normalized === "status") {
          return {
            handled: true,
            name: "codemode",
            data: this._session.codeMode,
            output: `codemode: ${describeCodeMode(this._session.codeMode)}`,
          };
        }
        const target = normalized || "toggle";
        if (
          target !== "toggle" &&
          target !== "on" &&
          target !== "off" &&
          target !== "direct" &&
          target !== "hybrid" &&
          target !== "execute"
        ) {
          return {
            handled: true,
            name: "codemode",
            output: `unknown codemode mode: ${argStr} (usage: /codemode [on|off|direct|hybrid|execute|status])`,
          };
        }
        const state = await this.setCodeMode(target);
        return {
          handled: true,
          name: "codemode",
          data: state,
          output: `codemode: ${describeCodeMode(state.codeMode)} — applies next turn`,
        };
      }

      case "bash-only": {
        const current = this._session.bashOnly;
        const normalized = argStr.toLowerCase();
        if (normalized === "status") {
          return {
            handled: true,
            name: "bash-only",
            data: current,
            output: `bash-only: ${current ? "on" : "off"}`,
          };
        }
        let next: boolean;
        if (normalized === "" || normalized === "toggle") next = !current;
        else if (normalized === "on") next = true;
        else if (normalized === "off") next = false;
        else {
          return {
            handled: true,
            name: "bash-only",
            output: "usage: /bash-only [on|off|toggle|status]",
          };
        }
        const state = await this.setBashOnly(next);
        return {
          handled: true,
          name: "bash-only",
          data: state,
          output: `bash-only: ${state.bashOnly ? "on" : "off"} — applies next turn`,
        };
      }

      case "agent": {
        if (!argStr) {
          const agents = await this.listAgents();
          return {
            handled: true,
            name: "agent",
            needsPicker: "agent",
            data: agents,
            output: agents
              .map((a) => `${a.name} - ${a.description}`)
              .join("\n"),
          };
        }
        const lower = argStr.toLowerCase();
        const target =
          lower === "off" || lower === "none" || lower === "clear"
            ? null
            : argStr;
        const state = await this.switchAgent(target);
        return {
          handled: true,
          name: "agent",
          data: state,
          output: state.agent ? `agent: ${state.agent}` : "agent: default",
        };
      }

      // Goals (single-source parser shared with daemon, CLI, and Web)
      case "goal": {
        const parsed = parseGoalCommand(argStr);
        switch (parsed.kind) {
          case "error":
            return { handled: true, name: "goal", output: parsed.message };
          case "status": {
            const goalState = this._session.goal;
            return {
              handled: true,
              name: "goal",
              data: goalState,
              output: formatGoalStatus(goalState, this._session.goalHistory),
            };
          }
          case "history":
            return {
              handled: true,
              name: "goal",
              data: this._session.goalHistory,
              output: formatGoalHistory(this._session.goalHistory),
            };
          case "compose":
            return {
              handled: true,
              name: "goal",
              needsPicker: "goal-compose",
              data: this._session.goal,
            };
          case "set": {
            const res = await this.goal({
              action: "set",
              statement: parsed.statement,
              ...(parsed.criteria ? { criteria: parsed.criteria } : {}),
              ...(parsed.constraints !== undefined
                ? { constraints: parsed.constraints }
                : {}),
              ...(parsed.draft ? { draft: true } : {}),
            });
            return {
              handled: true,
              name: "goal",
              data: res,
              startedTurn: Boolean(res.turnId),
              turnId: res.turnId,
              output: parsed.draft
                ? `goal draft saved: ${parsed.statement} (run /goal start to begin)`
                : `goal set: ${parsed.statement}`,
            };
          }
          case "start": {
            const res = await this.goal({ action: "start" });
            return {
              handled: true,
              name: "goal",
              data: res,
              startedTurn: Boolean(res.turnId),
              turnId: res.turnId,
              output: `goal started: ${res.session.goal?.statement ?? ""}`,
            };
          }
          case "criteria": {
            const res = await this.goal({
              action: "criteria",
              criteria: parsed.criteria,
            });
            const labels = parsed.criteria.map((c) =>
              c.check ? `${c.text} [cmd: ${c.check.command}]` : c.text,
            );
            return {
              handled: true,
              name: "goal",
              data: res,
              output: `success criteria: ${labels.length ? labels.join("; ") : "(none)"}`,
            };
          }
          case "add_criterion": {
            const res = await this.goal({
              action: "add_criterion",
              criterion: parsed.criterion,
            });
            return {
              handled: true,
              name: "goal",
              data: res,
              output: `criterion added: ${parsed.criterion.text}${parsed.criterion.check ? ` [cmd: ${parsed.criterion.check.command}]` : ""}`,
            };
          }
          case "remove_criterion": {
            const res = await this.goal({
              action: "remove_criterion",
              criterionId: parsed.id,
            });
            return {
              handled: true,
              name: "goal",
              data: res,
              output: `criterion removed: ${parsed.id}`,
            };
          }
          case "constraints": {
            const res = await this.goal({
              action: "constraints",
              constraints: parsed.constraints,
            });
            return {
              handled: true,
              name: "goal",
              data: res,
              output: parsed.constraints
                ? `constraints: ${parsed.constraints}`
                : "constraints cleared",
            };
          }
          case "pause": {
            const res = await this.goal({ action: "pause" });
            return {
              handled: true,
              name: "goal",
              data: res,
              output: "goal paused",
            };
          }
          case "resume": {
            const before = this._session.goal;
            const res = await this.goal({ action: "resume" });
            const output =
              before?.status === "paused"
                ? "goal resumed"
                : before?.phase === "needs_attention" ||
                    before?.review?.state === "exhausted"
                  ? "goal review rearmed"
                  : "goal not paused";
            return {
              handled: true,
              name: "goal",
              data: res,
              startedTurn: Boolean(res.turnId),
              turnId: res.turnId,
              output,
            };
          }
          case "verify": {
            const res = await this.goal({ action: "verify" });
            const v = res.verification;
            return {
              handled: true,
              name: "goal",
              data: res,
              output: v
                ? `goal verify: ${v.verdict}${v.summary ? ` — ${v.summary}` : ""}`
                : "goal verification finished",
            };
          }
          case "clear": {
            const res = await this.goal({ action: "clear" });
            return {
              handled: true,
              name: "goal",
              data: res,
              output: "goal cleared",
            };
          }
          case "complete": {
            const res = await this.goal({
              action: "complete",
              ...(parsed.force ? { force: true } : {}),
              ...(parsed.evidence ? { evidence: parsed.evidence } : {}),
            });
            return {
              handled: true,
              name: "goal",
              data: res,
              output: parsed.force
                ? "goal complete (forced, not reviewed)"
                : "goal complete (user-completed, not reviewed)",
            };
          }
        }
      }

      // Session lifecycle
      case "sessions": {
        const scopeAll = argStr.toLowerCase() === "all";
        const sessions = await this.listSessions(
          scopeAll ? {} : { workspace: this._session.workspace },
        );
        return {
          handled: true,
          name: "sessions",
          needsPicker: "sessions",
          data: sessions,
          output: sessions.map((s) => `${s.id} - ${s.title}`).join("\n"),
        };
      }

      case "search": {
        if (!argStr) {
          return {
            handled: true,
            name: "search",
            output: "usage: /search <query>",
          };
        }
        const sessions = await this.searchSessions(argStr);
        return {
          handled: true,
          name: "search",
          data: sessions,
          output: sessions.length
            ? sessions.map((s) => `${s.id} - ${s.title}`).join("\n")
            : "no matching sessions",
        };
      }

      case "new":
      case "clear": {
        const state = await this.newSession();
        return {
          handled: true,
          name: cmd,
          data: state,
          output: `started new session: ${state.id}`,
        };
      }

      case "switch":
      case "resume": {
        if (!argStr) {
          return {
            handled: true,
            name: cmd,
            output: `usage: /${cmd} <session-id>`,
          };
        }
        const state = await this.switchSession(argStr);
        return {
          handled: true,
          name: cmd,
          data: state,
          output: `switched to session: ${state.id}`,
        };
      }

      case "rename": {
        if (!argStr) {
          const s = this._session;
          return {
            handled: true,
            name: "rename",
            data: s.getState(),
            output: `session: ${s.id}\nworkspace: ${s.workspace}\nprovider: ${s.provider}\nmessages: ${s.messages.length}`,
          };
        }
        let title = argStr;
        if (argStr === "rename") {
          return {
            handled: true,
            name: "rename",
            output: "usage: /rename rename <title>",
          };
        }
        if (argStr.startsWith("rename ")) {
          title = argStr.slice("rename".length).trim();
          if (!title) {
            return {
              handled: true,
              name: "rename",
              output: "usage: /rename rename <title>",
            };
          }
        }
        const state = await this.renameSession(title);
        return {
          handled: true,
          name: "rename",
          data: state,
          output: `renamed session: ${state.title}`,
        };
      }

      case "delete": {
        const targetId = argStr || this._session.id;
        const deleted = await this.deleteSession(targetId);
        return {
          handled: true,
          name: "delete",
          data: { id: targetId, deleted },
          output: deleted
            ? `deleted session: ${targetId}`
            : `session not found: ${targetId}`,
        };
      }

      case "cd":
      case "chdir": {
        if (!argStr) {
          return {
            handled: true,
            name: cmd,
            output: "usage: /cd <directory>",
          };
        }
        const state = await this.changeWorkspace(argStr);
        return {
          handled: true,
          name: cmd,
          data: state,
          output: `workspace: ${state.workspace}`,
        };
      }

      case "compact": {
        const res = await this.compact(argStr || undefined);
        return {
          handled: true,
          name: "compact",
          data: res,
          output: res.summary
            ? `compacted: ${res.summary.slice(0, 200)}`
            : "nothing to compact",
        };
      }

      case "usage": {
        const breakdown = await this.usage();
        return {
          handled: true,
          name: "usage",
          data: breakdown,
          output: formatUsageBreakdown(breakdown),
        };
      }

      case "diff": {
        const tokens = argStr.split(/\s+/).filter(Boolean);
        const stat = tokens.includes("--stat");
        const path = tokens.find((t) => !t.startsWith("--"));
        const text = await this.diff({
          ...(stat ? { stat: true } : {}),
          ...(path ? { path } : {}),
        });
        return {
          handled: true,
          name: "diff",
          data: text,
          output: text,
        };
      }

      case "undo": {
        const tokens = argStr.split(/\s+/).filter(Boolean);
        const keepFiles = tokens.includes("--keep-files");
        const res = await this.undo(
          keepFiles ? { keepFiles: true } : undefined,
        );
        return {
          handled: true,
          name: "undo",
          data: res,
          output: res.record
            ? res.record.prompt
              ? `undid turn: ${res.record.prompt}`
              : `undid turn: ${res.record.messageID}`
            : "Nothing to undo",
        };
      }

      case "redo": {
        const res = await this.redo();
        return {
          handled: true,
          name: "redo",
          data: res,
          output: res.record
            ? res.record.prompt
              ? `redid turn: ${res.record.prompt}`
              : `redid turn: ${res.record.messageID}`
            : "Nothing to redo",
        };
      }

      case "btw": {
        if (!argStr) {
          return {
            handled: true,
            name: "btw",
            output: "usage: /btw <question>",
          };
        }
        const text = await this.btw(argStr);
        return {
          handled: true,
          name: "btw",
          data: text,
          output: text,
        };
      }

      case "steer": {
        if (!argStr) {
          return {
            handled: true,
            name: "steer",
            output: "usage: /steer <message>",
          };
        }
        const res = await this.steer(argStr);
        return {
          handled: true,
          name: "steer",
          data: res,
          startedTurn: !res.queued,
          queued: res.queued,
          turnId: res.turnId,
        };
      }

      case "stop": {
        const res = await this.stopTurn();
        return {
          handled: true,
          name: "stop",
          data: res,
          output: res.stopped ? "turn stopped" : "no active turn",
        };
      }

      case "recall": {
        const text = await this.recallQueued(argStr || undefined);
        return {
          handled: true,
          name: "recall",
          data: text,
          output: text ?? "nothing to recall",
        };
      }

      case "export": {
        const tokens = argStr.split(/\s+/).filter(Boolean);
        let format = "md";
        let force = false;
        let redact = true;
        const positional: string[] = [];
        for (let i = 0; i < tokens.length; i++) {
          const token = tokens[i];
          if (token === "--format") {
            format = tokens[++i] ?? format;
          } else if (token.startsWith("--format=")) {
            format = token.slice("--format=".length);
          } else if (token === "--force") {
            force = true;
          } else if (token === "--no-redact") {
            redact = false;
          } else {
            positional.push(token);
          }
        }
        if (!isTranscriptFormat(format)) {
          return {
            handled: true,
            name: "export",
            output: `unsupported export format: ${format} (use md, json, or html)`,
          };
        }
        const outPath = positional[0];
        const res = await this.exportSession({
          format,
          redact,
          force,
          ...(outPath ? { outPath } : {}),
        });
        return {
          handled: true,
          name: "export",
          data: res,
          output: res.writtenPath
            ? `exported session to ${res.writtenPath}`
            : res.filename,
        };
      }

      // Tree flows
      case "tree": {
        const tokens = argStr.split(/\s+/).filter(Boolean);
        const target = tokens.find((token) => !token.startsWith("--"));
        if (!target) {
          const tree = await this.getTree();
          return {
            handled: true,
            name: "tree",
            needsPicker: "tree",
            data: tree,
          };
        }
        const summarize = tokens.includes("--summarize")
          ? true
          : tokens.includes("--no-summary")
            ? false
            : undefined;
        const state = await this.navigateTree(
          target,
          summarize !== undefined ? { summarize } : undefined,
        );
        return {
          handled: true,
          name: "tree",
          data: state,
          output: `navigated to ${target}`,
        };
      }

      case "label": {
        const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(argStr);
        if (!match) {
          return {
            handled: true,
            name: "label",
            output: "usage: /label <entry-id> [label]",
          };
        }
        const entryId = match[1];
        const label = (match[2] ?? "").trim();
        const state = await this.labelEntry(entryId, label);
        return {
          handled: true,
          name: "label",
          data: state,
          output: label
            ? `labeled ${entryId}: ${label}`
            : `cleared label on ${entryId}`,
        };
      }

      case "fork": {
        if (!argStr) {
          const tree = await this.getTree();
          return {
            handled: true,
            name: "fork",
            needsPicker: "fork",
            data: tree,
          };
        }
        const state = await this.forkSession(argStr);
        return {
          handled: true,
          name: "fork",
          data: state,
          output: `forked session: ${state.id}`,
        };
      }

      case "clone": {
        const state = await this.cloneSession();
        return {
          handled: true,
          name: "clone",
          data: state,
          output: `cloned session: ${state.id}`,
        };
      }

      case "approval": {
        const approvals = this._session.approvals;
        return {
          handled: true,
          name: "approval",
          data: approvals,
          output: `approval mode: ${approvals.mode}\ntrusted this session: ${approvals.trusted}`,
        };
      }

      // Extensions, skills, commands, MCP, trust, tools, LSP, subagents, telemetry, doctor
      case "skills": {
        const skills = await this.listSkills();
        return {
          handled: true,
          name: "skills",
          data: skills,
          output:
            skills.length === 0
              ? "no skills available"
              : skills.map((s) => `${s.name} - ${s.description}`).join("\n"),
        };
      }

      case "skill": {
        const [name, ...rest] = argStr.split(/\s+/).filter(Boolean);
        if (!name) {
          return {
            handled: true,
            name: "skill",
            output: "usage: /skill <name> [prompt]",
          };
        }
        const extra = rest.join(" ").trim() || undefined;
        const state = await this.loadSkill(name, extra);
        return {
          handled: true,
          name: "skill",
          data: state,
          startedTurn: Boolean(extra),
          output: `loaded skill: ${name}`,
        };
      }

      case "mcp": {
        if (!argStr) {
          const servers = await this.listMcp();
          return {
            handled: true,
            name: "mcp",
            needsPicker: "mcp",
            data: servers,
            output: formatMcpStatus(servers as McpServerStatus[]),
          };
        }
        const [sub, ...rest] = argStr.split(/\s+/).filter(Boolean);
        const subLower = sub.toLowerCase();
        const serverName = rest.join(" ").trim();
        if (subLower === "status" || subLower === "list") {
          const servers = await this.listMcp();
          return {
            handled: true,
            name: "mcp",
            data: servers,
            output: formatMcpStatus(servers as McpServerStatus[]),
          };
        }
        if (subLower === "reconnect" && serverName) {
          const servers = await this.reconnectMcp(serverName);
          return {
            handled: true,
            name: "mcp",
            data: servers,
            output: formatMcpStatus(servers as McpServerStatus[]),
          };
        }
        if ((subLower === "on" || subLower === "enable") && serverName) {
          const servers = await this.setMcpEnabled(serverName, true);
          return {
            handled: true,
            name: "mcp",
            data: servers,
            output: formatMcpStatus(servers as McpServerStatus[]),
          };
        }
        if ((subLower === "off" || subLower === "disable") && serverName) {
          const servers = await this.setMcpEnabled(serverName, false);
          return {
            handled: true,
            name: "mcp",
            data: servers,
            output: formatMcpStatus(servers as McpServerStatus[]),
          };
        }
        return {
          handled: true,
          name: "mcp",
          output:
            "usage: /mcp [status|reconnect <server>|on <server>|off <server>]",
        };
      }

      case "extensions": {
        const [mode, ...rest] = argStr.split(/\s+/).filter(Boolean);
        const report = await this.extensionsReport();
        if (mode === "doctor") {
          const json = rest.includes("--json");
          return {
            handled: true,
            name: "extensions",
            data: report,
            output: json ? report.doctorJson : report.doctor,
          };
        }
        return {
          handled: true,
          name: "extensions",
          data: report,
          output: report.report,
        };
      }

      case "reload": {
        await this.reloadExtensions();
        return {
          handled: true,
          name: "reload",
          output: "extensions reloaded",
        };
      }

      case "trust": {
        const sub = argStr.toLowerCase();
        if (sub !== "allow" && sub !== "deny" && sub !== "reset") {
          return {
            handled: true,
            name: "trust",
            output: "usage: /trust allow|deny|reset",
          };
        }
        await this.trustWorkspace(sub);
        return {
          handled: true,
          name: "trust",
          data: { decision: sub, trusted: this._session.trusted },
          output: `workspace trust: ${sub}`,
        };
      }

      case "tools": {
        if (!argStr) {
          const snapshot = await this.toolsStatus();
          return {
            handled: true,
            name: "tools",
            needsPicker: "tools",
            data: snapshot,
            output: formatToolInventory({
              entries: snapshot.entries,
              noTools: Boolean(snapshot.noTools),
            }),
          };
        }
        const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(argStr);
        const head = (match?.[1] ?? argStr).toLowerCase();
        const rest = (match?.[2] ?? "").trim();
        if (head === "list") {
          const snapshot = await this.toolsStatus();
          return {
            handled: true,
            name: "tools",
            data: snapshot,
            output: formatToolInventory(
              {
                entries: snapshot.entries,
                noTools: Boolean(snapshot.noTools),
              },
              rest,
            ),
          };
        }
        if (head === "reset") {
          const snapshot = await this.resetTools();
          return {
            handled: true,
            name: "tools",
            data: snapshot,
            output: "tools reset: all tools enabled",
          };
        }
        if (head === "on" || head === "off") {
          if (!rest) {
            return {
              handled: true,
              name: "tools",
              output:
                "usage: /tools [list [query] | off <name> | on <name> | toggle <name> | reset]",
            };
          }
          const enabled = head === "on";
          const snapshot = await this.setToolEnabled(rest, enabled);
          return {
            handled: true,
            name: "tools",
            data: snapshot,
            output: `${rest}: ${enabled ? "on" : "off"} (applies from next turn)`,
          };
        }
        const target = head === "toggle" ? rest : argStr;
        if (!target) {
          return {
            handled: true,
            name: "tools",
            output:
              "usage: /tools [list [query] | off <name> | on <name> | toggle <name> | reset]",
          };
        }
        const toggled = await this.toggleTool(target);
        return {
          handled: true,
          name: "tools",
          data: toggled.snapshot,
          output: `${target}: ${toggled.enabled ? "on" : "off"} (applies from next turn)`,
        };
      }

      case "lsp": {
        const normalized = argStr.toLowerCase();
        const current = await this.lspStatus();
        if (normalized === "status") {
          return {
            handled: true,
            name: "lsp",
            data: { enabled: current },
            output: `LSP: ${current ? "on" : "off"}`,
          };
        }
        let next: boolean;
        if (normalized === "" || normalized === "toggle") next = !current;
        else if (normalized === "on") next = true;
        else if (normalized === "off") next = false;
        else {
          return {
            handled: true,
            name: "lsp",
            output: "usage: /lsp [on|off|toggle|status]",
          };
        }
        if (next === current) {
          return {
            handled: true,
            name: "lsp",
            data: { enabled: next },
            output: `LSP: ${next ? "on" : "off"} (unchanged)`,
          };
        }
        const enabled = await this.setLspEnabled(next);
        return {
          handled: true,
          name: "lsp",
          data: { enabled },
          output: `LSP: ${enabled ? "on" : "off"}`,
        };
      }

      case "subagents": {
        if (!argStr) {
          const views = await this.listSubagents();
          return {
            handled: true,
            name: "subagents",
            needsPicker: "subagents",
            data: views,
            output: views.length
              ? views.map((v) => `${v.id}: ${v.status}`).join("\n")
              : "no subagents",
          };
        }
        const [sub, ...rest] = argStr.split(/\s+/).filter(Boolean);
        const subLower = sub.toLowerCase();
        const target = rest.join(" ").trim();
        if (subLower === "list") {
          const views = await this.listSubagents();
          return {
            handled: true,
            name: "subagents",
            data: views,
            output: views.length
              ? views.map((v) => `${v.id}: ${v.status}`).join("\n")
              : "no subagents",
          };
        }
        if (subLower === "transcript" && target) {
          const transcript = await this.subagentTranscript(target);
          return {
            handled: true,
            name: "subagents",
            data: transcript,
          };
        }
        if (subLower === "stop") {
          if (target) {
            await this.stopSubagent(target);
            return {
              handled: true,
              name: "subagents",
              output: `stopped subagent: ${target}`,
            };
          }
          await this.stopSubagents();
          return {
            handled: true,
            name: "subagents",
            output: "stopped all subagents",
          };
        }
        if (subLower === "stop-all") {
          await this.stopSubagents();
          return {
            handled: true,
            name: "subagents",
            output: "stopped all subagents",
          };
        }
        return {
          handled: true,
          name: "subagents",
          output:
            "usage: /subagents [list|transcript <taskId>|stop [taskId]|stop-all]",
        };
      }

      case "telemetry": {
        const lines = await this.runTelemetry(argStr || "status");
        return {
          handled: true,
          name: "telemetry",
          data: lines,
          output: lines.join("\n"),
        };
      }

      case "doctor": {
        const text = await this.doctor();
        return {
          handled: true,
          name: "doctor",
          data: text,
          output: text,
        };
      }

      default:
        break;
    }

    // Dynamic daemon catalog commands: extension commands, skills, prompt templates.
    const catalog = await this.listCommands();

    const extCommand = catalog.extensionCommands.find(
      (c) => c.name === rawName || c.name.toLowerCase() === cmd,
    );
    if (extCommand) {
      const res = await this.runExtensionCommand(
        extCommand.name,
        argStr || undefined,
      );
      return {
        handled: true,
        name: extCommand.name,
        data: res,
        output: res.output,
      };
    }

    const skill = catalog.skills.find(
      (s) => s.name === rawName || s.name.toLowerCase() === cmd,
    );
    if (skill) {
      const state = await this.loadSkill(skill.name, argStr || undefined);
      return {
        handled: true,
        name: skill.name,
        data: state,
        startedTurn: Boolean(argStr),
        output: `loaded skill: ${skill.name}`,
      };
    }

    const template = catalog.promptTemplates.find(
      (t) => t.name === rawName || t.name.toLowerCase() === cmd,
    );
    if (template) {
      const expanded = expandPromptTemplate(template.content, argStr);
      const res = this.isTurnActive()
        ? await this.steer(expanded)
        : await this.submitInput(expanded);
      return {
        handled: true,
        name: template.name,
        data: res,
        startedTurn: !res.queued,
        queued: res.queued,
        turnId: res.turnId,
      };
    }

    return { handled: false, name: rawName };
  }

  // ---------------------------------------------------------------------------
  // Teardown
  // ---------------------------------------------------------------------------

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this._disposed = true;
    this.streamGen += 1;

    for (const controller of [...this.localTurnControllers]) {
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }
    this.localTurnControllers.clear();

    const handle = this.sseHandle;
    this.sseHandle = null;

    this.disposePromise = (async () => {
      if (handle) {
        handle.close();
        await handle.done.catch(() => {});
      }
      this._runtime.dispose();
      await this.resolved.close();
    })();
    return this.disposePromise;
  }
}

/**
 * Connect the interactive TUI to a local or remote Atom-lite daemon, create or
 * open the initial session, and wire persistent SSE streaming into
 * `RemoteSession` and `RemoteRuntime`.
 */
export async function connectTuiToDaemon(
  options: ConnectTuiToDaemonOptions = {},
): Promise<TuiDaemonBridge> {
  let resolved: ResolvedServer;
  let client: AtomLiteClient;
  let ownedResolved = false;

  if (options.client) {
    client = options.client;
    resolved = options.resolved ?? {
      endpoint: { url: options.client.baseUrl },
      mode: "remote",
      close: async () => {},
    };
  } else {
    resolved =
      options.resolved ??
      (await resolveServer({
        server: options.server,
        standalone: options.standalone,
        autostart: options.autostart ?? true,
        surface: options.surface ?? "cli",
        password: options.password,
        version: options.version,
        stderr: options.stderr,
        fetch: options.fetch,
        deps: options.deps,
        env: options.env,
        onStart: options.onStart,
      }));
    ownedResolved = !options.resolved;
    client = new AtomLiteClient({
      baseUrl: resolved.endpoint.url,
      password: resolved.endpoint.auth?.password ?? options.password,
      fetch: options.fetch,
    });
  }

  const baseBody = buildCreateSessionBody(options);
  const ephemeral = Boolean(options.ephemeral || options.noSession);

  try {
    let initialState: SessionState;
    if (ephemeral) {
      const body: CreateSessionBody = {
        ...baseBody,
        ephemeral: true,
        ...(options.sessionId ? { id: options.sessionId } : {}),
      };
      try {
        initialState = await client.createSession(body);
      } catch (err) {
        rethrowIfSessionLocked(err, body.id);
      }
    } else if (options.sessionId) {
      const body: CreateSessionBody = {
        ...baseBody,
        id: options.sessionId,
      };
      try {
        initialState = await client.createSession(body);
      } catch (err) {
        rethrowIfSessionLocked(err, options.sessionId);
      }
    } else if (options.continueLatest) {
      const existing = await client.listSessions(
        options.workspace ? { workspace: options.workspace } : undefined,
      );
      if (existing.length > 0) {
        const latestId = existing[0].id;
        try {
          initialState = await client.createSession({
            ...baseBody,
            id: latestId,
          });
        } catch (err) {
          rethrowIfSessionLocked(err, latestId);
        }
      } else {
        initialState = await client.createSession(baseBody);
      }
    } else {
      initialState = await client.createSession(baseBody);
    }

    const remoteSession = new RemoteSession(client, initialState);
    try {
      await remoteSession.syncFromServer();
    } catch (err) {
      rethrowIfSessionLocked(err, initialState.id);
    }

    const bridge = new TuiDaemonBridge({
      client,
      resolved,
      session: remoteSession,
      hooks: options,
      reconnectDelayMs: options.reconnectDelayMs,
      subscriberId: options.subscriberId,
      connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      defaultSessionOptions: baseBody,
    });

    await bridge.connectStream();
    return bridge;
  } catch (err) {
    if (ownedResolved) {
      await resolved.close().catch(() => {});
    }
    throw err;
  }
}
