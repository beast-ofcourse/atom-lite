// Regression for M2: the bash tool buffered the complete output in memory
// before writing the artifact. These tests pin that displayed output stays
// capped, the streamed artifact is complete, and retained memory is bounded
// by the cap rather than by total output (plus the adopt and close-flush
// paths that shared the old buffers).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { bashTool } from "../../dist/tools/index.js";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";
import type { ToolContext } from "../../dist/tools/types.js";

function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspace: process.cwd(),
    signal: new AbortController().signal,
    ...overrides,
  };
}

function artifactPath(content: string): string | undefined {
  return content.match(/outputPath: (\S+)/)?.[1];
}

test("bash retains memory bounded by the cap, not total output", async () => {
  const total = 64 * 1024 * 1024;
  const before = process.memoryUsage().heapUsed;
  let peak = before;
  const sampler = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  }, 5);
  sampler.unref();
  const r = await bashTool
    .execute(
      {
        id: "1",
        name: "bash",
        arguments: {
          command: `node -e "const b=Buffer.alloc(65536,120); for(let i=0;i<1024;i++) process.stdout.write(b)"`,
        },
      },
      ctx({ maxToolOutputBytes: 1024 }),
    )
    .finally(() => clearInterval(sampler));
  peak = Math.max(peak, process.memoryUsage().heapUsed);
  const path = artifactPath(r.content);
  try {
    assert.match(r.content, /OUTPUT_TRUNCATED/);
    assert.ok(path);
    const grown = peak - before;
    assert.ok(
      grown < 24 * 1024 * 1024,
      `retained heap grew ${(grown / 1048576).toFixed(1)} MiB for ${total / 1048576} MiB of output`,
    );
  } finally {
    if (path) unlinkSync(path);
  }
});

test("bash streams the complete output to the artifact while display stays capped", async () => {
  const chunk = 65536;
  const chunks = 64;
  const total = chunk * chunks;
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: {
        command: `node -e "const b=Buffer.alloc(${chunk},120); for(let i=0;i<${chunks};i++) process.stdout.write(b)"`,
      },
    },
    ctx({ maxToolOutputBytes: 1024 }),
  );
  const path = artifactPath(r.content);
  assert.ok(path);
  try {
    const shown = r.content.split("stdout:\n")[1] ?? "";
    assert.ok(Buffer.byteLength(shown, "utf8") <= 1026, `${shown.length}`);
    assert.ok(shown.length > 0);
    const artifact = readFileSync(path!);
    assert.equal(artifact.length, total);
    assert.ok(artifact.every((byte) => byte === 0x78));
  } finally {
    unlinkSync(path!);
  }
});

test("bash under the cap keeps its output and writes no artifact", async () => {
  const forwarded: string[] = [];
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: "printf 'alpha\\nbeta'" },
    },
    ctx({
      maxToolOutputBytes: 1000,
      onToolOutput: (_call, _stream, text) => forwarded.push(text),
    }),
  );
  assert.match(r.content, /stdout:\nalpha\nbeta/);
  assert.doesNotMatch(r.content, /OUTPUT_TRUNCATED/);
  assert.doesNotMatch(r.content, /outputPath:/);
  assert.equal(forwarded.join(""), "alpha\nbeta");
});

test("foreground timeout adopts without inlining the full output", async () => {
  if (process.platform === "win32") return;
  const mgr = new BackgroundTaskManager();
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: {
        command: "head -c 200000 /dev/zero | tr '\\0' x; sleep 0.4",
        timeout_ms: 250,
      },
    },
    ctx({
      backgroundTasks: mgr,
      maxBashTimeMs: 5000,
      maxToolOutputBytes: 1024,
    }),
  );
  const parsed = JSON.parse(r.content);
  assert.equal(parsed.status, "running");
  assert.equal(parsed.timed_out, true);
  assert.equal(parsed.timeout_ms, 250);
  assert.ok(parsed.outputPath);
  assert.ok(r.content.length < 4096, `content ${r.content.length}`);
  const done = await mgr.wait(parsed.task_id, 5000);
  assert.equal(done?.status, "completed");
  assert.ok((done?.output.length ?? 0) <= 30000);
  assert.ok(done?.outputPath);
});

test("bash flushes decoder and forward buffers at close", async () => {
  const forwarded: string[] = [];
  const partial = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: {
        command: `node -e "process.stdout.write(Buffer.from('é').subarray(0,1))"`,
      },
    },
    ctx(),
  );
  assert.match(partial.content, /stdout:\n\uFFFD/);

  const tail = await bashTool.execute(
    {
      id: "2",
      name: "bash",
      arguments: { command: "printf 'tail-without-newline'" },
    },
    ctx({ onToolOutput: (_call, _stream, text) => forwarded.push(text) }),
  );
  assert.match(tail.content, /stdout:\ntail-without-newline/);
  assert.equal(forwarded.join(""), "tail-without-newline");
});

test("bash collapses carriage-return progress output while keeping the raw artifact", async () => {
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: {
        command: `node -e "process.stdout.write('10%\\r100%\\nfinal line\\n'); for(let i=0;i<200;i++) process.stdout.write('noise line '+i+'\\n')"`,
      },
    },
    ctx({ maxToolOutputBytes: 2048 }),
  );
  const path = artifactPath(r.content);
  assert.ok(path);
  try {
    assert.match(r.content, /stdout:\n100%\nfinal line/);
    assert.doesNotMatch(r.content, /10%/);
    assert.ok(!r.content.includes("\r"));
    assert.ok(readFileSync(path, "utf8").includes("10%\r100%\n"));
  } finally {
    unlinkSync(path);
  }
});

test("bash reports the effective timeout when a foreground command times out", async () => {
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: {
        command: `node -e "setInterval(() => {}, 1000)"`,
        timeout_ms: 50,
      },
    },
    ctx({ maxBashTimeMs: 5000 }),
  );
  assert.equal(r.isError, true);
  assert.match(r.content, /timed_out: true/);
  assert.match(r.content, /timeout_ms: 50/);
});

test("bash description states the timeout contract", () => {
  assert.match(bashTool.definition.description, /120000 ms/);
  assert.match(bashTool.definition.description, /timeout_ms/);
});

test("oversized output keeps the end, where failures are reported", async () => {
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: {
        command: `node -e "process.stdout.write('HEAD-LINE\\n'); for(let i=0;i<20000;i++) process.stdout.write('noise line '+i+'\\n'); process.stdout.write('FAIL src/app.ts:42 expected 1 got 2\\n')"`,
      },
    },
    ctx({ maxToolOutputBytes: 4096 }),
  );
  const path = artifactPath(r.content);
  try {
    assert.match(r.content, /HEAD-LINE/);
    assert.match(r.content, /output tail:/);
    assert.match(r.content, /FAIL src\/app\.ts:42/);
    assert.ok(
      r.content.length < 6000,
      `result should stay near the cap, got ${r.content.length}`,
    );
  } finally {
    if (path) unlinkSync(path);
  }
});
