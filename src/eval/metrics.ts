import type { EvalSuite, EvalTaskResult } from "./types.js";

/** A summary of the spread of one numeric measurement across trials. */
export interface Distribution {
  count: number;
  min: number;
  max: number;
  mean: number;
  median: number;
  p90: number;
  /** All observed values, sorted ascending. */
  values: number[];
}

/** First-try and consistency metrics aggregated from trial outcomes. */
export interface EvalMetrics {
  /** Mean per-task pass rate: the chance a single trial passes. */
  passAt1: number;
  /** Observed fraction of tasks whose every trial passed (consistency). */
  passAtK: number;
  /** Trial count k used for pass^k (the largest trial count in the run). */
  k: number;
  perTaskPassRates: Array<{
    name: string;
    suite: EvalSuite;
    passed: number;
    trials: number;
    passRate: number;
    passAt1: number;
    passAtK: number;
  }>;
  distributions: {
    inputTokens: Distribution;
    outputTokens: Distribution;
    totalTokens: Distribution;
    turns: Distribution;
    wallMs: Distribution;
  };
}

function distribution(values: number[]): Distribution {
  if (values.length === 0) {
    return { count: 0, min: 0, max: 0, mean: 0, median: 0, p90: 0, values: [] };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const count = sorted.length;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mid = Math.floor(count / 2);
  const median =
    count % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const p90 = sorted[Math.max(0, Math.ceil(0.9 * count) - 1)];
  return {
    count,
    min: sorted[0],
    max: sorted[count - 1],
    mean: sum / count,
    median,
    p90,
    values: sorted,
  };
}

/**
 * Derive pass@1, pass^k, per-task pass rates, and cost/latency distributions
 * from the flat list of trial outcomes in a report. Pure and deterministic so
 * the metric math can be pinned with small outcome sets.
 *
 * pass@1 is the mean per-task pass rate (one trial). pass^k is the observed
 * fraction of tasks where all of that task's trials passed — 1 only when every
 * trial passed, otherwise 0. It is read from trial outcomes, not estimated as
 * (pass rate)^k. A single-trial run has k = 1 and the two metrics coincide.
 */
export function computeMetrics(tasks: EvalTaskResult[]): EvalMetrics {
  const groups = new Map<string, EvalTaskResult[]>();
  for (const t of tasks) {
    const list = groups.get(t.name) ?? [];
    list.push(t);
    groups.set(t.name, list);
  }

  const perTaskPassRates: EvalMetrics["perTaskPassRates"] = [];
  let passAt1Sum = 0;
  let passAtKSum = 0;
  let k = 1;
  for (const [name, outcomes] of groups) {
    const trials = outcomes.length;
    const passed = outcomes.filter((t) => t.pass).length;
    const passRate = passed / trials;
    const taskK = Math.max(1, ...outcomes.map((t) => t.trialCount ?? 1));
    // Observed consistency: a task contributes 1 only when every one of its
    // trials passed. For k = 1 this is exactly its per-task pass rate.
    const passAtK = outcomes.every((t) => t.pass) ? 1 : 0;
    k = Math.max(k, taskK);
    passAt1Sum += passRate;
    passAtKSum += passAtK;
    perTaskPassRates.push({
      name,
      suite: outcomes[0]?.suite ?? "regression",
      passed,
      trials,
      passRate,
      passAt1: passRate,
      passAtK,
    });
  }

  const nTasks = groups.size;
  return {
    passAt1: nTasks ? passAt1Sum / nTasks : 0,
    passAtK: nTasks ? passAtKSum / nTasks : 0,
    k,
    perTaskPassRates,
    distributions: {
      inputTokens: distribution(tasks.map((t) => t.inputTokens)),
      outputTokens: distribution(tasks.map((t) => t.outputTokens)),
      totalTokens: distribution(
        tasks.map((t) => t.inputTokens + t.outputTokens),
      ),
      turns: distribution(tasks.map((t) => t.turns)),
      wallMs: distribution(tasks.map((t) => t.wallMs)),
    },
  };
}
