import type { ProviderCacheConfig } from "../types.js";

/** The duration grammar shared by config validation and cache parsing. */
export const CACHE_TTL_PATTERN = /^([1-9]\d*)(ms|s|m|h|d)$/;

export const DEFAULT_CACHE_TTL_MS = 300_000;
export const DEFAULT_WARMING_DURATION_MS = 1_800_000;

/** Parse a provider cache lifetime such as `5m`, `1h`, or `24h` into milliseconds. */
export function parseCacheTtlMs(ttl: string | undefined): number | undefined {
  if (!ttl) return undefined;
  const match = CACHE_TTL_PATTERN.exec(ttl.trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2] as "ms" | "s" | "m" | "h" | "d";
  const scale = {
    ms: 1,
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  }[unit];
  const value = amount * scale;
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export interface CacheLifetimeSource {
  cacheTtlMs?: number;
  cacheProfile?: ProviderCacheConfig;
}

/** Effective resolved cache lifetime in milliseconds, when known. */
export function resolveCacheTtlMs(
  source: CacheLifetimeSource,
): number | undefined {
  const ttl = source.cacheTtlMs ?? parseCacheTtlMs(source.cacheProfile?.ttl);
  return typeof ttl === "number" && ttl > 0 ? ttl : undefined;
}

/** Lowercased hostname of a provider base URL, if it parses. */
export function cacheHost(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    return new URL(baseUrl).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return undefined;
  }
}

export function isOpenAIHost(host: string | undefined): boolean {
  return host === "api.openai.com" || host?.endsWith(".openai.com") === true;
}

const LOCAL_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "0.0.0.0",
]);

const PROMPT_CACHE_KEY_HOSTS = new Set([
  "api.moonshot.ai",
  "api.moonshot.cn",
  "api.fireworks.ai",
  "inference.do-ai.run",
  "api.cerebras.ai",
  "api.deepinfra.com",
  "api.meta.ai",
  "api.mistral.ai",
  "api.abliteration.ai",
  "aihubmix.com",
  "api.anyapi.ai",
  "api.auriko.ai",
  "api.edenai.run",
  "api.jalapeno-cloud.ai",
  "api.llama.com",
  "api.morphllm.com",
  "api.lkeap.cloud.tencent.com",
  "api.upstage.ai",
  "api.venice.ai",
]);

function isSubdomainOf(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function normalizeModelId(model: string | undefined): string {
  const trimmed = (model ?? "").trim();
  const bare = trimmed.startsWith("~") ? trimmed.slice(1) : trimmed;
  return bare.toLowerCase();
}

function isClaudeModel(model: string): boolean {
  return /(?:^|[^a-z0-9])claude(?:[^a-z0-9]|$)/.test(model);
}

function openRouterMarkers(
  model: string | undefined,
): ProviderCacheConfig["markers"] {
  const id = normalizeModelId(model);
  if (id.startsWith("anthropic/")) return "anthropic";
  if (id.startsWith("qwen/") || id.startsWith("alibaba/qwen")) return "alibaba";
  return "none";
}

function isDatabricksHost(host: string): boolean {
  return (
    isSubdomainOf(host, "databricks.com") ||
    isSubdomainOf(host, "azuredatabricks.net")
  );
}

function isSnowflakeHost(host: string): boolean {
  return isSubdomainOf(host, "snowflakecomputing.com");
}

/**
 * OpenCode-equivalent cache defaults for known providers. Matching is exact on
 * the lowercased hostname (plus documented subdomains), so lookalike and
 * unknown gateways stay untouched.
 */
function builtInCacheProfile(
  host: string | undefined,
  model: string | undefined,
): ProviderCacheConfig {
  if (!host || LOCAL_HOSTS.has(host)) return {};
  if (isOpenAIHost(host)) return { sessionKey: "prompt_cache_key" };
  if (host === "api.anthropic.com") return { markers: "anthropic" };
  if (isSubdomainOf(host, "openrouter.ai")) {
    return {
      sessionHeader: "X-Session-Id",
      sessionKey: "prompt_cache_key",
      markers: openRouterMarkers(model),
    };
  }
  const snowflake = isSnowflakeHost(host);
  if (
    PROMPT_CACHE_KEY_HOSTS.has(host) ||
    isSubdomainOf(host, "openai.azure.com") ||
    snowflake
  ) {
    if (snowflake && isClaudeModel(normalizeModelId(model))) {
      return { sessionKey: "prompt_cache_key", markers: "anthropic" };
    }
    return { sessionKey: "prompt_cache_key" };
  }
  if (host === "api.x.ai") return { sessionHeader: "x-grok-conv-id" };
  if (host === "ai-gateway.vercel.sh") {
    return { sessionHeader: "x-session-affinity" };
  }
  if (isDatabricksHost(host) && isClaudeModel(normalizeModelId(model))) {
    return { markers: "anthropic" };
  }
  return {};
}

export interface CacheProfileLayers {
  baseUrl?: string;
  model?: string;
  provider?: ProviderCacheConfig;
  modelConfig?: ProviderCacheConfig;
}

/** Field-by-field layering: per-model config > per-provider config > built-in. */
export function resolveCacheProfile(
  layers: CacheProfileLayers,
): ProviderCacheConfig {
  const merged: ProviderCacheConfig = {
    ...builtInCacheProfile(cacheHost(layers.baseUrl), layers.model),
  };
  for (const layer of [layers.provider, layers.modelConfig]) {
    if (!layer) continue;
    if (layer.sessionHeader !== undefined)
      merged.sessionHeader = layer.sessionHeader;
    if (layer.sessionKey !== undefined) merged.sessionKey = layer.sessionKey;
    if (layer.markers !== undefined) merged.markers = layer.markers;
    if (layer.ttl !== undefined) merged.ttl = layer.ttl;
    if (layer.cachedContent !== undefined)
      merged.cachedContent = layer.cachedContent;
    if (layer.warming !== undefined) merged.warming = layer.warming;
  }
  return merged;
}
