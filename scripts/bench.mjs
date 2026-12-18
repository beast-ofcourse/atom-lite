#!/usr/bin/env node
/**
 * Non-gating performance report. Budgets are printed for visibility; the
 * process always exits 0 so CI does not flake on shared hardware.
 *
 * Run: npm run bench   (BENCH_RUNS=25 for more samples)
 */
import { performance } from "node:perf_hooks";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { Container, Text } from "@earendil-works/pi-tui";
import {
  readTool,
  writeTool,
  editTool,
  bashTool,
} from "../dist/tools/index.js";
import { defaultShell } from "../dist/security/process.js";
import { Transcript } from "../dist/cli/transcript.js";
import { StreamText } from "../dist/cli/stream-text.js";
import { ThinkingBlock } from "../dist/cli/thinking-block.js";
import {
  measureLoopGap,
  LOOP_GAP_BUDGET_MS,
  LOOP_GAP_SEED_MESSAGES,
} from "./loop-gap-scenario.mjs";

const jsonMode = process.argv.includes("--json");
const RUNS = Math.max(3, Number(process.env.BENCH_RUNS ?? 15));
const ROOT = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "atom-bench-"));
const signal = new AbortController().signal;
const ctx = {
  workspace: dir,
  signal,
  maxBashTimeMs: 10_000,
  maxToolOutputBytes: 30_000,
};

const results = [];
function record(name, value, unit, budget) {
  results.push({ name, value, unit, budget });
}
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
async function bench(fn, runs = RUNS) {
  for (let i = 0; i < Math.min(3, runs); i++) await fn(i);
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn(i);
    samples.push(performance.now() - t);
  }
  return median(samples);
}

// 1 MiB of ~100-byte lines.
const line = "x".repeat(96) + "\n";
const big = line.repeat(Math.ceil((1024 * 1024) / line.length));
const bigPath = join(dir, "big.txt");
writeFileSync(bigPath, big);
const bigEdit = big.slice(0, 4096) + "NEEDLE" + big.slice(4096 + 6);
const editSource = join(dir, "edit-source.txt");
writeFileSync(editSource, bigEdit);

if (!jsonMode) {
  console.log(
    `atom-lite bench (${RUNS} runs, ${(big.length / 1024).toFixed(0)} KiB file)\n`,
  );
}

// --- tool overhead ---------------------------------------------------------
const rawRead = await bench(() => readFileSync(bigPath));
const fullRead = await bench(() =>
  readTool.execute(
    { id: "r", name: "read", arguments: { path: "big.txt" } },
    ctx,
  ),
);
record("read full (tool)", fullRead, "ms", null);
record("read full overhead vs readFileSync", fullRead - rawRead, "ms", 5);

const partialRead = await bench(() =>
  readTool.execute(
    {
      id: "r",
      name: "read",
      arguments: { path: "big.txt", offset: 5000, limit: 50 },
    },
    ctx,
  ),
);
record("read 50 lines (tool)", partialRead, "ms", null);
record("read partial overhead vs readFileSync", partialRead - rawRead, "ms", 5);

// Large-file paging: bounded memory, early exit, tail and negative offsets.
const largePath = join(dir, "large.txt");
writeFileSync(largePath, big.repeat(32));
const readToolCall = (args) =>
  readTool.execute({ id: "r", name: "read", arguments: args }, ctx);
record(
  "read 32 MiB first page (tool)",
  await bench(() => readToolCall({ path: "large.txt" })),
  "ms",
  null,
);
record(
  "read 32 MiB middle page (tool)",
  await bench(() =>
    readToolCall({ path: "large.txt", offset: 200_000, limit: 50 }),
  ),
  "ms",
  null,
);
record(
  "read 32 MiB past-end tail (tool)",
  await bench(() => readToolCall({ path: "large.txt", offset: 99_999_999 })),
  "ms",
  null,
);
record(
  "read 32 MiB negative offset (tool)",
  await bench(() => readToolCall({ path: "large.txt", offset: -50 })),
  "ms",
  null,
);

const manyDir = join(dir, "many");
mkdirSync(manyDir);
for (let i = 0; i < 1000; i++) writeFileSync(join(manyDir, `f${i}.txt`), "");
record(
  "read directory 1000 entries (tool)",
  await bench(() => readToolCall({ path: "many" })),
  "ms",
  null,
);

const newContent = big;
const rawWrite = await bench((i) => {
  const p = join(dir, `raw-${i}.txt`);
  const tmp = p + ".tmp";
  writeFileSync(tmp, newContent);
  renameSync(tmp, p);
});
const toolWrite = await bench((i) =>
  writeTool.execute(
    {
      id: "w",
      name: "write",
      arguments: { path: `tool-${i}.txt`, content: newContent },
    },
    ctx,
  ),
);
record("write 1 MiB (tool)", toolWrite, "ms", null);
record("write overhead vs rename", toolWrite - rawWrite, "ms", 5);

const rawEdit = await bench((i) => {
  const p = join(dir, `raw-edit-${i}.txt`);
  copyFileSync(editSource, p);
  const text = readFileSync(p, "utf8").replace("NEEDLE", "CHANGED");
  const tmp = p + ".tmp";
  writeFileSync(tmp, text);
  renameSync(tmp, p);
});
const toolEdit = await bench((i) => {
  const p = `tool-edit-${i}.txt`;
  copyFileSync(editSource, join(dir, p));
  return editTool.execute(
    {
      id: "e",
      name: "edit",
      arguments: { path: p, old_string: "NEEDLE", new_string: "CHANGED" },
    },
    ctx,
  );
});
record("edit 1 MiB (tool)", toolEdit, "ms", null);
record("edit overhead vs read/replace/rename", toolEdit - rawEdit, "ms", 5);

const rawBash = await bench(
  () =>
    new Promise((resolve) => {
      const child = spawn(defaultShell(), ["-c", "true"], {
        cwd: dir,
        env: process.env,
      });
      child.on("close", resolve);
    }),
);
const toolBash = await bench(() =>
  bashTool.execute(
    { id: "b", name: "bash", arguments: { command: "true" } },
    ctx,
  ),
);
record("bash (tool)", toolBash, "ms", null);
record("bash overhead vs raw shell", toolBash - rawBash, "ms", 10);

// --- startup ---------------------------------------------------------------
const startup = await bench(
  () => {
    const r = spawnSync(
      process.execPath,
      [join(ROOT, "dist/cli/main.js"), "--version"],
      {
        cwd: ROOT,
        encoding: "utf8",
      },
    );
    if (r.status !== 0) throw new Error(r.stderr);
  },
  Math.min(RUNS, 7),
);
record("startup (--version)", startup, "ms", 300);

// A real user invocation: spawn the CLI, note when the first byte of output
// arrives, and when the process actually exits. Time to first output covers
// the import graph; total wall covers the exit path after the work is done.
const runCli = (args, stdinText) =>
  new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(
      process.execPath,
      [join(ROOT, "dist/cli/main.js"), ...args],
      {
        cwd: ROOT,
        stdio: ["pipe", "pipe", "ignore"],
        // Benchmarks are automated runs: keep them out of the telemetry
        // dataset and their timing free of telemetry I/O.
        env: { ...process.env, ATOM_LITE_TELEMETRY: "0" },
      },
    );
    let firstOutput = 0;
    child.stdout.on("data", () => {
      if (!firstOutput) firstOutput = performance.now() - started;
    });
    child.on("error", reject);
    child.on("close", () => {
      const total = performance.now() - started;
      resolve({ firstOutput: firstOutput || total, total });
    });
    child.stdin.end(stdinText ?? "");
  });

const startupRuns = Math.min(RUNS, 5);
const listSessions = await bench(
  async () => (await runCli(["--list-sessions"])).total,
  startupRuns,
);
record("startup (--list-sessions)", listSessions, "ms", 900);

const oneShotArgs = ["--provider", "fake", "--no-session", "--json"];
const oneShotFirst = await bench(
  async () => (await runCli(oneShotArgs, "hi")).firstOutput,
  startupRuns,
);
record("startup (one-shot, first output)", oneShotFirst, "ms", 1000);

const oneShotTotal = await bench(
  async () => (await runCli(oneShotArgs, "hi")).total,
  startupRuns,
);
record("startup (one-shot, total)", oneShotTotal, "ms", 2500);

// --- frame build -----------------------------------------------------------
const oneK = new Container();
for (let i = 0; i < 1000; i++) oneK.addChild(new Text(`line ${i}`));
const firstFrame = await bench(() => oneK.render(120), 1);
const warmFrame = await bench(() => oneK.render(120), 20);
record("frame build, 1k components (first)", firstFrame, "ms", 16);
record("frame build, 1k components (cached)", warmFrame, "ms", 16);

const transcript = new Transcript();
const stream = new StreamText(transcript);
let maxAppend = 0;
const textLines = 10_000;
for (let i = 0; i < textLines; i++) {
  const t = performance.now();
  stream.append(`streamed line ${i} padding\n`);
  maxAppend = Math.max(maxAppend, performance.now() - t);
}
const streamFrame = await bench(() => transcript.container.render(120), 10);
record("stream append max, 10k lines", maxAppend, "ms", 16);
record("frame build, 10k streamed lines", streamFrame, "ms", 16);

// Uncached frame rebuild with a live buffer near its cap. The 10k stream above
// leaves the live Markdown holding the tail; a delta keeps it near the cap.
stream.append("live delta line padding\n".repeat(20));
const streamLiveFrame = await bench(
  () => {
    transcript.invalidate();
    return transcript.container.render(120);
  },
  Math.max(5, Math.min(RUNS, 10)),
);
record("stream frame, live 200 lines (uncached)", streamLiveFrame, "ms", 16);

const thinking = new ThinkingBlock();
const thinkingLine =
  "reasoning line with enough words to wrap across the pane\n";
for (let i = 0; i < 4000; i++) thinking.append(thinkingLine);
thinking.render(120);
const thinkingFrame = await bench(() => {
  thinking.append("more thinking text ");
  return thinking.render(120);
});
record("thinking frame, 4k sealed lines", thinkingFrame, "ms", 16);

// --- agent loop gap ---------------------------------------------------------
const loopGapName = `agent loop gap (${LOOP_GAP_SEED_MESSAGES} msg seed)`;

for (let i = 0; i < Math.min(3, RUNS); i++) {
  await measureLoopGap({ workspace: ROOT });
}
const loopGapAll = [];
const loopGapPerRunMedians = [];
for (let i = 0; i < RUNS; i++) {
  const { gaps } = await measureLoopGap({ workspace: ROOT });
  loopGapAll.push(...gaps);
  loopGapPerRunMedians.push(median(gaps));
}
record(loopGapName, median(loopGapPerRunMedians), "ms", LOOP_GAP_BUDGET_MS);
record(`${loopGapName} max`, Math.max(...loopGapAll), "ms", null);

// --- report ----------------------------------------------------------------
if (jsonMode) {
  console.log(
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        runs: RUNS,
        metrics: results.map((r) => ({
          name: r.name,
          medianMs: Number(r.value.toFixed(2)),
          unit: r.unit,
          budgetMs: r.budget,
        })),
      },
      null,
      2,
    ),
  );
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}
const pad = (s, n) => String(s).padEnd(n);
const num = (v) => (v >= 10 ? v.toFixed(1) : v.toFixed(2));
console.log(pad("metric", 42) + pad("value", 12) + "budget");
console.log("-".repeat(70));
for (const r of results) {
  const over = r.budget !== null && r.value > r.budget ? "  OVER" : "";
  console.log(
    pad(r.name, 42) +
      pad(`${num(r.value)} ${r.unit}`, 12) +
      (r.budget !== null ? `<= ${r.budget} ${r.unit}${over}` : "-"),
  );
}
console.log(
  `\nnon-gating: ${results.filter((r) => r.budget !== null && r.value > r.budget).length} over budget`,
);

rmSync(dir, { recursive: true, force: true });
process.exit(0);
