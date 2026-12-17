import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { userCacheDir } from "../config/paths.js";

export interface QueuedTelemetryEvent {
  name: string;
  ts: string;
  [key: string]: unknown;
}

export const MAX_QUEUED_EVENTS = 500;
export const MAX_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function isValidEvent(raw: unknown): raw is QueuedTelemetryEvent {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.name === "string" &&
    obj.name.length > 0 &&
    typeof obj.ts === "string" &&
    Number.isFinite(Date.parse(obj.ts))
  );
}

function dropPriority(name: string): number {
  switch (name) {
    case "tool_run":
      return 0;
    case "turn_end":
      return 1;
    case "command_run":
    case "error":
      return 2;
    case "install":
    case "heartbeat":
      return Number.POSITIVE_INFINITY;
    default:
      return 3;
  }
}

function enforceCap(events: QueuedTelemetryEvent[]): QueuedTelemetryEvent[] {
  if (events.length <= MAX_QUEUED_EVENTS) return events;
  const excess = events.length - MAX_QUEUED_EVENTS;
  const candidates = events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => Number.isFinite(dropPriority(event.name)))
    .sort((a, b) => {
      const byPriority =
        dropPriority(a.event.name) - dropPriority(b.event.name);
      if (byPriority !== 0) return byPriority;
      const byTs = Date.parse(a.event.ts) - Date.parse(b.event.ts);
      return byTs !== 0 ? byTs : a.index - b.index;
    });
  const dropped = new Set(
    candidates.slice(0, excess).map(({ index }) => index),
  );
  return events.filter((_, index) => !dropped.has(index));
}

// Failures return false/[] rather than throwing: telemetry must never break its caller.
export class TelemetryQueue {
  readonly filePath: string;

  constructor(
    dir: string = userCacheDir(),
    private readonly now: () => Date = () => new Date(),
  ) {
    this.filePath = join(dir, "telemetry-events.jsonl");
  }

  append(events: readonly QueuedTelemetryEvent[]): boolean {
    const fresh = events.filter(isValidEvent);
    if (fresh.length === 0) return true;
    let before: ReturnType<TelemetryQueue["readValid"]>;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      before = this.readValid();
      if (before.unterminated) {
        appendFileSync(this.filePath, "\n", "utf8");
      }
      for (const event of fresh) {
        appendFileSync(this.filePath, JSON.stringify(event) + "\n", "utf8");
      }
    } catch {
      return false;
    }
    const nowMs = this.now().getTime();
    const needsPrune =
      before.corrupt > 0 ||
      before.events.length + fresh.length > MAX_QUEUED_EVENTS ||
      before.events.some((e) => this.isAged(e, nowMs)) ||
      fresh.some((e) => this.isAged(e, nowMs));
    if (!needsPrune) return true;
    try {
      const current = this.readValid().events.filter(
        (e) => !this.isAged(e, nowMs),
      );
      this.rewrite(enforceCap(current));
    } catch {
      // The append already landed; pruning retries on the next append.
    }
    return true;
  }

  readAll(): QueuedTelemetryEvent[] {
    try {
      const nowMs = this.now().getTime();
      return this.readValid().events.filter((e) => !this.isAged(e, nowMs));
    } catch {
      return [];
    }
  }

  dropSent(count: number): boolean {
    const n = Math.floor(count);
    if (!Number.isFinite(n) || n <= 0) return true;
    try {
      if (!existsSync(this.filePath)) return true;
      const nowMs = this.now().getTime();
      const active = this.readValid().events.filter(
        (e) => !this.isAged(e, nowMs),
      );
      return this.rewrite(active.slice(n));
    } catch {
      return false;
    }
  }

  clear(): boolean {
    try {
      if (!existsSync(this.filePath)) return true;
      rmSync(this.filePath, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  private isAged(event: QueuedTelemetryEvent, nowMs: number): boolean {
    return Date.parse(event.ts) < nowMs - MAX_EVENT_AGE_MS;
  }

  private readValid(): {
    events: QueuedTelemetryEvent[];
    corrupt: number;
    unterminated: boolean;
  } {
    if (!existsSync(this.filePath))
      return { events: [], corrupt: 0, unterminated: false };
    const text = readFileSync(this.filePath, "utf8");
    const events: QueuedTelemetryEvent[] = [];
    let corrupt = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (isValidEvent(parsed)) events.push(parsed);
        else corrupt++;
      } catch {
        corrupt++;
      }
    }
    return {
      events,
      corrupt,
      unterminated: text.length > 0 && !text.endsWith("\n"),
    };
  }

  private rewrite(events: QueuedTelemetryEvent[]): boolean {
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const body = events.map((e) => JSON.stringify(e)).join("\n");
      writeFileSync(tmp, body ? body + "\n" : "", "utf8");
      renameSync(tmp, this.filePath);
      return true;
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Best-effort cleanup only.
      }
      return false;
    }
  }
}
