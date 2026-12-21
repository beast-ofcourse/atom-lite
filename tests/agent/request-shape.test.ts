// Contract: compaction summaries (foreground and background) reuse the
// conversation's last request shape — session affinity, tools, variant, and
// request options (effort/reasoning/temperature) — and append the summary
// instruction after the same leading prefix.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { ContextManager } from "../../dist/context/manager.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { readTool, goalTool } from "../../dist/tools/index.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import type { ModelRequest, ModelVariant } from "../../dist/types.js";

const SUMMARY_TEXT = SUMMARY_HEADINGS.map(
  (heading, index) => `${heading}\n- ${index === 0 ? "SUMMARY" : "value"}`,
).join("\n\n");

const VARIANTS: ModelVariant[] = [
  { id: "default" },
  {
    id: "high",
    settings: { reasoningEffort: "high" },
    headers: { "X-Variant": "high" },
  },
];

const isSummaryRequest = (request: ModelRequest): boolean =>
  JSON.stringify(request.messages).includes(
    "Summarize the following conversation history",
  );

test("a foreground compaction summary reuses the preceding request's shape", async () => {
  const dir = mkdtempSync(join(tmpdir(), "req-shape-fg-"));
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider([], {
    respond: (request) => {
      requests.push(request);
      return { text: isSummaryRequest(request) ? SUMMARY_TEXT : "answer" };
    },
  });
  const contextManager = new ContextManager({
    systemPrompt: "STABLE SYSTEM PROMPT",
    maxInputTokens: null,
    reserveOutputTokens: 10,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider,
    model: "model-x",
    keepTokens: 1,
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
  const runtime = new AgentRuntime({
    provider,
    model: "model-x",
    workspace: dir,
    tools: [readTool, goalTool],
    contextManager,
    variants: VARIANTS,
    variant: "high",
    effort: "low",
    reasoning: "high",
    persona: {
      name: "tester",
      description: "",
      mode: "primary",
      temperature: 0.25,
      permissions: {},
      body: "Be precise.",
      source: "bundled",
      path: "",
    },
  });
  const session = new InMemorySession("forked-session", dir, "fake", {
    parentSession: "root-session",
  });

  await runtime.runAgentTurn(
    "first question",
    session,
    new AbortController().signal,
  );
  const preceding = requests[0];
  assert.equal(preceding.sessionId, "root-session");
  assert.equal(preceding.variant?.id, "high");
  assert.deepEqual(preceding.options, {
    effort: "low",
    reasoning: "high",
    temperature: 0.25,
  });
  assert.ok(preceding.tools?.some((tool) => tool.name === "goal"));

  contextManager.setForceCompact(true);
  await runtime.runAgentTurn(
    "second question",
    session,
    new AbortController().signal,
  );

  const summary = requests.find(isSummaryRequest);
  assert.ok(summary, "compaction issued a summary request");
  assert.deepEqual(
    summary.messages.slice(0, preceding.messages.length),
    preceding.messages,
    "the summary's leading messages equal the preceding request's",
  );
  assert.ok(
    summary.messages
      .slice(preceding.messages.length)
      .some((message) =>
        JSON.stringify(message).includes(
          "Summarize the following conversation history",
        ),
      ),
    "the summary instruction follows the prefix",
  );
  assert.deepEqual(summary.tools, preceding.tools);
  assert.equal(summary.sessionId, preceding.sessionId);
  assert.deepEqual(summary.variant, preceding.variant);
  assert.deepEqual(summary.options, preceding.options);
});

test("a background precomputed summary reuses the turn request's shape", async () => {
  const dir = mkdtempSync(join(tmpdir(), "req-shape-bg-"));
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider([], {
    respond: (request) => {
      requests.push(request);
      return { text: isSummaryRequest(request) ? SUMMARY_TEXT : "done" };
    },
  });
  const contextManager = new ContextManager({
    systemPrompt: "STABLE SYSTEM PROMPT",
    maxInputTokens: 10_000,
    reserveOutputTokens: 1000,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    background: true,
    provider,
    model: "model-x",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
  const runtime = new AgentRuntime({
    provider,
    model: "model-x",
    workspace: dir,
    tools: [readTool, goalTool],
    contextManager,
    variants: VARIANTS,
    variant: "high",
    effort: "low",
    reasoning: "high",
  });
  const session = new InMemorySession("bg-session", dir);
  for (let i = 0; i < 80; i++) {
    session.messages.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `message ${i} ${"x".repeat(180)}` }],
    });
  }

  await runtime.runAgentTurn("continue", session, new AbortController().signal);
  await contextManager.awaitBackground();

  const normal = requests.find((request) => !isSummaryRequest(request));
  const summary = requests.find(isSummaryRequest);
  assert.ok(normal, "the turn issued a normal request");
  assert.ok(summary, "background precompute issued a summary request");
  assert.deepEqual(
    summary.messages.slice(0, normal.messages.length),
    normal.messages,
    "the precomputed summary's leading messages equal the turn request's",
  );
  assert.deepEqual(summary.tools, normal.tools);
  assert.equal(summary.sessionId, normal.sessionId);
  assert.deepEqual(summary.variant, normal.variant);
  assert.deepEqual(summary.options, normal.options);
});
