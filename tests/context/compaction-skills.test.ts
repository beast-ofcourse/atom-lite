// Contract: the skill index stays in the provider-bound context across
// compaction in every cache mode.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../../dist/context/manager.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import type { Message } from "../../dist/types.js";

const VALID_SUMMARY = SUMMARY_HEADINGS.map((h) => `${h}\n- value`).join("\n\n");

function history(): Message[] {
  return Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: [{ type: "text" as const, text: `msg ${i}` }],
  }));
}

for (const cacheMode of ["explicit", "off"] as const) {
  test(`compaction keeps the skill index (cacheMode ${cacheMode})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `atom-skill-compact-${cacheMode}-`));
    const skillDir = join(dir, ".agents", "skills", "demo");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo\ndescription: usage rules\n---\nbody\n",
    );
    const cm = new ContextManager({
      systemPrompt: "system",
      maxInputTokens: null,
      reserveOutputTokens: 10,
      compactAtPercent: 85,
      maxProjectInstructionBytes: 30000,
      provider: {
        id: "test-provider",
        generate: async () => ({
          message: {
            role: "assistant",
            content: [{ type: "text", text: VALID_SUMMARY }],
          },
          toolCalls: [],
          finishReason: "stop",
        }),
      } as any,
      model: "test-model",
      userInstructionsPath: join(dir, "missing-AGENTS.md"),
      cacheMode,
    });

    const before = await cm.build(dir, history());
    assert.ok(JSON.stringify(before).includes("demo: usage rules"));

    cm.setForceCompact(true);
    const compacted = await cm.build(dir, history());
    const serialized = JSON.stringify(compacted);
    assert.match(serialized, /Context summary:/);
    assert.ok(
      serialized.includes("demo: usage rules"),
      "skill index missing after compaction",
    );
  });
}
