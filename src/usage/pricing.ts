import type { TokenUsage } from "../types.js";
import { catalogLookup } from "../providers/model-catalog.js";
import overrides from "./pricing-overrides.json" with { type: "json" };

/** Explicit price for a model, in USD per one million tokens. */
export interface ModelPricing {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export type PricingMap = Record<string, ModelPricing>;

export type PricingSource = "config" | "curated" | "models.dev";

export interface ResolvedPricing {
  pricing: ModelPricing;
  source: PricingSource;
}

interface PricingOverride {
  prefixes: string[];
  pricing: ModelPricing;
}

interface PricingOverridesFile {
  providers: Record<string, PricingOverride[]>;
}

const OVERRIDES = overrides as PricingOverridesFile;

const PER_MILLION = 1_000_000;

/**
 * Cost of a call and the counterfactual cost with no cache reuse. Missing
 * rates are treated as zero; absent pricing yields no monetary fields at all.
 * A positive provider-reported bill wins over the table.
 */
export function computeUsageCost(
  pricing: ModelPricing | undefined,
  usage: TokenUsage,
): { costUsd: number; costIfNoCacheUsd: number } | undefined {
  const priced = pricing && !isZeroPricing(pricing) ? pricing : undefined;
  const providerCost =
    typeof usage.cost === "number" &&
    Number.isFinite(usage.cost) &&
    usage.cost > 0
      ? usage.cost
      : undefined;
  if (!priced && providerCost === undefined) return undefined;
  const inputRate = (priced?.input ?? 0) / PER_MILLION;
  const outputRate = (priced?.output ?? 0) / PER_MILLION;
  const readRate = (priced?.cacheRead ?? priced?.input ?? 0) / PER_MILLION;
  const writeRate = (priced?.cacheWrite ?? priced?.input ?? 0) / PER_MILLION;
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cachedRead = usage.cacheRead ?? 0;
  const cachedWrite = usage.cacheWrite ?? 0;
  const tableCost = priced
    ? input * inputRate +
      output * outputRate +
      cachedRead * readRate +
      cachedWrite * writeRate
    : undefined;
  const counterfactual = priced
    ? (input + cachedRead + cachedWrite) * inputRate + output * outputRate
    : undefined;
  return {
    costUsd: providerCost ?? tableCost ?? 0,
    costIfNoCacheUsd: counterfactual ?? providerCost ?? 0,
  };
}

function isZeroPricing(pricing: ModelPricing): boolean {
  return (
    (pricing.input ?? 0) === 0 &&
    (pricing.output ?? 0) === 0 &&
    (pricing.cacheRead ?? 0) === 0 &&
    (pricing.cacheWrite ?? 0) === 0
  );
}

function curatedPricing(
  provider: string,
  model: string,
): ModelPricing | undefined {
  const rows = OVERRIDES.providers[provider.toLowerCase()];
  if (!rows) return undefined;
  const id = model.toLowerCase();
  for (const row of rows) {
    if (row.prefixes.some((prefix) => id.startsWith(prefix.toLowerCase()))) {
      return row.pricing;
    }
  }
  return undefined;
}

function configuredPricing(
  userPrices: PricingMap | undefined,
  provider: string,
  model: string,
): ModelPricing | undefined {
  if (!userPrices) return undefined;
  const scoped = provider ? userPrices[`${provider}/${model}`] : undefined;
  if (scoped) return scoped;
  return userPrices[model];
}

/**
 * Rates for one provider/model, highest-confidence source first: the user's
 * explicit config, then the curated table checked against provider pricing
 * pages, then the models.dev catalog entry for that exact provider. A model
 * never borrows rates from another provider.
 */
export function resolveModelPricing(
  provider: string,
  model: string,
  options: { userPrices?: PricingMap } = {},
): ResolvedPricing | undefined {
  const configured = configuredPricing(options.userPrices, provider, model);
  if (configured) return { pricing: configured, source: "config" };
  const curated = curatedPricing(provider, model);
  if (curated) return { pricing: curated, source: "curated" };
  const catalog = catalogLookup(provider, model)?.pricing;
  if (catalog) return { pricing: catalog, source: "models.dev" };
  return undefined;
}

/** Cost of one call using the resolved pricing precedence. */
export function costForUsage(
  provider: string | undefined,
  model: string,
  usage: TokenUsage,
  options: { userPrices?: PricingMap } = {},
): number | undefined {
  const resolved = resolveModelPricing(provider ?? "", model, options);
  return computeUsageCost(resolved?.pricing, usage)?.costUsd;
}
