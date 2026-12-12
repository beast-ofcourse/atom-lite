#!/usr/bin/env node
/**
 * Orchestrated bench harness: runs every bench family, emits one
 * machine-readable report (median + p95, runs, platform, Node version,
 * source revision), and can compare against a frozen baseline.
 *
 *   node scripts/bench-all.mjs [--json] [--out file] [--compare baseline.json]
 *                              [--only tools,ttft,...] [--skip micro]
 *                              [--force-build] [--gate]
 *
 * Budgets are non-gating by default (existing bench policy); --gate exits
 * nonzero when a metric exceeds its budget or regresses >10% vs baseline.
 * The build step is skipped when dist outputs are newer than sources.
 */
import { spawnSync } from "node:child_process";
import { execSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const argv = process.argv.slice(2);
const jsonMode = argv.includes("--json");
const gate = argv.includes("--gate");
const forceBuild = argv.includes("--force-build");
const outIndex = argv.indexOf("--out");
const outPath = outIndex >= 0 ? argv[outIndex + 1] : undefined;
const compareIndex = argv.indexOf("--compare");
const comparePath = compareIndex >= 0 ? argv[compareIndex + 1] : undefined;
const onlyIndex = argv.indexOf("--only");
const only =
  onlyIndex >= 0
    ? argv[onlyIndex + 1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : null;
const skipIndex = argv.indexOf("--skip");
const skip = new Set(
  skipIndex >= 0
    ? argv[skipIndex + 1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [],
);

const ROOT = join(import.meta.dirname, "..");
const round = (v) => Number(v.toFixed(2));

function newestMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtime(p));
    else if (entry.name.endsWith(".ts"))
      newest = Math.max(newest, statSync(p).mtimeMs);
  }
  return newest;
}

function ensureBuild() {
  const distEntry = join(ROOT, "dist/cli/main.js");
  const fresh =
    !forceBuild &&
    existsSync(distEntry) &&
    existsSync(join(ROOT, "dist/tools/index.js")) &&
    statSync(distEntry).mtimeMs >= newestMtime(join(ROOT, "src")) &&
    statSync(distEntry).mtimeMs >=
      statSync(join(ROOT, "tsconfig.json")).mtimeMs;
  if (fresh) return { rebuilt: false, durationMs: null };
  const started = performance.now();
  const r = spawnSync("npm", ["run", "build"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const durationMs = round(performance.now() - started);
  const outputsFresh =
    existsSync(distEntry) &&
    statSync(distEntry).mtimeMs >= newestMtime(join(ROOT, "src"));
  if (r.status !== 0 && !outputsFresh) {
    throw new Error(`build failed: ${(r.stderr ?? "").slice(-500)}`);
  }
  return {
    rebuilt: true,
    durationMs,
    ...(r.status !== 0
      ? { warning: (r.stderr ?? "").trim().split("\n")[0] }
      : {}),
  };
}

function runNode(args, env = {}) {
  const started = performance.now();
  const r = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  return {
    ok: r.status === 0,
    durationMs: round(performance.now() - started),
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    status: r.status,
  };
}

function parseJson(stdout) {
  const text = stdout.trim();
  const start = text.indexOf("{");
  if (start < 0)
    throw new Error(`no JSON in bench output: ${text.slice(-300)}`);
  return JSON.parse(text.slice(start));
}

const buildInfo = ensureBuild();
const tmp = mkdtempSync(join(tmpdir(), "atom-bench-all-"));
const metrics = [];
const families = [];
let floorMs = null;

function family(name, fn) {
  if (only && !only.includes(name)) return;
  if (skip.has(name)) return;
  const started = performance.now();
  try {
    fn();
    families.push({
      name,
      ok: true,
      durationMs: round(performance.now() - started),
    });
  } catch (err) {
    families.push({
      name,
      ok: false,
      durationMs: round(performance.now() - started),
      error: String(err?.message ?? err).slice(0, 500),
    });
  }
}

try {
  family("micro", () => {
    const r = runNode(["scripts/bench-micro.mjs", "--json", "--skip-build"]);
    if (!r.ok) throw new Error(r.stderr.slice(-500));
    const report = parseJson(r.stdout);
    floorMs = report.floorMs;
    for (const m of report.metrics) {
      metrics.push({
        family: "micro",
        name: m.name,
        medianMs: m.medianMs,
        p95Ms: m.p95Ms,
        runs: m.runs,
        floorMs: m.floorMs ?? null,
        overheadMs: m.overheadMs ?? null,
        ...(m.error ? { error: m.error } : {}),
      });
    }
  });

  family("tools", () => {
    const r = runNode(["scripts/bench.mjs", "--json"]);
    if (!r.ok) throw new Error(r.stderr.slice(-500));
    const report = parseJson(r.stdout);
    for (const m of report.metrics) {
      const isOverhead = m.name.includes("overhead");
      const isStartup = m.name.startsWith("startup");
      metrics.push({
        family: "tools",
        name: m.name,
        medianMs: m.medianMs,
        p95Ms: null,
        runs: report.runs,
        budgetMs: m.budgetMs ?? null,
        overheadMs: isOverhead
          ? m.medianMs
          : isStartup && floorMs !== null
            ? round(m.medianMs - floorMs)
            : null,
        floorMs: isStartup && floorMs !== null ? round(floorMs) : null,
      });
    }
    if (floorMs !== null) {
      const version = report.metrics.find(
        (m) => m.name === "startup (--version)",
      );
      if (version) {
        const overhead = round(version.medianMs - floorMs);
        metrics.push({
          family: "tools",
          name: "startup (--version) overhead vs empty node",
          medianMs: overhead,
          p95Ms: null,
          runs: report.runs,
          budgetMs: null,
          overheadMs: overhead,
          floorMs: round(floorMs),
        });
      }
    }
  });

  family("ttft", () => {
    const r = runNode(["scripts/bench-ttft.mjs", "--json"]);
    if (!r.ok) throw new Error(r.stderr.slice(-500));
    const report = parseJson(r.stdout);
    for (const kind of ["gemini", "openai"]) {
      metrics.push({
        family: "ttft",
        name: `${kind} ttft`,
        medianMs: report[kind].ttftMs,
        p95Ms: report[kind].ttftP95Ms ?? null,
        runs: report[kind].runs ?? 1,
        floorMs: null,
        overheadMs: null,
      });
      metrics.push({
        family: "ttft",
        name: `${kind} total`,
        medianMs: report[kind].totalMs,
        p95Ms: report[kind].totalP95Ms ?? null,
        runs: report[kind].runs ?? 1,
        floorMs: null,
        overheadMs: null,
      });
    }
  });

  family("interactive", () => {
    const r = runNode(["scripts/bench-interactive.mjs", "--json"]);
    if (!r.ok) throw new Error(r.stderr.slice(-500));
    const report = parseJson(r.stdout);
    const fields = [
      ["wallP50Ms", "wall p50", "wallP95Ms"],
      ["firstTokenP50Ms", "first token p50", null],
      ["contextBuildMs", "context build", null],
      ["serializeMs", "serialize", null],
      ["toolBatchMs", "tool batch", null],
    ];
    for (const s of report.scenarios) {
      for (const [field, label, p95Field] of fields) {
        metrics.push({
          family: "interactive",
          name: `${s.scenario} ${label}`,
          medianMs: s[field],
          p95Ms: p95Field ? s[p95Field] : null,
          runs: s.repetitions,
        });
      }
    }
  });

  family("tui", () => {
    const out = join(tmp, "bench-tui.results.json");
    const r = runNode(["scripts/bench-tui.mjs", out], {
      BENCH_SKIP_BUILD: "1",
    });
    if (!r.ok) throw new Error(r.stderr.slice(-500));
    const report = JSON.parse(readFileSync(out, "utf8"));
    metrics.push({
      family: "tui",
      name: "frame content",
      medianMs: report.content.p50Ms,
      p95Ms: report.content.p95Ms,
      runs: report.deltas,
    });
    metrics.push({
      family: "tui",
      name: "frame view-only",
      medianMs: report.viewOnly.p50Ms,
      p95Ms: report.viewOnly.p95Ms,
      runs: report.deltas,
    });
  });

  family("web", () => {
    const out = join(tmp, "bench-web.results.json");
    const r = runNode(["scripts/bench-web.mjs", "--out", out]);
    if (!r.ok) throw new Error(r.stderr.slice(-500));
    const report = parseJson(r.stdout);
    for (const c of report.cases) {
      metrics.push({
        family: "web",
        name: c.name,
        medianMs: c.p50Ms,
        p95Ms: c.p95Ms,
        runs: c.iterations,
      });
    }
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (buildInfo.rebuilt) {
  metrics.push({
    family: "build",
    name: "build (tsc)",
    medianMs: buildInfo.durationMs,
    p95Ms: null,
    runs: 1,
  });
}

const sourceRevision = execSync("git rev-parse --short HEAD", { cwd: ROOT })
  .toString()
  .trim();
const dirty =
  execSync("git status --porcelain", { cwd: ROOT }).toString().trim().length >
  0;

const keyOf = (m) => `${m.family}/${m.name}`;
let comparisons = null;
let baselineByKey = new Map();
if (comparePath) {
  const baseline = JSON.parse(readFileSync(comparePath, "utf8"));
  baselineByKey = new Map((baseline.metrics ?? []).map((m) => [keyOf(m), m]));
  comparisons = metrics.map((m) => {
    const before = baselineByKey.get(keyOf(m));
    if (!before) return { key: keyOf(m), status: "new" };
    const deltaPercent = before.medianMs
      ? round(((m.medianMs - before.medianMs) / before.medianMs) * 100)
      : 0;
    return {
      key: keyOf(m),
      status: "compared",
      baselineMs: before.medianMs,
      currentMs: m.medianMs,
      deltaPercent,
      regression: deltaPercent > 10 && m.medianMs >= 1 && before.medianMs >= 5,
    };
  });
  for (const key of baselineByKey.keys()) {
    if (!metrics.some((m) => keyOf(m) === key))
      comparisons.push({ key, status: "missing" });
  }
}

const overBudget = metrics.filter(
  (m) =>
    m.budgetMs !== null && m.budgetMs !== undefined && m.medianMs > m.budgetMs,
);
const failedFamilies = families.filter((f) => !f.ok);

const report = {
  generatedAt: new Date().toISOString(),
  sourceRevision,
  dirty,
  platform: process.platform,
  arch: process.arch,
  nodeVersion: process.version,
  build: buildInfo,
  floorMs,
  families,
  metrics,
  ...(comparisons ? { comparisons } : {}),
};

if (outPath) writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");

if (jsonMode) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(
    `atom-lite bench-all (node ${process.version}, ${process.platform}/${process.arch}, rev ${sourceRevision}${dirty ? "-dirty" : ""})`,
  );
  console.log(
    buildInfo.rebuilt
      ? `build: rebuilt in ${buildInfo.durationMs}ms`
      : "build: skipped (dist outputs newer than sources)",
  );
  if (floorMs !== null) console.log(`empty-node floor: ${floorMs}ms`);
  console.log("");
  let lastFamily = null;
  for (const m of metrics) {
    if (m.family !== lastFamily) {
      console.log(`-- ${m.family} --`);
      lastFamily = m.family;
    }
    const overhead =
      m.overheadMs !== null && m.overheadMs !== undefined
        ? `overhead ${m.overheadMs}ms${m.floorMs ? ` (floor ${m.floorMs}ms)` : ""}`
        : "";
    const budget =
      m.budgetMs !== null && m.budgetMs !== undefined
        ? `budget <=${m.budgetMs}ms${m.medianMs > m.budgetMs ? " OVER" : ""}`
        : "";
    console.log(
      `  ${m.name.padEnd(52)} median ${String(m.medianMs).padStart(9)} ms` +
        `${m.p95Ms !== null && m.p95Ms !== undefined ? `  p95 ${String(m.p95Ms).padStart(9)} ms` : ""}` +
        `${overhead ? `  ${overhead}` : ""}${budget ? `  ${budget}` : ""}`,
    );
  }
  for (const f of failedFamilies) {
    console.log(`\nFAILED family ${f.name}: ${f.error}`);
  }
  if (comparisons) {
    console.log(
      `\ncomparison vs ${comparePath} (regressions flagged at >+10%):`,
    );
    const compared = comparisons
      .filter((c) => c.status === "compared")
      .sort((a, b) => b.deltaPercent - a.deltaPercent);
    for (const c of compared) {
      console.log(
        `  ${c.key.padEnd(64)} ${c.baselineMs} -> ${c.currentMs} (${c.deltaPercent >= 0 ? "+" : ""}${c.deltaPercent}%)${c.regression ? " REGRESSION" : ""}`,
      );
    }
    for (const c of comparisons.filter((c) => c.status !== "compared")) {
      console.log(`  ${c.key.padEnd(64)} ${c.status}`);
    }
  }
  console.log(
    `\n${metrics.length} metrics, ${families.filter((f) => f.ok).length}/${families.length} families ok, ${overBudget.length} over budget (non-gating${gate ? " unless --gate check below" : ""})`,
  );
}

let exitCode = 0;
if (failedFamilies.length > 0) exitCode = 1;
if (gate && overBudget.length > 0) exitCode = 1;
if (gate && comparisons?.some((c) => c.regression)) exitCode = 1;
process.exit(exitCode);
