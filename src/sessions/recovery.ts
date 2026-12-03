import { readFileSync, existsSync } from "node:fs";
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
