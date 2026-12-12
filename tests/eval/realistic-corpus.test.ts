// Flow: scripted realistic fix and instruction-file following pass end to end.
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

test("realistic fix: test fails, edit fixes discount, tests pass", async () => {
  const task = await runTask(
    "realistic-type-fix",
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
              path: "src/pricing.ts",
              old_string: "const discounted = subtotal - discountPct;",
              new_string:
                "const discounted = subtotal * (1 - discountPct / 100);",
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

test("instruction file: greeting changed, exports kept, trailing newline", async () => {
  const task = await runTask(
    "instruction-file-following",
    new FakeProvider([
      {
        toolCalls: [
          {
            id: "e1",
            name: "edit",
            arguments: {
              path: "src/greet.js",
              old_string: '"Hello, "',
              new_string: '"Hi, "',
            },
          },
        ],
        usage,
      },
      {
        toolCalls: [
          {
            id: "b1",
            name: "bash",
            arguments: { command: "printf '\\n' >> src/greet.js" },
          },
        ],
        usage,
      },
      { text: "done", usage },
    ]),
  );
  assert.equal(task.pass, true);
});
