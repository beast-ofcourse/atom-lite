// Regression: malformed manifests fail naming the task instead of degrading silently.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FakeProvider } from "../../dist/providers/fake.js";
import { runEval } from "../../dist/eval/runner.js";

function setupTask(
  manifest: string | null,
  opts: { check?: boolean } = {},
): string {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  const dir = join(tasksDir, "bad-task");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "prompt.txt"), "do the thing\n");
  if (opts.check !== false) {
    writeFileSync(join(dir, "check.cjs"), "process.exit(0);\n");
  }
  if (manifest !== null) {
    writeFileSync(join(dir, "manifest.json"), manifest);
  }
  return tasksDir;
}

function doneProvider(): FakeProvider {
  return new FakeProvider([{ text: "done" }, { text: "done" }]);
}

async function assertManifestRejected(manifest: string, pattern: RegExp) {
  const tasksDir = setupTask(manifest);
  try {
    await assert.rejects(
      runEval({ provider: doneProvider(), tasksDir }),
      pattern,
    );
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
}

test("invalid JSON manifest fails naming the task", async () => {
  await assertManifestRejected(
    "{not json",
    /bad-task.*manifest|manifest.*bad-task/,
  );
});

test("unknown suite value fails naming the task", async () => {
  await assertManifestRejected(
    JSON.stringify({ suite: "bogus" }),
    /bad-task.*suite|suite.*bad-task/,
  );
});

test("non-array graders fails naming the task", async () => {
  await assertManifestRejected(
    JSON.stringify({ graders: "nope" }),
    /bad-task.*graders|graders.*bad-task/,
  );
});

test("grader without a type fails naming the task", async () => {
  await assertManifestRejected(
    JSON.stringify({ graders: [{ name: "mystery" }] }),
    /bad-task.*grader|grader.*bad-task/,
  );
});

test("removed manifest limit fields fail naming the task", async () => {
  await assertManifestRejected(
    JSON.stringify({ maxTurns: 3 }),
    /bad-task.*maxTurns|maxTurns.*bad-task/,
  );
});

test("graders-only task without check.cjs runs and passes", async () => {
  const tasksDir = setupTask(
    JSON.stringify({
      suite: "regression",
      graders: [{ name: "made", type: "fileExists", path: "hello.txt" }],
    }),
    { check: false },
  );
  try {
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "w1",
            name: "write",
            arguments: { path: "hello.txt", content: "hi" },
          },
        ],
        usage: { input: 5, output: 1, total: 6 },
      },
      { text: "done", usage: { input: 5, output: 1, total: 6 } },
    ]);
    const report = await runEval({ provider, tasksDir });
    assert.equal(report.summary.passed, 1);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});

test("manifest without graders but with check.cjs still runs legacy path", async () => {
  const tasksDir = setupTask(JSON.stringify({ suite: "capability" }));
  try {
    const report = await runEval({ provider: doneProvider(), tasksDir });
    assert.equal(report.summary.passed, 1);
    assert.equal(report.tasks[0].suite, "capability");
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});
