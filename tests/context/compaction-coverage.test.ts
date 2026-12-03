// Pins C4: compaction must span only history not already represented by
// session memory, and coveredCount must never exceed history.length.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../../dist/context/manager.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";

const VALID_SUMMARY = SUMMARY_HEADINGS.map(
  (heading) => `${heading}\n- value`,
).join("\n\n");

function history(count = 10): any[] {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `msg ${i}` }],
  }));
}

function manager(dir: string, overrides: Record<string, unknown> = {}) {
  const requests: any[] = [];
  const cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 10,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: {
      id: "test-provider",
      generate: async (request: any) => {
        requests.push(request);
        return {
          message: {
            role: "assistant",
            content: [{ type: "text", text: VALID_SUMMARY }],
          },
          toolCalls: [],
          finishReason: "stop",
        };
      },
    } as any,
    model: "test-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
    ...overrides,
  });
  return { cm, requests };
}

function mentions(prompt: string, index: number): boolean {
  return new RegExp(`msg ${index}(?!\\d)`).test(prompt);
}

test("C4: compaction summarizes only history after the existing memory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-c4-"));
  const { cm, requests } = manager(dir);
  const messages = history(10);
  cm.setSessionMemory("prior summary", 4);
  await cm.compactHistory(dir, messages);
  assert.equal(requests.length, 1);
  const prompt = JSON.stringify(requests[0].messages);
  for (let i = 0; i < 4; i++) {
    assert.equal(
      mentions(prompt, i),
      false,
      `already-covered msg ${i} was summarized again`,
    );
  }
  assert.equal(mentions(prompt, 4), true);
  const checkpoint = cm.getLastCompactionCheckpoint();
  assert.ok(checkpoint);
  assert.ok(checkpoint.coveredCount <= messages.length);
  assert.equal(checkpoint.coveredCount + checkpoint.keptCount, messages.length);
});

test("C4: a second compaction does not re-summarize covered messages", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-c4-repeat-"));
  const { cm, requests } = manager(dir);
  const messages = history(10);
  await cm.compactHistory(dir, messages);
  const first = cm.getLastCompactionCheckpoint();
  assert.ok(first);
  await cm.compactHistory(dir, messages);
  const second = cm.getLastCompactionCheckpoint();
  assert.ok(second);
  assert.equal(requests.length, 2);
  assert.ok(second.coveredCount >= first.coveredCount);
  assert.ok(second.coveredCount <= messages.length);
  assert.equal(second.coveredCount + second.keptCount, messages.length);
  const prompt = JSON.stringify(requests[1].messages);
  for (let i = 0; i < first.coveredCount; i++) {
    assert.equal(mentions(prompt, i), false, `msg ${i} was summarized twice`);
  }
});

test("C4: native compaction summarizes only un-covered history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-c4-native-"));
  const nativeRequests: any[] = [];
  const { cm } = manager(dir, {
    compactionStrategy: "native",
    provider: {
      id: "native-provider",
      compact: async (request: any) => {
        nativeRequests.push(request);
        return { payload: "opaque" };
      },
    },
  });
  const messages = history(10);
  cm.setSessionMemory("prior summary", 4);
  const summary = await cm.compactHistory(dir, messages);
  assert.match(summary ?? "", /provider checkpoint/);
  assert.equal(nativeRequests.length, 1);
  assert.deepEqual(nativeRequests[0].messages, messages.slice(4));
  const checkpoint = cm.getLastCompactionCheckpoint();
  assert.ok(checkpoint);
  assert.ok(checkpoint.coveredCount <= messages.length);
  assert.equal(checkpoint.coveredCount, 4 + nativeRequests[0].messages.length);
});

test("C4: native auto-compaction after a checkpoint is not double-sliced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-c4-native-build-"));
  const nativeRequests: any[] = [];
  const { cm } = manager(dir, {
    compactionStrategy: "native",
    provider: {
      id: "native-provider",
      compact: async (request: any) => {
        nativeRequests.push(request);
        return { payload: "opaque" };
      },
    },
  });
  cm.setSessionMemory("prior summary", 4);
  cm.setForceCompact(true);
  await cm.build(dir, history(10));
  assert.equal(nativeRequests.length, 1);
  const firstSummarized = JSON.stringify(nativeRequests[0].messages[0]);
  assert.match(firstSummarized, /msg 4/);
  assert.notEqual(
    nativeRequests[0].messages.length,
    2,
    "history was sliced once for the checkpoint and again for compaction",
  );
});

test("C4: an oversized memory count cannot compact past the history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-c4-count-"));
  const { cm, requests } = manager(dir);
  cm.setSessionMemory("prior summary", 100);
  const summary = await cm.compactHistory(dir, history(10));
  assert.equal(summary, null);
  assert.equal(requests.length, 0);
});

test("C4: an oversized restored coveredCount is clamped at build", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-c4-restore-"));
  const { cm, requests } = manager(dir);
  const messages = history(10);
  cm.setSessionMemory("restored summary", 100);
  cm.setForceCompact(true);
  const built = await cm.build(dir, messages);
  assert.equal(
    requests.length,
    0,
    "the fallback tail was compacted again after the clamp",
  );
  assert.equal(cm.getSessionCheckpoint()?.coveredCount, messages.length);
  assert.ok(
    built.some((m: any) => JSON.stringify(m).includes("restored summary")),
  );
  assert.ok(built.some((m: any) => JSON.stringify(m).includes("msg 9")));
});
