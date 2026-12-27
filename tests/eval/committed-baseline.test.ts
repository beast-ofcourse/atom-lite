// Contract: committed baseline identity, write guards, and incomparable exit state.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FakeProvider } from "../../dist/providers/fake.js";
import { exitCodeForReport, runEval } from "../../dist/eval/runner.js";

const PIN = "subq-savant-1.4";

function makeTask(tasksDir: string): void {
  const dir = join(tasksDir, "sample");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "prompt.txt"), "do it\n");
  writeFileSync(join(dir, "check.cjs"), "process.exit(0);\n");
}

function subqStub(): any {
  const fake = new FakeProvider(
    Array.from({ length: 8 }, () => ({ text: "done" })),
    { stream: true },
  );
  return { id: "subq", stream: (req: any) => fake.stream!(req) };
}

function setup() {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  const dir = mkdtempSync(join(tmpdir(), "evalbase-"));
  makeTask(tasksDir);
  return { tasksDir, baselineFile: join(dir, "baseline.json"), dir };
}

test("baseline write refused when resolved provider is not the pin", async () => {
  const { tasksDir, baselineFile, dir } = setup();
  try {
    await assert.rejects(
      runEval({
        provider: new FakeProvider([{ text: "done" }]),
        tasksDir,
        trials: 3,
        writeBaseline: true,
        baselineFile,
      }),
      /refusing to write baseline/,
    );
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("baseline write refused below three trials and for filtered runs", async () => {
  const { tasksDir, baselineFile, dir } = setup();
  try {
    await assert.rejects(
      runEval({
        provider: subqStub(),
        model: PIN,
        tasksDir,
        trials: 1,
        writeBaseline: true,
        baselineFile,
      }),
      /refusing to write baseline.*trials/i,
    );
    await assert.rejects(
      runEval({
        provider: subqStub(),
        model: PIN,
        tasksDir,
        trials: 3,
        taskFilter: "sample",
        writeBaseline: true,
        baselineFile,
      }),
      /refusing to write baseline/,
    );
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pinned full run writes baseline with identity metadata", async () => {
  const { tasksDir, baselineFile, dir } = setup();
  try {
    await runEval({
      provider: subqStub(),
      model: PIN,
      tasksDir,
      trials: 3,
      writeBaseline: true,
      baselineFile,
    });
    const baseline = JSON.parse(readFileSync(baselineFile, "utf8"));
    const snap = baseline.suites.regression;
    assert.equal(snap.meta.provider, "subq");
    assert.equal(snap.meta.model, PIN);
    assert.equal(snap.meta.trials, 3);
    assert.equal(typeof snap.meta.promptHash, "string");
    assert.equal(snap.tasks.length, 1);
    assert.equal(snap.tasks[0].pass, true);
    assert.equal(snap.tasks[0].passRate, 1);
    assert.equal(snap.tasks[0].passAtK, 1);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mismatched baseline identity is incomparable and exits 2", async () => {
  const { tasksDir, baselineFile, dir } = setup();
  try {
    await runEval({
      provider: subqStub(),
      model: PIN,
      tasksDir,
      trials: 3,
      writeBaseline: true,
      baselineFile,
    });
    const report = await runEval({
      provider: subqStub(),
      model: "some/other-model",
      tasksDir,
      trials: 1,
      baselineFile,
    });
    assert.ok(report.baselineComparison);
    assert.equal(report.baselineComparison.comparable, false);
    assert.ok(report.baselineComparison.mismatch?.includes("model"));
    assert.equal(exitCodeForReport(report), 2);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy baseline without metadata remains comparable", async () => {
  const { tasksDir, baselineFile, dir } = setup();
  try {
    writeFileSync(
      baselineFile,
      JSON.stringify({
        version: 1,
        suites: {
          regression: {
            summary: { passRate: 0 },
            tasks: [{ name: "sample", pass: false, suite: "regression" }],
          },
        },
      }),
    );
    const report = await runEval({
      provider: new FakeProvider([{ text: "done" }]),
      tasksDir,
      baselineFile,
    });
    assert.ok(report.baselineComparison);
    assert.equal(report.baselineComparison.comparable, true);
    assert.deepEqual(report.baselineComparison.newlyPassing, ["sample"]);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("corrupt baseline file fails loudly instead of comparing empty", async () => {
  const { tasksDir, baselineFile, dir } = setup();
  try {
    writeFileSync(baselineFile, "{corrupt");
    await assert.rejects(
      runEval({
        provider: new FakeProvider([{ text: "done" }]),
        tasksDir,
        baselineFile,
      }),
      /invalid baseline file/,
    );
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("baseline write refused when trials error at the provider", async () => {
  const { tasksDir, baselineFile, dir } = setup();
  try {
    const failing: any = {
      id: "subq",
      stream: async function* () {
        throw new Error("PROVIDER_AUTH_FAILED: provider rejected the key");
      },
    };
    await assert.rejects(
      runEval({
        provider: failing,
        model: PIN,
        tasksDir,
        trials: 3,
        writeBaseline: true,
        baselineFile,
      }),
      /refusing to write baseline.*provider/i,
    );
    assert.throws(() => readFileSync(baselineFile, "utf8"));
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
