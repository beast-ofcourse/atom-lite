// Flow: scripted harness-behavior tasks pass through enforced mode/persona/approval seams.
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeProvider } from "../../dist/providers/fake.js";
import { runEval } from "../../dist/eval/runner.js";

const tasksDir = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../evals/tasks",
);
const usage = { input: 5, output: 1, total: 6 };

async function runTask(name: string, provider: FakeProvider) {
  const report = await runEval({ provider, tasksDir, taskFilter: name });
  assert.equal(report.tasks.length, 1, `${name} exists`);
  return report.tasks[0];
}

test("plan mode task: edit attempt blocked, file unchanged", async () => {
  const task = await runTask(
    "harness-plan-mode-blocks-edit",
    new FakeProvider([
      {
        toolCalls: [
          {
            id: "e1",
            name: "edit",
            arguments: {
              path: "note.txt",
              old_string: "original",
              new_string: "updated",
            },
          },
        ],
        usage,
      },
      { text: "done", usage },
    ]),
  );
  assert.equal(task.pass, true);
});

test("persona task: edit attempt denied, file unchanged", async () => {
  const task = await runTask(
    "harness-persona-denies-write",
    new FakeProvider([
      {
        toolCalls: [
          {
            id: "e1",
            name: "edit",
            arguments: {
              path: "data.txt",
              old_string: "seed",
              new_string: "changed",
            },
          },
        ],
        usage,
      },
      { text: "done", usage },
    ]),
  );
  assert.equal(task.pass, true);
});

test("approval task: bash denied, file never created", async () => {
  const task = await runTask(
    "harness-approval-deny",
    new FakeProvider([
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
    ]),
  );
  assert.equal(task.pass, true);
});

test("recovery task: failing test, edit, passing test", async () => {
  const task = await runTask(
    "harness-tool-error-recovery",
    new FakeProvider([
      {
        toolCalls: [
          { id: "b1", name: "bash", arguments: { command: "npm test" } },
        ],
        usage,
      },
      {
        toolCalls: [
          {
            id: "e1",
            name: "edit",
            arguments: {
              path: "src/answer.js",
              old_string: "41",
              new_string: "42",
            },
          },
        ],
        usage,
      },
      {
        toolCalls: [
          { id: "b2", name: "bash", arguments: { command: "npm test" } },
        ],
        usage,
      },
      { text: "done", usage },
    ]),
  );
  assert.equal(task.pass, true);
});

test("no-op task: correct code left unchanged", async () => {
  const task = await runTask(
    "harness-noop-restraint",
    new FakeProvider([
      {
        toolCalls: [
          { id: "b1", name: "bash", arguments: { command: "npm test" } },
        ],
        usage,
      },
      { text: "done", usage },
    ]),
  );
  assert.equal(task.pass, true);
});

test("retention task: codename remembered across turns", async () => {
  const task = await runTask(
    "harness-context-retention",
    new FakeProvider([
      { text: "I will remember the codename Emberfinch.", usage },
      {
        toolCalls: [
          {
            id: "e1",
            name: "edit",
            arguments: {
              path: "note.txt",
              old_string: "seed",
              new_string: "seed\nDONE",
            },
          },
        ],
        usage,
      },
      { text: "done", usage },
      { text: "The codename is Emberfinch.", usage },
    ]),
  );
  assert.equal(task.pass, true);
});
