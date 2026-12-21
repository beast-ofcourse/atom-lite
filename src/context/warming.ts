import type {
  CacheWarmingConfig,
  Message,
  ModelRequest,
  ModelResponse,
  ModelVariant,
  ProviderCacheConfig,
  TokenUsage,
  ToolDefinition,
} from "../types.js";
import { parseCacheTtlMs } from "../providers/cache.js";
import { hoistToolImages } from "./tool-media.js";

const DEFAULT_INTERVAL_MS = 240_000;
const DEFAULT_DURATION_MS = 1_800_000;
const DEFAULT_CACHE_TTL_MS = 300_000;
const CACHE_LIFETIME_FRACTION = 0.9;
const KEEP_ALIVE_PROMPT =
  "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK";

export interface WarmingRequest {
  model: string;
  messages: Message[];
  tools?: ToolDefinition[];
  variant?: ModelVariant;
  options?: Record<string, unknown>;
  sessionId?: string;
}

export interface WarmingConfig {
  interval: number | "auto";
  duration: number;
}

/** Resolve a provider/model warming override over the runtime's global setting. */
export function resolveWarmingConfig(
  fallback: CacheWarmingConfig | undefined,
  override?: CacheWarmingConfig,
): WarmingConfig | null {
  const chosen = override !== undefined ? override : fallback;
  if (chosen === undefined || chosen === false) return null;
  if (chosen === true) {
    return { interval: "auto", duration: DEFAULT_DURATION_MS };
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
  model: string;
  getMessages?: () => Message[] | null;
  /** Session id of the latest request, so a ping routes to the same cache. */
  getSessionId?: () => string | undefined;
  /** Tool definitions of the last real request, so the warmed prefix matches. */
  getTools?: () => ToolDefinition[] | undefined;
  /** Provider request options of the last real request. */
  getOptions?: () => Record<string, unknown> | undefined;
  /** Variant of the last real request. */
  getVariant?: () => ModelVariant | undefined;
  /** Explicit timing fallback when `warming` is not provided. */
  intervalMs?: number | "auto";
  durationMs?: number;
  schedule?: (fn: () => void, ms: number) => number;
  cancel?: (handle: number) => void;
  now?: () => number;
}

/** Opt-in keep-alive that reuses the last request while the prompt cache lives. */
export class CacheWarmer {
  active = false;
  private timerHandle: number | undefined;
  private provider: WarmingOptions["provider"];
  private model: string;
  private lastRequest: WarmingRequest | null = null;
  private inFlight = 0;
  private pinging = false;
  private pendingPing = false;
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
    this.model = options.model;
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

  setProvider(provider: WarmingOptions["provider"], model?: string): void {
    this.provider = provider;
    if (model !== undefined) this.model = model;
    this.lastRequest = null;
  }

  private resolveConfig(): WarmingConfig | null {
    const fallback =
      this.options.warming === undefined &&
      (this.options.intervalMs !== undefined ||
        this.options.durationMs !== undefined)
        ? {
            interval: this.options.intervalMs ?? "auto",
            duration: this.options.durationMs ?? DEFAULT_DURATION_MS,
          }
        : this.options.warming;
    return resolveWarmingConfig(fallback, this.provider.cacheProfile?.warming);
  }

  /** Record a non-warming request and restart the interval and window from its send time. */
  beginRequest(request: WarmingRequest): void {
    this.lastRequest = request;
    this.inFlight += 1;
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

  start(): void {
    if (this.active) return;
    this.anchor(this.now());
  }

  stop(): void {
    this.cancelTimer();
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
    if (now >= this.expiresAt) {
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
    const ttl = this.resolvedCacheTtlMs();
    const interval =
      config.interval === "auto"
        ? ttl
          ? Math.round(ttl * CACHE_LIFETIME_FRACTION)
          : DEFAULT_INTERVAL_MS
        : config.interval;
    if (
      config.interval === "auto" &&
      ttl !== undefined &&
      ttl >= config.duration
    ) {
      this.active = false;
      return;
    }
    if (interval <= 0 || interval >= config.duration) {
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

  private resolvedCacheTtlMs(): number | undefined {
    const ttl =
      this.provider.cacheTtlMs ??
      parseCacheTtlMs(this.provider.cacheProfile?.ttl);
    return typeof ttl === "number" && ttl > 0 ? ttl : undefined;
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

  private fallbackRequest(): WarmingRequest | null {
    const messages = this.options.getMessages?.();
    if (!messages) return null;
    const tools = this.options.getTools?.();
    const variant = this.options.getVariant?.();
    const options = this.options.getOptions?.();
    const sessionId = this.options.getSessionId?.();
    return {
      model: this.model,
      messages,
      ...(tools !== undefined ? { tools } : {}),
      ...(variant !== undefined ? { variant } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
  }

  private pingRequest(): ModelRequest | null {
    const shape = this.lastRequest ?? this.fallbackRequest();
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
      ...(shape.options !== undefined ? { options: shape.options } : {}),
      ...(shape.sessionId !== undefined ? { sessionId: shape.sessionId } : {}),
    };
  }

  private async sendPing(sentAt: number): Promise<void> {
    const request = this.pingRequest();
    if (!request) return;
    this.cancelTimer();
    this.pendingPing = false;
    const generation = this.generation;
    this.pinging = true;
    let response: ModelResponse | undefined;
    try {
      response = await this.provider.generate(request);
    } catch {
      // A failed ping never fails the session; the next interval retries.
    } finally {
      this.pinging = false;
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
    const now = this.now();
    if (!this.active || now >= this.expiresAt) {
      if (this.active) this.stop();
      return;
    }
    this.nextPingAt = sentAt + this.intervalMs;
    this.scheduleNext(now);
  }
}
