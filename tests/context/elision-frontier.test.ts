// Pins the batched elision frontier: the provider-bound tool-result trim
// advances in fixed quanta, so the cached prefix stops being truncated near
// the tail on every step, and the frontier never moves backwards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../../dist/context/manager.js";
import { FakeProvider } from "../../dist/providers/fake.js";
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
        { id: `tc-${i}`, name: "bash", arguments: { command: `echo ${i}` } },
      ],
    });
    messages.push({
      role: "tool",
      toolCallId: `tc-${i}`,
      name: "bash",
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

test("one new tool result inside a quantum leaves the provider-bound prefix unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-frontier-"));
  const cm = manager(dir);
  const history = toolTriples(12);
  const first = toolResults(await cm.build(dir, history));

  history.push(...toolTriples(1, 12));
  const second = toolResults(await cm.build(dir, history));

  // The frontier did not cross a quantum, so every previously sent result
  // keeps its exact bytes and only the new one is appended.
  assert.equal(second.length, first.length + 1);
  for (let i = 0; i < first.length; i++) {
    assert.equal(second[i].content, first[i].content, `result ${i} drifted`);
  }
  assert.ok(!second[second.length - 1].content.includes("omitted"));
});

test("crossing a quantum applies the band policy to every result at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-frontier-"));
  const cm = manager(dir);
  const history = toolTriples(12);
  await cm.build(dir, history);

  history.push(...toolTriples(8, 12));
  const built = toolResults(await cm.build(dir, history));
  assert.equal(built.length, 20);
  assert.ok(!built[18].content.includes("omitted"));
  assert.ok(!built[19].content.includes("omitted"));
  assert.ok(built[17].content.includes("omitted"));
});

test("the frontier never moves backwards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-frontier-"));
  const cm = manager(dir);
  const history = toolTriples(20);
  const first = toolResults(await cm.build(dir, history));
  const second = toolResults(await cm.build(dir, history));
  for (let i = 0; i < first.length; i++) {
    assert.equal(second[i].content, first[i].content);
  }
});

test("the prefix hash is identical inside a quantum and changes exactly on a crossing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-frontier-"));
  const cm = manager(dir);
  const history = toolTriples(12);
  // Hash a fixed slice well inside the managed region: it must be frozen while
  // the frontier holds and rewritten when it advances.
  const prefixHash = async () => {
    const results = toolResults(await cm.build(dir, history));
    return createHash("sha256")
      .update(JSON.stringify(results.slice(0, 8)))
      .digest("hex");
  };

  const start = await prefixHash();
  history.push(...toolTriples(1, 12));
  assert.equal(
    await prefixHash(),
    start,
    "one result must not move the frontier",
  );
  history.push(...toolTriples(3, 13));
  assert.notEqual(await prefixHash(), start, "a full quantum must move it");
});
