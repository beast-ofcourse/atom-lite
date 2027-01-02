// Canonical types shared across the runtime. Provider- and transport-agnostic.
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type ImagePart = { data: string; mime: string };

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mime: string };

export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: ContentPart[] }
  | {
      role: "assistant";
      content?: ContentPart[];
      toolCalls?: ToolCall[];
      providerState?: unknown;
      thinking?: string;
    }
  | {
      role: "tool";
      toolCallId: string;
      name: string;
      content: string;
      images?: ImagePart[];
      isError?: boolean;
      diff?: string[];
    };

export interface ToolCall {
  id: string;
  /** Built-in tool names are validated by each tool; MCP names are dynamic. */
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type ModelThinkingLevel =
  "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ThinkingLevel = Exclude<ModelThinkingLevel, "off">;

export type ThinkingLevelMap = Partial<
  Record<ModelThinkingLevel, string | null>
>;

export interface ModelVariant {
  id: string;
  settings?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
}

export interface ModelInfo {
  id: string;
  contextWindow?: number;
  maxTokens?: number;
  supportsTools?: boolean;
  supportsStreaming?: boolean;
  supportsVision?: boolean;
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  variants?: ModelVariant[];
}

export interface ModelResponse {
  message: Message & { role: "assistant" };
  toolCalls: ToolCall[];
  finishReason: FinishReason;
  usage?: TokenUsage;
  /** Wall time spent waiting for this provider call, measured by the runtime. */
  elapsedMs?: number;
  /** Wall time spent in the reasoning phase of this provider call, when reported. */
  thinkingMs?: number;
  /** Neutral thinking level requested for this response. */
  thinkingLevel?: ModelThinkingLevel;
  /** Provider-native thinking value actually sent for this response. */
  providerThinkingLevel?: string;
}

/**
 * Token counters for one model call. Cache counters are exclusive: `input`
 * counts only uncached prompt tokens, so the full prompt is
 * `input + cacheRead + cacheWrite`. Providers whose prompt counter includes
 * cached tokens are normalized by their adapter.
 */
export interface TokenUsage {
  /** Uncached prompt tokens. */
  input?: number;
  output?: number;
  /** Provider-reported total (prompt + output), when available. */
  total?: number;
  /** Prompt tokens served from the provider's prompt cache, when reported. */
  cacheRead?: number;
  /** Prompt tokens written into the provider's prompt cache, when reported. */
  cacheWrite?: number;
  /** Provider-reported USD bill for this response, when the provider returns one. */
  cost?: number;
}

export type FinishReason =
  "stop" | "tool_calls" | "length" | "error" | "cancelled";

export interface ProviderRetryInfo {
  /** 1-based retry number within this provider call. */
  attempt: number;
  /** How long the provider waits before the next attempt. */
  delayMs: number;
  /** Epoch millis when the next attempt is scheduled. */
  at?: number;
  status?: number;
  reason: string;
  /** Classified provider error kind, when known. */
  kind?: string;
}

export type CacheMarkerFormat = "none" | "anthropic" | "alibaba";

export type CacheWarmingConfig =
  boolean | { interval: "auto" | number; duration: number };

/**
 * Prompt-cache controls a provider may honor. Every field is optional and an
 * unset field means "send nothing", so a strict endpoint never sees a field it
 * did not document.
 */
export interface ProviderCacheConfig {
  /** Header that carries the session id for cache routing. */
  sessionHeader?: string;
  /** Request-body field that carries the session id. */
  sessionKey?: string;
  /** Inline cache marker style the endpoint accepts. */
  markers?: CacheMarkerFormat;
  /** Prompt-cache lifetime, e.g. `5m`, `1h`, `24h`. */
  ttl?: string;
  /** Pre-created Gemini cached-content resource name. */
  cachedContent?: string;
  /** Keep-alive behavior for this provider or model. */
  warming?: CacheWarmingConfig;
}

export interface ModelRequest {
  model: string;
  messages: Message[];
  tools?: ToolDefinition[];
  options?: Record<string, unknown>;
  variant?: ModelVariant;
  signal?: AbortSignal;
  requestId?: string;
  /** Stable per-conversation id used for provider-side prompt-cache affinity. */
  sessionId?: string;
  /** Reports time spent serializing the provider request body. */
  onSerialized?: (elapsedMs: number) => void;
  /** Reports a provider-side retry wait before the next attempt. */
  onRetry?: (info: ProviderRetryInfo) => void;
}

export interface ModelResponse {
  message: Message & { role: "assistant" };
  toolCalls: ToolCall[];
  finishReason: FinishReason;
  usage?: TokenUsage;
  /** Wall time spent waiting for this provider call, measured by the runtime. */
  elapsedMs?: number;
  providerState?: unknown;
  metadata?: Record<string, unknown>;
  requestId?: string;
}

export type ModelStreamEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; toolCall: ToolCall }
  | { type: "done"; response: ModelResponse };

export interface AgentLimits {
  maxParallelToolCalls: number;
  maxToolOutputBytes: number;
  maxBashTimeMs: number;
  /** Optional safety cap on model-tool loop iterations per turn. Undefined/null = unlimited. */
  maxSteps?: number | null;
}

export const DEFAULT_LIMITS: AgentLimits = {
  maxParallelToolCalls: 10,
  maxToolOutputBytes: 30_000,
  maxBashTimeMs: 120_000,
};
