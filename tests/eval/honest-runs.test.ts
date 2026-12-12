// Contract: exit codes, report stamps, fake-provider refusal, grouped baseline diffs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeProvider } from "../../dist/providers/fake.js";
import { runEval } from "../../dist/eval/runner.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

function makeTask(tasksDir: string): void {
  const dir = join(tasksDir, "only-task");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "prompt.txt"), "do the thing\n");
  writeFileSync(join(dir, "check.cjs"), "process.exit(0);\n");
}

function doneProvider(): FakeProvider {
  return new FakeProvider([{ text: "done" }, { text: "done" }]);
}

async function stampRun(systemPrompt?: string) {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  try {
    makeTask(tasksDir);
    return await runEval({
      provider: doneProvider(),
      tasksDir,
      systemPrompt,
    });
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
}

test("report stamps git, version, prompt hash, and trials", async () => {
  const report = await stampRun();
  assert.match(report.gitCommit ?? "", /^[0-9a-f]{40}$/);
  assert.equal(typeof report.gitDirty, "boolean");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(report.version, pkg.version);
  assert.equal(report.trials, 1);
  assert.match(report.promptHash, /^[0-9a-f]{64}$/);

  const again = await stampRun();
  assert.equal(again.promptHash, report.promptHash);
  const other = await stampRun("a different system prompt");
  assert.notEqual(other.promptHash, report.promptHash);
});

test("compareBaseline groups trials per task without duplicates", async () => {
  const { compareBaseline } = await import("../../dist/eval/runner.js");
  const cur = {
    summary: { passRate: 0.5 },
    tasks: [
      { name: "a", pass: false },
      { name: "a", pass: false },
      { name: "b", pass: true },
      { name: "b", pass: true },
    ],
  } as any;
  const base = {
    summary: { passRate: 0.5 },
    tasks: [
      { name: "a", pass: true },
      { name: "b", pass: false },
    ],
  } as any;
  const cmp = compareBaseline(cur, base);
  assert.deepEqual(cmp.newlyFailing, ["a"]);
  assert.deepEqual(cmp.newlyPassing, ["b"]);
});

test("baseline snapshot stores one entry per task across trials", async () => {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  const outDir = mkdtempSync(join(tmpdir(), "evalout-"));
  try {
    makeTask(tasksDir);
    await runEval({
      provider: new FakeProvider([
        { text: "done" },
        { text: "done" },
        { text: "done" },
        { text: "done" },
      ]),
      tasksDir,
      outDir,
      trials: 2,
      writeBaseline: true,
    });
    const baseline = JSON.parse(
      readFileSync(join(outDir, "baseline.json"), "utf8"),
    );
    assert.equal(baseline.suites.regression.tasks.length, 1);
    assert.equal(baseline.suites.regression.tasks[0].pass, true);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("exitCodeForReport maps failures to 1 unless allowed", async () => {
  const { exitCodeForReport } = await import("../../dist/eval/runner.js");
  assert.equal(exitCodeForReport({ summary: { failed: 0 } } as any), 0);
  assert.equal(exitCodeForReport({ summary: { failed: 2 } } as any), 1);
  assert.equal(
    exitCodeForReport({ summary: { failed: 2 } } as any, {
      allowFail: true,
    }),
    0,
  );
});

test("eval script refuses fake provider fallback with exit 2", () => {
  const home = mkdtempSync(join(tmpdir(), "evalhome-"));
  try {
    const r = spawnSync(
      process.execPath,
      [
        "scripts/eval.mjs",
        "--provider",
        "definitely-not-configured",
        "--task",
        "whatever",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
        },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /fake provider/i);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("resolveEvalPin prefers explicit flags, then the pin, then defaults", async () => {
  const { resolveEvalPin } = await import("../../dist/eval/runner.js");
  assert.deepEqual(resolveEvalPin({ providers: { kilo: {} } }, "other", "m"), {
    provider: "other",
    model: "m",
  });
  assert.deepEqual(resolveEvalPin({ providers: { kilo: {} } }), {
    provider: "kilo",
    model: "meta/muse-ember-1.1:free",
  });
  assert.deepEqual(resolveEvalPin({ providers: {} }), {});
  assert.deepEqual(resolveEvalPin({}), {});
});
