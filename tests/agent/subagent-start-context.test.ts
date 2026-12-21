// Runtime seams the subagent coordinator relies on: per-call start context
// capture, explicit endTurn, and a child runtime with no background manager.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { bashTool, taskTool } from "../../dist/tools/index.js";
import type { Tool } from "../../dist/tools/types.js";

const signal = new AbortController().signal;

test("a subagent start context is captured at call time and not retargeted", async () => {
  const mgr = new BackgroundTaskManager();
  const oldProvider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "delegate",
          name: "task",
          arguments: {
            action: "start",
            kind: "subagent",
            params: { prompt: "x" },
          },
        },
      ],
    },
    { text: "finished" },
  ]);
  let captured: Record<string, unknown> | undefined;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  mgr.registerProducer(
    "subagent",
    async (_params, _cancel, _fields, context) => {
      captured = context;
      await gate;
      return "ok";
    },
  );
  const runtime = new AgentRuntime({
    provider: oldProvider,
    model: "old-model",
    workspace: process.cwd(),
    backgroundTasks: mgr,
    tools: [taskTool],
    codeMode: { enabled: false },
    subagentStartContext: (info) => ({ ...info }),
  });
  const session = new InMemorySession("parent", process.cwd(), "fake");

  await runtime.runAgentTurn("delegate", session, signal);
  assert.ok(captured);
  assert.equal(captured.model, "old-model");
  assert.equal((captured.session as { id?: string }).id, "parent");
  assert.equal(typeof captured.taskId, "string");

  runtime.switchModel(new FakeProvider([]), "new-model");
  release();
  await mgr.wait(String(captured.taskId), 5000);
  assert.equal(captured.model, "old-model", "later switch did not retarget");
  assert.equal(captured.provider, oldProvider, "captured adapter");
});

test("a tool result with endTurn stops the turn before the next model call", async () => {
  const endTool: Tool = {
    definition: { name: "end_now", description: "ends", parameters: {} },
    execute: async (call) => ({
      toolCallId: call.id,
      name: "end_now",
      content: "ended",
      endTurn: true,
    }),
  };
  const provider = new FakeProvider(
    [
      {
        toolCalls: [{ id: "e1", name: "end_now", arguments: {} }],
      },
    ],
    { strict: true },
  );
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools: [endTool],
    codeMode: { enabled: false },
    backgroundTasks: null,
  });
  const session = new InMemorySession("s", process.cwd(), "fake");

  const answer = await runtime.runAgentTurn("go", session, signal);
  assert.equal(answer, "");
  assert.equal(provider.calls, 1);
});

test("a runtime with no background manager cannot start background bash", async () => {
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "b1",
          name: "bash",
          arguments: { command: "echo hi", background: true },
        },
      ],
    },
    { text: "done" },
    { text: "done again" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    model: "m",
    tools: [bashTool],
    codeMode: { enabled: false },
    backgroundTasks: null,
  });
  const session = new InMemorySession("s", process.cwd(), "fake");

  await runtime.runAgentTurn("run", session, signal);
  const toolMessage = session.messages.find(
    (message) => message.role === "tool",
  );
  assert.ok(toolMessage);
  assert.match(String(toolMessage.content), /BACKGROUND_TASKS_UNAVAILABLE/);
});
