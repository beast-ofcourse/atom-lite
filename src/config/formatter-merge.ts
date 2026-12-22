function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeEntry(base: unknown, layer: unknown): unknown {
  if (!isRecord(base) || !isRecord(layer)) return layer;
  const out: Record<string, unknown> = { ...base };
  if (layer.disabled !== undefined) out.disabled = layer.disabled;
  if (layer.command !== undefined) out.command = layer.command;
  if (layer.extensions !== undefined) out.extensions = layer.extensions;
  if (layer.environment !== undefined) {
    out.environment = isRecord(layer.environment)
      ? {
          ...(isRecord(base.environment) ? base.environment : {}),
          ...layer.environment,
        }
      : layer.environment;
  }
  return out;
}

export function mergeFormatterConfig(base: unknown, layer: unknown): unknown {
  if (layer === undefined) return base;
  if (typeof layer === "boolean") return layer;
  if (!isRecord(layer)) return layer;
  if (!isRecord(base)) return layer;
  const merged: Record<string, unknown> = { ...base };
  for (const [name, entry] of Object.entries(layer)) {
    merged[name] = name in merged ? mergeEntry(merged[name], entry) : entry;
  }
  return merged;
}
