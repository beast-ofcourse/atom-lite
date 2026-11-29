import type { ModelRequest } from "../types.js";

export interface VariantRequestOverlay {
  settings: {
    effort?: string;
    reasoning?: boolean;
    budget?: number;
  };
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export function variantOverlay(request: ModelRequest): VariantRequestOverlay {
  const settings = request.variant?.settings ?? {};
  const options = request.options ?? {};
  const legacy = request.variant === undefined;
  return {
    settings: {
      effort:
        typeof settings.reasoningEffort === "string"
          ? settings.reasoningEffort
          : legacy && typeof options.reasoning === "string"
            ? options.reasoning
            : legacy && typeof options.effort === "string"
              ? options.effort
              : undefined,
      reasoning:
        typeof settings.reasoning === "boolean"
          ? settings.reasoning
          : legacy && typeof options.reasoning === "boolean"
            ? options.reasoning
            : undefined,
      budget:
        typeof settings.reasoningBudget === "number"
          ? settings.reasoningBudget
          : undefined,
    },
    headers: request.variant?.headers ?? {},
    body: request.variant?.body ?? {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergeVariantBody(
  body: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...body };
  for (const [key, value] of Object.entries(overlay)) {
    const current = merged[key];
    merged[key] =
      isRecord(current) && isRecord(value)
        ? mergeVariantBody(current, value)
        : value;
  }
  return merged;
}
