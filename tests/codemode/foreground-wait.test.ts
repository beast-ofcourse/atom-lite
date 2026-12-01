import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";
import type { Tool } from "../../dist/tools/types.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(code: string, extra: Record<string, unknown> = {}, tool?: Tool) {
  const dir = mkdtempSync(join(tmpdir(), "cm-wait-"));
  const btm = new BackgroundTaskManager();
  const provider = new FakeProvider([
    {
      toolCalls: [{ id: "e1", name: "execute", arguments: { code, ...extra } }],
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: tool ? [tool] : [],
    backgroundTasks: btm,
  });
  const session = new InMemorySession("s1", dir);
  return { dir, btm, runtime, session };
}

const slowTool: Tool = {
  definition: {
    name: "slow",
    description: "slow",
    parameters: { type: "object", properties: {} },
  },
  async execute(call) {
    await sleep(100);
    return { toolCallId: call.id, name: "slow", content: "slow-done" };
  },
};

test("script longer than wait returns task id; job completes with same text", async () => {
  const { btm, runtime, session } = setup(
    "const r = await tools.slow({}); return r;",
    { timeout: 10 },
    slowTool,
  );
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  const execMsg = session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  )!;
  assert.equal(execMsg.isError, undefined);
  const parsed = JSON.parse(execMsg.content) as {
    task_id: string;
    status: string;
  };
  assert.equal(parsed.status, "running");
  assert.ok(parsed.task_id);

  const task = await btm.wait(parsed.task_id, 2000);
  assert.equal(task!.status, "completed");
  assert.equal(task!.output, JSON.stringify("slow-done"), task!.output);
});

test("single inner tool call longer than wait is not interrupted", async () => {
  let innerCompleted = false;
  const tool: Tool = {
    ...slowTool,
    async execute(call) {
      await sleep(100);
      innerCompleted = true;
      return { toolCallId: call.id, name: "slow", content: "slow-done" };
    },
  };
  const { btm, runtime, session } = setup(
    "const r = await tools.slow({}); return r;",
    { timeout: 10 },
    tool,
  );
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  const execMsg = session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  )!;
  const parsed = JSON.parse(execMsg.content) as { task_id: string };
  const task = await btm.wait(parsed.task_id, 2000);
  assert.equal(task!.status, "completed", task!.error ?? "");
  assert.equal(innerCompleted, true, "inner tool ran to completion");
  assert.equal(task!.output, JSON.stringify("slow-done"));
});

test("background:true returns task id without waiting", async () => {
  const { btm, runtime, session } = setup(
    "const r = await tools.slow({}); return r;",
    { background: true },
    slowTool,
  );
  const started = Date.now();
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  assert.ok(Date.now() - started < 80, "did not wait for slow inner tool");
  const execMsg = session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  )!;
  const parsed = JSON.parse(execMsg.content) as { task_id: string };
  assert.ok(parsed.task_id);
  const task = await btm.wait(parsed.task_id, 2000);
  assert.equal(task!.output, JSON.stringify("slow-done"));
});

test("per-call timeout overrides configured foreground wait", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-wait-"));
  const btm = new BackgroundTaskManager();
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "e1",
          name: "execute",
          arguments: {
            code: "const r = await tools.slow({}); return r;",
            timeout: 10,
          },
        },
      ],
    },
    { text: "done" },
  ]);
  // configured wait is huge; per-call override of 10ms wins.
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [slowTool],
    backgroundTasks: btm,
    codeMode: { timeoutMs: 100000 },
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  const execMsg = session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  )!;
  const parsed = JSON.parse(execMsg.content) as { status?: string };
  assert.equal(parsed.status, "running", "detached on per-call override");
});

test("cancelling turn while waiting cancels script; detached job not cancelled", async () => {
  // waiting case
  {
    const { btm, runtime, session } = setup(
      "const r = await tools.slow({}); return r;",
      { timeout: 100000 },
      slowTool,
    );
    const controller = new AbortController();
    const p = runtime.runAgentTurn("go", session, controller.signal);
    await sleep(20);
    controller.abort();
    await p.catch(() => {});
    const codemodeJobs = btm.list().filter((t) => t.type === "codemode");
    assert.equal(codemodeJobs.length, 1);
    assert.equal(codemodeJobs[0].status, "cancelled");
  }
  // detached case
  {
    const { btm, runtime, session } = setup(
      "const r = await tools.slow({}); return r;",
      { timeout: 1 },
      slowTool,
    );
    const controller = new AbortController();
    await runtime.runAgentTurn("go", session, controller.signal);
    const execMsg = session.messages.find(
      (m) => m.role === "tool" && m.name === "execute",
    )!;
    const parsed = JSON.parse(execMsg.content) as { task_id: string };
    controller.abort(); // turn cancelled after detach
    const task = await btm.wait(parsed.task_id, 2000);
    assert.equal(task!.status, "completed", "detached job not cancelled");
  }
});
