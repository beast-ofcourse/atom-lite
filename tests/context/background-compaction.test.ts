// Contract: background preparation writes a summary before the trigger and
// compaction swaps it in without a second summarizer call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../../dist/context/manager.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";

const VALID_SUMMARY = SUMMARY_HEADINGS.map((h) => `${h}\n- value`).join("\n\n");

function messages(count: number): any[] {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `message ${i} ${"x".repeat(180)}` }],
  }));
}

test("a held summary is prepared ahead of the trigger and swapped in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-bg-"));
  const requests: any[] = [];
  const cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 10_000,
    reserveOutputTokens: 1000,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    background: true,
    provider: {
      id: "test",
      generate: async (request: any) => {
        requests.push(request);
        return {
          message: {
            role: "assistant",
            content: [{ type: "text", text: VALID_SUMMARY }],
          },
          toolCalls: [],
          finishReason: "stop",
          usage: { input: 10, output: 5 },
        };
      },
    } as any,
    model: "test-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });

  const history = messages(80);
  await cm.build(dir, history);
  await cm.awaitBackground();
  assert.equal(requests.length, 1, "precompute should summarize once");

  cm.setForceCompact(true);
  const compacted = await cm.build(dir, history);
  assert.equal(requests.length, 1, "compaction should reuse the held summary");
  assert.equal(cm.consumeCompaction(), true);
  const checkpoint = cm.getLastCompactionCheckpoint();
  assert.equal(checkpoint?.summary, VALID_SUMMARY);
  assert.ok(
    (compacted as any[]).some((m) =>
      JSON.stringify(m).includes("Context summary:"),
    ),
  );
});

function summaryProvider(
  id: string,
  requests: any[],
  cacheTtlMs?: number,
): any {
  return {
    id,
    ...(cacheTtlMs !== undefined ? { cacheTtlMs } : {}),
    generate: async (request: any) => {
      requests.push(request);
      return {
        message: {
          role: "assistant",
          content: [{ type: "text", text: VALID_SUMMARY }],
        },
        toolCalls: [],
        finishReason: "stop",
        usage: { input: 10, output: 5 },
      };
    },
  };
}

function backgroundManager(provider: any, dir: string): ContextManager {
  return new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 10_000,
    reserveOutputTokens: 1000,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    background: true,
    provider,
    model: "test-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
}

test("a background precomputed summary reuses the last request's cache-relevant shape", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-bg-shape-"));
  const requests: any[] = [];
  const cm = backgroundManager(summaryProvider("test", requests), dir);
  const tools = [{ name: "read", description: "read a file", parameters: {} }];
  const variant = {
    id: "high",
    settings: { reasoningEffort: "high" },
    headers: { "X-Variant": "high" },
  };
  const options = { effort: "high", reasoning: "high", temperature: 0.3 };
  cm.setSummaryShape({
    sessionId: "sess-bg",
    tools,
    variant,
    options,
  });

  const built = await cm.build(dir, messages(80));
  await cm.awaitBackground();

  assert.equal(requests.length, 1, "precompute should summarize once");
  const summaryRequest = requests[0];
  assert.deepEqual(
    summaryRequest.messages.slice(0, built.length),
    built,
    "precomputed summary reuses the conversation prefix",
  );
  assert.deepEqual(summaryRequest.tools, tools);
  assert.equal(summaryRequest.sessionId, "sess-bg");
  assert.deepEqual(summaryRequest.variant, variant);
  assert.deepEqual(summaryRequest.options, options);
});

test("a hard-limit build compacts inline without starting a background summary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-bg-hard-"));
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 1000,
    reserveOutputTokens: 0,
    compactAtPercent: 50,
    maxProjectInstructionBytes: 30000,
    background: true,
    compactionStrategy: "summary",
    provider: {
      id: "test",
      generate: async () => {
        calls++;
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
        return {
          message: {
            role: "assistant",
            content: [{ type: "text", text: VALID_SUMMARY }],
          },
          toolCalls: [],
          finishReason: "stop",
          usage: { input: 10, output: 5 },
        };
      },
    } as any,
    model: "test-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
  await cm.build(dir, messages(80));
  await cm.awaitBackground();
  assert.equal(calls, 1, "hard-limit build must issue one summary call");
  assert.equal(maxActive, 1);
});

test("no background precompute starts when session memory covers all history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-bg-all-"));
  const requests: any[] = [];
  const cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 1000,
    reserveOutputTokens: 0,
    compactAtPercent: 50,
    maxProjectInstructionBytes: 30000,
    background: true,
    provider: summaryProvider("test", requests),
    model: "test-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
  cm.setSessionMemory("prior summary", 100);
  const history = messages(6).map((m: any) => ({
    ...m,
    content: [{ type: "text", text: "x".repeat(800) }],
  }));
  await cm.build(dir, history);
  await cm.awaitBackground();
  assert.equal(requests.length, 0);
});

test("no precompute starts right after a model switch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-bg-switch-"));
  const requestsA: any[] = [];
  const requestsB: any[] = [];
  const cm = backgroundManager(summaryProvider("a", requestsA), dir);
  cm.setSummaryShape({
    sessionId: "sess-bg",
    tools: [],
    options: { effort: "high" },
  });

  await cm.build(dir, messages(80));
  await cm.awaitBackground();
  assert.equal(requestsA.length, 1, "precompute starts before the switch");

  cm.setProvider(summaryProvider("b", requestsB), "model-b");
  await cm.build(dir, messages(80));
  await cm.awaitBackground();
  assert.equal(requestsB.length, 0, "no precompute right after a model switch");

  await cm.build(dir, messages(80));
  await cm.awaitBackground();
  assert.equal(
    requestsB.length,
    1,
    "precompute resumes once the model is warm",
  );
});

test("no precompute starts when the cache lifetime has likely expired", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-bg-expired-"));
  const requests: any[] = [];
  const cm = backgroundManager(summaryProvider("test", requests, 25), dir);
  cm.setSummaryShape({
    sessionId: "sess-bg",
    tools: [],
    options: { effort: "high" },
  });

  await cm.build(dir, messages(2));
  assert.equal(requests.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 40));

  await cm.build(dir, messages(80));
  await cm.awaitBackground();
  assert.equal(requests.length, 0, "no precompute after the cache expired");

  await cm.build(dir, messages(80));
  await cm.awaitBackground();
  assert.equal(requests.length, 1, "precompute resumes on the next build");
});

// Regression (C-01): cancelling during compaction must abort the in-flight
// summarizer request (which carries the turn signal) instead of hanging.
test("aborting during compaction cancels the summarizer request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-compact-abort-"));
  let captured: any;
  let announce!: () => void;
  const seen = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 10_000,
    reserveOutputTokens: 1000,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: {
      id: "test",
      generate: (request: any) =>
        new Promise((_resolve, reject) => {
          captured = request;
          announce();
          request.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        }),
    } as any,
    model: "test-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
  cm.setForceCompact(true);
  const controller = new AbortController();
  const building = cm.build(dir, messages(80), controller.signal);
  await seen;
  assert.ok(captured?.signal, "summarizer request carries no signal");
  controller.abort();
  await assert.rejects(building, /USER_CANCELLED/);
  assert.equal(captured.signal.aborted, true);
});

// Regression (C-01): cancelling background precompute stops its paid call.
test("cancelBackgroundCompaction aborts an in-flight precompute", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-bg-abort-"));
  let captured: any;
  let announce!: () => void;
  const seen = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 10_000,
    reserveOutputTokens: 1000,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    background: true,
    provider: {
      id: "test",
      generate: (request: any) =>
        new Promise((_resolve, reject) => {
          captured = request;
          announce();
          request.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        }),
    } as any,
    model: "test-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
  await cm.build(dir, messages(80));
  await seen;
  cm.cancelBackgroundCompaction();
  await cm.awaitBackground();
  assert.equal(captured?.signal?.aborted, true);
});
