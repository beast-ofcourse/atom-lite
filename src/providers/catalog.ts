import type { Config } from "../config/schema.js";
import type { ReasoningOption } from "@opencode-ai/models";
import type { ThinkingLevelMap } from "../types.js";
import { loadCredentials } from "../config/credentials.js";
import { createProvider } from "./factory.js";
import { mergeHeaders, type HeaderMap } from "./http-headers.js";
import { catalogProviderPresets } from "./catalog-providers.js";
import { MODEL_LIST_TIMEOUT_MS } from "./types.js";

export type ProviderType =
  "openai-compatible" | "anthropic" | "ollama" | "gemini";

/** Capability defaults a preset declares for its models. */
export interface PresetModelDefaults {
  reasoning?: boolean;
  reasoningOptions?: ReasoningOption[];
  thinkingLevelMap?: ThinkingLevelMap;
  defaultEffort?: string;
}

export interface ProviderPreset {
  id: string;
  label: string;
  description: string;
  type: ProviderType;
  baseUrl?: string;
  model: string;
  /** True when the provider needs an API key before it can be used. */
  requiresKey: boolean;
  /** Conventional environment variable for the key. */
  keyEnv?: string;
  /** Where a user can create a key. */
  keyUrl?: string;
  headers?: Record<string, string>;
  /** Shown before live model discovery completes (and as an offline fallback). */
  fallbackModels: string[];
  /**
   * Capability defaults keyed by model id; `"*"` applies to every model and an
   * exact id wins over it. User `modelOverrides` still take precedence.
   */
  modelDefaults?: Record<string, PresetModelDefaults>;
  local?: boolean;
}

const GPT_FALLBACKS = [
  "gpt-4o-mini",
  "gpt-4o",
  "gpt-4.1-mini",
  "gpt-4.1",
  "o4-mini",
  "o3",
];

const CLAUDE_FALLBACKS = [
  "claude-sonnet-4-20250514",
  "claude-3-7-sonnet-latest",
  "claude-3-5-haiku-latest",
];

const GEMINI_FALLBACKS = [
  "gemini-2.5-flash",
  "gemini-2.5-pro",
  "gemini-2.0-flash",
];

// Savant always reasons: effort is low, high, or max, and "none" is rejected.
const SUBQ_SAVANT_DEFAULTS: PresetModelDefaults = {
  reasoning: true,
  reasoningOptions: [{ type: "effort", values: ["low", "high", "max"] }],
  defaultEffort: "low",
};

/**
 * Curated provider catalog. Hosted providers use the OpenAI-compatible adapter
 * (Anthropic exposes an OpenAI-compatible endpoint); Gemini uses its native
 * adapter; local runtimes are keyless.
 */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "kilo",
    label: "Kilo Gateway",
    description: "Free hosted gateway (no key required)",
    type: "openai-compatible",
    baseUrl: "https://api.kilo.ai/api/gateway",
    model: "kilo-auto/free",
    requiresKey: false,
    fallbackModels: ["kilo-auto/free"],
  },
  {
    id: "freeai",
    label: "FreeAI",
    description: "Free hosted coding gateway (token required)",
    type: "openai-compatible",
    baseUrl: "https://www.freeai.com/api/v1",
    model: "auto/coding:free",
    requiresKey: true,
    keyEnv: "FREEAI_API_KEY",
    keyUrl: "https://www.freeai.com/settings/api",
    fallbackModels: ["auto/coding:free"],
  },
  {
    id: "freepi",
    label: "Freepi",
    description: "Free ad-supported inference (token required)",
    type: "openai-compatible",
    baseUrl: "https://inference.freepi.ai/v1",
    model: "deepseek-v4.1-flash",
    requiresKey: true,
    keyEnv: "FREEPI_API_KEY",
    keyUrl: "https://freepi.ai/dashboard/api",
    fallbackModels: ["deepseek-v4.1-flash"],
  },
  {
    id: "tokenharbor",
    label: "Token Harbor",
    description: "Many models through one key (free tier)",
    type: "openai-compatible",
    baseUrl: "https://tokenharbor.ai/v1",
    model: "deepseek-v4.1-flash:free",
    requiresKey: true,
    keyEnv: "TOKENHARBOR_API_KEY",
    keyUrl: "https://tokenharbor.ai/dashboard/api-keys",
    fallbackModels: ["deepseek-v4.1-flash:free"],
    modelDefaults: {
      "*": { reasoning: true },
      "deepseek-v4.1-flash:free": { reasoning: false },
    },
  },
  {
    id: "requesty",
    label: "Requesty",
    description: "One key across many providers (free models)",
    type: "openai-compatible",
    baseUrl: "https://router.requesty.ai/v1",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
    requiresKey: true,
    keyEnv: "REQUESTY_API_KEY",
    keyUrl: "https://app.requesty.ai/api-keys",
    fallbackModels: [
      "nvidia/nemotron-3-ultra-550b-a55b",
      "google/gemma-4-31b-it",
    ],
    modelDefaults: {
      "*": { reasoning: true },
      "google/gemma-4-31b-it": { reasoning: false },
    },
  },
  {
    id: "aihubmix",
    label: "AIHubMix",
    description: "Many models through one key (free models)",
    type: "openai-compatible",
    baseUrl: "https://aihubmix.com/v1",
    model: "coding-glm-5.3-free",
    requiresKey: true,
    keyEnv: "AIHUBMIX_API_KEY",
    keyUrl: "https://console.aihubmix.com/workspaces/default/keys",
    fallbackModels: [
      "coding-glm-5.3-free",
      "coding-glm-5.4-free",
      "dots-3-note-preview-free",
    ],
    modelDefaults: {
      "*": {
        reasoning: true,
        reasoningOptions: [{ type: "effort", values: ["low", "high", "max"] }],
      },
      "gemma-4-31b-it-free": { reasoning: false },
      "gemma-4-26b-a4b-it-free": { reasoning: false },
    },
  },
  {
    id: "pollinations",
    label: "Pollinations",
    description: "Open multi-model API (anonymous tier)",
    type: "openai-compatible",
    baseUrl: "https://gen.pollinations.ai/v1",
    model: "openai/gpt-5.4-nano",
    requiresKey: false,
    keyEnv: "POLLINATIONS_API_KEY",
    fallbackModels: [
      "openai/gpt-5.4-nano",
      "openai/gpt-4o-mini",
      "qwen/qwen3.8-27b",
    ],
    modelDefaults: { "*": { reasoning: true } },
  },
  {
    id: "openai",
    label: "OpenAI",
    description: "Official OpenAI API",
    type: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    requiresKey: true,
    keyEnv: "OPENAI_API_KEY",
    keyUrl: "https://platform.openai.com/api-keys",
    fallbackModels: GPT_FALLBACKS,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    description: "Claude via Anthropic's OpenAI-compatible endpoint",
    type: "openai-compatible",
    baseUrl: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-20250514",
    requiresKey: true,
    keyEnv: "ANTHROPIC_API_KEY",
    keyUrl: "https://console.anthropic.com/settings/keys",
    headers: { "anthropic-version": "2023-06-01" },
    fallbackModels: CLAUDE_FALLBACKS,
  },
  {
    id: "google",
    label: "Google Gemini",
    description: "Official Gemini API",
    type: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "gemini-2.5-flash",
    requiresKey: true,
    keyEnv: "GEMINI_API_KEY",
    keyUrl: "https://aistudio.google.com/app/apikey",
    fallbackModels: GEMINI_FALLBACKS,
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    description: "Many hosted models through one key",
    type: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "openai/gpt-4o-mini",
    requiresKey: true,
    keyEnv: "OPENROUTER_API_KEY",
    keyUrl: "https://openrouter.ai/keys",
    fallbackModels: [
      "openai/gpt-4o-mini",
      "anthropic/claude-sonnet-4",
      "google/gemini-2.5-flash",
    ],
  },
  {
    id: "groq",
    label: "Groq",
    description: "Fast hosted inference",
    type: "openai-compatible",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "llama-3.3-70b-versatile",
    requiresKey: true,
    keyEnv: "GROQ_API_KEY",
    keyUrl: "https://console.groq.com/keys",
    fallbackModels: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
  },
  {
    id: "mistral",
    label: "Mistral",
    description: "Official Mistral API",
    type: "openai-compatible",
    baseUrl: "https://api.mistral.ai/v1",
    model: "mistral-large-latest",
    requiresKey: true,
    keyEnv: "MISTRAL_API_KEY",
    keyUrl: "https://console.mistral.ai/api-keys",
    fallbackModels: [
      "mistral-large-latest",
      "mistral-small-latest",
      "codestral-latest",
    ],
  },
  {
    id: "xai",
    label: "xAI",
    description: "Grok models",
    type: "openai-compatible",
    baseUrl: "https://api.x.ai/v1",
    model: "grok-3-mini",
    requiresKey: true,
    keyEnv: "XAI_API_KEY",
    keyUrl: "https://console.x.ai",
    fallbackModels: ["grok-3-mini", "grok-3", "grok-2-latest"],
  },
  {
    id: "zai",
    label: "Z.ai",
    description: "GLM models with free Flash models",
    type: "openai-compatible",
    baseUrl: "https://api.z.ai/api/paas/v4",
    model: "glm-4.7-flash",
    requiresKey: true,
    keyEnv: "ZAI_API_KEY",
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    fallbackModels: ["glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash"],
    modelDefaults: {
      "*": {
        reasoning: true,
        reasoningOptions: [{ type: "effort", values: ["low", "high", "max"] }],
      },
      "glm-4.7-flash": { reasoning: false },
      "glm-4.5-flash": { reasoning: false },
      "glm-4.6v-flash": { reasoning: false },
    },
  },
  {
    id: "cloudflare",
    label: "Cloudflare Workers AI",
    description: "Serverless inference with a daily free allowance",
    type: "openai-compatible",
    baseUrl:
      "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1",
    model: "@cf/openai/gpt-oss-120b",
    requiresKey: true,
    keyEnv: "CLOUDFLARE_API_TOKEN",
    keyUrl: "https://dash.cloudflare.com/profile/api-tokens",
    fallbackModels: [
      "@cf/openai/gpt-oss-120b",
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    ],
    modelDefaults: { "*": { reasoning: true } },
  },
  {
    id: "subq",
    label: "SubQ",
    description: "Savant long-context and Snap models",
    type: "openai-compatible",
    baseUrl: "https://api.subq.ai/v1",
    model: "subq-savant-1.4",
    requiresKey: true,
    keyEnv: "SUBQ_API_KEY",
    keyUrl: "https://console.subq.ai",
    fallbackModels: ["subq-savant-1.4", "subq-snap-1.3"],
    modelDefaults: {
      "subq-savant-1.4": SUBQ_SAVANT_DEFAULTS,
      "subq-savant-1.5": SUBQ_SAVANT_DEFAULTS,
      "subq-savant-latest": SUBQ_SAVANT_DEFAULTS,
    },
  },
  {
    id: "ollama",
    label: "Ollama",
    description: "Local Ollama runtime",
    type: "ollama",
    baseUrl: "http://127.0.0.1:11434",
    model: "qwen2.5-coder:7b",
    requiresKey: false,
    local: true,
    fallbackModels: ["qwen2.5-coder:7b", "llama3.2:3b"],
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    description: "Local OpenAI-compatible server",
    type: "openai-compatible",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "local-model",
    requiresKey: false,
    local: true,
    fallbackModels: ["local-model"],
  },
  {
    id: "llamacpp",
    label: "llama.cpp",
    description: "Local llama-server endpoint",
    type: "openai-compatible",
    baseUrl: "http://127.0.0.1:8080/v1",
    model: "local-model",
    requiresKey: false,
    local: true,
    fallbackModels: ["local-model"],
  },
];

export function getPreset(id: string): ProviderPreset | undefined {
  const curated = PROVIDER_PRESETS.find((p) => p.id === id);
  if (curated) return curated;
  return catalogProviderPresets().find((p) => p.id === id);
}

/** Curated presets first, then every servable models.dev provider. */
export function allProviderPresets(): ProviderPreset[] {
  const curated = new Set(PROVIDER_PRESETS.map((preset) => preset.id));
  return [
    ...PROVIDER_PRESETS,
    ...catalogProviderPresets().filter((preset) => !curated.has(preset.id)),
  ];
}

/** Replace `${NAME}` with the environment value; unset names stay literal. */
export function expandEnv(value: string): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
    (match, name) => process.env[name] ?? match,
  );
}

/** Preset-declared capability defaults for one model, `"*"` merged under an exact id. */
export function presetModelDefaults(
  provider: string,
  model: string,
): PresetModelDefaults | undefined {
  const preset = getPreset(provider);
  if (!preset) return undefined;
  const declared = preset.modelDefaults;
  if (!declared) {
    // Hosted endpoints get effort variants by default; the model catalog still
    // wins whenever it knows the model. Local runtimes stay bare.
    return preset.requiresKey && !preset.local
      ? { reasoning: true }
      : undefined;
  }
  const merged = { ...declared["*"], ...declared[model] };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Build the provider profile stored in config from a preset, preserving any
 * model the user already chose.
 */
export function materializeProviderConfig(
  preset: ProviderPreset,
  existing?: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: preset.type,
    model: (existing?.model as string | undefined) ?? preset.model,
    apiKeyEnv: preset.keyEnv ?? null,
  };
  if (preset.baseUrl) {
    out.baseUrl = existing?.baseUrl ?? expandEnv(preset.baseUrl);
  }
  if (preset.headers) {
    out.headers = mergeHeaders(
      preset.headers,
      (existing?.headers as HeaderMap | undefined) ?? undefined,
    );
  }
  return out;
}

/**
 * Provider profiles that should appear in `/model`: explicitly configured
 * profiles, profiles with a stored credential, and presets whose key is in the
 * environment.
 */
export function availableProviderNames(
  config: Config,
  credentialsPath?: string,
): string[] {
  const names = new Set<string>();
  for (const [name, profile] of Object.entries(config.providers)) {
    if (profile && typeof profile === "object") names.add(name);
  }
  const creds = loadCredentials(credentialsPath);
  for (const name of Object.keys(creds.apiKeys)) {
    if (getPreset(name)) names.add(name);
  }
  for (const preset of allProviderPresets()) {
    if (preset.keyEnv && process.env[preset.keyEnv]) names.add(preset.id);
  }
  return [...names];
}

export function providerLabel(id: string): string {
  return getPreset(id)?.label ?? id;
}

/** Filter out models that clearly cannot be used for a chat/tool call. */
export function isLikelyChatModel(id: string): boolean {
  return !/embedding|embed-|whisper|tts|dall-e|moderation|imagen|veo|audio|realtime|transcribe/i.test(
    id,
  );
}

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("TIMEOUT")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Ask a configured provider for its models. Failures are returned as an empty
 * list so callers can fall back to the configured model.
 */
export async function listModelsForProvider(
  config: Config,
  profile: string,
  timeoutMs = MODEL_LIST_TIMEOUT_MS,
): Promise<string[]> {
  try {
    const adapter = createProvider(config, profile) as any;
    if (typeof adapter.listModels !== "function") return [];
    const models = (await withTimeout(
      adapter.listModels(),
      timeoutMs,
    )) as string[];
    return models.filter(
      (m) => typeof m === "string" && m && isLikelyChatModel(m),
    );
  } catch {
    return [];
  }
}

export interface KeyProbeResult {
  ok: boolean;
  /** Authentication was explicitly rejected (401/403). */
  invalid: boolean;
  models: string[];
  error?: string;
}

/**
 * Validate an API key before persisting it. Reaches the provider's model list
 * endpoint directly so auth failures are visible (the adapters intentionally
 * swallow list errors and fall back to the configured model).
 */
export async function probeApiKey(
  preset: ProviderPreset,
  apiKey: string,
  timeoutMs = 10000,
): Promise<KeyProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (preset.type === "gemini") {
      const base = (
        preset.baseUrl ?? "https://generativelanguage.googleapis.com"
      ).replace(/\/$/, "");
      const res = await fetch(
        `${base}/v1beta/models?key=${encodeURIComponent(apiKey)}`,
        { signal: controller.signal },
      );
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          invalid: true,
          models: [],
          error: `HTTP ${res.status}`,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          invalid: false,
          models: [],
          error: `HTTP ${res.status}`,
        };
      }
      const json = (await res.json()) as any;
      const models = (json.models ?? [])
        .map((m: any) => String(m.name ?? "").replace(/^models\//, ""))
        .filter((m: string) => m && isLikelyChatModel(m));
      return { ok: true, invalid: false, models };
    }

    const base = (preset.baseUrl ?? "").replace(/\/$/, "");
    const isAnthropic = preset.type === "anthropic";
    const apiRoot = isAnthropic
      ? base.endsWith("/v1")
        ? base
        : `${base}/v1`
      : base;
    const res = await fetch(`${apiRoot}/models`, {
      headers: isAnthropic
        ? mergeHeaders(
            { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
            preset.headers,
          )
        : mergeHeaders({ Authorization: `Bearer ${apiKey}` }, preset.headers),
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        invalid: true,
        models: [],
        error: `HTTP ${res.status}`,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        invalid: false,
        models: [],
        error: `HTTP ${res.status}`,
      };
    }
    const json = (await res.json()) as any;
    const data = json.data ?? json.models ?? [];
    const models = data
      .map((m: any) => String(m.id ?? m.name ?? ""))
      .filter((m: string) => m && isLikelyChatModel(m));
    return { ok: true, invalid: false, models };
  } catch (err) {
    return {
      ok: false,
      invalid: false,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
