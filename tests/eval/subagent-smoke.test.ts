import { test } from "node:test";
import assert from "node:assert/strict";
import { runSubagentsSmoke } from "../../dist/eval/subagent-smoke.js";

test("deterministic subagent smoke runs the suite path through the fake provider", async () => {
  const result = await runSubagentsSmoke();
  assert.equal(result.ok, true, result.failures.join("; "));
  assert.deepEqual(result.failures, []);
  assert.equal(result.report.suite, "subagent");
  assert.equal(result.report.summary.total, 2);
  assert.equal(result.report.summary.passed, 2);
  assert.deepEqual(result.report.tasks.map((t) => t.name).sort(), [
    "smoke-subagent-contract-isolation",
    "smoke-subagent-timeout",
  ]);
});
