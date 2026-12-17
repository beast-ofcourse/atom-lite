import { buildAppInfo, buildBatch, buildEvent } from "./events.js";
import type {
  CommandVia,
  ErrorClass,
  ErrorSource,
  SessionEndReason,
  TelemetryAppInfo,
  TelemetryEvent,
  TelemetryEventInput,
  TelemetrySurface,
  ToolOutcome,
  ToolVia,
  TurnOutcome,
} from "./events.js";
import {
  MAX_BATCH_BYTES,
  MAX_BATCH_EVENTS,
  TELEMETRY_SCHEMA_VERSION,
} from "./events.js";
import type { ResolvedTelemetryConfig } from "./config.js";
import { TelemetryIdentityStore, createSessionId } from "./identity.js";
import { TelemetryQueue } from "./queue.js";
import type { QueuedTelemetryEvent } from "./queue.js";
import { VERSION } from "../version.js";

export type TelemetryTransport = (
  url: string,
  body: string,
  timeoutMs: number,
) => Promise<{ status: number }>;

export type TelemetryFlushReason =
  "explicit" | "startup" | "threshold" | "interval" | "shutdown";

export interface SessionStartInfo {
  resumed?: boolean;
}

export interface SessionEndInfo {
  durationMs?: number;
  endReason?: SessionEndReason;
}

export interface TurnEndInfo {
  outcome: TurnOutcome;
  durationMs?: number;
  errorClass?: ErrorClass;
  toolCallCount?: number;
}

export interface ToolRunInfo {
  tool: string;
  outcome: ToolOutcome;
  durationMs?: number;
  via?: ToolVia;
}

export interface CommandRunInfo {
  command: string;
  via?: CommandVia;
}

export interface TelemetryErrorInfo {
  errorClass: ErrorClass;
  source: ErrorSource;
}

export interface TelemetryEmitter {
  sessionStart(info?: SessionStartInfo): void;
  sessionEnd(info?: SessionEndInfo): void;
  turnEnd(info?: TurnEndInfo): void;
  toolRun(info?: ToolRunInfo): void;
  commandRun(info?: CommandRunInfo): void;
  error(info?: TelemetryErrorInfo): void;
  maybeHeartbeat(): void;
  flush(reason?: TelemetryFlushReason): Promise<void>;
  shutdown(): Promise<void>;
  erase(): Promise<boolean>;
}

export interface CreateTelemetryClientOptions {
  config: ResolvedTelemetryConfig;
  surface?: TelemetrySurface;
  appVersion?: string;
  platform?: string;
  arch?: string;
  nodeMajor?: number;
  identity?: TelemetryIdentityStore;
  queue?: TelemetryQueue;
  transport?: TelemetryTransport;
  now?: () => Date;
  sessionId?: string;
  randomId?: () => string;
  flushTimeoutMs?: number;
  flushIntervalMs?: number;
  setIntervalFn?: (callback: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

export const TELEMETRY_FLUSH_TIMEOUT_MS = 2_000;
export const TELEMETRY_FLUSH_INTERVAL_MS = 5 * 60 * 1000;
export const TELEMETRY_AUTO_FLUSH_THRESHOLD = 100;
export const TELEMETRY_MAX_ERRORS_PER_SESSION = 20;
export const TELEMETRY_MAX_FAILED_ATTEMPTS = 2;

// Endpoint is a base URL (ticket 01 strips trailing slashes but a path prefix
// may remain): joined paths append after the prefix instead of replacing it,
// so `https://host/prefix` posts to `https://host/prefix/v1/events`.
export function joinTelemetryEndpoint(endpoint: string, path: string): string {
  const base = endpoint.replace(/\/+$/, "");
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
}

export async function defaultTelemetryTransport(
  url: string,
  body: string,
  timeoutMs: number,
): Promise<{ status: number }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: response.status };
}

export const noopTelemetryEmitter: TelemetryEmitter = {
  sessionStart(): void {},
  sessionEnd(): void {},
  turnEnd(): void {},
  toolRun(): void {},
  commandRun(): void {},
  error(): void {},
  maybeHeartbeat(): void {},
  async flush(): Promise<void> {},
  async shutdown(): Promise<void> {},
  async erase(): Promise<boolean> {
    return false;
  },
};

export const TELEMETRY_NOTICE =
  "atom-lite: usage telemetry is on — versions, OS and feature counts only, never code, prompts, or paths. Turn off: /telemetry off or DO_NOT_TRACK=1.\n";

/** Prints the first-run notice once per install; the flag is set at print time. */
export function printTelemetryNoticeOnce(
  identity: TelemetryIdentityStore,
  write: (text: string) => void,
): void {
  try {
    if (identity.loadState().noticeSeen) return;
    write(TELEMETRY_NOTICE);
    identity.markNoticeSeen();
  } catch {
    // A notice failure must never break startup.
  }
}

/**
 * Child-agent view of the parent emitter: tool runs count with via=subagent,
 * while turn/session/command/error events and flushing stay with the parent so
 * subagents never inflate user-visible counts or double-flush the queue.
 */
export function subagentTelemetryEmitter(
  base: TelemetryEmitter,
): TelemetryEmitter {
  return {
    sessionStart(): void {},
    sessionEnd(): void {},
    turnEnd(): void {},
    commandRun(): void {},
    error(): void {},
    maybeHeartbeat(): void {},
    toolRun(info): void {
      base.toolRun({
        tool: info?.tool ?? "other",
        outcome: info?.outcome ?? "error",
        durationMs: info?.durationMs,
        via: "subagent",
      });
    },
    async flush(): Promise<void> {},
    async shutdown(): Promise<void> {},
    async erase(): Promise<boolean> {
      return false;
    },
  };
}

class TelemetryClientImpl implements TelemetryEmitter {
  private readonly enabled: boolean;
  private readonly endpoint: string | null;
  private readonly identity: TelemetryIdentityStore;
  private readonly queue: TelemetryQueue;
  private readonly transport: TelemetryTransport;
  private readonly now: () => Date;
  private readonly app: TelemetryAppInfo;
  private readonly sessionId: string;
  private readonly flushTimeoutMs: number;
  private readonly clearIntervalFn: (handle: unknown) => void;
  private intervalHandle: unknown = null;
  private pendingSinceFlush = 0;
  private flushPromise: Promise<void> | null = null;
  private errorsThisTurn = new Map<string, number>();
  private errorsThisSession = 0;

  constructor(options: CreateTelemetryClientOptions) {
    this.enabled = options.config.enabled && options.config.endpoint !== null;
    this.endpoint = options.config.endpoint;
    this.identity = options.identity ?? new TelemetryIdentityStore();
    this.queue = options.queue ?? new TelemetryQueue();
    this.transport = options.transport ?? defaultTelemetryTransport;
    this.now = options.now ?? (() => new Date());
    this.sessionId =
      options.sessionId ?? (options.randomId ?? createSessionId)();
    this.flushTimeoutMs =
      options.flushTimeoutMs !== undefined &&
      Number.isFinite(options.flushTimeoutMs) &&
      options.flushTimeoutMs > 0
        ? Math.floor(options.flushTimeoutMs)
        : TELEMETRY_FLUSH_TIMEOUT_MS;
    this.app = buildAppInfo({
      version: options.appVersion ?? VERSION,
      surface: options.surface ?? "cli",
      platform: options.platform,
      arch: options.arch,
      nodeMajor: options.nodeMajor,
    });

    const intervalMs =
      options.flushIntervalMs !== undefined &&
      Number.isFinite(options.flushIntervalMs)
        ? Math.max(0, Math.floor(options.flushIntervalMs))
        : TELEMETRY_FLUSH_INTERVAL_MS;
    this.clearIntervalFn =
      options.clearIntervalFn ??
      ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
    if (this.enabled && intervalMs > 0) {
      const schedule =
        options.setIntervalFn ?? ((callback, ms) => setInterval(callback, ms));
      const handle = schedule(() => {
        void this.flush("interval");
      }, intervalMs);
      const unref = (handle as { unref?: () => void } | null)?.unref;
      if (typeof unref === "function") unref.call(handle);
      this.intervalHandle = handle;
    }
  }

  sessionStart(info?: SessionStartInfo): void {
    try {
      if (!this.enabled) return;
      this.errorsThisTurn.clear();
      this.errorsThisSession = 0;
      this.ensureInstallAndHeartbeat();
      this.enqueue({ name: "session_start", resumed: info?.resumed });
      void this.flush("startup");
    } catch {
      // Telemetry must never surface an error to its caller.
    }
  }

  sessionEnd(info?: SessionEndInfo): void {
    this.enqueueQuietly({
      name: "session_end",
      durationMs: info?.durationMs,
      endReason: info?.endReason,
    });
  }

  turnEnd(info?: TurnEndInfo): void {
    this.enqueueQuietly({
      name: "turn_end",
      outcome: info?.outcome as TurnOutcome,
      durationMs: info?.durationMs,
      errorClass: info?.errorClass,
      toolCallCount: info?.toolCallCount,
    });
    this.errorsThisTurn.clear();
  }

  toolRun(info?: ToolRunInfo): void {
    this.enqueueQuietly({
      name: "tool_run",
      tool: info?.tool ?? "",
      outcome: info?.outcome as ToolOutcome,
      durationMs: info?.durationMs,
      via: info?.via,
    });
  }

  commandRun(info?: CommandRunInfo): void {
    this.enqueueQuietly({
      name: "command_run",
      command: info?.command ?? "",
      via: info?.via,
    });
  }

  error(info?: TelemetryErrorInfo): void {
    try {
      if (!this.enabled) return;
      if (this.errorsThisSession >= TELEMETRY_MAX_ERRORS_PER_SESSION) return;
      const key = `${info?.errorClass ?? "other"}:${info?.source ?? "turn"}`;
      if ((this.errorsThisTurn.get(key) ?? 0) >= 1) return;
      this.errorsThisTurn.set(key, (this.errorsThisTurn.get(key) ?? 0) + 1);
      this.errorsThisSession++;
      this.enqueueQuietly({
        name: "error",
        errorClass: info?.errorClass as ErrorClass,
        source: info?.source as ErrorSource,
      });
    } catch {
      // Swallowed: error reporting is fire-and-forget.
    }
  }

  maybeHeartbeat(): void {
    try {
      if (!this.enabled) return;
      this.ensureInstallAndHeartbeat();
    } catch {
      // Swallowed: see sessionStart.
    }
  }

  flush(_reason?: TelemetryFlushReason): Promise<void> {
    if (!this.enabled || this.endpoint === null) return Promise.resolve();
    // Re-entrancy guard: interval, threshold and explicit flushes can overlap,
    // and a second concurrent read-send-drop of the same queue would
    // double-send the same batch.
    if (this.flushPromise) return this.flushPromise;
    this.pendingSinceFlush = 0;
    const run = (async () => {
      try {
        await this.flushOnce(TELEMETRY_MAX_FAILED_ATTEMPTS);
      } catch {
        // Every flush failure is swallowed by design.
      } finally {
        this.flushPromise = null;
      }
    })();
    this.flushPromise = run;
    return run;
  }

  async shutdown(): Promise<void> {
    if (this.intervalHandle !== null) {
      try {
        this.clearIntervalFn(this.intervalHandle);
      } catch {
        // Timer cleanup is best-effort.
      }
      this.intervalHandle = null;
    }
    if (!this.enabled || this.endpoint === null) return;
    // Settle any in-flight flush first: sending the same queue twice would
    // double-count install/heartbeat/session_start in the dataset.
    if (this.flushPromise) await this.flushPromise;
    try {
      // Single attempt: exit latency is bounded by one timeout, not a retry loop.
      await this.flushOnce(1);
    } catch {
      // Swallowed: shutdown must never throw or delay exit beyond budget.
    }
  }

  async erase(): Promise<boolean> {
    if (!this.enabled || this.endpoint === null) return false;
    try {
      const installId = this.identity.peekInstallId();
      if (installId === null) return false;
      const url = joinTelemetryEndpoint(this.endpoint, "/v1/delete");
      const body = JSON.stringify({
        schema: TELEMETRY_SCHEMA_VERSION,
        installId,
      });
      const { status } = await this.transport(url, body, this.flushTimeoutMs);
      return status >= 200 && status < 300;
    } catch {
      return false;
    }
  }

  private ensureInstallAndHeartbeat(): void {
    const before = this.identity.peekInstallId();
    const installId = this.identity.ensureInstallId();
    const stamp = this.now().toISOString();
    const fresh: TelemetryEvent[] = [];
    if (before === null) {
      fresh.push(
        buildEvent(
          { installId, sessionId: this.sessionId, ts: stamp, app: this.app },
          { name: "install" },
        ),
      );
    }
    const due = this.identity.heartbeatDue(this.now());
    if (due) {
      fresh.push(
        buildEvent(
          { installId, sessionId: this.sessionId, ts: stamp, app: this.app },
          { name: "heartbeat" },
        ),
      );
    }
    if (fresh.length > 0 && this.persist(fresh) && due) {
      this.identity.markHeartbeatEnqueued(this.now());
    }
  }

  private enqueueQuietly(input: TelemetryEventInput): void {
    try {
      if (!this.enabled) return;
      const installId =
        this.identity.peekInstallId() ?? this.identity.ensureInstallId();
      const event = buildEvent(
        {
          installId,
          sessionId: this.sessionId,
          ts: this.now().toISOString(),
          app: this.app,
        },
        input,
      );
      if (!this.persist([event])) return;
      this.pendingSinceFlush++;
      if (this.pendingSinceFlush >= TELEMETRY_AUTO_FLUSH_THRESHOLD) {
        void this.flush("threshold");
      }
    } catch {
      // Swallowed: enqueue is fire-and-forget.
    }
  }

  private enqueue(input: TelemetryEventInput): void {
    const installId =
      this.identity.peekInstallId() ?? this.identity.ensureInstallId();
    const event = buildEvent(
      {
        installId,
        sessionId: this.sessionId,
        ts: this.now().toISOString(),
        app: this.app,
      },
      input,
    );
    if (!this.persist([event])) return;
    this.pendingSinceFlush++;
    if (this.pendingSinceFlush >= TELEMETRY_AUTO_FLUSH_THRESHOLD) {
      void this.flush("threshold");
    }
  }

  // The queue is an opaque JSONL store: it validates name/ts on read and
  // round-trips the rest untouched, so the envelope crosses the boundary as
  // data. The cast is the one place that fact is stated.
  private persist(events: TelemetryEvent[]): boolean {
    return this.queue.append(events as unknown as QueuedTelemetryEvent[]);
  }

  private nextBatch(events: TelemetryEvent[]): TelemetryEvent[] {
    const batch: TelemetryEvent[] = [];
    for (const event of events) {
      if (batch.length >= MAX_BATCH_EVENTS) break;
      const candidate = buildBatch([...batch, event]);
      const bytes = new TextEncoder().encode(JSON.stringify(candidate)).length;
      if (batch.length > 0 && bytes > MAX_BATCH_BYTES) break;
      batch.push(event);
    }
    return batch;
  }

  private async flushOnce(maxFailedAttempts: number): Promise<void> {
    if (this.endpoint === null) return;
    const url = joinTelemetryEndpoint(this.endpoint, "/v1/events");
    let failures = 0;
    while (failures < maxFailedAttempts) {
      const queued = this.queue.readAll() as unknown as TelemetryEvent[];
      if (queued.length === 0) return;
      const batch = this.nextBatch(queued);
      if (batch.length === 0) return;
      const body = JSON.stringify(buildBatch(batch));
      if (new TextEncoder().encode(body).length > MAX_BATCH_BYTES) {
        // A single event that can never fit the byte cap is poisoned for
        // every future batch too; drop it instead of wedging the queue.
        this.queue.dropSent(1);
        continue;
      }
      let status: number | null = null;
      try {
        status = (await this.transport(url, body, this.flushTimeoutMs)).status;
      } catch {
        failures++;
        continue;
      }
      if (status >= 200 && status < 300) {
        this.queue.dropSent(batch.length);
        continue;
      }
      if (status === 400) {
        // Poisons the batch for the current schema: drop so a taxonomy change
        // cannot wedge old queue entries forever.
        this.queue.dropSent(batch.length);
        continue;
      }
      failures++;
    }
  }
}

export function createTelemetryClient(
  options: CreateTelemetryClientOptions,
): TelemetryEmitter {
  return new TelemetryClientImpl(options);
}
