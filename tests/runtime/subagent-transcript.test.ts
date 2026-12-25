// SubagentTranscriptService: child runtime events -> bounded typed transcript,
// merge rules, subscriber notifications, and child-session backfill.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SubagentTranscriptService } from "../../dist/runtime/subagent-transcript.js";
import {
  InMemorySession,
  JsonlSessionStore,
} from "../../dist/sessions/store.js";

const prompt = (
  service: SubagentTranscriptService,
  taskId: string,
  text: string,
) => service.ensurePrompt(taskId, text, "child-1");

test("records prompt, streaming text, thinking, merged tool lifecycle, and final", () => {
  const service = new SubagentTranscriptService();
  prompt(service, "bg-1", "Investigate the parser");
  service.record("bg-1", { type: "assistant_delta", text: "Hello " });
  service.record("bg-1", { type: "assistant_delta", text: "world" });
  service.record("bg-1", { type: "thinking_delta", text: "plan first" });
  service.record("bg-1", {
    type: "tool_call",
    id: "t1",
    name: "bash",
    args: { command: "ls" },
  });
  service.record("bg-1", {
    type: "tool_output",
    toolCallId: "t1",
    name: "bash",
    stream: "stdout",
    text: "a\n",
  });
  service.record("bg-1", {
    type: "tool_output",
    toolCallId: "t1",
    name: "bash",
    stream: "stdout",
    text: "b\n",
  });
  service.record("bg-1", {
    type: "tool_diff",
    toolCallId: "t1",
    name: "bash",
    lines: ["+x"],
  });
  service.record("bg-1", {
    type: "tool_result",
    toolCallId: "t1",
    name: "bash",
    content: "a\nb\n",
  });
  service.record("bg-1", {
    type: "tool_call",
    id: "t2",
    name: "read",
    args: { path: "missing.txt" },
  });
  service.record("bg-1", {
    type: "tool_result",
    toolCallId: "t2",
    name: "read",
    content: "ENOENT",
    isError: true,
  });
  service.record("bg-1", { type: "final", text: "Done" });

  const transcript = service.get("bg-1");
  assert.equal(transcript.taskId, "bg-1");
  assert.equal(transcript.childSessionId, "child-1");
  assert.deepEqual(
    transcript.entries.map((entry: any) => entry.kind),
    ["user", "assistant", "thinking", "tool", "tool", "final"],
  );
  assert.equal((transcript.entries[0] as any).text, "Investigate the parser");
  assert.equal((transcript.entries[1] as any).text, "Hello world");
  assert.equal((transcript.entries[2] as any).text, "plan first");
  const tool1 = transcript.entries[3] as any;
  assert.equal(tool1.name, "bash");
  assert.equal(tool1.toolCallId, "t1");
  assert.deepEqual(tool1.args, { command: "ls" });
  assert.equal(tool1.output, "a\nb\n");
  assert.deepEqual(tool1.diff, ["+x"]);
  assert.equal(tool1.status, "done");
  assert.equal(tool1.isError, undefined);
  const tool2 = transcript.entries[4] as any;
  assert.equal(tool2.status, "error");
  assert.equal(tool2.isError, true);
  assert.equal(tool2.content, "ENOENT");
  assert.equal((transcript.entries[5] as any).text, "Done");
  assert.equal("output" in transcript, false);
  assert.equal("recovery" in transcript, false);
});

test("final text matching the last streamed assistant entry is not duplicated", () => {
  const service = new SubagentTranscriptService();
  prompt(service, "bg-1", "Say hi");
  service.record("bg-1", { type: "assistant_delta", text: "hi" });
  service.record("bg-1", { type: "final", text: "hi" });
  assert.deepEqual(
    service.get("bg-1").entries.map((entry: any) => entry.kind),
    ["user", "assistant"],
  );
  service.record("bg-1", { type: "final", text: "different" });
  assert.equal(service.get("bg-1").entries.at(-1)?.kind, "final");
});

test("bounds drop oldest entries and keep a truncation marker", () => {
  const service = new SubagentTranscriptService({
    limits: { maxEntries: 3, maxChars: 1000 },
  });
  prompt(service, "bg-1", "prompt");
  for (let i = 0; i < 6; i++) {
    service.record("bg-1", { type: "thinking_delta", text: `step ${i}` });
    service.record("bg-1", {
      type: "tool_call",
      id: `t${i}`,
      name: "read",
      args: {},
    });
  }
  const entries = service.get("bg-1").entries as any[];
  assert.equal(entries[0].kind, "truncated");
  assert.ok(entries[0].dropped >= 1);
  assert.ok(entries.length <= 4, `bounded entries: ${entries.length}`);
  assert.equal(entries.at(-1).kind, "tool");
  assert.equal(entries.at(-1).toolCallId, "t5");
  assert.equal(service.get("bg-1").truncated, true);
});

test("character bound drops old entries and keeps the newest", () => {
  const service = new SubagentTranscriptService({
    limits: { maxEntries: 50, maxChars: 60 },
  });
  prompt(service, "bg-1", "prompt");
  for (let i = 0; i < 5; i++) {
    service.record("bg-1", { type: "thinking_delta", text: `thinking-${i}-` });
    service.record("bg-1", {
      type: "tool_call",
      id: `t${i}`,
      name: "read",
      args: {},
    });
  }
  const transcript = service.get("bg-1");
  const serialized = JSON.stringify(transcript);
  assert.ok(serialized.length < 2000, `bounded size: ${serialized.length}`);
  const entries = transcript.entries as any[];
  assert.equal(entries[0].kind, "truncated");
  assert.equal(entries.at(-1).toolCallId, "t4");
});

test("subscribers get updates, can unsubscribe, and failures do not break recording", () => {
  const service = new SubagentTranscriptService();
  const seen: string[] = [];
  const unsubscribe = service.subscribe((transcript: any) => {
    seen.push(transcript.entries.map((e: any) => e.kind).join(","));
  });
  const bad = service.subscribe(() => {
    throw new Error("boom");
  });
  prompt(service, "bg-1", "prompt");
  service.record("bg-1", { type: "assistant_delta", text: "hello" });
  assert.equal(seen.length, 2);
  assert.equal(seen[1], "user,assistant");
  bad();
  unsubscribe();
  service.record("bg-1", { type: "final", text: "hello" });
  assert.equal(seen.length, 2);
});

test("caps streamed tool diff lines to the tool output bound", () => {
  const service = new SubagentTranscriptService({
    limits: { maxToolOutputChars: 32 },
  });
  prompt(service, "bg-1", "prompt");
  for (let i = 0; i < 50; i++) {
    service.record("bg-1", {
      type: "tool_diff",
      toolCallId: "t1",
      name: "write",
      lines: [`+line-${i}`],
    });
  }
  const tool = service
    .get("bg-1")
    .entries.find((e) => e.kind === "tool") as any;
  assert.ok(tool.diff.join("\n").length <= 32);
  assert.ok(tool.diff.at(-1).includes("+line-49"));
});

test("ignores non-transcript events", () => {
  const service = new SubagentTranscriptService();
  prompt(service, "bg-1", "prompt");
  service.record("bg-1", { type: "usage", input: 1, output: 2 });
  service.record("bg-1", { type: "context_usage", used: 1, window: 10 });
  service.record("bg-1", { type: "request_id", requestId: "r1" });
  assert.equal(service.get("bg-1").entries.length, 1);
});

test("backfills from an attached live child session", () => {
  const service = new SubagentTranscriptService();
  const session = new InMemorySession("child-live", process.cwd(), "fake");
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "Do the task" }],
  });
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Running a tool" }],
    toolCalls: [{ id: "c1", name: "bash", arguments: { command: "echo hi" } }],
  });
  session.appendMessage({
    role: "tool",
    toolCallId: "c1",
    name: "bash",
    content: "hi\n",
  });
  service.attachSession("bg-1", session);
  const transcript = service.get("bg-1");
  const entries = transcript.entries as any[];
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["user", "assistant", "tool"],
  );
  assert.equal(entries[0].text, "Do the task");
  assert.equal(entries[2].name, "bash");
  assert.equal(entries[2].status, "done");
  assert.equal(entries[2].content, "hi\n");
});

test("backfills a finished durable child session through the session store", async () => {
  const root = mkdtempSync(join(tmpdir(), "transcript-store-"));
  try {
    const store = new JsonlSessionStore(root);
    const session = store.create({
      id: "child-durable",
      workspace: process.cwd(),
      provider: "fake",
      role: "subagent",
    });
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "Durable task" }],
    });
    session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Final answer" }],
    });
    await session.flush?.();
    session.releaseLock?.();

    const service = new SubagentTranscriptService({ sessionStore: store });
    const transcript = service.get("bg-9", "child-durable");
    assert.equal(transcript.childSessionId, "child-durable");
    assert.deepEqual(
      (transcript.entries as any[]).map((entry) => entry.text),
      ["Durable task", "Final answer"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unknown tasks return an empty transcript and attach session maps correctly", () => {
  const service = new SubagentTranscriptService();
  const empty = service.get("bg-404");
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.taskId, "bg-404");
  assert.equal(service.get("bg-404").truncated, false);
});

test("bound event frames respect payload caps before broadcast", () => {
  const service = new SubagentTranscriptService({
    limits: { maxToolOutputChars: 16 },
  });
  const seen: any[] = [];
  service.subscribeEvents((_taskId, _childId, event) => seen.push(event));
  prompt(service, "bg-1", "prompt");
  service.record("bg-1", {
    type: "tool_output",
    toolCallId: "t1",
    name: "bash",
    stream: "stdout",
    text: "x".repeat(100),
  });
  service.record("bg-1", {
    type: "tool_diff",
    toolCallId: "t1",
    name: "bash",
    lines: Array.from({ length: 100 }, (_, i) => `+line-${i}`),
  });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].text.length, 16);
  assert.ok(seen[1].lines.join("\n").length <= 16);
});

test("backfill reports truncation when the durable session exceeds bounds", () => {
  const service = new SubagentTranscriptService({
    limits: { maxEntries: 2 },
    sessionStore: {
      resumeSession: () => {
        const session = new InMemorySession("child-1", process.cwd(), "fake");
        for (let i = 0; i < 5; i++) {
          session.appendMessage({
            role: "user",
            content: [{ type: "text", text: `message ${i}` }],
          });
        }
        return session;
      },
    },
  });
  const transcript = service.get("bg-1", "child-1");
  assert.equal(transcript.truncated, true);
  assert.equal(transcript.entries[0].kind, "truncated");
  assert.equal(transcript.entries.length, 3);
});

test("status is tracked from coordinator updates and statusOf", () => {
  const service = new SubagentTranscriptService();
  prompt(service, "bg-1", "prompt");
  service.setStatus("bg-1", "cancelled");
  assert.equal(service.get("bg-1").status, "cancelled");
  service.setStatus("bg-1", "completed");
  assert.equal(service.get("bg-1").status, "completed");

  const withStatus = new SubagentTranscriptService({
    statusOf: (id: string) => (id === "bg-1" ? "failed" : undefined),
  });
  prompt(withStatus, "bg-1", "prompt");
  assert.equal(withStatus.get("bg-1").status, "failed");
});

test("streamed deltas coalesce subscriber notifications while keeping full text", async () => {
  const service = new SubagentTranscriptService();
  prompt(service, "bg-1", "prompt");
  const received: string[] = [];
  service.subscribe((transcript: any) => {
    received.push(transcript.entries.at(-1)?.text ?? "");
  });
  for (let i = 0; i < 200; i++) {
    service.record("bg-1", { type: "assistant_delta", text: "x" });
  }
  assert.ok(
    received.length <= 2,
    `notifications bounded, got ${received.length}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(
    received.length <= 2,
    `trailing notification bounded, got ${received.length}`,
  );
  assert.equal(received.at(-1), "x".repeat(200));
});

test("structural events flush immediately and cancel a pending delta notification", async () => {
  const service = new SubagentTranscriptService();
  const kinds: string[] = [];
  service.subscribe((transcript: any) => {
    kinds.push(transcript.entries.map((e: any) => e.kind).join(","));
  });
  prompt(service, "bg-1", "prompt");
  for (let i = 0; i < 50; i++) {
    service.record("bg-1", { type: "assistant_delta", text: "a" });
  }
  const before = kinds.length;
  service.record("bg-1", {
    type: "tool_call",
    id: "t1",
    name: "bash",
    args: {},
  });
  const afterStructural = kinds.at(-1);
  assert.match(afterStructural, /assistant,tool/);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(
    kinds.length,
    before + 1,
    "no trailing delta notification after structural flush",
  );
});

test("structural notifications are immediate and delta trailing notifications are coalesced", async () => {
  const service = new SubagentTranscriptService();
  const events: Array<{ kinds: string; structural?: boolean }> = [];
  service.subscribe((transcript: any, change: any) => {
    events.push({
      kinds: transcript.entries.map((e: any) => e.kind).join(","),
      structural: change?.structural,
    });
  });
  prompt(service, "bg-1", "prompt");
  assert.equal(events.at(-1)?.structural, true);
  service.record("bg-1", { type: "assistant_delta", text: "a" });
  assert.equal(events.at(-1)?.structural, false);
  service.record("bg-1", { type: "assistant_delta", text: "b" });
  service.record("bg-1", {
    type: "tool_call",
    id: "t1",
    name: "read",
    args: {},
  });
  assert.equal(events.at(-1)?.structural, true);
  assert.match(events.at(-1)?.kinds ?? "", /assistant,tool/);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(
    events.filter((entry) => entry.structural === false).length,
    1,
    "structural event cancelled the trailing delta notification",
  );
});
