// Contract: the runtime warms only top-level sessions, re-anchors warming to
// every real model request (including compaction summaries), never pings while
// a request is running, reuses the last request's full shape, stops on a real
// cache miss until the next real request, retries after a failed ping, and
// honors the provider/model cache.warming override.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { ContextManager } from "../../dist/context/manager.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import { ConfigSchema } from "../../dist/config/schema.js";
import { createProvider } from "../../dist/providers/factory.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { readTool } from "../../dist/tools/index.js";
import type { ModelRequest, TokenUsage } from "../../dist/types.js";
import type { ProviderCacheConfig } from "../../dist/types.js";
import type { AgentRuntimeOptions } from "../../dist/agent/types.js";

const KEEP_ALIVE_PROMPT =
  "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK";

const SUMMARY_TEXT = SUMMARY_HEADINGS.map(
  (heading, index) => `${heading}\n- ${index === 0 ? "SUMMARY" : "value"}`,
).join("\n\n");

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for condition");
    }
    await sleep(5);
  }
}

function isPing(request: ModelRequest): boolean {
  const last = request.messages.at(-1);
  if (last?.role !== "user" || !Array.isArray(last.content)) return false;
  return (
    last.content.length === 1 &&
    last.content[0]?.type === "text" &&
    last.content[0].text === KEEP_ALIVE_PROMPT
  );
}

const isSummary = (request: ModelRequest): boolean =>
  JSON.stringify(request.messages).includes(
    "Summarize the following conversation history",
  );

interface Reply {
  text?: string;
  usage?: TokenUsage;
  error?: Error;
  delayMs?: number;
}

interface Captured {
  request: ModelRequest;
  startedAt: number;
  finishedAt?: number;
}

class CapturingProvider {
  readonly id = "capture";
  cacheTtlMs?: number;
  cacheProfile?: ProviderCacheConfig;
  readonly requests: Captured[] = [];
  readonly pings: Captured[] = [];
  overlaps = 0;
  private active = 0;
  private readonly reply: (request: ModelRequest) => Reply;

  constructor(reply: (request: ModelRequest) => Reply) {
    this.reply = reply;
  }

  async generate(request: ModelRequest) {
    const record: Captured = { request, startedAt: Date.now() };
    if (this.active > 0) this.overlaps += 1;
    this.requests.push(record);
    if (isPing(request)) this.pings.push(record);
    this.active += 1;
    try {
      const result = this.reply(request);
      if (result.delayMs) await sleep(result.delayMs);
      if (result.error) throw result.error;
      return {
        message: {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: result.text ?? "ok" }],
        },
        toolCalls: [],
        finishReason: "stop" as const,
        usage: result.usage,
      };
    } finally {
      this.active -= 1;
      record.finishedAt = Date.now();
    }
  }
}

function newRuntime(
  provider: CapturingProvider,
  warming: AgentRuntimeOptions["warming"],
  extra: Partial<AgentRuntimeOptions> = {},
): AgentRuntime {
  const workspace = mkdtempSync(join(tmpdir(), "warm-runtime-"));
  return new AgentRuntime({
    provider: provider as any,
    model: "model-x",
    workspace,
    tools: [readTool],
    codeMode: { enabled: false },
    warming,
    ...extra,
  });
}

const hitPing = (): Reply => ({
  text: "OK",
  usage: { cacheRead: 100, cacheWrite: 5 },
});

const normalAnswer = (): Reply => ({
  text: "answer",
  usage: { input: 20, output: 2 },
});

test("a warming ping reuses the last real request's full shape without persisting it", async () => {
  const provider = new CapturingProvider((request) =>
    isPing(request) ? hitPing() : normalAnswer(),
  );
  provider.cacheTtlMs = 30_000;
  const dir = mkdtempSync(join(tmpdir(), "warm-shape-"));
  const runtime = new AgentRuntime({
    provider: provider as any,
    model: "model-x",
    workspace: dir,
    tools: [readTool],
    codeMode: { enabled: false },
    variants: [
      {
        id: "high",
        settings: { reasoningEffort: "high" },
        headers: { "X-Variant": "high" },
      },
    ],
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
    warming: { interval: 40, duration: 60_000 },
  });
  try {
    const session = new InMemorySession("sess-warm", dir);
    await runtime.runAgentTurn("hello", session, new AbortController().signal);
    await waitFor(() => provider.pings.length >= 1);
    const real = provider.requests[0];
    const ping = provider.pings[0];
    assert.equal(real.request.sessionId, "sess-warm");
    assert.equal(ping.request.sessionId, "sess-warm");
    assert.equal(ping.request.model, real.request.model);
    assert.deepEqual(ping.request.tools, real.request.tools);
    assert.deepEqual(ping.request.variant, real.request.variant);
    assert.deepEqual(ping.request.options, {
      ...real.request.options,
      max_tokens: 1,
    });
    assert.deepEqual(
      ping.request.messages.slice(0, real.request.messages.length),
      real.request.messages,
    );
    assert.equal(
      ping.request.messages.length,
      real.request.messages.length + 1,
    );
    const last = ping.request.messages.at(-1)!;
    assert.equal(last.role, "user");
    assert.deepEqual(last.content, [{ type: "text", text: KEEP_ALIVE_PROMPT }]);
    assert.equal(provider.overlaps, 0);
    assert.deepEqual(
      session.messages.map((message) => message.role),
      ["user", "assistant"],
    );
    assert.doesNotMatch(JSON.stringify(session.messages), /keep-alive/);
  } finally {
    runtime.resetContextUsage();
  }
});

test("the runtime derives the auto interval from the provider's cache lifetime", async () => {
  const provider = new CapturingProvider((request) =>
    isPing(request) ? hitPing() : normalAnswer(),
  );
  provider.cacheTtlMs = 120;
  const runtime = newRuntime(provider, true);
  try {
    const session = new InMemorySession("sess-auto");
    await runtime.runAgentTurn("hello", session, new AbortController().signal);
    const real = provider.requests[0];
    await waitFor(() => provider.pings.length >= 1);
    const ping = provider.pings[0];
    const elapsed = ping.startedAt - real.startedAt;
    assert.ok(elapsed >= 90, `ping landed after ${elapsed}ms`);
    assert.ok(elapsed < 1_000, `ping landed after ${elapsed}ms`);
  } finally {
    runtime.resetContextUsage();
  }
});

test("a new real request re-anchors the warming interval", async () => {
  const provider = new CapturingProvider((request) =>
    isPing(request) ? hitPing() : normalAnswer(),
  );
  provider.cacheTtlMs = 30_000;
  const runtime = newRuntime(provider, { interval: 200, duration: 60_000 });
  try {
    const session = new InMemorySession("sess-reanchor");
    await runtime.runAgentTurn("first", session, new AbortController().signal);
    await sleep(100);
    const secondAt = Date.now();
    await runtime.runAgentTurn("second", session, new AbortController().signal);
    // Past the first request's 200ms deadline, but not the second's.
    await sleep(120);
    assert.equal(provider.pings.length, 0);
    await waitFor(() => provider.pings.length >= 1);
    assert.ok(
      provider.pings[0].startedAt >= secondAt + 180,
      `ping landed ${provider.pings[0].startedAt - secondAt}ms after the second request`,
    );
  } finally {
    runtime.resetContextUsage();
  }
});

test("warming waits for an in-flight model request and pings immediately after", async () => {
  const provider = new CapturingProvider((request) =>
    isPing(request)
      ? hitPing()
      : { text: "answer", usage: { input: 20, output: 2 }, delayMs: 120 },
  );
  provider.cacheTtlMs = 30_000;
  const runtime = newRuntime(provider, { interval: 30, duration: 60_000 });
  try {
    const session = new InMemorySession("sess-inflight");
    await runtime.runAgentTurn("slow", session, new AbortController().signal);
    const real = provider.requests[0];
    assert.ok(real.finishedAt !== undefined);
    assert.ok(
      provider.pings.length >= 1,
      "the deferred ping was sent as soon as the real request finished",
    );
    const ping = provider.pings[0];
    assert.ok(
      ping.startedAt >= real.finishedAt,
      "the ping started only after the real request finished",
    );
    assert.equal(provider.overlaps, 0);
  } finally {
    runtime.resetContextUsage();
  }
});

test("warming waits for an in-flight compaction summary and pings immediately after", async () => {
  const provider = new CapturingProvider((request) => {
    if (isPing(request)) return hitPing();
    if (isSummary(request)) {
      return {
        text: SUMMARY_TEXT,
        usage: { input: 100, output: 20 },
        delayMs: 120,
      };
    }
    return normalAnswer();
  });
  provider.cacheTtlMs = 30_000;
  const dir = mkdtempSync(join(tmpdir(), "warm-summary-"));
  const contextManager = new ContextManager({
    systemPrompt: "STABLE SYSTEM PROMPT",
    maxInputTokens: null,
    reserveOutputTokens: 10,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: provider as any,
    model: "model-x",
    keepTokens: 1,
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
  const runtime = new AgentRuntime({
    provider: provider as any,
    model: "model-x",
    workspace: dir,
    tools: [readTool],
    codeMode: { enabled: false },
    contextManager,
    warming: { interval: 30, duration: 60_000 },
  });
  try {
    const session = new InMemorySession("sess-summary", dir);
    for (let i = 0; i < 12; i++) {
      session.messages.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `message ${i} ${"x".repeat(300)}` }],
      });
    }
    await runtime.compactSession(
      session,
      undefined,
      new AbortController().signal,
    );
    const summary = provider.requests.find((entry) => isSummary(entry.request));
    assert.ok(summary, "compaction issued a summary request");
    assert.ok(summary.finishedAt !== undefined);
    await waitFor(() => provider.pings.length >= 1);
    assert.ok(
      provider.pings[0].startedAt >= summary.finishedAt,
      "the ping started only after the summary request finished",
    );
    assert.equal(provider.overlaps, 0);
  } finally {
    runtime.resetContextUsage();
  }
});

test("a real request waits for an in-flight ping enabled by the provider profile", async () => {
  const provider = new CapturingProvider((request) =>
    isPing(request) ? { ...hitPing(), delayMs: 120 } : normalAnswer(),
  );
  provider.cacheTtlMs = 30_000;
  provider.cacheProfile = { warming: { interval: 30, duration: 60_000 } };
  const runtime = newRuntime(provider, false);
  try {
    const session = new InMemorySession("sess-ping-wait");
    await runtime.runAgentTurn("first", session, new AbortController().signal);
    await waitFor(() => provider.pings.length >= 1);
    const ping = provider.pings[0];
    assert.equal(ping.finishedAt, undefined, "the ping is still in flight");

    await runtime.runAgentTurn("second", session, new AbortController().signal);
    const secondReal = provider.requests.filter(
      (entry) => !isPing(entry.request),
    )[1];
    assert.ok(secondReal, "the second real request was dispatched");
    assert.ok(
      secondReal.startedAt >= (ping.finishedAt ?? Infinity),
      "the real request started only after the ping settled",
    );
    assert.equal(provider.overlaps, 0);
  } finally {
    runtime.resetContextUsage();
  }
});

test("a ping miss stops warming until the next real request", async () => {
  let pingCount = 0;
  const provider = new CapturingProvider((request) => {
    if (!isPing(request)) return normalAnswer();
    pingCount += 1;
    return pingCount === 1
      ? { text: "OK", usage: { cacheRead: 1, cacheWrite: 20 } }
      : hitPing();
  });
  provider.cacheTtlMs = 30_000;
  const runtime = newRuntime(provider, { interval: 30, duration: 60_000 });
  try {
    const session = new InMemorySession("sess-miss");
    await runtime.runAgentTurn("first", session, new AbortController().signal);
    await waitFor(() => provider.pings.length >= 1);
    await sleep(100);
    assert.equal(provider.pings.length, 1);

    await runtime.runAgentTurn("second", session, new AbortController().signal);
    await waitFor(() => provider.pings.length >= 2);
    assert.equal(provider.pings.length, 2);
  } finally {
    runtime.resetContextUsage();
  }
});

test("a failed ping is skipped and retried at the next interval", async () => {
  let pingCount = 0;
  const provider = new CapturingProvider((request) => {
    if (!isPing(request)) return normalAnswer();
    pingCount += 1;
    if (pingCount === 1) return { error: new Error("ping failed") };
    return hitPing();
  });
  provider.cacheTtlMs = 30_000;
  const runtime = newRuntime(provider, { interval: 30, duration: 60_000 });
  try {
    const session = new InMemorySession("sess-retry");
    await runtime.runAgentTurn("hello", session, new AbortController().signal);
    await waitFor(() => provider.pings.length >= 2);
    assert.ok(
      provider.pings[1].startedAt - provider.pings[0].startedAt >= 20,
      "the retry waited for the next interval",
    );
    assert.deepEqual(
      session.messages.map((message) => message.role),
      ["user", "assistant"],
    );
  } finally {
    runtime.resetContextUsage();
  }
});

test("switching models cancels warming and resolves the new provider's setting", async () => {
  const first = new CapturingProvider((request) =>
    isPing(request) ? hitPing() : normalAnswer(),
  );
  first.cacheProfile = { warming: { interval: 30, duration: 5_000 } };
  const second = new CapturingProvider((request) =>
    isPing(request) ? hitPing() : normalAnswer(),
  );
  second.cacheProfile = { warming: false };
  const runtime = newRuntime(first, false);
  try {
    const session = new InMemorySession("sess-switch");
    await runtime.runAgentTurn("first", session, new AbortController().signal);
    runtime.switchModel(second as any, "model-y");
    await sleep(100);
    assert.equal(first.pings.length, 0);
    assert.equal(second.pings.length, 0);

    runtime.switchModel(first as any, "model-x");
    await runtime.runAgentTurn("second", session, new AbortController().signal);
    await waitFor(() => first.pings.length >= 1);
    assert.equal(first.pings.length, 1);
  } finally {
    runtime.resetContextUsage();
  }
});

test("provider cache.warming overrides the global setting and explicit false disables it", async () => {
  const providerEnabled = new CapturingProvider((request) =>
    isPing(request) ? hitPing() : normalAnswer(),
  );
  providerEnabled.cacheProfile = {
    warming: { interval: 30, duration: 5_000 },
  };
  const enabledRuntime = newRuntime(providerEnabled, false);
  try {
    const session = new InMemorySession("sess-enabled");
    await enabledRuntime.runAgentTurn(
      "hello",
      session,
      new AbortController().signal,
    );
    await waitFor(() => providerEnabled.pings.length >= 1);
    assert.equal(providerEnabled.pings.length, 1);
  } finally {
    enabledRuntime.resetContextUsage();
  }

  const providerDisabled = new CapturingProvider((request) =>
    isPing(request) ? hitPing() : normalAnswer(),
  );
  providerDisabled.cacheProfile = { warming: false };
  const disabledRuntime = newRuntime(providerDisabled, {
    interval: 30,
    duration: 5_000,
  });
  try {
    const session = new InMemorySession("sess-disabled");
    await disabledRuntime.runAgentTurn(
      "hello",
      session,
      new AbortController().signal,
    );
    await sleep(100);
    assert.equal(providerDisabled.pings.length, 0);
  } finally {
    disabledRuntime.resetContextUsage();
  }
});

test("a model cache.warming setting resolves over the provider setting", async () => {
  const config = ConfigSchema.parse({
    defaultProvider: "main",
    providers: {
      main: {
        type: "openai-compatible",
        baseUrl: "https://api.openai.com/v1",
        model: "m",
        cache: { warming: false },
        models: {
          m: { cache: { warming: { interval: 30, duration: 5_000 } } },
        },
      },
    },
  });
  const adapter = createProvider(config, "main", "m") as {
    cacheProfile?: ProviderCacheConfig;
  };
  assert.deepEqual(adapter.cacheProfile?.warming, {
    interval: 30,
    duration: 5_000,
  });

  const provider = new CapturingProvider((request) =>
    isPing(request) ? hitPing() : normalAnswer(),
  );
  provider.cacheProfile = adapter.cacheProfile;
  const runtime = newRuntime(provider, false);
  try {
    const session = new InMemorySession("sess-model-override");
    await runtime.runAgentTurn("hello", session, new AbortController().signal);
    await waitFor(() => provider.pings.length >= 1);
    assert.equal(provider.pings.length, 1);
  } finally {
    runtime.resetContextUsage();
  }
});

test("a child runtime never creates or starts a warmer", async () => {
  const provider = new CapturingProvider((request) =>
    isPing(request) ? hitPing() : normalAnswer(),
  );
  provider.cacheProfile = {
    warming: { interval: 20, duration: 5_000 },
  };
  const runtime = newRuntime(provider, true, { allowWarming: false });
  try {
    const session = new InMemorySession("sess-child");
    await runtime.runAgentTurn("hello", session, new AbortController().signal);
    await sleep(100);
    assert.equal(provider.pings.length, 0);
  } finally {
    runtime.resetContextUsage();
  }
});

test("the goal reviewer child runtime never creates or starts a warmer", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "warm-reviewer-"));
  writeFileSync(join(workspace, "a.txt"), "hello");
  const verdict = JSON.stringify({
    verdict: "PROMISE-DONE",
    criteria: [{ criterion: "a.txt", met: true, evidence: "a.txt:1" }],
    findings: [],
    summary: "done",
  });
  const provider = new CapturingProvider((request) =>
    isPing(request)
      ? hitPing()
      : { text: verdict, usage: { input: 10, output: 5 }, delayMs: 60 },
  );
  provider.cacheProfile = {
    warming: { interval: 10, duration: 5_000 },
  };
  const { createGoalReviewerSpawner } =
    await import("../../dist/runtime/goal-reviewer.js");
  const { BackgroundTaskManager } =
    await import("../../dist/runtime/background-tasks.js");
  const spawner = createGoalReviewerSpawner({
    provider: provider as any,
    workspace,
    tools: [readTool],
    backgroundTasks: new BackgroundTaskManager(),
  });
  await spawner(
    {
      statement: "create a.txt",
      criteria: ["a.txt exists"],
      finalClaim: "created a.txt",
      todos: [],
      changeEvidence: "a.txt | 1 +",
    } as any,
    new AbortController().signal,
  );
  await sleep(60);
  assert.equal(provider.requests.length, 1);
  assert.equal(provider.pings.length, 0);
});
