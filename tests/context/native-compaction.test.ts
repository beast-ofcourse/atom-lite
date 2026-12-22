// Contract: provider-managed compaction stores an opaque checkpoint payload,
// keeps recent user messages, never falls back to summary on rejection, and
// replays the original conversation when the model changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../../dist/context/manager.js";

function messages(count: number): any[] {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `message ${i} ${"x".repeat(180)}` }],
  }));
}

function harness(
  compact: (request: any) => Promise<any>,
  onModelRequest?: {
    onStart: (request: any) => void | Promise<void>;
    onEnd: () => void;
  },
) {
  const requests: any[] = [];
  const generateCalls: any[] = [];
  const provider = {
    id: "native-provider",
    model: "model-a",
    compact,
    generate: async (request: any) => {
      generateCalls.push(request);
      requests.push(request);
      return {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "answer" }],
        },
        toolCalls: [],
        finishReason: "stop",
      };
    },
  };
  const cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 10,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    compactionStrategy: "native",
    provider: provider as any,
    model: "model-a",
    userInstructionsPath: "/tmp/missing-native-AGENTS.md",
    ...(onModelRequest ? { onModelRequest } : {}),
  });
  return { cm, provider, generateCalls };
}

test("native compaction records the provider payload and keeps user messages", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-native-"));
  const calls: any[] = [];
  const { cm } = harness(async (request) => {
    calls.push(request);
    return { payload: "opaque-checkpoint" };
  });
  cm.setForceCompact(true);
  const built = await cm.build(dir, messages(10));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "model-a");
  assert.ok(calls[0].keepTokens > 0);
  const checkpoint = cm.getLastCompactionCheckpoint();
  assert.equal(checkpoint?.strategy, "native");
  assert.equal(checkpoint?.native?.provider, "native-provider");
  assert.equal(checkpoint?.native?.model, "model-a");
  assert.equal(checkpoint?.native?.payload, "opaque-checkpoint");
  assert.match(JSON.stringify(built), /opaque-checkpoint/);
});

test("native compaction awaits an async observer onStart before compacting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-native-observer-"));
  const calls: any[] = [];
  let release!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { cm } = harness(
    async (request) => {
      calls.push(request);
      return { payload: "opaque-checkpoint" };
    },
    {
      onStart: async () => {
        markStarted();
        await gate;
      },
      onEnd: () => {},
    },
  );
  cm.setForceCompact(true);
  const build = cm.build(dir, messages(10));
  await started;
  assert.equal(calls.length, 0);
  release();
  await build;
  assert.equal(calls.length, 1);
});

test("native compaction passes the last request's cache-relevant shape", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-native-shape-"));
  const calls: any[] = [];
  const { cm } = harness(async (request) => {
    calls.push(request);
    return { payload: "opaque-checkpoint" };
  });
  const tools = [{ name: "read", description: "read a file", parameters: {} }];
  const variant = { id: "high", settings: { reasoningEffort: "high" } };
  const options = { effort: "high", reasoning: "high", temperature: 0.2 };
  cm.setSummaryShape({
    sessionId: "sess-native",
    tools,
    variant,
    options,
  });
  cm.setForceCompact(true);
  await cm.build(dir, messages(10));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, "sess-native");
  assert.deepEqual(calls[0].tools, tools);
  assert.deepEqual(calls[0].variant, variant);
  assert.deepEqual(calls[0].options, options);
});

test("the provider payload replays on later builds and after resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-native-replay-"));
  const { cm } = harness(async () => ({ payload: "replay-payload" }));
  cm.setForceCompact(true);
  await cm.build(dir, messages(10));
  const checkpoint = cm.getLastCompactionCheckpoint();
  assert.equal(checkpoint?.native?.payload, "replay-payload");

  cm.setForceCompact(false);
  const later = await cm.build(dir, messages(12));
  assert.match(JSON.stringify(later), /replay-payload/);

  const resumed = harness(async () => ({ payload: "unused" })).cm;
  resumed.setSessionMemory("[provider checkpoint]", 10, checkpoint);
  const replayed = await resumed.build(dir, messages(12));
  assert.match(JSON.stringify(replayed), /replay-payload/);
});

test("a native rejection is an error, not a downgrade to summary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-native-reject-"));
  const { cm, generateCalls } = harness(async () => {
    throw new Error("native compaction rejected");
  });
  cm.setForceCompact(true);
  await cm.build(dir, messages(10));
  assert.match(cm.consumeCompactionFailure() ?? "", /native/i);
  assert.equal(cm.getSessionMemory(), null);
  assert.equal(generateCalls.length, 0);
});

test("a model switch replays the original conversation instead of the payload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-native-switch-"));
  const { cm } = harness(async () => ({ payload: "old-payload" }));
  cm.setSessionMemory("[provider checkpoint]", 8, {
    schemaVersion: 1,
    summary: "[provider checkpoint]",
    coveredCount: 8,
    coveredTokens: 400,
    keptCount: 2,
    model: "model-a",
    strategy: "native",
    native: {
      provider: "native-provider",
      model: "model-a",
      payload: "old-payload",
    },
  });
  cm.setProvider(
    {
      id: "native-provider",
      model: "model-b",
      generate: async () => ({
        message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
        toolCalls: [],
        finishReason: "stop",
      }),
    } as any,
    "model-b",
  );
  const history = messages(10);
  const built = await cm.build(dir, history);
  assert.match(JSON.stringify(built), /message 0 /);
  assert.doesNotMatch(JSON.stringify(built), /old-payload/);
});

test("manual compaction records a native checkpoint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-native-manual-"));
  const { cm } = harness(async () => ({ payload: "manual-payload" }));
  const summary = await cm.compactHistory(dir, messages(10));
  assert.match(summary ?? "", /provider checkpoint/i);
  assert.equal(
    cm.getLastCompactionCheckpoint()?.native?.payload,
    "manual-payload",
  );
});
