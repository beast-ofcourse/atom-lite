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

async function captureSummary(
  provider: FakeProvider,
  runtime: AgentRuntime,
  session: InMemorySession,
): Promise<{
  requests: ModelRequest[];
  summary: ModelRequest;
}> {
  const requests: ModelRequest[] = [];
  const original = provider.generate.bind(provider);
  provider.generate = async (request: ModelRequest) => {
    requests.push(request);
    return original(request);
  };
  await runtime.compactSession(
    session,
    undefined,
    new AbortController().signal,
  );
  const summary = requests.find(isSummaryRequest);
  assert.ok(summary, "compaction issued a summary request");
  return { requests, summary };
}

function seededSession(
  id: string,
  dir: string,
  parentSession: string | null = "root-session",
): InMemorySession {
  const session = new InMemorySession(id, dir, "fake", {
    ...(parentSession ? { parentSession } : {}),
  });
  for (let i = 0; i < 12; i++) {
    session.messages.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `message ${i} ${"x".repeat(300)}` }],
    });
  }
  return session;
}

function shapeRuntime(dir: string, provider: FakeProvider): AgentRuntime {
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
  return new AgentRuntime({
    provider,
    model: "model-x",
    workspace: dir,
    tools: [readTool, goalTool],
    contextManager,
    variants: VARIANTS,
    variant: "default",
    effort: "low",
    reasoning: "low",
  });
}

test("manual compaction reuses the last real request's settings after runtime settings change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "req-shape-snapshot-"));
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider([], {
    respond: (request) => {
      requests.push(request);
      return { text: isSummaryRequest(request) ? SUMMARY_TEXT : "answer" };
    },
  });
  const runtime = shapeRuntime(dir, provider);
  const session = seededSession("snapshot-session", dir);

  await runtime.runAgentTurn(
    "first question",
    session,
    new AbortController().signal,
  );
  const preceding = requests[0];
  runtime.setEffort("high");
  runtime.setReasoning("high");
  runtime.setVariant("high");
  runtime.setTools([goalTool]);

  const { summary } = await captureSummary(provider, runtime, session);

  assert.equal(summary.sessionId, preceding.sessionId);
  assert.deepEqual(summary.variant, preceding.variant);
  assert.deepEqual(summary.options, preceding.options);
  assert.deepEqual(summary.tools, preceding.tools);
  assert.equal(summary.options?.effort, "low");
  assert.equal(summary.variant?.id, "default");
});

test("manual compaction uses the snapshot from the latest real request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "req-shape-snapshot-latest-"));
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider([], {
    respond: (request) => {
      requests.push(request);
      return { text: isSummaryRequest(request) ? SUMMARY_TEXT : "answer" };
    },
  });
  const runtime = shapeRuntime(dir, provider);
  const session = seededSession("snapshot-latest-session", dir);

  await runtime.runAgentTurn(
    "first question",
    session,
    new AbortController().signal,
  );
  runtime.setEffort("high");
  runtime.setReasoning("high");
  runtime.setVariant("high");
  await runtime.runAgentTurn(
    "second question",
    session,
    new AbortController().signal,
  );
  const secondReal = requests.filter(
    (request) => !isSummaryRequest(request),
  )[1];
  runtime.setEffort("medium");
  runtime.setReasoning("medium");
  runtime.setVariant("default");

  const { summary } = await captureSummary(provider, runtime, session);

  assert.deepEqual(summary.options, secondReal.options);
  assert.deepEqual(summary.variant, secondReal.variant);
  assert.deepEqual(summary.tools, secondReal.tools);
  assert.equal(summary.options?.effort, "high");
  assert.equal(summary.variant?.id, "high");
});

test("manual compaction falls back to current settings on a session or model mismatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "req-shape-snapshot-fallback-"));
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider([], {
    respond: (request) => {
      requests.push(request);
      return { text: isSummaryRequest(request) ? SUMMARY_TEXT : "answer" };
    },
  });
  const runtime = shapeRuntime(dir, provider);
  const session = seededSession("snapshot-source-session", dir);

  await runtime.runAgentTurn(
    "first question",
    session,
    new AbortController().signal,
  );
  runtime.setEffort("high");
  runtime.setReasoning("high");
  runtime.setVariant("high");

  const otherSession = seededSession("snapshot-other-session", dir, null);
  const bySession = await captureSummary(provider, runtime, otherSession);
  assert.equal(bySession.summary.sessionId, "snapshot-other-session");
  assert.equal(bySession.summary.options?.effort, "high");
  assert.equal(bySession.summary.variant?.id, "high");

  runtime.switchModel(provider, "model-y");
  const byModel = await captureSummary(provider, runtime, session);
  assert.equal(byModel.summary.model, "model-y");
  assert.equal(byModel.summary.options?.effort, "high");
  assert.equal(byModel.summary.variant?.id, "high");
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
