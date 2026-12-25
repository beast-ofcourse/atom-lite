import type {
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ProviderCacheConfig,
  ToolCall,
  ToolDefinition,
  TokenUsage,
  Message,
} from "../types.js";
import { MODEL_LIST_TIMEOUT_MS, type ProviderAdapter } from "./types.js";
import { parseCacheTtlMs, resolveCacheProfile } from "./cache.js";
import { parseArgs } from "./tool-calls.js";
import { knownVisionModel } from "./context-window.js";
import {
  isRetryableStatus,
  retryDelayMs,
  delay,
  nextStreamChunk,
  resolveStreamIdleMs,
} from "./retry.js";
import { resolveFinishReason } from "./finish-reason.js";
import {
  applyRequestId,
  mergeHeaders,
  resolveRequestId,
} from "./http-headers.js";
import { parseGeminiUsage } from "./usage.js";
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

const LEGACY_BUDGETS: Record<string, number> = { low: 1024, high: 16384 };
const EFFORT_BUDGETS: Record<string, number> = {
  none: 0,
  off: 0,
  minimal: 512,
  low: 1024,
  medium: 4096,
  high: 16384,
  xhigh: 24576,
  max: 32768,
};

function thinkingBudget(
  overlay: VariantRequestOverlay,
  hasVariant: boolean,
): number | undefined {
  const { effort, reasoning, budget } = overlay.settings;
  if (budget !== undefined) return budget;
  if (reasoning === false) return 0;
  if (effort !== undefined)
    return hasVariant
      ? (EFFORT_BUDGETS[effort] ?? 4096)
      : (LEGACY_BUDGETS[effort] ?? 4096);
  return reasoning === true ? 4096 : undefined;
}

export interface GeminiConfig {
  id: string;
  model: string;
  apiKey?: string | null;
  baseUrl?: string;
  headers?: Record<string, string>;
  contextWindow?: number;
  supportsVision?: boolean;
  /** Per-provider cache layer. */
  cache?: ProviderCacheConfig;
  /** Per-model cache layer, overriding `cache` field by field. */
  modelCache?: ProviderCacheConfig;
}

type GeminiWire =
  | { kind: "system"; part: { text: string } }
  | {
      kind: "content";
      content: {
        role: string;
        parts: Array<Record<string, unknown>>;
        _state?: unknown;
      };
    }
  | { kind: "skip" };

interface GeminiModelEntry {
  name?: string;
  inputTokenLimit?: unknown;
}

function geminiMessageStamp(m: Message): unknown[] | null {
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
        stamp.push(tc?.name);
        if (!collectValueRefs(tc?.arguments ?? {}, stamp)) return null;
      }
    }
    const state = m.providerState;
    stamp.push(state);
    if (state !== null && state !== undefined) {
      if (!collectValueRefs(state, stamp)) return null;
    }
    return stamp;
  }
  if (m.role === "tool") {
    stamp.push(m.name, m.content);
    const images = m.images;
    stamp.push(Array.isArray(images) ? images.length : -1);
    if (Array.isArray(images)) {
      for (const image of images) stamp.push(image?.mime, image?.data);
    }
    return stamp;
  }
  return stamp;
}

function toGeminiWire(m: Message): GeminiWire {
  if (m.role === "system") {
    return { kind: "system", part: { text: m.content } };
  }
  if (m.role === "user") {
    return {
      kind: "content",
      content: {
        role: "user",
        parts: m.content.map((p) =>
          p.type === "text"
            ? { text: p.text }
            : { inlineData: { mimeType: p.mime, data: p.data } },
        ),
      },
    };
  }
  if (m.role === "assistant") {
    const parts: Array<Record<string, unknown>> = [];
    const text =
      m.content?.map((p) => (p.type === "text" ? p.text : "")).join("") ?? "";
    if (text) parts.push({ text });
    if (m.toolCalls?.length) {
      for (const tc of m.toolCalls) {
        parts.push({
          functionCall: { name: tc.name, args: tc.arguments ?? {} },
        });
      }
    }
    // preserve provider state if present
    const state = m.providerState;
    return {
      kind: "content",
      content: {
        role: "model",
        parts,
        ...(state ? { _state: state } : {}),
      },
    };
  }
  if (m.role === "tool") {
    const parts: Array<Record<string, unknown>> = [
      {
        functionResponse: {
          name: m.name,
          response: { result: m.content },
        },
      },
    ];
    for (const img of m.images ?? []) {
      parts.push({ inlineData: { mimeType: img.mime, data: img.data } });
    }
    return { kind: "content", content: { role: "function", parts } };
  }
  return { kind: "skip" };
}

export class GeminiAdapter implements ProviderAdapter {
  readonly id: string;
  readonly cacheTtlMs?: number;
  /** Resolved prompt-cache profile, for diagnostics. */
  readonly cacheProfile: ProviderCacheConfig;
  /** Pre-created cached-content resource sent with every request, when configured. */
  readonly cachedContent?: string;
  public model: string;
  private apiKey: string | null;
  private baseUrl: string;
  private headers: Record<string, string>;
  private contextWindowOverride: number | undefined;
  private supportsVisionOverride: boolean | undefined;
  private modelList?: Promise<GeminiModelEntry[]>;
  private wireMessageCache = new WeakMap<object, StampedValue<GeminiWire>>();
  private wireToolsCache?: { stamp: unknown[]; wire: unknown[] };

  constructor(config: GeminiConfig) {
    this.id = config.id;
    this.model = config.model;
    this.apiKey = config.apiKey ?? null;
    this.baseUrl = (
      config.baseUrl ?? "https://generativelanguage.googleapis.com"
    ).replace(/\/$/, "");
    this.headers = config.headers ?? {};
    const resolved = resolveCacheProfile({
      baseUrl: this.baseUrl,
      model: this.model,
      provider: config.cache,
      modelConfig: config.modelCache,
    });
    // Gemini only applies cachedContent, ttl (warming/freshness), and warming;
    // never advertise marker or session fields it does not send.
    this.cacheProfile = {
      ...(resolved.cachedContent !== undefined
        ? { cachedContent: resolved.cachedContent }
        : {}),
      ...(resolved.ttl !== undefined ? { ttl: resolved.ttl } : {}),
      ...(resolved.warming !== undefined ? { warming: resolved.warming } : {}),
    };
    this.cacheTtlMs = parseCacheTtlMs(this.cacheProfile.ttl);
    this.cachedContent = this.cacheProfile.cachedContent;
    this.contextWindowOverride = config.contextWindow;
    this.supportsVisionOverride = config.supportsVision;
  }

  private buildHeaders(
    requestId?: string,
    variantHeaders?: Record<string, string>,
  ): Record<string, string> {
    const headers = mergeHeaders(
      { "Content-Type": "application/json" },
      this.headers,
    );
    const merged = mergeHeaders(headers, variantHeaders);
    applyRequestId(merged, requestId);
    return merged;
  }

  // Wire content is cached by message identity, validated against a stamp of
  // every field the converter reads, so a host hook that rewrites the request
  // before this call (in place or not) is always honored.
  private toWireMessage(message: Message): GeminiWire {
    if (typeof message !== "object" || message === null) {
      return toGeminiWire(message);
    }
    const stamp = geminiMessageStamp(message);
    if (stamp === null) return toGeminiWire(message);
    return stampedValue(this.wireMessageCache, message, stamp, () =>
      toGeminiWire(message),
    );
  }

  private toGeminiContents(messages: Message[]): {
    systemInstruction?: any;
    contents: any[];
  } {
    const systemParts: any[] = [];
    const contents: any[] = [];
    for (const m of messages) {
      const wire = this.toWireMessage(m);
      if (wire.kind === "system") systemParts.push(wire.part);
      else if (wire.kind === "content") contents.push(wire.content);
    }
    const systemInstruction = systemParts.length
      ? { parts: systemParts }
      : undefined;
    return { systemInstruction, contents };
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
    const wire = [
      {
        functionDeclarations: tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      },
    ];
    if (stamp !== null) this.wireToolsCache = { stamp, wire };
    return wire;
  }

  /** Shared request body for generate() and stream(). */
  private buildBody(
    request: ModelRequest,
    systemInstruction: any,
    contents: any[],
    overlay: VariantRequestOverlay,
  ): any {
    const body: any = { contents };
    if (systemInstruction) body.systemInstruction = systemInstruction;
    if (this.cacheProfile.cachedContent)
      body.cachedContent = this.cacheProfile.cachedContent;
    const budget = thinkingBudget(overlay, request.variant !== undefined);
    const temperature = (request.options as any)?.temperature;
    if (budget !== undefined || typeof temperature === "number") {
      body.generationConfig = { ...(body.generationConfig ?? {}) };
      if (budget !== undefined) {
        body.generationConfig.thinkingConfig = { thinkingBudget: budget };
      }
      if (typeof temperature === "number") {
        body.generationConfig.temperature = temperature;
      }
    }
    if (request.tools && request.tools.length) {
      body.tools = this.toWireTools(request.tools);
    }
    return mergeVariantBody(body, overlay.body);
  }

  /** Shared POST with transient-failure retries. */
  private async postWithRetries(
    url: string,
    body: any,
    requestId: string,
    signal: AbortSignal | undefined,
    onSerialized?: (elapsedMs: number) => void,
    variantHeaders?: Record<string, string>,
    onRetry?: ModelRequest["onRetry"],
  ): Promise<Response> {
    let res: Response | undefined;
    let lastErr: Error | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await fetch(url, {
          method: "POST",
          headers: this.buildHeaders(requestId, variantHeaders),
          body: serializeBody(body, onSerialized),
          signal,
        });
      } catch (err) {
        lastErr = new Error(
          `PROVIDER_CONNECTION_FAILED: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (attempt < 2) {
          const delayMs = 200 * (attempt + 1);
          onRetry?.({
            attempt: attempt + 1,
            delayMs,
            reason: "connection failed",
          });
          await delay(delayMs, signal);
          continue;
        }
        throw lastErr;
      }
      if (res.ok) break;
      const text = await res.text().catch(() => "");
      if (res.status === 401 || res.status === 403)
        throw new Error(`PROVIDER_AUTH_FAILED: ${text}`);
      if (isRetryableStatus(res.status)) {
        lastErr = new Error(
          res.status === 429
            ? `PROVIDER_RATE_LIMITED: ${text}`
            : `PROVIDER_INVALID_RESPONSE: ${res.status} ${text}`,
        );
        if (attempt < 2) {
          const delayMs = retryDelayMs(res, attempt, 500);
          onRetry?.({
            attempt: attempt + 1,
            delayMs,
            status: res.status,
            reason: res.status === 429 ? "rate limited" : "provider overloaded",
          });
          await delay(delayMs, signal);
          continue;
        }
        throw lastErr;
      }
      throw new Error(`PROVIDER_INVALID_RESPONSE: ${res.status} ${text}`);
    }
    if (!res || !res.ok)
      throw lastErr ?? new Error("PROVIDER_INVALID_RESPONSE");
    return res;
  }

  private fetchModelListFromNetwork(
    timeoutMs: number,
  ): Promise<GeminiModelEntry[]> {
    if (!this.apiKey) return Promise.resolve([]);
    return (async () => {
      const res = await fetch(
        `${this.baseUrl}/v1beta/models?key=${encodeURIComponent(this.apiKey!)}`,
        {
          headers: this.buildHeaders(),
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      if (!res.ok) return [];
      const json = (await res.json()) as {
        models?: GeminiModelEntry[];
      };
      return json.models ?? [];
    })().catch(() => []);
  }

  private fetchModelList(): Promise<GeminiModelEntry[]> {
    if (!this.modelList) this.modelList = this.fetchModelListFromNetwork(1500);
    return this.modelList;
  }

  async listModels(): Promise<string[]> {
    const models = await this.fetchModelListFromNetwork(MODEL_LIST_TIMEOUT_MS);
    return models
      .map((m) => (m.name ?? "").replace(/^models\//, ""))
      .filter(Boolean);
  }

  async getModelInfo(): Promise<import("../types.js").ModelInfo | undefined> {
    const models = await this.fetchModelList();
    if (!models.length) this.modelList = undefined;
    const entry = models.find(
      (m) => (m.name ?? "").replace(/^models\//, "") === this.model,
    );
    const limit = entry?.inputTokenLimit;
    return {
      id: this.model,
      contextWindow:
        this.contextWindowOverride ??
        (typeof limit === "number" && limit > 0
          ? Math.floor(limit)
          : undefined),
      supportsTools: true,
      supportsStreaming: true,
      supportsVision:
        this.supportsVisionOverride ?? knownVisionModel(this.model),
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (!this.apiKey) throw new Error("PROVIDER_AUTH_FAILED: missing API key");
    const { systemInstruction, contents } = this.toGeminiContents(
      request.messages,
    );
    const overlay = variantOverlay(request);
    const body = this.buildBody(request, systemInstruction, contents, overlay);
    const requestId = resolveRequestId(request.requestId);
    const url = `${this.baseUrl}/v1beta/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const res = await this.postWithRetries(
      url,
      body,
      requestId,
      request.signal,
      request.onSerialized,
      overlay.headers,
      request.onRetry,
    );
    const json = (await res.json()) as any;
    const candidate = json.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    const thinkingParts = parts
      .filter((p: any) => p.thought && typeof p.text === "string")
      .map((p: any) => p.text);
    const textParts = parts
      .filter((p: any) => !p.thought && typeof p.text === "string")
      .map((p: any) => p.text);
    const text = textParts.join("");
    const thinking = thinkingParts.join("");
    const toolCalls: ToolCall[] = parts
      .filter((p: any) => p.functionCall)
      .map((p: any, i: number) => ({
        id: `gemini_${i}`,
        name: p.functionCall.name,
        arguments: parseArgs(JSON.stringify(p.functionCall.args ?? {})),
      }));
    const usage: TokenUsage | undefined = parseGeminiUsage(json.usageMetadata);
    // safety block handling
    if (candidate?.finishReason === "SAFETY") {
      throw new Error("PROVIDER_INVALID_RESPONSE: safety block");
    }
    return {
      message: {
        role: "assistant",
        content: text ? [{ type: "text", text }] : undefined,
        toolCalls: toolCalls.length ? toolCalls : undefined,
        providerState: candidate?.content,
      },
      toolCalls,
      finishReason: resolveFinishReason(
        candidate?.finishReason,
        toolCalls.length > 0,
      ),
      usage,
      metadata: thinking ? { thinking } : undefined,
      requestId,
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (!this.apiKey) throw new Error("PROVIDER_AUTH_FAILED: missing API key");
    const { systemInstruction, contents } = this.toGeminiContents(
      request.messages,
    );
    const overlay = variantOverlay(request);
    const body = this.buildBody(request, systemInstruction, contents, overlay);
    const requestId = resolveRequestId(request.requestId);
    const url = `${this.baseUrl}/v1beta/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(this.apiKey)}`;
    const res = await this.postWithRetries(
      url,
      body,
      requestId,
      request.signal,
      request.onSerialized,
      overlay.headers,
      request.onRetry,
    );

    let text = "";
    let thinking = "";
    const toolCalls: ToolCall[] = [];
    let usage: TokenUsage | undefined;
    let providerState: any;
    let reportedFinishReason: unknown;

    // One SSE chunk (or one element of a plain-JSON array) may carry several
    // parts. Emit text/thinking immediately; tool calls go in the done event.
    const handle = (json: any): ModelStreamEvent[] => {
      const out: ModelStreamEvent[] = [];
      if (!json || typeof json !== "object") return out;
      if (json.usageMetadata) usage = parseGeminiUsage(json.usageMetadata);
      for (const candidate of Array.isArray(json.candidates)
        ? json.candidates
        : []) {
        if (candidate?.finishReason)
          reportedFinishReason = candidate.finishReason;
        const parts = candidate?.content?.parts ?? [];
        if (candidate?.content && parts.length) {
          providerState = candidate.content;
        }
        for (const part of parts) {
          if (typeof part?.text !== "string") continue;
          if (part.thought) {
            thinking += part.text;
            out.push({ type: "thinking", text: part.text });
          } else {
            text += part.text;
            out.push({ type: "text", text: part.text });
          }
        }
        for (const part of parts) {
          if (!part?.functionCall) continue;
          toolCalls.push({
            id: `gemini_${toolCalls.length}`,
            name: part.functionCall.name,
            arguments: parseArgs(JSON.stringify(part.functionCall.args ?? {})),
          });
        }
      }
      return out;
    };

    const isSse = (res.headers.get("content-type") ?? "").includes(
      "event-stream",
    );
    if (isSse && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const consumeData = (data: string): ModelStreamEvent[] => {
        if (!data || data === "[DONE]") return [];
        try {
          return handle(JSON.parse(data));
        } catch (err) {
          if (
            err instanceof Error &&
            err.message.startsWith("PROVIDER_INVALID_RESPONSE")
          )
            throw err;
          return [];
        }
      };
      const idleMs = resolveStreamIdleMs(request.options?.streamIdleMs);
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
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          for (const event of consumeData(trimmed.slice(5).trim())) yield event;
        }
      }
      const tail = buffer.trim();
      if (tail.startsWith("data:")) {
        for (const event of consumeData(tail.slice(5).trim())) yield event;
      }
    } else {
      // Some compatible gateways ignore alt=sse and return one JSON body.
      const json: any = await res.json().catch(() => undefined);
      const chunks = Array.isArray(json) ? json : [json];
      for (const chunk of chunks) {
        for (const event of handle(chunk)) yield event;
      }
    }

    yield {
      type: "done",
      response: {
        message: {
          role: "assistant",
          content: text ? [{ type: "text", text }] : undefined,
          toolCalls: toolCalls.length ? toolCalls : undefined,
          providerState,
        },
        toolCalls,
        finishReason:
          reportedFinishReason === undefined && toolCalls.length === 0
            ? "error"
            : resolveFinishReason(reportedFinishReason, toolCalls.length > 0),
        usage,
        metadata: thinking ? { thinking } : undefined,
        requestId,
      },
    };
  }
}
