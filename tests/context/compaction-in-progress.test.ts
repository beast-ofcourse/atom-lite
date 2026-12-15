// Contract: isCompactionInProgress reports true only while a summarizer or
// native compaction call is actually in flight, so tree navigation can refuse
// during compaction and proceed afterwards.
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

test("compaction progress is visible during the summarizer call and clears after", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-compact-progress-"));
  let cm: ContextManager;
  const seenDuringCall: boolean[] = [];
  cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 10_000,
    reserveOutputTokens: 1000,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    keepTokens: 1000,
    provider: {
      id: "test",
      generate: async () => {
        seenDuringCall.push(cm.isCompactionInProgress());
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

  assert.equal(cm.isCompactionInProgress(), false);
  const summary = await cm.compactHistory(dir, messages(40));
  assert.ok(summary, "compaction produced a summary");
  assert.deepEqual(seenDuringCall, [true]);
  assert.equal(cm.isCompactionInProgress(), false);
});
