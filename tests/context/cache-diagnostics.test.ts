// Contract: per-call cache-miss attribution names the first changed prefix
// segment, records only the cache profile fields that were actually sent, and
// skips fingerprint hashing when the provider reports no cache counters.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { runModelTurn } from "../../dist/agent/model-turn.js";
import { ContextManager } from "../../dist/context/manager.js";
import { FakeProvider, type FakeResponse } from "../../dist/providers/fake.js";
import { OpenAICompatibleAdapter } from "../../dist/providers/openai-compatible.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import { GoalStore } from "../../dist/runtime/goal.js";
import type {
  ModelRequest,
  ModelResponse,
  ProviderCacheConfig,
} from "../../dist/types.js";
import type { UsageLedger, UsageRecord } from "../../dist/usage/ledger.js";

class CacheProvider extends FakeProvider {
  readonly cacheProfile?: ProviderCacheConfig;
  readonly cacheTtlMs?: number;
  readonly requests: ModelRequest[] = [];

  constructor(
    responses: FakeResponse[],
    cache: { cacheProfile?: ProviderCacheConfig; cacheTtlMs?: number } = {},
  ) {
    super(responses);
    if (cache.cacheProfile) this.cacheProfile = cache.cacheProfile;
    if (cache.cacheTtlMs !== undefined) this.cacheTtlMs = cache.cacheTtlMs;
  }

  override async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return super.generate(request);
  }
}

function memoryLedger(): { records: UsageRecord[]; ledger: UsageLedger } {
  const records: UsageRecord[] = [];
  return { records, ledger: { record: (record) => records.push(record) } };
}

const signal = () => new AbortController().signal;

const VALID_SUMMARY = SUMMARY_HEADINGS.map(
  (heading) => `${heading}\n- value`,
).join("\n\n");

test("first request attributes first-request and records the resolved cache profile", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-first-"));
  const provider = new CacheProvider(
    [
      {
        text: "SECRET ANSWER",
        usage: { input: 120, output: 8, total: 128, cacheRead: 0 },
      },
    ],
    {
      cacheProfile: {
        markers: "anthropic",
        sessionHeader: "X-Session-Id",
        sessionKey: "prompt_cache_key",
        ttl: "5m",
      },
      cacheTtlMs: 300_000,
    },
  );
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    systemPrompt: "SECRET SYSTEM PROMPT",
    tools: [],
    codeMode: { enabled: false },
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-first", dir);

  await runtime.runAgentTurn("SECRET QUESTION", session, signal());

  assert.equal(records.length, 1);
  assert.deepEqual(records[0].cacheMiss, { reason: "first-request" });
  assert.deepEqual(records[0].cacheProfile, {
    markers: "anthropic",
    sessionHeader: "X-Session-Id",
    sessionKey: "prompt_cache_key",
    ttl: "5m",
    ttlMs: 300_000,
  });
  assert.deepEqual(records[0].usage, {
    input: 120,
    output: 8,
    total: 128,
    cacheRead: 0,
  });
  assert.match(records[0].prefix?.hash ?? "", /^[0-9a-f]{64}$/);
  assert.equal(records[0].prefix?.changed, false);
  const serialized = JSON.stringify(records);
  assert.ok(!serialized.includes("SECRET"));
});

test("an unchanged prefix on the next turn records no miss", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-unchanged-"));
  const provider = new CacheProvider([
    {
      text: "one",
      usage: { input: 100, cacheRead: 1900, output: 5, total: 2005 },
    },
    {
      text: "two",
      usage: { input: 100, cacheRead: 1900, output: 5, total: 2005 },
    },
  ]);
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-unchanged", dir);

  await runtime.runAgentTurn("q1", session, signal());
  await runtime.runAgentTurn("q2", session, signal());

  assert.equal(records.length, 2);
  assert.deepEqual(records[0].cacheMiss, { reason: "first-request" });
  assert.equal(records[1].cacheMiss, undefined);
});

test("a tool-result step in the same turn records no miss", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-tool-step-"));
  const provider = new CacheProvider([
    {
      toolCalls: [{ id: "call-1", name: "noop", arguments: {} }],
      usage: { input: 100, cacheRead: 1900, output: 5, total: 2005 },
    },
    {
      text: "done",
      usage: { input: 100, cacheRead: 1900, output: 5, total: 2005 },
    },
  ]);
  const noopTool = {
    definition: { name: "noop", description: "noop", parameters: {} },
    execute: async () => ({
      toolCallId: "call-1",
      name: "noop",
      content: "SECRET TOOL OUTPUT",
    }),
  };
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [noopTool],
    codeMode: { enabled: false },
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-tool-step", dir);

  await runtime.runAgentTurn("q1", session, signal());

  assert.equal(records.length, 2);
  assert.deepEqual(records[0].cacheMiss, { reason: "first-request" });
  assert.equal(records[1].cacheMiss, undefined);
  assert.ok(!JSON.stringify(records).includes("SECRET"));
});

test("changing the system prompt attributes system-changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-system-"));
  const provider = new CacheProvider([
    { text: "one", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
    { text: "two", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
  ]);
  const { records, ledger } = memoryLedger();
  const contextManager = new ContextManager({
    systemPrompt: "SYSTEM PROMPT ONE",
    maxInputTokens: null,
    reserveOutputTokens: 4096,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider,
    model: "diag-model",
  });
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    contextManager,
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-system", dir);

  await runtime.runAgentTurn("q1", session, signal());
  contextManager.setSystemPrompt("SYSTEM PROMPT TWO");
  await runtime.runAgentTurn("q2", session, signal());

  assert.deepEqual(records[1].cacheMiss, {
    reason: "system-changed",
    detail: "leading system[0]",
  });
});

test("switching the model attributes model-switch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-model-"));
  const provider = new CacheProvider([
    { text: "one", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
    { text: "two", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
  ]);
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-model", dir);

  await runtime.runAgentTurn("q1", session, signal());
  runtime.switchModel(provider, "diag-model-two");
  await runtime.runAgentTurn("q2", session, signal());

  assert.deepEqual(records[1].cacheMiss, {
    reason: "model-switch",
    detail: "diag-model -> diag-model-two",
  });
});

test("changing the tool list attributes tools-changed with the names", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-tools-"));
  const provider = new CacheProvider([
    { text: "one", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
    { text: "two", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
  ]);
  const tool = (name: string) => ({
    definition: { name, description: `${name} tool`, parameters: {} },
    execute: async () => ({
      toolCallId: "call-1",
      name,
      content: "ok",
    }),
  });
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [tool("alpha")],
    codeMode: { enabled: false },
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-tools", dir);

  await runtime.runAgentTurn("q1", session, signal());
  runtime.setTools([tool("beta")]);
  await runtime.runAgentTurn("q2", session, signal());

  assert.deepEqual(records[1].cacheMiss, {
    reason: "tools-changed",
    detail: "+beta -alpha",
  });
});

test("tools-changed names added, removed and changed tools after one another", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-tool-detail-"));
  const provider = new CacheProvider([
    { text: "one", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
    { text: "two", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
  ]);
  const tool = (name: string, description: string) => ({
    definition: { name, description, parameters: {} },
    execute: async () => ({ toolCallId: "call-1", name, content: "ok" }),
  });
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [tool("alpha", "v1"), tool("beta", "v1")],
    codeMode: { enabled: false },
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-tool-detail", dir);

  await runtime.runAgentTurn("q1", session, signal());
  runtime.setTools([tool("alpha", "v2"), tool("gamma", "v1")]);
  await runtime.runAgentTurn("q2", session, signal());

  assert.deepEqual(records[1].cacheMiss, {
    reason: "tools-changed",
    detail: "+gamma -beta ~alpha",
  });
});

test("changing effort attributes options-changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-options-"));
  const provider = new CacheProvider([
    { text: "one", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
    { text: "two", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
  ]);
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-options", dir);

  await runtime.runAgentTurn("q1", session, signal());
  runtime.setEffort("high");
  await runtime.runAgentTurn("q2", session, signal());

  assert.deepEqual(records[1].cacheMiss, {
    reason: "options-changed",
    detail: "effort, reasoning",
  });
});

test("changing only the variant attributes options-changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-variant-"));
  const provider = new CacheProvider([
    { text: "one", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
    { text: "two", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
  ]);
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    variants: [
      { id: "default" },
      { id: "cached", settings: { reasoningEffort: "high" } },
    ],
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-variant", dir);

  await runtime.runAgentTurn("q1", session, signal());
  runtime.setVariant("cached");
  await runtime.runAgentTurn("q2", session, signal());

  assert.deepEqual(records[1].cacheMiss, {
    reason: "options-changed",
    detail: "variant",
  });
});

test("compaction attributes compaction and summary records carry the cache profile", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-compaction-"));
  const provider = new CacheProvider(
    [
      { text: "one", usage: { input: 20, output: 1, total: 21, cacheRead: 0 } },
      {
        text: VALID_SUMMARY,
        usage: { input: 30, output: 5, total: 35, cacheRead: 0 },
      },
      { text: "two", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
    ],
    {
      cacheProfile: { markers: "alibaba", ttl: "1h" },
      cacheTtlMs: 3_600_000,
    },
  );
  const { records, ledger } = memoryLedger();
  const contextManager = new ContextManager({
    systemPrompt: "STABLE SYSTEM",
    maxInputTokens: null,
    reserveOutputTokens: 4096,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider,
    model: "main-model",
    compactEveryNTurns: 2,
    compactionModel: "summary-model",
    usageLedger: ledger,
  });
  const runtime = new AgentRuntime({
    provider,
    model: "main-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    contextManager,
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-compaction", dir);

  await runtime.runAgentTurn("q1", session, signal());
  await runtime.runAgentTurn("q2", session, signal());

  assert.equal(records.length, 3);
  const summaryRecord = records.find(
    (record) => record.model === "summary-model",
  );
  assert.ok(summaryRecord);
  assert.deepEqual(summaryRecord.cacheProfile, {
    markers: "alibaba",
    ttl: "1h",
    ttlMs: 3_600_000,
  });
  const mainRecords = records.filter((record) => record.model === "main-model");
  assert.equal(mainRecords.length, 2);
  assert.deepEqual(mainRecords[1].cacheMiss, {
    reason: "compaction",
    detail: "compaction summary present",
  });
});

test("volatile trailing context changes are not reported as prefix drift", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-volatile-"));
  const provider = new CacheProvider([
    {
      text: "one",
      usage: { input: 100, cacheRead: 1900, output: 1, total: 2001 },
    },
    {
      text: "two",
      usage: { input: 100, cacheRead: 1900, output: 1, total: 2001 },
    },
  ]);
  const goalStore = new GoalStore();
  const { records, ledger } = memoryLedger();
  const contextManager = new ContextManager({
    systemPrompt: "STABLE SYSTEM",
    maxInputTokens: null,
    reserveOutputTokens: 4096,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider,
    model: "diag-model",
    cacheMode: "automatic",
  });
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    contextManager,
    goalStore,
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-volatile", dir);

  goalStore.set("GOAL ONE");
  await runtime.runAgentTurn("q1", session, signal());
  goalStore.set("A COMPLETELY DIFFERENT GOAL");
  await runtime.runAgentTurn("q2", session, signal());

  assert.equal(records.length, 2);
  assert.deepEqual(records[0].cacheMiss, { reason: "first-request" });
  assert.equal(records[1].cacheMiss, undefined);
  assert.ok(JSON.stringify(provider.requests[0].messages).includes("GOAL ONE"));
  assert.ok(
    JSON.stringify(provider.requests[1].messages).includes(
      "A COMPLETELY DIFFERENT GOAL",
    ),
  );
});

test("rewriting an earlier message attributes history-rewritten", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-rewrite-"));
  const provider = new CacheProvider([
    { text: "one", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
    { text: "two", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
  ]);
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-rewrite", dir);

  await runtime.runAgentTurn("q1", session, signal());
  session.messages[0] = {
    role: "user",
    content: [{ type: "text", text: "rewritten question" }],
  };
  await runtime.runAgentTurn("q2", session, signal());

  assert.deepEqual(records[1].cacheMiss, {
    reason: "history-rewritten",
    detail: "conversation[0]",
  });
});

test("a shorter history with no summary attributes compaction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-shrink-"));
  const provider = new CacheProvider([
    { text: "one", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
    { text: "two", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
  ]);
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-shrink", dir);
  session.messages.push({
    role: "user",
    content: [{ type: "text", text: "old question" }],
  });
  session.messages.push({
    role: "assistant",
    content: [{ type: "text", text: "old answer" }],
  });

  await runtime.runAgentTurn("q1", session, signal());
  session.messages.splice(1);
  await runtime.runAgentTurn("q2", session, signal());

  assert.deepEqual(records[1].cacheMiss, {
    reason: "compaction",
    detail: "history shrank at conversation[1]",
  });
});

test("extension rewrites of an earlier outgoing message surface as history-rewritten", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-mutation-"));
  const provider = new CacheProvider([
    { text: "one", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
    { text: "two", usage: { input: 10, output: 1, total: 11, cacheRead: 0 } },
  ]);
  const { records, ledger } = memoryLedger();
  let rewrite = false;
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    usageLedger: ledger,
    extensionDispatch: (event: string, payload: any) => {
      if (event === "before_provider_request" && rewrite) {
        payload.messages[1] = {
          role: "user",
          content: [{ type: "text", text: "EXTENSION REWRITE" }],
        };
      }
      return [];
    },
  } as any);
  const session = new InMemorySession("sess-diag-mutation", dir);

  await runtime.runAgentTurn("q1", session, signal());
  rewrite = true;
  await runtime.runAgentTurn("q2", session, signal());

  assert.deepEqual(records[1].cacheMiss, {
    reason: "history-rewritten",
    detail: "conversation[0]",
  });
});

test("a cache read drop after the cache lifetime attributes idle-ttl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-idle-"));
  const provider = new CacheProvider(
    [
      {
        text: "one",
        usage: { input: 1000, output: 5, cacheRead: 4000, total: 5005 },
      },
      {
        text: "two",
        usage: { input: 5000, output: 5, cacheRead: 0, total: 5005 },
      },
    ],
    { cacheTtlMs: 5 },
  );
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-idle", dir);

  await runtime.runAgentTurn("q1", session, signal());
  await new Promise((resolve) => setTimeout(resolve, 20));
  await runtime.runAgentTurn("q2", session, signal());

  assert.equal(records[1].cacheMiss?.reason, "idle-ttl");
  assert.match(records[1].cacheMiss?.detail ?? "", /^idle \d+ms > ttl 5ms$/);
});

test("a cache read drop within the cache lifetime attributes provider-eviction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-eviction-"));
  const provider = new CacheProvider(
    [
      {
        text: "one",
        usage: { input: 1000, output: 5, cacheRead: 4000, total: 5005 },
      },
      {
        text: "two",
        usage: { input: 5000, output: 5, cacheRead: 0, total: 5005 },
      },
    ],
    { cacheTtlMs: 3_600_000 },
  );
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    usageLedger: ledger,
  });
  const session = new InMemorySession("sess-diag-eviction", dir);

  await runtime.runAgentTurn("q1", session, signal());
  await runtime.runAgentTurn("q2", session, signal());

  assert.deepEqual(records[1].cacheMiss, {
    reason: "provider-eviction",
    detail: "cacheRead 0 of 5000 prompt tokens",
  });
});

test("fingerprinting only runs when a usage ledger is enabled", async () => {
  const run = async (withLedger: boolean, sessionId: string) => {
    const dir = mkdtempSync(join(tmpdir(), "cache-diag-gate-"));
    let serializations = 0;
    // An inherited toJSON (not an own key) avoids the token estimator's
    // legacy JSON path while still proving whether the messages were hashed.
    const injected = Object.assign(
      Object.create({
        toJSON() {
          serializations += 1;
          return {
            role: "assistant",
            content: [{ type: "text", text: "injected" }],
          };
        },
      }),
      {
        role: "assistant",
        content: [{ type: "text", text: "injected" }],
      },
    );
    const { records, ledger } = memoryLedger();
    const runtime = new AgentRuntime({
      provider: new FakeProvider([
        { text: "ok", usage: { input: 10, output: 1, cacheRead: 0 } },
      ]),
      model: "diag-model",
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      usageLedger: withLedger ? ledger : undefined,
      extensionDispatch: (event: string, payload: any) => {
        if (event === "context_build") payload.messages.push(injected);
        return [];
      },
    } as any);
    await runtime.runAgentTurn(
      "q",
      new InMemorySession(sessionId, dir),
      signal(),
    );
    return { serializations, records };
  };

  const withoutLedger = await run(false, "sess-diag-gate-off");
  assert.equal(withoutLedger.serializations, 0);
  assert.equal(withoutLedger.records.length, 0);

  const withLedger = await run(true, "sess-diag-gate-on");
  assert.ok(withLedger.serializations > 0);
  assert.deepEqual(withLedger.records[0].cacheMiss, {
    reason: "first-request",
  });
});

test("the OpenAI-compatible adapter's resolved cache profile reaches the ledger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-adapter-"));
  const originalFetch = globalThis.fetch;
  const seen: any[] = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    seen.push({ body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(
      [
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 12,
            completion_tokens: 3,
            total_tokens: 15,
            prompt_tokens_details: { cached_tokens: 4 },
          },
        })}`,
        "",
        "data: [DONE]",
        "",
      ].join("\n"),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof fetch;
  try {
    const provider = new OpenAICompatibleAdapter({
      id: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "anthropic/claude-sonnet-4",
      cache: { ttl: "1h" },
    });
    const { records, ledger } = memoryLedger();
    const runtime = new AgentRuntime({
      provider,
      model: "anthropic/claude-sonnet-4",
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      usageLedger: ledger,
    });
    const session = new InMemorySession("sess-diag-adapter", dir);

    await runtime.runAgentTurn("hi", session, signal());

    assert.equal(seen.length, 1);
    assert.equal(records.length, 1);
    assert.deepEqual(records[0].cacheProfile, {
      markers: "anthropic",
      sessionHeader: "X-Session-Id",
      sessionKey: "prompt_cache_key",
      ttl: "1h",
      ttlMs: 3_600_000,
    });
    assert.deepEqual(records[0].cacheMiss, { reason: "first-request" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a provider reporting no cache counters records the profile but no miss and does no hashing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-no-counters-"));
  let serializations = 0;
  const injected = Object.assign(
    Object.create({
      toJSON() {
        serializations += 1;
        return {
          role: "assistant",
          content: [{ type: "text", text: "injected" }],
        };
      },
    }),
    {
      role: "assistant",
      content: [{ type: "text", text: "injected" }],
    },
  );
  const provider = new CacheProvider(
    [{ text: "ok", usage: { input: 10, output: 1, total: 11 } }],
    {
      cacheProfile: {
        markers: "anthropic",
        sessionHeader: "X-Session-Id",
        sessionKey: "prompt_cache_key",
        ttl: "5m",
      },
      cacheTtlMs: 300_000,
    },
  );
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    usageLedger: ledger,
    extensionDispatch: (event: string, payload: any) => {
      if (event === "context_build") payload.messages.push(injected);
      return [];
    },
  } as any);
  await runtime.runAgentTurn(
    "q",
    new InMemorySession("sess-no-counters", dir),
    signal(),
  );

  assert.equal(serializations, 0);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].cacheProfile, {
    markers: "anthropic",
    sessionHeader: "X-Session-Id",
    sessionKey: "prompt_cache_key",
    ttl: "5m",
    ttlMs: 300_000,
  });
  assert.equal(records[0].cacheMiss, undefined);
});

test("a direct runModelTurn without a tracker records the profile but no miss attribution", async () => {
  const provider = new CacheProvider([
    { text: "ok", usage: { input: 10, output: 1, cacheRead: 0 } },
  ]);
  const { records, ledger } = memoryLedger();
  for await (const _event of runModelTurn({
    provider,
    model: "diag-model",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [],
    effort: "medium",
    signal: signal(),
    usageLedger: ledger,
    sessionId: "sess-direct",
  })) {
    // Consume the turn so the ledger record is written.
  }
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].cacheProfile, {});
  assert.equal(records[0].cacheMiss, undefined);
});

test("the cache profile summary omits session fields when no session id was sent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-no-session-"));
  const provider = new CacheProvider(
    [
      {
        text: "ok",
        usage: { input: 10, output: 1, cacheRead: 0 },
      },
    ],
    {
      cacheProfile: {
        markers: "anthropic",
        sessionHeader: "X-Session-Id",
        sessionKey: "prompt_cache_key",
        ttl: "5m",
      },
      cacheTtlMs: 300_000,
    },
  );
  const { records, ledger } = memoryLedger();
  const runtime = new AgentRuntime({
    provider,
    model: "diag-model",
    workspace: dir,
    tools: [],
    codeMode: { enabled: false },
    usageLedger: ledger,
  });
  await runtime.runAgentTurn("q", new InMemorySession("", dir), signal());
  assert.deepEqual(records[0].cacheProfile, {
    markers: "anthropic",
    ttl: "5m",
    ttlMs: 300_000,
  });
});

test("cache fingerprint state is isolated per runtime", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-diag-isolation-"));
  const run = async (sessionId: string) => {
    const provider = new CacheProvider([
      {
        text: "ok",
        usage: { input: 10, output: 1, cacheRead: 0 },
      },
    ]);
    const { records, ledger } = memoryLedger();
    const runtime = new AgentRuntime({
      provider,
      model: "diag-model",
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      usageLedger: ledger,
    });
    await runtime.runAgentTurn(
      "q",
      new InMemorySession(sessionId, dir),
      signal(),
    );
    return records;
  };

  const first = await run("shared-session");
  const second = await run("shared-session");
  assert.deepEqual(first[0].cacheMiss, { reason: "first-request" });
  assert.deepEqual(second[0].cacheMiss, { reason: "first-request" });
});
