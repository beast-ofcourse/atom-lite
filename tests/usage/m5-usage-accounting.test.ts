// Regression for M5: with exclusive TokenUsage, cost, breakdown, turn timing,
// context occupancy and token budgets must count cached prompt tokens once.
// The cumulative-cache test also pins that the session aggregate is reported
// next to (and is not replaced by) the last step's share.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import type { AgentEvent } from "../../dist/agent/types.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import {
  computeUsageCost,
  getUsageBreakdown,
  type UsageRecord,
} from "../../dist/usage/ledger.js";

test("cost bills uncached, cache read and cache write tokens once each", () => {
  const cost = computeUsageCost(
    { input: 10, output: 20, cacheRead: 2, cacheWrite: 5 },
    { input: 100, output: 50, cacheRead: 1000, cacheWrite: 200 },
  );
  assert.ok(cost);
  assert.ok(Math.abs(cost.costUsd - 0.005) < 1e-9);
  assert.ok(Math.abs(cost.costIfNoCacheUsd - 0.014) < 1e-9);
});

test("missing cache prices fall back to the input rate", () => {
  const cost = computeUsageCost(
    { input: 10, output: 20 },
    { input: 100, output: 50, cacheRead: 1000, cacheWrite: 200 },
  );
  assert.ok(cost);
  assert.ok(Math.abs(cost.costUsd - 0.014) < 1e-9);
  assert.ok(Math.abs(cost.costIfNoCacheUsd - 0.014) < 1e-9);
});

test("usage breakdown counts each prompt token once", () => {
  const record: UsageRecord = {
    timestamp: "",
    sessionId: "s",
    requestId: "r",
    provider: "openai",
    model: "gpt",
    usage: { input: 200, output: 10, cacheRead: 800 },
  };
  const [entry] = getUsageBreakdown([record]);
  assert.equal(entry.key, "openai/gpt");
  assert.equal(entry.tokens, 1010);
});

test("cumulative cache share aggregates every call while the last-step value stays per call", async () => {
  const provider = new FakeProvider([
    {
      text: "one",
      usage: { input: 100, output: 10, cacheRead: 900, total: 1010 },
    },
    {
      text: "two",
      usage: { input: 100, output: 10, cacheRead: 0, total: 110 },
    },
  ]);
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    workspace: mkdtempSync(join(tmpdir(), "m5-cumulative-")),
    tools: [],
  });
  const session = new InMemorySession("s", process.cwd());

  await runtime.runAgentTurn("q1", session, new AbortController().signal);
  await runtime.runAgentTurn("q2", session, new AbortController().signal);

  const cumulative = runtime.getCumulativeUsage();
  // The footer's old number: only the second call, which hit nothing.
  assert.equal(cumulative.cacheHitRate, 0);
  // The comparable number: 900 cached of 1100 prompt tokens across the session.
  assert.ok(
    Math.abs((cumulative.cumulativeCacheHitRate ?? 0) - 81.818) < 0.01,
    `got ${cumulative.cumulativeCacheHitRate}`,
  );
});

test("resumed sessions rebuild footer totals from persisted usage", async () => {
  const provider = new FakeProvider([
    {
      text: "one",
      usage: { input: 200, output: 10, cacheRead: 800, total: 1010 },
    },
  ]);
  const runtime = new AgentRuntime({
    provider,
    model: "m5-model",
    workspace: mkdtempSync(join(tmpdir(), "m5-restore-")),
    tools: [],
    usageLedger: {
      record: () => undefined,
      prices: { "m5-model": { input: 10, output: 20, cacheRead: 1 } },
    },
  });
  const session = new InMemorySession("s", process.cwd());

  await runtime.runAgentTurn("q1", session, new AbortController().signal);
  const liveUsage = runtime.getCumulativeUsage();
  const liveContext = runtime.getContextUsage().used;

  runtime.resetContextUsage();
  assert.equal(runtime.getCumulativeUsage().input, 0);
  runtime.restoreSessionState(session);

  assert.deepEqual(runtime.getCumulativeUsage(), liveUsage);
  assert.equal(runtime.getContextUsage().used, liveContext);
});

test("turn usage reports the full prompt once and budgets cached tokens", async () => {
  const events: AgentEvent[] = [];
  const provider = new FakeProvider([
    {
      text: "ok",
      usage: { input: 200, output: 10, cacheRead: 800, total: 1010 },
    },
  ]);
  const runtime = new AgentRuntime({
    provider,
    model: "m5-model",
    workspace: mkdtempSync(join(tmpdir(), "m5-usage-")),
    tools: [],
    maxTokensPerTurn: 1000,
    usageLedger: {
      record: () => undefined,
      prices: { "m5-model": { input: 10, output: 20, cacheRead: 1 } },
    },
  });
  runtime.setEventSink((event) => events.push(event));
  const session = new InMemorySession("s", process.cwd());

  await runtime.runAgentTurn("hi", session, new AbortController().signal);

  const timing = events
    .filter(
      (event): event is Extract<AgentEvent, { type: "turn_timing" }> =>
        event.type === "turn_timing",
    )
    .map((event) => event.timing)[0];
  assert.equal(timing.inputTokens, 1000);
  assert.equal(timing.cachedInputTokens, 800);
  assert.equal(timing.outputTokens, 10);

  const cumulative = runtime.getCumulativeUsage();
  assert.equal(cumulative.input, 200);
  assert.equal(cumulative.cacheRead, 800);
  assert.equal(cumulative.cacheHitRate, 80);
  assert.ok(Math.abs(cumulative.cost - 0.003) < 1e-9);
  assert.equal(runtime.getContextUsage().used, 1010);

  const warning = events.find(
    (event): event is Extract<AgentEvent, { type: "budget_warning" }> =>
      event.type === "budget_warning",
  );
  assert.ok(warning);
  assert.equal(warning.scope, "turn");
  assert.equal(warning.used, 1010);
});
