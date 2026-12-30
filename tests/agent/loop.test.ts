// Reason: spec — a read must register nearby AGENTS.md so the next context build sees it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import {
  readTool,
  writeTool,
  bashTool,
  taskTool,
} from "../../dist/tools/index.js";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";
import type { Tool } from "../../dist/tools/types.js";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { ContextManager } from "../../dist/context/manager.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import { tmpdir } from "node:os";

const VALID_SUMMARY = SUMMARY_HEADINGS.map((h: string) => `${h}\n- value`).join(
  "\n\n",
);
import { join } from "node:path";

test("agent loop returns final text from a fake provider", async () => {
  const provider = new FakeProvider([{ text: "hello world" }]);
  const runtime = new AgentRuntime({ provider, tools: [] });
  const session = new InMemorySession("s1", "/tmp/ws");
  const result = await runtime.runAgentTurn(
    "say hi",
    session,
    new AbortController().signal,
  );
  assert.equal(result, "hello world");
});

test("agent loop executes a read tool then returns final answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "a.txt"), "hello\n");
  const provider = new FakeProvider([
    { toolCalls: [{ id: "c1", name: "read", arguments: { path: "a.txt" } }] },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool],
  });
  const session = new InMemorySession("s1", dir);
  const result = await runtime.runAgentTurn(
    "read a.txt",
    session,
    new AbortController().signal,
  );
  assert.equal(result, "done");
  // tool result recorded
  assert.ok(session.messages.some((m) => m.role === "tool"));
});

test("agent loop injects instructions discovered by a read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-nested-"));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "AGENTS.md"), "nested loop guidance");
  writeFileSync(join(dir, "sub", "file.txt"), "body\n");
  const provider = new FakeProvider([
    {
      toolCalls: [
        { id: "c1", name: "read", arguments: { path: "sub/file.txt" } },
      ],
    },
    { text: "done" },
  ]);
  const contextManager = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 100,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider,
    model: "fake",
    userInstructionsPath: join(dir, "missing-user-AGENTS.md"),
  });
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool],
    contextManager,
  });
  const session = new InMemorySession("s1", dir);
  assert.equal(
    await runtime.runAgentTurn(
      "read a file",
      session,
      new AbortController().signal,
    ),
    "done",
  );
  const built = (await contextManager.build(dir, []))
    .map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    )
    .join("\n");
  assert.match(built, /nested loop guidance/);
});

test("agent loop forwards streamed bash output and tool diffs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const provider = new FakeProvider([
    {
      toolCalls: [
        { id: "b1", name: "bash", arguments: { command: "echo streamed" } },
        {
          id: "w1",
          name: "write",
          arguments: { path: "new.txt", content: "hi\n" },
        },
      ],
    },
    { text: "done" },
  ]);
  const events: any[] = [];
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [bashTool, writeTool],
    mode: "yolo",
    onEvent: (e) => events.push(e),
    bashConcurrency: "parallel",
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  assert.ok(
    events.some(
      (e) =>
        e.type === "tool_output" &&
        e.toolCallId === "b1" &&
        e.stream === "stdout" &&
        e.text.includes("streamed"),
    ),
  );
  const writeResult = events.find(
    (e) => e.type === "tool_result" && e.toolCallId === "w1",
  );
  assert.deepEqual(writeResult.diff, ["+ hi"]);
});

test("agent loop streams write diff chunks before the final tool result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const content =
    Array.from({ length: 32 }, (_, i) => `line ${i}`).join("\n") + "\n";
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "w1",
          name: "write",
          arguments: { path: "new.txt", content },
        },
      ],
    },
    { text: "done" },
  ]);
  const events: any[] = [];
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [writeTool],
    mode: "yolo",
    streamToolDiffs: true,
    onEvent: (e) => events.push(e),
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  const callIndex = events.findIndex(
    (e) => e.type === "tool_call" && e.id === "w1",
  );
  const diffEvents = events.filter(
    (e) => e.type === "tool_diff" && e.toolCallId === "w1",
  );
  const resultIndex = events.findIndex(
    (e) => e.type === "tool_result" && e.toolCallId === "w1",
  );
  assert.ok(callIndex >= 0);
  assert.ok(diffEvents.length > 1, `expected multiple diff chunks`);
  assert.ok(resultIndex > callIndex);
  assert.ok(events.indexOf(diffEvents[0]) > callIndex);
  assert.ok(events.indexOf(diffEvents.at(-1)) < resultIndex);
  assert.deepEqual(
    diffEvents.flatMap((e) => e.lines),
    events[resultIndex].diff,
  );
});

test("streaming tool diffs is off by default", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "w1",
          name: "write",
          arguments: { path: "new.txt", content: "hi\n" },
        },
      ],
    },
    { text: "done" },
  ]);
  const events: any[] = [];
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [writeTool],
    mode: "yolo",
    onEvent: (e) => events.push(e),
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  assert.ok(!events.some((e) => e.type === "tool_diff"));
});

test("agent loop proceeds after a failed compaction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const contextManager = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 60,
    reserveOutputTokens: 10,
    compactAtPercent: 50,
    maxProjectInstructionBytes: 30000,
    provider: {
      id: "failing",
      generate: async () => {
        throw new Error("compaction boom");
      },
    } as any,
    model: "failing-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
  const provider = new FakeProvider([{ text: "done" }]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [],
    contextManager,
  });
  const session = new InMemorySession("s1", dir);
  session.messages = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `message ${i} ${"x".repeat(400)}` }],
  })) as any;
  const events: any[] = [];
  (runtime as any).onEvent = (e: any) => events.push(e);
  const result = await runtime.runAgentTurn(
    "go",
    session,
    new AbortController().signal,
  );
  assert.equal(result, "done");
  assert.ok(
    events.filter((e) => e.type === "context_compaction_failed").length === 1,
  );
});

test("compaction failure event reports the actual compaction model and strategy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-failed-compaction-shape-"));
  const nativeProvider = {
    id: "native-fail",
    generate: async () => {
      throw new Error("unused");
    },
    compact: async () => ({ payload: "" }),
  };
  const nativeManager = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 10,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: nativeProvider,
    model: "main-model",
    compactionStrategy: "native",
    keepTokens: 1,
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
  const nativeEvents: any[] = [];
  const nativeRuntime = new AgentRuntime({
    provider: nativeProvider,
    model: "main-model",
    workspace: dir,
    tools: [],
    contextManager: nativeManager,
    onEvent: (e) => nativeEvents.push(e),
  });
  const nativeSession = new InMemorySession("native", dir);
  for (let i = 0; i < 4; i++) {
    nativeSession.appendMessage({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `message ${i} ${"x".repeat(50)}` }],
    });
  }
  await nativeRuntime.compactSession(
    nativeSession,
    undefined,
    new AbortController().signal,
  );
  const nativeFailure = nativeEvents.find(
    (e) => e.type === "context_compaction_failed",
  );
  assert.equal(nativeFailure?.model, "main-model");
  assert.equal(nativeFailure?.strategy, "native");
  assert.equal(nativeFailure?.reason, "native compaction returned no payload");

  const summaryProvider = {
    id: "summary-fail",
    generate: async () => {
      throw new Error("summary boom");
    },
  };
  const summaryManager = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 10,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: summaryProvider,
    model: "main-model",
    compactionModel: "cheap-model",
    compactionStrategy: "summary",
    keepTokens: 1,
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
  const summaryEvents: any[] = [];
  const summaryRuntime = new AgentRuntime({
    provider: summaryProvider,
    model: "main-model",
    workspace: dir,
    tools: [],
    contextManager: summaryManager,
    onEvent: (e) => summaryEvents.push(e),
  });
  const summarySession = new InMemorySession("summary", dir);
  for (let i = 0; i < 4; i++) {
    summarySession.appendMessage({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `message ${i} ${"x".repeat(50)}` }],
    });
  }
  await summaryRuntime.compactSession(
    summarySession,
    undefined,
    new AbortController().signal,
  );
  const summaryFailure = summaryEvents.find(
    (e) => e.type === "context_compaction_failed",
  );
  assert.equal(summaryFailure?.model, "cheap-model");
  assert.equal(summaryFailure?.strategy, "summary");
});

test("long-horizon turns compact and continue across multiple turns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-long-"));
  const contextManager = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 120,
    reserveOutputTokens: 20,
    compactAtPercent: 60,
    maxProjectInstructionBytes: 30000,
    provider: {
      id: "compact",
      generate: async () => ({
        message: {
          role: "assistant",
          content: [{ type: "text", text: VALID_SUMMARY }],
        },
        toolCalls: [],
        finishReason: "stop",
        usage: { input: 10, output: 5 },
      }),
    } as any,
    model: "compact-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
  const provider = new FakeProvider([
    { text: "done 1" },
    { text: "done 2" },
    { text: "done 3" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [],
    contextManager,
  });
  const session = new InMemorySession("long", dir);
  session.messages = Array.from({ length: 30 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `history ${i} ${"x".repeat(60)}` }],
  })) as any;
  const events: any[] = [];
  const sessionEvents: any[] = [];
  (session as any).appendEvent = (event: any) => {
    sessionEvents.push(event);
    return event;
  };
  (runtime as any).onEvent = (event: any) => events.push(event);

  for (let i = 0; i < 3; i++) {
    const result = await runtime.runAgentTurn(
      `continue turn ${i + 1}`,
      session,
      new AbortController().signal,
    );
    assert.equal(result, `done ${i + 1}`);
  }

  assert.ok(
    sessionEvents.some((event) => event.type === "context_compacted"),
    "long-horizon run should compact at least once",
  );
  assert.ok(session.messages.length > 0);
});

test("agent loop does not stop at the old 40-iteration cap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "a.txt"), "hello\n");
  const responses = Array.from({ length: 41 }, (_, i) => ({
    toolCalls: [{ id: "c", name: "read", arguments: { path: `a${i}.txt` } }],
  }));
  responses.push({ text: "done" } as any);
  const provider = new FakeProvider(responses as any);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool],
  });
  const session = new InMemorySession("s1", dir);
  const result = await runtime.runAgentTurn(
    "go",
    session,
    new AbortController().signal,
  );
  assert.equal(result, "done");
});

// Regression: gateways sometimes return an empty completion (no text, no
// tool calls). Settling on it ended turns mid-task with no output.
test("agent loop retries an empty provider response instead of settling empty", async () => {
  const provider = new FakeProvider([{ text: "" }, { text: "done" }]);
  const runtime = new AgentRuntime({ provider, tools: [] });
  const session = new InMemorySession("s1", "/tmp/ws");
  const result = await runtime.runAgentTurn(
    "do the task",
    session,
    new AbortController().signal,
  );
  assert.equal(result, "done");
  assert.equal(provider.calls, 2);
  // The empty completion must not pollute history as an assistant message.
  for (const m of session.messages) {
    if (m.role !== "assistant") continue;
    const text = (m.content ?? [])
      .map((p: any) => (p.type === "text" ? p.text : ""))
      .join("");
    assert.ok(text.length > 0 || (m.toolCalls?.length ?? 0) > 0);
  }
});

// Regression: retries are bounded and failure is explicit, never a silent
// empty settle after repeated empty completions.
test("agent loop fails loudly after bounded empty provider responses", async () => {
  const provider = new FakeProvider([
    { text: "" },
    { text: "" },
    { text: "" },
    { text: "" },
  ]);
  const runtime = new AgentRuntime({ provider, tools: [] });
  const session = new InMemorySession("s1", "/tmp/ws");
  await assert.rejects(
    runtime.runAgentTurn("do the task", session, new AbortController().signal),
    /PROVIDER_EMPTY_RESPONSE/,
  );
  assert.equal(provider.calls, 3);
});

test("agent loop stops when session token budget is exceeded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const provider = new FakeProvider([
    { text: "hi", usage: { input: 60, output: 5 } },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [],
    maxTokensPerSession: 50,
  });
  const session = new InMemorySession("s1", dir);
  const result = await runtime.runAgentTurn(
    "go",
    session,
    new AbortController().signal,
  );
  assert.equal(result, "TOKEN_BUDGET_REACHED");
});

import { execFileSync } from "node:child_process";

function gitInit(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  writeFileSync(join(dir, "a.txt"), "hello\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

test("mutating turn emits no checkpoint events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  gitInit(dir);
  const events: any[] = [];
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "w1",
          name: "write",
          arguments: { path: "new.txt", content: "hi\n" },
        },
      ],
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [writeTool],
    mode: "yolo",
    onEvent: (e) => events.push(e),
  });
  const session = new InMemorySession("s1", dir);
  const sessionEvents: any[] = [];
  (session as any).appendEvent = (ev: any) => sessionEvents.push(ev);
  const result = await runtime.runAgentTurn(
    "go",
    session,
    new AbortController().signal,
  );
  assert.equal(result, "done");
  // The write still ran.
  assert.ok(existsSync(join(dir, "new.txt")));
  assert.ok(
    events.some((e) => e.type === "tool_result" && e.toolCallId === "w1"),
  );
  // No checkpoint events anywhere: neither onEvent nor the session log.
  assert.ok(
    events.every((e) => !String(e.type).startsWith("checkpoint")),
    "unexpected checkpoint event in onEvent stream",
  );
  assert.ok(
    sessionEvents.every((e) => !String(e.type).startsWith("checkpoint")),
    "unexpected checkpoint event in session log",
  );
});

test("read-only turn emits no checkpoint events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  gitInit(dir);
  writeFileSync(join(dir, "a.txt"), "hello\n");
  const events: any[] = [];
  const provider = new FakeProvider([
    { toolCalls: [{ id: "r1", name: "read", arguments: { path: "a.txt" } }] },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool],
    onEvent: (e) => events.push(e),
  });
  const session = new InMemorySession("s1", dir);
  const sessionEvents: any[] = [];
  (session as any).appendEvent = (ev: any) => sessionEvents.push(ev);
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  assert.ok(
    events.every((e) => !String(e.type).startsWith("checkpoint")),
    "unexpected checkpoint event in onEvent stream",
  );
  assert.ok(
    sessionEvents.every((e) => !String(e.type).startsWith("checkpoint")),
    "unexpected checkpoint event in session log",
  );
});

test("non-git workspace mutating turn emits no checkpoint events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-")); // not git
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "w1",
          name: "write",
          arguments: { path: "new.txt", content: "hi\n" },
        },
      ],
    },
    { text: "done" },
  ]);
  const events: any[] = [];
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [writeTool],
    mode: "yolo",
    onEvent: (e) => events.push(e),
  });
  const session = new InMemorySession("s1", dir);
  const sessionEvents: any[] = [];
  (session as any).appendEvent = (ev: any) => sessionEvents.push(ev);
  const result = await runtime.runAgentTurn(
    "go",
    session,
    new AbortController().signal,
  );
  assert.equal(result, "done");
  assert.ok(
    events.every((e) => !String(e.type).startsWith("checkpoint")),
    "unexpected checkpoint event in onEvent stream",
  );
  assert.ok(
    sessionEvents.every((e) => !String(e.type).startsWith("checkpoint")),
    "unexpected checkpoint event in session log",
  );
});

test("turn cancellation stops all background tasks in the session", async () => {
  const tasks = new BackgroundTaskManager();
  const controller = new AbortController();
  const abortTool: Tool = {
    definition: {
      name: "abort",
      description: "abort the turn",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    async execute() {
      controller.abort();
      return { toolCallId: "c2", name: "abort", content: "aborted" };
    },
  };
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "c1",
          name: "bash",
          arguments: {
            command: `node -e "setInterval(()=>{},50)"`,
            background: true,
          },
        },
      ],
    },
    { toolCalls: [{ id: "c2", name: "abort", arguments: {} }] },
    { text: "unreachable" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: process.cwd(),
    tools: [bashTool, abortTool],
    backgroundTasks: tasks,
  });
  const session = new InMemorySession("s1", process.cwd());
  await assert.rejects(
    runtime.runAgentTurn("start and abort", session, controller.signal),
    /USER_CANCELLED/,
  );
  assert.ok(
    tasks.list().every((t) => t.status === "cancelled"),
    "every session background task was cancelled",
  );
});

test("background completion injects the result and resumes through steering", async () => {
  const tasks = new BackgroundTaskManager();
  const steering: string[] = [];
  const events: any[] = [];
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "c1",
          name: "bash",
          arguments: {
            command: `node -e "setTimeout(()=>console.log('bgdone'),30)"`,
            background: true,
          },
        },
      ],
    },
    {
      toolCalls: [
        {
          id: "c2",
          name: "task",
          arguments: { action: "wait", id: "bg-1", timeoutMs: 5000 },
        },
      ],
    },
    { text: "final" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: process.cwd(),
    tools: [bashTool, taskTool],
    backgroundTasks: tasks,
    steeringQueue: steering,
    onEvent: (e) => events.push(e),
  });
  const session = new InMemorySession("s1", process.cwd());
  const result = await runtime.runAgentTurn(
    "start a job",
    session,
    new AbortController().signal,
  );

  assert.equal(result, "final");
  assert.ok(
    events.some(
      (e) => e.type === "background_task_complete" && e.status === "completed",
    ),
  );
  assert.ok(
    session.messages.some((m: any) => {
      if (m.role !== "user") return false;
      const text = Array.isArray(m.content)
        ? m.content.map((p: any) => String(p.text ?? "")).join("")
        : String(m.content);
      return text.includes("bgdone") && text.includes("completed");
    }),
  );
  assert.equal(steering.length, 0, "synthetic resume message was consumed");
});

// Regression: abort-path cancelAll settled every running job as cancelled,
// and each pushed a steering notice into the next turn. Cancelled jobs
// already reported themselves through the task tool result.
test("cancelled background jobs do not inject steering notices", async () => {
  const steering: string[] = [];
  const tasks = new BackgroundTaskManager();
  const provider = new FakeProvider([{ text: "unused" }]);
  new AgentRuntime({
    provider,
    workspace: process.cwd(),
    tools: [],
    backgroundTasks: tasks,
    steeringQueue: steering,
  });
  const stuck = tasks.startJob({
    kind: "subagent",
    run: () => new Promise<string>(() => {}),
  });
  tasks.cancel(stuck.id);
  const quick = tasks.startJob({
    kind: "subagent",
    run: async () => "quick done",
  });
  await tasks.wait(quick.id, 5000);
  assert.equal(
    steering.filter((s) => s.includes(stuck.id)).length,
    0,
    "no notice for the cancelled job",
  );
  assert.ok(
    steering.some((s) => s.includes(quick.id) && s.includes("completed")),
    "completed jobs still notify",
  );
});

test("aborting the parent turn leaves subagents running and cancels other jobs", async () => {
  const steering: string[] = [];
  const events: any[] = [];
  const tasks = new BackgroundTaskManager();
  const provider = new FakeProvider([{ text: "unused" }]);
  const runtime = new AgentRuntime({
    provider,
    workspace: process.cwd(),
    tools: [],
    backgroundTasks: tasks,
    steeringQueue: steering,
    onEvent: (e) => events.push(e),
  });
  let finishSubagent!: (output: string) => void;
  const subagent = tasks.startJob({
    kind: "subagent",
    title: "independent worker",
    run: () => new Promise<string>((resolve) => (finishSubagent = resolve)),
  });
  const shell = tasks.startJob({
    kind: "shell",
    command: "sleep 60",
    run: () => new Promise<string>(() => {}),
  });
  const controller = new AbortController();
  const turn = runtime.runAgentTurn(
    "abort",
    new InMemorySession("s1", process.cwd()),
    controller.signal,
  );
  controller.abort();
  await assert.rejects(turn, /USER_CANCELLED/);
  assert.equal(tasks.get(subagent.id)?.status, "running");
  assert.equal(tasks.get(shell.id)?.status, "cancelled");
  assert.equal(
    steering.some((s) => s.includes(shell.id)),
    false,
    "cancelled shell job injects no notice",
  );

  finishSubagent("subagent done");
  await tasks.wait(subagent.id, 5000);
  const completed = events.find(
    (e) => e.type === "background_task_complete" && e.id === subagent.id,
  );
  assert.equal(completed?.status, "completed");
  assert.equal(completed?.kind, "subagent");
  assert.ok(steering.some((s) => s.includes(subagent.id)));
});

test("a failed compaction does not double-summarize in one step", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-no-double-"));
  let summarizerCalls = 0;
  const contextManager = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 10,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: {
      id: "failing-summarizer",
      generate: async () => {
        summarizerCalls++;
        throw new Error("compaction boom");
      },
    } as any,
    model: "failing-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
  });
  contextManager.setForceCompact(true);
  const provider = new FakeProvider([{ text: "done" }]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [],
    contextManager,
  });
  const session = new InMemorySession("s1", dir);
  session.messages = Array.from({ length: 4 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `message ${i}` }],
  })) as any;
  const events: any[] = [];
  (runtime as any).onEvent = (e: any) => events.push(e);

  const result = await runtime.runAgentTurn(
    "go",
    session,
    new AbortController().signal,
  );

  assert.equal(result, "done");
  // One compaction attempt per step: `summarize` retries once internally on a
  // transient provider failure; a failed compaction is not re-run for the step.
  assert.equal(summarizerCalls, 2);
  assert.equal(
    events.filter((e) => e.type === "context_compaction_failed").length,
    1,
  );
});

test("oversized tool output keeps its head and tail, not just its head", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-truncate-"));
  const body = `HEAD-MARK${"m".repeat(4000)}TAIL-MARK`;
  const bigTool: Tool = {
    definition: {
      name: "big",
      description: "returns a large body",
      parameters: { type: "object", properties: {} },
    },
    async execute(call) {
      return { toolCallId: call.id, name: "big", content: body };
    },
  };
  const provider = new FakeProvider([
    { toolCalls: [{ id: "c1", name: "big", arguments: {} }] },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [bigTool],
    limits: { maxToolOutputBytes: 1000 },
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  const result = session.messages.find((m) => m.role === "tool") as {
    content: string;
  };
  assert.ok(result.content.startsWith("HEAD-MARK"));
  assert.ok(result.content.endsWith("TAIL-MARK"));
  assert.match(result.content, /OUTPUT_TRUNCATED: \d+ chars omitted/);
  assert.ok(result.content.length <= 1000);
});

test("oversized tool output respects the byte cap for multibyte text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const big = "开头标记\n" + "汉字内容".repeat(4000) + "\n结尾标记";
  const bigTool: Tool = {
    definition: {
      name: "big",
      description: "returns multibyte text",
      parameters: { type: "object", properties: {} },
    },
    async execute(call) {
      return { toolCallId: call.id, name: "big", content: big };
    },
  };
  const provider = new FakeProvider([
    { toolCalls: [{ id: "c1", name: "big", arguments: {} }] },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [bigTool],
    limits: { maxToolOutputBytes: 1000 },
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  const result = session.messages.find((m) => m.role === "tool") as {
    content: string;
  };
  assert.ok(Buffer.byteLength(result.content, "utf8") <= 1000);
  assert.ok(result.content.startsWith("开头标记"));
  assert.ok(result.content.endsWith("结尾标记"));
  assert.match(result.content, /OUTPUT_TRUNCATED: \d+ chars omitted/);
});

test("small output byte caps still respect the UTF-8 byte limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-small-cap-"));
  const bigTool: Tool = {
    definition: {
      name: "big",
      description: "returns multibyte text",
      parameters: { type: "object", properties: {} },
    },
    async execute(call) {
      return {
        toolCallId: call.id,
        name: "big",
        content: "ééééé",
      };
    },
  };
  const provider = new FakeProvider([
    { toolCalls: [{ id: "c1", name: "big", arguments: {} }] },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [bigTool],
    limits: { maxToolOutputBytes: 5 },
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  const result = session.messages.find((m) => m.role === "tool") as {
    content: string;
  };
  assert.ok(Buffer.byteLength(result.content, "utf8") <= 5);
  assert.ok(result.content.startsWith("éé"));
});

test("subagent completion notice carries round, child session id, and last text", async () => {
  const tasks = new BackgroundTaskManager();
  const steering: string[] = [];
  new AgentRuntime({
    provider: new FakeProvider([]),
    workspace: process.cwd(),
    tools: [],
    backgroundTasks: tasks,
    steeringQueue: steering,
  });
  const job = tasks.startJob({
    kind: "subagent",
    round: 1,
    run: async () => "ok",
  });
  tasks.patchTask(job.id, {
    round: 2,
    childSessionID: "child-42",
    envelope: {
      taskId: job.id,
      status: "completed",
      agent: "worker",
      model: "fake-model",
      isolation: "readonly",
      summary: "done",
      verified: false,
      checks: [],
      evidence: { commands: [], changedFiles: [] },
      usage: { input: 0, output: 0, total: 0 },
      round: 2,
      childSessionId: "child-42",
      childLastText: "second answer",
    },
  });
  await tasks.wait(job.id, 5000);
  const notice = steering.find(
    (entry) =>
      entry.includes(`Task ${job.id}`) &&
      entry.includes("round=2") &&
      entry.includes("childSessionId=child-42") &&
      entry.includes("Last text:\nsecond answer"),
  );
  assert.ok(notice, `notice missing: ${JSON.stringify(steering)}`);
});

test("user background request returns a hint and keeps agent completion notification", async () => {
  const tasks = new BackgroundTaskManager();
  const steering: string[] = [];
  const events: any[] = [];
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "c1",
          name: "bash",
          arguments: {
            command: `node -e "setTimeout(()=>console.log('late-main'), 250)"`,
          },
        },
      ],
    },
    { text: "final" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: process.cwd(),
    tools: [bashTool],
    backgroundTasks: tasks,
    steeringQueue: steering,
    onEvent: (e) => events.push(e),
  });
  const session = new InMemorySession("s-bg-main", process.cwd());
  const turn = runtime.runAgentTurn(
    "run",
    session,
    new AbortController().signal,
  );
  let count = 0;
  const deadline = Date.now() + 3000;
  while (count === 0 && Date.now() < deadline) {
    count = tasks.handoffForegroundShells().backgrounded;
    if (count === 0) await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(count, 1, "foreground bash handed off");
  assert.equal(await turn, "final");
  assert.ok(
    session.messages.some(
      (m: any) =>
        m.role === "tool" &&
        String(m.content).includes('"backgrounded":true') &&
        String(m.content).includes('"backgrounded_by":"user"'),
    ),
    "model-visible tool result carries the user-backgrounded hint",
  );
  const task = tasks.list().find((t) => t.command.includes("late-main"));
  assert.ok(task);
  const done = await tasks.wait(task.id, 5000);
  assert.equal(done?.status, "completed");
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(
    steering.some((s) => s.includes("late-main") && s.includes("completed")),
    "main agent receives the completion notice",
  );
  assert.ok(
    events.some(
      (e) =>
        e.type === "background_task_complete" &&
        e.id === task.id &&
        e.status === "completed",
    ),
  );
});

test("subagent foreground shell handoff notifies the child runtime, not the parent callback", async () => {
  const tasks = new BackgroundTaskManager();
  const globalSeen: string[] = [];
  const events: any[] = [];
  tasks.setOnComplete((t) => globalSeen.push(t.id));
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "c1",
          name: "bash",
          arguments: {
            command: `node -e "setTimeout(()=>console.log('late-child'), 250)"`,
          },
        },
      ],
    },
    {
      toolCalls: [
        {
          id: "c2",
          name: "bash",
          arguments: {
            command: `node -e "setTimeout(()=>{}, 400)"`,
          },
        },
      ],
    },
    { text: "child final" },
  ]);
  const child = new AgentRuntime({
    provider,
    workspace: process.cwd(),
    tools: [bashTool],
    backgroundTasks: null,
    foregroundShellHost: tasks,
    onEvent: (e) => events.push(e),
  });
  const session = new InMemorySession("s-bg-child", process.cwd());
  const turn = child.runAgentTurn("run", session, new AbortController().signal);
  let count = 0;
  const deadline = Date.now() + 3000;
  while (count === 0 && Date.now() < deadline) {
    count = tasks.handoffForegroundShells().backgrounded;
    if (count === 0) await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(count, 1, "subagent foreground bash handed off");
  assert.equal(await turn, "child final");
  assert.ok(
    session.messages.some(
      (m: any) =>
        m.role === "tool" &&
        String(m.content).includes('"backgrounded_by":"user"'),
    ),
    "subagent tool result carries the user-backgrounded hint",
  );
  const task = tasks.list().find((t) => t.command.includes("late-child"));
  assert.ok(task);
  const done = await tasks.wait(task.id, 5000);
  assert.equal(done?.status, "completed");
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(globalSeen, []);
  assert.ok(
    session.messages.some(
      (m: any) =>
        String(m.content).includes("late-child") &&
        String(m.content).includes("[background task completed]"),
    ),
    "subagent receives the completion notice",
  );
  assert.ok(
    events.some(
      (e) =>
        e.type === "background_task_complete" &&
        e.id === task.id &&
        e.status === "completed",
    ),
  );
});

test("finished subagent shell completion falls back to parent onComplete", async () => {
  const tasks = new BackgroundTaskManager();
  const globalSeen: string[] = [];
  tasks.setOnComplete((t) => globalSeen.push(t.id));
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "c1",
          name: "bash",
          arguments: {
            command: `node -e "setTimeout(()=>console.log('after-child'), 250)"`,
          },
        },
      ],
    },
    { text: "child final" },
  ]);
  const child = new AgentRuntime({
    provider,
    workspace: process.cwd(),
    tools: [bashTool],
    backgroundTasks: null,
    foregroundShellHost: tasks,
  });
  const session = new InMemorySession("s-bg-child-gone", process.cwd());
  const turn = child.runAgentTurn("run", session, new AbortController().signal);
  let count = 0;
  const deadline = Date.now() + 3000;
  while (count === 0 && Date.now() < deadline) {
    count = tasks.handoffForegroundShells().backgrounded;
    if (count === 0) await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(count, 1);
  assert.equal(await turn, "child final");
  const task = tasks.list().find((t) => t.command.includes("after-child"));
  assert.ok(task);
  const done = await tasks.wait(task.id, 5000);
  assert.equal(done?.status, "completed");
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(
    globalSeen.includes(task.id),
    "late subagent shell completion falls back to the parent callback",
  );
});
