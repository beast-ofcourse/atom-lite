// Failed-compaction suppression + oversized-message truncation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../../dist/context/manager.js";
import { estimateMessageTokens } from "../../dist/context/budget.js";
import type { Message } from "../../dist/types.js";

const TRUNCATION_MARKER = "[TRUNCATED: message exceeded context budget]";

function makeManager(provider: any): ContextManager {
  const dir = mkdtempSync(join(tmpdir(), "atom-suppress-"));
  return new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 1000,
    reserveOutputTokens: 0,
    compactAtPercent: 50,
    maxProjectInstructionBytes: 30000,
    provider,
    model: "test-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
    compactionStrategy: "summary",
  });
}

function oversizedHistory(count = 6, size = 400): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: [
      { type: "text" as const, text: `message ${i} ${"x".repeat(size)}` },
    ],
  }));
}

test("failed foreground compaction is not re-paid on unchanged rebuild", async () => {
  let summarizerCalls = 0;
  const cm = makeManager({
    id: "failing",
    generate: async () => {
      summarizerCalls++;
      throw new Error("compaction boom");
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "ws-suppress-"));
  // Inline compaction only fires at the hard token limit, not at the
  // trigger threshold, so the history must exceed maxInputTokens (1000).
  const history = oversizedHistory(6, 800);

  await cm.build(dir, history);
  const callsAfterFirst = summarizerCalls;
  assert.ok(callsAfterFirst > 0, "first build should attempt compaction");

  await cm.build(dir, history);
  assert.equal(
    summarizerCalls,
    callsAfterFirst,
    "second build re-paid summarizer",
  );

  // Still suppressing on a third identical build.
  await cm.build(dir, history);
  assert.equal(summarizerCalls, callsAfterFirst);

  // forceCompact bypasses suppression.
  cm.setForceCompact(true);
  await cm.build(dir, history);
  assert.ok(summarizerCalls > callsAfterFirst, "forceCompact should retry");
});

test("failed compaction retries once totals grow ~10%", async () => {
  let summarizerCalls = 0;
  const cm = makeManager({
    id: "failing",
    generate: async () => {
      summarizerCalls++;
      throw new Error("compaction boom");
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "ws-suppress-grow-"));
  const history = oversizedHistory(6, 800);

  await cm.build(dir, history);
  const callsAfterFirst = summarizerCalls;

  const recorded = (cm as any).lastCompactionFailureTokens as number;
  assert.ok(recorded > 0);
  const extraChars = Math.ceil(recorded * 4 * 0.3);
  const grown = [...history];
  grown.push({
    role: "user",
    content: [{ type: "text", text: "x".repeat(extraChars) }],
  });
  await cm.build(dir, grown);
  assert.ok(
    summarizerCalls > callsAfterFirst,
    "compaction not retried after 10% growth",
  );
});

test("failed cached compaction keeps instructions and does not duplicate history", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "ws-suppress-cached-"));
  const userDir = mkdtempSync(join(tmpdir(), "user-suppress-"));
  writeFileSync(join(workspace, "AGENTS.md"), "PROJECT INSTRUCTIONS SURVIVE");
  const cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 1000,
    reserveOutputTokens: 0,
    compactAtPercent: 50,
    maxProjectInstructionBytes: 30000,
    provider: {
      id: "failing",
      generate: async () => {
        throw new Error("compaction boom");
      },
    },
    model: "test-model",
    userInstructionsPath: join(userDir, "missing-AGENTS.md"),
    compactionStrategy: "summary",
    cacheMode: "explicit",
  });
  const history = oversizedHistory(6, 800);
  const built = await cm.build(workspace, history);
  const serialized = JSON.stringify(built);
  assert.match(serialized, /PROJECT INSTRUCTIONS SURVIVE/);
  const indexes = built
    .filter((m) => m.role !== "system")
    .map((m) => {
      const text = Array.isArray(m.content)
        ? m.content.map((p) => (p.type === "text" ? p.text : "")).join("")
        : String(m.content ?? "");
      const match = /^message (\d+)/.exec(text);
      assert.ok(match, `unexpected non-system message: ${text.slice(0, 40)}`);
      return Number(match[1]);
    });
  assert.ok(indexes.length > 0);
  assert.equal(new Set(indexes).size, indexes.length, "history duplicated");
  assert.deepEqual(
    indexes,
    [...indexes].sort((a, b) => a - b),
  );
});

test("truncation accounts for tool token overhead", async () => {
  const cm = makeManager({ id: "unused", generate: async () => ({}) });
  const dir = mkdtempSync(join(tmpdir(), "ws-overhead-"));
  cm.setToolTokenOverhead(900);
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "x".repeat(800) }] },
  ];
  const built = await cm.build(dir, history);
  const total =
    built.reduce((sum, message) => sum + estimateMessageTokens(message), 0) +
    900;
  assert.ok(total <= 1000, `built total ${total} exceeds budget 1000`);
  assert.ok(JSON.stringify(built).includes(TRUNCATION_MARKER));
});

test("single huge user message is truncated when oversized, not returned unchanged", async () => {
  const cm = makeManager({ id: "unused", generate: async () => ({}) });
  const dir = mkdtempSync(join(tmpdir(), "ws-truncate-"));
  const huge = "x".repeat(8000);
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: huge }] },
  ];

  const originalMessageTokens = estimateMessageTokens(history[0]);
  const built = await cm.build(dir, history);
  const builtTokens = built.reduce((s, m) => s + estimateMessageTokens(m), 0);
  const hugeMessageOut = built.find((m) => m.role === "user");
  assert.ok(hugeMessageOut, "user message preserved");
  const serialized = JSON.stringify(built);
  assert.ok(
    serialized.includes(TRUNCATION_MARKER),
    "truncation marker appended",
  );
  assert.ok(
    builtTokens < originalMessageTokens + 50,
    `built total ${builtTokens} not smaller than original ${originalMessageTokens}`,
  );
  // Content actually shrunk, not just marked.
  const text =
    hugeMessageOut.role === "user"
      ? hugeMessageOut.content
          .map((p) => (p.type === "text" ? p.text : ""))
          .join("")
      : "";
  assert.ok(text.length < huge.length);
});
