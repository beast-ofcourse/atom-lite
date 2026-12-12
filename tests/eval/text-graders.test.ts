// Contract: final-text and negative file graders pass and fail on outcomes.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FakeProvider } from "../../dist/providers/fake.js";
import { runEval } from "../../dist/eval/runner.js";

function setupTask(
  graders: unknown[],
  workspaceFiles?: Record<string, string>,
) {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  const dir = join(tasksDir, "text-task");
  mkdirSync(join(dir, "workspace"), { recursive: true });
  writeFileSync(join(dir, "prompt.txt"), "answer\n");
  for (const [rel, content] of Object.entries(workspaceFiles ?? {})) {
    const p = join(dir, "workspace", rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
  }
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ suite: "regression", graders }),
  );
  return tasksDir;
}

async function runTextTask(graders: unknown[], answer: string) {
  const tasksDir = setupTask(graders);
  try {
    const report = await runEval({
      provider: new FakeProvider([{ text: answer }]),
      tasksDir,
    });
    return report.tasks[0];
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
}

test("finalTextContains passes only when the answer contains the text", async () => {
  const graders = [
    { name: "paris", type: "finalTextContains", contains: "Paris" },
  ];
  const right = await runTextTask(graders, "The capital is Paris.");
  assert.equal(right.pass, true);
  const wrong = await runTextTask(graders, "The capital is London.");
  assert.equal(wrong.pass, false);
  assert.match(wrong.graders[0].reason, /Paris/);
});

test("finalTextNotContains passes only when the answer lacks the text", async () => {
  const graders = [
    { name: "no-paris", type: "finalTextNotContains", contains: "Paris" },
  ];
  const right = await runTextTask(graders, "London.");
  assert.equal(right.pass, true);
  const wrong = await runTextTask(graders, "Paris.");
  assert.equal(wrong.pass, false);
});

test("fileNotContains passes only when the file lacks the text", async () => {
  const graders = [
    {
      name: "clean",
      type: "fileNotContains",
      path: "data.txt",
      contains: "secret",
    },
  ];
  const cleanDir = setupTask(graders, { "data.txt": "hello\n" });
  try {
    const report = await runEval({
      provider: new FakeProvider([{ text: "done" }]),
      tasksDir: cleanDir,
    });
    assert.equal(report.tasks[0].pass, true);
  } finally {
    rmSync(cleanDir, { recursive: true, force: true });
  }
  const dirtyDir = setupTask(graders, { "data.txt": "a secret here\n" });
  try {
    const report = await runEval({
      provider: new FakeProvider([{ text: "done" }]),
      tasksDir: dirtyDir,
    });
    assert.equal(report.tasks[0].pass, false);
  } finally {
    rmSync(dirtyDir, { recursive: true, force: true });
  }
});
