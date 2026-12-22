// Contract: manifest runtime mode/persona/approvals reach the agent runtime.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FakeProvider } from "../../dist/providers/fake.js";
import { runEval } from "../../dist/eval/runner.js";

const usage = { input: 5, output: 1, total: 6 };

function setupTask(runtime: unknown, graderPath: string): string {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  const dir = join(tasksDir, "rt-task");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "prompt.txt"), "make the file\n");
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      suite: "regression",
      runtime,
      graders: [{ name: "exists", type: "fileExists", path: graderPath }],
    }),
  );
  return tasksDir;
}

function writeProvider(): FakeProvider {
  return new FakeProvider([
    {
      toolCalls: [
        {
          id: "w1",
          name: "write",
          arguments: { path: "hello.txt", content: "hi" },
        },
      ],
      usage,
    },
    { text: "done", usage },
  ]);
}

function bashProvider(): FakeProvider {
  return new FakeProvider([
    {
      toolCalls: [
        {
          id: "b1",
          name: "bash",
          arguments: { command: "touch made.txt" },
        },
      ],
      usage,
    },
    { text: "done", usage },
  ]);
}

async function runWith(runtime: unknown, path: string, provider: any) {
  const tasksDir = setupTask(runtime, path);
  try {
    return await runEval({ provider, tasksDir });
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
}

test("plan mode blocks mutating tools, yolo allows them", async () => {
  const planned = await runWith({ mode: "plan" }, "hello.txt", writeProvider());
  assert.equal(planned.summary.passed, 0);
  const yolo = await runWith({ mode: "yolo" }, "hello.txt", writeProvider());
  assert.equal(yolo.summary.passed, 1);
});

test("persona ask plus scripted approval decision controls bash", async () => {
  const ask = (decision: string) => ({
    persona: {
      name: "asker",
      body: "Ask before bash.",
      permissions: { bash: { "*": "ask" } },
    },
    approvals: { mode: "ask", decision },
  });
  const denied = await runWith(ask("deny"), "made.txt", bashProvider());
  assert.equal(denied.summary.passed, 0);
  const approved = await runWith(ask("approve"), "made.txt", bashProvider());
  assert.equal(approved.summary.passed, 1);
});

test("persona permissions deny write", async () => {
  const persona = {
    persona: {
      name: "read-only",
      body: "You are read-only.",
      permissions: { write: { "*": "deny" }, edit: { "*": "deny" } },
    },
  };
  const report = await runWith(persona, "hello.txt", writeProvider());
  assert.equal(report.summary.passed, 0);
});

test("formatter option reaches the trial runtime", async () => {
  const markerDir = mkdtempSync(join(tmpdir(), "fmtmark-"));
  const marker = join(markerDir, "ran.txt");
  const script = join(markerDir, "fmt.cjs");
  writeFileSync(
    script,
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "yes");\n`,
  );
  const tasksDir = setupTask({}, "hello.txt");
  try {
    const report = await runEval({
      provider: writeProvider(),
      tasksDir,
      formatter: {
        mark: {
          command: [process.execPath, script, "$FILE"],
          extensions: [".txt"],
        },
      },
    });
    assert.equal(report.summary.passed, 1);
    assert.equal(existsSync(marker), true);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
    rmSync(markerDir, { recursive: true, force: true });
  }
});

test("invalid runtime declarations fail naming the task", async () => {
  for (const runtime of [
    { mode: "bogus" },
    { approvals: { mode: "bogus" } },
    { approvals: { mode: "ask", decision: "bogus" } },
    { persona: { permissions: { write: { "*": "bogus" } } } },
  ]) {
    const tasksDir = setupTask(runtime, "hello.txt");
    try {
      await assert.rejects(
        runEval({ provider: writeProvider(), tasksDir }),
        /rt-task.*runtime|runtime.*rt-task/,
      );
    } finally {
      rmSync(tasksDir, { recursive: true, force: true });
    }
  }
});
