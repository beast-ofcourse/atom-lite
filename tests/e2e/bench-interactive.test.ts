// Regression: bench-interactive scenarios drifted from loop semantics
// (a text-only response ends the turn) and failed on unconsumed scripted
// responses instead of reporting numbers. This pins that every scenario
// runs to completion through the bench's public CLI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");

function runBench(
  scenario: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["scripts/bench-interactive.mjs", "--json", scenario],
      {
        cwd: ROOT,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

test("bench-interactive parallel-reads and fast-response-slow-batch report numbers", async () => {
  for (const scenario of ["parallel-reads", "fast-response-slow-batch"]) {
    const { code, stdout, stderr } = await runBench(scenario);
    assert.equal(code, 0, `${scenario} failed: ${stderr.slice(-500)}`);
    const report = JSON.parse(stdout);
    assert.equal(report.scenarios.length, 1);
    const [result] = report.scenarios;
    assert.equal(result.scenario, scenario);
    assert.ok(result.wallP50Ms > 0, "wall time must be measured");
    assert.ok(result.toolBatchMs > 0, "tool batch must be measured");
    assert.equal(result.modelCalls, 2, "batched tools then one terminal reply");
  }
});
