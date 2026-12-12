import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../../dist/context/manager.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { estimateMessageTokens } from "../../dist/context/budget.js";
import type { Message } from "../../dist/types.js";

function manager(workspace: string) {
  return new ContextManager({
    systemPrompt: "STABLE SYSTEM PROMPT",
    maxInputTokens: null,
    reserveOutputTokens: 4096,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: new FakeProvider([]),
    model: "m",
    cacheMode: "explicit",
    userInstructionsPath: join(workspace, "AGENTS.md"),
  });
}

function toolTriples(count: number, start = 0): Message[] {
  const messages: Message[] = [];
  for (let i = start; i < start + count; i++) {
    messages.push({
      role: "user",
      content: [{ type: "text", text: `question ${i}` }],
    });
    messages.push({
      role: "assistant",
      content: undefined,
      toolCalls: [
        { id: `tc-${i}`, name: "read", arguments: { path: `f${i}.txt` } },
      ],
    });
    messages.push({
      role: "tool",
      toolCallId: `tc-${i}`,
      name: "read",
      content: `RESULT-${i}-${"x".repeat(2000)}`,
    });
  }
  return messages;
}

function toolResults(messages: Message[]) {
  return messages.filter(
    (m): m is Extract<Message, { role: "tool" }> => m.role === "tool",
  );
}

const PLACEHOLDER_MARK = "omitted from provider context";

test("build elides older tool results but keeps the recent window verbatim", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-"));
  const cm = manager(dir);
  const history = toolTriples(12);

  const built = await cm.build(dir, history);
  const results = toolResults(built);
  assert.equal(results.length, 12);

  for (let i = 0; i < 4; i++) {
    assert.ok(
      results[i].content.includes(PLACEHOLDER_MARK),
      `tc-${i} should be elided, got: ${results[i].content.slice(0, 60)}`,
    );
    assert.equal(results[i].toolCallId, `tc-${i}`);
  }
  for (let i = 4; i < 12; i++) {
    assert.ok(
      results[i].content.startsWith(`RESULT-${i}-`),
      `tc-${i} should be verbatim`,
    );
  }

  // Session history objects are never mutated by a build.
  const originals = toolResults(history);
  for (let i = 0; i < 12; i++) {
    assert.ok(originals[i].content.startsWith(`RESULT-${i}-`));
  }
});

test("elision is monotonic as new tool results arrive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-"));
  const cm = manager(dir);
  const history = toolTriples(12);
  await cm.build(dir, history);

  history.push(...toolTriples(2, 12));
  const built = await cm.build(dir, history);
  const results = toolResults(built);
  assert.equal(results.length, 14);
  // Window keeps the last 8 verbatim: tc-0..tc-5 elided, tc-6..tc-13 verbatim.
  // tc-0 was already elided in the first build and must stay elided.
  assert.ok(results[0].content.includes(PLACEHOLDER_MARK));
  assert.ok(results[5].content.includes(PLACEHOLDER_MARK));
  assert.ok(results[6].content.startsWith("RESULT-6-"));
  assert.ok(results[13].content.startsWith("RESULT-13-"));
});

test("histories within the window are passed through verbatim", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-"));
  const cm = manager(dir);
  const history = toolTriples(3);

  const built = await cm.build(dir, history);
  const results = toolResults(built);
  assert.equal(results.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.ok(results[i].content.startsWith(`RESULT-${i}-`));
  }
});

test("elided builds estimate fewer tokens than the full history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-"));
  const cm = manager(dir);
  const history = toolTriples(20);

  const built = await cm.build(dir, history);
  const builtTokens = built.reduce(
    (sum, m) => sum + estimateMessageTokens(m),
    0,
  );
  const historyTokens = history.reduce(
    (sum, m) => sum + estimateMessageTokens(m),
    0,
  );
  assert.ok(
    builtTokens < historyTokens * 0.75,
    `built=${builtTokens} history=${historyTokens}`,
  );
});
