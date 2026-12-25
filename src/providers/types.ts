import type {
  Message,
  ModelInfo,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ModelVariant,
  ProviderCacheConfig,
  ToolDefinition,
} from "../types.js";

// Re-export for convenience
export type { ModelInfo };

/** Budget for live model-list discovery shared by adapters and pickers. */
export const MODEL_LIST_TIMEOUT_MS = 8000;

export interface ProviderAdapter {
  readonly id: string;
  /** Concrete model currently selected by this adapter, when known. */
  readonly model?: string;
  /** Resolved prompt-cache lifetime in milliseconds, when the provider has one. */
  readonly cacheTtlMs?: number;
  /** Resolved prompt-cache profile, for diagnostics and warmer decisions. */
  readonly cacheProfile?: ProviderCacheConfig;
  /** Resolved prompt-cache profile for a specific request model, when supported. */
  cacheProfileFor?(model: string): ProviderCacheConfig;
  generate(request: ModelRequest): Promise<ModelResponse>;
  /** Optional provider-managed compaction that returns an opaque checkpoint. */
  compact?(request: {
    model: string;
    messages: Message[];
    recentUserMessages?: Message[];
    keepTokens: number;
    signal?: AbortSignal;
    /** Cache affinity of the conversation's last request. */
    sessionId?: string;
    /** Tool definitions of the last request, when the protocol accepts them. */
    tools?: ToolDefinition[];
    /** Model variant of the last request. */
    variant?: ModelVariant;
    /** Provider request options of the last request. */
    options?: Record<string, unknown>;
  }): Promise<{ payload: string }>;
  stream?(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
  getModelInfo?(): Promise<ModelInfo | undefined>;
  listModels?(): Promise<string[]>;
}

export interface ProviderRegistry {
  get(id: string): ProviderAdapter | undefined;
  register(adapter: ProviderAdapter): void;
  list(): string[];
}
