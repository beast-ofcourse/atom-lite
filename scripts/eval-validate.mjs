#!/usr/bin/env node
// Deterministic solvability gate: every task's reference solution must pass
// its graders or check script. No provider, credential, or network involved.
import { parseArgs } from "node:util";
import { validateTasks } from "../dist/eval/validate.js";

const { values } = parseArgs({
  options: {
    "tasks-dir": { type: "string", default: "evals/tasks" },
  },
  strict: false,
});

const result = await validateTasks({ tasksDir: values["tasks-dir"] });
if (result.failures.length > 0) {
  console.error("eval validation FAILED:");
  for (const f of result.failures) console.error(`  - ${f.task}: ${f.reason}`);
  process.exit(1);
}
console.log(
  `eval validation ok: ${result.checked.length} tasks solvable via reference solutions`,
);
