#!/usr/bin/env node
/**
 * Non-gating fan-out overhead benchmark: N scripted in-process subagent jobs
 * through BackgroundTaskManager versus N spawned node worker processes.
 * Runs in shared direct mode because this benchmark measures overhead, not
 * isolation. Timing never fails the build; it always exits 0.
 *
 * Run: npm run bench:subagents   (BENCH_JOBS=4 BENCH_RUNS=7)
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { BackgroundTaskManager } from "../dist/runtime/background-tasks.js";
import { AgentRuntime } from "../dist/agent/loop.js";
import { InMemorySession } from "../dist/sessions/store.js";
import { FakeProvider } from "../dist/providers/fake.js";
import { readTool } from "../dist/tools/index.js";

const JOBS = Math.max(1, Number(process.env.BENCH_JOBS ?? 4));
const RUNS = Math.max(3, Number(process.env.BENCH_RUNS ?? 7));
const MAX_CONCURRENT = 4;
const TIMEOUT_MS = 60_000;
const SPAWN_SCRIPT =
  "const fs=require('node:fs');const s=fs.readFileSync('src/greeting.js','utf8');process.stdout.write(String(s.length))";

const root = mkdtempSync(join(tmpdir(), "atom-subagent-bench-"));
const workspace = join(root, "workspace");
mkdirSync(join(workspace, "src"), { recursive: true });
writeFileSync(
  join(workspace, "src", "greeting.js"),
  "export function greeting(name) {\n  return `Hello, ${name}!`;\n}\n",
);
writeFileSync(join(workspace, "package.json"), '{ "type": "module" }\n');
execFileSync("git", ["init", "-q"], { cwd: workspace, stdio: "ignore" });
execFileSync("git", ["add", "-A"], { cwd: workspace, stdio: "ignore" });
execFileSync(
  "git",
  [
    "-c",
    "user.name=bench",
    "-c",
    "user.email=bench@localhost",
    "commit",
    "-q",
    "-m",
    "initial",
  ],
  { cwd: workspace, stdio: "ignore" },
);

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round(ms) {
  return Number(ms.toFixed(2));
}

async function bench(fn) {
  for (let i = 0; i < Math.min(2, RUNS); i++) await fn();
  const samples = [];
  for (let i = 0; i < RUNS; i++) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  return median(samples);
}

function scriptedRuntime() {
  const provider = new FakeProvider(
    [
      {
        toolCalls: [
          {
            id: "read-1",
            name: "read",
            arguments: { path: "src/greeting.js" },
          },
        ],
      },
      { text: "worker finished" },
    ],
    { strict: true },
  );
  return new AgentRuntime({
    provider,
    model: "fake-model",
    workspace,
    tools: [readTool],
    mode: "yolo",
  });
}

async function inProcessFanOut() {
  const manager = new BackgroundTaskManager();
  manager.registerProducer("subagent", async () => {
    const runtime = scriptedRuntime();
    const session = new InMemorySession(
      `bench-${Math.random().toString(36).slice(2)}`,
      workspace,
      "fake",
    );
    await runtime.runAgentTurn(
      "Read src/greeting.js and report what it exports.",
      session,
      new AbortController().signal,
    );
    return "worker finished";
  });
  for (let offset = 0; offset < JOBS; offset += MAX_CONCURRENT) {
    const batch = [];
    for (let i = offset; i < Math.min(offset + MAX_CONCURRENT, JOBS); i++) {
      batch.push(
        manager.startProducedJob("subagent", {
          prompt: "Read src/greeting.js and report what it exports.",
        }),
      );
    }
    for (const job of batch) {
      const done = await manager.wait(job.id, TIMEOUT_MS);
      if (!done || done.status !== "completed") {
        throw new Error(
          `in-process job ${job.id} did not complete: ${done?.status ?? "missing"}`,
        );
      }
    }
  }
}

function spawnWorker() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", SPAWN_SCRIPT], {
      cwd: workspace,
      stdio: "ignore",
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`spawned worker exited ${code}`)),
    );
  });
}

async function spawnFanOut() {
  await Promise.all(Array.from({ length: JOBS }, spawnWorker));
}

try {
  const inProcessMs = await bench(inProcessFanOut);
  const spawnMs = await bench(spawnFanOut);
  console.log(
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        nonGating: true,
        mode: "shared",
        jobs: JOBS,
        runs: RUNS,
        inProcess: {
          medianMs: round(inProcessMs),
          perJobMs: round(inProcessMs / JOBS),
        },
        spawn: {
          medianMs: round(spawnMs),
          perJobMs: round(spawnMs / JOBS),
        },
        spawnToInProcessRatio: round(spawnMs / inProcessMs),
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
