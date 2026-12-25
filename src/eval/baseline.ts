import type { EvalReport, EvalSuite, EvalTaskResult } from "./types.js";

export const PINNED_PROVIDER = "subq";
export const PINNED_MODEL = "subq-savant-1.4";

export function resolveEvalPin(
  config: {
    providers?: Record<string, unknown>;
    defaultProvider?: string;
  },
  providerArg?: string,
  modelArg?: string,
): { provider?: string; model?: string } {
  if (providerArg || modelArg) {
    return { provider: providerArg, model: modelArg };
  }
  if (config.providers?.[PINNED_PROVIDER]) {
    return { provider: PINNED_PROVIDER, model: PINNED_MODEL };
  }
  return {};
}

export interface BaselineMeta {
  provider: string;
  model: string;
  promptHash?: string;
  gitCommit?: string | null;
  trials: number;
  date: string;
}

/** A per-suite snapshot stored in a baseline file. */
export interface BaselineSnapshot {
  summary: { passRate: number };
  tasks: Array<{
    name: string;
    pass: boolean;
    suite?: EvalSuite;
    passRate?: number;
    passAtK?: number;
  }>;
  meta?: BaselineMeta;
}

function toBaselineMeta(value: unknown): BaselineMeta | undefined {
  if (!value || typeof value !== "object") return undefined;
  const m = value as Record<string, unknown>;
  if (typeof m.provider !== "string" || typeof m.model !== "string") {
    return undefined;
  }
  return {
    provider: m.provider,
    model: m.model,
    promptHash: typeof m.promptHash === "string" ? m.promptHash : undefined,
    gitCommit: typeof m.gitCommit === "string" ? m.gitCommit : null,
    trials: typeof m.trials === "number" ? m.trials : 1,
    date: typeof m.date === "string" ? m.date : "",
  };
}

export interface BaselineData {
  suites: Partial<Record<EvalSuite, BaselineSnapshot>>;
  /** A legacy flat baseline, usable as a fallback for any suite. */
  legacy?: BaselineSnapshot;
}

function toBaselineSnapshot(value: unknown): BaselineSnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as {
    summary?: { passRate?: unknown };
    tasks?: unknown;
    meta?: unknown;
  };
  if (!Array.isArray(v.tasks)) return undefined;
  const meta = toBaselineMeta(v.meta);
  return {
    summary: { passRate: Number(v.summary?.passRate) || 0 },
    tasks: v.tasks
      .filter(
        (t: any) =>
          t && typeof t.name === "string" && typeof t.pass === "boolean",
      )
      .map((t: any) => ({
        name: t.name,
        pass: t.pass,
        ...(t.suite === "regression" ||
        t.suite === "capability" ||
        t.suite === "subagent"
          ? { suite: t.suite as EvalSuite }
          : {}),
        ...(typeof t.passRate === "number" ? { passRate: t.passRate } : {}),
        ...(typeof t.passAtK === "number" ? { passAtK: t.passAtK } : {}),
      })),
    ...(meta ? { meta } : {}),
  };
}

/**
 * Read a baseline file. New files hold one snapshot per suite under `suites`;
 * a legacy flat report (with `tasks` at the top level) is read as a shared
 * fallback so existing baselines keep working.
 */
export function parseBaseline(value: unknown): BaselineData {
  if (!value || typeof value !== "object") return { suites: {} };
  const v = value as { suites?: unknown; suite?: unknown };
  if (v.suites && typeof v.suites === "object") {
    const suites = v.suites as {
      regression?: unknown;
      capability?: unknown;
      subagent?: unknown;
    };
    const data: BaselineData = { suites: {} };
    const regression = toBaselineSnapshot(suites.regression);
    const capability = toBaselineSnapshot(suites.capability);
    const subagent = toBaselineSnapshot(suites.subagent);
    if (regression) data.suites.regression = regression;
    if (capability) data.suites.capability = capability;
    if (subagent) data.suites.subagent = subagent;
    return data;
  }
  const snap = toBaselineSnapshot(value);
  if (!snap) return { suites: {} };
  if (
    v.suite === "regression" ||
    v.suite === "capability" ||
    v.suite === "subagent"
  ) {
    return { suites: { [v.suite]: snap } };
  }
  return { suites: {}, legacy: snap };
}

/** Select the baseline snapshot relevant to a suite. */
export function baselineForSuite(
  data: BaselineData,
  suite?: EvalSuite,
): BaselineSnapshot | undefined {
  if (suite) return data.suites[suite] ?? data.legacy;
  if (data.legacy) return data.legacy;
  const snapshots = Object.values(data.suites).filter(
    (s): s is BaselineSnapshot => !!s,
  );
  if (!snapshots.length) return undefined;
  if (snapshots.length === 1) return snapshots[0];
  const tasks = snapshots.flatMap((s) => s.tasks);
  const passed = tasks.filter((t) => t.pass).length;
  const metas = snapshots.map((s) => s.meta);
  const meta =
    metas.length > 0 &&
    metas.every(
      (m) =>
        m &&
        m.provider === metas[0]?.provider &&
        m.model === metas[0]?.model &&
        m.promptHash === metas[0]?.promptHash,
    )
      ? metas[0]
      : undefined;
  return {
    summary: { passRate: tasks.length ? passed / tasks.length : 0 },
    tasks,
    ...(meta ? { meta } : {}),
  };
}

function groupedPass(
  tasks: Array<{ name: string; pass: boolean; suite?: EvalSuite }>,
): Map<string, { pass: boolean; suite?: EvalSuite }> {
  const grouped = new Map<string, { pass: boolean; suite?: EvalSuite }>();
  for (const t of tasks) {
    const entry = grouped.get(t.name);
    if (entry) entry.pass = entry.pass && t.pass;
    else grouped.set(t.name, { pass: t.pass, suite: t.suite });
  }
  return grouped;
}

export function snapshotOf(
  report: EvalReport,
  tasks: EvalTaskResult[] = report.tasks,
): BaselineSnapshot {
  const passed = tasks.filter((t) => t.pass).length;
  const counts = new Map<string, { passed: number; total: number }>();
  for (const t of tasks) {
    const c = counts.get(t.name) ?? { passed: 0, total: 0 };
    c.total += 1;
    if (t.pass) c.passed += 1;
    counts.set(t.name, c);
  }
  return {
    summary: { passRate: tasks.length ? passed / tasks.length : 0 },
    tasks: [...groupedPass(tasks).entries()].map(([name, v]) => {
      const c = counts.get(name) ?? { passed: 0, total: 1 };
      return {
        name,
        pass: v.pass,
        suite: v.suite,
        passRate: c.passed / c.total,
        passAtK: v.pass ? 1 : 0,
      };
    }),
    meta: {
      provider: report.provider,
      model: report.model,
      promptHash: report.promptHash,
      gitCommit: report.gitCommit,
      trials: report.trials,
      date: report.finishedAt,
    },
  };
}

/** The minimal shape a baseline must expose for a comparison. */
interface BaselineComparable {
  summary: { passRate: number };
  tasks: Array<{ name: string; pass: boolean }>;
  meta?: BaselineMeta;
}

export function compareBaseline(
  current: EvalReport,
  baseline: BaselineComparable,
): {
  previousPassRate: number;
  deltaPassRate: number;
  newlyPassing: string[];
  newlyFailing: string[];
  comparable: boolean;
  mismatch?: string[];
} {
  const prevMap = groupedPass(baseline.tasks);
  const newlyPassing: string[] = [];
  const newlyFailing: string[] = [];
  for (const [name, v] of groupedPass(current.tasks)) {
    const was = prevMap.get(name)?.pass;
    if (was === false && v.pass) newlyPassing.push(name);
    if (was === true && !v.pass) newlyFailing.push(name);
  }
  const mismatch: string[] = [];
  if (baseline.meta) {
    if (baseline.meta.provider !== current.provider) mismatch.push("provider");
    if (baseline.meta.model !== current.model) mismatch.push("model");
    if (
      !baseline.meta.promptHash ||
      (current.promptHash && baseline.meta.promptHash !== current.promptHash)
    ) {
      mismatch.push("promptHash");
    }
  }
  return {
    previousPassRate: baseline.summary.passRate,
    deltaPassRate: current.summary.passRate - baseline.summary.passRate,
    newlyPassing,
    newlyFailing,
    comparable: mismatch.length === 0,
    ...(mismatch.length > 0 ? { mismatch } : {}),
  };
}
