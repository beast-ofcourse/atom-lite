import type {
  Message,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ToolCall,
  ToolDefinition,
  TokenUsage,
  ModelInfo,
} from "../types.js";
import type { ProviderAdapter } from "./types.js";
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

function variantThink(
  settings: VariantRequestOverlay["settings"],
): boolean | undefined {
  if (typeof settings.reasoning === "boolean") return settings.reasoning;
  if (settings.effort !== undefined)
    return settings.effort !== "none" && settings.effort !== "off";
  if (settings.budget !== undefined) return settings.budget > 0;
  return undefined;
}

function imageBase64(data: unknown): string | undefined {
  if (typeof data !== "string" || data.length === 0) return undefined;
  if (!data.startsWith("data:")) return data;
  const comma = data.indexOf(",");
  const base64 = comma >= 0 ? data.slice(comma + 1) : "";
  return base64.length > 0 ? base64 : undefined;
}

function toOllamaImages(
  parts: ReadonlyArray<{ data?: unknown }> | undefined,
): string[] {
  const images: string[] = [];
  for (const part of parts ?? []) {
    const base64 = imageBase64(part?.data);
    if (base64) images.push(base64);
  }
  return images;
}

export interface OllamaConfig {
  id?: string;
  baseUrl?: string;
  model: string;
  apiKey?: string | null;
  headers?: Record<string, string>;
  keepAlive?: string | number;
  think?: boolean | string;
  options?: Record<string, unknown>;
  contextWindow?: number;
  supportsTools?: boolean;
  supportsStreaming?: boolean;
  supportsVision?: boolean;
}

type OllamaWireMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string; images?: string[] }
  | {
      role: "assistant";
      content: string;
      tool_calls?: Array<{
        function: { name: string; arguments: Record<string, unknown> };
      }>;
    }
  | {
      role: "tool";
      content: string;
      tool_name?: string;
      tool_call_id?: string;
      images?: string[];
    };

function ollamaMessageStamp(m: Message): unknown[] | null {
  const stamp: unknown[] = [m.role];
  if (m.role === "system") {
    stamp.push(m.content);
    return stamp;
  }
  if (m.role === "user") {
    if (!Array.isArray(m.content)) {
      stamp.push(m.content);
      return stamp;
    }
    stamp.push(m.content.length);
    for (const part of m.content) {
      stamp.push(
        part?.type,
        part?.type === "text" ? part.text : undefined,
        part?.type === "image" ? part.data : undefined,
      );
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
    return stamp;
  }
  if (m.role === "tool") {
    stamp.push(m.content, m.name, m.toolCallId);
    const images = m.images;
    stamp.push(Array.isArray(images) ? images.length : -1);
    if (Array.isArray(images)) {
      for (const image of images) stamp.push(image?.data);
    }
    return stamp;
  }
  return null;
}

function toOllamaWireMessage(m: Message): OllamaWireMessage | Message {
  if (m.role === "system") {
    return { role: "system", content: m.content };
  }
  if (m.role === "user") {
    if (!Array.isArray(m.content)) {
      return { role: "user", content: String(m.content ?? "") };
    }
    const content = m.content
      .map((p) => (p?.type === "text" ? p.text : ""))
      .join("");
    const images = toOllamaImages(m.content.filter((p) => p?.type === "image"));
    return images.length
      ? { role: "user", content, images }
      : { role: "user", content };
  }
  if (m.role === "assistant") {
    const content =
      m.content?.map((p) => (p?.type === "text" ? p.text : "")).join("") ?? "";
    const out: Extract<OllamaWireMessage, { role: "assistant" }> = {
      role: "assistant",
      content,
    };
    if (m.toolCalls?.length) {
      out.tool_calls = m.toolCalls.map((tc) => ({
        function: {
          name: tc.name,
          arguments: tc.arguments ?? {},
        },
      }));
    }
    return out;
  }
  if (m.role === "tool") {
    const out: Extract<OllamaWireMessage, { role: "tool" }> = {
      role: "tool",
      content: m.content,
    };
    if (m.name) out.tool_name = m.name;
    if (m.toolCallId) out.tool_call_id = m.toolCallId;
    const images = toOllamaImages(m.images);
    if (images.length) out.images = images;
    return out;
  }
  return m;
}

export class OllamaAdapter implements ProviderAdapter {
  readonly id: string;
  private baseUrl: string;
  public model: string;
  private headers: Record<string, string>;
  private keepAlive: string | number | undefined;
  private think: boolean | string | undefined;
  private options: Record<string, unknown>;
  private contextWindow: number | undefined;
  private supportsToolsFlag: boolean;
  private supportsStreamingFlag: boolean;
  private supportsVisionFlag: boolean | undefined;
  private supportsVisionOverride: boolean | undefined;
  private wireMessageCache = new WeakMap<
    object,
    StampedValue<OllamaWireMessage | Message>
  >();
  private wireToolsCache?: { stamp: unknown[]; wire: unknown[] };

  constructor(config: OllamaConfig) {
    this.id = config.id ?? "ollama";
    this.baseUrl = (config.baseUrl ?? "http://127.0.0.1:11434").replace(
      /\/$/,
      "",
    );
    this.model = config.model;
    this.headers = config.headers ?? {};
    this.keepAlive = config.keepAlive;
    this.think = config.think;
    this.options = config.options ?? {};
    this.contextWindow = config.contextWindow;
    this.supportsToolsFlag = config.supportsTools ?? true;
    this.supportsStreamingFlag = config.supportsStreaming ?? true;
    this.supportsVisionFlag = undefined;
    this.supportsVisionOverride = config.supportsVision;
  }

  // Capability metadata (multiple access styles for compatibility).
  get capabilities(): {
    toolCalling: boolean;
    streaming: boolean;
    contextWindow: number | undefined;
  } {
    return {
      toolCalling: this.supportsToolsFlag,
      streaming: this.supportsStreamingFlag,
      contextWindow: this.contextWindow,
    };
  }

  get supportsTools(): boolean {
    return this.supportsToolsFlag;
  }

  get supportsStreaming(): boolean {
    return this.supportsStreamingFlag;
  }

  private buildHeaders(
    requestId?: string,
    variantHeaders?: Record<string, string>,
  ): Record<string, string> {
    const h = mergeHeaders(
      { "Content-Type": "application/json" },
      this.headers,
    );
    const headers = mergeHeaders(h, variantHeaders);
    applyRequestId(headers, requestId);
    return headers;
  }

  private resolveModel(request: ModelRequest): string {
    return request.model && request.model !== "default"
      ? request.model
      : this.model;
  }

  // Wire fragments are cached by message identity, validated against a stamp
  // of every field the converter reads, so a host hook that rewrites the
  // request before this call (in place or not) is always honored.
  private toWireMessage(message: Message): OllamaWireMessage | Message {
    if (typeof message !== "object" || message === null) {
      return toOllamaWireMessage(message);
    }
    const stamp = ollamaMessageStamp(message);
    if (stamp === null) return toOllamaWireMessage(message);
    return stampedValue(this.wireMessageCache, message, stamp, () =>
      toOllamaWireMessage(message),
    );
  }

  private toOllamaMessages(
    messages: ModelRequest["messages"],
  ): Array<OllamaWireMessage | Message> {
    return messages.map((m) => this.toWireMessage(m));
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

  private buildBody(
    request: ModelRequest,
    stream: boolean,
  ): Record<string, unknown> {
    const model = this.resolveModel(request);
    const body: Record<string, unknown> = {
      model,
      messages: this.toOllamaMessages(request.messages),
      stream,
    };
    if (request.tools && request.tools.length) {
      body.tools = this.toWireTools(request.tools);
    }

    // Merge options: constructor defaults + request.options (flat or nested).
    const mergedOptions: Record<string, unknown> = { ...this.options };
    const reqOpts = (request.options ?? {}) as Record<string, unknown>;
    if (reqOpts.options && typeof reqOpts.options === "object") {
      Object.assign(mergedOptions, reqOpts.options as Record<string, unknown>);
    }
    for (const [k, v] of Object.entries(reqOpts)) {
      if (
        k === "options" ||
        k === "keep_alive" ||
        k === "think" ||
        k === "effort" ||
        k === "streamIdleMs"
      )
        continue;
      mergedOptions[k] = v;
    }
    if (Object.keys(mergedOptions).length) body.options = mergedOptions;

    const keepAlive =
      reqOpts.keep_alive !== undefined ? reqOpts.keep_alive : this.keepAlive;
    if (keepAlive !== undefined) body.keep_alive = keepAlive;

    const overlay = variantOverlay(request);
    let think = reqOpts.think !== undefined ? reqOpts.think : this.think;
    if (request.variant) {
      think = variantThink(overlay.settings) ?? think;
    } else if (think === undefined) {
      const candidate = reqOpts.reasoning ?? reqOpts.effort;
      if (candidate !== undefined) think = candidate as string;
    }
    if (think !== undefined) body.think = think;

    return mergeVariantBody(body, overlay.body);
  }

  private parseToolCalls(raw: any, startIndex = 0): ToolCall[] {
    const out: ToolCall[] = [];
    const list = raw?.message?.tool_calls ?? raw?.tool_calls ?? [];
    (Array.isArray(list) ? list : []).forEach((tc: any, i: number) => {
      out.push({
        id: tc?.id ?? tc?.tool_call_id ?? `call_${startIndex + i}`,
        name: tc?.function?.name ?? tc?.name,
        arguments:
          typeof tc?.function?.arguments === "string"
            ? parseArgs(tc.function.arguments)
            : (tc?.function?.arguments ?? tc?.arguments ?? {}),
      });
    });
    return out;
  }

  async listModels(): Promise<string[]> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, {
        headers: this.buildHeaders(),
      });
      if (!res.ok) return [this.model];
      const json = (await res.json()) as {
        models?: Array<{ name?: string; model?: string }>;
      };
      const models = json.models ?? [];
      const ids = models
        .map((m) => m.name ?? m.model)
        .filter((id): id is string => Boolean(id));
      return ids.length ? ids : [this.model];
    } catch {
      return [this.model];
    }
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const url = `${this.baseUrl}/api/chat`;
    const body = this.buildBody(request, false);
    const overlay = variantOverlay(request);
    const requestId = resolveRequestId(request.requestId);
    let res: Response | undefined;
    let lastErr: Error | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await fetch(url, {
          method: "POST",
          headers: this.buildHeaders(requestId, overlay.headers),
          body: serializeBody(body, request.onSerialized),
          signal: request.signal,
        });
      } catch (err) {
        lastErr = new Error(
          `PROVIDER_CONNECTION_FAILED: ${err instanceof Error ? err.message : String(err)}`,
        );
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
          request.onRetry?.({
            attempt: attempt + 1,
            delayMs,
            status: res.status,
            reason:
              res.status === 429 ? "rate limited" : "provider overloaded",
          });
          await delay(delayMs, request.signal);
          continue;
        }
        throw lastErr;
      }
      throw new Error(`PROVIDER_INVALID_RESPONSE: ${res.status} ${text}`);
    }
    if (!res || !res.ok)
      throw lastErr ?? new Error("PROVIDER_INVALID_RESPONSE");
    const json = (await res.json()) as any;
    const toolCalls = this.parseToolCalls(json);
    const text = json?.message?.content ?? "";
    const usage: TokenUsage | undefined =
      json?.prompt_eval_count !== undefined || json?.eval_count !== undefined
        ? {
            input: json.prompt_eval_count,
            output: json.eval_count,
            total:
              (json.prompt_eval_count ?? 0) + (json.eval_count ?? 0) ||
              undefined,
          }
        : undefined;
    return {
      message: {
        role: "assistant",
        content: text ? [{ type: "text", text }] : undefined,
        toolCalls: toolCalls.length ? toolCalls : undefined,
      },
      toolCalls,
      finishReason: resolveFinishReason(
        json?.done_reason,
        toolCalls.length > 0,
      ),
      usage,
      metadata: json,
      requestId,
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const url = `${this.baseUrl}/api/chat`;
    const body = this.buildBody(request, true);
    const overlay = variantOverlay(request);
    const requestId = resolveRequestId(request.requestId);
    let res: Response | undefined;
    let lastErr: Error | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await fetch(url, {
          method: "POST",
          headers: this.buildHeaders(requestId, overlay.headers),
          body: serializeBody(body, request.onSerialized),
          signal: request.signal,
        });
      } catch (err) {
        lastErr = new Error(
          `PROVIDER_CONNECTION_FAILED: ${err instanceof Error ? err.message : String(err)}`,
        );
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
        throw lastErr;
      }
      if (res.ok) break;
      const text = await res.text().catch(() => "");
      if (res.status === 401 || res.status === 403) {
        throw new Error(`PROVIDER_AUTH_FAILED: ${text}`);
      }
      if (isRetryableStatus(res.status)) {
        lastErr = new Error(
          res.status === 429
            ? `PROVIDER_RATE_LIMITED: ${text}`
            : `PROVIDER_INVALID_RESPONSE: ${res.status} ${text}`,
        );
        if (attempt < 2) {
          const delayMs = retryDelayMs(res, attempt, 500);
          request.onRetry?.({
            attempt: attempt + 1,
            delayMs,
            status: res.status,
            reason:
              res.status === 429 ? "rate limited" : "provider overloaded",
          });
          await delay(delayMs, request.signal);
          continue;
        }
        throw lastErr;
      }
      throw new Error(`PROVIDER_INVALID_RESPONSE: ${res.status} ${text}`);
    }
    if (!res || !res.ok || !res.body) {
      const text = (await res?.text().catch(() => "")) ?? "";
      throw new Error(
        res
          ? `PROVIDER_INVALID_RESPONSE: ${res.status} ${text}`
          : "PROVIDER_INVALID_RESPONSE",
      );
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const toolCalls: ToolCall[] = [];
    let text = "";
    let finalJson: any = null;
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
        if (!trimmed) continue;
        let json: any;
        try {
          json = JSON.parse(trimmed);
        } catch {
          continue;
        }
        const chunkThinking = json?.message?.thinking;
        if (chunkThinking) {
          yield { type: "thinking", text: chunkThinking };
        }
        const chunkText = json?.message?.content;
        if (chunkText) {
          text += chunkText;
          yield { type: "text", text: chunkText };
        }
        const chunkCalls = this.parseToolCalls(json);
        if (chunkCalls.length) {
          // merge by index
          chunkCalls.forEach((tc, i) => {
            if (!toolCalls[i]) toolCalls[i] = tc;
            else {
              if (tc.id && tc.id !== `call_${i}`) toolCalls[i].id = tc.id;
              if (tc.name) toolCalls[i].name = tc.name;
              if (tc.arguments && Object.keys(tc.arguments).length)
                toolCalls[i].arguments = tc.arguments;
            }
          });
        }
        if (json?.done) {
          finalJson = json;
        }
      }
    }
    // handle any trailing buffered line
    if (buffer.trim()) {
      let json: any;
      let parsedTail = false;
      try {
        json = JSON.parse(buffer.trim());
        parsedTail = true;
      } catch {
        // ignore incomplete tail
      }
      if (parsedTail) {
        const chunkThinking = json?.message?.thinking;
        if (chunkThinking) {
          yield { type: "thinking", text: chunkThinking };
        }
        const chunkText = json?.message?.content;
        if (chunkText) {
          text += chunkText;
          yield { type: "text", text: chunkText };
        }
        const chunkCalls = this.parseToolCalls(json);
        if (chunkCalls.length) {
          chunkCalls.forEach((tc, i) => {
            if (!toolCalls[i]) toolCalls[i] = tc;
          });
        }
        if (json?.done) finalJson = json;
      }
    }

    const finalCalls = toolCalls.filter(Boolean);
    const usage: TokenUsage | undefined = finalJson
      ? {
          input: finalJson.prompt_eval_count,
          output: finalJson.eval_count,
          total:
            (finalJson.prompt_eval_count ?? 0) + (finalJson.eval_count ?? 0) ||
            undefined,
        }
      : undefined;
    const response: ModelResponse = {
      message: {
        role: "assistant",
        content: text ? [{ type: "text", text }] : undefined,
        toolCalls: finalCalls.length ? finalCalls : undefined,
      },
      toolCalls: finalCalls,
      finishReason:
        finalJson === null && finalCalls.length === 0
          ? "error"
          : resolveFinishReason(finalJson?.done_reason, finalCalls.length > 0),
      usage,
      metadata: finalJson ?? undefined,
      requestId,
    };
    yield { type: "done", response };
  }

  async getModelInfo(): Promise<ModelInfo | undefined> {
    // Try Ollama /api/show for context length; fall back to configured/unknown.
    try {
      const res = await fetch(`${this.baseUrl}/api/show`, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ name: this.model }),
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const json = (await res.json()) as any;
        const info = json?.model_info ?? {};
        let ctx: number | undefined;
        for (const [k, v] of Object.entries(info)) {
          if (
            k.toLowerCase().includes("context_length") &&
            typeof v === "number"
          ) {
            ctx = v;
            break;
          }
        }
        if (ctx) this.contextWindow = ctx;
        const caps = json?.capabilities;
        if (Array.isArray(caps)) {
          this.supportsToolsFlag = caps.includes("tools");
          if (this.supportsVisionOverride === undefined) {
            this.supportsVisionFlag = caps.includes("vision");
          }
        }
      }
    } catch {
      // ignore; keep defaults
    }
    const resolvedWindow = this.contextWindow;
    return {
      id: this.model,
      contextWindow: resolvedWindow,
      supportsTools: this.supportsToolsFlag,
      supportsStreaming: this.supportsStreamingFlag,
      supportsVision:
        this.supportsVisionOverride ??
        this.supportsVisionFlag ??
        knownVisionModel(this.model) ??
        false,
    };
  }

  // Doctor / connectivity helpers.
  async doctor(): Promise<{
    ok: boolean;
    connectivity: boolean;
    model: string;
    supportsTools: boolean;
    contextWindow: number | undefined;
    error?: string;
  }> {
    return this.healthCheck();
  }

  async healthCheck(): Promise<{
    ok: boolean;
    connectivity: boolean;
    model: string;
    supportsTools: boolean;
    contextWindow: number | undefined;
    error?: string;
  }> {
    let connectivity = false;
    let error: string | undefined;
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, {
        method: "GET",
        headers: this.buildHeaders(),
      });
      connectivity = res.ok;
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const info = await this.getModelInfo().catch(() => undefined);
    return {
      ok: connectivity,
      connectivity,
      model: this.model,
      supportsTools: info?.supportsTools ?? this.supportsToolsFlag,
      contextWindow: info?.contextWindow ?? this.contextWindow,
      error,
    };
  }

  async checkConnectivity(): Promise<boolean> {
    const r = await this.healthCheck();
    return r.connectivity;
  }

  async verifyToolCalling(): Promise<boolean> {
    const info = await this.getModelInfo().catch(() => undefined);
    return info?.supportsTools ?? this.supportsToolsFlag;
  }
}

// Aliases for compatibility with various naming conventions.
export const OllamaProvider = OllamaAdapter;
export type OllamaProvider = OllamaAdapter;

function safeParse(s: unknown): Record<string, unknown> {
  if (typeof s !== "string") return (s as Record<string, unknown>) ?? {};
  try {
    const v = JSON.parse(s);
    return typeof v === "object" && v !== null
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
