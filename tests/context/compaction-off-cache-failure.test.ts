import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../../dist/context/manager.js";

function history() {
  return Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `msg ${i}` }],
  }));
}

function makeManager(dir: string) {
  return new ContextManager({
    systemPrompt: "STABLE SYSTEM PROMPT",
    maxInputTokens: null,
    reserveOutputTokens: 10,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: {
      id: "test-provider",
      generate: async () => ({
        message: {
          role: "assistant",
          content: [{ type: "text", text: "not a valid summary" }],
        },
        toolCalls: [],
        finishReason: "stop",
        usage: { input: 10, output: 2 },
      }),
    } as any,
    model: "test-model",
    cacheMode: "off",
    userInstructionsPath: join(dir, "user-AGENTS.md"),
  });
}

test("failed compaction with cacheMode off preserves the full prefix and does not duplicate history", async () => {
  for (const includeInstructions of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), "atom-off-cache-fail-"));
    try {
      if (includeInstructions) {
        writeFileSync(join(dir, "AGENTS.md"), "PROJECT RULE");
      }
      const cm = makeManager(dir);
      cm.invalidateCaches();
      cm.setForceCompact(true);
      const messages = await cm.build(dir, history());
      const serialized = JSON.stringify(messages);
      assert.match(serialized, /STABLE SYSTEM PROMPT/);
      if (includeInstructions) {
        assert.match(serialized, /PROJECT RULE/);
      }
      assert.equal(
        messages.filter((message) => JSON.stringify(message).includes("msg 9"))
          .length,
        1,
        "the final history message appears once",
      );
      assert.ok(
        messages.some((message) => JSON.stringify(message).includes("msg 1")),
        "the recent tail is retained",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
