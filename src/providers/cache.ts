/** The duration grammar shared by config validation and cache parsing. */
export const CACHE_TTL_PATTERN = /^\d+(?:ms|s|m|h|d)$/;

/** Parse a provider cache lifetime such as `5m`, `1h`, or `24h` into milliseconds. */
export function parseCacheTtlMs(ttl: string | undefined): number | undefined {
  if (!ttl) return undefined;
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(ttl.trim());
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
