import type {
  Message,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ProviderCacheConfig,
  TokenUsage,
  ToolCall,
  ToolDefinition,
} from "../types.js";
import { MODEL_LIST_TIMEOUT_MS, type ProviderAdapter } from "./types.js";
import { parseAnthropicUsage } from "./usage.js";
import { parseArgs } from "./tool-calls.js";
import { resolveFinishReason } from "./finish-reason.js";
import {
  isRetryableStatus,
  retryDelayMs,
  delay,
  nextStreamChunk,
  resolveStreamIdleMs,
} from "./retry.js";
import {
  applyRequestId,
  mergeHeaders,
  resolveRequestId,
} from "./http-headers.js";
import { serializeBody } from "./serialization.js";
import { mergeVariantBody, variantOverlay } from "./variant-request.js";

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 8192;

export interface AnthropicConfig {
  id: string;
  model: string;
  apiKey?: string | null;
  baseUrl?: string;
  headers?: Record<string, string>;
  contextWindow?: number;
  supportsVision?: boolean;
  maxTokens?: number;
}

type AnthropicContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source: { type: "base64"; media_type: string; data: string };
    }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string | Array<Record<string, unknown>>;
      is_error?: boolean;
    };

interface AnthropicWireMessage {
  role: "user" | "assistant";
  content: AnthropicContentBlock[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function anthropicFinishReason(
  stopReason: unknown,
  hasToolCalls: boolean,
): import("../types.js").FinishReason {
  if (stopReason === "end_turn" || stopReason === "stop_sequence") {
    return hasToolCalls ? "tool_calls" : "stop";
  }
  if (stopReason === "tool_use") return "tool_calls";
  if (stopReason === "max_tokens") return "length";
  if (stopReason === "refusal") return "error";
  return resolveFinishReason(stopReason, hasToolCalls);
}

function parseUsageJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("PROVIDER_INVALID_RESPONSE: malformed JSON");
  }
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly id: string;
  public model: string;
  readonly cacheProfile?: ProviderCacheConfig;
  private apiKey: string | null;
  private baseUrl: string;
  private headers: Record<string, string>;
  private contextWindowOverride: number | undefined;
  private supportsVisionOverride: boolean | undefined;
  private maxTokensDefault: number;

  constructor(config: AnthropicConfig) {
    this.id = config.id;
    this.model = config.model;
    this.apiKey = config.apiKey ?? null;
    this.baseUrl = (config.baseUrl ?? "https://api.anthropic.com").replace(
      /\/+$/,
      "",
    );
    this.headers = config.headers ?? {};
    this.contextWindowOverride = config.contextWindow;
    this.supportsVisionOverride = config.supportsVision;
    this.maxTokensDefault = config.maxTokens ?? DEFAULT_MAX_TOKENS;
  }

  private apiRoot(): string {
    return this.baseUrl.endsWith("/v1") ? this.baseUrl : `${this.baseUrl}/v1`;
  }

  private buildHeaders(
    requestId?: string,
    variantHeaders?: Record<string, string>,
  ): Record<string, string> {
    const headers = mergeHeaders(
      {
        "Content-Type": "application/json",
        "anthropic-version": ANTHROPIC_VERSION,
      },
      this.headers,
    );
    if (this.apiKey) {
      const hasApiKey = Object.keys(headers).some(
        (name) => name.toLowerCase() === "x-api-key",
      );
      if (!hasApiKey) headers["x-api-key"] = this.apiKey;
    }
    const merged = mergeHeaders(headers, variantHeaders);
    applyRequestId(merged, requestId);
    return merged;
  }

  private toWireMessages(messages: Message[]): {
    system?: string;
    messages: AnthropicWireMessage[];
  } {
    const systemParts: string[] = [];
    const wire: AnthropicWireMessage[] = [];
    const push = (
      role: "user" | "assistant",
      blocks: AnthropicContentBlock[],
    ) => {
      if (blocks.length === 0) return;
      const last = wire[wire.length - 1];
      if (last && last.role === role) {
        last.content.push(...blocks);
      } else {
        wire.push({ role, content: blocks });
      }
    };

    for (const message of messages) {
      if (message.role === "system") {
        if (message.content) systemParts.push(message.content);
        continue;
      }
      if (message.role === "user") {
        push(
          "user",
          message.content.map((part) =>
            part.type === "text"
              ? { type: "text", text: part.text }
              : {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: part.mime,
                    data: part.data,
                  },
                },
          ),
        );
        continue;
      }
      if (message.role === "assistant") {
        const blocks: AnthropicContentBlock[] = [];
        for (const part of message.content ?? []) {
          if (part.type === "text" && part.text) {
            blocks.push({ type: "text", text: part.text });
          }
        }
        for (const call of message.toolCalls ?? []) {
          blocks.push({
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: call.arguments ?? {},
          });
        }
        push("assistant", blocks);
        continue;
      }
      if (message.role === "tool") {
        const content = message.images?.length
          ? [
              { type: "text", text: message.content },
              ...message.images.map((image) => ({
                type: "image",
                source: {
                  type: "base64",
                  media_type: image.mime,
                  data: image.data,
                },
              })),
            ]
          : message.content;
        push("user", [
          {
            type: "tool_result",
            tool_use_id: message.toolCallId,
            content,
            ...(message.isError ? { is_error: true } : {}),
          },
        ]);
      }
    }
    return {
      ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
      messages: wire,
    };
  }

  private toWireTools(tools: ToolDefinition[] | undefined): unknown[] {
    return (tools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
    }));
  }

  private buildBody(request: ModelRequest): Record<string, unknown> {
    const overlay = variantOverlay(request);
    const { system, messages } = this.toWireMessages(request.messages);
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: this.maxTokensDefault,
      messages,
    };
    if (system) body.system = system;
    if (request.tools && request.tools.length > 0) {
      body.tools = this.toWireTools(request.tools);
    }
    const temperature = request.options?.temperature;
    if (typeof temperature === "number") body.temperature = temperature;
    return mergeVariantBody(body, overlay.body);
  }

  private async postWithRetries(
    url: string,
    body: unknown,
    requestId: string,
    request: ModelRequest,
    variantHeaders: Record<string, string>,
  ): Promise<Response> {
    let res: Response | undefined;
    let lastErr: Error | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await fetch(url, {
          method: "POST",
          headers: this.buildHeaders(requestId, variantHeaders),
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
      if (res.ok) return res;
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
            reason: res.status === 429 ? "rate limited" : "provider overloaded",
          });
          await delay(delayMs, request.signal);
          continue;
        }
        throw lastErr;
      }
      throw new Error(`PROVIDER_INVALID_RESPONSE: ${res.status} ${text}`);
    }
    throw lastErr ?? new Error("PROVIDER_INVALID_RESPONSE");
  }

  async listModels(): Promise<string[]> {
    if (!this.apiKey) return [];
    try {
      const response = await fetch(`${this.apiRoot()}/models`, {
        headers: this.buildHeaders(),
        signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
      });
      if (!response.ok) return [];
      const json = (await response.json()) as {
        data?: Array<{ id?: string }>;
      };
      return (json.data ?? [])
        .map((entry) => entry.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
    } catch {
      return [];
    }
  }

  async getModelInfo() {
    return {
      id: this.model,
      contextWindow: this.contextWindowOverride,
      supportsTools: true,
      supportsStreaming: true,
      supportsVision: this.supportsVisionOverride,
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (!this.apiKey) throw new Error("PROVIDER_AUTH_FAILED: missing API key");
    const overlay = variantOverlay(request);
    const body = this.buildBody(request);
    const requestId = resolveRequestId(request.requestId);
    const res = await this.postWithRetries(
      `${this.apiRoot()}/messages`,
      body,
      requestId,
      request,
      overlay.headers,
    );
    const json = parseUsageJson(await res.text());
    const blocks = Array.isArray(json.content) ? json.content : [];
    const text = blocks
      .filter((block: any) => block?.type === "text")
      .map((block: any) => block.text ?? "")
      .join("");
    const thinking = blocks
      .filter((block: any) => block?.type === "thinking")
      .map((block: any) => block.thinking ?? "")
      .join("");
    const toolCalls: ToolCall[] = blocks
      .filter((block: any) => block?.type === "tool_use")
      .map((block: any) => ({
        id: block.id ?? `toolu_${block.name}`,
        name: block.name,
        arguments: isRecord(block.input) ? block.input : {},
      }));
    const usage = parseAnthropicUsage(json.usage);
    return {
      message: {
        role: "assistant",
        content: text ? [{ type: "text", text }] : undefined,
        toolCalls: toolCalls.length ? toolCalls : undefined,
      },
      toolCalls,
      finishReason: anthropicFinishReason(
        json.stop_reason,
        toolCalls.length > 0,
      ),
      usage,
      metadata: thinking ? { thinking } : undefined,
      requestId,
    };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (!this.apiKey) throw new Error("PROVIDER_AUTH_FAILED: missing API key");
    const overlay = variantOverlay(request);
    const body = { ...this.buildBody(request), stream: true };
    const requestId = resolveRequestId(request.requestId);
    const res = await this.postWithRetries(
      `${this.apiRoot()}/messages`,
      body,
      requestId,
      request,
      overlay.headers,
    );

    let text = "";
    let thinking = "";
    let usage: TokenUsage | undefined;
    let stopReason: unknown;
    const toolBlocks = new Map<
      number,
      { id: string; name: string; partial: string; input?: unknown }
    >();
    const toolCalls: ToolCall[] = [];

    const mergeUsage = (raw: unknown) => {
      const parsed = parseAnthropicUsage(raw);
      if (!parsed) return;
      const next: TokenUsage = {
        ...(usage ?? {}),
        ...(parsed.input !== undefined ? { input: parsed.input } : {}),
        ...(parsed.output !== undefined ? { output: parsed.output } : {}),
        ...(parsed.cacheRead !== undefined
          ? { cacheRead: parsed.cacheRead }
          : {}),
        ...(parsed.cacheWrite !== undefined
          ? { cacheWrite: parsed.cacheWrite }
          : {}),
        ...(parsed.cost !== undefined ? { cost: parsed.cost } : {}),
      };
      next.total =
        (next.input ?? 0) +
        (next.output ?? 0) +
        (next.cacheRead ?? 0) +
        (next.cacheWrite ?? 0);
      usage = next;
    };

    const handle = (json: any): ModelStreamEvent[] => {
      const out: ModelStreamEvent[] = [];
      if (!json || typeof json !== "object") return out;
      switch (json.type) {
        case "message_start":
          mergeUsage(json.message?.usage);
          break;
        case "content_block_start": {
          const block = json.content_block ?? {};
          if (block.type === "tool_use") {
            toolBlocks.set(json.index, {
              id: block.id ?? `toolu_${block.name}`,
              name: block.name ?? "",
              partial: "",
              input: block.input,
            });
          }
          break;
        }
        case "content_block_delta": {
          const delta = json.delta ?? {};
          if (delta.type === "text_delta" && typeof delta.text === "string") {
            text += delta.text;
            out.push({ type: "text", text: delta.text });
          } else if (
            delta.type === "thinking_delta" &&
            typeof delta.thinking === "string"
          ) {
            thinking += delta.thinking;
            out.push({ type: "thinking", text: delta.thinking });
          } else if (
            delta.type === "input_json_delta" &&
            typeof delta.partial_json === "string"
          ) {
            const block = toolBlocks.get(json.index);
            if (block) block.partial += delta.partial_json;
          }
          break;
        }
        case "content_block_stop": {
          const block = toolBlocks.get(json.index);
          if (block) {
            const raw = block.partial || JSON.stringify(block.input ?? {});
            toolCalls.push({
              id: block.id,
              name: block.name,
              arguments: parseArgs(raw),
            });
            toolBlocks.delete(json.index);
          }
          break;
        }
        case "message_delta":
          if (json.delta?.stop_reason !== undefined) {
            stopReason = json.delta.stop_reason;
          }
          mergeUsage(json.usage);
          break;
        case "error": {
          const message =
            json.error?.message ?? JSON.stringify(json.error ?? {});
          throw new Error(`PROVIDER_INVALID_RESPONSE: ${message}`);
        }
        default:
          break;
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
          const data = trimmed.slice(5).trim();
          if (!data) continue;
          for (const event of handle(parseUsageJson(data))) yield event;
        }
      }
      const tail = buffer.trim();
      if (tail.startsWith("data:")) {
        const data = tail.slice(5).trim();
        if (data) {
          for (const event of handle(parseUsageJson(data))) yield event;
        }
      }
    } else {
      const json = parseUsageJson(await res.text());
      for (const event of handle(json)) yield event;
    }

    for (const block of toolBlocks.values()) {
      const raw = block.partial || JSON.stringify(block.input ?? {});
      toolCalls.push({
        id: block.id,
        name: block.name,
        arguments: parseArgs(raw),
      });
    }
    yield {
      type: "done",
      response: {
        message: {
          role: "assistant",
          content: text ? [{ type: "text", text }] : undefined,
          toolCalls: toolCalls.length ? toolCalls : undefined,
        },
        toolCalls,
        finishReason: anthropicFinishReason(stopReason, toolCalls.length > 0),
        usage,
        metadata: thinking ? { thinking } : undefined,
        requestId,
      },
    };
  }
}
