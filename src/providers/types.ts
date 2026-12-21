import type {
  Message,
  ModelInfo,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ProviderCacheConfig,
} from "../types.js";

// Re-export for convenience
export type { ModelInfo };

export interface ProviderAdapter {
  readonly id: string;
  /** Concrete model currently selected by this adapter, when known. */
  readonly model?: string;
  /** Resolved prompt-cache lifetime in milliseconds, when the provider has one. */
  readonly cacheTtlMs?: number;
  /** Resolved prompt-cache profile, for diagnostics and warmer decisions. */
  readonly cacheProfile?: ProviderCacheConfig;
  generate(request: ModelRequest): Promise<ModelResponse>;
  /** Optional provider-managed compaction that returns an opaque checkpoint. */
  compact?(request: {
    model: string;
    messages: Message[];
    recentUserMessages?: Message[];
    keepTokens: number;
    signal?: AbortSignal;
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
