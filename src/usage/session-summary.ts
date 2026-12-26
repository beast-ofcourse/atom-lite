import { providerLabel } from "../providers/catalog.js";
import type {
  ProviderUsageLimit,
  ProviderUsageState,
} from "../providers/quota.js";

const PREFIX = "  ";
const MODEL_COL_MIN = 16;
const NUM_COL = 7;
const COL_GAP = 2;
const QUOTA_LABEL = "quota";
const QUOTA_CONT = "          ";
const QUOTA_GAP = 4;
const SUB_LABEL_GAP = "   ";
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

function pad7(value: number): string {
  return formatUsageTokens(value).padEnd(NUM_COL, " ");
}

function formatHit(rate: number | undefined): string {
  return rate === undefined ? NO_RATE : `${rate.toFixed(1)}%`;
}

function totalsLine(total: UsageTotals): string {
  const counters =
    `in ${pad7(total.input)} out ${pad7(total.output)} ` +
    `cache read ${pad7(total.cacheRead)} cache write ${pad7(total.cacheWrite)} ` +
    `total ${pad7(total.total)} hit ${formatHit(total.hitRate)}`;
  if (total.cost === undefined) return `${PREFIX}${counters}`;
  return `${PREFIX}${counters}  $${total.cost.toFixed(3)}`;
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

function shareText(percentage: number): string {
  return `${String(percentage).padStart(3)}%`;
}

function quotaLimitLines(
  limits: readonly ProviderUsageLimit[],
  now: number,
): string[] {
  const labelWidth = Math.max(0, ...limits.map((l) => l.label.length));
  const shareWidth = Math.max(
    0,
    ...limits
      .filter((l) => l.percentage !== undefined)
      .map((l) => `${shareText(l.percentage!)} used`.length),
  );
  const lines: string[] = [];
  for (const limit of limits) {
    let line = limit.label.padEnd(labelWidth);
    if (limit.percentage !== undefined) {
      line += " ".repeat(QUOTA_GAP) + shareText(limit.percentage) + " used";
    }
    const sharePad =
      limit.percentage !== undefined
        ? QUOTA_GAP + shareWidth - `${shareText(limit.percentage)} used`.length
        : shareWidth > 0
          ? QUOTA_GAP + shareWidth + QUOTA_GAP
          : QUOTA_GAP;
    if (limit.detail !== undefined || limit.resetAt !== undefined) {
      line += " ".repeat(sharePad);
    }
    if (limit.detail !== undefined) line += limit.detail;
    if (limit.resetAt !== undefined) {
      if (limit.detail !== undefined) line += " ".repeat(QUOTA_GAP);
      line += `Resets ${formatReset(limit.resetAt, now)}`;
    }
    lines.push(line);
  }
  return lines;
}

function quotaLines(state: ProviderUsageState, now: number): string[] {
  if (state.status === "loading") return ["loading…"];
  if (state.status === "unsupported") return ["no usage endpoint"];
  if (state.status === "error") return [state.message];
  const lines: string[] = [];
  if (state.usage.plan) lines.push(`plan: ${state.usage.plan}`);
  lines.push(...quotaLimitLines(state.usage.limits, now));
  return lines;
}

function quotaBlock(state: ProviderUsageState, now: number): string[] {
  const block = quotaLines(state, now);
  if (block.length === 0) return [];
  return block.map((line, index) =>
    index === 0
      ? `${PREFIX}${QUOTA_LABEL}${SUB_LABEL_GAP}${line}`
      : `${QUOTA_CONT}${line}`,
  );
}

function modelColWidth(rows: readonly UsageModelRow[]): number {
  return Math.max(MODEL_COL_MIN, ...rows.map((row) => row.model.length));
}

function headerRow(modelWidth: number): string {
  const gap = " ".repeat(COL_GAP);
  const col = (label: string) => label.padStart(NUM_COL, " ");
  return (
    `${PREFIX}${"model".padEnd(modelWidth)}${gap}` +
    `${col("in")}${gap}${col("out")}${gap}${col("cache")}${gap}` +
    `${col("hit")}${gap}${col("total")}${gap}${"cost".padStart(6, " ")}`
  );
}

function modelRow(row: UsageModelRow, modelWidth: number): string {
  const gap = " ".repeat(COL_GAP);
  const num = (value: number) =>
    formatUsageTokens(value).padStart(NUM_COL, " ");
  const cost =
    row.cost === undefined
      ? "-".padStart(6, " ")
      : row.cost.toFixed(3).padStart(6, " ");
  return (
    `${PREFIX}${row.model.padEnd(modelWidth)}${gap}` +
    `${num(row.input)}${gap}${num(row.output)}${gap}${num(row.cacheRead)}${gap}` +
    `${formatHit(row.hitRate).padStart(NUM_COL, " ")}${gap}${num(row.total)}${gap}${cost}`
  );
}

export interface FormatOptions {
  currentProvider?: string;
  quotas?: Record<string, ProviderUsageState>;
  now?: number;
}

/** Render the Maki-style `/usage` block: session total, per-provider quota, and per-model rows. */
export function formatSessionUsage(
  summary: SessionUsageSummary,
  options: FormatOptions = {},
): string[] {
  const now = options.now ?? Date.now();
  const lines: string[] = [`${PREFIX}Session total`, totalsLine(summary.total)];
  for (const section of summary.providers) {
    const quota = options.quotas?.[section.provider];
    if (section.rows.length === 0 && !quota) continue;
    const active =
      section.provider === options.currentProvider ? " (active)" : "";
    lines.push("");
    lines.push(`${PREFIX}${providerLabel(section.provider)}${active}`);
    if (quota) lines.push(...quotaBlock(quota, now));
    if (section.rows.length === 0) continue;
    lines.push("");
    lines.push(`${PREFIX}this session`);
    const width = modelColWidth(section.rows);
    lines.push(headerRow(width));
    for (const row of section.rows) {
      lines.push(modelRow(row, width));
    }
  }
  return lines;
}
