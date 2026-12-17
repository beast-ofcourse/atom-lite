import type {
  Model,
  ModelMetadata,
  ModelMetadataMap,
  ProviderMap,
  ReasoningOption,
} from "@opencode-ai/models";
import { createRequire } from "node:module";
import type { ModelInfo, ModelVariant, ThinkingLevelMap } from "../types.js";
import {
  contextWindowFromModelEntry,
  knownContextWindow,
  knownVisionModel,
  supportsVisionFromModelEntry,
} from "./context-window.js";
import seed from "./model-catalog.seed.json" with { type: "json" };

export const DEFAULT_VARIANT_ID = "default";

const DEFAULT_THINKING_LEVEL_MAP: ThinkingLevelMap = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: null,
  max: null,
};

export function clampVariantId(
  ids: readonly string[] | undefined,
  requested: string,
): string | undefined {
  if (!ids) return requested;
  if (ids.includes(requested)) return requested;
  if (ids.includes(DEFAULT_VARIANT_ID)) return DEFAULT_VARIANT_ID;
  return ids[0];
}

export interface CatalogEntry {
  id: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning: boolean;
  reasoningOptions?: ReasoningOption[];
  thinkingLevelMap?: ThinkingLevelMap;
  supportsVision?: boolean;
}

const SEED: Record<string, CatalogEntry[]> = seed as Record<
  string,
  CatalogEntry[]
>;

let overlay: Record<string, CatalogEntry[]> = {};
let remoteProviders: ProviderMap | undefined;

// The bundled snapshot is a large generated catalog. Parse it on the first
// lookup that needs it instead of on import, so a boot that never resolves a
// model from the snapshot does not pay for it.
const requireFromHere = createRequire(import.meta.url);
let bundled: { providers: ProviderMap; models: ModelMetadataMap } | undefined;

function bundledSnapshot(): {
  providers: ProviderMap;
  models: ModelMetadataMap;
} {
  bundled ??= requireFromHere("@opencode-ai/models/snapshot") as {
    providers: ProviderMap;
    models: ModelMetadataMap;
  };
  return bundled;
}

function bundledProviders(): ProviderMap {
  return bundledSnapshot().providers;
}

export function setRemoteOverlay(
  entries: Record<string, CatalogEntry[]>,
): void {
  overlay = entries ?? {};
}

export function clearRemoteOverlay(): void {
  overlay = {};
}

export function setRemoteCatalog(providers: ProviderMap | undefined): void {
  remoteProviders = providers ?? undefined;
}

export function clearRemoteCatalog(): void {
  remoteProviders = undefined;
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function catalogProviderId(provider: string): string {
  const id = provider.toLowerCase();
  if (id === "openai-compatible") return "openai";
  if (id === "gemini") return "google";
  return id;
}

function legacyLookup(
  entries: Record<string, CatalogEntry[]>,
  provider: string,
  model: string,
): CatalogEntry | undefined {
  const candidates = entries[provider] ?? entries[provider.toLowerCase()];
  if (!candidates) return undefined;
  const exact = candidates.find((entry) => entry.id === model);
  if (exact) return exact;
  return candidates.find((entry) =>
    model.toLowerCase().startsWith(entry.id.toLowerCase()),
  );
}

function fromSdkModel(model: Model): CatalogEntry {
  return {
    id: model.id,
    contextWindow: positive(model.limit?.context),
    maxTokens: positive(model.limit?.output),
    reasoning: model.reasoning === true,
    reasoningOptions: model.reasoning_options,
    supportsVision: visionFromMetadata(model),
  };
}

/**
 * Media input support from models.dev metadata. The read tool ingests images
 * and PDFs, so either modality counts as vision; a published modality list is
 * authoritative, and the attachment flag only fills in when it is absent.
 */
function visionFromMetadata(entry: {
  attachment?: boolean;
  modalities?: { input?: readonly string[] };
}): boolean | undefined {
  const input = entry.modalities?.input;
  if (Array.isArray(input) && input.length > 0) {
    return input.some((modality) => modality === "image" || modality === "pdf");
  }
  if (typeof entry.attachment === "boolean") return entry.attachment;
  return undefined;
}

function fromSdkCatalog(
  providers: ProviderMap | undefined,
  provider: string,
  model: string,
): CatalogEntry | undefined {
  if (!providers) return undefined;
  const sdkModel = providers[catalogProviderId(provider)]?.models[model];
  return sdkModel ? fromSdkModel(sdkModel) : undefined;
}

/**
 * Custom profiles (an openai-compatible proxy, say) have no catalog provider
 * of their own, so `fromSdkCatalog` misses even for a model the catalog knows.
 * Resellers repeat the same model id with the same capabilities, so match the
 * id across providers: the canonical record supplies the model's own reasoning
 * and limits, and any reseller that publishes reasoning options supplies them.
 */
function fromAnyProvider(
  providers: ProviderMap | undefined,
  model: string,
): CatalogEntry | undefined {
  if (!providers) return undefined;
  const candidates: Model[] = [];
  for (const providerId of Object.keys(providers).sort()) {
    const entry = providers[providerId]?.models?.[model];
    if (entry) candidates.push(entry);
  }
  if (candidates.length === 0) return undefined;
  const canonical = candidates.reduce<ModelMetadata | undefined>(
    (found, entry) => {
      if (found || !entry.canonical_model_id) return found;
      return bundledSnapshot().models[entry.canonical_model_id];
    },
    undefined,
  );
  const canonicalReasoning =
    typeof canonical?.reasoning === "boolean" ? canonical.reasoning : undefined;
  const reasoning =
    canonicalReasoning ?? candidates.some((entry) => entry.reasoning === true);
  const supportsVision = candidates.reduce<boolean | undefined>(
    (found, entry) => found ?? visionFromMetadata(entry),
    canonical ? visionFromMetadata(canonical) : undefined,
  );
  return {
    id: model,
    contextWindow:
      positive(canonical?.limit?.context) ??
      maxPositive(candidates, (entry) => entry.limit?.context),
    maxTokens:
      positive(canonical?.limit?.output) ??
      maxPositive(candidates, (entry) => entry.limit?.output),
    reasoning,
    reasoningOptions: reasoning
      ? candidates.find((entry) => entry.reasoning_options?.length)
          ?.reasoning_options
      : undefined,
    supportsVision,
  };
}

function maxPositive(
  entries: readonly Model[],
  value: (entry: Model) => unknown,
): number | undefined {
  let best: number | undefined;
  for (const entry of entries) {
    const candidate = positive(value(entry));
    if (candidate !== undefined && (best === undefined || candidate > best)) {
      best = candidate;
    }
  }
  return best;
}

export function catalogLookup(
  provider: string,
  model: string,
): CatalogEntry | undefined {
  return (
    legacyLookup(overlay, provider, model) ??
    fromSdkCatalog(remoteProviders, provider, model) ??
    fromSdkCatalog(bundledProviders(), provider, model) ??
    fromAnyProvider(remoteProviders, model) ??
    fromAnyProvider(bundledProviders(), model) ??
    legacyLookup(SEED, provider, model)
  );
}

function fromThinkingLevelMap(map?: ThinkingLevelMap): ReasoningOption[] {
  if (!map) return [];
  const effects = (
    ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const
  ).filter((level) => {
    const setting = map[level === "none" ? "off" : level];
    return setting !== null && setting !== undefined;
  });
  return effects.length > 0 ? [{ type: "effort", values: [...effects] }] : [];
}

function toggleEffort(options: ReasoningOption[]): string {
  const effort = options.find((option) => option.type === "effort");
  const published = effort?.values?.find(
    (value) =>
      value !== null && value !== DEFAULT_VARIANT_ID && value !== "none",
  );
  return published ?? "low";
}

export function deriveVariants(
  reasoning: boolean | undefined,
  options: ReasoningOption[] | undefined,
  outputLimit?: number,
  thinkingLevelMap?: ThinkingLevelMap,
): ModelVariant[] {
  if (!reasoning) return [];
  const declarations = options?.length
    ? options
    : fromThinkingLevelMap(thinkingLevelMap ?? DEFAULT_THINKING_LEVEL_MAP);
  if (declarations.length === 0) return [];
  const variants: ModelVariant[] = [{ id: DEFAULT_VARIANT_ID }];
  const seen = new Set(variants.map((variant) => variant.id));
  const add = (id: string, settings?: Record<string, unknown>): void => {
    if (seen.has(id)) return;
    seen.add(id);
    variants.push(settings ? { id, settings } : { id });
  };

  for (const option of declarations) {
    if (option.type === "toggle") {
      add("none", { reasoning: false });
      add("thinking", {
        reasoning: true,
        reasoningEffort: toggleEffort(declarations),
      });
    } else if (option.type === "effort") {
      for (const value of option.values ?? []) {
        if (value !== null && value !== DEFAULT_VARIANT_ID)
          add(value, { reasoningEffort: value });
      }
      if (option.values?.includes(null)) add("none", { reasoning: false });
    } else {
      const ceiling = positive(outputLimit);
      const maximum = Math.min(
        option.max ?? Infinity,
        ceiling === undefined ? Infinity : ceiling - 1,
      );
      if (!Number.isFinite(maximum) || maximum <= 0) continue;
      const minimum = Math.max(0, option.min ?? 0);
      const high = Math.min(
        Math.max(minimum, Math.floor((maximum + 1) / 2)),
        maximum,
      );
      add("high", { reasoningBudget: high });
      add("max", { reasoningBudget: maximum });
    }
  }
  return variants;
}

export interface ResolveOptions {
  profileContextWindow?: number;
  /** Provider-level `supportsVision`; an explicit user setting. */
  profileSupportsVision?: boolean;
  /** Preset-declared fallback used only when the model catalog has no entry. */
  presetDefaults?: {
    reasoning?: boolean;
    reasoningOptions?: ReasoningOption[];
    thinkingLevelMap?: ThinkingLevelMap;
  };
  override?: Partial<CatalogEntry>;
  liveMetadata?: unknown;
}

export function resolveModelCapabilities(
  provider: string,
  model: string,
  options: ResolveOptions = {},
): ModelInfo {
  const catalog = catalogLookup(provider, model);
  const preset = options.presetDefaults;
  const override = options.override;
  const liveWindow =
    typeof options.liveMetadata === "number"
      ? positive(options.liveMetadata)
      : contextWindowFromModelEntry(options.liveMetadata);
  const contextWindow =
    positive(override?.contextWindow) ??
    positive(options.profileContextWindow) ??
    liveWindow ??
    positive(catalog?.contextWindow) ??
    knownContextWindow(model);
  const maxTokens =
    positive(override?.maxTokens) ?? positive(catalog?.maxTokens);
  const reasoning =
    typeof override?.reasoning === "boolean"
      ? override.reasoning
      : (catalog?.reasoning ?? preset?.reasoning ?? false);
  const reasoningOptions =
    override?.reasoningOptions ??
    catalog?.reasoningOptions ??
    preset?.reasoningOptions;
  const thinkingLevelMap =
    override?.thinkingLevelMap ??
    catalog?.thinkingLevelMap ??
    preset?.thinkingLevelMap;
  return {
    id: model,
    contextWindow,
    maxTokens,
    reasoning,
    thinkingLevelMap,
    supportsVision:
      typeof override?.supportsVision === "boolean"
        ? override.supportsVision
        : typeof options.profileSupportsVision === "boolean"
          ? options.profileSupportsVision
          : (supportsVisionFromModelEntry(options.liveMetadata) ??
            catalog?.supportsVision ??
            knownVisionModel(model)),
    variants: deriveVariants(
      reasoning,
      reasoningOptions,
      maxTokens,
      thinkingLevelMap,
    ),
  };
}

// Upstream metadata mapping (used by the generator and tests).
export interface UpstreamModel {
  id: string;
  context_length?: number;
  context_window?: number;
  max_tokens?: number;
  max_output_tokens?: number;
  reasoning?: boolean;
  supports_reasoning?: boolean;
  capabilities?: { reasoning?: boolean };
}

export function mapUpstreamModel(
  provider: string,
  upstream: UpstreamModel,
): CatalogEntry {
  const contextWindow =
    typeof upstream.context_length === "number" && upstream.context_length > 0
      ? upstream.context_length
      : typeof upstream.context_window === "number" &&
          upstream.context_window > 0
        ? upstream.context_window
        : undefined;
  const maxTokens =
    typeof upstream.max_tokens === "number" && upstream.max_tokens > 0
      ? upstream.max_tokens
      : typeof upstream.max_output_tokens === "number" &&
          upstream.max_output_tokens > 0
        ? upstream.max_output_tokens
        : undefined;
  const reasoning =
    upstream.reasoning === true ||
    upstream.supports_reasoning === true ||
    upstream.capabilities?.reasoning === true;
  return {
    id: upstream.id,
    contextWindow,
    maxTokens,
    reasoning,
    thinkingLevelMap: reasoning ? DEFAULT_THINKING_LEVEL_MAP : undefined,
  };
}
