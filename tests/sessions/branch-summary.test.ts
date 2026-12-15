// Branch summarizer (ticket 03): abandoned-entry serialization, custom
// instructions, abort vs error vs success, missing model/provider, empty
// branches, provider generate/stream calls, and summary usage accounting.
// Driven through a fake provider only; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BRANCH_SUMMARIZATION_SYSTEM_PROMPT,
  generateBranchSummary,
  serializeBranchEntries,
} from "../../dist/sessions/branch-summary.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";

function user(text: string) {
  return { role: "user" as const, content: [{ type: "text" as const, text }] };
}
function assistant(text: string, toolCalls?: any[]) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    ...(toolCalls ? { toolCalls } : {}),
  };
}

let seq = 0;
function ev(type: string, extra: Record<string, unknown> = {}): any {
  seq += 1;
  return {
    type,
    timestamp: "2026-01-01T00:00:00.000Z",
    sessionId: "sess-1",
    seq,
    id: `e${seq}`,
    parentId: seq === 1 ? null : `e${seq - 1}`,
    ...extra,
  };
}
function messageEntries(): any[] {
  seq = 0;
  return [
    ev("user_message", { message: user("fix the parser") }),
    ev("assistant_message", { message: assistant("Looking at parser.ts") }),
  ];
}
function requestText(request: any): string {
  return (request.messages ?? [])
    .map((m: any) =>
      typeof m.content === "string"
        ? m.content
        : (m.content ?? []).map((p: any) => p.text ?? "").join(""),
    )
    .join("\n");
}
function capturingProvider(responses: any[], captured: any[] = []) {
  const provider = new FakeProvider(responses, {
    respond: (request: any) => {
      captured.push(request);
      return undefined;
    },
  });
  return { provider, captured };
}
function memoryLedger(): any {
  const records: any[] = [];
  return {
    records,
    record(record: any) {
      records.push(record);
    },
  };
}
function entryByText(session: any, text: string): any {
  const entry = session
    .getEntries()
    .find(
      (e: any) => e.message?.content?.[0]?.text === text || e.content === text,
    );
  assert.ok(entry, `entry with text ${JSON.stringify(text)} exists`);
  return entry;
}

test("serializeBranchEntries keeps conversation and summary markers, skips bookkeeping and tool results", () => {
  seq = 0;
  const entries = [
    ev("session_started", { workspace: "/secret-workspace" }),
    ev("user_message", { message: user("fix the parser") }),
    ev("assistant_message", {
      message: assistant("Reading the parser", [
        { id: "c1", name: "read", arguments: { path: "parser.ts" } },
      ]),
    }),
    ev("tool_result", {
      toolCallId: "c1",
      name: "read",
      content: "SECRET_TOOL_OUTPUT",
    }),
    ev("custom_message", { content: "extension note alpha" }),
    ev("custom_message", {
      content: [{ type: "text", text: "extension note beta" }],
    }),
    ev("context_compacted", { summary: "old compaction summary" }),
    ev("branch_summary", { summary: "earlier branch summary" }),
    ev("label", { targetId: "e2", label: "my-label-text" }),
    ev("model_change", { provider: "secret-provider", model: "secret-model" }),
  ];

  const text = serializeBranchEntries(entries);

  assert.match(text, /\[User\]: fix the parser/);
  assert.match(text, /\[Assistant\]: Reading the parser/);
  assert.match(text, /read\(path="parser\.ts"\)/);
  assert.match(text, /extension note alpha/);
  assert.match(text, /extension note beta/);
  assert.match(text, /old compaction summary/);
  assert.match(text, /earlier branch summary/);
  assert.equal(
    text.includes("SECRET_TOOL_OUTPUT"),
    false,
    "tool results skipped",
  );
  assert.equal(
    text.includes("/secret-workspace"),
    false,
    "bookkeeping skipped",
  );
  assert.equal(text.includes("my-label-text"), false, "labels skipped");
  assert.equal(
    text.includes("secret-provider"),
    false,
    "model changes skipped",
  );
  // Chronological order is preserved.
  assert.ok(
    text.indexOf("fix the parser") < text.indexOf("Reading the parser"),
  );
  assert.ok(
    text.indexOf("Reading the parser") < text.indexOf("extension note alpha"),
  );
  assert.ok(
    text.indexOf("extension note alpha") <
      text.indexOf("old compaction summary"),
  );
});

test("success returns trimmed summary, usage metadata, and records summary usage", async () => {
  const { provider, captured } = capturingProvider([
    {
      text: "  ## Goal\nsummarized the parser branch\n",
      usage: { input: 11, output: 7, total: 18, cacheRead: 3 },
    },
  ]);
  const ledger = memoryLedger();

  const result = await generateBranchSummary({
    entries: messageEntries(),
    provider,
    model: "fake-model",
    fromLeafId: "leaf-old",
    targetId: "target-1",
    commonAncestorId: "ancestor-1",
    sessionId: "sess-9",
    requestId: "req-9",
    usageLedger: ledger,
  });

  assert.equal(result.aborted, undefined);
  assert.equal(result.error, undefined);
  assert.equal(result.summary, "## Goal\nsummarized the parser branch");
  assert.deepEqual(result.usage, {
    input: 11,
    output: 7,
    total: 18,
    cacheRead: 3,
  });
  assert.equal(result.custom, false);
  assert.equal(result.customInstructions, undefined);
  assert.equal(result.fromLeafId, "leaf-old");
  assert.equal(result.targetId, "target-1");
  assert.equal(result.commonAncestorId, "ancestor-1");
  assert.deepEqual(result.appendInput, {
    summary: "## Goal\nsummarized the parser branch",
    targetId: "target-1",
    fromLeafId: "leaf-old",
    custom: false,
    usage: { input: 11, output: 7, total: 18, cacheRead: 3 },
  });

  assert.equal(provider.calls, 1);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].model, "fake-model");
  assert.deepEqual(captured[0].tools, []);
  assert.equal(captured[0].messages[0].role, "system");
  assert.equal(
    captured[0].messages[0].content,
    BRANCH_SUMMARIZATION_SYSTEM_PROMPT,
  );
  const prompt = requestText(captured[0]);
  assert.match(prompt, /<conversation>/);
  assert.match(prompt, /\[User\]: fix the parser/);
  assert.match(prompt, /## Goal/);
  assert.match(prompt, /## Constraints & Preferences/);
  assert.match(prompt, /## Progress/);
  assert.match(prompt, /## Key Decisions/);
  assert.match(prompt, /## Next Steps/);

  assert.equal(ledger.records.length, 1);
  const record = ledger.records[0];
  assert.equal(record.kind, "summary");
  assert.equal(record.provider, "fake");
  assert.equal(record.model, "fake-model");
  assert.equal(record.sessionId, "sess-9");
  assert.equal(record.requestId, "req-9");
  assert.deepEqual(record.usage, {
    input: 11,
    output: 7,
    total: 18,
    cacheRead: 3,
  });
});

test("session mode collects only the abandoned path and leaves the leaf untouched until append", async () => {
  const s = new InMemorySession("branch-sess", "/w");
  s.appendMessage(user("shared prompt"));
  s.appendMessage(assistant("shared answer"));
  s.appendMessage(user("abandoned prompt needle"));
  s.appendMessage(assistant("abandoned answer needle"));
  const oldLeafId = s.getLeafId();
  const newLeafId = entryByText(s, "shared answer").id;
  assert.ok(oldLeafId);

  const { provider, captured } = capturingProvider([
    { text: "Abandoned branch summary text", usage: { input: 1, output: 2 } },
  ]);
  const result = await generateBranchSummary({
    session: s,
    oldLeafId,
    newLeafId,
    provider,
    model: "model-1",
  });

  assert.equal(result.error, undefined);
  assert.equal(result.summary, "Abandoned branch summary text");
  assert.equal(result.fromLeafId, oldLeafId);
  assert.equal(result.targetId, newLeafId);
  assert.equal(result.commonAncestorId, newLeafId);
  const prompt = requestText(captured[0]);
  assert.match(prompt, /abandoned prompt needle/);
  assert.match(prompt, /abandoned answer needle/);
  assert.equal(prompt.includes("shared prompt"), false);
  assert.equal(prompt.includes("shared answer"), false);
  assert.equal(s.getLeafId(), oldLeafId, "summarizer must not move the leaf");

  // The returned append input is directly usable by the store.
  const appended = s.appendBranchSummary(result.appendInput);
  assert.equal(appended.parentId, newLeafId);
  assert.equal(s.getLeafId(), appended.id);
  const contextText = JSON.stringify(s.getContextMessages());
  assert.match(contextText, /Abandoned branch summary text/);
  assert.equal(
    contextText.split("Summary of that exploration:").length - 1,
    1,
    "context prefix is added once, by the store projection",
  );
});

test("custom instructions are appended as additional focus and recorded as custom", async () => {
  const { provider, captured } = capturingProvider([
    { text: "custom summary" },
  ]);
  const result = await generateBranchSummary({
    entries: messageEntries(),
    provider,
    model: "m",
    customInstructions: "  focus on the parser failure  ",
  });

  assert.equal(result.summary, "custom summary");
  assert.equal(result.custom, true);
  assert.equal(result.customInstructions, "focus on the parser failure");
  assert.equal(result.appendInput.custom, true);
  assert.equal(
    result.appendInput.customInstructions,
    "focus on the parser failure",
  );
  const prompt = requestText(captured[0]);
  assert.match(prompt, /Additional focus: focus on the parser failure/);
  assert.match(prompt, /## Goal/, "default structured prompt is retained");
});

test("replaceInstructions uses only the custom instructions; whitespace-only is not custom", async () => {
  const replaced = capturingProvider([{ text: "replaced summary" }]);
  const replacedResult = await generateBranchSummary({
    entries: messageEntries(),
    provider: replaced.provider,
    model: "m",
    customInstructions: "Only talk about the parser",
    replaceInstructions: true,
  });
  assert.equal(replacedResult.custom, true);
  const replacedPrompt = requestText(replaced.captured[0]);
  assert.match(replacedPrompt, /Only talk about the parser/);
  assert.equal(replacedPrompt.includes("## Constraints & Preferences"), false);

  const blank = capturingProvider([{ text: "plain summary" }]);
  const blankResult = await generateBranchSummary({
    entries: messageEntries(),
    provider: blank.provider,
    model: "m",
    customInstructions: "   ",
  });
  assert.equal(blankResult.custom, false);
  assert.equal(blankResult.customInstructions, undefined);
  assert.equal(
    requestText(blank.captured[0]).includes("Additional focus:"),
    false,
  );
});

test("abort before the call reports aborted distinctly and never calls the provider", async () => {
  const { provider } = capturingProvider([{ text: "never used" }]);
  const ledger = memoryLedger();
  const controller = new AbortController();
  controller.abort();

  const result = await generateBranchSummary({
    entries: messageEntries(),
    provider,
    model: "m",
    signal: controller.signal,
    usageLedger: ledger,
  });

  assert.equal(result.aborted, true);
  assert.equal(result.error, undefined);
  assert.equal(result.summary, undefined);
  assert.equal(result.custom, false);
  assert.equal(provider.calls, 0);
  assert.equal(ledger.records.length, 0);
});

test("abort during the provider call reports aborted, including a provider that resolves after abort", async () => {
  const hanging = {
    id: "hanging",
    model: "hm",
    generate: (request: any) =>
      new Promise((_resolve: any, reject: any) => {
        request.signal.addEventListener(
          "abort",
          () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true },
        );
      }),
  };
  const controller = new AbortController();
  const pending = generateBranchSummary({
    entries: messageEntries(),
    provider: hanging as any,
    model: "hm",
    signal: controller.signal,
  });
  controller.abort();
  const aborted = await pending;
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.error, undefined);
  assert.equal(aborted.summary, undefined);

  const lateController = new AbortController();
  const late = {
    id: "late",
    model: "lm",
    generate: async () => {
      lateController.abort();
      return {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "too late" }],
        },
        toolCalls: [],
        finishReason: "stop",
        usage: { input: 1, output: 1 },
      };
    },
  };
  const ledger = memoryLedger();
  const lateResult = await generateBranchSummary({
    entries: messageEntries(),
    provider: late as any,
    model: "lm",
    signal: lateController.signal,
    usageLedger: ledger,
  });
  assert.equal(lateResult.aborted, true);
  assert.equal(lateResult.summary, undefined);
  assert.equal(ledger.records.length, 0);
});

test("provider failure and empty provider summary are errors, not aborts", async () => {
  const ledger = memoryLedger();
  const failing = {
    id: "failing",
    model: "fm",
    generate: async () => {
      throw new Error("provider boom");
    },
  };
  const failed = await generateBranchSummary({
    entries: messageEntries(),
    provider: failing as any,
    model: "fm",
    usageLedger: ledger,
  });
  assert.equal(failed.aborted, undefined);
  assert.match(failed.error ?? "", /provider boom/);
  assert.equal(failed.summary, undefined);
  assert.equal(ledger.records.length, 0);

  const empty = capturingProvider([{ text: "   ", usage: { input: 4 } }]);
  const emptyResult = await generateBranchSummary({
    entries: messageEntries(),
    provider: empty.provider,
    model: "m",
  });
  assert.equal(emptyResult.aborted, undefined);
  assert.match(emptyResult.error ?? "", /empty summary/i);
  assert.equal(emptyResult.summary, undefined);
});

test("missing provider or model is a clear summarization error and makes no call", async () => {
  const noProvider = await generateBranchSummary({
    entries: messageEntries(),
    model: "m",
  });
  assert.equal(noProvider.error, "No model available for summarization");
  assert.equal(noProvider.aborted, undefined);

  let calls = 0;
  const noModel = {
    id: "nomodel",
    generate: async () => {
      calls += 1;
      throw new Error("must not be called");
    },
  };
  const noModelResult = await generateBranchSummary({
    entries: messageEntries(),
    provider: noModel as any,
  });
  assert.equal(noModelResult.error, "No model available for summarization");
  assert.equal(calls, 0);
});

test("empty or bookkeeping-only abandoned entries summarize safely without a model call", async () => {
  const { provider } = capturingProvider([{ text: "never used" }]);
  const ledger = memoryLedger();

  const empty = await generateBranchSummary({
    entries: [],
    provider,
    model: "m",
    usageLedger: ledger,
  });
  assert.equal(empty.aborted, undefined);
  assert.equal(empty.error, undefined);
  assert.equal(empty.summary, "No content to summarize");
  assert.equal(empty.usage, undefined);
  assert.equal(empty.appendInput.summary, "No content to summarize");
  assert.equal(provider.calls, 0);
  assert.equal(ledger.records.length, 0);

  seq = 0;
  const bookkeepingOnly = await generateBranchSummary({
    entries: [
      ev("session_started", { workspace: "/w" }),
      ev("label", { targetId: "x", label: "only a label" }),
      ev("tool_result", { toolCallId: "c1", name: "read", content: "output" }),
    ],
    provider,
    model: "m",
  });
  assert.equal(bookkeepingOnly.summary, "No content to summarize");
  assert.equal(provider.calls, 0);

  const noProviderEmpty = await generateBranchSummary({ entries: [] });
  assert.equal(noProviderEmpty.summary, "No content to summarize");
});

test("the provider's own model is used when no model is passed", async () => {
  const captured: any[] = [];
  const provider = {
    id: "own-model-provider",
    model: "provider-model-1",
    generate: async (request: any) => {
      captured.push(request);
      return {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "own model summary" }],
        },
        toolCalls: [],
        finishReason: "stop",
        usage: { input: 1, output: 1 },
      };
    },
  };
  const result = await generateBranchSummary({
    entries: messageEntries(),
    provider: provider as any,
  });
  assert.equal(result.summary, "own model summary");
  assert.equal(captured[0].model, "provider-model-1");
});

test("a stream-only provider is consumed and its done usage is recorded", async () => {
  const captured: any[] = [];
  const streamProvider = {
    id: "streamer",
    model: "sm",
    stream: async function* (request: any) {
      captured.push(request);
      yield { type: "text", text: "streamed " };
      yield { type: "text", text: "partial" };
      yield {
        type: "done",
        response: {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "streamed summary" }],
          },
          toolCalls: [],
          finishReason: "stop",
          usage: { input: 2, output: 3, total: 5 },
        },
      };
    },
  };
  const ledger = memoryLedger();
  const result = await generateBranchSummary({
    entries: messageEntries(),
    provider: streamProvider as any,
    model: "sm",
    sessionId: "sess-stream",
    usageLedger: ledger,
  });

  assert.equal(result.summary, "streamed summary");
  assert.deepEqual(result.usage, { input: 2, output: 3, total: 5 });
  assert.equal(captured.length, 1);
  assert.equal(ledger.records.length, 1);
  assert.equal(ledger.records[0].kind, "summary");
  assert.equal(ledger.records[0].provider, "streamer");
  assert.equal(ledger.records[0].sessionId, "sess-stream");
});
