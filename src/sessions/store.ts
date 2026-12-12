import {
  existsSync,
  mkdirSync,
  readFileSync,
  appendFileSync,
  readdirSync,
  statSync,
  truncateSync,
  unlinkSync,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { promises as fsPromises } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import type { Message } from "../types.js";
import type { SessionEvent, SessionSummary } from "./events.js";
import { isMessage, messageToEvent, eventToMessage, nowIso } from "./events.js";
import { userConfigDir } from "../config/paths.js";
import {
  countLogLines,
  lastEventOfType,
  lastValidEvent,
  parseEventLines,
  readHeadBuffer,
  readTailBuffer,
  parseJsonlEvents,
  recoverTail,
} from "./recovery.js";
import { acquireSessionLock, type SessionLock } from "./lock.js";
import {
  sessionMessageCount,
  sessionSearchText,
  sessionTitleFromEvents,
} from "./search.js";
import { sessionWorkspaceFromEvents } from "./history.js";

export interface Session {
  readonly id: string;
  workspace: string;
  readonly provider: string;
  messages: Message[];
  /**
   * Full event log. Durable sessions reload it from the JSONL file; the
   * in-memory session records it as messages arrive. The web client renders
   * session history from it.
   */
  events: SessionEvent[];
  appendMessage(message: Message): void;
  /** Release the one-live-owner lock, when this session holds one. */
  releaseLock?(): void;
  // Back-compat alias.
  append?(message: Message): void;
  /**
   * Durable sessions only: append a raw event to the JSONL log. Ephemeral
   * (in-memory) sessions do not implement it and callers must guard.
   */
  appendEvent?(event: unknown): void;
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
}

export class InMemorySession implements Session {
  readonly id: string;
  workspace: string;
  readonly provider: string;
  messages: Message[] = [];
  events: SessionEvent[] = [];
  private seq = 0;

  constructor(id: string, workspace: string, provider = "fake") {
    this.id = id;
    this.workspace = workspace;
    this.provider = provider;
  }

  appendMessage(message: Message): void {
    this.messages.push(message);
    this.events.push(messageToEvent(message, this.id, ++this.seq));
  }
  append(message: Message): void {
    this.appendMessage(message);
  }
  appendEvent(event: unknown): SessionEvent {
    const partial =
      event && typeof event === "object"
        ? (event as Partial<SessionEvent>)
        : ({} as Partial<SessionEvent>);
    const ev: SessionEvent = {
      timestamp: nowIso(),
      sessionId: this.id,
      seq: ++this.seq,
      type: typeof partial.type === "string" ? partial.type : "event",
      ...partial,
    };
    ev.timestamp = partial.timestamp ?? ev.timestamp;
    ev.sessionId = this.id;
    ev.seq = typeof partial.seq === "number" ? partial.seq : ev.seq;
    this.events.push(ev);
    const message = eventToMessage(ev);
    if (message) this.messages.push(message);
    return ev;
  }
  async flush(): Promise<void> {
    // no-op
  }
}

// ---------- JSONL durable session ----------

export interface JsonlSessionOptions {
  id: string;
  workspace: string;
  provider?: string;
  filePath: string;
  events?: SessionEvent[];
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

export class JsonlSession implements Session {
  readonly id: string;
  workspace: string;
  readonly provider: string;
  readonly filePath: string;
  messages: Message[] = [];
  events: SessionEvent[] = [];
  private seq: number;
  private store: any;
  private pendingWrites: string[] = [];
  private drainPromise: Promise<void> | undefined;
  private handle: FileHandle | undefined;
  private handleIdentity: { dev: number; ino: number } | undefined;
  private writeError: unknown;
  private lastWriteError: unknown;
  private persisted = false;
  private lock?: SessionLock;

  constructor(options: JsonlSessionOptions) {
    this.id = options.id;
    this.workspace = options.workspace;
    this.provider = options.provider ?? "fake";
    this.filePath = options.filePath;
    this.store = options.store;
    this.lock = options.lock;
    this.seq = 0;

    const events = options.events ?? [];
    const resumed = events.length > 0;
    // Replay events.
    for (const ev of events) {
      this.events.push(ev);
      if (typeof ev.seq === "number" && ev.seq > this.seq) this.seq = ev.seq;
      const msg = eventToMessage(ev);
      if (msg) this.messages.push(msg);
    }

    // Ensure session_started exists.
    let started: SessionEvent | undefined;
    if (!events.some((e) => e.type === "session_started")) {
      started = {
        type: "session_started",
        timestamp: nowIso(),
        sessionId: this.id,
        seq: ++this.seq,
        workspace: this.workspace,
        provider: this.provider,
      };
      this.events.push(started);
    }

    // A resumed session already has a log on disk, so a synthesized start
    // event is written immediately. A new session stays in memory until its
    // first message, so creating one and quitting leaves no empty log.
    this.persisted = resumed;
    if (started && resumed) {
      this.persist(started);
    }
  }

  private recordWriteError(error: unknown): void {
    this.writeError ??= error;
    this.lastWriteError = error;
  }

  private persist(event: SessionEvent): void {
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
        const batch = this.pendingWrites.splice(0).join("");
        try {
          const handle = await this.ensureHandle();
          await handle.write(batch);
        } catch (err) {
          this.recordWriteError(err);
          console.error(
            "atom-lite: session persist failed:",
            err instanceof Error ? err.message : String(err),
          );
          await this.dropHandle();
        }
      }
    } finally {
      this.drainPromise = undefined;
      if (this.pendingWrites.length > 0) {
        this.drainPromise = this.drainWrites();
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

  /**
   * Persist a message-bearing event. The first such event also flushes the
   * in-memory backlog (session_started plus any pre-message events) in seq
   * order, which is what brings the session file into existence.
   */
  private persistNewEvent(event: SessionEvent): void {
    if (this.persisted) {
      this.persist(event);
      return;
    }
    this.persisted = true;
    for (const pending of this.events) {
      this.persist(pending);
    }
  }

  get lastError(): unknown {
    return this.lastWriteError;
  }

  get degraded(): boolean {
    return this.writeError !== undefined;
  }

  /**
   * Wait for queued writes. The first failure since the previous flush is
   * thrown once and then drained, so the queue keeps running and a later
   * flush resolves once writes succeed again.
   */
  async flush(): Promise<void> {
    let draining = this.drainPromise;
    while (draining) {
      await draining;
      draining = this.drainPromise;
    }
    if (this.writeError !== undefined) {
      const error = this.writeError;
      this.writeError = undefined;
      throw error;
    }
  }

  append(message: Message): void {
    this.appendMessage(message);
  }

  appendMessage(message: Message): void {
    this.messages.push(message);
    const ev = messageToEvent(message, this.id, ++this.seq);
    this.events.push(ev);
    this.persistNewEvent(ev);
  }

  appendEvent(partial: Partial<SessionEvent>): SessionEvent {
    const ev: SessionEvent = {
      timestamp: nowIso(),
      sessionId: this.id,
      seq: ++this.seq,
      type: (partial as any).type ?? "event",
      ...partial,
    };
    // Ensure seq/timestamp/sessionId not overridden by partial? Allow partial to set? Keep ours precedence:
    ev.timestamp = (partial as any).timestamp ?? ev.timestamp;
    ev.sessionId = (partial as any).sessionId ?? this.id;
    ev.seq =
      typeof (partial as any).seq === "number" ? (partial as any).seq : ev.seq;
    this.events.push(ev);

    const msg = eventToMessage(ev);
    if (msg) {
      this.messages.push(msg);
      this.persistNewEvent(ev);
    } else if (this.persisted) {
      this.persist(ev);
    }
    return ev;
  }

  /**
   * `appendEvent` deliberately keeps non-message events in memory until the
   * first message so an unused session leaves no empty log. Extension entries
   * are different: they are state the next session must read back, so they are
   * flushed immediately even on a fresh session.
   */
  appendDurableEvent(partial: Partial<SessionEvent>): SessionEvent {
    const before = this.events.length;
    const event = this.appendEvent(partial);
    if (!this.persisted && this.events.length > before) {
      this.persistNewEvent(event);
    }
    return event;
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
// larger logs contribute head/tail events plus targeted line extraction, so
// listing cost stops scaling with total stored bytes.
const FULL_PARSE_BYTE_LIMIT = 256 * 1024;
const HEAD_BYTE_LIMIT = 64 * 1024;
const TAIL_BYTE_LIMIT = 64 * 1024;

const hasDirectory = (event: SessionEvent): boolean =>
  typeof event.directory === "string" && event.directory.length > 0;

interface LargeLogSummary {
  workspace: string;
  provider: string;
  createdAt?: string;
  updatedAt?: string;
  title: string;
}

const hasRenameTitle = (event: SessionEvent): boolean =>
  typeof event.title === "string" && event.title.trim() !== "";

// Metadata contract for logs past the full-parse window: workspace, title,
// provider, and timestamps come from the head and tail windows (the newest
// directory change or rename inside either window wins, otherwise the
// session's starting values). Counts and search text stay exact but are
// materialized lazily by listSessions, so listing itself reads only the
// windows.
function summarizeLargeLog(
  filePath: string,
  fallbackUpdatedAt: string,
): LargeLogSummary {
  const headBuffer = readHeadBuffer(filePath, HEAD_BYTE_LIMIT);
  const tailBuffer = readTailBuffer(filePath, TAIL_BYTE_LIMIT);
  const headEvents = parseEventLines(headBuffer);
  const started = headEvents.find((event) => event.type === "session_started");
  const directoryChange =
    lastEventOfType(tailBuffer, "session_directory_changed", hasDirectory) ??
    lastEventOfType(headBuffer, "session_directory_changed", hasDirectory);
  const workspace = directoryChange
    ? (directoryChange.directory as string)
    : typeof started?.workspace === "string"
      ? started.workspace
      : "";
  const renamed =
    lastEventOfType(tailBuffer, "session_renamed", hasRenameTitle) ??
    lastEventOfType(headBuffer, "session_renamed", hasRenameTitle);
  const firstUser = headEvents.find((event) => event.type === "user_message");
  const title = sessionTitleFromEvents(
    [firstUser, renamed].filter(
      (event): event is SessionEvent => event !== undefined,
    ),
  );
  return {
    workspace,
    provider: (started?.provider as string | undefined) ?? "fake",
    createdAt: headEvents[0]?.timestamp,
    updatedAt:
      lastValidEvent(tailBuffer)?.timestamp ??
      headEvents.at(-1)?.timestamp ??
      fallbackUpdatedAt,
    title,
  };
}

/** Workspace and last-event time from the head/tail windows, no full parse. */
function cheapSessionMeta(
  filePath: string,
  fallbackUpdatedAt: string,
): { workspace: string; updatedAt: string } {
  const headBuffer = readHeadBuffer(filePath, HEAD_BYTE_LIMIT);
  const tailBuffer = readTailBuffer(filePath, TAIL_BYTE_LIMIT);
  const directoryChange =
    lastEventOfType(tailBuffer, "session_directory_changed", hasDirectory) ??
    lastEventOfType(headBuffer, "session_directory_changed", hasDirectory);
  let workspace = directoryChange ? (directoryChange.directory as string) : "";
  if (!workspace) {
    const started = parseEventLines(headBuffer).find(
      (event) => event.type === "session_started",
    );
    workspace = typeof started?.workspace === "string" ? started.workspace : "";
  }
  return {
    workspace,
    updatedAt: lastValidEvent(tailBuffer)?.timestamp ?? fallbackUpdatedAt,
  };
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

export class JsonlSessionStore {
  rootDir: string;
  private lockReclaimMs: number | undefined;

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
      // Derive workspace/provider from events; the newest directory change wins.
      const started = events.find((e) => e.type === "session_started") as any;
      const workspace = sessionWorkspaceFromEvents(
        events,
        typeof started?.workspace === "string"
          ? started.workspace
          : process.cwd(),
      );
      const provider = started?.provider ?? "fake";
      return new JsonlSession({
        id,
        workspace,
        provider,
        filePath,
        events,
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

  list(workspace?: string): SessionSummary[] {
    return this.listSessions(workspace);
  }

  listSessions(workspace?: string): SessionSummary[] {
    const out: SessionSummary[] = [];
    let files: string[] = [];
    try {
      files = readdirSync(this.rootDir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      files = [];
    }
    for (const f of files) {
      const id = f.replace(/\.jsonl$/, "");
      const filePath = join(this.rootDir, f);
      let stat;
      try {
        stat = statSync(filePath);
      } catch {
        continue;
      }
      if (stat.size > FULL_PARSE_BYTE_LIMIT) {
        let summary: LargeLogSummary;
        try {
          summary = summarizeLargeLog(filePath, stat.mtime.toISOString());
        } catch {
          summary = {
            workspace: "",
            provider: "fake",
            createdAt: undefined,
            updatedAt: stat.mtime.toISOString(),
            title: sessionTitleFromEvents([]),
          };
        }
        // A workspace-scoped listing only includes logs that prove they belong
        // to that workspace. A log with no workspace metadata is not offered
        // anywhere, rather than leaking into every workspace.
        if (workspace && summary.workspace !== workspace) continue;
        const entry: SessionSummary = {
          id,
          workspace: summary.workspace || workspace || "",
          provider: summary.provider,
          createdAt: summary.createdAt,
          updatedAt: summary.updatedAt,
          filePath,
          title: summary.title,
        };
        // Counts and deep search text stay exact for large logs, but are
        // materialized only when a consumer reads them (the CLI table reads
        // messageCount, search reads searchText); a plain listing never pays
        // for the full-file scan or parse.
        let counts: { eventCount: number; messageCount: number } | undefined;
        const loadCounts = () => {
          counts ??= (() => {
            try {
              return countLogLines(readFileSync(filePath));
            } catch {
              return { eventCount: 0, messageCount: 0 };
            }
          })();
          return counts;
        };
        Object.defineProperties(entry, {
          eventCount: {
            enumerable: true,
            configurable: true,
            get() {
              const value = loadCounts().eventCount;
              Object.defineProperty(entry, "eventCount", {
                value,
                enumerable: true,
                writable: true,
                configurable: true,
              });
              return value;
            },
          },
          messageCount: {
            enumerable: true,
            configurable: true,
            get() {
              const value = loadCounts().messageCount;
              Object.defineProperty(entry, "messageCount", {
                value,
                enumerable: true,
                writable: true,
                configurable: true,
              });
              return value;
            },
          },
          searchText: {
            enumerable: true,
            configurable: true,
            get() {
              let text = "";
              try {
                text = sessionSearchText(parseJsonlEvents(filePath));
              } catch {
                text = "";
              }
              Object.defineProperty(entry, "searchText", {
                value: text,
                enumerable: true,
                writable: true,
                configurable: true,
              });
              return text;
            },
          },
        });
        out.push(entry);
        continue;
      }
      let events: SessionEvent[] = [];
      try {
        events = parseJsonlEvents(filePath);
      } catch {
        events = [];
      }
      const started = events.find((e) => e.type === "session_started") as any;
      const ws = sessionWorkspaceFromEvents(
        events,
        typeof started?.workspace === "string" ? started.workspace : "",
      );
      // A workspace-scoped listing only includes logs that prove they belong
      // to that workspace. A log with no workspace metadata is not offered
      // anywhere, rather than leaking into every workspace.
      if (workspace && ws !== workspace) continue;
      out.push({
        id,
        workspace: ws || workspace || "",
        provider: started?.provider ?? "fake",
        createdAt: events[0]?.timestamp,
        updatedAt:
          events[events.length - 1]?.timestamp ?? stat.mtime.toISOString(),
        eventCount: events.length,
        filePath,
        title: sessionTitleFromEvents(events),
        messageCount: sessionMessageCount(events),
        searchText: sessionSearchText(events),
      });
    }
    // Sort by updatedAt desc.
    out.sort((a, b) => {
      const ta = a.updatedAt ?? "";
      const tb = b.updatedAt ?? "";
      return tb.localeCompare(ta);
    });
    return out;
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
      try {
        unlinkSync(filePath);
        // The owner lock dies with its log.
        try {
          unlinkSync(`${filePath}.lock`);
        } catch {
          // no lock, or it is already gone
        }
        removed.push(f.replace(/\.jsonl$/, ""));
      } catch {
        // A file we cannot delete now is judged during the next startup.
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
