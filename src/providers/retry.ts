export const MAX_RETRY_AFTER_MS = 60_000;

export function retryDelayMs(
  response: Response,
  attempt: number,
  baseMs: number,
): number {
  const ra = response.headers.get("retry-after");
  if (ra) {
    const sec = Number(ra);
    if (Number.isFinite(sec) && sec >= 0) {
      return Math.min(sec * 1000, MAX_RETRY_AFTER_MS);
    }
    const date = Date.parse(ra);
    if (!isNaN(date)) {
      const ms = date - Date.now();
      if (ms > 0) return Math.min(ms, MAX_RETRY_AFTER_MS);
    }
  }
  const exp = baseMs * 2 ** attempt;
  // Queued lanes occupy downstream concurrency for tens of seconds, so a
  // sub-second 429 retry only re-queues and burns the attempt budget.
  return response.status === 429 ? Math.max(exp, 5_000 * 2 ** attempt) : exp;
}

export function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600);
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
    throw signal.reason ?? new Error("USER_CANCELLED");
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
      reject(new Error("PROVIDER_STREAM_IDLE_TIMEOUT"));
    }, idleMs);
    onAbort = () => {
      cleanup();
      reader.cancel?.().catch(() => {});
      reject(signal?.reason ?? new Error("USER_CANCELLED"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    readPromise.then(
      (result) => {
        cleanup();
        resolve(result);
      },
      (err) => {
        cleanup();
        reject(err);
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

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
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
