import type { Message } from "../types.js";
import { hoistToolImages } from "./tool-media.js";

const DEFAULT_INTERVAL_MS = 240_000;
const CACHE_LIFETIME_FRACTION = 0.9;

export interface WarmingOptions {
  provider: {
    generate(request: any): Promise<any>;
    /** Resolved prompt-cache lifetime; the "auto" interval derives from it. */
    cacheTtlMs?: number;
  };
  model: string;
  getMessages(): Message[] | null;
  /** Session id of the latest request, so a ping routes to the same cache. */
  getSessionId?(): string | undefined;
  /** Tool definitions of the last real request, so the warmed prefix matches. */
  getTools?(): unknown[] | undefined;
  intervalMs: number | "auto";
  durationMs: number;
  schedule?: (fn: () => void, ms: number) => number;
  cancel?: (handle: number) => void;
}

/** Opt-in keep-alive that reuses the last context while the prompt cache lives. */
export class CacheWarmer {
  active = false;
  private intervalHandle: number | undefined;
  private durationHandle: number | undefined;
  private readonly schedule: (fn: () => void, ms: number) => number;
  private readonly cancel: (handle: number) => void;

  constructor(private readonly options: WarmingOptions) {
    this.schedule =
      options.schedule ??
      ((fn, ms) => setInterval(fn, ms) as unknown as number);
    this.cancel =
      options.cancel ??
      ((handle) =>
        clearInterval(handle as unknown as ReturnType<typeof setInterval>));
  }

  /** Resolved per start: a provider switch can change the cache lifetime. */
  private intervalMs(): number {
    const configured = this.options.intervalMs;
    if (configured !== "auto") return configured;
    const ttl = this.options.provider.cacheTtlMs;
    return ttl
      ? Math.round(ttl * CACHE_LIFETIME_FRACTION)
      : DEFAULT_INTERVAL_MS;
  }

  start(): void {
    if (this.active) return;
    const interval = this.intervalMs();
    // A cache that outlives the window needs no keep-alive.
    if (interval >= this.options.durationMs) return;
    this.active = true;
    this.intervalHandle = this.schedule(() => void this.tick(), interval);
    this.durationHandle = this.schedule(
      () => this.stop(),
      this.options.durationMs,
    );
  }

  stop(): void {
    if (this.intervalHandle !== undefined) this.cancel(this.intervalHandle);
    if (this.durationHandle !== undefined) this.cancel(this.durationHandle);
    this.intervalHandle = undefined;
    this.durationHandle = undefined;
    this.active = false;
  }

  /** Send one keep-alive call. A reported cache miss ends warming. */
  async tick(): Promise<void> {
    if (!this.active) return;
    const messages = this.options.getMessages();
    if (!messages || messages.length === 0) return;
    try {
      // Same prefix as the last real request (messages and tools), with the
      // smallest possible completion: only the cache entry matters.
      const response = await this.options.provider.generate({
        model: this.options.model,
        messages: hoistToolImages(messages),
        tools: this.options.getTools?.() ?? [],
        sessionId: this.options.getSessionId?.(),
        options: { max_tokens: 1 },
      });
      const usage = response?.usage;
      const reportsCounters =
        usage &&
        (usage.cacheRead !== undefined || usage.cacheWrite !== undefined);
      if (reportsCounters && usage.cacheRead === 0) this.stop();
    } catch {
      this.stop();
    }
  }
}
