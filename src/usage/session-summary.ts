import { providerLabel } from "../providers/catalog.js";
import type {
  ProviderUsageLimit,
  ProviderUsageState,
} from "../providers/quota.js";
import { markdownTable } from "../markdown-table.js";

const NO_RATE = "-";
const PERCENT = 100;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 24 * SECONDS_PER_HOUR;
const SECONDS_PER_WEEK = 7 * SECONDS_PER_DAY;

export interface SessionUsageEvent {
  type?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
  model?: string;
  provider?: string;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  hitRate?: number;
  cost?: number;
}

export interface UsageModelRow {
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  hitRate?: number;
  cost?: number;
}

export interface ProviderUsageSection {
  provider: string;
  rows: UsageModelRow[];
}

export interface SessionUsageSummary {
  total: UsageTotals;
  providers: ProviderUsageSection[];
}

export interface BuildSummaryOptions {
  currentProvider?: string;
  currentModel?: string;
  includeProvider?: string;
}

/**
 * Share of prompt tokens served from cache. Cache writes count as misses:
 * they cost more than uncached input, so counting them as hits would flatter
 * the rate.
 */
export function cacheHitRate(
  input: number,
  cacheWrite: number,
  cacheRead: number,
): number | undefined {
  const prompt = input + cacheWrite + cacheRead;
  return prompt > 0 ? (cacheRead / prompt) * PERCENT : undefined;
}

interface MutableTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  hasCost: boolean;
}

function emptyTotals(): MutableTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    hasCost: false,
  };
}

function addUsage(totals: MutableTotals, event: SessionUsageEvent): void {
  totals.input += event.input ?? 0;
  totals.output += event.output ?? 0;
  totals.cacheRead += event.cacheRead ?? 0;
  totals.cacheWrite += event.cacheWrite ?? 0;
  if (typeof event.cost === "number" && Number.isFinite(event.cost)) {
    totals.cost += event.cost;
    totals.hasCost = true;
  }
}

function finishTotals(totals: MutableTotals): UsageTotals {
  const total =
    totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
  const hitRate = cacheHitRate(
    totals.input,
    totals.cacheWrite,
    totals.cacheRead,
  );
  return {
    input: totals.input,
    output: totals.output,
    cacheRead: totals.cacheRead,
    cacheWrite: totals.cacheWrite,
    total,
    ...(hitRate !== undefined ? { hitRate } : {}),
    ...(totals.hasCost ? { cost: totals.cost } : {}),
  };
}

function hasTokens(event: SessionUsageEvent): boolean {
  return (
    (event.input ?? 0) > 0 ||
    (event.output ?? 0) > 0 ||
    (event.cacheRead ?? 0) > 0 ||
    (event.cacheWrite ?? 0) > 0
  );
}

/**
 * Build the session-wide token/cost total and per-provider/model rows from the
 * persisted `usage` events. Costs are read as recorded at turn time, never
 * re-priced.
 */
export function buildSessionUsageSummary(
  events: readonly SessionUsageEvent[],
  options: BuildSummaryOptions = {},
): SessionUsageSummary {
  const total = emptyTotals();
  const byProvider = new Map<
    string,
    { totals: MutableTotals; rows: Map<string, MutableTotals> }
  >();
  const providerEntry = (provider: string) => {
    let entry = byProvider.get(provider);
    if (!entry) {
      entry = { totals: emptyTotals(), rows: new Map() };
      byProvider.set(provider, entry);
    }
    return entry;
  };

  for (const event of events) {
    if (event?.type !== "usage" || !hasTokens(event)) continue;
    const provider = event.provider ?? options.currentProvider ?? "unknown";
    const model = event.model ?? options.currentModel ?? "default";
    addUsage(total, event);
    const entry = providerEntry(provider);
    addUsage(entry.totals, event);
    let row = entry.rows.get(model);
    if (!row) {
      row = emptyTotals();
      entry.rows.set(model, row);
    }
    addUsage(row, event);
  }

  const include = options.includeProvider ?? options.currentProvider;
  if (include && !byProvider.has(include)) providerEntry(include);

  const providers: ProviderUsageSection[] = [...byProvider.entries()]
    .map(([provider, entry]) => ({
      provider,
      rows: [...entry.rows.entries()]
        .map(([model, row]) => ({
          provider,
          model,
          ...finishTotals(row),
        }))
        .sort((a, b) => b.total - a.total || a.model.localeCompare(b.model)),
    }))
    .sort((a, b) =>
      providerLabel(a.provider).localeCompare(providerLabel(b.provider)),
    );

  return { total: finishTotals(total), providers };
}

export function formatUsageTokens(value: number): string {
  if (value < 1_000) return String(value);
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(1)}m`;
}

function formatHit(rate: number | undefined): string {
  return rate === undefined ? NO_RATE : `${rate.toFixed(1)}%`;
}

function formatReset(epochMs: number, now: number): string {
  const secs = Math.floor(epochMs / 1000);
  const delta = secs - Math.floor(now / 1000);
  if (delta >= 1 && delta < SECONDS_PER_DAY) {
    const hours = Math.floor(delta / SECONDS_PER_HOUR);
    const minutes = Math.floor((delta % SECONDS_PER_HOUR) / 60);
    return hours > 0 ? `in ${hours} hr ${minutes} min` : `in ${minutes} min`;
  }
  const date = new Date(epochMs);
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes(),
  ).padStart(2, "0")}`;
  if (delta >= 1 && delta < SECONDS_PER_WEEK) {
    return `${date.toLocaleDateString("en-US", { weekday: "short" })} ${clock}`;
  }
  return `${date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  })}, ${clock}`;
}

function totalsTable(total: UsageTotals): string {
  return markdownTable(
    ["In", "Out", "Cache read", "Cache write", "Hit", "Total", "Cost"],
    [
      [
        formatUsageTokens(total.input),
        formatUsageTokens(total.output),
        formatUsageTokens(total.cacheRead),
        formatUsageTokens(total.cacheWrite),
        formatHit(total.hitRate),
        formatUsageTokens(total.total),
        total.cost === undefined ? "-" : `$${total.cost.toFixed(3)}`,
      ],
    ],
    ["right", "right", "right", "right", "right", "right", "right"],
  );
}

function modelTable(rows: readonly UsageModelRow[]): string {
  return markdownTable(
    ["Model", "In", "Out", "Cache", "Hit", "Total", "Cost"],
    rows.map((row) => [
      row.model,
      formatUsageTokens(row.input),
      formatUsageTokens(row.output),
      formatUsageTokens(row.cacheRead),
      formatHit(row.hitRate),
      formatUsageTokens(row.total),
      row.cost === undefined ? "-" : row.cost.toFixed(3),
    ]),
    ["left", "right", "right", "right", "right", "right", "right"],
  );
}

function limitValue(limit: ProviderUsageLimit, now: number): string {
  const parts: string[] = [];
  if (limit.percentage !== undefined) parts.push(`${limit.percentage}% used`);
  if (limit.detail !== undefined) parts.push(limit.detail);
  if (limit.resetAt !== undefined)
    parts.push(`Resets ${formatReset(limit.resetAt, now)}`);
  return parts.join(" · ");
}

function quotaRows(state: ProviderUsageState, now: number): [string, string][] {
  if (state.status === "loading") return [["Status", "loading…"]];
  if (state.status === "unsupported") return [["Status", "no usage endpoint"]];
  if (state.status === "error") return [["Status", state.message]];
  const rows: [string, string][] = [];
  if (state.usage.plan) rows.push(["Plan", state.usage.plan]);
  for (const limit of state.usage.limits) {
    rows.push([limit.label, limitValue(limit, now)]);
  }
  return rows;
}

export interface FormatOptions {
  currentProvider?: string;
  quotas?: Record<string, ProviderUsageState>;
  now?: number;
}

/** Render the `/usage` block as Markdown tables: session total, per-provider quota, and per-model rows. */
export function formatSessionUsage(
  summary: SessionUsageSummary,
  options: FormatOptions = {},
): string {
  const now = options.now ?? Date.now();
  const blocks: string[] = [
    "## Usage",
    "",
    "**Session total**",
    "",
    totalsTable(summary.total),
  ];
  for (const section of summary.providers) {
    const quota = options.quotas?.[section.provider];
    if (section.rows.length === 0 && !quota) continue;
    const active =
      section.provider === options.currentProvider ? " (active)" : "";
    blocks.push("", `### ${providerLabel(section.provider)}${active}`);
    if (quota) {
      const rows = quotaRows(quota, now);
      if (rows.length > 0) {
        blocks.push("", markdownTable(["Quota", "Value"], rows));
      }
    }
    if (section.rows.length === 0) continue;
    blocks.push("", "#### This session", "", modelTable(section.rows));
  }
  return blocks.join("\n");
}
