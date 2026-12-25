#!/usr/bin/env node
// CI gate: run the subagent eval suite path end-to-end against a deterministic
// fake provider. No config, credential, or network is involved.
import { runSubagentsSmoke } from "../dist/eval/subagent-smoke.js";

const result = await runSubagentsSmoke();
if (!result.ok) {
  console.error("subagent eval smoke check FAILED:");
  for (const failure of result.failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(
  `subagent eval smoke ok: ${result.report.summary.passed}/${result.report.summary.total} tasks passed (task loading, contract validation, isolation selection, timeout behavior, graders, report)`,
);
