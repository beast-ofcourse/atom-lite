import type { Model, ProviderMap, ReasoningOption } from "@opencode-ai/models";
import { createRequire } from "node:module";
import type { ModelInfo, ModelVariant, ThinkingLevelMap } from "../types.js";
import {
  contextWindowFromModelEntry,
  knownContextWindow,
} from "./context-window.js";
import seed from "./model-catalog.seed.json" with { type: "json" };

export const DEFAULT_VARIANT_ID = "default";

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
let bundled: ProviderMap | undefined;

function bundledProviders(): ProviderMap {
  bundled ??= (
    requireFromHere("@opencode-ai/models/snapshot") as {
      providers: ProviderMap;
    }
  ).providers;
  return bundled;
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

export function catalogLookup(
  provider: string,
  model: string,
): CatalogEntry | undefined {
  return (
    legacyLookup(overlay, provider, model) ??
    fromSdkCatalog(remoteProviders, provider, model) ??
    fromSdkCatalog(bundledProviders(), provider, model) ??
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
    : fromThinkingLevelMap(thinkingLevelMap);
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
  override?: Partial<CatalogEntry>;
  liveMetadata?: unknown;
}

export function resolveModelCapabilities(
  provider: string,
  model: string,
  options: ResolveOptions = {},
): ModelInfo {
  const catalog = catalogLookup(provider, model);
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
      : (catalog?.reasoning ?? false);
  const reasoningOptions =
    override?.reasoningOptions ?? catalog?.reasoningOptions;
  return {
    id: model,
    contextWindow,
    maxTokens,
    reasoning,
    thinkingLevelMap: override?.thinkingLevelMap ?? catalog?.thinkingLevelMap,
    variants: deriveVariants(
      reasoning,
      reasoningOptions,
      maxTokens,
      override?.thinkingLevelMap ?? catalog?.thinkingLevelMap,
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
    thinkingLevelMap: reasoning
      ? {
          off: null,
          minimal: null,
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: null,
          max: null,
        }
      : undefined,
  };
}
