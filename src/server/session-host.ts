import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { buildBtwPrompt } from "../agent/btw.js";
import type { AgentEvent } from "../agent/types.js";
import {
  permissionInvocation,
  resolveToolPermission,
} from "../agents/permissions.js";
import type { Config } from "../config/schema.js";
import { formatMcpDoctor } from "../mcp/format.js";
import type { McpManager } from "../mcp/manager.js";
import { rewritePrompt as runPromptRewrite } from "../prompt-rewrite.js";
import { createProvider } from "../providers/factory.js";
import type { ProviderAdapter } from "../providers/types.js";
import {
  checkApproval,
  type ApprovalContext,
  type ApprovalDecision,
  type ApprovalHandler,
  type ApprovalRequest,
} from "../runtime/approvals.js";
import { FrameCoalescer } from "../runtime/frame-coalescer.js";
import type {
  QuestionContext,
  QuestionHandler,
  QuestionOutcome,
  QuestionPrompt,
} from "../runtime/questions.js";
import {
  STREAM_DELTA_EVENT_TYPES,
  type SubagentTranscript,
} from "../runtime/subagent-transcript.js";
import { subagentViews, type SubagentView } from "../runtime/subagent-view.js";
import type { UndoRecord } from "../runtime/undo.js";
import {
  DEFAULT_APPROVAL_GRACE_MS,
  RESUME_PROMPT,
  TURN_REPLAY_MAX_BYTES,
} from "../service/protocol.js";
import {
  ATTACHMENT_SUFFIX,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  appendAttachmentSuffix,
  attachmentDirectory,
  stripAttachmentSuffix,
} from "../sessions/attachments.js";
import { generateBranchSummary } from "../sessions/branch-summary.js";
import {
  contentPartsText,
  nowIso,
  type SessionEvent,
} from "../sessions/events.js";
import { renderTranscript } from "../sessions/export.js";
import { sessionTitleFromEvents } from "../sessions/search.js";
import type { JsonlSessionStore, Session } from "../sessions/store.js";
import type { Message } from "../types.js";
import type { UsageLedger } from "../usage/ledger.js";
import {
  DaemonHttpError,
  type EventFeedLike,
  type SessionHostLike,
  type SessionRuntimeBundle,
  type TurnJournalEntry,
  type TurnJournalStoreLike,
  type WorkspaceContextLike,
  type WorkspaceManagerLike,
} from "./interfaces.js";
import {
  clampVariant,
  legacyEffortVariant,
  type AttachmentInfo,
  type AttachmentUploadBody,
  type DaemonCommandCatalog,
  type GoalMutationBody,
  type GoalMutationResponse,
  type PendingApprovalView,
  type PendingExtensionUiView,
  type PendingQuestionView,
  type SessionExportResponse,
  type SessionGetResponse,
  type SessionState,
  type SessionTreeResponse,
  type SessionUndoResponse,
  type TurnOutcomeKind,
  type TurnReplay,
  type WebModel,
  type WebToolSnapshot,
} from "./protocol.js";

const execFileAsync = promisify(execFile);

const TERMINAL_INVOCATION = "web terminal";

export interface ExtensionUiRequest {
  kind: "select" | "confirm" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}

export interface SessionHostDeps {
  session: Session;
  ephemeral: boolean;
  runtimeBundle: SessionRuntimeBundle;
  workspaceManager: WorkspaceManagerLike;
  eventFeed: EventFeedLike;
  store: JsonlSessionStore;
  turnJournal?: TurnJournalStoreLike;
  resumeTurns?: boolean;
  approvalGraceMs?: number;
  maxReplayBytes?: number;
  mcpManager?: McpManager;
  usageLedger?: UsageLedger;
  createRewriteProvider?: (
    config: Config,
    profile: string,
    model: string,
  ) => ProviderAdapter;
  getProvider?: () => ProviderAdapter | undefined;
  createSessionHostForCopy?: (session: Session) => Promise<SessionHostLike>;
  onTerminalCheck?: (shell: string) => Promise<void> | void;
  onReloadExtensions?: () => Promise<void>;
}

interface PendingApprovalEntry {
  id: string;
  turnId: string;
  request: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
}

interface PendingQuestionEntry {
  id: string;
  turnId: string;
  questions: QuestionPrompt[];
  resolve: (outcome: QuestionOutcome) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface PendingExtensionUiEntry {
  id: string;
  req: ExtensionUiRequest;
  resolve: (response: { value?: unknown; cancelled?: boolean }) => void;
}

interface PendingSubagentEvent {
  taskId: string;
  childSessionId?: string;
  event: AgentEvent;
}

type DisposeReason = "shutdown" | "idle" | "deleted" | "evicted";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function expandWorkspacePath(input: string, base: string): string {
  const trimmed = input.trim();
  if (!trimmed) return resolve(base);
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) {
    return resolve(join(homedir(), trimmed.slice(2)));
  }
  return resolve(base, trimmed);
}

function estimateAgentEventBytes(event: AgentEvent): number {
  if ("text" in event && typeof event.text === "string") {
    return Buffer.byteLength(event.text, "utf8") + 64;
  }
  if ("content" in event && typeof event.content === "string") {
    return Buffer.byteLength(event.content, "utf8") + 64;
  }
  if ("lines" in event && Array.isArray(event.lines)) {
    let bytes = 64;
    for (const line of event.lines) {
      bytes += Buffer.byteLength(String(line), "utf8");
    }
    return bytes;
  }
  return 256;
}

async function execGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

export class SessionHost implements SessionHostLike {
  readonly id: string;
  readonly ephemeral: boolean;

  private readonly deps: SessionHostDeps;
  private readonly session: Session;
  private readonly runtimeBundle: SessionRuntimeBundle;
  private readonly eventFeed: EventFeedLike;
  private readonly turnJournal?: TurnJournalStoreLike;
  private readonly resumeTurns: boolean;
  private readonly approvalGraceMs: number;
  private readonly maxReplayBytes: number;

  private providerName: string;
  private model: string;
  private variant: string;
  private mode: "plan" | "yolo";
  private agent: string | null;

  private _lastActiveAt: number = Date.now();
  private _running = false;
  private _manualCompacting = false;
  private activeTurnId: string | null = null;
  private activeAbort: AbortController | undefined;
  private activeTurnPromise: Promise<void> | undefined;
  private stopRequested = false;

  private disposed = false;
  private disposingReason: DisposeReason | undefined;
  private disposePromise: Promise<void> | undefined;

  private readonly steeringQueue: string[] = [];
  private readonly nextTurnQueue: Array<{ turnId: string; text: string }> = [];
  private readonly pendingAttachments: string[] = [];
  private static readonly MAX_QUEUED_TURNS = 64;

  private turnEvents: AgentEvent[] = [];
  private replayBytes = 0;
  private replayTruncated = false;
  private turnSessionStart = 0;
  private turnInput = "";
  private turnStartedAt = 0;
  private turnOutputTokens = 0;
  private turnModelMs = 0;
  private turnThinkingMs = 0;
  private turnModelCalls = 0;
  private turnPromptTokens = 0;
  private turnCachedInputTokens = 0;

  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly pendingQuestions = new Map<string, PendingQuestionEntry>();
  private readonly pendingExtensionUi = new Map<
    string,
    PendingExtensionUiEntry
  >();
  private readonly activeBtwControllers = new Set<AbortController>();
  private approvalTimer: NodeJS.Timeout | undefined;

  private readonly unsubRuntime: () => void;
  private readonly unsubBackgroundTasks: () => void;
  private readonly unsubTranscripts: () => void;
  private readonly unsubTranscriptEvents: () => void;
  private readonly unsubSubscriberClose: () => void;

  private readonly subagentEventFrame = new FrameCoalescer();
  private readonly pendingSubagentEvents: PendingSubagentEvent[] = [];

  private readonly prevAppendEventDesc: PropertyDescriptor | undefined;
  private readonly prevAppendMessageDesc: PropertyDescriptor | undefined;
  private readonly prevApprovalHandler: ApprovalHandler | undefined;
  private readonly prevApprovalNonInteractive: boolean;
  private readonly prevQuestionHandler: QuestionHandler | undefined;
  private readonly prevQuestionNonInteractive: boolean;

  constructor(deps: SessionHostDeps) {
    this.deps = deps;
    this.session = deps.session;
    this.id = deps.session.id;
    this.ephemeral = deps.ephemeral;
    this.runtimeBundle = deps.runtimeBundle;
    this.eventFeed = deps.eventFeed;
    this.turnJournal = deps.turnJournal;
    this.resumeTurns = deps.resumeTurns ?? Boolean(deps.turnJournal);
    this.approvalGraceMs = Math.max(
      0,
      deps.approvalGraceMs ?? DEFAULT_APPROVAL_GRACE_MS,
    );
    this.maxReplayBytes = deps.maxReplayBytes ?? TURN_REPLAY_MAX_BYTES;

    this.providerName = deps.runtimeBundle.providerName;
    this.model = deps.runtimeBundle.model;
    this.variant = deps.runtimeBundle.variant;
    this.mode = deps.runtimeBundle.mode;
    this.agent = deps.runtimeBundle.agent;

    // Attach our steering queue to the runtime's command inbox so runtime.steer()
    // and background task notices land in a single queue with zero double delivery.
    this.runtime.setSteeringQueue(this.steeringQueue);

    // Subscribe to the multi-subscriber event bus (preserving runtime.events).
    this.unsubRuntime = this.runtime.subscribe((event) =>
      this.handleRuntimeEvent(event),
    );

    // Wrap session.appendEvent and session.appendMessage so durable appends emit SSE session.event.
    this.prevAppendEventDesc = Object.getOwnPropertyDescriptor(
      this.session,
      "appendEvent",
    );
    this.prevAppendMessageDesc = Object.getOwnPropertyDescriptor(
      this.session,
      "appendMessage",
    );
    const origAppendEvent = this.session.appendEvent?.bind(this.session);
    if (origAppendEvent) {
      this.session.appendEvent = (partial: unknown): SessionEvent => {
        const entry = origAppendEvent(partial);
        if (!this.disposed && entry) {
          this.eventFeed.publish(
            "session.event",
            { sessionId: this.id, event: entry },
            this.id,
          );
        }
        return entry;
      };
    }
    const origAppendMessage = this.session.appendMessage.bind(this.session);
    this.session.appendMessage = (message: Message): void => {
      const prevLast = this.session.events[this.session.events.length - 1];
      origAppendMessage(message);
      const nextLast = this.session.events[this.session.events.length - 1];
      if (!this.disposed && nextLast && nextLast !== prevLast) {
        this.eventFeed.publish(
          "session.event",
          { sessionId: this.id, event: nextLast },
          this.id,
        );
      }
    };

    // Subscribe to backgroundTasks & subagentTranscripts updates.
    this.unsubBackgroundTasks = this.runtimeBundle.backgroundTasks.subscribe(
      (views) => {
        if (this.disposed) return;
        this.eventFeed.publish(
          "subagents",
          { sessionId: this.id, subagents: views },
          this.id,
        );
      },
    );
    this.unsubTranscripts = this.runtimeBundle.subagentTranscripts.subscribe(
      (transcript) => {
        if (this.disposed) return;
        this.eventFeed.publish(
          "subagents_transcript",
          { sessionId: this.id, taskId: transcript.taskId, transcript },
          this.id,
        );
      },
    );
    this.unsubTranscriptEvents =
      this.runtimeBundle.subagentTranscripts.subscribeEvents(
        (taskId, childSessionId, event) => {
          if (this.disposed) return;
          if (!STREAM_DELTA_EVENT_TYPES.has(event.type)) {
            this.flushSubagentEvents();
            this.publishSubagentAgentEvent(taskId, childSessionId, event);
            return;
          }
          if (!this.mergeSubagentEvent(taskId, childSessionId, event)) {
            this.pendingSubagentEvents.push({
              taskId,
              childSessionId,
              event,
            });
          }
          this.subagentEventFrame.schedule(() => this.flushSubagentEvents());
        },
      );

    // Install approval and question handlers.
    this.prevApprovalHandler = this.approvals.handler;
    this.prevApprovalNonInteractive = this.approvals.nonInteractive;
    this.approvals.nonInteractive = false;
    this.approvals.handler = (request) => this.handleApprovalRequest(request);

    this.prevQuestionHandler = this.questions.handler;
    this.prevQuestionNonInteractive = this.questions.nonInteractive;
    this.questions.nonInteractive = false;
    this.questions.handler = (request, signal) =>
      this.handleQuestionRequest(request, signal);

    // React to subscriber disconnects for fail-safe approval grace and question cancellation.
    this.unsubSubscriberClose = this.eventFeed.onSubscriberClose(() => {
      this.handleSubscriberClose();
    });
  }

  private get runtime() {
    return this.runtimeBundle.runtime;
  }

  private get approvals(): ApprovalContext {
    return this.runtimeBundle.approvals;
  }

  private get questions(): QuestionContext {
    return this.runtimeBundle.questions;
  }

  private get undoManager() {
    return this.runtimeBundle.undoManager;
  }

  get workspace(): string {
    return this.session.workspace;
  }

  get lastActiveAt(): number {
    return this._lastActiveAt;
  }

  get running(): boolean {
    return this._running;
  }

  get hasPendingPrompts(): boolean {
    return (
      this.pendingApprovals.size > 0 ||
      this.pendingQuestions.size > 0 ||
      this.pendingExtensionUi.size > 0
    );
  }

  /** Update last-active timestamp (e.g. when re-opened by SessionManager). */
  touch(): void {
    this._lastActiveAt = Date.now();
  }

  /** Sync local metadata after restoring an existing session on open. */
  syncFromRuntime(): void {
    this.variant = this.runtime.getVariant();
    this.mode = this.runtime.getMode();
    const persona = this.runtime.getPersona();
    if (persona) this.agent = persona.name;
  }

  private workspaceContext(): WorkspaceContextLike {
    return this.deps.workspaceManager.get(this.workspace);
  }

  private currentProvider(): ProviderAdapter | undefined {
    const provided = this.deps.getProvider?.();
    if (provided) return provided;
    const internal = (this.runtime as unknown as { provider?: ProviderAdapter })
      .provider;
    return internal;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new DaemonHttpError(409, "conflict", "session is disposed");
    }
  }

  private assertNoManualCompaction(): void {
    if (this._manualCompacting) {
      throw new DaemonHttpError(
        409,
        "compaction_running",
        "Wait for context compaction to finish before changing this session.",
      );
    }
  }

  private assertIdle(message: string): void {
    if (this._running) {
      throw new DaemonHttpError(409, "turn_running", message);
    }
    this.assertNoManualCompaction();
  }

  private emitSessionUpdated(): void {
    if (this.disposed && this.disposingReason !== "shutdown") return;
    this.eventFeed.publish(
      "session.updated",
      { session: this.info() },
      this.id,
    );
  }

  private mergeSubagentEvent(
    taskId: string,
    childSessionId: string | undefined,
    event: AgentEvent,
  ): boolean {
    const last =
      this.pendingSubagentEvents[this.pendingSubagentEvents.length - 1];
    if (
      !last ||
      last.taskId !== taskId ||
      last.childSessionId !== childSessionId
    ) {
      return false;
    }
    if (
      event.type === "assistant_delta" &&
      last.event.type === "assistant_delta"
    ) {
      last.event = {
        type: "assistant_delta",
        text: last.event.text + event.text,
      };
      return true;
    }
    if (
      event.type === "thinking_delta" &&
      last.event.type === "thinking_delta"
    ) {
      last.event = {
        type: "thinking_delta",
        text: last.event.text + event.text,
      };
      return true;
    }
    if (
      event.type === "tool_output" &&
      last.event.type === "tool_output" &&
      last.event.toolCallId === event.toolCallId &&
      last.event.name === event.name &&
      last.event.stream === event.stream
    ) {
      last.event = { ...last.event, text: last.event.text + event.text };
      return true;
    }
    if (
      event.type === "tool_diff" &&
      last.event.type === "tool_diff" &&
      last.event.toolCallId === event.toolCallId &&
      last.event.name === event.name
    ) {
      last.event = {
        ...last.event,
        lines: [...last.event.lines, ...event.lines],
      };
      return true;
    }
    return false;
  }

  private flushSubagentEvents(): void {
    this.subagentEventFrame.clear();
    if (this.pendingSubagentEvents.length === 0 || this.disposed) {
      this.pendingSubagentEvents.length = 0;
      return;
    }
    const batch = this.pendingSubagentEvents.splice(0);
    for (const item of batch) {
      this.publishSubagentAgentEvent(
        item.taskId,
        item.childSessionId,
        item.event,
      );
    }
  }

  private publishSubagentAgentEvent(
    taskId: string,
    childSessionId: string | undefined,
    event: AgentEvent,
  ): void {
    const wrapped: AgentEvent = {
      type: "subagent_event",
      taskId,
      ...(childSessionId !== undefined ? { childSessionId } : {}),
      event,
    };
    this.eventFeed.publish(
      "agent.event",
      { sessionId: this.id, event: wrapped },
      this.id,
    );
  }

  private handleRuntimeEvent(event: AgentEvent): void {
    this._lastActiveAt = Date.now();
    if (event.type === "usage") {
      this.turnOutputTokens += event.output ?? 0;
      this.turnModelMs += event.elapsedMs ?? 0;
      this.turnThinkingMs += event.thinkingMs ?? 0;
    } else if (event.type === "turn_timing") {
      this.turnModelCalls += event.timing.modelCalls;
      this.turnPromptTokens += event.timing.inputTokens;
      this.turnCachedInputTokens += event.timing.cachedInputTokens;
    }

    if (this._running) {
      const size = estimateAgentEventBytes(event);
      if (this.replayBytes + size <= this.maxReplayBytes) {
        this.turnEvents.push(event);
        this.replayBytes += size;
      } else {
        this.replayTruncated = true;
      }
    }

    this.eventFeed.publish(
      "agent.event",
      { sessionId: this.id, event },
      this.id,
    );

    if (
      event.type === "background_task_complete" &&
      event.status !== "cancelled" &&
      !this.disposed &&
      !this._running
    ) {
      this.startTurnAsync("Continue with the background task result.");
    }
  }

  // ---------------------------------------------------------------------------
  // Extension UI / Message hooks (called via createRuntime callbacks)
  // ---------------------------------------------------------------------------

  handleExtensionMessageEnd(message: Message): void {
    if (this.disposed) return;
    this.eventFeed.publish(
      "message.end",
      { sessionId: this.id, message },
      this.id,
    );
  }

  handleExtensionNotice(
    message: string,
    type?: "info" | "warning" | "error",
  ): void {
    if (this.disposed) return;
    this.eventFeed.publish(
      "extension.notice",
      { sessionId: this.id, message, ...(type ? { type } : {}) },
      this.id,
    );
  }

  handleExtensionUiRequest(
    req: ExtensionUiRequest,
  ): Promise<{ value?: unknown; cancelled?: boolean }> {
    if (this.disposed || this.eventFeed.subscriberCount(this.id) === 0) {
      return Promise.resolve({ cancelled: true });
    }
    return new Promise((resolvePromise) => {
      const id = randomUUID();
      this.pendingExtensionUi.set(id, {
        id,
        req,
        resolve: resolvePromise,
      });
      this.eventFeed.publish(
        "extension.ui.requested",
        {
          sessionId: this.id,
          id,
          kind: req.kind,
          title: req.title,
          ...(req.message !== undefined ? { message: req.message } : {}),
          ...(req.options !== undefined ? { options: req.options } : {}),
          ...(req.placeholder !== undefined
            ? { placeholder: req.placeholder }
            : {}),
          ...(req.prefill !== undefined ? { prefill: req.prefill } : {}),
        },
        this.id,
      );
      this.emitSessionUpdated();
    });
  }

  // ---------------------------------------------------------------------------
  // Approvals, Questions, Extension UI handling
  // ---------------------------------------------------------------------------

  private handleApprovalRequest(
    request: ApprovalRequest,
  ): Promise<ApprovalDecision> {
    if (this.disposed || this.eventFeed.subscriberCount(this.id) === 0) {
      return Promise.resolve("deny");
    }
    return new Promise<ApprovalDecision>((resolvePromise) => {
      const id = randomUUID();
      const turnId = this.activeTurnId ?? "";
      const cleanRequest: ApprovalRequest = {
        command: request.command,
        cwd: request.cwd,
        timeoutMs: request.timeoutMs,
        sandboxed: request.sandboxed,
        ...(request.tool !== undefined ? { tool: request.tool } : {}),
      };
      this.pendingApprovals.set(id, {
        id,
        turnId,
        request: cleanRequest,
        resolve: resolvePromise,
      });
      this.eventFeed.publish(
        "approval.requested",
        { sessionId: this.id, id, turnId, request: cleanRequest },
        this.id,
      );
      this.emitSessionUpdated();
    });
  }

  private handleQuestionRequest(
    request: { questions: QuestionPrompt[] },
    signal?: AbortSignal,
  ): Promise<QuestionOutcome> {
    if (this.disposed || this.eventFeed.subscriberCount(this.id) === 0) {
      return Promise.resolve({
        status: "cancelled",
        message: "No client is connected to answer questions.",
      });
    }
    if (signal?.aborted) {
      return Promise.resolve({ status: "cancelled" });
    }
    return new Promise<QuestionOutcome>((resolvePromise) => {
      const id = randomUUID();
      const turnId = this.activeTurnId ?? "";
      const entry: PendingQuestionEntry = {
        id,
        turnId,
        questions: request.questions,
        resolve: resolvePromise,
        signal,
      };
      const onAbort = () => {
        const outcome: QuestionOutcome = { status: "cancelled" };
        if (!this.settleQuestion(id, outcome)) return;
        this.eventFeed.publish(
          "question.resolved",
          { sessionId: this.id, id, outcome },
          this.id,
        );
        this.emitSessionUpdated();
      };
      entry.onAbort = onAbort;
      this.pendingQuestions.set(id, entry);
      signal?.addEventListener("abort", onAbort, { once: true });

      this.eventFeed.publish(
        "question.requested",
        { sessionId: this.id, id, turnId, questions: request.questions },
        this.id,
      );
      this.emitSessionUpdated();
    });
  }

  private settleQuestion(id: string, outcome: QuestionOutcome): boolean {
    const pending = this.pendingQuestions.get(id);
    if (!pending) return false;
    this.pendingQuestions.delete(id);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
    pending.resolve(outcome);
    return true;
  }

  private scheduleApprovalFailSafe(): void {
    if (this.approvalTimer) return;
    this.approvalTimer = setTimeout(() => {
      this.approvalTimer = undefined;
      if (this.eventFeed.subscriberCount(this.id) === 0) {
        this.denyPendingApprovals();
      }
    }, this.approvalGraceMs);
    this.approvalTimer.unref?.();
  }

  private cancelApprovalFailSafe(): void {
    if (!this.approvalTimer) return;
    clearTimeout(this.approvalTimer);
    this.approvalTimer = undefined;
  }

  private denyPendingApprovals(): void {
    this.cancelApprovalFailSafe();
    if (this.pendingApprovals.size === 0) return;
    const entries = [...this.pendingApprovals.values()];
    this.pendingApprovals.clear();
    for (const pending of entries) {
      pending.resolve("deny");
      this.eventFeed.publish(
        "approval.resolved",
        { sessionId: this.id, id: pending.id, decision: "deny" },
        this.id,
      );
    }
    this.emitSessionUpdated();
  }

  private cancelPendingQuestions(message?: string): void {
    if (this.pendingQuestions.size === 0) return;
    const ids = [...this.pendingQuestions.keys()];
    for (const id of ids) {
      const outcome: QuestionOutcome = {
        status: "cancelled",
        ...(message !== undefined ? { message } : {}),
      };
      if (this.settleQuestion(id, outcome)) {
        this.eventFeed.publish(
          "question.resolved",
          { sessionId: this.id, id, outcome },
          this.id,
        );
      }
    }
    this.emitSessionUpdated();
  }

  private cancelPendingExtensionUi(): void {
    if (this.pendingExtensionUi.size === 0) return;
    const entries = [...this.pendingExtensionUi.values()];
    this.pendingExtensionUi.clear();
    for (const entry of entries) {
      entry.resolve({ cancelled: true });
      this.eventFeed.publish(
        "extension.ui.resolved",
        { sessionId: this.id, id: entry.id },
        this.id,
      );
    }
    this.emitSessionUpdated();
  }

  private handleSubscriberClose(): void {
    if (this.disposed) return;
    if (this.eventFeed.subscriberCount(this.id) > 0) return;
    if (this.pendingQuestions.size > 0) {
      this.cancelPendingQuestions(
        "No client is connected to answer questions.",
      );
    }
    if (this.pendingExtensionUi.size > 0) {
      this.cancelPendingExtensionUi();
    }
    if (this.pendingApprovals.size > 0) {
      this.scheduleApprovalFailSafe();
    }
  }

  answerApproval(
    requestId: string,
    decision: ApprovalDecision,
    turnId?: string,
  ): void {
    this._lastActiveAt = Date.now();
    if (
      decision !== "approve" &&
      decision !== "deny" &&
      decision !== "trust-session"
    ) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `invalid approval decision: ${String(decision)}`,
      );
    }
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) {
      throw new DaemonHttpError(
        404,
        "not_found",
        `unknown approval request: ${requestId}`,
      );
    }
    if (turnId !== undefined && turnId !== pending.turnId) {
      throw new DaemonHttpError(
        409,
        "conflict",
        "approval does not match the waiting turn",
      );
    }
    this.pendingApprovals.delete(requestId);
    if (this.pendingApprovals.size === 0) {
      this.cancelApprovalFailSafe();
    }
    if (decision === "trust-session") {
      this.approvals.trustSession();
    }
    pending.resolve(decision);
    this.eventFeed.publish(
      "approval.resolved",
      { sessionId: this.id, id: requestId, decision },
      this.id,
    );
    this.emitSessionUpdated();
  }

  answerQuestion(
    requestId: string,
    body: { answers?: string[][]; dismiss?: boolean; message?: string },
  ): void {
    this._lastActiveAt = Date.now();
    const pending = this.pendingQuestions.get(requestId);
    if (!pending) {
      throw new DaemonHttpError(
        404,
        "not_found",
        `unknown question request: ${requestId}`,
      );
    }
    let outcome: QuestionOutcome;
    if (body.dismiss === true) {
      outcome = {
        status: "cancelled",
        ...(body.message !== undefined ? { message: body.message } : {}),
      };
    } else {
      const rawAnswers = Array.isArray(body.answers) ? body.answers : [];
      const answers = pending.questions.map((_, index) => {
        const raw = rawAnswers[index];
        if (!Array.isArray(raw)) return [];
        return raw
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim().slice(0, 4000))
          .filter(Boolean);
      });
      outcome = { status: "answered", answers };
    }
    this.settleQuestion(requestId, outcome);
    this.eventFeed.publish(
      "question.resolved",
      { sessionId: this.id, id: requestId, outcome },
      this.id,
    );
    this.emitSessionUpdated();
  }

  answerExtensionUi(
    requestId: string,
    body: { value?: unknown; cancelled?: boolean },
  ): void {
    this._lastActiveAt = Date.now();
    const pending = this.pendingExtensionUi.get(requestId);
    if (!pending) {
      throw new DaemonHttpError(
        404,
        "not_found",
        `unknown extension ui request: ${requestId}`,
      );
    }
    this.pendingExtensionUi.delete(requestId);
    pending.resolve({
      ...(body.value !== undefined ? { value: body.value } : {}),
      ...(body.cancelled !== undefined ? { cancelled: body.cancelled } : {}),
    });
    this.eventFeed.publish(
      "extension.ui.resolved",
      { sessionId: this.id, id: requestId },
      this.id,
    );
    this.emitSessionUpdated();
  }

  // ---------------------------------------------------------------------------
  // Read APIs
  // ---------------------------------------------------------------------------

  private pendingApprovalViews(): PendingApprovalView[] {
    return [...this.pendingApprovals.values()].map((entry) => ({
      id: entry.id,
      turnId: entry.turnId,
      request: entry.request,
    }));
  }

  private pendingQuestionViews(): PendingQuestionView[] {
    return [...this.pendingQuestions.values()].map((entry) => ({
      id: entry.id,
      turnId: entry.turnId,
      questions: entry.questions,
    }));
  }

  private pendingExtensionUiViews(): PendingExtensionUiView[] {
    return [...this.pendingExtensionUi.values()].map((entry) => ({
      id: entry.id,
      kind: entry.req.kind,
      title: entry.req.title,
      ...(entry.req.message !== undefined
        ? { message: entry.req.message }
        : {}),
      ...(entry.req.options !== undefined
        ? { options: entry.req.options }
        : {}),
      ...(entry.req.placeholder !== undefined
        ? { placeholder: entry.req.placeholder }
        : {}),
      ...(entry.req.prefill !== undefined
        ? { prefill: entry.req.prefill }
        : {}),
    }));
  }

  private collectTurnPrompts(): string[] {
    const prompts: string[] = [];
    for (const event of this.session.events.slice(this.turnSessionStart)) {
      if (event.type !== "user_message") continue;
      const message = event.message as { content?: unknown } | undefined;
      const text = contentPartsText(message?.content ?? event.content);
      if (text) prompts.push(text);
    }
    if (prompts.length === 0 && this.turnInput) {
      prompts.push(this.turnInput);
    }
    return [...prompts, ...this.steeringQueue];
  }

  info(): SessionState {
    let trusted = false;
    try {
      trusted = this.workspaceContext().trusted();
    } catch {
      trusted = false;
    }
    const createdAt =
      this.session.header?.createdAt ?? this.session.events[0]?.timestamp;
    const updatedAt =
      this.session.events[this.session.events.length - 1]?.timestamp ??
      createdAt;
    return {
      id: this.id,
      workspace: this.workspace,
      title: sessionTitleFromEvents(this.session.events),
      provider: this.providerName,
      model: this.model,
      variant: this.variant,
      mode: this.mode,
      agent: this.agent,
      codeMode: this.runtime.codeModeSurface(),
      bashOnly: this.runtime.getBashOnly(),
      approvals: {
        mode: this.approvals.mode,
        trusted: this.approvals.isTrusted(),
      },
      trusted,
      running: this._running,
      compacting: this._manualCompacting,
      turnId: this.activeTurnId,
      phase: this.runtime.getTurnState().phase,
      goal: this.runtime.getGoal(),
      goalHistory: this.runtime.getGoalHistory(),
      context: this.runtime.getContextUsage(),
      contextDetails: this.runtime.getContextDetails(),
      usage: this.runtime.getCumulativeUsage(),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      pending: {
        approvals: this.pendingApprovalViews(),
        questions: this.pendingQuestionViews(),
        extensionUi: this.pendingExtensionUiViews(),
      },
    };
  }

  replay(): TurnReplay | undefined {
    if (!this._running || !this.activeTurnId) return undefined;
    return {
      turnId: this.activeTurnId,
      prompts: this.collectTurnPrompts(),
      events: [...this.turnEvents],
      truncated: this.replayTruncated,
    };
  }

  getWithReplay(): SessionGetResponse {
    const replay = this.replay();
    return replay ? { session: this.info(), replay } : { session: this.info() };
  }

  history(): SessionEvent[] {
    return [...this.session.events];
  }

  tree(): SessionTreeResponse {
    return {
      entries: this.session.getEntries(),
      tree: this.session.getTree(),
      leafId: this.session.getLeafId(),
    };
  }

  // ---------------------------------------------------------------------------
  // Turn Lifecycle
  // ---------------------------------------------------------------------------

  async input(body: {
    text: string;
    steer?: boolean;
    allowEmpty?: boolean;
  }): Promise<{ queued: boolean; turnId?: string }> {
    this.assertNotDisposed();
    const trimmed = typeof body.text === "string" ? body.text.trim() : "";
    // Queue input while a manual compaction owns the session. Other
    // configuration mutations and overlapping compactions are rejected.
    if (!trimmed && !body.allowEmpty) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "text must not be empty",
      );
    }
    const displayText = trimmed || " ";
    this._lastActiveAt = Date.now();

    // Emit input.accepted FIRST with the trimmed user text (no attachment suffix).
    this.eventFeed.publish(
      "input.accepted",
      { sessionId: this.id, text: displayText },
      this.id,
    );

    const attachments = this.pendingAttachments.splice(0);
    const effectiveText = appendAttachmentSuffix(displayText, attachments);

    if (!this._running && !this._manualCompacting) {
      const turnId = this.startTurnAsync(effectiveText);
      return { queued: false, turnId };
    }

    const steer = Boolean(body.steer) && !this._manualCompacting;
    let queuedTurnId: string | undefined;
    if (steer) {
      // runtime.steer() writes into the attached this.steeringQueue when real
      // AgentRuntime is used. Guard against mock runtimes whose steer() is a
      // no-op so recall/leftover draining still works without double delivery.
      const beforeLen = this.steeringQueue.length;
      this.runtime.steer(effectiveText, "user");
      if (this.steeringQueue.length === beforeLen) {
        this.steeringQueue.push(effectiveText);
      }
    } else {
      if (this.nextTurnQueue.length >= SessionHost.MAX_QUEUED_TURNS) {
        throw new DaemonHttpError(
          409,
          "conflict",
          "too many queued inputs for this session",
        );
      }
      queuedTurnId = randomUUID();
      this.nextTurnQueue.push({ turnId: queuedTurnId, text: effectiveText });
    }

    this.eventFeed.publish(
      "input.queued",
      {
        sessionId: this.id,
        text: trimmed,
        steer,
        ...(queuedTurnId ? { turnId: queuedTurnId } : {}),
      },
      this.id,
    );
    return queuedTurnId
      ? { queued: true, turnId: queuedTurnId }
      : { queued: true };
  }

  private startTurnAsync(
    promptText: string,
    opts?: {
      turnId?: string;
      resumed?: boolean;
      startedAt?: string;
      attempts?: number;
    },
  ): string {
    this.assertIdle("cannot start a turn while the session is busy");
    const turnId = opts?.turnId ?? randomUUID();
    const abortController = new AbortController();
    this._running = true;
    this.activeTurnId = turnId;
    this.activeAbort = abortController;
    this.stopRequested = false;

    const promise = this.executeTurn(turnId, promptText, abortController, opts);
    this.activeTurnPromise = promise;
    void promise.finally(() => {
      if (this.activeTurnPromise === promise) {
        this.activeTurnPromise = undefined;
      }
    });
    return turnId;
  }

  private appendDurableBookkeeping(event: Partial<SessionEvent>): void {
    if (typeof this.session.appendDurableEvent === "function") {
      this.session.appendDurableEvent(event);
    } else {
      this.session.appendEvent?.(event);
    }
  }

  private async flushSessionSafe(): Promise<void> {
    if (typeof this.session.flush !== "function") return;
    try {
      await this.session.flush();
    } catch (err) {
      this.eventFeed.publish(
        "error",
        {
          sessionId: this.id,
          message: `session flush failed: ${errorText(err)}`,
        },
        this.id,
      );
    }
  }

  private async executeTurn(
    turnId: string,
    promptText: string,
    abortController: AbortController,
    opts?: {
      resumed?: boolean;
      startedAt?: string;
      attempts?: number;
    },
  ): Promise<void> {
    this.turnEvents = [];
    this.replayBytes = 0;
    this.replayTruncated = false;
    this.turnStartedAt = Date.now();
    this.turnOutputTokens = 0;
    this.turnModelMs = 0;
    this.turnThinkingMs = 0;
    this.turnModelCalls = 0;
    this.turnPromptTokens = 0;
    this.turnCachedInputTokens = 0;
    this.turnSessionStart = this.session.events.length;
    this.turnInput = promptText;

    const messageCountBefore = this.session.messages.length;
    let beforeSnapshot: string | undefined;
    try {
      beforeSnapshot = await this.undoManager.captureBefore(this.session);
    } catch {
      // Best effort: missing snapshot disables file restore but allows turn execution.
    }

    const startedAtIso = nowIso();
    this.appendDurableBookkeeping({
      type: "turn_started",
      turnId,
      timestamp: startedAtIso,
    });
    await this.flushSessionSafe();

    if (this.resumeTurns && !this.ephemeral && this.turnJournal) {
      this.turnJournal.write({
        sessionId: this.id,
        turnId,
        workspace: this.workspace,
        startedAt: opts?.startedAt ?? startedAtIso,
        attempts: opts?.attempts ?? 0,
      });
    }

    this.eventFeed.publish(
      "turn.started",
      {
        sessionId: this.id,
        turnId,
        input: promptText,
        ...(opts?.resumed ? { resumed: true } : {}),
      },
      this.id,
    );
    this.emitSessionUpdated();

    let outcome: TurnOutcomeKind = "completed";
    let turnError: string | undefined;
    let finalResult: string | undefined;
    let nextPrompt: string | undefined = promptText;

    try {
      while (nextPrompt !== undefined) {
        if (abortController.signal.aborted) {
          throw new Error("USER_CANCELLED");
        }
        finalResult = await this.runtime.runAgentTurn(
          nextPrompt,
          this.session,
          abortController.signal,
        );
        if (
          abortController.signal.aborted ||
          this.stopRequested ||
          this.disposed
        ) {
          break;
        }
        // Drain any steering message that arrived after the runtime's last
        // mid-turn drain so it executes before this turn completes.
        nextPrompt = this.steeringQueue.shift();
      }
      if (this.disposingReason === "shutdown") {
        outcome = "interrupted";
      } else if (this.stopRequested || abortController.signal.aborted) {
        outcome = "aborted";
      }
    } catch (err) {
      this.steeringQueue.length = 0;
      if (this.disposingReason === "shutdown") {
        outcome = "interrupted";
      } else if (
        this.stopRequested ||
        abortController.signal.aborted ||
        (err instanceof Error && err.message === "USER_CANCELLED")
      ) {
        outcome = "aborted";
      } else {
        outcome = "error";
        turnError = errorText(err);
        this.eventFeed.publish(
          "error",
          { sessionId: this.id, message: turnError },
          this.id,
        );
      }
    }

    if (
      outcome === "completed" ||
      this.session.messages.length > messageCountBefore
    ) {
      try {
        await this.undoManager.commitTurn(this.session, {
          before: beforeSnapshot,
          messageCountBefore,
          messageCountAfter: this.session.messages.length,
          prompt: promptText,
        });
      } catch {
        // Best effort, matching TUI/web behavior.
      }
    }

    if (outcome !== "interrupted") {
      this.turnJournal?.remove(this.id);
    }

    this.appendDurableBookkeeping({
      type: "turn_completed",
      turnId,
      outcome,
      ...(turnError !== undefined ? { error: turnError } : {}),
      timestamp: nowIso(),
    });
    await this.flushSessionSafe();

    const elapsedMs =
      this.turnStartedAt > 0 ? Date.now() - this.turnStartedAt : undefined;
    const outputTokens = this.turnOutputTokens;
    const modelMs = this.turnModelMs;
    const thinkingMs = this.turnThinkingMs;
    const modelCalls = this.turnModelCalls;
    const promptTokens = this.turnPromptTokens;
    const cachedInputTokens = this.turnCachedInputTokens;

    this._running = false;
    this.activeTurnId = null;
    this.activeAbort = undefined;
    this.stopRequested = false;
    this.turnStartedAt = 0;
    this.turnOutputTokens = 0;
    this.turnModelMs = 0;
    this.turnThinkingMs = 0;
    this.turnModelCalls = 0;
    this.turnPromptTokens = 0;
    this.turnCachedInputTokens = 0;
    this.turnEvents = [];
    this.replayBytes = 0;
    this.replayTruncated = false;
    this.turnSessionStart = 0;
    this.turnInput = "";
    this._lastActiveAt = Date.now();

    this.eventFeed.publish(
      "turn.completed",
      {
        sessionId: this.id,
        turnId,
        outcome,
        ...(turnError !== undefined ? { error: turnError } : {}),
        ...(finalResult !== undefined ? { result: finalResult } : {}),
        elapsedMs,
        outputTokens,
        modelMs,
        thinkingMs,
        modelCalls,
        promptTokens,
        cachedInputTokens,
      },
      this.id,
    );
    this.emitSessionUpdated();

    if (!this.disposed && outcome !== "aborted" && outcome !== "interrupted") {
      const nextSteer = this.steeringQueue.shift();
      if (nextSteer !== undefined) {
        this.startTurnAsync(nextSteer);
      } else {
        const nextQueued = this.nextTurnQueue.shift();
        if (nextQueued !== undefined) {
          this.startTurnAsync(nextQueued.text, { turnId: nextQueued.turnId });
        }
      }
    }
  }

  async editLastPrompt(text: string): Promise<SessionState> {
    this.assertNotDisposed();
    this.assertNoManualCompaction();
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "edited prompt must not be empty",
      );
    }
    this.assertIdle("cannot edit the last prompt while a turn is running");
    this._lastActiveAt = Date.now();

    let record: UndoRecord | undefined;
    try {
      record = await this.undoManager.undo(this.session);
    } catch {
      throw new DaemonHttpError(
        409,
        "conflict",
        "the last turn cannot be rewound",
      );
    }
    if (!record) {
      throw new DaemonHttpError(
        409,
        "conflict",
        "the last turn cannot be rewound",
      );
    }
    await this.session.truncateToMessageCount?.(record.messageCountBefore);
    this.undoManager.clearRedo(this.session);
    await this.flushSessionSafe();
    this.emitSessionUpdated();

    // Editing the last prompt does not consume pending staged attachments.
    const stashed = this.pendingAttachments.splice(0);
    try {
      await this.input({ text: trimmed });
    } finally {
      if (stashed.length > 0) {
        this.pendingAttachments.unshift(...stashed);
      }
    }
    return this.info();
  }

  recall(text?: string): { text: string } | undefined {
    this._lastActiveAt = Date.now();
    const matches = (entry: string): boolean =>
      !text ||
      entry === text ||
      entry.startsWith(`${text}${ATTACHMENT_SUFFIX}`);

    const popNextTurn = (): string | undefined => {
      for (let i = this.nextTurnQueue.length - 1; i >= 0; i--) {
        if (matches(this.nextTurnQueue[i].text)) {
          return this.nextTurnQueue.splice(i, 1)[0].text;
        }
      }
      return undefined;
    };

    const popSteering = (): string | undefined => {
      for (let i = this.steeringQueue.length - 1; i >= 0; i--) {
        if (matches(this.steeringQueue[i])) {
          return this.steeringQueue.splice(i, 1)[0];
        }
      }
      return undefined;
    };

    const entry = popNextTurn() ?? popSteering();
    if (entry === undefined) {
      this.eventFeed.publish(
        "input.recall_failed",
        { sessionId: this.id, ...(text !== undefined ? { text } : {}) },
        this.id,
      );
      return undefined;
    }

    const plain = stripAttachmentSuffix(entry);
    this.eventFeed.publish(
      "input.recalled",
      { sessionId: this.id, text: plain },
      this.id,
    );
    return { text: plain };
  }

  async stop(): Promise<{ stopped: boolean }> {
    this._lastActiveAt = Date.now();
    if (!this._running || !this.activeAbort) {
      return { stopped: false };
    }
    const alreadyStopping = this.stopRequested;
    this.stopRequested = true;
    const turnId = this.activeTurnId ?? "";
    if (!alreadyStopping) {
      this.eventFeed.publish(
        "turn.stopping",
        { sessionId: this.id, turnId },
        this.id,
      );
    }
    this.steeringQueue.length = 0;
    this.nextTurnQueue.length = 0;
    this.denyPendingApprovals();
    this.cancelPendingQuestions();
    this.cancelPendingExtensionUi();
    this.activeAbort.abort();
    const pending = this.activeTurnPromise;
    if (pending) {
      await pending;
    }
    return { stopped: true };
  }

  handoffForegroundShells(): { backgrounded: number; failed: number } {
    this.assertNotDisposed();
    this._lastActiveAt = Date.now();
    return this.runtimeBundle.backgroundTasks.handoffForegroundShells();
  }

  // ---------------------------------------------------------------------------
  // Runtime & Session Controls
  // ---------------------------------------------------------------------------

  async setModel(provider: string, model: string): Promise<SessionState> {
    this.assertNotDisposed();
    this.assertIdle("cannot switch model while a turn is running");
    const cleanProvider = provider.trim();
    const cleanModel = model.trim();
    if (!cleanProvider || !cleanModel) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "provider and model are required",
      );
    }
    this._lastActiveAt = Date.now();
    let switched: {
      provider: string;
      model: string;
      variant: string;
      models: WebModel[];
    };
    try {
      switched = await this.runtimeBundle.switchModel(
        cleanProvider,
        cleanModel,
      );
    } catch (err) {
      if (err instanceof DaemonHttpError) throw err;
      throw new DaemonHttpError(400, "invalid_request", errorText(err));
    }
    this.providerName = switched.provider;
    this.model = switched.model;
    this.variant = switched.variant;
    const lastEv = this.session.events[this.session.events.length - 1] as
      { type?: string; provider?: string; model?: string } | undefined;
    if (!(
      lastEv?.type === "model_switched" &&
      lastEv.provider === this.providerName &&
      lastEv.model === this.model
    )) {
      this.session.appendEvent?.({
        type: "model_switched",
        provider: this.providerName,
        model: this.model,
        variant: this.variant,
      });
    }
    await this.flushSessionSafe();
    this.emitSessionUpdated();
    return this.info();
  }

  async setAgent(name: string | null): Promise<SessionState> {
    this.assertNotDisposed();
    this.assertIdle("cannot switch agent while a turn is running");
    this._lastActiveAt = Date.now();
    let result: { agent: string | null };
    try {
      result = await this.runtimeBundle.setAgent(name);
    } catch (err) {
      if (err instanceof DaemonHttpError) throw err;
      throw new DaemonHttpError(400, "invalid_request", errorText(err));
    }
    this.agent = result.agent;
    this.emitSessionUpdated();
    return this.info();
  }

  setMode(mode: "plan" | "yolo"): SessionState {
    this.assertNotDisposed();
    this.assertIdle("cannot switch mode while a turn is running");
    if (mode !== "plan" && mode !== "yolo") {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `invalid mode: ${String(mode)}`,
      );
    }
    this._lastActiveAt = Date.now();
    this.runtime.setMode(mode);
    this.mode = mode;
    this.emitSessionUpdated();
    return this.info();
  }

  setVariant(variant: string): SessionState {
    this.assertNotDisposed();
    this.assertIdle("cannot change variants while a turn is running");
    this._lastActiveAt = Date.now();
    const trimmed = variant.trim().slice(0, 32);
    const normalized = legacyEffortVariant(trimmed);
    const currentModel = this.runtimeBundle
      .models()
      .find((m) => m.provider === this.providerName && m.model === this.model);
    const next = clampVariant(currentModel, normalized);
    if (next === undefined) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `unknown variant: ${trimmed}`,
      );
    }
    this.runtime.setVariant(next);
    this.variant = next;
    this.session.appendEvent?.({
      type: "variant_selected",
      provider: this.providerName,
      model: this.model,
      variant: next,
    });
    this.emitSessionUpdated();
    return this.info();
  }

  setCodeMode(mode: "direct" | "hybrid" | "execute"): SessionState {
    this.assertNotDisposed();
    this.assertIdle("cannot change codemode while a turn is running");
    if (mode !== "direct" && mode !== "hybrid" && mode !== "execute") {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `invalid codemode: ${String(mode)}`,
      );
    }
    this._lastActiveAt = Date.now();
    this.runtime.setCodeModeMode(mode);
    this.emitSessionUpdated();
    return this.info();
  }

  setBashOnly(enabled: boolean): SessionState {
    this.assertNotDisposed();
    this.assertIdle("cannot change bash-only while a turn is running");
    this._lastActiveAt = Date.now();
    this.runtime.setBashOnly(Boolean(enabled));
    this.emitSessionUpdated();
    return this.info();
  }

  async goal(body: GoalMutationBody): Promise<GoalMutationResponse> {
    this.assertNotDisposed();
    this._lastActiveAt = Date.now();

    switch (body.action) {
      case "set": {
        this.assertIdle("cannot update goal while a turn is running");
        const statement = (body.statement ?? "").trim();
        if (!statement) {
          throw new DaemonHttpError(
            400,
            "invalid_request",
            "goal statement must not be empty",
          );
        }
        this.runtime.setGoal(statement, this.session, {
          ...(body.criteria !== undefined ? { criteria: body.criteria } : {}),
          ...(body.constraints !== undefined
            ? { constraints: body.constraints }
            : {}),
          ...(body.draft ? { draft: true } : {}),
        });
        await this.flushSessionSafe();
        this.emitSessionUpdated();
        let turnId: string | undefined;
        if (!body.draft && body.autoStart !== false && !this._running) {
          const started = await this.input({ text: statement });
          turnId = started.turnId;
        }
        return { session: this.info(), ...(turnId ? { turnId } : {}) };
      }
      case "start": {
        this.assertIdle("cannot start draft goal while a turn is running");
        const res = this.runtime.startGoal(this.session);
        if (!res.ok || !res.goal) {
          throw new DaemonHttpError(
            400,
            "invalid_request",
            res.error ?? "cannot start goal",
          );
        }
        await this.flushSessionSafe();
        this.emitSessionUpdated();
        let turnId: string | undefined;
        if (!this._running && res.goal.statement) {
          const started = await this.input({ text: res.goal.statement });
          turnId = started.turnId;
        }
        return { session: this.info(), ...(turnId ? { turnId } : {}) };
      }
      case "criteria": {
        this.assertIdle("cannot update goal while a turn is running");
        if (!Array.isArray(body.criteria)) {
          throw new DaemonHttpError(
            400,
            "invalid_request",
            "criteria must be an array",
          );
        }
        this.runtime.setGoalCriteria(body.criteria, this.session);
        await this.flushSessionSafe();
        this.emitSessionUpdated();
        return { session: this.info() };
      }
      case "add_criterion": {
        this.assertIdle("cannot update goal while a turn is running");
        if (!body.criterion) {
          throw new DaemonHttpError(
            400,
            "invalid_request",
            "criterion is required",
          );
        }
        this.runtime.addGoalCriterion(body.criterion, this.session);
        await this.flushSessionSafe();
        this.emitSessionUpdated();
        return { session: this.info() };
      }
      case "remove_criterion": {
        this.assertIdle("cannot update goal while a turn is running");
        const id = (body.criterionId ?? "").trim();
        if (!id) {
          throw new DaemonHttpError(
            400,
            "invalid_request",
            "criterionId is required",
          );
        }
        const removed = this.runtime.removeGoalCriterion(id, this.session);
        if (!removed.removed) {
          throw new DaemonHttpError(
            404,
            "not_found",
            `criterion not found: ${id}`,
          );
        }
        await this.flushSessionSafe();
        this.emitSessionUpdated();
        return { session: this.info() };
      }
      case "constraints": {
        this.assertIdle("cannot update goal while a turn is running");
        this.runtime.setGoalConstraints(body.constraints ?? "", this.session);
        await this.flushSessionSafe();
        this.emitSessionUpdated();
        return { session: this.info() };
      }
      case "pause": {
        const before = this.runtime.getGoal();
        const paused = this.runtime.pauseGoal(this.session);
        if (!before || !paused) {
          throw new DaemonHttpError(400, "invalid_request", "no goal set");
        }
        await this.flushSessionSafe();
        const notice =
          paused.status === "paused"
            ? before.status === "paused"
              ? "Goal already paused"
              : this._running
                ? "Goal paused; stopping after the current step"
                : "Goal paused"
            : `Goal not paused (status: ${paused.status})`;
        this.eventFeed.publish(
          "notice",
          { sessionId: this.id, message: notice },
          this.id,
        );
        this.emitSessionUpdated();
        return { session: this.info() };
      }
      case "resume": {
        const before = this.runtime.getGoal();
        this.runtime.resumeGoal(this.session);
        await this.flushSessionSafe();
        const shouldStart =
          before?.status === "paused" ||
          before?.phase === "needs_attention" ||
          before?.review?.state === "exhausted";
        const notice =
          before?.status === "paused"
            ? "Goal resumed"
            : before?.phase === "needs_attention" ||
                before?.review?.state === "exhausted"
              ? "Goal review rearmed"
              : "Goal not paused";
        this.eventFeed.publish(
          "notice",
          { sessionId: this.id, message: notice },
          this.id,
        );
        this.emitSessionUpdated();
        let turnId: string | undefined;
        if (shouldStart && !this._running) {
          const started = await this.input({ text: "continue" });
          turnId = started.turnId;
        }
        return { session: this.info(), ...(turnId ? { turnId } : {}) };
      }
      case "verify": {
        this.assertIdle("cannot verify goal while a turn is running");
        const controller = new AbortController();
        const result = await this.runtime.verifyGoal(
          this.session,
          controller.signal,
        );
        await this.flushSessionSafe();
        this.emitSessionUpdated();
        return {
          session: this.info(),
          verification: {
            ok: result.ok,
            verdict: result.verdict,
            summary: result.summary,
          },
        };
      }
      case "clear": {
        this.assertIdle("cannot update goal while a turn is running");
        this.runtime.clearGoal(this.session);
        await this.flushSessionSafe();
        this.emitSessionUpdated();
        return { session: this.info() };
      }
      case "complete": {
        this.assertIdle("cannot update goal while a turn is running");
        const result = this.runtime.completeGoal(body.evidence, this.session, {
          force: body.force === true,
          ...(body.criteriaEvidence
            ? { criteriaEvidence: body.criteriaEvidence }
            : {}),
        });
        if (!result.ok) {
          throw new DaemonHttpError(
            400,
            "invalid_request",
            `goal not complete: unmet criteria: ${result.unmet.join("; ") || "no goal is set"}`,
          );
        }
        await this.flushSessionSafe();
        this.emitSessionUpdated();
        return { session: this.info() };
      }
      default:
        throw new DaemonHttpError(
          400,
          "invalid_request",
          `unknown goal action: ${String((body as { action?: unknown }).action)}`,
        );
    }
  }

  async compact(focus?: string): Promise<{
    session: SessionState;
    summary?: string | null;
    error?: string;
  }> {
    this.assertNotDisposed();
    this.assertIdle("cannot compact while a turn is running");
    this._manualCompacting = true;
    this._lastActiveAt = Date.now();
    try {
      const summary = await this.runtime.compactSession(this.session, focus);
      // Flush this host's captured session; never a subsequently selected one.
      await this.flushSessionSafe();
      const outcome = this.runtime.getLastCompactionOutcome() ?? {
        status: summary ? "success" : "failed",
        reason: "Summarization failed. Please try again.",
      };
      if (outcome.status === "failed") {
        throw new DaemonHttpError(
          409,
          "conflict",
          outcome.reason ?? "Compaction failed.",
        );
      }
      this.emitSessionUpdated();
      return {
        session: this.info(),
        summary,
      };
    } finally {
      this._manualCompacting = false;
      const nextSteer = this.steeringQueue.shift();
      const nextQueued = this.nextTurnQueue.shift();
      if (nextSteer !== undefined) {
        this.startTurnAsync(nextSteer);
      } else if (nextQueued !== undefined) {
        this.startTurnAsync(nextQueued.text, { turnId: nextQueued.turnId });
      } else {
        this.emitSessionUpdated();
      }
    }
  }

  async rewritePrompt(draft: string): Promise<{ text: string }> {
    this.assertNotDisposed();
    this.assertIdle("cannot rewrite the prompt while a turn is running");
    this._lastActiveAt = Date.now();
    const config = this.runtimeBundle.config;
    const profile = config.promptRewrite?.provider ?? "kilo";
    const model = config.promptRewrite?.model ?? "kilo-auto/free";
    try {
      let provider: ProviderAdapter;
      if (this.deps.createRewriteProvider) {
        provider = this.deps.createRewriteProvider(config, profile, model);
      } else {
        const profiles = config.providers as Record<string, unknown>;
        if (!profiles || !(profile in profiles)) {
          throw new Error(`provider profile "${profile}" not found`);
        }
        provider = createProvider(config, profile, model);
      }
      const text = await runPromptRewrite(draft, provider, model);
      return { text };
    } catch (err) {
      if (err instanceof DaemonHttpError) throw err;
      throw new DaemonHttpError(
        400,
        "prompt_rewrite_failed",
        `prompt rewrite failed: ${errorText(err)}`,
      );
    }
  }

  async btw(question: string): Promise<{ text: string }> {
    this.assertNotDisposed();
    const trimmed = typeof question === "string" ? question.trim() : "";
    if (!trimmed) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "question must not be empty",
      );
    }
    this._lastActiveAt = Date.now();
    const controller = new AbortController();
    this.activeBtwControllers.add(controller);
    try {
      const text = await this.runtime.generate(
        buildBtwPrompt(trimmed),
        this.session,
        controller.signal,
      );
      return { text };
    } finally {
      this.activeBtwControllers.delete(controller);
    }
  }

  async undo(options?: { keepFiles?: boolean }): Promise<SessionUndoResponse> {
    this.assertNotDisposed();
    this.assertNoManualCompaction();
    if (this._running) {
      await this.stop();
    }
    this.assertNoManualCompaction();
    this._lastActiveAt = Date.now();
    let record: UndoRecord | undefined;
    if (options?.keepFiles) {
      const stack = (this.session as unknown as { undoStack?: UndoRecord[] })
        .undoStack;
      const top = stack?.[stack.length - 1];
      if (top) {
        const [undone] = await this.undoManager.undoTo(this.session, top, {
          restoreFiles: false,
        });
        record = undone;
      }
    } else {
      record = await this.undoManager.undo(this.session);
    }
    if (record) {
      this.runtime.restoreContextMemory(this.session);
      await this.flushSessionSafe();
      this.emitSessionUpdated();
    }
    return {
      ...(record !== undefined ? { record } : {}),
      session: this.info(),
    };
  }

  async redo(): Promise<SessionUndoResponse> {
    this.assertNotDisposed();
    this.assertNoManualCompaction();
    if (this._running) {
      await this.stop();
    }
    this.assertNoManualCompaction();
    this._lastActiveAt = Date.now();
    const record = await this.undoManager.redo(this.session);
    if (record) {
      this.runtime.restoreContextMemory(this.session);
      await this.flushSessionSafe();
      this.emitSessionUpdated();
    }
    return {
      ...(record !== undefined ? { record } : {}),
      session: this.info(),
    };
  }

  async navigateTree(body: {
    entryId: string;
    summarize?: boolean;
    instructions?: string;
  }): Promise<SessionState> {
    this.assertNotDisposed();
    const target = this.session.resolveNavigationTarget(body.entryId);
    if (!target) {
      throw new DaemonHttpError(
        404,
        "not_found",
        `unknown session entry: ${body.entryId}`,
      );
    }
    if (this._running) {
      await this.stop();
    }
    if (this.runtime.isCompactionInProgress()) {
      throw new DaemonHttpError(
        409,
        "conflict",
        "Wait for the current compaction to finish before navigating the session tree.",
      );
    }
    this._lastActiveAt = Date.now();
    if (target.isNoOp) {
      return this.info();
    }

    if (body.summarize) {
      const abandoned = this.session.collectBranchSummaryEntries(
        this.session.getLeafId(),
        target.newLeafId,
      ).entries;
      if (abandoned.length === 0) {
        this.session.setLeafId(target.newLeafId);
      } else {
        const result = await generateBranchSummary({
          session: this.session,
          oldLeafId: this.session.getLeafId(),
          newLeafId: target.newLeafId,
          customInstructions: body.instructions,
          provider: this.currentProvider(),
          model: this.model,
          usageLedger: this.deps.usageLedger,
          sessionId: this.id,
        });
        if (result.aborted) {
          throw new DaemonHttpError(
            409,
            "conflict",
            "Branch summarization cancelled",
          );
        }
        if (!("appendInput" in result)) {
          throw new DaemonHttpError(
            500,
            "internal_error",
            result.error ?? "Branch summarization failed",
          );
        }
        const summaryEvent = this.session.appendBranchSummary(
          result.appendInput,
        );
        this.eventFeed.publish(
          "session.event",
          { sessionId: this.id, event: summaryEvent },
          this.id,
        );
      }
    } else {
      this.session.setLeafId(target.newLeafId);
    }

    this.clearPendingAttachmentFiles();
    this.runtime.resetContextUsage();
    this.runtime.restoreSessionState(this.session);
    this.syncFromRuntime();
    this.undoManager.clear(this.session);
    await this.flushSessionSafe();
    this.emitSessionUpdated();
    return this.info();
  }

  async label(entryId: string, label: string): Promise<SessionState> {
    this.assertNotDisposed();
    if (!this.session.getEntry(entryId)) {
      throw new DaemonHttpError(
        404,
        "not_found",
        `unknown session entry: ${entryId}`,
      );
    }
    this._lastActiveAt = Date.now();
    const entry = this.session.setLabel(entryId, label);
    this.eventFeed.publish(
      "session.event",
      { sessionId: this.id, event: entry },
      this.id,
    );
    await this.flushSessionSafe();
    this.emitSessionUpdated();
    return this.info();
  }

  async fork(entryId: string): Promise<SessionState> {
    this.assertNotDisposed();
    this.assertIdle("cannot switch sessions while a turn is running");
    if (!this.session.getEntry(entryId)) {
      throw new DaemonHttpError(
        404,
        "not_found",
        `unknown session entry: ${entryId}`,
      );
    }
    if (typeof this.session.forkBefore !== "function") {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "session does not support forking",
      );
    }
    this._lastActiveAt = Date.now();
    const forked = await this.session.forkBefore(entryId);
    return this.finalizeCopiedSession(forked);
  }

  async clone(): Promise<SessionState> {
    this.assertNotDisposed();
    this.assertIdle("cannot switch sessions while a turn is running");
    if (typeof this.session.clone !== "function") {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "session does not support cloning",
      );
    }
    this._lastActiveAt = Date.now();
    let cloned: Session;
    try {
      cloned = await this.session.clone();
    } catch (err) {
      throw new DaemonHttpError(400, "invalid_request", errorText(err));
    }
    return this.finalizeCopiedSession(cloned);
  }

  private async finalizeCopiedSession(copied: Session): Promise<SessionState> {
    if (this.deps.createSessionHostForCopy) {
      const host = await this.deps.createSessionHostForCopy(copied);
      return host.info();
    }
    copied.releaseLock?.();
    const createdAt = copied.header?.createdAt ?? copied.events[0]?.timestamp;
    const updatedAt =
      copied.events[copied.events.length - 1]?.timestamp ?? createdAt;
    const state: SessionState = {
      id: copied.id,
      workspace: copied.workspace,
      title: sessionTitleFromEvents(copied.events),
      provider: this.providerName,
      model: this.model,
      variant: this.variant,
      mode: this.mode,
      agent: this.agent,
      codeMode: this.runtime.codeModeSurface(),
      bashOnly: this.runtime.getBashOnly(),
      approvals: { mode: this.approvals.mode, trusted: false },
      trusted: this.workspaceContext().trusted(),
      running: false,
      turnId: null,
      goal: null,
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      pending: { approvals: [], questions: [], extensionUi: [] },
    };
    this.eventFeed.publish("session.created", { session: state }, copied.id);
    return state;
  }

  async rename(title: string): Promise<SessionState> {
    this.assertNotDisposed();
    const trimmed = typeof title === "string" ? title.trim() : "";
    if (!trimmed) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "title cannot be empty",
      );
    }
    this._lastActiveAt = Date.now();
    this.appendDurableBookkeeping({ type: "session_renamed", title: trimmed });
    await this.flushSessionSafe();
    this.emitSessionUpdated();
    return this.info();
  }

  async setWorkspace(path: string): Promise<SessionState> {
    this.assertNotDisposed();
    this.assertIdle("cannot switch workspace while a turn is running");
    const target = expandWorkspacePath(path, this.workspace);
    let resolved: string;
    try {
      resolved = realpathSync(target);
      if (!statSync(resolved).isDirectory()) {
        throw new DaemonHttpError(
          400,
          "invalid_request",
          `not a directory: ${path}`,
        );
      }
    } catch (err) {
      if (err instanceof DaemonHttpError) throw err;
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `workspace does not exist: ${path}`,
      );
    }
    this._lastActiveAt = Date.now();
    this.clearPendingAttachmentFiles();
    this.session.workspace = resolved;
    this.runtime.setWorkspace(resolved);
    this.runtimeBundle.setWorkspace(resolved);
    this.approvals.resetTrust?.();
    this.undoManager.clear(this.session);
    this.appendDurableBookkeeping({
      type: "session_directory_changed",
      directory: resolved,
    });
    await this.flushSessionSafe();
    this.emitSessionUpdated();
    return this.info();
  }

  async resume(
    from?: string,
  ): Promise<{ session: SessionState; events: SessionEvent[] }> {
    this.assertNotDisposed();
    this._lastActiveAt = Date.now();
    this.session.appendEvent?.({
      type: "session_resumed",
      ...(from ? { from } : {}),
    });
    await this.flushSessionSafe();
    this.emitSessionUpdated();
    return { session: this.info(), events: this.history() };
  }

  attachFile(body: AttachmentUploadBody): AttachmentInfo {
    this.assertNotDisposed();
    const safe = basename(body.name ?? "")
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .slice(0, 100);
    if (!safe || safe === "." || safe === "..") {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "invalid attachment name",
      );
    }
    if (
      typeof body.data !== "string" ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(body.data)
    ) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "attachment data is not valid base64",
      );
    }
    const bytes = Buffer.from(body.data, "base64");
    if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "attachment must be between 1 byte and 20 MB",
      );
    }
    if (this.pendingAttachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "at most 10 attachments per message",
      );
    }
    const dir = attachmentDirectory(this.workspace, this.id);
    mkdirSync(dir, { recursive: true });
    const target = join(
      dir,
      `${Date.now()}-${randomBytes(8).toString("hex")}-${safe}`,
    );
    writeFileSync(target, bytes);
    this.pendingAttachments.push(target);
    this._lastActiveAt = Date.now();
    return {
      ...(body.id !== undefined ? { id: body.id } : {}),
      name: safe,
      path: target,
      size: bytes.length,
      mime: body.mime,
    };
  }

  removeAttachment(path: string): void {
    this.assertNotDisposed();
    const dir = resolve(attachmentDirectory(this.workspace, this.id));
    const resolved = resolve(path);
    if (!resolved.startsWith(dir + sep)) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "attachment belongs to another session",
      );
    }
    const idx = this.pendingAttachments.indexOf(resolved);
    if (idx >= 0) this.pendingAttachments.splice(idx, 1);
    try {
      unlinkSync(resolved);
    } catch {
      // Already removed.
    }
    this._lastActiveAt = Date.now();
  }

  private clearPendingAttachmentFiles(): void {
    for (const file of this.pendingAttachments.splice(0)) {
      try {
        unlinkSync(file);
      } catch {
        // Best effort.
      }
    }
  }

  async loadSkill(name: string, extra?: string): Promise<SessionState> {
    this.assertNotDisposed();
    this.assertIdle("cannot load a skill while a turn is running");
    const cleanName = name.trim();
    if (!cleanName) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "skill name is required",
      );
    }
    const content = this.workspaceContext().skillRegistry().load(cleanName);
    if (!content) {
      throw new DaemonHttpError(
        404,
        "not_found",
        `skill not found: ${cleanName}`,
      );
    }
    this._lastActiveAt = Date.now();
    this.session.appendMessage({ role: "system", content });
    this.session.appendEvent?.({ type: "skill_loaded", name: cleanName });
    await this.flushSessionSafe();
    this.emitSessionUpdated();
    const trimmedExtra = extra?.trim();
    if (trimmedExtra) {
      await this.input({ text: trimmedExtra });
    }
    return this.info();
  }

  async runCommand(name: string, args?: string): Promise<{ output?: string }> {
    this.assertNotDisposed();
    this._lastActiveAt = Date.now();
    const cleanName = name.replace(/^\//, "").trim();
    if (!cleanName) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "command name is required",
      );
    }
    for (const loaded of this.runtimeBundle.extensionLoader.loadedExtensions()) {
      const command = loaded.registries?.commands?.get(cleanName);
      if (!command) continue;
      const fn = command.run ?? command.handler;
      if (typeof fn !== "function") return {};
      const result = await this.runtimeBundle.extensionLoader.runBounded(
        { extensionId: loaded.id, method: `command:/${cleanName}` },
        () => fn(args ?? "", loaded.context ?? ({} as any)),
        { rethrow: true },
      );
      return typeof result === "string" ? { output: result } : {};
    }
    throw new DaemonHttpError(
      404,
      "not_found",
      `unknown extension command: ${cleanName}`,
    );
  }

  async diff(options?: {
    stat?: boolean;
    path?: string;
  }): Promise<{ text: string }> {
    this.assertNotDisposed();
    const pathFilter = options?.path?.trim() || undefined;
    let inRepo = false;
    try {
      const out = await execGit(this.workspace, [
        "rev-parse",
        "--is-inside-work-tree",
      ]);
      inRepo = out.trim() === "true";
    } catch {
      inRepo = false;
    }
    if (!inRepo) {
      return { text: "diff unavailable: not a git repository" };
    }

    type Entry = { path: string; status: "added" | "modified" | "deleted" };
    const entries: Entry[] = [];
    let hasHead = true;
    try {
      const nameStatus = await execGit(this.workspace, [
        "diff",
        "--name-status",
        "HEAD",
        ...(pathFilter ? ["--", pathFilter] : []),
      ]);
      for (const line of nameStatus.split("\n").filter(Boolean)) {
        const [code, ...rest] = line.split("\t");
        const p = rest.join("\t");
        if (code.startsWith("A")) entries.push({ path: p, status: "added" });
        else if (code.startsWith("D"))
          entries.push({ path: p, status: "deleted" });
        else entries.push({ path: p, status: "modified" });
      }
    } catch {
      hasHead = false;
    }

    try {
      const untracked = await execGit(this.workspace, [
        "ls-files",
        "--others",
        "--exclude-standard",
        ...(pathFilter ? ["--", pathFilter] : []),
      ]);
      for (const p of untracked.split("\n").filter(Boolean)) {
        entries.push({ path: p, status: "added" });
      }
    } catch {
      // Ignore untracked lookup failures.
    }

    entries.sort((a, b) => a.path.localeCompare(b.path));
    if (entries.length === 0) {
      return { text: "(no changes)" };
    }

    if (options?.stat) {
      const counts = { added: 0, modified: 0, deleted: 0 };
      for (const e of entries) counts[e.status]++;
      const noun = entries.length === 1 ? "file" : "files";
      return {
        text:
          `${entries.length} ${noun} changed: ${counts.added} added, ${counts.modified} modified, ${counts.deleted} deleted\n` +
          entries.map((e) => `${e.status.padEnd(8)} ${e.path}`).join("\n"),
      };
    }

    const byPath = new Map<string, string[]>();
    if (hasHead) {
      const all = await execGit(this.workspace, [
        "diff",
        "HEAD",
        "--no-color",
        ...(pathFilter ? ["--", pathFilter] : []),
      ]);
      let current: string | undefined;
      for (const l of all.split("\n")) {
        const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(l);
        if (m) {
          current = m[2];
          byPath.set(current, []);
        } else if (current) {
          byPath.get(current)!.push(l);
        }
      }
    }

    const lines: string[] = [];
    for (const e of entries) {
      lines.push(`${e.status.padEnd(8)} ${e.path}`);
      if (e.status !== "added") {
        for (const l of byPath.get(e.path) ?? []) {
          lines.push("  " + l);
        }
      }
    }
    return { text: lines.join("\n") };
  }

  exportSession(options?: {
    format?: "md" | "json" | "html";
    redact?: boolean;
    force?: boolean;
  }): SessionExportResponse {
    const format = options?.format ?? "md";
    if (format !== "md" && format !== "json" && format !== "html") {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `unsupported export format: ${String(format)}`,
      );
    }
    const content = renderTranscript(
      {
        id: this.id,
        title: sessionTitleFromEvents(this.session.events),
        workspace: this.workspace,
        provider: this.providerName,
        messages: this.session.messages,
        events: this.session.events,
      },
      { format, redact: options?.redact !== false },
    );
    const safeId = this.id.replace(/[^A-Za-z0-9._-]+/g, "_");
    return {
      content,
      filename: `atom-lite-${safeId}.${format}`,
    };
  }

  toolsStatus(): WebToolSnapshot {
    return this.runtimeBundle.toolsSnapshot();
  }

  setToolEnabled(name: string, enabled: boolean): WebToolSnapshot {
    this.assertNotDisposed();
    this.assertIdle("cannot change tools while a turn is running");
    this._lastActiveAt = Date.now();
    const outcome = this.runtimeBundle.toolControl.setEnabled(name, enabled);
    if (!outcome.ok) {
      throw new DaemonHttpError(400, "invalid_request", outcome.error);
    }
    const snapshot = this.runtimeBundle.toolsSnapshot();
    this.eventFeed.publish(
      "tools",
      { ...snapshot, sessionId: this.id },
      this.id,
    );
    return snapshot;
  }

  subagents(): SubagentView[] {
    return subagentViews(this.runtimeBundle.backgroundTasks.list());
  }

  subagentsTranscript(taskId: string): SubagentTranscript | undefined {
    const task = this.runtimeBundle.backgroundTasks.get(taskId);
    const hasRecord = this.runtimeBundle.subagentTranscripts
      .list()
      .some((t) => t.taskId === taskId);
    if (!task && !hasRecord) return undefined;
    return this.runtimeBundle.subagentTranscripts.get(
      taskId,
      task?.childSessionID,
    );
  }

  stopSubagent(id: string): void {
    this.assertNotDisposed();
    this._lastActiveAt = Date.now();
    const cancelled = this.runtimeBundle.backgroundTasks.cancel(id);
    if (!cancelled) {
      throw new DaemonHttpError(
        404,
        "not_found",
        `TASK_NOT_FOUND: no subagent "${id}"`,
      );
    }
    this.eventFeed.publish(
      "subagents",
      { sessionId: this.id, subagents: this.subagents() },
      this.id,
    );
  }

  stopSubagents(): void {
    this.assertNotDisposed();
    this._lastActiveAt = Date.now();
    this.runtimeBundle.backgroundTasks.cancelSubagents();
    this.eventFeed.publish(
      "subagents",
      { sessionId: this.id, subagents: this.subagents() },
      this.id,
    );
  }

  async checkTerminalAccess(shell: string): Promise<void> {
    this.assertNotDisposed();
    this._lastActiveAt = Date.now();
    if (this.approvals.mode === "deny") {
      throw new DaemonHttpError(
        403,
        "forbidden",
        "terminal access is denied in deny mode",
      );
    }
    const persona = this.runtime.getPersona();
    const permission = resolveToolPermission(
      persona?.permissions,
      "bash",
      permissionInvocation("bash", { command: TERMINAL_INVOCATION }),
    );
    if (permission?.decision === "deny") {
      throw new DaemonHttpError(
        403,
        "forbidden",
        "persona permissions deny terminal access",
      );
    }
    let cwd: string;
    try {
      cwd = realpathSync(this.workspace);
    } catch {
      cwd = this.workspace;
    }
    // Plan mode does NOT block interactive user terminals; approval still applies.
    const result = await checkApproval(this.approvals, {
      command: `${TERMINAL_INVOCATION} (${shell})`,
      cwd,
      timeoutMs: 0,
      sandboxed: false,
      tool: "bash",
    });
    if (!result.allowed) {
      throw new DaemonHttpError(
        403,
        "forbidden",
        "terminal approval was denied",
      );
    }
    await this.deps.onTerminalCheck?.(shell);
    // Materialize durable session log so persistent terminals survive daemon restart
    // even on brand-new untitled sessions with no turns yet.
    if (!this.ephemeral) {
      this.appendDurableBookkeeping({
        type: "terminal_opened",
        shell,
        timestamp: nowIso(),
      });
      await this.flushSessionSafe();
    }
  }

  refreshTools(): void {
    if (this.disposed) return;
    this.runtimeBundle.refreshTools();
    this.eventFeed.publish(
      "tools",
      { ...this.runtimeBundle.toolsSnapshot(), sessionId: this.id },
      this.id,
    );
  }

  async reloadExtensions(): Promise<void> {
    this.assertNotDisposed();
    if (this.deps.onReloadExtensions) {
      await this.deps.onReloadExtensions();
      return;
    }
    const loader = this.runtimeBundle.extensionLoader;
    const staged = await loader.stageExtensions();
    const previous = loader.loadedExtensions();
    for (const loaded of previous) {
      const handlers = loaded.registries?.handlers?.get?.("session_shutdown");
      if (handlers) {
        for (const handler of handlers) {
          try {
            await handler(
              { type: "session_shutdown", reason: "reload" },
              (loaded.context ?? {}) as any,
            );
          } catch {
            // Contained by reload boundary.
          }
        }
      }
    }
    await loader.commitStaged(staged);
    this.runtimeBundle.refreshTools();
    this.runtime.invalidateContextCaches();
    this.workspaceContext().invalidateCaches();
  }

  async models(refresh?: boolean): Promise<WebModel[]> {
    if (refresh) {
      return this.runtimeBundle.refreshModels();
    }
    return this.runtimeBundle.models();
  }

  commands(): DaemonCommandCatalog {
    const extensionCommands: DaemonCommandCatalog["extensionCommands"] = [];
    for (const loaded of this.runtimeBundle.extensionLoader.loadedExtensions()) {
      for (const command of loaded.registries?.commands?.values?.() ?? []) {
        extensionCommands.push({
          name: command.name,
          ...(command.description !== undefined
            ? { description: command.description }
            : {}),
          ...(command.category !== undefined
            ? { category: command.category }
            : {}),
          ...(command.argumentHint !== undefined
            ? { argumentHint: command.argumentHint }
            : {}),
        });
      }
    }
    const ws = this.workspaceContext();
    return {
      extensionCommands,
      promptTemplates: ws.promptTemplates(),
      skills: ws.skills().map((s) => ({
        name: s.name,
        description: s.description,
        scope: s.scope,
      })),
    };
  }

  async doctor(): Promise<string> {
    const lines: string[] = ["Doctor:"];
    try {
      const { warnings } = this.workspaceContext().loadConfig();
      if (warnings.length) {
        lines.push(`  config: WARN ${warnings.join("; ")}`);
      } else {
        lines.push("  config: ok");
      }
    } catch (err) {
      lines.push(`  config: FAIL ${errorText(err)}`);
    }
    const provider = this.currentProvider();
    if (provider) {
      try {
        const res = await provider.generate({
          model: this.model || "default",
          messages: [
            { role: "user", content: [{ type: "text", text: "ping" }] },
          ],
          tools: [],
        });
        lines.push(`  provider generate: ok (${res.finishReason})`);
      } catch (err) {
        lines.push(`  provider generate: FAIL ${errorText(err)}`);
      }
    }
    if (this.deps.mcpManager) {
      lines.push(...formatMcpDoctor(this.deps.mcpManager.status()));
    }
    return lines.join("\n");
  }

  /** Append a durable terminal error event for an exhausted turn journal. */
  async recordTurnCompletedError(
    turnId: string,
    errorMessage: string,
  ): Promise<void> {
    this.appendDurableBookkeeping({
      type: "turn_completed",
      turnId,
      outcome: "error",
      error: errorMessage,
      timestamp: nowIso(),
    });
    await this.flushSessionSafe();
  }

  async resumeInterruptedTurn(journal: TurnJournalEntry): Promise<void> {
    if (this.disposed || this._running) return;
    this._lastActiveAt = Date.now();
    this.startTurnAsync(RESUME_PROMPT, {
      resumed: true,
      startedAt: journal.startedAt,
      attempts: journal.attempts,
    });
  }

  dispose(reason: DisposeReason = "idle"): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.disposingReason = reason;
    this.disposePromise = this.performDispose(reason);
    return this.disposePromise;
  }

  private async performDispose(reason: DisposeReason): Promise<void> {
    this.cancelApprovalFailSafe();
    this.subagentEventFrame.clear();
    this.pendingSubagentEvents.length = 0;

    this.steeringQueue.length = 0;
    this.nextTurnQueue.length = 0;

    for (const controller of this.activeBtwControllers) {
      controller.abort();
    }
    this.activeBtwControllers.clear();

    this.denyPendingApprovals();
    this.cancelPendingQuestions();
    this.cancelPendingExtensionUi();

    if (this._running && this.activeAbort) {
      this.activeAbort.abort();
    }
    if (this.activeTurnPromise) {
      await this.activeTurnPromise.catch(() => {});
    }

    this.unsubRuntime();
    this.unsubBackgroundTasks();
    this.unsubTranscripts();
    this.unsubTranscriptEvents();
    this.unsubSubscriberClose();

    // Restore original session methods & approval/question handlers.
    if (this.prevAppendEventDesc) {
      Object.defineProperty(
        this.session,
        "appendEvent",
        this.prevAppendEventDesc,
      );
    } else {
      delete (this.session as unknown as Record<string, unknown>).appendEvent;
    }
    if (this.prevAppendMessageDesc) {
      Object.defineProperty(
        this.session,
        "appendMessage",
        this.prevAppendMessageDesc,
      );
    } else {
      delete (this.session as unknown as Record<string, unknown>).appendMessage;
    }

    this.approvals.handler = this.prevApprovalHandler;
    this.approvals.nonInteractive = this.prevApprovalNonInteractive;
    this.questions.handler = this.prevQuestionHandler;
    this.questions.nonInteractive = this.prevQuestionNonInteractive;

    if (reason === "deleted") {
      this.pendingAttachments.length = 0;
      try {
        rmSync(attachmentDirectory(this.workspace, this.id), {
          recursive: true,
          force: true,
        });
      } catch {
        // Best effort.
      }
    } else {
      this.clearPendingAttachmentFiles();
    }

    try {
      await this.session.flush?.();
    } catch {
      // Best effort on dispose.
    }
    this.session.releaseLock?.();

    try {
      await this.runtimeBundle.dispose();
    } catch {
      // Best effort on dispose.
    }
  }
}
