import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import {
  isSessionHeader,
  sessionRoleOf,
  type SessionEvent,
  type SessionHeader,
  type SessionRole,
} from "./events.js";

export interface RecoveredTail {
  events: SessionEvent[];
  /** Bytes after the valid prefix. */
  dropped: number;
  /** Byte offset where the valid prefix ends. */
  validBytes: number;
  /** Whether the valid prefix ends on a line boundary. */
  endsWithNewline: boolean;
}

const NEWLINE = 0x0a;

function readEventsPrefix(raw: Buffer): {
  events: SessionEvent[];
  validBytes: number;
} {
  const events: SessionEvent[] = [];
  let offset = 0;
  let validBytes = 0;
  while (offset < raw.length) {
    const newline = raw.indexOf(NEWLINE, offset);
    const end = newline === -1 ? raw.length : newline;
    const line = raw.subarray(offset, end).toString("utf8");
    if (line.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Incomplete/invalid tail: stop without discarding earlier valid events.
        break;
      }
      if (parsed && typeof parsed === "object") {
        events.push(parsed as SessionEvent);
      }
    }
    if (newline === -1) {
      validBytes = raw.length;
      break;
    }
    offset = newline + 1;
    validBytes = offset;
  }
  return { events, validBytes };
}

/** Parse a JSONL log buffer, stopping at the first malformed line. */
export function parseEventsBuffer(raw: Buffer): SessionEvent[] {
  return readEventsPrefix(raw).events;
}

/**
 * Replay a JSONL log and report where its valid prefix ends. Read-only:
 * callers that intend to append must repair the file themselves.
 */
export function recoverTail(filePath: string): RecoveredTail {
  if (!existsSync(filePath)) {
    return { events: [], dropped: 0, validBytes: 0, endsWithNewline: true };
  }
  let raw: Buffer;
  try {
    raw = readFileSync(filePath);
  } catch {
    return { events: [], dropped: 0, validBytes: 0, endsWithNewline: true };
  }

  const { events, validBytes } = readEventsPrefix(raw);
  return {
    events,
    dropped: raw.length - validBytes,
    validBytes,
    endsWithNewline: validBytes === 0 || raw[validBytes - 1] === NEWLINE,
  };
}

/** Split a leading versioned session header from the event entries. */
export function splitSessionHeader(events: readonly SessionEvent[]): {
  header?: SessionHeader;
  entries: SessionEvent[];
} {
  const [first, ...rest] = events;
  if (first && isSessionHeader(first)) {
    return { header: first, entries: [...rest] };
  }
  return { entries: [...events] };
}

export function parseJsonlEvents(filePath: string): SessionEvent[] {
  return recoverTail(filePath).events;
}

function parseEventLine(line: string): SessionEvent | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed && typeof parsed === "object") {
      return parsed as SessionEvent;
    }
  } catch {
    // invalid line
  }
  return undefined;
}

export const SESSION_META_HEAD_BYTES = 64 * 1024;
export const SESSION_META_TAIL_BYTES = 64 * 1024;

function readRange(
  fd: number,
  offset: number,
  length: number,
): Buffer | undefined {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buffer, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return buffer.subarray(0, total);
}

/** Events from the start of a log, bounded to the first `maxBytes`. */
export function readLogHeadEvents(
  filePath: string,
  maxBytes: number = SESSION_META_HEAD_BYTES,
): SessionEvent[] {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return [];
  }
  try {
    const size = fstatSync(fd).size;
    const data = readRange(fd, 0, Math.min(size, maxBytes));
    return data && data.length > 0 ? parseEventsBuffer(data) : [];
  } finally {
    closeSync(fd);
  }
}

/** Newest parseable event in the bounded tail of a log. */
export function readLogTailEvent(
  filePath: string,
  maxBytes: number = SESSION_META_TAIL_BYTES,
): SessionEvent | undefined {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const data = readRange(fd, size - length, length);
    return data && data.length > 0 ? lastValidEvent(data) : undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Newest event matching `predicate`, scanning the log backwards in bounded
 * chunks. Only complete lines are JSON-parsed, newest first.
 */
export function findLastLogEvent(
  filePath: string,
  predicate: (event: SessionEvent) => boolean,
  chunkBytes: number = SESSION_META_TAIL_BYTES,
): SessionEvent | undefined {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    const size = fstatSync(fd).size;
    let cursor = size;
    let partial: Buffer = Buffer.alloc(0);
    while (cursor > 0) {
      const length = Math.min(chunkBytes, cursor);
      const start = cursor - length;
      const chunk = readRange(fd, start, length);
      if (!chunk || chunk.length === 0) break;
      const data = partial.length > 0 ? Buffer.concat([chunk, partial]) : chunk;
      let regionStart = 0;
      let nextPartial: Buffer = Buffer.alloc(0);
      if (start > 0) {
        const newline = data.indexOf(NEWLINE);
        if (newline === -1) {
          partial = data;
          cursor = start;
          continue;
        }
        nextPartial = data.subarray(0, newline + 1);
        regionStart = newline + 1;
      } else {
        nextPartial = Buffer.alloc(0);
      }
      let lineEnd = data.length;
      for (let i = data.length - 1; i >= regionStart; i--) {
        if (data[i] !== NEWLINE) continue;
        const line = data.subarray(i + 1, lineEnd).toString("utf8");
        lineEnd = i;
        if (!line.trim()) continue;
        const event = parseEventLine(line);
        if (event && predicate(event)) return event;
      }
      if (lineEnd > regionStart) {
        const line = data.subarray(regionStart, lineEnd).toString("utf8");
        if (line.trim()) {
          const event = parseEventLine(line);
          if (event && predicate(event)) return event;
        }
      }
      partial = nextPartial;
      cursor = start;
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Newest parseable event in the log. A torn final line is walked past,
 * mirroring how {@link recoverTail} keeps the valid prefix.
 */
export function lastValidEvent(buffer: Buffer): SessionEvent | undefined {
  let end = buffer.length;
  while (end > 0) {
    let lineEnd = end;
    if (buffer[lineEnd - 1] === NEWLINE) lineEnd--;
    if (lineEnd === 0) return undefined;
    const previous = buffer.lastIndexOf(NEWLINE, lineEnd - 1);
    const lineStart = previous + 1;
    const line = buffer.subarray(lineStart, lineEnd).toString("utf8");
    if (line.trim()) {
      const event = parseEventLine(line);
      if (event) return event;
    }
    if (previous === -1) return undefined;
    end = previous + 1;
  }
  return undefined;
}

const MESSAGE_EVENT_TYPES = new Set([
  "user_message",
  "assistant_message",
  "tool_result",
  "system_message",
]);

const TREE_FIELD_MARKER = '"parentId"';
const TREE_TAIL_BYTES = 512;
const TREE_TAIL_PATTERN =
  /[,{]"id":"((?:[^"\\]|\\.)*)","parentId":(null|"((?:[^"\\]|\\.)*)")\}\s*$/;

function decodeJsonStringContent(raw: string): string | undefined {
  if (!raw.includes("\\")) return raw;
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return undefined;
  }
}

function isBlankLine(buffer: Buffer, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const byte = buffer[i];
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) return false;
  }
  return true;
}

function messageTypeOfLine(
  buffer: Buffer,
  start: number,
  end: number,
): string | undefined {
  const typeIndex = buffer.indexOf('"type"', start);
  if (typeIndex === -1 || typeIndex >= end) return undefined;
  let pos = typeIndex + 6;
  while (pos < end && (buffer[pos] === 0x20 || buffer[pos] === 0x09)) pos++;
  if (buffer[pos] !== 0x3a) return undefined; // ':'
  pos++;
  while (pos < end && (buffer[pos] === 0x20 || buffer[pos] === 0x09)) pos++;
  if (buffer[pos] !== 0x22) return undefined; // '"'
  pos++;
  const valueStart = pos;
  while (pos < end && buffer[pos] !== 0x22) pos++;
  if (pos >= end) return undefined;
  return buffer.subarray(valueStart, pos).toString("utf8");
}

export interface ScannedLogMetadata {
  eventCount: number;
  messageCount: number;
  /** Active-branch message count for tree logs, when it can be derived cheaply. */
  treeMessageCount?: number;
  started?: SessionEvent;
  parentSession?: string;
  role?: SessionRole;
  hasTreeFields?: boolean;
  firstUser?: SessionEvent;
  renamed?: SessionEvent;
  directoryChanged?: SessionEvent;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * One raw pass over a whole log for listing: counts every line and captures
 * the metadata events listing needs, wherever they sit in the log. Only
 * matching lines are JSON-parsed (plus the first/last lines for timestamps),
 * so payload lines are never parsed.
 */
export function scanLogMetadata(buffer: Buffer): ScannedLogMetadata {
  let eventCount = 0;
  let messageCount = 0;
  let started: SessionEvent | undefined;
  let parentSession: string | undefined;
  let role: SessionRole | undefined;
  let hasTreeFields = false;
  let firstUser: SessionEvent | undefined;
  let renamed: SessionEvent | undefined;
  let directoryChanged: SessionEvent | undefined;
  let createdAt: string | undefined;
  const maybeTree = buffer.includes(TREE_FIELD_MARKER);
  let treeNodes:
    Map<string, { parentId: string | null; isMessage: boolean }> | undefined;
  let treeUsedIds: Set<string> | undefined;
  let treePreviousId: string | null = null;
  let treeIndex = 0;
  let treeMetaValid = maybeTree;
  const parseCounted = (
    start: number,
    end: number,
  ): SessionEvent | undefined => {
    const event = parseEventLine(buffer.subarray(start, end).toString("utf8"));
    return event && typeof event.type === "string" ? event : undefined;
  };
  let offset = 0;
  while (offset < buffer.length) {
    const newline = buffer.indexOf(NEWLINE, offset);
    const end = newline === -1 ? buffer.length : newline;
    if (!isBlankLine(buffer, offset, end)) {
      const counted = newline !== -1 || parseCounted(offset, end) !== undefined;
      if (counted && buffer.subarray(offset, end).includes('"parentId"')) {
        hasTreeFields = true;
      }
      if (counted) {
        eventCount++;
        const type = messageTypeOfLine(buffer, offset, end);
        if (type !== undefined && MESSAGE_EVENT_TYPES.has(type)) {
          messageCount++;
        }
        if (treeMetaValid) {
          const tailStart = Math.max(offset, end - TREE_TAIL_BYTES);
          const tail = buffer.subarray(tailStart, end).toString("utf8");
          const match = TREE_TAIL_PATTERN.exec(tail);
          const idRaw = match?.[1];
          const parentRaw = match?.[2];
          const id =
            idRaw === undefined ? undefined : decodeJsonStringContent(idRaw);
          const parentId =
            parentRaw === "null"
              ? null
              : match?.[3] !== undefined
                ? decodeJsonStringContent(match[3])
                : undefined;
          if (id === undefined || id.length === 0 || parentId === undefined) {
            treeMetaValid = false;
          } else {
            if (!treeNodes) {
              treeNodes = new Map();
              treeUsedIds = new Set();
            }
            let entryId = id;
            if (treeUsedIds!.has(entryId)) entryId = `${entryId}-${treeIndex}`;
            treeUsedIds!.add(entryId);
            treeNodes.set(entryId, {
              parentId,
              isMessage: type !== undefined && MESSAGE_EVENT_TYPES.has(type),
            });
            treePreviousId = entryId;
            treeIndex++;
          }
        }
        if (createdAt === undefined) {
          const first = parseCounted(offset, end);
          if (typeof first?.timestamp === "string") createdAt = first.timestamp;
        }
        if (
          type === "session_started" ||
          type === "session" ||
          type === "user_message" ||
          type === "session_renamed" ||
          type === "session_directory_changed"
        ) {
          const event = parseCounted(offset, end);
          if (event?.type === type) {
            if (type === "session_started" || type === "session") {
              started ??= event;
              if (
                !parentSession &&
                typeof event.parentSession === "string" &&
                event.parentSession
              ) {
                parentSession = event.parentSession;
              }
              if (!role) role = sessionRoleOf(event.role);
            } else if (type === "user_message") firstUser ??= event;
            else if (
              type === "session_renamed" &&
              typeof event.title === "string" &&
              event.title.trim() !== ""
            )
              renamed = event;
            else if (
              type === "session_directory_changed" &&
              typeof event.directory === "string" &&
              event.directory.length > 0
            )
              directoryChanged = event;
          }
        }
      }
    }
    if (newline === -1) break;
    offset = newline + 1;
  }
  let treeMessageCount: number | undefined;
  if (hasTreeFields && treeMetaValid && treeNodes) {
    let count = 0;
    let currentId: string | null = treePreviousId;
    const seen = new Set<string>();
    while (currentId !== null && !seen.has(currentId)) {
      seen.add(currentId);
      const node = treeNodes.get(currentId);
      if (!node) break;
      if (node.isMessage) count++;
      currentId = node.parentId;
    }
    treeMessageCount = count;
  }
  const updatedAt = lastValidEvent(buffer)?.timestamp;
  return {
    eventCount,
    messageCount,
    treeMessageCount,
    started,
    parentSession,
    role,
    hasTreeFields,
    firstUser,
    renamed,
    directoryChanged,
    createdAt,
    updatedAt: typeof updatedAt === "string" ? updatedAt : undefined,
  };
}
