import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { MessageAttribution, PrefixInfo } from "../context/attribution.js";
import type {
  CacheMiss,
  CacheProfileSummary,
} from "../context/cache-diagnostics.js";
import type { TokenUsage } from "../types.js";
import {
  computeUsageCost,
  resolveModelPricing,
  type ModelPricing,
  type PricingMap,
} from "./pricing.js";

export { computeUsageCost };
export type { ModelPricing, PricingMap };

/** Reported token counts for one model call. Unreported fields are null. */
export interface LedgerUsage {
  input: number | null;
  output: number | null;
  total: number | null;
  /** Present only when the provider reported a cache read/write counter. */
  cacheRead?: number;
  cacheWrite?: number;
}

/** Identifiers carried by a model call that ran inside a subagent. */
export interface UsageAttribution {
  /** Subagent task that produced this record, when the call ran in a child. */
  subagentTaskId?: string;
  /** Session that started the subagent, when the call ran in a child. */
  parentSessionId?: string;
}

/**
 * One per-call record. Deliberately limited to identifiers and counts: no
 * prompt, tool output, assistant text, or file content may enter the ledger.
 */
export interface UsageRecord extends UsageAttribution {
  timestamp: string;
  sessionId: string;
  requestId: string;
  provider: string;
  model: string;
  /** What produced this record; defaults to "model". */
  kind?: "model" | "tool" | "summary";
  usage: LedgerUsage;
  /** Estimated token contribution of each outgoing message component. */
  attribution?: MessageAttribution;
  /** Whether this call followed a compaction of the context. */
  compacted?: boolean;
  /** Stable-prefix size/hash and drift flag, when a cache mode is enabled. */
  prefix?: PrefixInfo;
  /** Resolved prompt-cache profile summary for the call. */
  cacheProfile?: CacheProfileSummary;
  /** Why this call missed the prompt cache, when attributed. */
  cacheMiss?: CacheMiss;
  /** Present only when a price resolved for the model. */
  costUsd?: number;
  costIfNoCacheUsd?: number;
}

export interface UsageLedger {
  record(record: UsageRecord): void;
  /** In-memory copy of recorded records, when the implementation keeps one. */
  records?: UsageRecord[];
  /** Explicit user prices, keyed by `provider/model` or bare model id. */
  prices?: PricingMap;
}

/** Identity of a model call, supplied by whichever component issues it. */
export interface UsageCallContext extends UsageAttribution {
  sessionId: string;
  requestId: string;
  provider: string;
  model: string;
  kind?: "model" | "tool" | "summary";
  attribution?: MessageAttribution;
  compacted?: boolean;
  prefix?: PrefixInfo;
  cacheProfile?: CacheProfileSummary;
  cacheMiss?: CacheMiss;
}

/**
 * Shared recorder so every model call — including the compaction summarizer,
 * which bypasses the agent turn's model-turn helper — produces one record.
 */
export function recordModelUsage(
  ledger: UsageLedger | undefined,
  context: UsageCallContext,
  usage: TokenUsage = {},
): void {
  if (!ledger) return;
  try {
    const pricing = resolveModelPricing(context.provider, context.model, {
      userPrices: ledger.prices,
    });
    const cost = computeUsageCost(pricing?.pricing, usage);
    ledger.record({
      timestamp: new Date().toISOString(),
      ...context,
      ...(cost
        ? { costUsd: cost.costUsd, costIfNoCacheUsd: cost.costIfNoCacheUsd }
        : {}),
      usage: {
        input: usage.input ?? null,
        output: usage.output ?? null,
        total: usage.total ?? null,
        ...(usage.cacheRead !== undefined
          ? { cacheRead: usage.cacheRead }
          : {}),
        ...(usage.cacheWrite !== undefined
          ? { cacheWrite: usage.cacheWrite }
          : {}),
      },
    });
  } catch {
    // A ledger implementation must never break the model call it observes.
  }
}

export interface UsageBreakdownEntry {
  key: string;
  cost: number;
  tokens: number;
}

/** Group usage records by responding model, with a separate bucket for tool/summary overhead. */
export function getUsageBreakdown(
  records: readonly UsageRecord[],
): UsageBreakdownEntry[] {
  const groups = new Map<string, { cost: number; tokens: number }>();
  for (const r of records) {
    const key =
      r.kind && r.kind !== "model"
        ? "Tools/summaries"
        : `${r.provider}/${r.model}`;
    const tokens =
      (r.usage.input ?? 0) +
      (r.usage.output ?? 0) +
      (r.usage.cacheRead ?? 0) +
      (r.usage.cacheWrite ?? 0);
    const cost = r.costUsd ?? 0;
    const prev = groups.get(key) ?? { cost: 0, tokens: 0 };
    groups.set(key, { cost: prev.cost + cost, tokens: prev.tokens + tokens });
  }
  return [...groups.entries()]
    .map(([key, v]) => ({ key, cost: v.cost, tokens: v.tokens }))
    .filter((e) => e.tokens > 0 || e.cost > 0)
    .sort((a, b) => b.cost - a.cost);
}

/** Append-only, local JSONL ledger. Writes are best-effort and never throw. */
export class FileUsageLedger implements UsageLedger {
  private dirReady = false;
  readonly prices?: PricingMap;
  readonly records: UsageRecord[] = [];

  constructor(filePath: string, prices?: PricingMap) {
    this.filePath = filePath;
    this.prices = prices;
  }

  private readonly filePath: string;

  record(record: UsageRecord): void {
    try {
      if (!this.dirReady) {
        mkdirSync(dirname(this.filePath), { recursive: true });
        this.dirReady = true;
      }
      appendFileSync(this.filePath, JSON.stringify(record) + "\n", "utf8");
      this.records.push(record);
    } catch {
      // Observability must never break an agent turn.
    }
  }
}
