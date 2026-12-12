#!/usr/bin/env node
/**
 * Microbenches for costs the family benches do not isolate: process floor,
 * module import time, long-history context/attribution/serialization,
 * session listing/resume at seeded scale, search in a fixture repo, and
 * typecheck/build wall time. Run directly or via scripts/bench-all.mjs.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const jsonMode = process.argv.includes("--json");
const skipBuild = process.argv.includes("--skip-build");
const ROOT = join(import.meta.dirname, "..");
const RUNS = 5;

function sorted(xs) {
  return [...xs].sort((a, b) => a - b);
}
function median(xs) {
  const s = sorted(xs);
  return s[Math.floor(s.length / 2)];
}
function p95(xs) {
  const s = sorted(xs);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
}
const round = (v) => Number(v.toFixed(2));

function spawnTimed(args, opts = {}) {
  const started = performance.now();
  const r = spawnSync(args[0], args.slice(1), {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
  return {
    elapsedMs: performance.now() - started,
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

async function benchAsync(fn, runs = 7) {
  await fn();
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn(i);
    samples.push(performance.now() - t);
  }
  return samples;
}

const metrics = [];
function record(name, samples, extra = {}) {
  // Every metric carries its floor and overhead-above-floor consistently:
  // spawn-based metrics pass the empty-node floor, in-process metrics use a
  // zero floor (their median is the overhead over doing nothing).
  const { floorMs: floor = 0, ...rest } = extra;
  const medianMs = round(median(samples));
  metrics.push({
    name,
    medianMs,
    p95Ms: round(p95(samples)),
    runs: samples.length,
    floorMs: round(floor),
    overheadMs: round(medianMs - floor),
    ...rest,
  });
}

// Empty-process floor: what spawning Node itself costs on this machine.
const floorSamples = [];
for (let i = 0; i < RUNS; i++) {
  floorSamples.push(spawnTimed([process.execPath, "-e", ""]).elapsedMs);
}
record("empty node process (floor)", floorSamples, {
  floorMs: median(floorSamples),
});
const floorMs = median(floorSamples);

// Module import time, measured inside the child so spawn cost is excluded.
for (const rel of [
  "dist/index.js",
  "dist/agent/loop.js",
  "dist/tools/index.js",
]) {
  const samples = [];
  for (let i = 0; i < 3; i++) {
    const r = spawnTimed([
      process.execPath,
      "--input-type=module",
      "-e",
      `const t = performance.now(); await import("./${rel}"); console.log(performance.now() - t);`,
    ]);
    if (r.status !== 0)
      throw new Error(`import probe failed for ${rel}: ${r.stderr}`);
    samples.push(Number(r.stdout.trim()));
  }
  record(`import ${rel}`, samples);
}

// Long-history context work at ~1.3 MB of history.
const { ContextManager } = await import("../dist/context/manager.js");
const { attributeMessages } = await import("../dist/context/attribution.js");
const { serializeBody } = await import("../dist/providers/serialization.js");
const { JsonlSessionStore } = await import("../dist/sessions/store.js");
const { formatSessionList } = await import("../dist/sessions/search.js");
const { grepTool, globTool } = await import("../dist/tools/index.js");

const dir = mkdtempSync(join(tmpdir(), "atom-micro-bench-"));
try {
  const pad = "lorem ipsum dolor sit amet ".repeat(24);
  const history = Array.from({ length: 2000 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `${pad} ${i}` }],
  }));
  const signal = new AbortController().signal;
  const cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 1_000_000,
    reserveOutputTokens: 1000,
    compactAtPercent: 99,
    maxProjectInstructionBytes: 30000,
    provider: { id: "bench", generate: async () => ({}) },
    model: "bench-model",
  });

  const coldStart = performance.now();
  const built = await cm.build(dir, history, signal);
  record("context build 2000 msgs (cold)", [performance.now() - coldStart], {
    runs: 1,
  });
  record(
    "context build 2000 msgs (warm)",
    await benchAsync(() => cm.build(dir, history, signal)),
  );
  record(
    "attribution 2000 msgs",
    await benchAsync(() => attributeMessages(built, "bench-micro")),
  );
  const body = { model: "bench-model", messages: built, tools: [] };
  record(
    "request serialization 2000 msgs",
    await benchAsync(() => serializeBody(body)),
  );

  // Session listing/resume over a seeded store.
  const storeRoot = join(dir, "sessions");
  const store = new JsonlSessionStore({ rootDir: storeRoot });
  const workspace = join(dir, "ws");
  mkdirSync(workspace, { recursive: true });
  const ids = [];
  for (let s = 0; s < 30; s++) {
    const session = store.create({ workspace, id: `seed-${s}` });
    for (let i = 0; i < 150; i++) {
      session.appendMessage({
        role: i % 2 === 0 ? "user" : "assistant",
        content: [
          { type: "text", text: `${"session pad ".repeat(25)} ${s}-${i}` },
        ],
      });
    }
    await session.flush();
    session.releaseLock();
    ids.push(session.id);
  }
  record(
    "session listing, 30 seeded sessions",
    await benchAsync(() => store.listSessions(workspace), RUNS),
  );
  let resumeIndex = 0;
  record(
    "session resume (parse one seeded log)",
    await benchAsync(() => {
      const session = store.resumeSession(ids[resumeIndex++ % ids.length]);
      if (!session || session.messages.length === 0)
        throw new Error("resume parsed no messages");
      session.releaseLock();
    }, RUNS),
  );

  // Large-log listing: 30 logs past the full-parse window (~18MB total)
  // with rename/directory metadata in the middle of each log. Listing must
  // find that metadata and carry exact counts; the CLI form also formats
  // rows (which reads messageCount) without a second read of any log.
  const largeRoot = join(dir, "large-sessions");
  mkdirSync(largeRoot, { recursive: true });
  const largeStore = new JsonlSessionStore({ rootDir: largeRoot });
  const largeFiller = "filler text ".repeat(30);
  for (let s = 0; s < 30; s++) {
    const id = `large-${s}`;
    const lines = [
      JSON.stringify({
        type: "session_started",
        timestamp: "2026-01-01T00:00:00.000Z",
        sessionId: id,
        seq: 1,
        workspace: "/start",
        provider: "kilo",
      }),
      JSON.stringify({
        type: "user_message",
        timestamp: "2026-01-01T00:01:00.000Z",
        sessionId: id,
        seq: 2,
        message: {
          role: "user",
          content: [{ type: "text", text: "original question" }],
        },
      }),
    ];
    let seq = 3;
    for (let i = 0; i < 700; i++)
      lines.push(
        JSON.stringify({
          type: "assistant_message",
          timestamp: "2026-01-01T00:10:00.000Z",
          sessionId: id,
          seq: seq++,
          message: {
            role: "assistant",
            content: [{ type: "text", text: largeFiller }],
          },
        }),
      );
    lines.push(
      JSON.stringify({
        type: "session_renamed",
        timestamp: "2026-01-01T00:20:00.000Z",
        sessionId: id,
        seq: seq++,
        title: `Mid Title ${s}`,
      }),
      JSON.stringify({
        type: "session_directory_changed",
        timestamp: "2026-01-01T00:21:00.000Z",
        sessionId: id,
        seq: seq++,
        directory: "/moved",
      }),
    );
    for (let i = 0; i < 700; i++)
      lines.push(
        JSON.stringify({
          type: "assistant_message",
          timestamp: "2026-01-01T00:25:00.000Z",
          sessionId: id,
          seq: seq++,
          message: {
            role: "assistant",
            content: [{ type: "text", text: largeFiller }],
          },
        }),
      );
    lines.push(
      JSON.stringify({
        type: "user_message",
        timestamp: "2026-01-01T00:30:00.000Z",
        sessionId: id,
        seq: seq++,
        message: {
          role: "user",
          content: [{ type: "text", text: "last question" }],
        },
      }),
    );
    writeFileSync(join(largeRoot, `${id}.jsonl`), lines.join("\n") + "\n");
  }
  const largeProbe = largeStore.list("/moved");
  if (
    largeProbe.length !== 30 ||
    largeProbe.some(
      (entry) =>
        !entry.title.startsWith("Mid Title") ||
        entry.workspace !== "/moved" ||
        entry.messageCount !== 1402,
    )
  )
    throw new Error(
      `large-log listing probe failed: ${JSON.stringify(largeProbe[0])}`,
    );
  record(
    "session listing, 30 large seeded sessions",
    await benchAsync(() => largeStore.list(), RUNS),
  );
  record(
    "session CLI list, 30 large seeded (counts formatted)",
    await benchAsync(() => formatSessionList(largeStore.list()), RUNS),
  );

  // Search in a fixture repo.
  const fixture = join(dir, "repo");
  for (let f = 0; f < 120; f++) {
    const fileDir = join(fixture, "src", `pkg-${f % 10}`);
    mkdirSync(fileDir, { recursive: true });
    const lines = Array.from({ length: 40 }, (_, i) =>
      f % 40 === 0 && i === 3
        ? "const needle = 'NEEDLE_BENCH_X';"
        : `export const v${f}_${i} = ${i};`,
    );
    writeFileSync(join(fileDir, `file-${f}.ts`), lines.join("\n") + "\n");
  }
  const ctx = { workspace: fixture, signal, maxToolOutputBytes: 30_000 };
  record(
    "grep needle in fixture repo (120 files)",
    await benchAsync(
      () =>
        grepTool.execute(
          { id: "g", name: "grep", arguments: { pattern: "NEEDLE_BENCH_X" } },
          ctx,
        ),
      RUNS,
    ),
  );
  record(
    "glob **/*.ts in fixture repo (120 files)",
    await benchAsync(
      () =>
        globTool.execute(
          { id: "gl", name: "glob", arguments: { pattern: "**/*.ts" } },
          ctx,
        ),
      RUNS,
    ),
  );

  // Developer-loop wall time.
  const tscBin = join(ROOT, "node_modules/.bin/tsc");
  const tsc = existsSync(tscBin) ? tscBin : "npx";
  const tscArgs = tsc === "npx" ? ["tsc"] : [];
  const typecheck = spawnTimed([
    tsc,
    ...tscArgs,
    "--noEmit",
    "-p",
    "tsconfig.json",
  ]);
  record("typecheck (tsc --noEmit)", [typecheck.elapsedMs], {
    runs: 1,
    floorMs,
    ...(typecheck.status !== 0
      ? { error: typecheck.stderr.trim().split("\n")[0] }
      : {}),
  });

  if (!skipBuild) {
    const outDir = join(dir, "build-out");
    const build = spawnTimed([
      tsc,
      ...tscArgs,
      "-p",
      "tsconfig.json",
      "--outDir",
      outDir,
    ]);
    record("build (tsc to temp dir)", [build.elapsedMs], {
      runs: 1,
      floorMs,
      ...(build.status !== 0
        ? { error: build.stderr.trim().split("\n")[0] }
        : {}),
    });
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const report = {
  generatedAt: new Date().toISOString(),
  floorMs: round(floorMs),
  metrics,
};
if (jsonMode) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(
    `atom-lite micro benches (empty-node floor ${round(floorMs)}ms)\n`,
  );
  for (const m of metrics) {
    console.log(
      `${m.name.padEnd(48)} median ${String(m.medianMs).padStart(9)} ms  p95 ${m.p95Ms} ms  runs ${m.runs}` +
        (m.floorMs > 0
          ? `  overhead ${m.overheadMs} ms (floor ${m.floorMs} ms)`
          : ""),
    );
  }
}
