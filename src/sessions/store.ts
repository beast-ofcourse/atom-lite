import {
  existsSync,
  mkdirSync,
  readFileSync,
  appendFileSync,
  readdirSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { promises as fsPromises } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import type { Message } from "../types.js";
import type {
  SessionEvent,
  SessionHeader,
  SessionRole,
  SessionSummary,
} from "./events.js";
import {
  SESSION_HEADER_TYPE,
  SESSION_HEADER_VERSION,
  eventToMessage,
  nowIso,
  sessionHeaderFromStarted,
  sessionRoleOf,
} from "./events.js";
import { userConfigDir } from "../config/paths.js";
import {
  findLastLogEvent,
  readLogHeadEvents,
  readLogTailEvent,
  scanLogMetadata,
  parseEventsBuffer,
  parseJsonlEvents,
  recoverTail,
  splitSessionHeader,
} from "./recovery.js";
import {
  acquireSessionLock,
  isSessionLockLive,
  type SessionLock,
} from "./lock.js";
import { sessionSearchText, sessionTitleFromEvents } from "./search.js";
import { sessionWorkspaceFromEvents } from "./history.js";
import {
  SessionTreeState,
  activeMessageCount,
  contextMessagesFromEntries,
  copyEntriesForNewSession,
  hasCloneablePath,
  isLabelEntry,
  normalizeEntries,
  type AppendBranchSummaryInput,
  type SessionTreeNode,
  type TreeNavigationTarget,
} from "./tree.js";

export type {
  AppendBranchSummaryInput,
  SessionTreeNode,
  TreeNavigationTarget,
} from "./tree.js";

export interface Session {
  readonly id: string;
  workspace: string;
  readonly provider: string;
  /** Durable log path, when the session is backed by a file. */
  readonly filePath?: string;
  /** Versioned session header when the log (or constructor) carries one. */
  readonly header?: SessionHeader;
  /** Source session id for forked/cloned sessions; undefined otherwise. */
  readonly parentSession?: string;
  /**
   * Messages on the active root-to-leaf path, in path order. This is a live
   * array: existing callers mutate it in place (undo truncation, tool-call
   * repair). The store rebuilds it whenever the leaf moves or the log is
   * truncated, discarding such direct edits.
   */
  messages: Message[];
  /**
   * Events on the active root-to-leaf path (label entries excluded), in
   * path order. The web client renders session history from it.
   */
  events: SessionEvent[];
  appendMessage(message: Message): void;
  /** Release the one-live-owner lock, when this session holds one. */
  releaseLock?(): void;
  // Back-compat alias.
  append?(message: Message): void;
  /**
   * Append a raw event as a child of the current leaf. The store assigns
   * seq and fills id/parentId unless the caller supplies them explicitly
   * (extension entries carry their own ids). History readers keep
   * recognizing the event by type; tree fields are additive metadata.
   */
  appendEvent?(event: unknown): SessionEvent;
  /**
   * Durable sessions only: append a non-message event that must survive resume
   * even before the session's first message (for example an extension entry).
   */
  appendDurableEvent?(event: Partial<SessionEvent>): SessionEvent;
  // Flush pending durable writes (async persistence).
  flush?(): Promise<void>;
  /** Most recent persistence error; kept after `flush` reports it. */
  readonly lastError?: unknown;
  /** True while a persistence failure has not been reported by `flush`. */
  readonly degraded?: boolean;
  /**
   * Drop every message after the first `count` on the active branch,
   * together with the events that produced them and any descendants
   * attached only to the dropped tail. Sibling branches are preserved and
   * durable sessions rewrite the JSONL log so resume cannot resurrect
   * dropped turns. Undo/edit-rerun only.
   */
  truncateToMessageCount?(count: number): Promise<void>;

  // --- Session tree -----------------------------------------------------
  // The leaf pointer is runtime state, not persisted in the log: loading a
  // session sets it to the last entry in file order. Appending always
  // attaches to the current leaf, branching when the leaf is mid-tree.

  getLeafId(): string | null;
  setLeafId(id: string | null): void;
  getLeafEntry(): SessionEvent | undefined;
  getEntry(id: string): SessionEvent | undefined;
  getEntries(): SessionEvent[];
  getActivePath(): SessionEvent[];
  getTree(): SessionTreeNode[];
  getChildren(parentId: string | null): SessionEvent[];
  getLabels(): Map<string, string>;
  getLabel(entryId: string): string | undefined;
  /** Appends a label entry at the leaf; an empty label clears the target's. */
  setLabel(entryId: string, label: string): SessionEvent;
  /** Appends a summary at the target (default: leaf) on its branch only. */
  appendBranchSummary(input: AppendBranchSummaryInput): SessionEvent;
  resolveNavigationTarget(entryId: string): TreeNavigationTarget | undefined;
  collectBranchSummaryEntries(
    oldLeafId: string | null,
    newLeafId: string | null,
  ): { entries: SessionEvent[]; commonAncestorId: string | null };
  getContextMessages(): Message[];
  /** Copy the path before `entryId` into a new session linked to this one. */
  forkBefore?(entryId: string): Session | Promise<Session>;
  /** Copy the active path into a new session linked to this one. */
  clone?(): Session | Promise<Session>;
}

function createSessionHeader(input: {
  id: string;
  workspace: string;
  provider: string;
  parentSession?: string;
  role?: SessionRole;
  createdAt?: string;
}): SessionHeader {
  const createdAt = input.createdAt ?? nowIso();
  return {
    type: SESSION_HEADER_TYPE,
    version: SESSION_HEADER_VERSION,
    id: input.id,
    timestamp: createdAt,
    createdAt,
    workspace: input.workspace,
    provider: input.provider,
    cwd: input.workspace,
    ...(input.parentSession ? { parentSession: input.parentSession } : {}),
    ...(input.role ? { role: input.role } : {}),
  };
}

/**
 * Shared session-tree state and projections for both session kinds.
 * `messages`/`events` are live arrays kept equal to the active-path
 * projection: appends extend them incrementally, leaf moves and
 * truncation rebuild them in place (array identity is preserved because
 * existing callers hold and mutate these arrays directly).
 */
abstract class SessionBase implements Session {
  readonly id: string;
  workspace: string;
  readonly provider: string;
  messages: Message[] = [];
  events: SessionEvent[] = [];
  header: SessionHeader | undefined;
  protected tree: SessionTreeState;

  constructor(id: string, workspace: string, provider: string) {
    this.id = id;
    this.workspace = workspace;
    this.provider = provider;
    this.tree = new SessionTreeState(id);
  }

  get parentSession(): string | undefined {
    return this.header?.parentSession;
  }

  protected initTree(
    entries: readonly SessionEvent[],
    leafId?: string | null,
  ): void {
    this.tree = new SessionTreeState(this.id, entries, leafId);
    this.rebuildCaches();
  }

  protected rebuildCaches(): void {
    this.events.length = 0;
    this.messages.length = 0;
    for (const entry of this.tree.getActivePath()) {
      if (isLabelEntry(entry)) continue;
      this.events.push(entry);
      const message = eventToMessage(entry);
      if (message) this.messages.push(message);
    }
  }

  protected pushCache(entry: SessionEvent): void {
    if (!isLabelEntry(entry)) this.events.push(entry);
    const message = eventToMessage(entry);
    if (message) this.messages.push(message);
  }

  private projectAppended(
    entry: SessionEvent,
    previousLeafId: string | null,
  ): void {
    if (entry.parentId === previousLeafId) {
      this.pushCache(entry);
    } else {
      this.rebuildCaches();
    }
  }

  /** Persistence hook after an entry lands in the tree (durable only). */
  protected abstract persistAppended(entry: SessionEvent): void;
  /** Persistence hook for label/summary entries (always durable). */
  protected persistDurableAppended(entry: SessionEvent): void {
    this.persistAppended(entry);
  }

  appendMessage(message: Message): void {
    const entry = this.tree.appendMessage(message);
    // Keep the caller's exact message object live, matching the historical
    // contract (resume rebuilds messages from events, which normalizes).
    this.events.push(entry);
    this.messages.push(message);
    this.persistAppended(entry);
  }

  append(message: Message): void {
    this.appendMessage(message);
  }

  appendEvent(partial: Partial<SessionEvent>): SessionEvent {
    const previousLeafId = this.tree.leafId;
    const entry = this.tree.append(partial ?? {});
    this.projectAppended(entry, previousLeafId);
    this.persistAppended(entry);
    return entry;
  }

  appendDurableEvent(partial: Partial<SessionEvent>): SessionEvent {
    return this.appendEvent(partial);
  }

  async flush(): Promise<void> {
    // no-op for in-memory sessions; the durable subclass overrides.
  }

  async truncateToMessageCount(count: number): Promise<void> {
    if (this.tree.truncateToMessageCount(count)) this.rebuildCaches();
  }

  getLeafId(): string | null {
    return this.tree.leafId;
  }

  setLeafId(id: string | null): void {
    this.tree.setLeaf(id);
    this.rebuildCaches();
  }

  getLeafEntry(): SessionEvent | undefined {
    return this.tree.leafId ? this.tree.getEntry(this.tree.leafId) : undefined;
  }

  getEntry(id: string): SessionEvent | undefined {
    return this.tree.getEntry(id);
  }

  getEntries(): SessionEvent[] {
    return [...this.tree.entries];
  }

  getActivePath(): SessionEvent[] {
    return this.tree.getActivePath();
  }

  getTree(): SessionTreeNode[] {
    return this.tree.getTree();
  }

  getChildren(parentId: string | null): SessionEvent[] {
    return this.tree.getChildren(parentId);
  }

  getLabels(): Map<string, string> {
    return this.tree.getLabels();
  }

  getLabel(entryId: string): string | undefined {
    return this.tree.getLabel(entryId);
  }

  setLabel(entryId: string, label: string): SessionEvent {
    const entry = this.tree.appendLabel(entryId, label);
    this.persistDurableAppended(entry);
    return entry;
  }

  appendBranchSummary(input: AppendBranchSummaryInput): SessionEvent {
    const previousLeafId = this.tree.leafId;
    const entry = this.tree.appendBranchSummary(input);
    this.projectAppended(entry, previousLeafId);
    this.persistDurableAppended(entry);
    return entry;
  }

  resolveNavigationTarget(entryId: string): TreeNavigationTarget | undefined {
    return this.tree.resolveNavigationTarget(entryId);
  }

  collectBranchSummaryEntries(
    oldLeafId: string | null,
    newLeafId: string | null,
  ): { entries: SessionEvent[]; commonAncestorId: string | null } {
    return this.tree.collectBranchSummaryEntries(oldLeafId, newLeafId);
  }

  getContextMessages(): Message[] {
    return contextMessagesFromEntries(this.tree.getActivePath());
  }
}

export interface InMemorySessionOptions {
  parentSession?: string;
  role?: SessionRole;
  createdAt?: string;
  entries?: SessionEvent[];
  header?: SessionHeader;
}

export class InMemorySession extends SessionBase {
  constructor(
    id: string,
    workspace: string,
    provider = "fake",
    options: InMemorySessionOptions = {},
  ) {
    super(id, workspace, provider);
    this.header =
      options.header ??
      createSessionHeader({
        id,
        workspace,
        provider,
        parentSession: options.parentSession,
        role: options.role,
        createdAt: options.createdAt,
      });
    if (options.entries && options.entries.length > 0) {
      this.initTree(options.entries);
    }
  }

  protected persistAppended(_entry: SessionEvent): void {
    // In-memory sessions persist nothing.
  }

  forkBefore(entryId: string): InMemorySession {
    const entry = this.tree.getEntry(entryId);
    if (!entry) {
      throw new Error(`unknown session entry id: ${JSON.stringify(entryId)}`);
    }
    const targetId = typeof entry.parentId === "string" ? entry.parentId : null;
    return this.copyTo(targetId);
  }

  clone(): InMemorySession {
    if (!hasCloneablePath(this.tree.entries, this.tree.leafId))
      throw new Error("Nothing to clone yet");
    return this.copyTo(this.tree.leafId);
  }

  private copyTo(targetId: string | null): InMemorySession {
    const freshId = randomUUID();
    const copied = copyEntriesForNewSession(
      this.tree.entries,
      targetId,
      freshId,
      this.id,
      { workspace: this.workspace, provider: this.provider },
    );
    const reborn = new InMemorySession(freshId, this.workspace, this.provider, {
      parentSession: this.id,
    });
    reborn.initTree(copied);
    return reborn;
  }
}

// ---------- JSONL durable session ----------

export interface JsonlSessionOptions {
  id: string;
  workspace: string;
  provider?: string;
  filePath: string;
  events?: SessionEvent[];
  header?: SessionHeader;
  parentSession?: string;
  role?: SessionRole;
  /**
   * Write the header plus all supplied entries immediately (fork/clone
   * creation). The copied entries are the complete log; no synthesized
   * session_started is added.
   */
  queueInitialLog?: boolean;
  store?: JsonlSessionStoreLike;
  lock?: SessionLock;
}

export interface JsonlSessionStoreLike {
  rootDir: string;
}

function defaultDataDir(): string {
  return join(userConfigDir(), "sessions");
}

function sanitizeWorkspace(workspace: string): string {
  return workspace.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      mkdirSync(dir, { recursive: true });
    }
  }
}

export class JsonlSession extends SessionBase {
  readonly filePath: string;
  private readonly leadingHeader?: SessionHeader;
  private store: any;
  private pendingWrites: string[] = [];
  private drainPromise: Promise<void> | undefined;
  private handle: FileHandle | undefined;
  private handleIdentity: { dev: number; ino: number } | undefined;
  private writeError: unknown;
  private lastWriteError: unknown;
  private failedBatchPending = false;
  private persisted = false;
  private lock?: SessionLock;

  constructor(options: JsonlSessionOptions) {
    super(options.id, options.workspace, options.provider ?? "fake");
    this.filePath = options.filePath;
    this.store = options.store;
    this.lock = options.lock;

    const rawEvents = options.events ?? [];
    // Tolerate a foreign leading `type: "session"` header line by dropping
    // it into the header view; our own logs carry the header fields on
    // session_started, so normally there is nothing to split.
    const split = splitSessionHeader(rawEvents);
    this.leadingHeader = split.header;
    const entries = split.entries;
    const resumed = rawEvents.length > 0;
    this.initTree(entries);

    // Ensure session_started exists for brand-new logs only. Resuming a
    // legacy log without a header must not rewrite or extend it; its
    // derived tree stays read-compatible in place. An empty fork gets a
    // fresh synthesized start as its only entry.
    const hasStarted = this.tree.entries.some(
      (e) => e.type === "session_started",
    );
    if (
      !resumed &&
      !hasStarted &&
      (!options.queueInitialLog || entries.length === 0)
    ) {
      const ts = nowIso();
      const started = this.tree.append({
        type: "session_started",
        timestamp: ts,
        createdAt: ts,
        version: SESSION_HEADER_VERSION,
        workspace: this.workspace,
        provider: this.provider,
        ...(options.parentSession
          ? { parentSession: options.parentSession }
          : {}),
        ...(options.role ? { role: options.role } : {}),
      });
      this.pushCache(started);
    }
    this.header =
      sessionHeaderFromStarted(
        this.tree.entries.find((e) => e.type === "session_started"),
      ) ??
      options.header ??
      split.header;

    // A resumed session already has a log on disk. A new session stays in
    // memory until its first message, so creating one and quitting leaves no
    // empty log.
    this.persisted = resumed || options.queueInitialLog === true;
    if (options.queueInitialLog) {
      this.queueBacklog();
    }
  }

  private recordWriteError(error: unknown): void {
    this.writeError ??= error;
    this.lastWriteError = error;
    this.failedBatchPending = true;
  }

  private persist(event: SessionEvent | SessionHeader): void {
    this.pendingWrites.push(JSON.stringify(event) + "\n");
    if (!this.drainPromise) {
      // Deferring to a microtask coalesces every event queued synchronously
      // into one write on the session's single append handle, in order.
      this.drainPromise = Promise.resolve().then(() => this.drainWrites());
    }
  }

  private async drainWrites(): Promise<void> {
    try {
      while (this.pendingWrites.length > 0) {
        const batch = this.pendingWrites[0];
        try {
          const handle = await this.ensureHandle();
          await handle.write(batch);
          this.pendingWrites.shift();
          this.failedBatchPending = false;
          this.writeError = undefined;
        } catch (err) {
          this.recordWriteError(err);
          console.error(
            "atom-lite: session persist failed:",
            err instanceof Error ? err.message : String(err),
          );
          await this.dropHandle();
          break;
        }
      }
    } finally {
      this.drainPromise = undefined;
      if (this.pendingWrites.length > 0 && this.writeError === undefined) {
        this.drainPromise = Promise.resolve().then(() => this.drainWrites());
      }
    }
  }

  private async ensureHandle(): Promise<FileHandle> {
    if (this.handle) {
      // One identity check per batch: if the path was replaced (a directory
      // in its place, a rotated file, or a deleted log) the stale handle
      // must not silently write to an unlinked inode.
      let stat;
      try {
        stat = statSync(this.filePath);
      } catch {
        stat = undefined;
      }
      if (!stat) {
        await this.dropHandle();
      } else if (!stat.isFile()) {
        const error = new Error(
          `EISDIR: illegal operation on a directory, open '${this.filePath}'`,
        ) as NodeJS.ErrnoException;
        error.code = "EISDIR";
        throw error;
      } else if (
        !this.handleIdentity ||
        stat.dev !== this.handleIdentity.dev ||
        stat.ino !== this.handleIdentity.ino
      ) {
        await this.dropHandle();
      }
    }
    if (!this.handle) {
      ensureDir(dirname(this.filePath));
      const handle = await fsPromises.open(this.filePath, "a", 0o600);
      const stat = await handle.stat();
      this.handle = handle;
      this.handleIdentity = { dev: stat.dev, ino: stat.ino };
    }
    return this.handle;
  }

  private async dropHandle(): Promise<void> {
    const handle = this.handle;
    this.handle = undefined;
    this.handleIdentity = undefined;
    if (handle) {
      try {
        await handle.close();
      } catch {
        // the handle is already broken; reopening is the recovery path
      }
    }
  }

  private closeHandle(): void {
    const handle = this.handle;
    this.handle = undefined;
    this.handleIdentity = undefined;
    if (handle) void handle.close().catch(() => {});
  }

  private queueBacklog(): void {
    for (const pending of this.tree.entries) {
      this.persist(pending);
    }
  }

  /**
   * Persist a message-bearing event. The first such event also flushes the
   * in-memory backlog (header, session_started, plus any pre-message
   * events) in seq order, which is what brings the session file into
   * existence.
   */
  private persistNewEvent(event: SessionEvent): void {
    if (this.persisted) {
      this.persist(event);
      return;
    }
    this.persisted = true;
    this.queueBacklog();
  }

  protected persistAppended(entry: SessionEvent): void {
    if (eventToMessage(entry)) {
      this.persistNewEvent(entry);
    } else if (this.persisted) {
      this.persist(entry);
    }
  }

  protected override persistDurableAppended(entry: SessionEvent): void {
    this.persistNewEvent(entry);
  }

  get lastError(): unknown {
    return this.lastWriteError;
  }

  get degraded(): boolean {
    return this.writeError !== undefined || this.failedBatchPending;
  }

  /**
   * Wait for queued writes. A failed batch stays queued for retry, so the
   * failure is thrown once per flush attempt until the writes actually land.
   */
  async flush(): Promise<void> {
    if (!this.drainPromise && this.pendingWrites.length > 0) {
      this.drainPromise = Promise.resolve().then(() => this.drainWrites());
    }
    while (this.drainPromise) {
      const draining = this.drainPromise;
      await draining;
      if (this.drainPromise === draining) break;
    }
    if (this.writeError !== undefined) {
      const error = this.writeError;
      this.writeError = undefined;
      throw error;
    }
  }

  async truncateToMessageCount(count: number): Promise<void> {
    const target = Math.max(0, Math.floor(count));
    if (target >= activeMessageCount(this.tree.entries, this.tree.leafId))
      return;
    // Let queued writes land first; the rewrite below replaces the whole
    // file, so no dropped line may be drained afterwards.
    await this.flush().catch(() => {});
    if (!this.tree.truncateToMessageCount(target)) return;
    this.rebuildCaches();
    if (!this.persisted) return;
    await this.dropHandle();
    ensureDir(dirname(this.filePath));
    const lines = [
      ...(this.leadingHeader ? [this.leadingHeader] : []),
      ...this.tree.entries,
    ];
    writeFileSync(
      this.filePath,
      lines.map((e) => JSON.stringify(e) + "\n").join(""),
      { encoding: "utf8", mode: 0o600 },
    );
  }

  /**
   * `appendEvent` deliberately keeps non-message events in memory until the
   * first message so an unused session leaves no empty log. Extension entries
   * are different: they are state the next session must read back, so they are
   * flushed immediately even on a fresh session.
   */
  override appendDurableEvent(partial: Partial<SessionEvent>): SessionEvent {
    const before = this.tree.entries.length;
    const event = this.appendEvent(partial);
    if (!this.persisted && this.tree.entries.length > before) {
      this.persistNewEvent(event);
    }
    return event;
  }

  /** Fork this session before `entryId` through its store. */
  async forkBefore(entryId: string): Promise<JsonlSession> {
    return this.storeForCopy().forkFrom(this, entryId);
  }

  /** Clone this session's active path through its store. */
  async clone(): Promise<JsonlSession> {
    if (!hasCloneablePath(this.tree.entries, this.tree.leafId))
      throw new Error("Nothing to clone yet");
    return this.storeForCopy().cloneFrom(this);
  }

  private storeForCopy(): JsonlSessionStore {
    if (this.store instanceof JsonlSessionStore) return this.store;
    return new JsonlSessionStore(dirname(this.filePath));
  }

  // Convenience recorders.
  recordToolCallStarted(toolCall: any): SessionEvent {
    return this.appendEvent({
      type: "tool_call_started",
      toolCallId: toolCall?.id,
      name: toolCall?.name,
      arguments: toolCall?.arguments,
    });
  }

  recordToolResult(result: any): SessionEvent {
    return this.appendEvent({
      type: "tool_result",
      toolCallId: result?.toolCallId ?? result?.id,
      name: result?.name,
      content: result?.content,
      images: Array.isArray(result?.images) ? result.images : undefined,
      isError: result?.isError,
    });
  }

  recordApprovalRequested(details: any): SessionEvent {
    return this.appendEvent({ type: "approval_requested", ...details });
  }

  recordApprovalGranted(details?: any): SessionEvent {
    return this.appendEvent({ type: "approval_granted", ...(details ?? {}) });
  }

  recordApprovalDenied(details?: any): SessionEvent {
    return this.appendEvent({ type: "approval_denied", ...(details ?? {}) });
  }

  recordCompaction(summary: any): SessionEvent {
    return this.appendEvent({ type: "context_compacted", summary });
  }

  recordProviderError(error: any): SessionEvent {
    return this.appendEvent({
      type: "provider_error",
      message: error instanceof Error ? error.message : String(error),
    });
  }

  end(): SessionEvent {
    const event = this.appendEvent({ type: "session_ended" });
    this.releaseLock();
    return event;
  }

  close(): SessionEvent {
    return this.end();
  }

  /** Release the live-owner lock without ending the session. */
  releaseLock(): void {
    this.closeHandle();
    this.lock?.release();
    this.lock = undefined;
  }
}

// Logs up to this size are parsed in full for listing (exact, and cheap);
// larger logs are scanned raw for metadata and counts in one pass.
const FULL_PARSE_BYTE_LIMIT = 256 * 1024;

interface LargeLogSummary {
  workspace: string;
  provider: string;
  createdAt?: string;
  updatedAt?: string;
  title: string;
  eventCount: number;
  messageCount: number;
  parentSession?: string;
  role?: SessionRole;
}

function summarizeEvents(
  events: SessionEvent[],
  fallbackUpdatedAt: string,
): { summary: LargeLogSummary; entries: SessionEvent[] } {
  const split = splitSessionHeader(events);
  const header = split.header;
  const entries = normalizeEntries(split.entries);
  const started = entries.find((event) => event.type === "session_started");
  const baseWorkspace =
    (typeof header?.workspace === "string" ? header.workspace : undefined) ??
    (typeof started?.workspace === "string" ? started.workspace : "");
  return {
    summary: {
      workspace: sessionWorkspaceFromEvents(entries, baseWorkspace),
      provider:
        header?.provider ??
        (typeof started?.provider === "string" ? started.provider : "fake"),
      createdAt:
        header?.createdAt ??
        (typeof started?.createdAt === "string"
          ? started.createdAt
          : undefined) ??
        events[0]?.timestamp,
      updatedAt: entries[entries.length - 1]?.timestamp ?? fallbackUpdatedAt,
      title: sessionTitleFromEvents(entries),
      eventCount: events.length,
      messageCount: activeMessageCount(entries, entries.at(-1)?.id ?? null),
      parentSession:
        (typeof started?.parentSession === "string"
          ? started.parentSession
          : undefined) ?? header?.parentSession,
      role: sessionRoleOf(started?.role) ?? sessionRoleOf(header?.role),
    },
    entries,
  };
}

function summarizeScanned(
  scanned: ReturnType<typeof scanLogMetadata>,
  messageCount?: number,
): LargeLogSummary {
  const started = scanned.started;
  return {
    workspace:
      typeof scanned.directoryChanged?.directory === "string"
        ? scanned.directoryChanged.directory
        : typeof started?.workspace === "string"
          ? started.workspace
          : "",
    provider: typeof started?.provider === "string" ? started.provider : "fake",
    createdAt: scanned.createdAt,
    updatedAt: scanned.updatedAt,
    title: sessionTitleFromEvents(
      [scanned.firstUser, scanned.renamed].filter(
        (event): event is SessionEvent => event !== undefined,
      ),
    ),
    eventCount: scanned.eventCount,
    messageCount: messageCount ?? scanned.messageCount,
    parentSession: scanned.parentSession,
    role: scanned.role,
  };
}

// Metadata contract for logs past the full-parse window: one raw scan finds
// the newest rename/directory change anywhere in the log (never only the
// head/tail), so listing and resumeLatest agree with a full parse. The scan
// follows tree parent links from the serialized id/parentId tail; logs whose
// tail shape is not recognized fall back to one full parse from the same
// buffer. Search text stays lazy (full parse on demand) because listing does
// not need it.
function scanLargeLog(
  filePath: string,
  fallbackUpdatedAt: string,
  includeSearchText: boolean,
): { summary: LargeLogSummary; searchText?: string } {
  const buffer = readFileSync(filePath);
  const scanned = scanLogMetadata(buffer);
  if (
    !includeSearchText &&
    scanned.hasTreeFields &&
    scanned.treeMessageCount !== undefined
  ) {
    return {
      summary: summarizeScanned(scanned, scanned.treeMessageCount),
    };
  }
  if (scanned.hasTreeFields || includeSearchText) {
    const { summary, entries } = summarizeEvents(
      parseEventsBuffer(buffer),
      fallbackUpdatedAt,
    );
    return {
      summary,
      ...(includeSearchText ? { searchText: sessionSearchText(entries) } : {}),
    };
  }
  return { summary: summarizeScanned(scanned) };
}

/** Workspace, role, and last-event time for resumeLatest from bounded reads. */
function cheapSessionMeta(
  filePath: string,
  fallbackUpdatedAt: string,
): { workspace: string; updatedAt: string; role?: SessionRole } {
  try {
    const head = readLogHeadEvents(filePath);
    let startedWorkspace: string | undefined;
    let role: SessionRole | undefined;
    for (const event of head) {
      if (event.type !== "session_started" && event.type !== "session") {
        continue;
      }
      if (
        startedWorkspace === undefined &&
        typeof event.workspace === "string"
      ) {
        startedWorkspace = event.workspace;
      }
      if (role === undefined) role = sessionRoleOf(event.role);
    }
    const tail = readLogTailEvent(filePath);
    const updatedAt =
      typeof tail?.timestamp === "string" ? tail.timestamp : fallbackUpdatedAt;
    const directoryChanged = findLastLogEvent(
      filePath,
      (event) =>
        event.type === "session_directory_changed" &&
        typeof event.directory === "string" &&
        event.directory.length > 0,
    );
    return {
      workspace:
        typeof directoryChanged?.directory === "string"
          ? directoryChanged.directory
          : (startedWorkspace ?? ""),
      updatedAt,
      role,
    };
  } catch {
    return { workspace: "", updatedAt: fallbackUpdatedAt };
  }
}

// ---------- Store ----------

export interface JsonlSessionStoreOptions {
  rootDir?: string;
  baseDir?: string;
  dir?: string;
  path?: string;
  workspace?: string;
  /** Grace period before a dead owner's lock is reclaimed. */
  lockReclaimMs?: number;
}

interface CachedSessionLog {
  signature: string;
  summary: SessionSummary;
  searchText?: string;
}

function sessionLogSignature(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

export class JsonlSessionStore {
  rootDir: string;
  private lockReclaimMs: number | undefined;
  private readonly sessionLogCache = new Map<string, CachedSessionLog>();

  constructor(options?: string | JsonlSessionStoreOptions) {
    if (typeof options === "string") {
      this.rootDir = options;
    } else {
      this.rootDir =
        options?.rootDir ??
        options?.baseDir ??
        options?.dir ??
        options?.path ??
        defaultDataDir();
      this.lockReclaimMs = options?.lockReclaimMs;
    }
    ensureDir(this.rootDir);
  }

  private sessionPath(id: string): string {
    const filePath = resolve(this.rootDir, `${id}.jsonl`);
    // A caller-supplied id must never escape the store root (path traversal
    // through create/resume/delete). Session logs live directly in the root.
    if (dirname(filePath) !== resolve(this.rootDir)) {
      throw new Error(`invalid session id: ${JSON.stringify(id)}`);
    }
    return filePath;
  }

  create(...args: any[]): JsonlSession {
    let opts: any = {};
    if (typeof args[0] === "string") {
      opts.workspace = args[0];
      opts.provider = args[1];
      if (args[2]) opts.id = args[2];
    } else if (args[0] && typeof args[0] === "object") {
      opts = { ...args[0] };
    }
    const workspace = opts.workspace ?? opts.cwd ?? process.cwd();
    const provider = opts.provider ?? opts.providerProfile ?? "fake";
    const id = opts.id ?? opts.sessionId ?? randomUUID();
    const filePath = opts.filePath ?? this.sessionPath(id);

    const lock = acquireSessionLock(`${filePath}.lock`, id, {
      reclaimAfterMs: this.lockReclaimMs,
    });
    try {
      return new JsonlSession({
        id,
        workspace,
        provider,
        filePath,
        parentSession:
          typeof opts.parentSession === "string"
            ? opts.parentSession
            : undefined,
        role: sessionRoleOf(opts.role),
        store: this,
        lock,
      });
    } catch (err) {
      lock.release();
      throw err;
    }
  }

  createSession(...args: any[]): JsonlSession {
    return this.create(...args);
  }

  newSession(...args: any[]): JsonlSession {
    return this.create(...args);
  }

  start(...args: any[]): JsonlSession {
    return this.create(...args);
  }

  resume(id: string): JsonlSession | undefined {
    return this.resumeSession(id);
  }

  resumeSession(id: string): JsonlSession | undefined {
    const filePath = this.sessionPath(id);
    // Take the lock before checking the file: a session that is open but has
    // not written its first message has no JSONL file yet, and it must still
    // refuse a second owner.
    const lock = acquireSessionLock(`${filePath}.lock`, id, {
      reclaimAfterMs: this.lockReclaimMs,
    });
    try {
      if (!existsSync(filePath)) {
        lock.release();
        return undefined;
      }
      const { events, dropped, validBytes, endsWithNewline } =
        recoverTail(filePath);
      if (dropped > 0) {
        truncateSync(filePath, validBytes);
        console.warn(
          `atom-lite: repaired session ${id}: dropped ${dropped} byte(s) of torn tail`,
        );
      }
      if (validBytes > 0 && !endsWithNewline) {
        appendFileSync(filePath, "\n");
      }
      // Derive workspace/provider from a leading versioned header or from
      // session_started (which carries the header fields on our logs); the
      // newest directory change in the log wins. Workspace derivation is
      // session-wide (all entries), not active-branch scoped.
      const split = splitSessionHeader(events);
      const started = split.entries.find((e) => e.type === "session_started");
      const baseWorkspace =
        (typeof split.header?.workspace === "string"
          ? split.header.workspace
          : undefined) ??
        (typeof started?.workspace === "string"
          ? started.workspace
          : process.cwd());
      const workspace = sessionWorkspaceFromEvents(
        split.entries,
        baseWorkspace,
      );
      const provider =
        split.header?.provider ??
        (typeof started?.provider === "string" ? started.provider : "fake");
      return new JsonlSession({
        id,
        workspace,
        provider,
        filePath,
        events,
        header: split.header,
        store: this,
        lock,
      });
    } catch (err) {
      lock.release();
      throw err;
    }
  }

  load(id: string): JsonlSession | undefined {
    return this.resumeSession(id);
  }

  open(id: string): JsonlSession | undefined {
    return this.resumeSession(id);
  }

  get(id: string): JsonlSession | undefined {
    return this.resumeSession(id);
  }

  resumeLatest(workspace?: string): JsonlSession | undefined {
    // Stat-first selection: workspace and recency come from targeted line
    // reads, so only the winning log is ever parsed in full (by resume).
    const candidates: Array<{ id: string; updatedAt: string }> = [];
    let files: string[] = [];
    try {
      files = readdirSync(this.rootDir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      files = [];
    }
    for (const f of files) {
      const filePath = join(this.rootDir, f);
      let stat;
      try {
        stat = statSync(filePath);
      } catch {
        continue;
      }
      const fallbackUpdatedAt = stat.mtime.toISOString();
      const meta = cheapSessionMeta(filePath, fallbackUpdatedAt);
      if (meta.role === "subagent") continue;
      if (workspace && meta.workspace !== workspace) continue;
      candidates.push({
        id: f.replace(/\.jsonl$/, ""),
        updatedAt: meta.updatedAt,
      });
    }
    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return this.resumeSession(candidates[0].id);
  }

  resumeMostRecent(workspace?: string): JsonlSession | undefined {
    return this.resumeLatest(workspace);
  }

  continue(workspace?: string): JsonlSession | undefined {
    return this.resumeLatest(workspace);
  }

  list(
    workspace?: string,
    options?: { searchText?: boolean },
  ): SessionSummary[] {
    return this.listSessions(workspace, options);
  }

  listSessions(
    workspace?: string,
    options?: { searchText?: boolean },
  ): SessionSummary[] {
    const includeSearchText = options?.searchText === true;
    const out: SessionSummary[] = [];
    let files: string[] = [];
    try {
      files = readdirSync(this.rootDir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      files = [];
    }
    const seen = new Set<string>();
    for (const f of files) {
      const id = f.replace(/\.jsonl$/, "");
      const filePath = join(this.rootDir, f);
      let stat: Stats;
      try {
        stat = statSync(filePath);
      } catch {
        continue;
      }
      seen.add(filePath);
      const signature = sessionLogSignature(stat);
      let cached = this.sessionLogCache.get(filePath);
      if (!cached || cached.signature !== signature) {
        cached = this.createSessionLog(id, filePath, stat, includeSearchText);
        this.sessionLogCache.set(filePath, cached);
      }
      if (includeSearchText && cached.searchText === undefined) {
        cached.searchText = this.loadSearchText(filePath);
      }
      const summary = cached.summary;
      if (summary.role === "subagent") continue;
      // A workspace-scoped listing only includes logs that prove they belong
      // to that workspace. A log with no workspace metadata is not offered
      // anywhere, rather than leaking into every workspace.
      if (workspace && summary.workspace !== workspace) continue;
      const entry: SessionSummary = {
        ...summary,
        workspace: summary.workspace || workspace || "",
      };
      this.attachLazySearchText(entry, cached, filePath);
      out.push(entry);
    }
    for (const filePath of this.sessionLogCache.keys()) {
      if (!seen.has(filePath)) this.sessionLogCache.delete(filePath);
    }
    // Sort by updatedAt desc.
    out.sort((a, b) => {
      const ta = a.updatedAt ?? "";
      const tb = b.updatedAt ?? "";
      return tb.localeCompare(ta);
    });
    return out;
  }

  private createSessionLog(
    id: string,
    filePath: string,
    stat: Stats,
    includeSearchText = false,
  ): CachedSessionLog {
    const signature = sessionLogSignature(stat);
    const fallbackUpdatedAt = stat.mtime.toISOString();
    if (stat.size > FULL_PARSE_BYTE_LIMIT) {
      try {
        const result = scanLargeLog(
          filePath,
          fallbackUpdatedAt,
          includeSearchText,
        );
        return {
          signature,
          summary: this.toSessionSummary(
            id,
            filePath,
            result.summary,
            fallbackUpdatedAt,
          ),
          ...(result.searchText !== undefined
            ? { searchText: result.searchText }
            : {}),
        };
      } catch {
        return {
          signature,
          summary: {
            id,
            workspace: "",
            provider: "fake",
            createdAt: undefined,
            updatedAt: fallbackUpdatedAt,
            filePath,
            title: sessionTitleFromEvents([]),
            eventCount: 0,
            messageCount: 0,
          },
        };
      }
    }
    let rawEvents: SessionEvent[] = [];
    try {
      rawEvents = recoverTail(filePath).events;
    } catch {
      rawEvents = [];
    }
    const { summary, entries } = summarizeEvents(rawEvents, fallbackUpdatedAt);
    return {
      signature,
      summary: this.toSessionSummary(id, filePath, summary, fallbackUpdatedAt),
      ...(includeSearchText ? { searchText: sessionSearchText(entries) } : {}),
    };
  }

  private toSessionSummary(
    id: string,
    filePath: string,
    summary: LargeLogSummary,
    fallbackUpdatedAt: string,
  ): SessionSummary {
    return {
      id,
      workspace: summary.workspace,
      provider: summary.provider,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt ?? fallbackUpdatedAt,
      filePath,
      title: summary.title,
      eventCount: summary.eventCount,
      messageCount: summary.messageCount,
      parentSession: summary.parentSession,
      role: summary.role,
    };
  }

  private loadSearchText(filePath: string): string {
    try {
      return sessionSearchText(parseJsonlEvents(filePath));
    } catch {
      return "";
    }
  }

  private attachLazySearchText(
    entry: SessionSummary,
    cached: CachedSessionLog,
    filePath: string,
  ): void {
    // Deep search text stays exact but is materialized only when a consumer
    // reads it (search reads searchText; the CLI table reads the summary).
    Object.defineProperty(entry, "searchText", {
      enumerable: true,
      configurable: true,
      get: () => {
        let text = cached.searchText;
        if (text === undefined) {
          text = this.loadSearchText(filePath);
          cached.searchText = text;
        }
        Object.defineProperty(entry, "searchText", {
          value: text,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        return text;
      },
    });
  }

  recent(workspace?: string): SessionSummary[] {
    return this.listSessions(workspace);
  }

  /**
   * Delete session files last modified before `days` ago. Returns the ids
   * removed. Compaction of the directory happens in-place, newest-first tie
   * break is irrelevant (mtime decides).
   */
  pruneOldSessions(days: number): string[] {
    const cutoff = Date.now() - Math.max(0, days) * 24 * 60 * 60 * 1000;
    const removed: string[] = [];
    let files: string[] = [];
    try {
      files = readdirSync(this.rootDir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      return removed;
    }
    for (const f of files) {
      const filePath = join(this.rootDir, f);
      let stat;
      try {
        stat = statSync(filePath);
      } catch {
        continue;
      }
      if (stat.mtimeMs >= cutoff) continue;
      const id = f.replace(/\.jsonl$/, "");
      const lockPath = `${filePath}.lock`;
      if (isSessionLockLive(lockPath)) continue;
      let lock: SessionLock;
      try {
        lock = acquireSessionLock(lockPath, id, {
          reclaimAfterMs: this.lockReclaimMs,
        });
      } catch {
        continue;
      }
      try {
        unlinkSync(filePath);
        removed.push(id);
      } catch {
        // A file we cannot delete now is judged during the next startup.
      } finally {
        lock.release();
      }
    }
    return removed;
  }

  all(): SessionSummary[] {
    return this.listSessions();
  }

  /**
   * Delete one session log. The temporary lock refuses the delete while a
   * live owner (the TUI or another server) holds the session.
   */
  deleteSession(id: string): boolean {
    const filePath = this.sessionPath(id);
    if (!existsSync(filePath)) return false;
    const lock = acquireSessionLock(`${filePath}.lock`, id);
    try {
      if (!existsSync(filePath)) return false;
      unlinkSync(filePath);
      return true;
    } finally {
      lock.release();
    }
  }

  async appendEvent(
    sessionId: string,
    partial: Partial<SessionEvent>,
  ): Promise<SessionEvent | undefined> {
    const session = this.resumeSession(sessionId);
    if (!session) return undefined;
    try {
      const event = session.appendEvent(partial);
      await session.flush();
      return event;
    } finally {
      session.releaseLock();
    }
  }

  async append(sessionId: string, partial: any): Promise<any> {
    return this.appendEvent(sessionId, partial);
  }

  /**
   * Create a new session containing the history before `entryId` (the
   * root-to-parent path), linked to the source as its parent session. The
   * source is flushed first and never modified; its lock stays held. The
   * caller owns the session switch (release the source lock after taking
   * ownership of the returned session). On failure the partial new session
   * file and lock are removed and the error propagates.
   */
  async forkFrom(source: JsonlSession, entryId: string): Promise<JsonlSession> {
    const entry = source.getEntry(entryId);
    if (!entry) {
      throw new Error(`unknown session entry id: ${JSON.stringify(entryId)}`);
    }
    const targetId = typeof entry.parentId === "string" ? entry.parentId : null;
    await source.flush();
    return this.createCopiedSession(source, targetId);
  }

  /**
   * Create a new session containing only the source's active path up to its
   * current leaf. Requires a leaf; throws "Nothing to clone yet" otherwise.
   * Flush, lineage, lock, and failure-cleanup semantics match `forkFrom`.
   */
  async cloneFrom(source: JsonlSession): Promise<JsonlSession> {
    const leafId = source.getLeafId();
    if (!hasCloneablePath(source.getEntries(), leafId))
      throw new Error("Nothing to clone yet");
    await source.flush();
    return this.createCopiedSession(source, leafId);
  }

  private async createCopiedSession(
    source: JsonlSession,
    targetId: string | null,
  ): Promise<JsonlSession> {
    const newId = randomUUID();
    const filePath = this.sessionPath(newId);
    const copied = copyEntriesForNewSession(
      source.getEntries(),
      targetId,
      newId,
      source.id,
      {
        workspace: source.workspace,
        provider: source.provider,
        ensureHeader: true,
      },
    );
    const header = createSessionHeader({
      id: newId,
      workspace: source.workspace,
      provider: source.provider,
      parentSession: source.id,
    });
    const lock = acquireSessionLock(`${filePath}.lock`, newId, {
      reclaimAfterMs: this.lockReclaimMs,
    });
    let session: JsonlSession | undefined;
    try {
      session = new JsonlSession({
        id: newId,
        workspace: source.workspace,
        provider: source.provider,
        filePath,
        events: copied,
        header,
        parentSession: source.id,
        queueInitialLog: true,
        store: this,
        lock,
      });
      await session.flush();
      return session;
    } catch (err) {
      session?.releaseLock();
      lock.release();
      try {
        unlinkSync(filePath);
      } catch {
        // No partial file was written.
      }
      try {
        unlinkSync(`${filePath}.lock`);
      } catch {
        // best effort cleanup
      }
      throw err;
    }
  }
}

// Aliases for compatibility.
export const SessionStore = JsonlSessionStore;
export const FileSessionStore = JsonlSessionStore;
export const DurableSessionStore = JsonlSessionStore;
export const PersistentSessionStore = JsonlSessionStore;

export const DurableSession = JsonlSession;
export const FileSession = JsonlSession;
export const PersistentSession = JsonlSession;

// Back-compat: a "store" default export not needed.
