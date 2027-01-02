import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentRuntime } from "../agent/loop.js";
import type { DefaultAgentRegistry } from "../agents/registry.js";
import type { Config } from "../config/schema.js";
import type { ExtensionLoader } from "../extensions/loader.js";
import type { McpManager } from "../mcp/manager.js";
import type { TerminalAttachResult, TerminalInfo } from "../pty/protocol.js";
import type {
  ApprovalContext,
  ApprovalDecision,
} from "../runtime/approvals.js";
import type { BackgroundTaskManager } from "../runtime/background-tasks.js";
import type { QuestionContext } from "../runtime/questions.js";
import type { SubagentTranscriptService } from "../runtime/subagent-transcript.js";
import type { SubagentView } from "../runtime/subagent-view.js";
import type { SubagentTranscript } from "../runtime/subagent-transcript.js";
import type { UndoManager, UndoRecord } from "../runtime/undo.js";
import type {
  PtyHandoffDescriptor,
  ServerInfo,
  ServerStatusKind,
} from "../service/protocol.js";
import type { SessionEvent, SessionSummary } from "../sessions/events.js";
import type { JsonlSessionStore, Session } from "../sessions/store.js";
import type { Skill, SkillRegistry } from "../skills/registry.js";
import type { TelemetryEmitter } from "../telemetry/client.js";
import type { ToolControl } from "../tools/tool-control.js";
import type { ToolDisabledState } from "../tools/user-disabled.js";
import type { Tool } from "../tools/types.js";
import type { ProviderAdapter } from "../providers/types.js";
import type { UsageLedger } from "../usage/ledger.js";
import type { openTerminalProcess } from "../web/terminal-process.js";
import type {
  ApiErrorCode,
  AttachmentInfo,
  AttachmentUploadBody,
  CreateSessionBody,
  DaemonCommandCatalog,
  DaemonEvent,
  DirectoryListing,
  GoalMutationBody,
  ProviderConnectResult,
  SessionExportResponse,
  SessionGetResponse,
  SessionState,
  SessionTreeResponse,
  SessionUndoResponse,
  TurnReplay,
  UsageBreakdownEntry,
  WebAgent,
  WebMcpServer,
  WebModel,
  WebProvider,
  WebSkill,
  WebToolSnapshot,
} from "./protocol.js";

/** Typed HTTP error carrying status code and wire error code. */
export class DaemonHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly action?: string,
  ) {
    super(message);
    this.name = "DaemonHttpError";
  }
}

export interface ServerStatusLike {
  current(): ServerStatusKind;
  ready(): void;
  fail(reason?: string): void;
  beginStopping(): void;
  failureReason?(): string | undefined;
}

export type AuthCredentialKind =
  "basic" | "bearer" | "query" | "header" | "login_cookie" | "session_cookie";

export interface AuthorizedRequest {
  credential: string;
  pageToken: string;
  kind: AuthCredentialKind;
  isSessionToken: boolean;
}

export interface PairingServiceLike {
  issue(): { code: string; expires_in: number };
  consume(code: string): boolean;
}

export interface AuthGuardLike {
  checkHostAndOrigin(
    req: IncomingMessage,
    url: URL,
    options?: { allowNullOrigin?: boolean },
  ): { ok: boolean; corsOrigin?: string; isPreflight?: boolean };
  authorize(req: IncomingMessage, url: URL): AuthorizedRequest | null;
  issueSessionToken(): string;
  sessionCookieHeader(hostHeader: string | undefined, token: string): string;
  addAllowedHost(host: string): void;
  removeAllowedHost(host: string): void;
  addCorsOrigin(origin: string): void;
  removeCorsOrigin(origin: string): void;
}

export interface EventFeedLike {
  attach(
    req: IncomingMessage,
    res: ServerResponse,
    options: { sessionId?: string; types?: string[]; subscriberId?: string },
  ): string;
  publish<T>(type: string, data: T, sessionId?: string): DaemonEvent<T>;
  sendToSubscriber<T>(
    subscriberId: string,
    type: string,
    data: T,
    sessionId?: string,
  ): boolean;
  subscriberCount(sessionId?: string): number;
  onSubscriberClose(listener: (subscriberId: string) => void): () => void;
  closeAll(): void;
}

export interface TurnJournalEntry {
  sessionId: string;
  turnId: string;
  workspace: string;
  startedAt: string;
  attempts: number;
}

export interface TurnJournalStoreLike {
  write(entry: TurnJournalEntry): void;
  read(sessionId: string): TurnJournalEntry | undefined;
  remove(sessionId: string): void;
  list(): TurnJournalEntry[];
}

export interface PromptTemplateEntry {
  name: string;
  description: string;
  content: string;
  source: string;
}

export interface WorkspaceContextLike {
  readonly root: string;
  loadConfig(): { config: Config; warnings: string[] };
  warnings(): string[];
  agents(): DefaultAgentRegistry;
  skills(): Skill[];
  skillRegistry(): SkillRegistry;
  promptTemplates(): PromptTemplateEntry[];
  trusted(): boolean;
  ensureLsp(config: Config): void;
  invalidateCaches(): void;
}

export interface WorkspaceManagerLike {
  get(root: string): WorkspaceContextLike;
  invalidate(root?: string): void;
  allRoots(): string[];
}

export interface SessionRuntimeBundle {
  runtime: AgentRuntime;
  config: Config;
  warnings: string[];
  providerName: string;
  model: string;
  variant: string;
  mode: "plan" | "yolo";
  agent: string | null;
  approvals: ApprovalContext;
  questions: QuestionContext;
  backgroundTasks: BackgroundTaskManager;
  subagentTranscripts: SubagentTranscriptService;
  undoManager: UndoManager;
  extensionLoader: ExtensionLoader;
  disabledTools: ToolDisabledState;
  toolControl: ToolControl;
  currentTools(refresh?: boolean): Tool[];
  toolsSnapshot(): WebToolSnapshot;
  models(): WebModel[];
  refreshModels(): Promise<WebModel[]>;
  switchModel(
    providerName: string,
    modelId: string,
  ): Promise<{
    provider: string;
    model: string;
    variant: string;
    models: WebModel[];
  }>;
  setAgent(
    name: string | null,
  ): Promise<{ agent: string | null; agents: WebAgent[] }>;
  setWorkspace(root: string): void;
  refreshTools(): void;
  dispose(): Promise<void>;
}

export interface CreateSessionRuntimeOptions {
  session: Session;
  workspaceContext: WorkspaceContextLike;
  store: JsonlSessionStore;
  mcpManager: McpManager;
  usageLedger?: UsageLedger;
  telemetry?: TelemetryEmitter;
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
  onExtensionMessageEnd?: (message: import("../types.js").Message) => void;
  onExtensionNotice?: (
    message: string,
    type?: "info" | "warning" | "error",
  ) => void;
  onExtensionUiRequest?: (req: {
    kind: "select" | "confirm" | "input" | "editor";
    title: string;
    message?: string;
    options?: string[];
    placeholder?: string;
    prefill?: string;
  }) => Promise<{ value?: unknown; cancelled?: boolean }>;
  /** Override provider creation in tests (e.g. FakeProvider). */
  providerOverride?: ProviderAdapter;
}

export type CreateSessionRuntimeFn = (
  options: CreateSessionRuntimeOptions,
) => Promise<SessionRuntimeBundle>;

export interface TerminalCreateInput {
  id: string;
  sessionId: string;
  cwd: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
}

export interface TerminalBackendLike {
  readonly persistent: boolean;
  create(input: TerminalCreateInput): Promise<TerminalInfo>;
  list(sessionId?: string): Promise<TerminalInfo[]>;
  get(id: string): Promise<TerminalInfo | undefined>;
  write(
    id: string,
    input: {
      subscriberId: string;
      attachmentId: string;
      data: string;
      cols?: number;
      rows?: number;
    },
  ): Promise<void>;
  resize(
    id: string,
    input: {
      subscriberId: string;
      attachmentId: string;
      cols: number;
      rows: number;
    },
  ): Promise<void>;
  attach(
    id: string,
    input: {
      subscriberId: string;
      attachmentId: string;
      cursor: number;
    },
  ): Promise<TerminalAttachResult>;
  detach(
    id: string,
    input: { subscriberId: string; attachmentId: string },
  ): Promise<void>;
  takeover(
    id: string,
    input: { subscriberId: string; attachmentId: string },
  ): Promise<void>;
  terminate(id: string): Promise<void>;
  detachSubscriber(subscriberId: string): Promise<void>;
  terminateSession(sessionId: string): Promise<void>;
  liveCount(sessionId?: string): number;
  prepareHandoff?(): Promise<PtyHandoffDescriptor | null>;
  shutdownDaemon?(): Promise<void>;
  close(options?: { keepDaemon?: boolean }): Promise<void>;
}

export interface SessionHostLike {
  readonly id: string;
  readonly workspace: string;
  readonly ephemeral: boolean;
  readonly lastActiveAt: number;
  readonly running: boolean;
  readonly hasPendingPrompts: boolean;
  info(): SessionState;
  getWithReplay(): SessionGetResponse;
  replay(): TurnReplay | undefined;
  history(): SessionEvent[];
  tree(): SessionTreeResponse;
  input(body: {
    text: string;
    steer?: boolean;
    allowEmpty?: boolean;
  }): Promise<{
    queued: boolean;
    turnId?: string;
  }>;
  handoffForegroundShells?(): { backgrounded: number; failed: number };
  editLastPrompt(text: string): Promise<SessionState>;
  recall(text?: string): { text: string } | undefined;
  stop(): Promise<{ stopped: boolean }>;
  answerApproval(
    requestId: string,
    decision: ApprovalDecision,
    turnId?: string,
  ): void;
  answerQuestion(
    requestId: string,
    body: { answers?: string[][]; dismiss?: boolean; message?: string },
  ): void;
  answerExtensionUi(
    requestId: string,
    body: { value?: unknown; cancelled?: boolean },
  ): void;
  setModel(provider: string, model: string): Promise<SessionState>;
  setAgent(name: string | null): Promise<SessionState>;
  setMode(mode: "plan" | "yolo"): SessionState;
  setVariant(variant: string): SessionState;
  setCodeMode(mode: "direct" | "hybrid" | "execute"): SessionState;
  setBashOnly(enabled: boolean): SessionState;
  goal(
    body: GoalMutationBody,
  ): Promise<{ session: SessionState; turnId?: string }>;
  compact(
    focus?: string,
  ): Promise<{ session: SessionState; summary?: string | null }>;
  rewritePrompt(draft: string): Promise<{ text: string }>;
  btw(question: string): Promise<{ text: string }>;
  undo(options?: { keepFiles?: boolean }): Promise<SessionUndoResponse>;
  redo(): Promise<SessionUndoResponse>;
  navigateTree(body: {
    entryId: string;
    summarize?: boolean;
    instructions?: string;
  }): Promise<SessionState>;
  label(entryId: string, label: string): Promise<SessionState>;
  fork(entryId: string): Promise<SessionState>;
  clone(): Promise<SessionState>;
  rename(title: string): Promise<SessionState>;
  setWorkspace(path: string): Promise<SessionState>;
  resume(
    from?: string,
  ): Promise<{ session: SessionState; events: SessionEvent[] }>;
  attachFile(body: AttachmentUploadBody): AttachmentInfo;
  removeAttachment(path: string): void;
  loadSkill(name: string, extra?: string): Promise<SessionState>;
  runCommand(name: string, args?: string): Promise<{ output?: string }>;
  diff(options?: { stat?: boolean; path?: string }): Promise<{ text: string }>;
  exportSession(options?: {
    format?: "md" | "json" | "html";
    redact?: boolean;
    force?: boolean;
  }): SessionExportResponse;
  toolsStatus(): WebToolSnapshot;
  setToolEnabled(name: string, enabled: boolean): WebToolSnapshot;
  subagents(): SubagentView[];
  subagentsTranscript(taskId: string): SubagentTranscript | undefined;
  stopSubagent(id: string): void;
  stopSubagents(): void;
  checkTerminalAccess(shell: string): Promise<void>;
  refreshTools(): void;
  reloadExtensions(): Promise<void>;
  models(refresh?: boolean): Promise<WebModel[]>;
  commands(): DaemonCommandCatalog;
  doctor(): Promise<string>;
  resumeInterruptedTurn(journal: TurnJournalEntry): Promise<void>;
  dispose(reason?: "shutdown" | "idle" | "deleted" | "evicted"): Promise<void>;
}

export interface SessionManagerLike {
  list(workspace?: string, query?: string): SessionSummary[];
  create(
    input: CreateSessionBody,
  ): Promise<{ host: SessionHostLike; created: boolean }>;
  open(
    id: string,
    overrides?: Partial<CreateSessionBody>,
  ): Promise<SessionHostLike>;
  get(id: string): SessionHostLike | undefined;
  getOrOpen(id: string): Promise<SessionHostLike>;
  allOpen(): SessionHostLike[];
  delete(id: string): Promise<boolean>;
  sweepIdle(): Promise<number>;
  resumeInterruptedTurns(): Promise<void>;
  refreshAllTools(): void;
  reloadAllExtensions(): Promise<void>;
  disposeAll(reason?: "shutdown" | "idle"): Promise<void>;
}

export type WebSurfaceHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthorizedRequest,
) => Promise<boolean>;

export interface DaemonRouteDeps {
  status: ServerStatusLike;
  auth: AuthGuardLike;
  pairing: PairingServiceLike;
  events: EventFeedLike;
  sessions: SessionManagerLike;
  terminals: TerminalBackendLike;
  workspaces: WorkspaceManagerLike;
  webSurface: WebSurfaceHandler;
  getServerInfo(): ServerInfo;
  defaultWorkspace(): string;
  listModels(workspace?: string, refresh?: boolean): Promise<WebModel[]>;
  listProviders(): WebProvider[];
  connectProvider(id: string, apiKey?: string): Promise<ProviderConnectResult>;
  listAgents(workspace?: string): WebAgent[];
  listSkills(workspace?: string): WebSkill[];
  listCommands(workspace?: string): Promise<DaemonCommandCatalog>;
  listMcp(): WebMcpServer[];
  setMcpEnabled(name: string, enabled: boolean): Promise<WebMcpServer[]>;
  reconnectMcp(name: string): Promise<WebMcpServer[]>;
  listMcpPrompts?(): Array<{
    server: string;
    remoteName: string;
    commandName: string;
    description?: string;
  }>;
  invokeMcpPrompt?(
    server: string,
    name: string,
    args?: string,
  ): Promise<string>;
  extensionsReport(
    workspace?: string,
    format?: string,
  ): Promise<{
    report: string;
    doctor: string;
    doctorJson: string;
  }>;
  reloadExtensions(): Promise<void>;
  trustWorkspace(
    workspace: string,
    decision: "allow" | "deny" | "reset",
  ): Promise<void>;
  doctor(sessionId?: string): Promise<string>;
  browseDirectories(path?: string): DirectoryListing;
  pickWorkspace(): Promise<string | null>;
  usageBreakdown(): UsageBreakdownEntry[];
  runTelemetry(args: string): Promise<string[]>;
  lspStatus(): boolean;
  setLspEnabled(enabled: boolean): Promise<boolean>;
  requestShutdown(): void;
  preparePtyHandoff(): Promise<PtyHandoffDescriptor | null>;
  shutdownPty(): Promise<void>;
}

export interface DaemonOptions {
  hostname?: string;
  port: number;
  password: string;
  workspace?: string;
  mode?: "foreground" | "service" | "stdio";
  cors?: string[];
  allowedHost?: string;
  approvalGraceMs?: number;
  webTheme?: "light" | "dark";
  webThemeName?: string;
  ptyDaemon?: boolean;
  ptyHandoff?: PtyHandoffDescriptor;
  tunnelUrlGetter?: () => string | undefined;
  resumeTurns?: boolean;
  sessionIdleReleaseMs?: number;
  sessionIdleSweepMs?: number;
  eventHeartbeatMs?: number;
  eventQueueCapacity?: number;
  openTerminal?: typeof openTerminalProcess;
  providerOverride?: ProviderAdapter;
  onShutdownRequested?: () => void;
  /** Optional port scan fallback count (used by foreground `serve` / `--serve`). */
  portScanFallback?: number;
}

export interface DaemonHandle {
  url: string;
  port: number;
  hostname: string;
  password: string;
  status: ServerStatusLike;
  auth: AuthGuardLike;
  sessions: SessionManagerLike;
  events: EventFeedLike;
  terminals: TerminalBackendLike;
  serverInfo(): ServerInfo;
  tunnelUrl(): string | undefined;
  setTunnelUrl(url: string | undefined): void;
  close(options?: { keepPtyDaemon?: boolean }): Promise<void>;
}
