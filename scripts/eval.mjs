#!/usr/bin/env node
// Eval runs are automated: state that intent explicitly instead of relying on
// inference, so no in-process telemetry can ever reach the dataset.
process.env.ATOM_LITE_TELEMETRY = "0";
process.env.ATOM_LITE_EVAL = "1";
import { parseArgs } from "node:util";
import { loadConfig } from "../dist/config/load.js";
import { createProvider } from "../dist/providers/factory.js";
import {
  runEval,
  reviewEval,
  exitCodeForReport,
  resolveEvalPin,
} from "../dist/eval/runner.js";
import { FakeProvider } from "../dist/providers/fake.js";
import { join } from "node:path";

const { values } = parseArgs({
  options: {
    provider: { type: "string" },
    model: { type: "string" },
    "tasks-dir": { type: "string", default: "evals/tasks" },
    out: { type: "string", default: "evals/out" },
    "baseline-file": { type: "string", default: "evals/baseline.json" },
    task: { type: "string" },
    suite: { type: "string" },
    trials: { type: "string" },
    jobs: { type: "string" },
    "trial-timeout-ms": { type: "string" },
    baseline: { type: "boolean", default: false },
    "allow-fail": { type: "boolean", default: false },
    review: { type: "string" },
    "system-prompt": { type: "string" },
    "prompt-name": { type: "string" },
    "codemode-mode": { type: "string" },
  },
  strict: false,
});

const codeModeMode = values["codemode-mode"];
if (
  codeModeMode !== undefined &&
  !["direct", "hybrid", "execute"].includes(codeModeMode)
) {
  console.error(`atom-lite: unsupported codemode-mode ${codeModeMode}`);
  process.exit(2);
}

// Review mode: select failed trials from a stored run (default: latest) and
// print their transcript and grader detail without re-running any tasks.
if (values.review !== undefined) {
  const runId = typeof values.review === "string" ? values.review : undefined;
  const review = await reviewEval({
    outDir: values.out,
    runId,
    printer: (line) => console.log(line),
  });
  console.log(
    `reviewed ${review.failed.length} failed trial(s) from ${review.runId}`,
  );
  process.exit(0);
}

const config = loadConfig();
const pin = resolveEvalPin(config, values.provider, values.model);
const provider = createProvider(config, pin.provider, pin.model);
if (provider instanceof FakeProvider) {
  console.error(
    "atom-lite: refusing to run evals with the fake provider; configure a real provider profile (see --provider).",
  );
  process.exit(2);
}

let systemPrompt;
if (values["system-prompt"]) {
  const { readFileSync, existsSync } = await import("node:fs");
  const p = values["system-prompt"];
  if (!existsSync(p)) {
    console.error(`atom-lite: system prompt file not found: ${p}`);
    process.exit(1);
  }
  systemPrompt = readFileSync(p, "utf8");
}

const report = await runEval({
  provider,
  model:
    pin.model ??
    values.model ??
    config.providers?.[pin.provider ?? config.defaultProvider]?.model,
  tasksDir: values["tasks-dir"],
  taskFilter: values.task,
  suite: values.suite,
  trials: values.trials ? Number.parseInt(values.trials, 10) : undefined,
  jobs: values.jobs ? Number.parseInt(values.jobs, 10) : undefined,
  trialTimeoutMs: values["trial-timeout-ms"]
    ? Number.parseInt(values["trial-timeout-ms"], 10)
    : undefined,
  outDir: values.out,
  writeBaseline: values.baseline,
  baselineFile: values["baseline-file"],
  systemPrompt,
  promptName: values["prompt-name"],
  codeModeMode,
  formatter: config.formatter,
  onProgress: (m) => console.error(m),
});

console.log(JSON.stringify(report.summary, null, 2));
console.log(`report written to ${values.out}/report.json`);
process.exit(exitCodeForReport(report, { allowFail: values["allow-fail"] }));
