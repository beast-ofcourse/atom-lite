import type {
  Message,
  ModelInfo,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ProviderCacheConfig,
  ToolCall,
  ToolDefinition,
  TokenUsage,
} from "../types.js";
import { MODEL_LIST_TIMEOUT_MS, type ProviderAdapter } from "./types.js";
import {
  contextWindowFromModelEntry,
  supportsVisionFromModelEntry,
  knownVisionModel,
} from "./context-window.js";
import {
  isRetryableStatus,
  retryDelayMs,
  delay,
  nextStreamChunk,
  resolveStreamIdleMs,
} from "./retry.js";
import { resolveFinishReason } from "./finish-reason.js";
import {
  parseArgs,
  assembleToolCalls,
  toToolCalls,
  type RawToolCallChunk,
} from "./tool-calls.js";
import {
  applyRequestId,
  mergeHeaders,
  resolveRequestId,
  setHeader,
} from "./http-headers.js";
import { parseOpenAIUsage } from "./usage.js";
import {
  cacheHost,
  isOpenAIHost,
  parseCacheTtlMs,
  resolveCacheProfile,
} from "./cache.js";
import {
  collectValueRefs,
  serializeBody,
  stampedValue,
  stampsEqual,
  valueStamp,
  type StampedValue,
} from "./serialization.js";
import {
  mergeVariantBody,
  variantOverlay,
  type VariantRequestOverlay,
} from "./variant-request.js";

function resolveReasoningEffort(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  if (value === "off") return "none";
  if (value === "max") return "xhigh";
  return value;
}

function reasoningEffortFor(
  request: ModelRequest,
  overlay: VariantRequestOverlay,
): string | undefined {
  const effort = request.variant
    ? overlay.settings.effort
    : resolveReasoningEffort(overlay.settings.effort);
  return effort ?? (overlay.settings.reasoning === false ? "none" : undefined);
}

interface ModelListEntry {
  id?: string;
  name?: string;
  meta?: Record<string, unknown>;
  loaded_context_length?: unknown;
  max_context_length?: unknown;
  [key: string]: unknown;
}

type CacheControl = { type: "ephemeral"; ttl?: string };

type OpenAIWireContent =
  | string
  | Array<
      | { type: "text"; text: string; cache_control?: CacheControl }
      | { type: "image_url"; image_url: { url: string } }
      | { type: "file"; file: { filename: string; file_data: string } }
    >;

type OpenAIWireMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: OpenAIWireContent }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    }
  | { role: "tool"; tool_call_id: string; content: OpenAIWireContent };

export interface OpenAICompatibleConfig {
  id: string;
  baseUrl: string;
  model: string;
  apiKey?: string | null;
  headers?: Record<string, string>;
  contextWindow?: number;
  supportsVision?: boolean;
  /** Per-provider cache layer. */
  cache?: ProviderCacheConfig;
  /** Per-model cache layer, overriding `cache` field by field. */
  modelCache?: ProviderCacheConfig;
  /** Per-model cache layers keyed by model id, matching config `models`. */
  modelCaches?: Record<string, { cache?: ProviderCacheConfig } | undefined>;
}

const MAX_CACHE_AFFINITY_LENGTH = 64;

function cacheAffinityValue(sessionId: string | undefined): string | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed) return undefined;
  const codePoints = Array.from(trimmed);
  return codePoints.length <= MAX_CACHE_AFFINITY_LENGTH
    ? trimmed
    : codePoints.slice(0, MAX_CACHE_AFFINITY_LENGTH).join("");
}

function cacheAffinity(
  cache: ProviderCacheConfig,
  sessionId: string | undefined,
): { header?: string; bodyKey?: string; value: string } | undefined {
  const value = cacheAffinityValue(sessionId);
  if (!value) return undefined;
  const { sessionHeader: header, sessionKey: bodyKey } = cache;
  if (!header && !bodyKey) return undefined;
  return { header, bodyKey, value };
}

/**
 * Prompt-cache breakpoints in Anthropic's inline style, applied to an
 * OpenAI-compatible wire body. A provider caches the longest leading run that
 * matches an earlier request, so markers go on the last tool, the stable head
 * (first and last leading system message), and the last cacheable
 * conversation message. Volatile trailing system messages are never marked.
 * The API allows four.
 */
const CACHE_MARKER_CAP = 4;

function markerHint(ttl: string | undefined): CacheControl {
  return ttl ? { type: "ephemeral", ttl } : { type: "ephemeral" };
}

function markContent(
  content: OpenAIWireContent,
  hint: CacheControl,
): OpenAIWireContent {
  if (typeof content === "string") {
    return [{ type: "text", text: content, cache_control: hint }];
  }
  let index = -1;
  for (let i = content.length - 1; i >= 0; i--) {
    if (content[i].type === "text") {
      index = i;
      break;
    }
  }
  if (index < 0) return content;
  return content.map((part, i) =>
    i === index && part.type === "text"
      ? { ...part, cache_control: hint }
      : part,
  );
}

function hasCacheableContent(content: OpenAIWireContent): boolean {
  if (typeof content === "string") return true;
  return content.some((part) => part.type === "text");
}

function lastCacheableMessage(
  messages: OpenAIWireMessage[],
  leadingEnd: number,
): number {
  for (let i = messages.length - 1; i >= leadingEnd; i--) {
    const message = messages[i];
    if (message.role === "system") continue;
    if (!("content" in message) || message.content === null) continue;
    if (hasCacheableContent(message.content as OpenAIWireContent)) return i;
  }
  return -1;
}

export interface CacheMarkerPlacement {
  placed: number;
  dropped: number;
}

function warnDroppedMarkers(dropped: number, cap: number): void {
  if (dropped <= 0) return;
  process.emitWarning(
    `Dropped ${dropped} prompt-cache marker(s): the request exceeded the ${cap}-breakpoint cap.`,
  );
}

export function applyCacheMarkers(
  body: Record<string, unknown>,
  format: "anthropic" | "alibaba",
  ttl: string | undefined,
  cap: number = CACHE_MARKER_CAP,
): CacheMarkerPlacement {
  const hint = markerHint(ttl);
  let budget = cap;
  let placed = 0;
  let dropped = 0;
  if (format !== "alibaba") {
    // toWireTools hands back its cached array; never write markers into it.
    const tools = body.tools as Array<Record<string, unknown>> | undefined;
    if (tools?.length) {
      if (budget > 0) {
        const markedTools = [...tools];
        const last = markedTools.length - 1;
        markedTools[last] = { ...markedTools[last], cache_control: hint };
        body.tools = markedTools;
        budget -= 1;
        placed += 1;
      } else {
        dropped += 1;
      }
    }
  }
  const messages = body.messages as OpenAIWireMessage[] | undefined;
  if (!messages?.length) {
    warnDroppedMarkers(dropped, cap);
    return { placed, dropped };
  }
  // The leading run of system messages is the stable head (system prompt,
  // instructions, skills). Later system messages are volatile state placed at
  // the tail on purpose, so marking the last one would cache changing bytes.
  let leadingEnd = 0;
  while (leadingEnd < messages.length && messages[leadingEnd].role === "system")
    leadingEnd++;
  const targets: number[] = [];
  if (leadingEnd > 0) {
    targets.push(0);
    if (leadingEnd > 1) targets.push(leadingEnd - 1);
  }
  const tail = lastCacheableMessage(messages, leadingEnd);
  if (tail >= 0) targets.push(tail);
  const marked = messages.slice();
  for (const index of targets) {
    if (budget <= 0) {
      dropped += 1;
      continue;
    }
    const message = marked[index];
    if (message === undefined || !("content" in message)) {
      dropped += 1;
      continue;
    }
    if (message.content === null) {
      dropped += 1;
      continue;
    }
    const content = markContent(message.content as OpenAIWireContent, hint);
    if (content === message.content) {
      dropped += 1;
      continue;
    }
    marked[index] = { ...message, content } as OpenAIWireMessage;
    budget -= 1;
    placed += 1;
  }
  body.messages = marked;
  warnDroppedMarkers(dropped, cap);
  return { placed, dropped };
}

/** OpenAI's request-level lifetime, only where the endpoint documents it. */
function requestCacheLifetime(
  ttl: string | undefined,
): Record<string, unknown> {
  if (ttl === undefined) return {};
  if (ttl === "24h") return { prompt_cache_retention: ttl };
  return { prompt_cache_options: { ttl } };
}

export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly id: string;
  public model: string;
  readonly cacheTtlMs?: number;
  private baseUrl: string;
  private apiKey: string | null;
  private headers: Record<string, string>;
  private host: string | undefined;
  private readonly cache: ProviderCacheConfig | undefined;
  private readonly modelCache: ProviderCacheConfig | undefined;
  private readonly modelCaches: OpenAICompatibleConfig["modelCaches"];
  private readonly cacheProfiles = new Map<string, ProviderCacheConfig>();
  private contextWindowOverride: number | undefined;
  private supportsVisionOverride: boolean | undefined;
  private modelList?: Promise<ModelListEntry[]>;
  private wireMessageCache = new WeakMap<
    object,
    StampedValue<OpenAIWireMessage | Message>
  >();
  private wireToolsCache?: { stamp: unknown[]; wire: unknown[] };
  private streamOptionsUnsupported = false;

  constructor(config: OpenAICompatibleConfig) {
    this.id = config.id;
    this.baseUrl = config.baseUrl.replace(/\/$/, "");
    this.model = config.model;
    this.apiKey = config.apiKey ?? null;
    this.headers = config.headers ?? {};
    this.host = cacheHost(this.baseUrl);
    this.cache = config.cache;
    this.modelCache = config.modelCache;
    this.modelCaches = config.modelCaches;
    this.cacheTtlMs = parseCacheTtlMs(this.cacheProfile.ttl);
    this.contextWindowOverride = config.contextWindow;
    this.supportsVisionOverride = config.supportsVision;
  }

  /** Resolved prompt-cache profile for the adapter's configured model. */
  get cacheProfile(): ProviderCacheConfig {
    return this.cacheProfileFor(this.model);
  }

  /** Resolved prompt-cache profile for the effective request model. */
  cacheProfileFor(model: string): ProviderCacheConfig {
    const effective = model && model !== "default" ? model : this.model;
    const cached = this.cacheProfiles.get(effective);
    if (cached) return cached;
    const profile = resolveCacheProfile({
      baseUrl: this.baseUrl,
      model: effective,
      provider: this.cache,
      modelConfig:
        (effective === this.model ? this.modelCache : undefined) ??
        this.modelCaches?.[effective]?.cache,
    });
    this.cacheProfiles.set(effective, profile);
    return profile;
  }

  /** Inline markers when the provider declares them, else the request-level lifetime. */
  private applyCacheControls(
    body: Record<string, unknown>,
    profile: ProviderCacheConfig,
  ): void {
    const format = profile.markers;
    const placement =
      format === "anthropic" || format === "alibaba"
        ? applyCacheMarkers(body, format, profile.ttl)
        : { placed: 0, dropped: 0 };
    if (placement.placed === 0 && profile.ttl && isOpenAIHost(this.host)) {
      Object.assign(body, requestCacheLifetime(profile.ttl));
    }
  }

  private fetchModelListFromNetwork(
    timeoutMs: number,
  ): Promise<ModelListEntry[]> {
    return (async () => {
      const res = await fetch(`${this.baseUrl}/models`, {
        headers: this.buildHeaders(),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as {
        data?: ModelListEntry[];
        models?: ModelListEntry[];
      };
      return json.data ?? json.models ?? [];
    })().catch(() => []);
  }

  private fetchModelList(): Promise<ModelListEntry[]> {
    if (!this.modelList) this.modelList = this.fetchModelListFromNetwork(1500);
    return this.modelList;
  }

  async getModelInfo(): Promise<ModelInfo | undefined> {
    const data = await this.fetchModelList();
    if (!data.length) this.modelList = undefined;
    const entry = data.find(
      (m) => String(m?.id ?? m?.name ?? "") === this.model,
    );
    let contextWindow =
      this.contextWindowOverride ?? contextWindowFromModelEntry(entry);
    // llama.cpp nests the usable context under meta; LM Studio exposes it via
    // /api/v0/models. Try those before giving up.
    if (contextWindow === undefined && entry?.meta) {
      const meta = entry.meta;
      if (typeof meta?.n_ctx === "number" && meta.n_ctx > 0)
        contextWindow = meta.n_ctx;
      else if (typeof meta?.n_ctx_train === "number" && meta.n_ctx_train > 0)
        contextWindow = meta.n_ctx_train;
    }
    if (contextWindow === undefined) {
      try {
        const root = this.baseUrl.replace(/\/v1\/?$/, "");
        const host = new URL(root).hostname;
        if (!["localhost", "127.0.0.1", "::1", "0.0.0.0"].includes(host)) {
          throw new Error("non-loopback");
        }
        const res = await fetch(`${root}/api/v0/models`, {
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          const json = (await res.json()) as {
            data?: ModelListEntry[];
            models?: ModelListEntry[];
          };
          const list = json?.data ?? json?.models ?? [];
          const e = list.find(
            (m) => String(m?.id ?? m?.name ?? "") === this.model,
          );
          if (e) {
            if (
              typeof e?.loaded_context_length === "number" &&
              e.loaded_context_length > 0
            )
              contextWindow = e.loaded_context_length;
            else {
              const fromEntry = contextWindowFromModelEntry(e);
              if (fromEntry !== undefined) contextWindow = fromEntry;
              else if (typeof e?.max_context_length === "number")
                contextWindow = e.max_context_length;
            }
          }
        }
      } catch {
        // ignore; keep whatever we have
      }
    }
    return {
      id: this.model,
      contextWindow,
      supportsTools: true,
      supportsStreaming: true,
      supportsVision:
        this.supportsVisionOverride ??
        supportsVisionFromModelEntry(entry) ??
        knownVisionModel(this.model),
    };
  }

  async listModels(): Promise<string[]> {
    const data = await this.fetchModelListFromNetwork(MODEL_LIST_TIMEOUT_MS);
    return data
      .map((m) => m.id ?? m.name)
      .filter((id): id is string => Boolean(id));
  }

  private buildHeaders(
    requestId?: string,
    variantHeaders?: Record<string, string>,
    sessionId?: string,
    cacheProfile: ProviderCacheConfig = this.cacheProfile,
  ): Record<string, string> {
    const h = mergeHeaders(
      { "Content-Type": "application/json" },
      this.headers,
    );
    // A resolved API key wins over a caller-supplied Authorization header,
    // matching the adapter's established precedence.
    if (this.apiKey) {
      setHeader(h, "Authorization", `Bearer ${this.apiKey}`);
    }
    const headers = mergeHeaders(h, variantHeaders);
    applyRequestId(headers, requestId);
    const affinity = cacheAffinity(cacheProfile, sessionId);
    if (affinity?.header) setHeader(headers, affinity.header, affinity.value);
    return headers;
  }

  // Wire fragments are cached by message identity, validated against a stamp
  // of every field the converter reads, so a host hook that rewrites the
  // request before this call (in place or not) is always honored.
  private toWireMessage(message: Message): OpenAIWireMessage | Message {
    if (typeof message !== "object" || message === null) {
      return toOpenAIMessage(message);
    }
    const stamp = openAIMessageStamp(message);
    if (stamp === null) return toOpenAIMessage(message);
    return stampedValue(this.wireMessageCache, message, stamp, () =>
      toOpenAIMessage(message),
    );
  }

  private toWireTools(tools: ToolDefinition[]): unknown[] {
    const stamp = valueStamp(tools);
    if (
      stamp !== null &&
      this.wireToolsCache &&
      stampsEqual(this.wireToolsCache.stamp, stamp)
    ) {
      return this.wireToolsCache.wire;
    }
    const wire = tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
    if (stamp !== null) this.wireToolsCache = { stamp, wire };
    return wire;
  }

  private async fetchWithRetry(
    url: string,
    init: RequestInit,
    onRetry?: ModelRequest["onRetry"],
  ): Promise<Response> {
    const maxAttempts = 3;
    let lastErr: Error | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, init);
      } catch (err) {
        lastErr = new Error(
          `PROVIDER_CONNECTION_FAILED: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (attempt < maxAttempts - 1) {
          const delayMs = 200 * (attempt + 1);
          onRetry?.({
            attempt: attempt + 1,
            delayMs,
            reason: "connection failed",
          });
          await delay(delayMs, init.signal as AbortSignal | undefined);
          continue;
        }
        throw lastErr;
      }
      if (res.ok) return res;
      const text = await res.text().catch(() => "");
      if (res.status === 401 || res.status === 403)
        throw new Error(`PROVIDER_AUTH_FAILED: ${text}`);
      if (isRetryableStatus(res.status)) {
        lastErr = new Error(
          res.status === 429
            ? `PROVIDER_RATE_LIMITED: ${text}`
            : `PROVIDER_INVALID_RESPONSE: ${res.status} ${text}`,
        );
        if (attempt < maxAttempts - 1) {
          const delayMs = retryDelayMs(res, attempt, 500);
          onRetry?.({
            attempt: attempt + 1,
            delayMs,
            status: res.status,
            reason: res.status === 429 ? "rate limited" : "provider overloaded",
          });
          await delay(delayMs, init.signal as AbortSignal | undefined);
          continue;
        }
        throw lastErr;
      }
      throw new Error(`PROVIDER_INVALID_RESPONSE: ${res.status} ${text}`);
    }
    throw lastErr ?? new Error("PROVIDER_INVALID_RESPONSE");
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const url = `${this.baseUrl}/chat/completions`;
    const model =
      request.model && request.model !== "default" ? request.model : this.model;
    const cacheProfile = this.cacheProfileFor(model);
    const body: Record<string, unknown> = {
      model,
      messages: request.messages.map((m) => this.toWireMessage(m)),
      stream: false,
    };
    if (request.tools && request.tools.length) {
      body.tools = this.toWireTools(request.tools);
    }
    const overlay = variantOverlay(request);
    const reasoningEffort = reasoningEffortFor(request, overlay);
    const opts = { ...(request.options ?? {}) };
    delete opts.effort;
    delete opts.reasoning;
    if (reasoningEffort) opts.reasoning_effort = reasoningEffort;
    Object.assign(body, opts);
    const affinity = cacheAffinity(cacheProfile, request.sessionId);
    if (affinity?.bodyKey) body[affinity.bodyKey] = affinity.value;
    this.applyCacheControls(body, cacheProfile);
    const wireBody = mergeVariantBody(body, overlay.body);

    const requestId = resolveRequestId(request.requestId);
    const res = await this.fetchWithRetry(
      url,
      {
        method: "POST",
        headers: this.buildHeaders(
          requestId,
          overlay.headers,
          request.sessionId,
          cacheProfile,
        ),
        body: serializeBody(wireBody, request.onSerialized),
        signal: request.signal,
      },
      request.onRetry,
    );
    const json = (await res.json()) as any;
    const choice = json.choices?.[0];
    const msg = choice?.message ?? {};
    const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map((tc: any) => ({
      id: tc.id ?? `call_${Math.random().toString(36).slice(2)}`,
      name: tc.function?.name,
      arguments: parseArgs(tc.function?.arguments ?? ""),
    }));
    let usage: TokenUsage | undefined = parseOpenAIUsage(json.usage);
    if ((usage === undefined || usage.output === undefined) && json?.timings) {
      const t = json.timings;
      const input = typeof t.prompt_n === "number" ? t.prompt_n : usage?.input;
      const output =
        typeof t.predicted_n === "number" ? t.predicted_n : usage?.output;
      const cached = (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
      usage = {
        input,
        output,
        total:
          typeof input === "number" && typeof output === "number"
            ? input + cached + output
            : usage?.total,
        cacheRead: usage?.cacheRead,
        cacheWrite: usage?.cacheWrite,
      };
    }
    return {
      message: {
        role: "assistant",
        content: msg.content
          ? [{ type: "text", text: msg.content }]
          : undefined,
        toolCalls: toolCalls.length ? toolCalls : undefined,
      },
      toolCalls,
      finishReason: resolveFinishReason(
        choice?.finish_reason,
        toolCalls.length > 0,
      ),
      usage,
      requestId,
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const url = `${this.baseUrl}/chat/completions`;
    const model =
      request.model && request.model !== "default" ? request.model : this.model;
    const cacheProfile = this.cacheProfileFor(model);
    const body: Record<string, unknown> = {
      model,
      messages: request.messages.map((m) => this.toWireMessage(m)),
      stream: true,
    };
    if (!this.streamOptionsUnsupported) {
      // Ask compatible gateways to send the final usage chunk so the status
      // line can show real context usage instead of cumulative guesses.
      body.stream_options = { include_usage: true };
    }
    if (request.tools && request.tools.length) {
      body.tools = this.toWireTools(request.tools);
    }
    const overlay = variantOverlay(request);
    const reasoningEffort = reasoningEffortFor(request, overlay);
    const opts = { ...(request.options ?? {}) };
    delete opts.effort;
    delete opts.reasoning;
    delete opts.streamIdleMs;
    if (reasoningEffort) opts.reasoning_effort = reasoningEffort;
    Object.assign(body, opts);
    const affinity = cacheAffinity(cacheProfile, request.sessionId);
    if (affinity?.bodyKey) body[affinity.bodyKey] = affinity.value;
    this.applyCacheControls(body, cacheProfile);
    const wireBody = mergeVariantBody(body, overlay.body);
    const requestId = resolveRequestId(request.requestId);
    const idleMs = resolveStreamIdleMs(request.options?.streamIdleMs);
    const post = async () => {
      const controller = new AbortController();
      // Gateways that queue free-tier requests withhold response headers
      // until the first token is ready; aborting at a short fixed timeout
      // discards that queue progress and restarts it. Bound the header wait
      // by the same idle budget as chunk waits instead.
      const timer = setTimeout(() => controller.abort(), idleMs);
      const onAbort = () => controller.abort();
      request.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await fetch(url, {
          method: "POST",
          headers: this.buildHeaders(
            requestId,
            overlay.headers,
            request.sessionId,
            cacheProfile,
          ),
          body: serializeBody(wireBody, request.onSerialized),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onAbort);
      }
    };
    let res: Response | undefined;
    try {
      // Retry the initial request on transient failures.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          res = await post();
        } catch (err) {
          if (attempt < 2) {
            const delayMs = 200 * (attempt + 1);
            request.onRetry?.({
              attempt: attempt + 1,
              delayMs,
              reason: "connection failed",
            });
            await delay(delayMs, request.signal);
            continue;
          }
          throw new Error(
            `PROVIDER_CONNECTION_FAILED: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (res.ok || !isRetryableStatus(res.status)) break;
        const text = await res.text().catch(() => "");
        if (attempt < 2) {
          const delayMs = retryDelayMs(res, attempt, 500);
          request.onRetry?.({
            attempt: attempt + 1,
            delayMs,
            status: res.status,
            reason: res.status === 429 ? "rate limited" : "provider overloaded",
          });
          await delay(delayMs, request.signal);
          continue;
        }
        throw new Error(
          res.status === 429
            ? `PROVIDER_RATE_LIMITED: ${text}`
            : `PROVIDER_INVALID_RESPONSE: ${res.status} ${text}`,
        );
      }
      if (!res) throw new Error("PROVIDER_INVALID_RESPONSE");
      // Not every OpenAI-compatible gateway accepts stream_options. Retry
      // once without it so chat keeps working (usage will simply be absent).
      if (
        !res.ok &&
        (res.status === 400 || res.status === 422) &&
        "stream_options" in wireBody
      ) {
        const text = await res.text().catch(() => "");
        if (
          /stream_options|include_usage|unknown|unsupported|extra/i.test(text)
        ) {
          this.streamOptionsUnsupported = true;
          delete wireBody.stream_options;
          res = await post();
        } else {
          throw new Error(`PROVIDER_INVALID_RESPONSE: ${res.status} ${text}`);
        }
      }
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message.startsWith("PROVIDER_") ||
          err.message === "USER_CANCELLED")
      )
        throw err;
      throw new Error(
        `PROVIDER_CONNECTION_FAILED: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res) throw new Error("PROVIDER_INVALID_RESPONSE");
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      if (res.status === 401 || res.status === 403)
        throw new Error(`PROVIDER_AUTH_FAILED: ${text}`);
      if (res.status === 429) throw new Error(`PROVIDER_RATE_LIMITED: ${text}`);
      throw new Error(`PROVIDER_INVALID_RESPONSE: ${res.status} ${text}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const rawBatches: RawToolCallChunk[][] = [];
    let text = "";
    let usage: TokenUsage | undefined;
    let timings: any;
    let reportedFinishReason: unknown;
    let sawDone = false;
    let sawFinishReason = false;
    let sawStreamError = false;
    const handleData = (data: string): ModelStreamEvent[] => {
      const events: ModelStreamEvent[] = [];
      if (data === "[DONE]") {
        sawDone = true;
        return events;
      }
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        return events;
      }
      if (json?.error) sawStreamError = true;
      if (json?.usage) {
        usage = parseOpenAIUsage(json.usage);
      }
      if (json?.timings) {
        timings = json.timings;
      }
      const finishReason = json?.choices?.[0]?.finish_reason;
      if (finishReason != null) {
        reportedFinishReason = finishReason;
        sawFinishReason = true;
      }
      const delta = json?.choices?.[0]?.delta ?? {};
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (reasoning) {
        events.push({ type: "thinking", text: reasoning });
      }
      if (delta.content) {
        text += delta.content;
        events.push({ type: "text", text: delta.content });
      }
      if (delta.tool_calls) {
        rawBatches.push(delta.tool_calls);
      }
      return events;
    };
    const handleLine = (line: string): ModelStreamEvent[] => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return [];
      return handleData(trimmed.slice(5).trim());
    };
    while (true) {
      const { done, value } = await nextStreamChunk(
        reader,
        idleMs,
        request.signal,
      );
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        for (const event of handleLine(line)) yield event;
      }
    }
    // A gateway may close the stream right after the final data line with
    // no trailing newline; parse that leftover instead of dropping it.
    buffer += decoder.decode();
    for (const line of buffer.split("\n")) {
      for (const event of handleLine(line)) yield event;
    }
    const assembled = assembleToolCalls(rawBatches);
    const finalCalls = toToolCalls(assembled);
    if ((usage === undefined || usage.output === undefined) && timings) {
      const input =
        typeof timings.prompt_n === "number" ? timings.prompt_n : usage?.input;
      const output =
        typeof timings.predicted_n === "number"
          ? timings.predicted_n
          : usage?.output;
      const cached = (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
      usage = {
        input,
        output,
        total:
          typeof input === "number" && typeof output === "number"
            ? input + cached + output
            : usage?.total,
        cacheRead: usage?.cacheRead,
        cacheWrite: usage?.cacheWrite,
      };
    }
    const response: ModelResponse = {
      message: {
        role: "assistant",
        content: text ? [{ type: "text", text }] : undefined,
        toolCalls: finalCalls.length ? finalCalls : undefined,
      },
      toolCalls: finalCalls,
      finishReason:
        sawStreamError ||
        (!(sawDone || sawFinishReason) && finalCalls.length === 0)
          ? "error"
          : resolveFinishReason(reportedFinishReason, finalCalls.length > 0),
      usage,
      requestId,
    };
    yield { type: "done", response };
  }
}

function openAIMessageStamp(m: Message): unknown[] | null {
  const stamp: unknown[] = [m.role];
  if (m.role === "system") {
    stamp.push(m.content);
    return stamp;
  }
  if (m.role === "user") {
    const parts = m.content;
    stamp.push(Array.isArray(parts) ? parts.length : -1);
    if (Array.isArray(parts)) {
      for (const part of parts) {
        stamp.push(
          part?.type,
          part?.type === "text" ? part.text : undefined,
          part?.type === "image" ? part.mime : undefined,
          part?.type === "image" ? part.data : undefined,
        );
      }
    }
    return stamp;
  }
  if (m.role === "assistant") {
    const parts = m.content;
    stamp.push(Array.isArray(parts) ? parts.length : -1);
    if (Array.isArray(parts)) {
      for (const part of parts)
        stamp.push(part?.type, part?.type === "text" ? part.text : undefined);
    }
    const calls = m.toolCalls;
    stamp.push(Array.isArray(calls) ? calls.length : -1);
    if (Array.isArray(calls)) {
      for (const tc of calls) {
        stamp.push(tc?.id, tc?.name);
        if (!collectValueRefs(tc?.arguments ?? {}, stamp)) return null;
      }
    }
    return stamp;
  }
  if (m.role === "tool") {
    stamp.push(m.content, m.toolCallId);
    const images = m.images;
    stamp.push(Array.isArray(images) ? images.length : -1);
    if (Array.isArray(images)) {
      for (const image of images) stamp.push(image?.mime, image?.data);
    }
    return stamp;
  }
  return null;
}

function toOpenAIMessage(m: Message): OpenAIWireMessage | Message {
  if (m.role === "system") return { role: "system", content: m.content };
  if (m.role === "user") {
    const parts = m.content.map((p) =>
      p.type === "text"
        ? { type: "text" as const, text: p.text }
        : p.mime === "application/pdf"
          ? {
              type: "file" as const,
              file: {
                filename: "document.pdf",
                file_data: `data:${p.mime};base64,${p.data}`,
              },
            }
          : {
              type: "image_url" as const,
              image_url: { url: `data:${p.mime};base64,${p.data}` },
            },
    );
    const hasMedia = parts.some((p) => p.type !== "text");
    if (!hasMedia) {
      return {
        role: "user",
        content: parts.map((p) => (p.type === "text" ? p.text : "")).join(""),
      };
    }
    return { role: "user", content: parts };
  }
  if (m.role === "assistant") {
    const out: Extract<OpenAIWireMessage, { role: "assistant" }> = {
      role: "assistant",
      content:
        m.content?.map((p) => (p.type === "text" ? p.text : "")).join("") ??
        null,
    };
    if (m.toolCalls?.length) {
      out.tool_calls = m.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function" as const,
        function: {
          name: tc.name,
          arguments: JSON.stringify(tc.arguments ?? {}),
        },
      }));
    }
    return out;
  }
  if (m.role === "tool") {
    if (m.images?.length) {
      const content: Array<
        | { type: "text"; text: string }
        | { type: "image_url"; image_url: { url: string } }
      > = [{ type: "text", text: m.content ?? "" }];
      for (const img of m.images) {
        content.push({
          type: "image_url",
          image_url: { url: `data:${img.mime};base64,${img.data}` },
        });
      }
      return { role: "tool", tool_call_id: m.toolCallId, content };
    }
    return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
  }
  return m;
}
