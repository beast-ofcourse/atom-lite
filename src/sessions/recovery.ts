import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  existsSync,
} from "node:fs";
import type { SessionEvent } from "./events.js";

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

  return {
    events,
    dropped: raw.length - validBytes,
    validBytes,
    endsWithNewline: validBytes === 0 || raw[validBytes - 1] === NEWLINE,
  };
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

/**
 * Parse events from complete lines in `buffer` starting at `startOffset`,
 * stopping at the first invalid line (the same valid-prefix rule as
 * {@link recoverTail}). Used on head/tail windows of large logs so listing
 * never parses lines it does not need.
 */
export function parseEventLines(
  buffer: Buffer,
  startOffset = 0,
): SessionEvent[] {
  const events: SessionEvent[] = [];
  let offset = startOffset;
  while (offset < buffer.length) {
    const newline = buffer.indexOf(NEWLINE, offset);
    const end = newline === -1 ? buffer.length : newline;
    const line = buffer.subarray(offset, end).toString("utf8");
    if (line.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        break;
      }
      if (parsed && typeof parsed === "object") {
        events.push(parsed as SessionEvent);
      }
    }
    if (newline === -1) break;
    offset = newline + 1;
  }
  return events;
}

function eventAtIndex(buffer: Buffer, index: number): SessionEvent | undefined {
  const lineStart = buffer.lastIndexOf(NEWLINE, index - 1) + 1;
  const newline = buffer.indexOf(NEWLINE, index);
  const lineEnd = newline === -1 ? buffer.length : newline;
  return parseEventLine(buffer.subarray(lineStart, lineEnd).toString("utf8"));
}

/**
 * First parseable event of `type` in the log. Candidates are located with a
 * native byte search and verified by parsing their whole line, so content
 * that merely mentions the type name is skipped.
 */
export function firstEventOfType(
  buffer: Buffer,
  type: string,
  accept?: (event: SessionEvent) => boolean,
): SessionEvent | undefined {
  const needle = `"${type}"`;
  let from = 0;
  for (;;) {
    const index = buffer.indexOf(needle, from);
    if (index === -1) return undefined;
    const event = eventAtIndex(buffer, index);
    if (event?.type === type && (!accept || accept(event))) return event;
    from = index + needle.length;
  }
}

/** Last parseable event of `type`; see {@link firstEventOfType}. */
export function lastEventOfType(
  buffer: Buffer,
  type: string,
  accept?: (event: SessionEvent) => boolean,
): SessionEvent | undefined {
  const needle = `"${type}"`;
  let from = buffer.length;
  while (from > 0) {
    const index = buffer.lastIndexOf(needle, from - 1);
    if (index === -1) return undefined;
    const event = eventAtIndex(buffer, index);
    if (event?.type === type && (!accept || accept(event))) return event;
    from = index;
  }
  return undefined;
}

/** First non-blank line decoded as an event, if it is valid. */
export function firstValidEvent(buffer: Buffer): SessionEvent | undefined {
  let offset = 0;
  while (offset < buffer.length) {
    const newline = buffer.indexOf(NEWLINE, offset);
    const end = newline === -1 ? buffer.length : newline;
    const line = buffer.subarray(offset, end).toString("utf8");
    if (line.trim()) return parseEventLine(line);
    if (newline === -1) break;
    offset = newline + 1;
  }
  return undefined;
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

/** First `byteLimit` bytes of a log; empty when the file cannot be opened. */
export function readHeadBuffer(filePath: string, byteLimit: number): Buffer {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return Buffer.alloc(0);
  }
  try {
    const buffer = Buffer.alloc(byteLimit);
    let offset = 0;
    while (offset < byteLimit) {
      const read = readSync(fd, buffer, offset, byteLimit - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

/** Last `byteLimit` bytes of a log; empty when the file cannot be opened. */
export function readTailBuffer(filePath: string, byteLimit: number): Buffer {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return Buffer.alloc(0);
  }
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, byteLimit);
    const start = size - length;
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = readSync(
        fd,
        buffer,
        offset,
        length - offset,
        start + offset,
      );
      if (read === 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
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

/**
 * Exact line and message-event counts without parsing event payloads: each
 * line's leading `"type"` value is read from the raw bytes (the event type
 * key precedes any nested content in logs this store writes). An
 * unterminated final line counts only when it is a complete event.
 */
export function countLogLines(buffer: Buffer): {
  eventCount: number;
  messageCount: number;
} {
  let eventCount = 0;
  let messageCount = 0;
  let offset = 0;
  while (offset < buffer.length) {
    const newline = buffer.indexOf(NEWLINE, offset);
    const end = newline === -1 ? buffer.length : newline;
    if (!isBlankLine(buffer, offset, end)) {
      const counted =
        newline !== -1 ||
        parseEventLine(buffer.subarray(offset, end).toString("utf8")) !==
          undefined;
      if (counted) {
        eventCount++;
        const type = messageTypeOfLine(buffer, offset, end);
        if (type !== undefined && MESSAGE_EVENT_TYPES.has(type)) {
          messageCount++;
        }
      }
    }
    if (newline === -1) break;
    offset = newline + 1;
  }
  return { eventCount, messageCount };
}
