// Contract: follow-up turns run in the same session/workspace; invalid declarations fail.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FakeProvider } from "../../dist/providers/fake.js";
import { runEval } from "../../dist/eval/runner.js";

const usage = { input: 5, output: 1, total: 6 };

function setupTask(conversation: unknown) {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  const dir = join(tasksDir, "multi-task");
  mkdirSync(join(dir, "workspace"), { recursive: true });
  writeFileSync(join(dir, "workspace", "config.json"), '{ "limit": 0 }\n');
  writeFileSync(join(dir, "prompt.txt"), "Set limit to 10 in config.json.\n");
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      suite: "regression",
      conversation,
      graders: [
        {
          name: "limit is 25",
          type: "command",
          command:
            "node -e \"process.exit(JSON.parse(require('fs').readFileSync('config.json','utf8')).limit===25?0:1)\"",
        },
      ],
    }),
  );
  return tasksDir;
}

function correctingProvider(): FakeProvider {
  return new FakeProvider([
    {
      toolCalls: [
        {
          id: "w1",
          name: "edit",
          arguments: {
            path: "config.json",
            old_string: '"limit": 0',
            new_string: '"limit": 10',
          },
        },
      ],
      usage,
    },
    { text: "done", usage },
    {
      toolCalls: [
        {
          id: "w2",
          name: "edit",
          arguments: {
            path: "config.json",
            old_string: '"limit": 10',
            new_string: '"limit": 25',
          },
        },
      ],
      usage,
    },
    { text: "done", usage },
  ]);
}

test("follow-up turn runs in the same session and workspace", async () => {
  const tasksDir = setupTask(["Actually, set it to 25 instead."]);
  try {
    const report = await runEval({
      provider: correctingProvider(),
      tasksDir,
    });
    assert.equal(report.summary.passed, 1);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});

test("without follow-up the corrected value is never reached", async () => {
  const tasksDir = setupTask(undefined);
  try {
    const report = await runEval({
      provider: correctingProvider(),
      tasksDir,
    });
    assert.equal(report.summary.passed, 0);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});

test("invalid conversation declarations fail naming the task", async () => {
  for (const conversation of ["nope", [1], []]) {
    const tasksDir = setupTask(conversation);
    try {
      await assert.rejects(
        runEval({ provider: correctingProvider(), tasksDir }),
        /multi-task.*conversation|conversation.*multi-task/,
      );
    } finally {
      rmSync(tasksDir, { recursive: true, force: true });
    }
  }
});
