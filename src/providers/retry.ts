import type { ProviderRetryInfo } from "../types.js";
import {
  isUnreachableCode,
  parseRetryAfterMs,
  ProviderError,
  toProviderError,
} from "./provider-error.js";

export const MAX_RETRY_AFTER_MS = 15 * 60_000;
export const MAX_SESSION_RETRIES = 10;
export const RETRY_BASE_DELAY_MS = 2_000;
export const RETRY_MAX_DELAY_MS = 10_000;
export const UNREACHABLE_WINDOW_MS = 60 * 60_000;
export const UNREACHABLE_MAX_DELAY_MS = 30_000;
export const MAX_TIMEOUT_RETRIES = 3;
export const MAX_ONE_SHOT_RETRIES = 3;
export const RATE_LIMIT_FLOOR_MS = 5_000;
export const RATE_LIMIT_FLOOR_MAX_MS = 60_000;
export const RETRY_JITTER_MIN = 0.8;
export const RETRY_JITTER_MAX = 1.2;

function rateLimitFloorMs(attempt: number): number {
  return Math.min(RATE_LIMIT_FLOOR_MS * 2 ** attempt, RATE_LIMIT_FLOOR_MAX_MS);
}

export function retryDelayMs(
  response: Response,
  attempt: number,
  baseMs: number,
): number {
  const retryAfter = parseRetryAfterMs(response.headers);
  if (retryAfter !== undefined) {
    return Math.min(retryAfter, MAX_RETRY_AFTER_MS);
  }
  const exp = baseMs * 2 ** attempt;
  // Queued lanes occupy downstream concurrency for tens of seconds, so a
  // sub-second 429 retry only re-queues and burns the attempt budget.
  return response.status === 429
    ? Math.min(Math.max(exp, rateLimitFloorMs(attempt)), MAX_RETRY_AFTER_MS)
    : Math.min(exp, MAX_RETRY_AFTER_MS);
}

export function isRetryableStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 409 ||
    status === 429 ||
    (status >= 500 && status < 600)
  );
}

export interface ProviderRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxRetryAfterMs?: number;
  unreachableWindowMs?: number;
  unreachableMaxDelayMs?: number;
  maxTimeoutRetries?: number;
  jitter?: boolean;
  random?: () => number;
  now?: () => number;
}

export interface ProviderRetryDecision {
  retry: boolean;
  attempt: number;
  delayMs: number;
  at: number;
  exhausted: boolean;
}

export class ProviderRetryPolicy {
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly unreachableWindowMs: number;
  private readonly unreachableMaxDelayMs: number;
  private readonly maxTimeoutRetries: number;
  private readonly jitter: boolean;
  private readonly random: () => number;
  private readonly now: () => number;
  private attempts = 0;
  private generalRetries = 0;
  private unreachableRetries = 0;
  private timeoutRetries = 0;
  private unreachableStartedAt: number | undefined;

  constructor(options: ProviderRetryOptions = {}) {
    this.maxRetries = options.maxRetries ?? MAX_SESSION_RETRIES;
    this.baseDelayMs = options.baseDelayMs ?? RETRY_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? RETRY_MAX_DELAY_MS;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? MAX_RETRY_AFTER_MS;
    this.unreachableWindowMs =
      options.unreachableWindowMs ?? UNREACHABLE_WINDOW_MS;
    this.unreachableMaxDelayMs =
      options.unreachableMaxDelayMs ?? UNREACHABLE_MAX_DELAY_MS;
    this.maxTimeoutRetries = options.maxTimeoutRetries ?? MAX_TIMEOUT_RETRIES;
    this.jitter = options.jitter ?? true;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
  }

  private jittered(base: number): number {
    if (!this.jitter) return Math.round(base);
    const factor =
      RETRY_JITTER_MIN + this.random() * (RETRY_JITTER_MAX - RETRY_JITTER_MIN);
    return Math.round(base * factor);
  }

  decide(
    error: ProviderError,
    options: { allowRetry?: boolean } = {},
  ): ProviderRetryDecision {
    const now = this.now();
    const allow = options.allowRetry !== false && error.isRetryable;
    if (error.kind === "transport" && isUnreachableCode(error.transportCode)) {
      if (this.unreachableStartedAt === undefined) {
        this.unreachableStartedAt = now;
      }
      if (now - this.unreachableStartedAt > this.unreachableWindowMs) {
        return {
          retry: false,
          attempt: this.attempts + 1,
          delayMs: 0,
          at: now,
          exhausted: true,
        };
      }
      const base = Math.min(
        this.baseDelayMs * 2 ** this.unreachableRetries,
        this.unreachableMaxDelayMs,
      );
      this.unreachableRetries += 1;
      this.attempts += 1;
      const delayMs = Math.min(this.jittered(base), this.unreachableMaxDelayMs);
      return {
        retry: allow,
        attempt: this.attempts,
        delayMs,
        at: now + delayMs,
        exhausted: false,
      };
    }

    if (this.generalRetries >= this.maxRetries) {
      return {
        retry: false,
        attempt: this.attempts + 1,
        delayMs: 0,
        at: now,
        exhausted: true,
      };
    }
    const retryIndex = this.generalRetries;
    const base = Math.min(this.baseDelayMs * 2 ** retryIndex, this.maxDelayMs);
    this.generalRetries += 1;
    this.attempts += 1;

    const isTimeout =
      error.transportCode === "Timeout" ||
      error.transportCode?.toUpperCase() === "ETIMEDOUT";
    if (isTimeout) {
      this.timeoutRetries += 1;
      if (this.timeoutRetries > this.maxTimeoutRetries) {
        return {
          retry: false,
          attempt: this.attempts,
          delayMs: 0,
          at: now,
          exhausted: false,
        };
      }
    }

    let delayMs = this.jittered(base);
    if (error.status === 429) {
      delayMs = Math.max(delayMs, rateLimitFloorMs(retryIndex));
    }
    if (
      (error.kind === "rate_limit" || error.kind === "provider_internal") &&
      error.retryAfterMs !== undefined
    ) {
      delayMs = Math.max(
        delayMs,
        Math.min(error.retryAfterMs, this.maxRetryAfterMs),
      );
    }
    return {
      retry: allow,
      attempt: this.attempts,
      delayMs,
      at: now + delayMs,
      exhausted: false,
    };
  }
}

export interface RetryRunOptions extends ProviderRetryOptions {
  signal?: AbortSignal;
  onRetry?: (info: ProviderRetryInfo) => void | Promise<void>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function retryInfo(
  decision: ProviderRetryDecision,
  error: ProviderError,
): ProviderRetryInfo {
  return {
    attempt: decision.attempt,
    delayMs: decision.delayMs,
    at: decision.at,
    ...(error.status !== undefined ? { status: error.status } : {}),
    reason: error.reason,
    kind: error.kind,
  };
}

export async function withProviderRetry<T>(
  operation: () => Promise<T>,
  options: RetryRunOptions = {},
): Promise<T> {
  const policy = new ProviderRetryPolicy(options);
  const sleep = options.sleep ?? delay;
  while (true) {
    try {
      return await operation();
    } catch (raw) {
      if (
        options.signal?.aborted ||
        (raw instanceof Error &&
          (raw.message === "USER_CANCELLED" ||
            raw.message.startsWith("USER_CANCELLED")))
      ) {
        throw raw;
      }
      const error = toProviderError(raw);
      const decision = policy.decide(error, { allowRetry: true });
      if (!decision.retry) throw raw;
      await options.onRetry?.(retryInfo(decision, error));
      await sleep(decision.delayMs, options.signal);
    }
  }
}

function isSafeOneShotRetry(error: ProviderError): boolean {
  if (error.shouldRetryOverride === true) return true;
  if (error.shouldRetryOverride === false) return false;
  if (error.kind === "rate_limit") return true;
  if (
    error.kind === "provider_internal" &&
    (error.status === 503 || error.status === 529)
  ) {
    return true;
  }
  if (error.kind === "transport") {
    if (error.delivery === "not-sent") return true;
    return (
      error.transportCode === "ECONNREFUSED" ||
      isUnreachableCode(error.transportCode)
    );
  }
  return false;
}

export async function retryOneShot<T>(
  operation: () => Promise<T>,
  options: RetryRunOptions = {},
): Promise<T> {
  const policy = new ProviderRetryPolicy(options);
  const sleep = options.sleep ?? delay;
  let retries = 0;
  while (true) {
    try {
      return await operation();
    } catch (raw) {
      const error = toProviderError(raw);
      if (retries >= MAX_ONE_SHOT_RETRIES || !isSafeOneShotRetry(error)) {
        throw raw;
      }
      const decision = policy.decide(error, { allowRetry: true });
      if (!decision.retry) throw raw;
      retries += 1;
      await options.onRetry?.(retryInfo(decision, error));
      await sleep(decision.delayMs, options.signal);
    }
  }
}

export const DEFAULT_STREAM_IDLE_MS = 120_000;

export type StreamChunkReader = Pick<
  ReadableStreamDefaultReader<Uint8Array>,
  "read"
> &
  Partial<Pick<ReadableStreamDefaultReader<Uint8Array>, "cancel">>;

export type StreamChunkResult = Awaited<
  ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>
>;

export async function nextStreamChunk(
  reader: StreamChunkReader,
  idleMs: number,
  signal?: AbortSignal,
): Promise<StreamChunkResult> {
  if (signal?.aborted) {
    throw new Error("USER_CANCELLED");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cleanup = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
  };
  const readPromise = reader.read();
  return new Promise<StreamChunkResult>((resolve, reject) => {
    timer = setTimeout(() => {
      cleanup();
      reader.cancel?.().catch(() => {});
      reject(
        new ProviderError("transport", "PROVIDER_STREAM_IDLE_TIMEOUT", {
          transportCode: "Timeout",
          delivery: "accepted",
          interruptedStream: true,
        }),
      );
    }, idleMs);
    onAbort = () => {
      cleanup();
      reader.cancel?.().catch(() => {});
      reject(new Error("USER_CANCELLED"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    readPromise.then(
      (result) => {
        cleanup();
        resolve(result);
      },
      (err) => {
        cleanup();
        reject(signal?.aborted ? new Error("USER_CANCELLED") : err);
      },
    );
  });
}

const RETRYABLE_STREAM_PREFIXES = [
  "PROVIDER_CONNECTION_FAILED",
  "PROVIDER_STREAM_IDLE_TIMEOUT",
  "PROVIDER_RATE_LIMITED",
  "PROVIDER_INVALID_RESPONSE",
];

const RETRYABLE_STREAM_PATTERN =
  /fetch failed|network|ECONNRESET|ECONNREFUSED|ETIMEDOUT|terminated|socket hang up/i;

export function isRetryableStreamError(error: unknown): boolean {
  if (error instanceof ProviderError) return error.isRetryable;
  if (!(error instanceof Error)) return false;
  const message = error.message ?? "";
  if (message === "USER_CANCELLED" || message.startsWith("USER_CANCELLED"))
    return false;
  if (RETRYABLE_STREAM_PREFIXES.some((prefix) => message.startsWith(prefix)))
    return true;
  return RETRYABLE_STREAM_PATTERN.test(message);
}

export function resolveStreamIdleMs(value: unknown): number {
  const idleMs = value ?? DEFAULT_STREAM_IDLE_MS;
  return typeof idleMs === "number" && Number.isFinite(idleMs) && idleMs > 0
    ? idleMs
    : DEFAULT_STREAM_IDLE_MS;
}

export async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("USER_CANCELLED"));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Error("USER_CANCELLED"));
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}
