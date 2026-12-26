import type { Model, Provider, ProviderMap } from "@opencode-ai/models";
import type { ProviderPreset } from "./catalog.js";
import { getRemoteProviders } from "./model-catalog.js";

const OPENAI_COMPAT_NPM = "@ai-sdk/openai-compatible";
const ANTHROPIC_NPM = "@ai-sdk/anthropic";
const SERVABLE_NPM = new Set([OPENAI_COMPAT_NPM, ANTHROPIC_NPM]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const FALLBACK_MODEL_LIMIT = 200;

const NON_CHAT_MODEL_PATTERN =
  /embedding|embed-|whisper|tts|dall-e|moderation|imagen|veo|audio|realtime|transcribe/i;

let cachedProviders: ProviderMap | undefined;
let cachedPresets: ProviderPreset[] = [];

/**
 * Remote catalog URLs are untrusted input. Only HTTPS, or plain HTTP on
 * loopback for local servers, can become a provider base URL.
 */
export function isAllowedCatalogBaseUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    if (url.protocol === "https:") return true;
    if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
    return false;
  } catch {
    return false;
  }
}

function isChatModel(id: string, model: Model): boolean {
  if (model.type !== undefined && model.type !== "chat") return false;
  if (model.tool_call === false) return false;
  if (model.status === "deprecated") return false;
  return !NON_CHAT_MODEL_PATTERN.test(id);
}

/** Chat-capable models for one provider, best default first. */
export function catalogChatModelIds(provider: Provider): string[] {
  return Object.entries(provider.models ?? {})
    .filter(([id, model]) => isChatModel(id, model))
    .sort(([idA, modelA], [idB, modelB]) => {
      const releaseA = modelA.release_date ?? "";
      const releaseB = modelB.release_date ?? "";
      if (releaseA !== releaseB) return releaseB.localeCompare(releaseA);
      if (idA.length !== idB.length) return idA.length - idB.length;
      return idA.localeCompare(idB);
    })
    .map(([id]) => id);
}

export function deriveCatalogPreset(
  provider: Provider,
): ProviderPreset | undefined {
  if (!SERVABLE_NPM.has(provider.npm)) return undefined;
  if (!provider.api || !isAllowedCatalogBaseUrl(provider.api)) return undefined;
  const models = catalogChatModelIds(provider);
  if (models.length === 0) return undefined;
  const keyEnv = provider.env?.[0];
  const fallbackModels = models.slice(0, FALLBACK_MODEL_LIMIT);
  const defaultModel = fallbackModels[0];
  return {
    id: provider.id,
    label: provider.name || provider.id,
    description: "Provider metadata from models.dev",
    type: provider.npm === ANTHROPIC_NPM ? "anthropic" : "openai-compatible",
    baseUrl: provider.api,
    model: defaultModel,
    requiresKey: Boolean(keyEnv),
    ...(keyEnv ? { keyEnv } : {}),
    fallbackModels: [defaultModel, ...fallbackModels.slice(1)],
    modelDefaults: { "*": { reasoning: true } },
  };
}

/** Catalog-derived presets, cached per fetched ProviderMap instance. */
export function catalogProviderPresets(): ProviderPreset[] {
  const providers = getRemoteProviders();
  if (!providers) return [];
  if (providers === cachedProviders) return cachedPresets;
  cachedProviders = providers;
  cachedPresets = Object.keys(providers)
    .sort()
    .map((id) => {
      const provider = providers[id];
      return provider ? deriveCatalogPreset(provider) : undefined;
    })
    .filter((preset): preset is ProviderPreset => preset !== undefined);
  return cachedPresets;
}
