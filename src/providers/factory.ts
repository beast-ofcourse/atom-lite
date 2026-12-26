import type { Config } from "../config/schema.js";
import type { ProviderCacheConfig } from "../types.js";
import { resolveApiKey } from "../config/credentials.js";
import { OpenAICompatibleAdapter } from "./openai-compatible.js";
import { AnthropicAdapter } from "./anthropic.js";
import { OllamaAdapter } from "./ollama.js";
import { GeminiAdapter } from "./gemini.js";
import { FakeProvider } from "./fake.js";

interface ProviderConfig {
  type: string;
  baseUrl?: string;
  model?: string;
  apiKeyEnv?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  contextWindow?: number;
  supportsVision?: boolean;
  keepAlive?: string | number | undefined;
  think?: boolean;
  options?: Record<string, unknown>;
  cache?: ProviderCacheConfig;
  models?: Record<string, { cache?: ProviderCacheConfig } | undefined>;
}

export function createProvider(
  config: Config,
  profileName?: string,
  modelOverride?: string,
): any {
  const name = profileName ?? config.defaultProvider;
  const pcfg = (config.providers as Record<string, ProviderConfig>)[name];
  if (!pcfg)
    return new FakeProvider([{ text: "No provider configured; using fake." }]);
  if (pcfg.type === "openai-compatible") {
    const apiKey = resolveApiKey(name, {
      apiKeyEnv: pcfg.apiKeyEnv,
      inline: pcfg.apiKey,
    });
    const baseUrl = pcfg.baseUrl ?? "http://127.0.0.1:1234/v1";
    const model = modelOverride ?? pcfg.model ?? "";
    return new OpenAICompatibleAdapter({
      id: name,
      baseUrl,
      model,
      apiKey,
      headers: pcfg.headers,
      contextWindow: pcfg.contextWindow,
      supportsVision: pcfg.supportsVision,
      cache: pcfg.cache,
      modelCaches: pcfg.models,
    });
  }
  if (pcfg.type === "anthropic") {
    const apiKey = resolveApiKey(name, {
      apiKeyEnv: pcfg.apiKeyEnv,
      inline: pcfg.apiKey,
    });
    const model = modelOverride ?? pcfg.model ?? "";
    return new AnthropicAdapter({
      id: name,
      baseUrl: pcfg.baseUrl,
      model,
      apiKey,
      headers: pcfg.headers,
      contextWindow: pcfg.contextWindow,
      supportsVision: pcfg.supportsVision,
    });
  }
  if (pcfg.type === "ollama") {
    return new OllamaAdapter({
      id: name,
      baseUrl: pcfg.baseUrl ?? "http://127.0.0.1:11434",
      model: modelOverride ?? pcfg.model ?? "",
      headers: pcfg.headers,
      keepAlive: pcfg.keepAlive,
      think: pcfg.think,
      options: pcfg.options,
      contextWindow: pcfg.contextWindow,
      supportsVision: pcfg.supportsVision,
    });
  }
  if (pcfg.type === "gemini") {
    const apiKey = resolveApiKey(name, {
      apiKeyEnv: pcfg.apiKeyEnv,
      inline: pcfg.apiKey,
    });
    const baseUrl = pcfg.baseUrl ?? "";
    const model = modelOverride ?? pcfg.model ?? "";
    return new GeminiAdapter({
      id: name,
      baseUrl,
      model,
      apiKey,
      headers: pcfg.headers,
      contextWindow: pcfg.contextWindow,
      supportsVision: pcfg.supportsVision,
      cache: pcfg.cache,
      modelCache: pcfg.models?.[model]?.cache,
    });
  }
  return new FakeProvider([
    { text: `Provider type ${pcfg.type} not implemented yet.` },
  ]);
}
