import type { EvalReport, EvalSuite, EvalTaskResult } from "./types.js";

/** A per-suite snapshot stored in a baseline file. */
export interface BaselineSnapshot {
  summary: { passRate: number };
  tasks: Array<{ name: string; pass: boolean; suite?: EvalSuite }>;
}

export interface BaselineData {
  suites: Partial<Record<EvalSuite, BaselineSnapshot>>;
  /** A legacy flat baseline, usable as a fallback for any suite. */
  legacy?: BaselineSnapshot;
}

function toBaselineSnapshot(value: unknown): BaselineSnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as { summary?: { passRate?: unknown }; tasks?: unknown };
  if (!Array.isArray(v.tasks)) return undefined;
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
        ...(t.suite === "regression" || t.suite === "capability"
          ? { suite: t.suite as EvalSuite }
          : {}),
      })),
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
    const suites = v.suites as { regression?: unknown; capability?: unknown };
    const data: BaselineData = { suites: {} };
    const regression = toBaselineSnapshot(suites.regression);
    const capability = toBaselineSnapshot(suites.capability);
    if (regression) data.suites.regression = regression;
    if (capability) data.suites.capability = capability;
    return data;
  }
  const snap = toBaselineSnapshot(value);
  if (!snap) return { suites: {} };
  if (v.suite === "regression" || v.suite === "capability") {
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
  const tasks = snapshots.flatMap((s) => s.tasks);
  const passed = tasks.filter((t) => t.pass).length;
  return {
    summary: { passRate: tasks.length ? passed / tasks.length : 0 },
    tasks,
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
  return {
    summary: { passRate: tasks.length ? passed / tasks.length : 0 },
    tasks: [...groupedPass(tasks).entries()].map(([name, v]) => ({
      name,
      pass: v.pass,
      suite: v.suite,
    })),
  };
}

/** The minimal shape a baseline must expose for a comparison. */
interface BaselineComparable {
  summary: { passRate: number };
  tasks: Array<{ name: string; pass: boolean }>;
}

export function compareBaseline(
  current: EvalReport,
  baseline: BaselineComparable,
): {
  previousPassRate: number;
  deltaPassRate: number;
  newlyPassing: string[];
  newlyFailing: string[];
} {
  const prevMap = groupedPass(baseline.tasks);
  const newlyPassing: string[] = [];
  const newlyFailing: string[] = [];
  for (const [name, v] of groupedPass(current.tasks)) {
    const was = prevMap.get(name)?.pass;
    if (was === false && v.pass) newlyPassing.push(name);
    if (was === true && !v.pass) newlyFailing.push(name);
  }
  return {
    previousPassRate: baseline.summary.passRate,
    deltaPassRate: current.summary.passRate - baseline.summary.passRate,
    newlyPassing,
    newlyFailing,
  };
}
