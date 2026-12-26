import type { Model, ProviderMap, ReasoningOption } from "@opencode-ai/models";
import { createRequire } from "node:module";
import type { ModelPricing } from "../usage/pricing.js";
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
  /** USD per million tokens, when the exact provider publishes rates. */
  pricing?: ModelPricing;
}

const SEED: Record<string, CatalogEntry[]> = seed as Record<
  string,
  CatalogEntry[]
>;

let overlay: Record<string, CatalogEntry[]> = {};
let remoteProviders: ProviderMap | undefined;

type BundledProviderModel = readonly [
  number, // context window
  number, // max output tokens
  number, // reasoning (0/1)
  number, // vision (-1/0/1)
  number, // reasoning_options index (-1 when absent)
  number, // canonical id index (-1 when absent)
];

type BundledCanonicalModel = readonly [
  number, // reasoning (0/1)
  number, // context window
  number, // max output tokens
  number, // vision (-1/0/1)
];

interface BundledCatalogData {
  options: ReasoningOption[][];
  canonicalIds: string[];
  providers: Record<string, Record<string, BundledProviderModel>>;
  canonical: Record<string, BundledCanonicalModel>;
}

interface BundledCanonical {
  reasoning: boolean;
  context?: number;
  output?: number;
  supportsVision?: boolean;
}

// The full upstream catalog is ~8.5 MB of JSON. The generated compact data is
// loaded on first lookup; the small id index lets unknown models skip even that.
const requireFromHere = createRequire(import.meta.url);
let bundledModelIds: string[] | undefined;
let bundledDataCache: BundledCatalogData | undefined;

function bundledIds(): string[] {
  return (bundledModelIds ??= requireFromHere(
    "./model-catalog.index.json",
  ) as string[]);
}

function bundledData(): BundledCatalogData {
  return (bundledDataCache ??= requireFromHere(
    "./model-catalog.data.json",
  ) as BundledCatalogData);
}

function bundledMayMatch(model: string): boolean {
  return bundledDataCache !== undefined || bundledIds().includes(model);
}

function visionFromCode(code: number): boolean | undefined {
  return code < 0 ? undefined : code === 1;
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

export function getRemoteProviders(): ProviderMap | undefined {
  return remoteProviders;
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function nonNegativeRate(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function pricingFromCost(cost: Model["cost"]): ModelPricing | undefined {
  if (!cost) return undefined;
  const input = nonNegativeRate(cost.input);
  const output = nonNegativeRate(cost.output);
  const cacheRead = nonNegativeRate(cost.cache_read);
  const cacheWrite = nonNegativeRate(cost.cache_write);
  if (input === undefined && output === undefined) return undefined;
  const pricing: ModelPricing = {};
  if (input !== undefined) pricing.input = input;
  if (output !== undefined) pricing.output = output;
  if (cacheRead !== undefined) pricing.cacheRead = cacheRead;
  if (cacheWrite !== undefined) pricing.cacheWrite = cacheWrite;
  return pricing;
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
  const pricing = pricingFromCost(model.cost);
  return {
    id: model.id,
    contextWindow: positive(model.limit?.context),
    maxTokens: positive(model.limit?.output),
    reasoning: model.reasoning === true,
    reasoningOptions: model.reasoning_options,
    supportsVision: supportsVisionFromModelEntry(model),
    ...(pricing ? { pricing } : {}),
  };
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

interface CatalogCandidate {
  context?: number;
  output?: number;
  reasoning: boolean;
  reasoningOptions?: ReasoningOption[];
  canonicalModelId?: string;
  supportsVision?: boolean;
}

function maxPositiveCandidate(
  candidates: readonly CatalogCandidate[],
  pick: (candidate: CatalogCandidate) => number | undefined,
): number | undefined {
  let best: number | undefined;
  for (const candidate of candidates) {
    const value = positive(pick(candidate));
    if (value !== undefined && (best === undefined || value > best)) {
      best = value;
    }
  }
  return best;
}

/**
 * Custom profiles (an openai-compatible proxy, say) have no catalog provider
 * of their own, so direct provider lookup misses even for a model the catalog
 * knows. Resellers repeat the same model id with the same capabilities, so
 * match the id across providers: the canonical record supplies the model's own
 * reasoning and limits, and any reseller that publishes reasoning options
 * supplies them.
 */
function resolveAnyProvider(
  model: string,
  candidates: CatalogCandidate[],
  canonicalLookup: (id: string) => BundledCanonical | undefined,
): CatalogEntry | undefined {
  if (candidates.length === 0) return undefined;
  const canonical = candidates.reduce<BundledCanonical | undefined>(
    (found, candidate) => {
      if (found || !candidate.canonicalModelId) return found;
      return canonicalLookup(candidate.canonicalModelId);
    },
    undefined,
  );
  const reasoning = canonical
    ? canonical.reasoning
    : candidates.some((candidate) => candidate.reasoning);
  const candidateVision = candidates.map(
    (candidate) => candidate.supportsVision,
  );
  const supportsVision =
    (canonical ? canonical.supportsVision : undefined) ??
    (candidateVision.includes(true)
      ? true
      : candidateVision.includes(false)
        ? false
        : undefined);
  return {
    id: model,
    contextWindow:
      positive(canonical?.context) ??
      maxPositiveCandidate(candidates, (candidate) => candidate.context),
    maxTokens:
      positive(canonical?.output) ??
      maxPositiveCandidate(candidates, (candidate) => candidate.output),
    reasoning,
    reasoningOptions: reasoning
      ? candidates.find(
          (candidate) => (candidate.reasoningOptions?.length ?? 0) > 0,
        )?.reasoningOptions
      : undefined,
    supportsVision,
  };
}

function fromAnyProvider(
  providers: ProviderMap | undefined,
  model: string,
): CatalogEntry | undefined {
  if (!providers) return undefined;
  const candidates: CatalogCandidate[] = [];
  for (const providerId of Object.keys(providers).sort()) {
    const entry = providers[providerId]?.models?.[model];
    if (!entry) continue;
    candidates.push({
      context: entry.limit?.context,
      output: entry.limit?.output,
      reasoning: entry.reasoning === true,
      reasoningOptions: entry.reasoning_options,
      canonicalModelId: entry.canonical_model_id,
      supportsVision: supportsVisionFromModelEntry(entry),
    });
  }
  return resolveAnyProvider(model, candidates, bundledCanonical);
}

function bundledCanonical(id: string): BundledCanonical | undefined {
  const tuple = bundledData().canonical[id];
  if (!tuple) return undefined;
  return {
    reasoning: tuple[0] === 1,
    context: tuple[1],
    output: tuple[2],
    supportsVision: visionFromCode(tuple[3]),
  };
}

function bundledModelEntry(
  provider: string,
  model: string,
): CatalogEntry | undefined {
  const data = bundledData();
  const tuple = data.providers[catalogProviderId(provider)]?.[model];
  if (!tuple) return undefined;
  return {
    id: model,
    contextWindow: positive(tuple[0]),
    maxTokens: positive(tuple[1]),
    reasoning: tuple[2] === 1,
    reasoningOptions: tuple[4] >= 0 ? data.options[tuple[4]] : undefined,
    supportsVision: visionFromCode(tuple[3]),
  };
}

function bundledAnyProvider(model: string): CatalogEntry | undefined {
  const data = bundledData();
  const candidates: CatalogCandidate[] = [];
  for (const providerId of Object.keys(data.providers)) {
    const tuple = data.providers[providerId]?.[model];
    if (!tuple) continue;
    candidates.push({
      context: tuple[0],
      output: tuple[1],
      reasoning: tuple[2] === 1,
      reasoningOptions: tuple[4] >= 0 ? data.options[tuple[4]] : undefined,
      canonicalModelId: tuple[5] >= 0 ? data.canonicalIds[tuple[5]] : undefined,
      supportsVision: visionFromCode(tuple[3]),
    });
  }
  return resolveAnyProvider(model, candidates, bundledCanonical);
}

export function catalogLookup(
  provider: string,
  model: string,
): CatalogEntry | undefined {
  const overlayHit = legacyLookup(overlay, provider, model);
  if (overlayHit) return overlayHit;
  const remoteProvider = fromSdkCatalog(remoteProviders, provider, model);
  if (remoteProvider) return remoteProvider;
  if (bundledMayMatch(model)) {
    const bundledProvider = bundledModelEntry(provider, model);
    if (bundledProvider) return bundledProvider;
  }
  const remoteAny = fromAnyProvider(remoteProviders, model);
  if (remoteAny) return remoteAny;
  if (bundledMayMatch(model)) {
    const bundledAny = bundledAnyProvider(model);
    if (bundledAny) return bundledAny;
  }
  return legacyLookup(SEED, provider, model);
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
  defaultEffort?: string,
): ModelVariant[] {
  if (!reasoning) return [];
  const declarations = options?.length
    ? options
    : fromThinkingLevelMap(thinkingLevelMap ?? DEFAULT_THINKING_LEVEL_MAP);
  if (declarations.length === 0) return [];
  const variants: ModelVariant[] = [
    defaultEffort
      ? { id: DEFAULT_VARIANT_ID, settings: { reasoningEffort: defaultEffort } }
      : { id: DEFAULT_VARIANT_ID },
  ];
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
    defaultEffort?: string;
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
      preset?.defaultEffort,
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
