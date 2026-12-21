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

const OMIT_MARK = "chars omitted from provider context";

test("build keeps the newest results verbatim and truncates older ones by age", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-"));
  const cm = manager(dir);
  const history = toolTriples(12);

  const built = await cm.build(dir, history);
  const results = toolResults(built);
  assert.equal(results.length, 12);

  for (let i = 10; i < 12; i++) {
    assert.ok(
      results[i].content.startsWith(`RESULT-${i}-`),
      `tc-${i} should be verbatim`,
    );
    assert.ok(!results[i].content.includes(OMIT_MARK));
  }
  // Recent-but-not-newest results keep a head so the model still sees what
  // the call returned.
  for (let i = 4; i < 10; i++) {
    assert.ok(results[i].content.startsWith(`RESULT-${i}-`));
    assert.ok(results[i].content.includes(OMIT_MARK), `tc-${i} should be cut`);
    assert.ok(results[i].content.length < 1300);
  }
  // Older results keep only a short head.
  for (let i = 0; i < 4; i++) {
    assert.equal(results[i].toolCallId, `tc-${i}`);
    assert.ok(results[i].content.startsWith(`RESULT-${i}-`));
    assert.ok(results[i].content.includes(OMIT_MARK));
    assert.ok(results[i].content.length < 400 + OMIT_MARK.length + 40);
  }

  // Session history objects are never mutated by a build.
  const originals = toolResults(history);
  for (let i = 0; i < 12; i++) {
    assert.ok(originals[i].content.startsWith(`RESULT-${i}-`));
    assert.ok(!originals[i].content.includes(OMIT_MARK));
  }
});

test("elided calls keep short arguments and drop bulk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-"));
  const cm = manager(dir);
  const body = "z".repeat(5000);
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "write it" }] },
    {
      role: "assistant",
      toolCalls: [
        {
          id: "tc-write",
          name: "write",
          arguments: { path: "src/big.ts", content: body },
        },
      ],
    },
    { role: "tool", toolCallId: "tc-write", name: "write", content: "ok" },
    ...toolTriples(9),
  ];

  const built = await cm.build(dir, history);
  const call = built
    .flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []) : []))
    .find((c) => c.id === "tc-write");
  assert.ok(call);
  assert.equal(call.arguments.path, "src/big.ts");
  const content = String(call.arguments.content);
  assert.ok(content.startsWith("z".repeat(120)));
  assert.ok(content.length < 250);
  assert.ok(content.includes(OMIT_MARK));

  // The newest call is untouched.
  const recent = built
    .flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []) : []))
    .find((c) => c.id === "tc-8");
  assert.deepEqual(recent?.arguments, { command: "echo 8" });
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
  // tc-0 was already cut to the oldest band and stays there.
  assert.ok(results[0].content.length < 400 + OMIT_MARK.length + 40);
  assert.ok(results[5].content.includes(OMIT_MARK));
  assert.ok(!results[12].content.includes(OMIT_MARK));
  assert.ok(!results[13].content.includes(OMIT_MARK));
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
    assert.ok(!results[i].content.includes(OMIT_MARK));
  }
});

test("elided builds stay within a small fraction of the full history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-"));
  const cm = manager(dir);
  const big = "y".repeat(30000);
  const history: Message[] = [];
  for (let i = 0; i < 20; i++) {
    history.push({ role: "user", content: [{ type: "text", text: `q${i}` }] });
    history.push({
      role: "assistant",
      toolCalls: [
        {
          id: `t${i}`,
          name: "write",
          arguments: { path: `f${i}`, content: big },
        },
      ],
    });
    history.push({
      role: "tool",
      toolCallId: `t${i}`,
      name: "write",
      content: big,
    });
  }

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
    builtTokens < historyTokens * 0.25,
    `built=${builtTokens} history=${historyTokens}`,
  );
});

test("the newest read of a path stays verbatim while older reads elide", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-read-"));
  const cm = manager(dir);
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "start" }] },
    {
      role: "assistant",
      toolCalls: [
        { id: "read-old", name: "read", arguments: { path: "a.txt" } },
      ],
    },
    {
      role: "tool",
      toolCallId: "read-old",
      name: "read",
      content: `OLD-${"a".repeat(2000)}`,
    },
    ...toolTriples(9),
    {
      role: "assistant",
      toolCalls: [
        { id: "read-new", name: "read", arguments: { path: "a.txt" } },
      ],
    },
    {
      role: "tool",
      toolCallId: "read-new",
      name: "read",
      content: `NEW-${"b".repeat(2000)}`,
    },
    ...toolTriples(9, 9),
  ];

  const built = await cm.build(dir, history);
  const results = toolResults(built);
  const oldRead = results.find((r) => r.toolCallId === "read-old");
  const newRead = results.find((r) => r.toolCallId === "read-new");
  assert.ok(oldRead && newRead);
  assert.ok(oldRead.content.includes(OMIT_MARK), "older duplicate read elides");
  assert.equal(
    newRead.content,
    `NEW-${"b".repeat(2000)}`,
    "newest read of a path stays verbatim",
  );
  assert.ok(
    results[1].content.includes(OMIT_MARK),
    "non-read results still elide",
  );
});

test("a read is not pinned after a later edit to the same path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-stale-"));
  const cm = manager(dir);
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "start" }] },
    {
      role: "assistant",
      toolCalls: [{ id: "read-a", name: "read", arguments: { path: "a.txt" } }],
    },
    {
      role: "tool",
      toolCallId: "read-a",
      name: "read",
      content: `STALE-${"s".repeat(2000)}`,
    },
    {
      role: "assistant",
      toolCalls: [
        {
          id: "edit-a",
          name: "edit",
          arguments: { path: "a.txt", oldText: "x", newText: "y" },
        },
      ],
    },
    { role: "tool", toolCallId: "edit-a", name: "edit", content: "ok" },
    ...toolTriples(10),
  ];

  const built = await cm.build(dir, history);
  const stale = toolResults(built).find((r) => r.toolCallId === "read-a");
  assert.ok(stale);
  assert.ok(stale.content.includes(OMIT_MARK));
});

test("different pages of the same file stay pinned together", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-pages-"));
  const cm = manager(dir);
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "start" }] },
    {
      role: "assistant",
      toolCalls: [
        { id: "page-1", name: "read", arguments: { path: "a.txt", offset: 1 } },
      ],
    },
    {
      role: "tool",
      toolCallId: "page-1",
      name: "read",
      content: `PAGE1-${"p".repeat(2000)}`,
    },
    ...toolTriples(9),
    {
      role: "assistant",
      toolCalls: [
        {
          id: "page-2",
          name: "read",
          arguments: { path: "a.txt", offset: 201 },
        },
      ],
    },
    {
      role: "tool",
      toolCallId: "page-2",
      name: "read",
      content: `PAGE2-${"q".repeat(2000)}`,
    },
    ...toolTriples(9, 9),
  ];

  const built = await cm.build(dir, history);
  const results = toolResults(built);
  assert.equal(
    results.find((r) => r.toolCallId === "page-1")?.content,
    `PAGE1-${"p".repeat(2000)}`,
  );
  assert.equal(
    results.find((r) => r.toolCallId === "page-2")?.content,
    `PAGE2-${"q".repeat(2000)}`,
  );
});

test("pinned reads are bounded by count", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-pin-bound-"));
  const cm = manager(dir);
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "start" }] },
  ];
  for (let i = 0; i < 12; i++) {
    history.push({
      role: "assistant",
      toolCalls: [
        { id: `r-${i}`, name: "read", arguments: { path: `f${i}.txt` } },
      ],
    });
    history.push({
      role: "tool",
      toolCallId: `r-${i}`,
      name: "read",
      content: `FILE-${i}-${"c".repeat(2000)}`,
    });
  }
  history.push(...toolTriples(4, 20));

  const built = await cm.build(dir, history);
  const reads = toolResults(built).filter((r) => r.name === "read");
  const pinned = reads.filter((r) => !r.content.includes(OMIT_MARK));
  const elided = reads.filter((r) => r.content.includes(OMIT_MARK));
  assert.equal(pinned.length, 8);
  assert.equal(elided.length, 4);
});

test("older image attachments drop out of the provider context", async () => {
  const dir = mkdtempSync(join(tmpdir(), "elision-img-"));
  const cm = manager(dir);
  const history: Message[] = [];
  for (let i = 0; i < 12; i++) {
    history.push({
      role: "assistant",
      toolCalls: [
        { id: `img-${i}`, name: "read", arguments: { path: "a.png" } },
      ],
    });
    history.push({
      role: "tool",
      toolCallId: `img-${i}`,
      name: "read",
      content: `Image file: a.png (${i} bytes, image/png)`,
      images: [{ data: "QUJD".repeat(1000), mime: "image/png" }],
    });
  }
  const built = await cm.build(dir, history);
  const results = toolResults(built);
  assert.deepEqual(results[11].images?.length, 1, "newest keeps the image");
  assert.deepEqual(results[10].images?.length, 1, "second newest keeps it");
  for (let i = 0; i < 10; i++) {
    assert.equal(results[i].images, undefined, `img-${i} should be dropped`);
    assert.match(results[i].content, /image attachment\(s\) omitted/);
    assert.ok(results[i].content.startsWith(`Image file: a.png`));
  }
});
