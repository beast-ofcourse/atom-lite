// Pins the cache-reusing summarizer: the compaction request keeps the
// conversation's own prefix so the provider can serve it from its prompt
// cache, and an overflow still falls back to the shrunk serialized form.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../../dist/context/manager.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import type { Message, ModelRequest } from "../../dist/types.js";

const summaryText = SUMMARY_HEADINGS.map(
  (heading, index) => `${heading}\n- ${index === 0 ? "SUMMARY" : "value"}`,
).join("\n\n");

function history(): Message[] {
  const messages: Message[] = [];
  for (let i = 0; i < 12; i++) {
    messages.push({
      role: "user",
      content: [{ type: "text", text: `question ${i} ${"q".repeat(400)}` }],
    });
    messages.push({
      role: "assistant",
      content: [{ type: "text", text: `answer ${i} ${"a".repeat(400)}` }],
    });
  }
  return messages;
}

function manager(
  workspace: string,
  provider: FakeProvider,
  keepTokens = 100,
): ContextManager {
  return new ContextManager({
    systemPrompt: "STABLE SYSTEM PROMPT",
    maxInputTokens: null,
    reserveOutputTokens: 4096,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider,
    model: "m",
    keepTokens,
    userInstructionsPath: join(workspace, "AGENTS.md"),
  });
}

const isSummaryPrompt = (message: Message): boolean =>
  message.role === "system" &&
  typeof message.content === "string" &&
  message.content.includes("summary");

test("the compaction request starts with the previous request's prefix", async () => {
  const dir = mkdtempSync(join(tmpdir(), "summary-prefix-"));
  writeFileSync(join(dir, "AGENTS.md"), "PROJECT RULES");
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider([], {
    respond: (request) => {
      requests.push(request);
      return { text: summaryText };
    },
  });
  const cm = manager(dir, provider);
  const historyMessages = history();

  const before = await cm.build(dir, historyMessages);
  cm.setForceCompact(true);
  await cm.build(dir, historyMessages);

  assert.ok(requests.length >= 1);
  const summaryRequest = requests[0];
  assert.deepEqual(
    summaryRequest.messages.slice(0, before.length),
    before,
    "summary request must reuse the conversation prefix",
  );
  assert.ok(
    summaryRequest.messages.slice(before.length).some(isSummaryPrompt),
    "summary instruction follows the prefix",
  );
});

test("the summary observer awaits an async onStart before calling the provider", async () => {
  const dir = mkdtempSync(join(tmpdir(), "summary-observer-"));
  const requests: ModelRequest[] = [];
  let release!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider = new FakeProvider([], {
    respond: (request) => {
      requests.push(request);
      return { text: summaryText };
    },
  });
  const cm = new ContextManager({
    systemPrompt: "STABLE SYSTEM PROMPT",
    maxInputTokens: null,
    reserveOutputTokens: 4096,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider,
    model: "m",
    keepTokens: 100,
    userInstructionsPath: join(dir, "AGENTS.md"),
    onModelRequest: {
      onStart: async () => {
        markStarted();
        await gate;
      },
      onEnd: () => {},
    },
  });
  cm.setForceCompact(true);
  const build = cm.build(dir, history());
  await started;
  assert.equal(requests.length, 0);
  release();
  await build;
  assert.equal(requests.length, 1);
});

test("the compaction request reuses the previous request's cache-relevant shape", async () => {
  const dir = mkdtempSync(join(tmpdir(), "summary-shape-"));
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider([], {
    respond: (request) => {
      requests.push(request);
      return { text: summaryText };
    },
  });
  const cm = manager(dir, provider);
  const tools = [
    { name: "read", description: "read a file", parameters: {} },
    { name: "goal", description: "read the goal", parameters: {} },
  ];
  const variant = {
    id: "high",
    settings: { reasoningEffort: "high" },
    headers: { "X-Variant": "high" },
  };
  const options = { effort: "high", reasoning: "high", temperature: 0.25 };
  cm.setSummaryShape({
    sessionId: "sess-affinity",
    tools,
    variant,
    options,
  });
  const historyMessages = history();

  const before = await cm.build(dir, historyMessages);
  cm.setForceCompact(true);
  await cm.build(dir, historyMessages);

  assert.ok(requests.length >= 1);
  const summaryRequest = requests[0];
  assert.deepEqual(summaryRequest.messages.slice(0, before.length), before);
  assert.deepEqual(summaryRequest.tools, tools);
  assert.equal(summaryRequest.sessionId, "sess-affinity");
  assert.deepEqual(summaryRequest.variant, variant);
  assert.deepEqual(summaryRequest.options, options);
  assert.ok(
    summaryRequest.messages.slice(before.length).some(isSummaryPrompt),
    "summary instruction follows the prefix",
  );
});

test("an overflowing prefix request retries with the serialized form", async () => {
  const dir = mkdtempSync(join(tmpdir(), "summary-prefix-overflow-"));
  const requests: ModelRequest[] = [];
  let first = true;
  const provider = new FakeProvider([], {
    respond: (request) => {
      requests.push(request);
      if (first) {
        first = false;
        throw new Error("maximum context length exceeded");
      }
      return { text: summaryText };
    },
  });
  const cm = manager(dir, provider);
  cm.setForceCompact(true);
  const built = await cm.build(dir, history());

  assert.equal(requests.length, 2);
  const fallback = requests[1];
  // The fallback is the compacted transcript request: retention/prompt
  // system messages first and one user message carrying the serialized body.
  assert.equal(fallback.messages[0].role, "system");
  assert.ok(
    fallback.messages.some(
      (message) =>
        message.role === "user" &&
        Array.isArray(message.content) &&
        message.content.some(
          (part) => part.type === "text" && part.text.includes("question 0"),
        ),
    ),
    "fallback carries the serialized transcript",
  );
  assert.match(
    built
      .map((message) =>
        typeof message.content === "string"
          ? message.content
          : JSON.stringify(message.content),
      )
      .join("\n"),
    /Context summary:[\s\S]*SUMMARY/,
  );
});
