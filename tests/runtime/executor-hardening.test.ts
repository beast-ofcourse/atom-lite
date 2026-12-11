// Hardening: persona permission failures are per-call results, approval
// prompts honor abort + timeout, task snapshots stay slim, failed tasks
// are flagged. Uses fake tools; no filesystem or model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolExecutor } from "../../dist/runtime/tool-executor.js";
import {
  checkApproval,
  type ApprovalContext,
} from "../../dist/runtime/approvals.js";
import { taskTool } from "../../dist/tools/index.js";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";
import type { Tool, ToolContext, ToolResult } from "../../dist/tools/types.js";
import type { ToolCall } from "../../dist/types.js";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readOnlyTool(name: string): Tool {
  return {
    definition: { name, description: name, parameters: {} },
    annotations: { readOnlyHint: true },
    async execute(call: ToolCall): Promise<ToolResult> {
      return { toolCallId: call.id, name, content: "ok" };
    },
  };
}

function call(name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id: `call-${name}-${Math.random()}`, name, arguments: args };
}

function approvals(overrides: Partial<ApprovalContext> = {}): ApprovalContext {
  return {
    mode: "ask",
    handler: async () => "approve",
    isTrusted: () => false,
    trustSession: () => {},
    nonInteractive: false,
    ...overrides,
  };
}

function runCtx(
  toolMap: Map<string, Tool>,
  overrides: Partial<ToolContext> = {},
): ToolContext & { toolMap: Map<string, Tool> } {
  return {
    workspace: "/tmp/atom-lite-executor-hardening",
    signal: new AbortController().signal,
    mode: "yolo",
    toolMap,
    ...overrides,
  };
}

test("persona ask handler that throws becomes COMMAND_FAILED, batch not killed", async () => {
  const toolMap = new Map<string, Tool>([["read", readOnlyTool("read")]]);
  const results = await new ToolExecutor().run(
    [call("read", { path: "a.txt" }), call("read", { path: "b.txt" })],
    runCtx(toolMap, {
      agentPermissions: { read: { "*": "ask" } },
      approvals: approvals({
        handler: async () => {
          throw new Error("approval exploded");
        },
      }),
    }),
    new AbortController().signal,
  );
  assert.equal(results.length, 2);
  for (const r of results) {
    assert.equal(r.isError, true);
    assert.match(r.content, /^COMMAND_FAILED: /);
    assert.match(r.content, /approval exploded/);
  }
});

test("approval prompt resolves denied when the abort signal fires", async () => {
  const toolMap = new Map<string, Tool>([["read", readOnlyTool("read")]]);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const started = Date.now();
  const results = await Promise.race([
    new ToolExecutor().run(
      [call("read", { path: "a.txt" })],
      runCtx(toolMap, {
        agentPermissions: { read: { "*": "ask" } },
        approvals: approvals({
          handler: () => new Promise(() => {}),
        }),
      }),
      controller.signal,
    ),
    delay(1000).then(() => {
      throw new Error("executor did not settle after abort");
    }),
  ]);
  assert.ok(Date.now() - started < 1000);
  assert.equal(results[0].isError, true);
  assert.match(results[0].content, /PERSONA_PERMISSION_REQUIRED/);
});

test("checkApproval resolves denied after timeoutMs when handler never settles", async () => {
  const ctx = approvals({ handler: () => new Promise(() => {}) });
  const started = Date.now();
  const d = await checkApproval(ctx, {
    command: "ls",
    cwd: "/",
    timeoutMs: 30,
    sandboxed: false,
  });
  assert.ok(Date.now() - started < 1000);
  assert.equal(d.allowed, false);
  assert.equal(d.trusted, false);
});

test("checkApproval without timeoutMs or signal still awaits handler", async () => {
  let release!: (d: "approve") => void;
  const ctx = approvals({
    handler: () => new Promise<"approve">((resolve) => (release = resolve)),
  });
  const pending = checkApproval(ctx, {
    command: "ls",
    cwd: "/",
    timeoutMs: 0,
    sandboxed: false,
  });
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await delay(30);
  assert.equal(settled, false);
  release("approve");
  const d = await pending;
  assert.equal(d.allowed, true);
});

test("checkApproval abort resolves denied, not rejected", async () => {
  const controller = new AbortController();
  const ctx = approvals({ handler: () => new Promise(() => {}) });
  const pending = checkApproval(
    ctx,
    { command: "ls", cwd: "/", timeoutMs: 0, sandboxed: false },
    controller.signal,
  );
  controller.abort();
  const d = await pending;
  assert.deepEqual(d, { allowed: false, trusted: false });
});

// task tool: slim list snapshots + failed status propagation.
function taskCtx(mgr: BackgroundTaskManager): ToolContext {
  return {
    workspace: process.cwd(),
    signal: new AbortController().signal,
    backgroundTasks: mgr,
  };
}

test("task list strips output; wait flags failed jobs", async () => {
  const mgr = new BackgroundTaskManager();
  const longOutput = "x".repeat(5000);
  const ok = mgr.startJob({
    kind: "subagent",
    run: async () => longOutput,
    title: "big",
  });
  const failed = mgr.startJob({
    kind: "subagent",
    run: async () => {
      throw new Error("boom");
    },
    title: "fails",
  });
  await mgr.waitDetailed(ok.id, 5000);
  await mgr.waitDetailed(failed.id, 5000);

  const listResult = await taskTool.execute(
    { id: "1", name: "task", arguments: { action: "list" } },
    taskCtx(mgr),
  );
  assert.equal(listResult.isError, undefined);
  const entries = JSON.parse(listResult.content) as Record<string, unknown>[];
  assert.ok(entries.length >= 2);
  for (const entry of entries) assert.ok(!("output" in entry));
  assert.ok(!listResult.content.includes(longOutput.slice(0, 100)));

  const waitResult = await taskTool.execute(
    {
      id: "2",
      name: "task",
      arguments: { action: "wait", id: failed.id, timeoutMs: 5000 },
    },
    taskCtx(mgr),
  );
  assert.equal(waitResult.isError, true);
  const waited = JSON.parse(waitResult.content);
  assert.equal(waited.status, "failed");
});

test("task wait marks cancelled jobs as errors", async () => {
  const mgr = new BackgroundTaskManager();
  const job = mgr.startJob({
    kind: "subagent",
    run: () => new Promise(() => {}),
    title: "stuck",
  });
  mgr.cancel(job.id);
  const r = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: { action: "wait", id: job.id, timeoutMs: 5000 },
    },
    taskCtx(mgr),
  );
  assert.equal(r.isError, true);
  assert.equal(JSON.parse(r.content).status, "cancelled");
});

test("task wait leaves completed jobs success-shaped", async () => {
  const mgr = new BackgroundTaskManager();
  const job = mgr.startJob({
    kind: "subagent",
    run: async () => "done",
    title: "ok",
  });
  await mgr.waitDetailed(job.id, 5000);
  const r = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: { action: "wait", id: job.id, timeoutMs: 5000 },
    },
    taskCtx(mgr),
  );
  assert.equal(r.isError, undefined);
  assert.equal(JSON.parse(r.content).status, "completed");
});
