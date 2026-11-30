import { formatTokenCount } from "../providers/context-window.js";
import {
  clampVariantId,
  DEFAULT_VARIANT_ID,
} from "../providers/model-catalog.js";
import type { ModelInfo } from "../types.js";

export function variantIds(model: ModelInfo | undefined): string[] {
  return (model?.variants ?? []).map((variant) => variant.id);
}

export function clampVariant(
  model: ModelInfo | undefined,
  requested: string,
): string | undefined {
  return clampVariantId(variantIds(model), requested);
}

export function nextVariant(
  model: ModelInfo | undefined,
  current: string,
): string | undefined {
  const ids = variantIds(model);
  if (ids.length === 0) return undefined;
  const index = ids.indexOf(current);
  return ids[(index + 1) % ids.length];
}

export function rejectVariantChange(
  isTurnActive: () => boolean,
  report: (message: string) => void,
): boolean {
  if (!isTurnActive()) return false;
  report("cannot change variants while a turn is running");
  return true;
}

export function variantStatus(
  model: ModelInfo | undefined,
  selected: string,
): string | undefined {
  if (variantIds(model).length === 0) return undefined;
  return `variant: ${clampVariant(model, selected) ?? DEFAULT_VARIANT_ID}`;
}

export function modelFacts(model: ModelInfo | undefined): string {
  const window = model?.contextWindow;
  const context =
    typeof window === "number" && window > 0 ? formatTokenCount(window) : "?";
  return `${context} · ${model?.reasoning ? "reasoning" : "no reasoning"}`;
}
