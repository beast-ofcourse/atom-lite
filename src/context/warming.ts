import type {
  CacheWarmingConfig,
  ModelRequest,
  ModelResponse,
  ProviderCacheConfig,
  TokenUsage,
} from "../types.js";
import {
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_WARMING_DURATION_MS,
  resolveCacheTtlMs,
} from "../providers/cache.js";
import { hoistToolImages } from "./tool-media.js";

const DEFAULT_INTERVAL_MS = 240_000;
const CACHE_LIFETIME_FRACTION = 0.9;
const KEEP_ALIVE_PROMPT =
  "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK";

export type WarmingRequest = Pick<
  ModelRequest,
  "model" | "messages" | "tools" | "variant" | "options" | "sessionId"
>;

type WarmingConfig = Exclude<CacheWarmingConfig, boolean>;

function resolveWarmingConfig(
  fallback: CacheWarmingConfig | undefined,
  override?: CacheWarmingConfig,
): WarmingConfig | null {
  const chosen = override !== undefined ? override : fallback;
  if (chosen === undefined || chosen === false) return null;
  if (chosen === true) {
    return { interval: "auto", duration: DEFAULT_WARMING_DURATION_MS };
  }
  return { interval: chosen.interval, duration: chosen.duration };
}

function isCacheMiss(usage: TokenUsage | undefined): boolean {
  if (!usage) return false;
  if (usage.cacheWrite !== undefined) {
    return (usage.cacheRead ?? 0) < usage.cacheWrite;
  }
  if (usage.cacheRead !== undefined) return usage.cacheRead === 0;
  return false;
}

export interface WarmingOptions {
  provider: {
    generate(request: ModelRequest): Promise<ModelResponse>;
    /** Resolved prompt-cache lifetime; the "auto" interval derives from it. */
    cacheTtlMs?: number;
    /** Resolved prompt-cache profile; its warming setting overrides `warming`. */
    cacheProfile?: ProviderCacheConfig;
  };
  /** Runtime-default warming setting (global `context.warming`). */
  warming?: CacheWarmingConfig;
  schedule?: (fn: () => void, ms: number) => number;
  cancel?: (handle: number) => void;
  now?: () => number;
}

/** Opt-in keep-alive that reuses the last request while the prompt cache lives. */
export class CacheWarmer {
  active = false;
  private timerHandle: number | undefined;
  private provider: WarmingOptions["provider"];
  private lastRequest: WarmingRequest | null = null;
  private inFlight = 0;
  private pinging = false;
  private pendingPing = false;
  private activePing: Promise<void> | null = null;
  private pingController: AbortController | null = null;
  private generation = 0;
  private intervalMs = DEFAULT_INTERVAL_MS;
  private cacheTtlMs = DEFAULT_CACHE_TTL_MS;
  private expiresAt = 0;
  private nextPingAt = 0;
  private cacheSentAt = 0;
  private readonly schedule: (fn: () => void, ms: number) => number;
  private readonly cancel: (handle: number) => void;
  private readonly now: () => number;

  constructor(private readonly options: WarmingOptions) {
    this.provider = options.provider;
    this.now = options.now ?? (() => Date.now());
    this.schedule =
      options.schedule ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return handle as unknown as number;
      });
    this.cancel =
      options.cancel ??
      ((handle) =>
        clearTimeout(handle as unknown as ReturnType<typeof setTimeout>));
  }

  setProvider(provider: WarmingOptions["provider"]): void {
    this.provider = provider;
    this.lastRequest = null;
  }

  private resolveConfig(): WarmingConfig | null {
    return resolveWarmingConfig(
      this.options.warming,
      this.provider.cacheProfile?.warming,
    );
  }

  /**
   * Record a non-warming request and restart the interval and window from its
   * send time. A ping already awaiting the provider settles first so the real
   * request never overlaps it.
   */
  async beginRequest(request: WarmingRequest): Promise<void> {
    this.inFlight += 1;
    if (this.activePing) await this.activePing;
    this.lastRequest = request;
    this.anchor(this.now());
  }

  /** Release one in-flight request and send a deferred ping if the cache is still alive. */
  async endRequest(): Promise<void> {
    if (this.inFlight > 0) this.inFlight -= 1;
    if (this.inFlight > 0 || !this.pendingPing || !this.active) return;
    if (this.pinging) return;
    this.pendingPing = false;
    const now = this.now();
    if (now >= this.expiresAt || now >= this.cacheSentAt + this.cacheTtlMs) {
      this.stop();
      return;
    }
    await this.sendPing(now);
  }

  stop(): void {
    this.cancelTimer();
    this.pingController?.abort();
    this.pendingPing = false;
    this.active = false;
    this.generation += 1;
  }

  reset(): void {
    this.stop();
    this.lastRequest = null;
  }

  /** Send one keep-alive call now, deferring while a real request is running. */
  async tick(): Promise<void> {
    if (!this.active) return;
    const now = this.now();
    if (now >= this.expiresAt || now >= this.cacheSentAt + this.cacheTtlMs) {
      this.stop();
      return;
    }
    if (this.inFlight > 0 || this.pinging) {
      this.pendingPing = true;
      return;
    }
    await this.sendPing(now);
  }

  private anchor(now: number): void {
    this.cancelTimer();
    this.pendingPing = false;
    this.generation += 1;
    const config = this.resolveConfig();
    if (!config) {
      this.active = false;
      return;
    }
    const ttl = resolveCacheTtlMs(this.provider);
    const interval =
      config.interval === "auto"
        ? ttl !== undefined
          ? Math.round(ttl * CACHE_LIFETIME_FRACTION)
          : DEFAULT_INTERVAL_MS
        : config.interval;
    if (
      (ttl !== undefined && ttl >= config.duration) ||
      interval <= 0 ||
      interval >= config.duration
    ) {
      this.active = false;
      return;
    }
    this.active = true;
    this.intervalMs = interval;
    this.cacheTtlMs = ttl ?? Math.max(DEFAULT_CACHE_TTL_MS, interval);
    this.expiresAt = now + config.duration;
    this.nextPingAt = now + interval;
    this.cacheSentAt = now;
    this.scheduleNext(now);
  }

  private scheduleNext(now: number): void {
    const due = Math.min(this.nextPingAt, this.expiresAt);
    this.timerHandle = this.schedule(
      () => this.onTimer(),
      Math.max(0, due - now),
    );
  }

  private onTimer(): void {
    this.timerHandle = undefined;
    void this.tick();
  }

  private cancelTimer(): void {
    if (this.timerHandle === undefined) return;
    this.cancel(this.timerHandle);
    this.timerHandle = undefined;
  }

  private pingRequest(signal: AbortSignal): ModelRequest | null {
    const shape = this.lastRequest;
    if (!shape || shape.messages.length === 0) return null;
    return {
      model: shape.model,
      messages: [
        ...hoistToolImages(shape.messages),
        {
          role: "user",
          content: [{ type: "text", text: KEEP_ALIVE_PROMPT }],
        },
      ],
      tools: shape.tools ?? [],
      ...(shape.variant !== undefined ? { variant: shape.variant } : {}),
      options: { ...(shape.options ?? {}), max_tokens: 1 },
      ...(shape.sessionId !== undefined ? { sessionId: shape.sessionId } : {}),
      signal,
    };
  }

  private sendPing(sentAt: number): Promise<void> {
    const ping = this.runPing(sentAt);
    this.activePing = ping;
    return ping.finally(() => {
      if (this.activePing === ping) this.activePing = null;
    });
  }

  private async runPing(sentAt: number): Promise<void> {
    const now = this.now();
    if (now >= this.expiresAt || now >= this.cacheSentAt + this.cacheTtlMs) {
      this.stop();
      return;
    }
    const controller = new AbortController();
    const request = this.pingRequest(controller.signal);
    if (!request) return;
    this.cancelTimer();
    this.pendingPing = false;
    const generation = this.generation;
    this.pinging = true;
    this.pingController = controller;
    let response: ModelResponse | undefined;
    try {
      response = await this.provider.generate(request);
    } catch {
      // A failed ping never fails the session; the next interval retries.
    } finally {
      this.pinging = false;
      if (this.pingController === controller) this.pingController = null;
    }
    if (generation !== this.generation) {
      if (this.pendingPing && this.active && this.inFlight === 0) {
        this.pendingPing = false;
        await this.tick();
      }
      return;
    }
    if (response && isCacheMiss(response.usage)) {
      this.stop();
      return;
    }
    if (response) this.cacheSentAt = sentAt;
    const settledAt = this.now();
    if (!this.active || settledAt >= this.expiresAt) {
      if (this.active) this.stop();
      return;
    }
    this.nextPingAt = sentAt + this.intervalMs;
    this.scheduleNext(settledAt);
  }
}
