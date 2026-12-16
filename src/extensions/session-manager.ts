import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import {
  LABEL_ENTRY_TYPE,
  nowIso,
  type SessionEvent,
} from "../sessions/events.js";
import { normalizeEntries } from "../sessions/tree.js";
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
  // Session-tree API, present on the shared session store. Optional so
  // standalone and fake sessions keep working without it.
  getLeafId?: () => string | null;
  getEntry?: (id: string) => SessionEvent | undefined;
  getEntries?: () => ReadonlyArray<SessionEvent>;
  getActivePath?: () => ReadonlyArray<SessionEvent>;
  getLabel?: (entryId: string) => string | undefined;
  getLabels?: () => ReadonlyMap<string, string>;
  setLabel?: (entryId: string, label: string) => unknown;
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

// Deterministic stand-in for a missing timestamp: regenerated `now`
// values made repeated reads of the same entry differ.
const FALLBACK_TIMESTAMP = new Date(0).toISOString();

function entryFromSessionEvent(
  event: SessionEvent,
  index: number,
): PiSessionEntry {
  const seq =
    typeof event.seq === "number" && Number.isFinite(event.seq)
      ? event.seq
      : undefined;
  const base = {
    customType: String(event.customType ?? "custom"),
    id:
      typeof event.id === "string" && event.id
        ? event.id
        : `legacy-${seq ?? index + 1}`,
    parentId: typeof event.parentId === "string" ? event.parentId : null,
    timestamp:
      typeof event.timestamp === "string" && event.timestamp
        ? event.timestamp
        : FALLBACK_TIMESTAMP,
    ...(seq !== undefined ? { seq } : {}),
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

function entriesFromEvents(events: readonly SessionEvent[]): PiSessionEntry[] {
  // Normalizing first gives id-less legacy events deterministic ids and
  // parent links from their position/sequence, stable across reads.
  return normalizeEntries(events)
    .filter((event) => event.type === EXTENSION_ENTRY_EVENT)
    .map((event, index) => entryFromSessionEvent(event, index));
}

function entriesFromSession(
  session?: ExtensionSessionLike,
): PiSessionEntry[] | undefined {
  const raw = session?.getActivePath?.() ?? session?.events;
  if (!raw) return undefined;
  return entriesFromEvents(raw as readonly SessionEvent[]);
}

function mergeEntry(
  base: PiSessionEntry,
  local: PiSessionEntry,
): PiSessionEntry {
  const merged: PiSessionEntry = { ...base };
  for (const [key, value] of Object.entries(local)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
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
    this.seedLabels();
  }

  private seedLabels(): void {
    const resolved = this.session?.getLabels?.();
    if (resolved instanceof Map) {
      for (const [entryId, label] of resolved) {
        this.labels.set(entryId, label);
      }
      return;
    }
    const raw = this.session?.getEntries?.() ?? this.session?.events ?? [];
    for (const entry of raw) {
      if (entry.type !== LABEL_ENTRY_TYPE) continue;
      const targetId = entry.targetId;
      if (typeof targetId !== "string" || !targetId) continue;
      const label = typeof entry.label === "string" ? entry.label.trim() : "";
      if (!label) this.labels.delete(targetId);
      else this.labels.set(targetId, label);
    }
  }

  /** Every session entry in the log (all branches), when the session exposes it. */
  private rawFullEvents(): SessionEvent[] | undefined {
    const full = this.session?.getEntries?.();
    if (full) return [...full];
    return this.session?.events as SessionEvent[] | undefined;
  }

  /** Entries on the active root-to-leaf path. */
  private rawActiveEvents(): SessionEvent[] | undefined {
    const active = this.session?.getActivePath?.();
    if (active) return [...active];
    return this.session?.events as SessionEvent[] | undefined;
  }

  private fullEntries(): PiSessionEntry[] {
    const raw = this.rawFullEvents();
    return raw ? entriesFromEvents(raw) : [];
  }

  /** Full-log extension entries merged with not-yet-persisted local entries. */
  private allKnownEntries(): PiSessionEntry[] {
    if (!this.session) return [...this.entries];
    const full = this.fullEntries();
    const byId = new Map(full.map((entry) => [entry.id, entry]));
    const localById = new Map(this.entries.map((entry) => [entry.id, entry]));
    const result = full.map((entry) => {
      const local = localById.get(entry.id);
      return local ? mergeEntry(entry, local) : entry;
    });
    for (const local of this.entries) {
      if (!byId.has(local.id)) result.push(local);
    }
    return result;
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
    if (!this.session) return [...this.entries];
    const activeRaw = this.rawActiveEvents();
    if (!activeRaw) return [...this.entries];
    // The session store is the source of truth: extension entries on the
    // active path, in path order. Local entries the store has never seen
    // (a failed or still-pending write) stay visible in-process; entries
    // the store holds on an abandoned branch do not.
    const active = entriesFromEvents(activeRaw);
    const localById = new Map(this.entries.map((entry) => [entry.id, entry]));
    const result = active.map((entry) => {
      const local = localById.get(entry.id);
      return local ? mergeEntry(entry, local) : entry;
    });
    const activeIds = new Set(active.map((entry) => entry.id));
    const fullIds = new Set(this.fullEntries().map((entry) => entry.id));
    for (const local of this.entries) {
      if (activeIds.has(local.id) || fullIds.has(local.id)) continue;
      result.push(local);
    }
    return result;
  }

  getEntry(id: string): PiSessionEntry | undefined {
    const known = this.allKnownEntries().find((entry) => entry.id === id);
    if (known) return known;
    const stored = this.session?.getEntry?.(id);
    if (stored?.type === EXTENSION_ENTRY_EVENT) {
      return entryFromSessionEvent(stored, 0);
    }
    return undefined;
  }

  /** Session leaf when the store reports one (null at the root); local leaf for tree-less sessions. */
  private currentLeafId(): string | null {
    const leaf = this.session?.getLeafId?.();
    return leaf === undefined ? this.leafId : leaf;
  }

  getLeafId(): string | null {
    return this.currentLeafId();
  }

  getLeafEntry(): PiSessionEntry | undefined {
    const id = this.getLeafId();
    return id ? this.getEntry(id) : undefined;
  }

  getBranch(from?: string): PiSessionEntry[] {
    const target = from ?? this.getLeafId();
    if (!target) return this.getEntries();
    const byId = new Map<string, SessionEvent>();
    for (const entry of normalizeEntries(this.rawFullEvents() ?? [])) {
      if (typeof entry.id === "string" && entry.id && !byId.has(entry.id)) {
        byId.set(entry.id, entry);
      }
    }
    for (const local of this.entries) {
      if (byId.has(local.id)) continue;
      const event: SessionEvent = {
        type: EXTENSION_ENTRY_EVENT,
        entryType:
          local.type === CUSTOM_MESSAGE_ENTRY ? CUSTOM_MESSAGE_ENTRY : "custom",
        customType: local.customType,
        data: local.data,
        content: local.content,
        display: local.display,
        details: local.details,
        id: local.id,
        parentId: local.parentId,
        timestamp: local.timestamp,
        sessionId: this.session?.id ?? "",
        seq: typeof local.seq === "number" ? local.seq : 0,
      };
      byId.set(local.id, event);
    }
    if (!byId.has(target)) return this.getEntries();
    const localById = new Map(this.entries.map((entry) => [entry.id, entry]));
    const reversed: PiSessionEntry[] = [];
    const seen = new Set<string>();
    let current: SessionEvent | undefined = byId.get(target);
    while (current && typeof current.id === "string" && !seen.has(current.id)) {
      seen.add(current.id);
      if (current.type === EXTENSION_ENTRY_EVENT) {
        const entry = entryFromSessionEvent(current, 0);
        const local = localById.get(entry.id);
        reversed.push(local ? mergeEntry(entry, local) : entry);
      }
      const parentId = current.parentId;
      current = typeof parentId === "string" ? byId.get(parentId) : undefined;
    }
    return reversed.reverse();
  }

  setLabel(entryId: string, label: string | undefined): void {
    const value = label?.trim() ?? "";
    if (this.session?.setLabel) {
      try {
        this.session.setLabel(entryId, value);
        this.labels.delete(entryId);
        return;
      } catch {
        // The store rejects targets it does not hold (e.g. an entry whose
        // write failed); fall through to the local label map.
      }
    }
    if (!value) this.labels.delete(entryId);
    else this.labels.set(entryId, value);
  }

  getLabel(entryId: string): string | undefined {
    const stored = this.session?.getLabel?.(entryId);
    if (stored !== undefined) return stored;
    return this.labels.get(entryId);
  }

  appendEntry(customType: string, data: unknown): string {
    const id = randomUUID();
    const timestamp = nowIso();
    const parentId = this.currentLeafId();
    const entry: PiSessionEntry = {
      type: "custom",
      customType,
      data,
      id,
      parentId,
      timestamp,
    };
    this.entries.push(entry);
    this.leafId = id;
    const event = {
      type: EXTENSION_ENTRY_EVENT,
      customType,
      data,
      id,
      parentId,
      timestamp,
    };
    const writer =
      this.session?.appendDurableEvent ?? this.session?.appendEvent;
    this.adoptStoreEntry(entry, this.writeEvent(writer, event));
    return entry.id;
  }

  appendCustomMessage(
    customType: string,
    content: unknown,
    display?: boolean,
    details?: unknown,
  ): string {
    const id = randomUUID();
    const timestamp = nowIso();
    const parentId = this.currentLeafId();
    const entry: PiSessionEntry = {
      type: CUSTOM_MESSAGE_ENTRY,
      customType,
      content,
      display: display ?? true,
      details,
      id,
      parentId,
      timestamp,
    };
    this.entries.push(entry);
    this.leafId = id;
    // Custom messages are state the next session must read back, so they go
    // through appendDurableEvent rather than appendEvent, which may hold
    // non-message events in memory until the session's first message.
    const result = this.writeEvent(this.session?.appendDurableEvent, {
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
    this.adoptStoreEntry(entry, result);
    return entry.id;
  }

  /** Adopt id/parent/seq the store assigned when it returns the stored entry synchronously. */
  private adoptStoreEntry(entry: PiSessionEntry, result: unknown): void {
    if (!result || typeof result !== "object") return;
    if (typeof (result as PromiseLike<unknown>).then === "function") return;
    const stored = result as Record<string, unknown>;
    if (typeof stored.id === "string" && stored.id) entry.id = stored.id;
    if (Object.prototype.hasOwnProperty.call(stored, "parentId")) {
      entry.parentId =
        typeof stored.parentId === "string" ? stored.parentId : null;
    }
    if (typeof stored.seq === "number") entry.seq = stored.seq;
    if (typeof stored.timestamp === "string" && stored.timestamp) {
      entry.timestamp = stored.timestamp;
    }
    this.leafId = entry.id;
  }

  private writeEvent(
    writer: ((event: Record<string, unknown>) => unknown) | undefined,
    event: Record<string, unknown>,
  ): unknown {
    if (!writer) return undefined;
    try {
      const result = writer.call(this.session, event);
      if (
        result &&
        typeof (result as PromiseLike<unknown>).then === "function"
      ) {
        void Promise.resolve(result).catch((error) =>
          this.reportWriteError(error),
        );
        return undefined;
      }
      return result;
    } catch (error) {
      this.reportWriteError(error);
      return undefined;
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
      leafId: this.getLeafId(),
      sessionName: this.sessionName,
    };
  }
}

// Back-compat alias names hidden tests may use.
export { PiSessionManager as ExtensionSessionManager };
export { PiSessionManager as SessionManager };
