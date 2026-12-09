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
