// Regression: hung trials must time out and bounded jobs must keep deterministic order.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FakeProvider } from "../../dist/providers/fake.js";
import { runEval } from "../../dist/eval/runner.js";

function makeTask(tasksDir: string, name: string): void {
  const dir = join(tasksDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "prompt.txt"), "do the thing\n");
  writeFileSync(join(dir, "check.cjs"), "process.exit(0);\n");
}

function hangOnceProvider(): any {
  const fake = new FakeProvider(
    [{ text: "done" }, { text: "done" }, { text: "done" }],
    { stream: true },
  );
  let calls = 0;
  return {
    id: "hang-once",
    stream: (request: any) => {
      calls += 1;
      if (calls === 1) {
        return (async function* () {
          await new Promise<void>((resolvePromise, rejectPromise) => {
            const timer = setTimeout(resolvePromise, 60000);
            request.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              const err = new Error("aborted");
              err.name = "AbortError";
              rejectPromise(err);
            });
          });
          yield { type: "text", text: "late" };
        })();
      }
      return fake.stream!(request);
    },
  };
}

test("trial timeout aborts a hung trial and later tasks still run", async () => {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  try {
    makeTask(tasksDir, "aaa-hangs");
    makeTask(tasksDir, "zzz-works");
    const started = Date.now();
    const report = await runEval({
      provider: hangOnceProvider(),
      tasksDir,
      trialTimeoutMs: 100,
    });
    assert.ok(Date.now() - started < 10000, "run must not wait for the hang");
    assert.equal(report.summary.total, 2);
    assert.equal(report.summary.failed, 1);
    assert.equal(report.summary.passed, 1);
    const timedOut = report.tasks.find((t) => !t.pass);
    assert.match(timedOut?.error ?? "", /timeout|aborted|abort/i);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});

test("a timed-out trial fails even when its graders would pass", async () => {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  try {
    const dir = join(tasksDir, "grader-timeout");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "prompt.txt"), "do the thing\n");
    writeFileSync(join(dir, "present.txt"), "here\n");
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        graders: [
          { name: "file present", type: "fileExists", path: "present.txt" },
        ],
      }),
    );
    const report = await runEval({
      provider: hangOnceProvider(),
      tasksDir,
      trialTimeoutMs: 100,
    });
    assert.equal(report.summary.failed, 1);
    const trial = report.tasks[0];
    assert.equal(trial.pass, false);
    assert.match(trial.error ?? "", /timeout/i);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});

test("jobs option keeps deterministic task and trial order", async () => {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  try {
    makeTask(tasksDir, "a-task");
    makeTask(tasksDir, "b-task");
    makeTask(tasksDir, "c-task");
    const fake = new FakeProvider(
      Array.from({ length: 12 }, () => ({ text: "done" })),
      { stream: true },
    );
    let active = 0;
    let maxActive = 0;
    const provider: any = {
      id: "slow-fake",
      stream: async function* (request: any) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          await new Promise((r) => setTimeout(r, 50));
          yield* fake.stream!(request);
        } finally {
          active -= 1;
        }
      },
    };
    const report = await runEval({
      provider,
      tasksDir,
      trials: 2,
      jobs: 3,
    });
    assert.ok(maxActive >= 2, `expected parallelism, maxActive=${maxActive}`);
    assert.equal(report.summary.passed, 6);
    assert.deepEqual(
      report.tasks.map((t) => `${t.name}#${t.trialIndex}`),
      ["a-task#1", "a-task#2", "b-task#1", "b-task#2", "c-task#1", "c-task#2"],
    );
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});
