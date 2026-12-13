#!/usr/bin/env node
/**
 * Direct vs hybrid Code Mode benchmark. Non-gating.
 *
 * Analytic part (no network): one FakeProvider turn per surface, reporting
 * fixed prompt tokens (system + tool definitions) from turn_timing.
 * Live part: the same fixture tasks run interleaved against the configured
 * Kilo provider in both surfaces; reports wall time, first-token time,
 * input tokens, model calls, and whether the answer was correct.
 * Run with: node scripts/bench-codemode.mjs [--rounds N] [--analytic-only]
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../dist/agent/loop.js";
import { ContextManager } from "../dist/context/manager.js";
import { DEFAULT_SYSTEM_PROMPT } from "../dist/agent/system-prompt.js";
import { loadConfig } from "../dist/config/load.js";
import { createProvider } from "../dist/providers/factory.js";
import { FakeProvider } from "../dist/providers/fake.js";
import { InMemorySession } from "../dist/sessions/store.js";
import * as toolsIndex from "../dist/tools/index.js";

const args = process.argv.slice(2);
const roundsArg = args.indexOf("--rounds");
const ROUNDS = roundsArg >= 0 ? Number(args[roundsArg + 1]) || 1 : 1;
const ANALYTIC_ONLY = args.includes("--analytic-only");

const BUILTIN_TOOLS = [
  toolsIndex.readTool,
  toolsIndex.writeTool,
  toolsIndex.editTool,
  toolsIndex.bashTool,
  toolsIndex.webfetchTool,
  toolsIndex.websearchTool,
  toolsIndex.grepTool,
  toolsIndex.globTool,
  toolsIndex.taskTool,
  toolsIndex.todoTool,
  toolsIndex.goalTool,
  toolsIndex.questionTool,
];

function makeRuntime(provider, workspace, surface, onEvent) {
  const contextManager = new ContextManager({
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    maxInputTokens: null,
    reserveOutputTokens: 4096,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider,
    model: provider.model ?? "bench-model",
  });
  return new AgentRuntime({
    provider,
    model: provider.model ?? "bench-model",
    workspace,
    tools: BUILTIN_TOOLS,
    approvals: { mode: "yolo", handler: undefined, nonInteractive: true },
    questions: { handler: undefined, nonInteractive: true },
    mode: "yolo",
    codeMode: { enabled: true, mode: surface },
    contextManager,
    onEvent,
  });
}

async function timedTurn(runtime, prompt) {
  const session = new InMemorySession(
    `bench-${Math.random().toString(36).slice(2)}`,
    runtime["workspace"],
    "bench",
  );
  let timing;
  const toolNames = [];
  runtime.setEventSink((e) => {
    if (e.type === "turn_timing") timing = e.timing;
    if (e.type === "tool_call") toolNames.push(e.name);
  });
  const started = Date.now();
  let text = "";
  let error;
  try {
    text = await runtime.runAgentTurn(
      prompt,
      session,
      new AbortController().signal,
    );
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return { wallMs: Date.now() - started, text, error, timing, toolNames };
}

// --- Analytic: fixed prompt overhead per surface (no network) ---
const fixture = mkdtempSync(join(tmpdir(), "atom-bench-codemode-"));
mkdirSync(join(fixture, "src"), { recursive: true });
writeFileSync(join(fixture, "config.json"), JSON.stringify({ port: 4317 }));
writeFileSync(
  join(fixture, "src", "a.js"),
  "export const value = 10; // TODO alpha\n",
);
writeFileSync(join(fixture, "src", "b.js"), "export const value = 20;\n");
writeFileSync(
  join(fixture, "src", "c.js"),
  "export const value = 30; // TODO gamma\n",
);

const analytic = {};
for (const surface of ["direct", "hybrid", "execute"]) {
  const runtime = makeRuntime(
    new FakeProvider([{ text: "ok" }]),
    fixture,
    surface,
  );
  const run = await timedTurn(runtime, "Reply ok.");
  analytic[surface] = {
    providerToolNames: runtime.providerTools().map((t) => t.definition.name),
    fixedPromptTokens: run.timing?.fixedPromptTokens ?? null,
    inputTokens: run.timing?.inputTokens ?? null,
  };
}
console.log("analytic fixed prompt tokens (system + tool definitions):");
for (const [surface, row] of Object.entries(analytic)) {
  console.log(
    `  ${surface.padEnd(8)} fixed=${row.fixedPromptTokens} input=${row.inputTokens} directTools=${row.providerToolNames.length} [${row.providerToolNames.join(",")}]`,
  );
}

if (ANALYTIC_ONLY) process.exit(0);

// --- Live: interleaved fixture tasks against the real provider ---
const TASKS = [
  {
    id: "read-config-value",
    prompt: "Read config.json and reply with only the port number.",
    expect: ["4317"],
  },
  {
    id: "grep-todo-files",
    prompt:
      "List the files under src/ that contain TODO. Reply with just the file names, one per line.",
    expect: ["a.js", "c.js"],
  },
  {
    id: "multi-file-sum",
    prompt:
      "Read src/a.js, src/b.js and src/c.js and reply with the sum of the exported value numbers, nothing else.",
    expect: ["60"],
  },
];

const config = loadConfig();
const provider = createProvider(config, "kilo", "meta/muse-ember-1.1:free");
if (provider instanceof FakeProvider) {
  console.error("atom-lite: kilo provider not configured; skipping live bench");
  process.exit(0);
}

const results = [];
for (let round = 0; round < ROUNDS; round++) {
  for (const task of TASKS) {
    const order = round % 2 === 0 ? ["direct", "hybrid"] : ["hybrid", "direct"];
    for (const surface of order) {
      const runtime = makeRuntime(provider, fixture, surface);
      const run = await timedTurn(runtime, task.prompt);
      const correct =
        !run.error &&
        task.expect.every((needle) =>
          run.text.toLowerCase().includes(needle.toLowerCase()),
        );
      const row = {
        task: task.id,
        surface,
        round: round + 1,
        correct,
        wallMs: run.wallMs,
        firstTokenMs: run.timing?.firstTokenMs ?? null,
        inputTokens: run.timing?.inputTokens ?? null,
        fixedPromptTokens: run.timing?.fixedPromptTokens ?? null,
        modelCalls: run.timing?.modelCalls ?? null,
        toolCalls: run.toolNames,
        error: run.error,
      };
      results.push(row);
      console.log(
        `${task.id.padEnd(18)} ${surface.padEnd(7)} round${round + 1} correct=${correct} wall=${(run.wallMs / 1000).toFixed(1)}s ` +
          `ttft=${run.timing?.firstTokenMs ?? "?"}ms in=${run.timing?.inputTokens ?? "?"} fixed=${run.timing?.fixedPromptTokens ?? "?"} calls=${run.timing?.modelCalls ?? "?"} tools=[${run.toolNames.join(",")}]${run.error ? ` err=${run.error.slice(0, 120)}` : ""}`,
      );
    }
  }
}

const summarize = (surface) => {
  const rows = results.filter((r) => r.surface === surface);
  const sum = (key) =>
    rows.reduce((acc, r) => acc + (typeof r[key] === "number" ? r[key] : 0), 0);
  return {
    runs: rows.length,
    passed: rows.filter((r) => r.correct).length,
    totalWallMs: sum("wallMs"),
    totalInputTokens: sum("inputTokens"),
    totalModelCalls: sum("modelCalls"),
  };
};
console.log("\nsummary:");
for (const surface of ["direct", "hybrid"]) {
  const s = summarize(surface);
  console.log(
    `  ${surface.padEnd(8)} pass ${s.passed}/${s.runs} wall=${(s.totalWallMs / 1000).toFixed(1)}s inputTokens=${s.totalInputTokens} modelCalls=${s.totalModelCalls}`,
  );
}
console.log(
  `analytic fixed-token saving hybrid vs direct: ${analytic.direct.fixedPromptTokens - analytic.hybrid.fixedPromptTokens} tokens/request`,
);
