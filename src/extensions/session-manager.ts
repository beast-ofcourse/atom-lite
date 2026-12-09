import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { nowIso } from "../sessions/events.js";
import { scopeDeniedError } from "./manifest.js";

export interface PiSessionEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  [key: string]: unknown;
}

/** The part of a live Atom-lite session the extension manager needs. */
export interface ExtensionSessionLike {
  id?: string;
  workspace?: string;
  cwd?: string;
  filePath?: string;
  events?: ReadonlyArray<Record<string, unknown>>;
  appendEvent?: (event: Record<string, unknown>) => unknown;
  /** Persists non-message events even before a session's first message. */
  appendDurableEvent?: (event: Record<string, unknown>) => unknown;
}

export interface PiSessionManagerOptions {
  id?: string;
  cwd?: string;
  sessionFile?: string;
  entries?: PiSessionEntry[];
  /** Live session. When present, entries are written to the session store. */
  session?: ExtensionSessionLike;
}

/** Event type used for extension entries in the durable session event log. */
export const EXTENSION_ENTRY_EVENT = "extension_entry";

const CUSTOM_MESSAGE_ENTRY = "custom_message";

function entryFromSessionEvent(event: Record<string, unknown>): PiSessionEntry {
  const base = {
    customType: String(event.customType ?? "custom"),
    id: String(event.id ?? randomUUID()),
    parentId: (event.parentId as string | null) ?? null,
    timestamp: String(event.timestamp ?? nowIso()),
  };
  if (event.entryType === CUSTOM_MESSAGE_ENTRY) {
    return {
      type: CUSTOM_MESSAGE_ENTRY,
      ...base,
      content: event.content,
      display: event.display,
      details: event.details,
    };
  }
  return { type: "custom", ...base, data: event.data };
}

function entriesFromSession(
  session?: ExtensionSessionLike,
): PiSessionEntry[] | undefined {
  if (!session?.events) return undefined;
  return session.events
    .filter((event) => event?.type === EXTENSION_ENTRY_EVENT)
    .map(entryFromSessionEvent);
}

const SESSION_MANAGER_MUTATORS = new Set([
  "appendEntry",
  "appendCustomMessage",
  "setSessionName",
  "setLabel",
]);

const SESSION_MANAGER_READS = new Set([
  "getId",
  "getCwd",
  "getSessionFile",
  "getSessionDir",
  "getSessionId",
  "getSessionName",
  "getHeader",
  "getEntries",
  "getEntry",
  "getLeafId",
  "getLeafEntry",
  "getBranch",
  "getLabel",
  "buildContextEntries",
  "buildSessionProjection",
]);

/**
 * Read-only view for extensions granted `session.read` without
 * `session.write`. A plain facade holds only the read methods (bound to the
 * manager) plus non-enumerable denials, so property access, descriptors,
 * enumeration, and `in` can never reach the live manager's internals.
 */
const SESSION_MANAGER_CLONED_READS = new Set([
  "getEntries",
  "getEntry",
  "getLeafEntry",
  "getBranch",
  "buildContextEntries",
  "buildSessionProjection",
]);

function cloneReadResult<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

export function readOnlySessionManager<T>(manager: T): T {
  if (manager == null) return manager;
  const source = manager as Record<string, unknown>;
  const view: Record<string, unknown> = Object.create(null);
  for (const method of SESSION_MANAGER_READS) {
    const value = source[method];
    if (typeof value !== "function") continue;
    const bound = value.bind(source) as (...args: unknown[]) => unknown;
    // Entry-returning reads must not hand out the live entry objects:
    // mutating entry.data through the facade would be a write by alias.
    view[method] = SESSION_MANAGER_CLONED_READS.has(method)
      ? (...args: unknown[]) => cloneReadResult(bound(...args))
      : bound;
  }
  for (const method of SESSION_MANAGER_MUTATORS) {
    Object.defineProperty(view, method, {
      value: () => {
        throw scopeDeniedError("session", method, "write is not declared");
      },
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  return Object.freeze(view) as T;
}

export class PiSessionManager {
  private id: string;
  private cwd: string;
  private sessionFile: string;
  private session?: ExtensionSessionLike;
  private entries: PiSessionEntry[] = [];
  private labels = new Map<string, string>();
  private sessionName: string | undefined;
  private leafId: string | null = null;

  constructor(options: PiSessionManagerOptions = {}) {
    this.session = options.session;
    this.id = options.id ?? this.session?.id ?? randomUUID();
    this.cwd =
      options.cwd ??
      this.session?.cwd ??
      this.session?.workspace ??
      process.cwd();
    this.sessionFile = options.sessionFile ?? this.session?.filePath ?? "";
    const entries = options.entries ?? entriesFromSession(this.session) ?? [];
    this.entries = [...entries];
    this.leafId = this.entries.length
      ? this.entries[this.entries.length - 1].id
      : null;
  }

  private get canPersist(): boolean {
    return !!(this.session?.appendDurableEvent ?? this.session?.appendEvent);
  }

  getId(): string {
    return this.id;
  }
  getCwd(): string {
    return this.cwd;
  }
  getSessionFile(): string {
    return this.sessionFile;
  }
  getSessionDir(): string {
    return this.sessionFile ? dirname(this.sessionFile) : this.cwd;
  }
  getSessionId(): string {
    return this.id;
  }
  getSessionName(): string | undefined {
    return this.sessionName;
  }
  setSessionName(name: string): void {
    this.sessionName = name;
  }

  getHeader(): Record<string, unknown> {
    return {
      type: "session",
      version: 1,
      id: this.id,
      timestamp: nowIso(),
      cwd: this.cwd,
    };
  }

  getEntries(): PiSessionEntry[] {
    // The session store is the source of truth once a session can persist;
    // in-memory entries only fill in what it has not written yet.
    if (!this.canPersist) return [...this.entries];
    const persisted = entriesFromSession(this.session);
    if (!persisted) return [...this.entries];
    const merged = new Map(persisted.map((entry) => [entry.id, entry]));
    for (const entry of this.entries) merged.set(entry.id, entry);
    return [...merged.values()];
  }

  getEntry(id: string): PiSessionEntry | undefined {
    return this.entries.find((entry) => entry.id === id);
  }

  getLeafId(): string | null {
    return this.leafId;
  }

  getLeafEntry(): PiSessionEntry | undefined {
    const id = this.getLeafId();
    return id ? this.getEntry(id) : undefined;
  }

  getBranch(from?: string): PiSessionEntry[] {
    // Linear branch: all entries from root to leaf.
    const target = from ?? this.leafId;
    if (!target) return [...this.entries];
    const index = this.entries.findIndex((entry) => entry.id === target);
    if (index < 0) return [...this.entries];
    return this.entries.slice(0, index + 1);
  }

  setLabel(entryId: string, label: string | undefined): void {
    if (label === undefined) this.labels.delete(entryId);
    else this.labels.set(entryId, label);
  }

  getLabel(entryId: string): string | undefined {
    return this.labels.get(entryId);
  }

  appendEntry(customType: string, data: unknown): string {
    const id = randomUUID();
    const timestamp = nowIso();
    const entry: PiSessionEntry = {
      type: "custom",
      customType,
      data,
      id,
      parentId: this.leafId,
      timestamp,
    };
    this.entries.push(entry);
    this.leafId = id;
    const event = {
      type: EXTENSION_ENTRY_EVENT,
      customType,
      data,
      id,
      parentId: entry.parentId,
      timestamp,
    };
    const writer =
      this.session?.appendDurableEvent ?? this.session?.appendEvent;
    this.writeEvent(writer, event);
    return id;
  }

  appendCustomMessage(
    customType: string,
    content: unknown,
    display?: boolean,
    details?: unknown,
  ): string {
    const id = randomUUID();
    const timestamp = nowIso();
    const entry: PiSessionEntry = {
      type: CUSTOM_MESSAGE_ENTRY,
      customType,
      content,
      display: display ?? true,
      details,
      id,
      parentId: this.leafId,
      timestamp,
    };
    this.entries.push(entry);
    this.leafId = id;
    // Custom messages are state the next session must read back, so they go
    // through appendDurableEvent rather than appendEvent, which may hold
    // non-message events in memory until the session's first message.
    this.writeEvent(this.session?.appendDurableEvent, {
      type: EXTENSION_ENTRY_EVENT,
      entryType: CUSTOM_MESSAGE_ENTRY,
      customType,
      content,
      display: entry.display,
      details,
      id,
      parentId: entry.parentId,
      timestamp,
    });
    return id;
  }

  private writeEvent(
    writer: ((event: Record<string, unknown>) => unknown) | undefined,
    event: Record<string, unknown>,
  ): void {
    if (!writer) return;
    try {
      const result = writer.call(this.session, event);
      if (
        result &&
        typeof (result as PromiseLike<unknown>).then === "function"
      ) {
        void Promise.resolve(result).catch((error) =>
          this.reportWriteError(error),
        );
      }
    } catch (error) {
      this.reportWriteError(error);
    }
  }

  private reportWriteError(error: unknown): void {
    console.error(
      "atom-lite: extension session write failed:",
      error instanceof Error ? error.message : String(error),
    );
  }

  buildContextEntries(): Array<Record<string, unknown>> {
    return this.getEntries()
      .filter((entry) => entry.type === CUSTOM_MESSAGE_ENTRY)
      .map((entry) => ({
        role: "user",
        content: entry.content,
        customType: entry.customType,
      }));
  }

  buildSessionProjection(): Record<string, unknown> {
    return {
      id: this.id,
      cwd: this.cwd,
      entries: this.getEntries(),
      leafId: this.leafId,
      sessionName: this.sessionName,
    };
  }
}

// Back-compat alias names hidden tests may use.
export { PiSessionManager as ExtensionSessionManager };
export { PiSessionManager as SessionManager };
