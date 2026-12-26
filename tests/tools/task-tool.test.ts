// task tool: the model-facing control surface over BackgroundTaskManager.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bashTool, taskTool } from "../../dist/tools/index.js";
import {
  BackgroundTaskManager,
  createTaskStore,
} from "../../dist/runtime/background-tasks.js";
import { repairToolInput } from "../../dist/runtime/tool-input-repair.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../../dist/tools/types.js";

function ctx(mgr: BackgroundTaskManager | undefined): ToolContext {
  return {
    workspace: process.cwd(),
    signal: new AbortController().signal,
    backgroundTasks: mgr,
  };
}

test("background bash + task status/output flow", async () => {
  const mgr = new BackgroundTaskManager();
  const start = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: {
        command: `node -e "process.stdout.write('flow-out')"`,
        background: true,
      },
    },
    ctx(mgr),
  );
  assert.equal(start.isError, undefined);
  const parsed = JSON.parse(start.content);
  assert.equal(parsed.status, "started");
  assert.ok(parsed.task_id);

  const status = await taskTool.execute(
    {
      id: "2",
      name: "task",
      arguments: { action: "wait", id: parsed.task_id, timeoutMs: 10000 },
    },
    ctx(mgr),
  );
  const done = JSON.parse(status.content);
  assert.equal(done.status, "completed");
  assert.match(done.output, /flow-out/);
});

test("unknown task id reports TASK_NOT_FOUND", async () => {
  for (const action of ["status", "output", "wait", "cancel"] as const) {
    const r = await taskTool.execute(
      { id: "1", name: "task", arguments: { action, id: "missing" } },
      ctx(new BackgroundTaskManager()),
    );
    assert.match(r.content, /^TASK_NOT_FOUND/);
    assert.equal(r.isError, true);
  }
});

test("no manager reports BACKGROUND_TASKS_UNAVAILABLE", async () => {
  for (const args of [
    { action: "status", id: "x" },
    { action: "cancel", id: "x" },
  ] as const) {
    const r = await taskTool.execute(
      { id: "1", name: "task", arguments: args },
      ctx(undefined),
    );
    assert.equal(r.content, "BACKGROUND_TASKS_UNAVAILABLE");
    assert.equal(r.isError, true);
  }
});

test("bash background:true without a manager fails explicitly", async () => {
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: "echo hi", background: true },
    },
    ctx(undefined),
  );
  assert.equal(r.content, "BACKGROUND_TASKS_UNAVAILABLE");
  assert.equal(r.isError, true);
});

// Regression: shell is admitted in plan mode, but the background path must
// not skip the approval gate the foreground path enforces.
test("plan mode background bash requires approval and starts no job", async () => {
  const mgr = new BackgroundTaskManager();
  const approvals = {
    mode: "ask" as const,
    nonInteractive: true,
    isTrusted: () => false,
    trustSession: () => {},
  };
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: "echo hi", background: true },
    },
    { ...ctx(mgr), mode: "plan", approvals } as ToolContext,
  );
  assert.equal(r.content, "COMMAND_APPROVAL_REQUIRED");
  assert.equal(r.isError, true);

  const list = await taskTool.execute(
    { id: "2", name: "task", arguments: { action: "list" } },
    ctx(mgr),
  );
  assert.equal(list.content, "[]", "no job started");
});

test("task start launches registered subagent and image producers", async () => {
  const mgr = new BackgroundTaskManager();
  mgr.registerProducer(
    "subagent",
    async (params) => `answer:${String(params.prompt)}`,
  );
  mgr.registerProducer("image", async () => "/tmp/generated.svg");

  const sub = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: {
        action: "start",
        kind: "subagent",
        params: { prompt: "hi" },
        agent: "scout",
        description: "delegated",
      },
    },
    ctx(mgr),
  );
  const subStarted = JSON.parse(sub.content);
  assert.equal(subStarted.status, "running");
  assert.equal(mgr.get(subStarted.task_id)?.type, "subagent");
  assert.equal(mgr.get(subStarted.task_id)?.agent, "scout");
  assert.equal((await mgr.wait(subStarted.task_id, 5000))?.output, "answer:hi");

  const image = await taskTool.execute(
    {
      id: "2",
      name: "task",
      arguments: {
        action: "start",
        kind: "image",
        params: { command: "true", path: "/tmp/generated.svg" },
      },
    },
    ctx(mgr),
  );
  const imageStarted = JSON.parse(image.content);
  assert.equal(mgr.get(imageStarted.task_id)?.type, "image");
  assert.equal(
    (await mgr.wait(imageStarted.task_id, 5000))?.output,
    "/tmp/generated.svg",
  );
});

test("task start without a registered producer fails explicitly", async () => {
  const result = await taskTool.execute(
    { id: "1", name: "task", arguments: { action: "start", kind: "image" } },
    ctx(new BackgroundTaskManager()),
  );
  assert.equal(result.content, "NO_PRODUCER_FOR_image");
  assert.equal(result.isError, true);
});

// Regression: the manager throws on capacity; the tool must surface that
// as a structured COMMAND_FAILED result, not throw through execute().
test("task start beyond capacity returns COMMAND_FAILED and skips the producer", async () => {
  const mgr = new BackgroundTaskManager();
  let invoked = 0;
  mgr.registerProducer("subagent", async () => {
    invoked++;
    return new Promise<string>(() => {});
  });
  for (let i = 0; i < 10; i++) mgr.startProducedJob("subagent");
  const result = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: { action: "start", kind: "subagent", params: { prompt: "x" } },
    },
    ctx(mgr),
  );
  assert.match(result.content, /^COMMAND_FAILED: too many background tasks/);
  assert.equal(result.isError, true);
  assert.equal(invoked, 10, "producer not invoked for the rejected start");
  mgr.cancelAll();
});

// Code Mode jobs are created by execute with background:true, not by task
// start; advertising codemode here only earned a NO_PRODUCER dead end.
test("task start rejects kind codemode at the schema", async () => {
  const result = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: {
        action: "start",
        kind: "codemode",
        params: { code: "return 1" },
      },
    },
    ctx(new BackgroundTaskManager()),
  );
  assert.match(result.content, /^TOOL_ARGUMENT_INVALID/);
  assert.equal(result.isError, true);
});

// Regression: a lost (restart-stranded) job waited as success because the
// failed-status set omitted "lost".
test("task wait reports a lost job as an error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-lost-wait-"));
  try {
    const store = createTaskStore("session", dir);
    store.save({
      id: "bg-1",
      type: "codemode",
      command: "script",
      status: "running",
      output: "",
      exitCode: null,
      signal: null,
      startedAt: 1,
      truncated: false,
      recovery: { kind: "codemode", id: "bg-1", params: { code: "return 1" } },
    } as never);
    const mgr = new BackgroundTaskManager();
    mgr.setStore(store);
    const result = await taskTool.execute(
      { id: "1", name: "task", arguments: { action: "wait", id: "bg-1" } },
      ctx(mgr),
    );
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content).status, "lost");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Regression: list embedded recovery descriptors, whose params carry Code
// Mode source and supervised tokens, into every summary response.
test("task list omits recovery descriptors", async () => {
  const mgr = new BackgroundTaskManager();
  mgr.startJob({
    kind: "codemode",
    title: "script",
    recovery: {
      kind: "codemode",
      id: "pending",
      params: { code: "SECRET_SCRIPT" },
    },
    run: async () => "done",
  });
  const result = await taskTool.execute(
    { id: "1", name: "task", arguments: { action: "list" } },
    ctx(mgr),
  );
  assert.doesNotMatch(result.content, /SECRET_SCRIPT/);
  assert.doesNotMatch(result.content, /"recovery"/);
  const listed = JSON.parse(result.content);
  assert.equal(listed[0].type, "codemode");
});

test("foreground timeout moves the command to the background", async () => {
  const mgr = new BackgroundTaskManager();
  const start = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: {
        command: `node -e "setTimeout(()=>console.log('late'),150)"`,
        timeout_ms: 60,
      },
    },
    { ...ctx(mgr), maxBashTimeMs: 5000 },
  );
  const result = JSON.parse(start.content);
  assert.equal(result.status, "running");
  assert.equal(result.timed_out, true);
  assert.ok(result.task_id);
  assert.ok(result.outputPath);
  const done = await mgr.wait(result.task_id, 5000);
  assert.equal(done?.status, "completed");
  assert.match(done?.output ?? "", /late/);
});

test("truncated foreground output is saved to a file", async () => {
  const result = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: {
        command: `node -e "process.stdout.write('z'.repeat(4000))"`,
      },
    },
    { ...ctx(undefined), maxToolOutputBytes: 100 },
  );
  assert.match(result.content, /OUTPUT_TRUNCATED/);
  const path = result.content.match(/outputPath: (\S+)/)?.[1];
  assert.ok(path);
  assert.equal(readFileSync(path!, "utf8").length, 4000);
});

test("list action returns live task records", async () => {
  const mgr = new BackgroundTaskManager();
  const start = JSON.parse(
    (
      await bashTool.execute(
        {
          id: "1",
          name: "bash",
          arguments: {
            command: `node -e "setTimeout(()=>{},200)"`,
            background: true,
          },
        },
        ctx(mgr),
      )
    ).content,
  );
  const listed = await taskTool.execute(
    { id: "2", name: "task", arguments: { action: "list" } },
    ctx(mgr),
  );
  const tasks = JSON.parse(listed.content);
  assert.ok(Array.isArray(tasks));
  assert.ok(tasks.some((t: { id: string }) => t.id === start.task_id));
  mgr.cancel(start.task_id);
});

test("wait action exposes timed_out on deadline", async () => {
  const mgr = new BackgroundTaskManager();
  const start = JSON.parse(
    (
      await bashTool.execute(
        {
          id: "1",
          name: "bash",
          arguments: {
            command: `node -e "setTimeout(()=>{},300)"`,
            background: true,
          },
        },
        ctx(mgr),
      )
    ).content,
  );
  const waited = await taskTool.execute(
    {
      id: "2",
      name: "task",
      arguments: { action: "wait", id: start.task_id, timeoutMs: 20 },
    },
    ctx(mgr),
  );
  const result = JSON.parse(waited.content);
  assert.equal(result.timed_out, true);
  assert.equal(result.status, "running");
  mgr.cancel(start.task_id);
});

test("cancel action reports cancelled immediately", async () => {
  const mgr = new BackgroundTaskManager();
  const start = JSON.parse(
    (
      await bashTool.execute(
        {
          id: "1",
          name: "bash",
          arguments: {
            command: `node -e "setInterval(()=>{},50)"`,
            background: true,
          },
        },
        ctx(mgr),
      )
    ).content,
  );
  const cancelled = await taskTool.execute(
    {
      id: "2",
      name: "task",
      arguments: { action: "cancel", id: start.task_id },
    },
    ctx(mgr),
  );
  assert.equal(JSON.parse(cancelled.content).status, "cancelled");
});

// Regression (C-03): direct execute() in plan mode must not launch producers.
test("plan mode blocks task start/cancel at the tool boundary", async () => {
  const mgr = new BackgroundTaskManager();
  let started = false;
  mgr.registerProducer("image", async () => {
    started = true;
    return "made";
  });
  const planCtx: ToolContext = { ...ctx(mgr), mode: "plan" };
  const start = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: {
        action: "start",
        kind: "image",
        params: { command: "true" },
      },
    },
    planCtx,
  );
  assert.equal(start.isError, true);
  assert.match(start.content, /Plan mode is active/);
  assert.equal(started, false);
  const list = await taskTool.execute(
    { id: "2", name: "task", arguments: { action: "list" } },
    planCtx,
  );
  assert.equal(list.isError, undefined);
});

// Regression (C-04): nonexistent background cwd is a tool error, not a crash.
test("background bash with a nonexistent cwd fails without starting a task", async () => {
  const mgr = new BackgroundTaskManager();
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: "echo hi", background: true, cwd: "no/such/dir" },
    },
    ctx(mgr),
  );
  assert.equal(r.isError, true);
  assert.match(r.content, /working directory does not exist/);
  assert.equal(mgr.list().length, 0);
});

test("invalid action enum is rejected", async () => {
  const r = await taskTool.execute(
    { id: "1", name: "task", arguments: { action: "kill", id: "x" } },
    ctx(new BackgroundTaskManager()),
  );
  assert.match(r.content, /TOOL_ARGUMENT_INVALID/);
  assert.equal(r.isError, true);
});

test("apply and discard route through the registered subagent control", async () => {
  const mgr = new BackgroundTaskManager();
  const job = mgr.startJob({
    kind: "subagent",
    run: async () => "done",
  });
  await mgr.wait(job.id, 5000);
  const seen: string[] = [];
  mgr.registerControl("subagent", {
    apply: async (id) => {
      seen.push("apply:" + id);
      return { id, worktree: "applied" };
    },
    discard: async (id) => {
      seen.push("discard:" + id);
      return { id, worktree: "discarded" };
    },
  });

  const applied = await taskTool.execute(
    { id: "1", name: "task", arguments: { action: "apply", id: job.id } },
    ctx(mgr),
  );
  assert.equal(applied.isError, undefined);
  assert.deepEqual(JSON.parse(applied.content), {
    id: job.id,
    worktree: "applied",
  });

  const discarded = await taskTool.execute(
    { id: "2", name: "task", arguments: { action: "discard", id: job.id } },
    ctx(mgr),
  );
  assert.deepEqual(JSON.parse(discarded.content), {
    id: job.id,
    worktree: "discarded",
  });
  assert.deepEqual(seen, ["apply:" + job.id, "discard:" + job.id]);
});

test("apply without a control or a known task fails explicitly", async () => {
  const mgr = new BackgroundTaskManager();
  const job = mgr.startJob({ kind: "subagent", run: async () => "done" });
  await mgr.wait(job.id, 5000);

  const noControl = await taskTool.execute(
    { id: "1", name: "task", arguments: { action: "apply", id: job.id } },
    ctx(mgr),
  );
  assert.equal(noControl.content, "JOB_CONTROL_UNAVAILABLE");
  assert.equal(noControl.isError, true);

  mgr.registerControl("subagent", { apply: async () => ({}) });
  const missing = await taskTool.execute(
    { id: "2", name: "task", arguments: { action: "apply", id: "bg-99" } },
    ctx(mgr),
  );
  assert.match(missing.content, /^TASK_NOT_FOUND/);
  assert.equal(missing.isError, true);
});

test("apply surfaces the worktree typed error instead of COMMAND_FAILED", async () => {
  const mgr = new BackgroundTaskManager();
  const job = mgr.startJob({ kind: "subagent", run: async () => "done" });
  await mgr.wait(job.id, 5000);
  mgr.registerControl("subagent", {
    apply: async () => {
      throw Object.assign(new Error("Task has no pending worktree"), {
        code: "WORKTREE_NOT_PENDING",
      });
    },
  });
  const result = await taskTool.execute(
    { id: "1", name: "task", arguments: { action: "apply", id: job.id } },
    ctx(mgr),
  );
  assert.equal(
    result.content,
    "WORKTREE_NOT_PENDING: Task has no pending worktree",
  );
  assert.equal(result.isError, true);
});

test("plan mode blocks apply and discard", async () => {
  const mgr = new BackgroundTaskManager();
  const job = mgr.startJob({ kind: "subagent", run: async () => "done" });
  await mgr.wait(job.id, 5000);
  let called = 0;
  mgr.registerControl("subagent", {
    apply: async () => {
      called++;
      return {};
    },
    discard: async () => {
      called++;
      return {};
    },
  });
  const planCtx: ToolContext = { ...ctx(mgr), mode: "plan" };
  for (const action of ["apply", "discard"] as const) {
    const result = await taskTool.execute(
      { id: "1", name: "task", arguments: { action, id: job.id } },
      planCtx,
    );
    assert.equal(result.isError, true);
    assert.match(result.content, /Plan mode is active/);
  }
  assert.equal(called, 0);
});

test("kind-specific fields are rejected instead of ignored", async () => {
  const mgr = new BackgroundTaskManager();
  mgr.registerProducer("image", async () => "made");
  const withAgent = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: {
        action: "start",
        kind: "image",
        params: { command: "true" },
        agent: "worker",
      },
    },
    ctx(mgr),
  );
  assert.match(
    withAgent.content,
    /^TOOL_ARGUMENT_INVALID: "agent" is not consumed/,
  );

  const withExtra = await taskTool.execute(
    {
      id: "2",
      name: "task",
      arguments: {
        action: "start",
        kind: "image",
        params: { command: "true", prompt: "x" },
      },
    },
    ctx(mgr),
  );
  assert.match(
    withExtra.content,
    /^TOOL_ARGUMENT_INVALID: kind "image" does not consume/,
  );
  assert.deepEqual(mgr.list(), []);
});

test("a preflight rejection keeps its typed code and creates no job", async () => {
  const mgr = new BackgroundTaskManager();
  let produced = 0;
  mgr.registerProducer(
    "subagent",
    async () => {
      produced++;
      return "done";
    },
    async () => {
      throw Object.assign(new Error('agent "ghost" was not found'), {
        code: "AGENT_NOT_FOUND",
      });
    },
  );
  const result = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: {
        action: "start",
        kind: "subagent",
        params: { prompt: "x", agent: "ghost" },
      },
    },
    ctx(mgr),
  );
  assert.equal(result.content, 'AGENT_NOT_FOUND: agent "ghost" was not found');
  assert.equal(result.isError, true);
  assert.equal(produced, 0);
  assert.deepEqual(mgr.list(), []);
});

test("status and wait expose the subagent envelope", async () => {
  const mgr = new BackgroundTaskManager();
  const job = mgr.startJob({ kind: "subagent", run: async () => "done" });
  await mgr.wait(job.id, 5000);
  mgr.patchTask(job.id, {
    envelope: {
      taskId: job.id,
      status: "completed",
      agent: "worker",
      model: "m",
      isolation: "readonly",
      summary: "s",
      verified: false,
      checks: [],
      evidence: { commands: [], changedFiles: [] },
      usage: { input: 0, output: 0, total: 0 },
    },
  });
  const status = await taskTool.execute(
    { id: "1", name: "task", arguments: { action: "status", id: job.id } },
    ctx(mgr),
  );
  assert.equal(JSON.parse(status.content).envelope.agent, "worker");
  const waited = await taskTool.execute(
    {
      id: "2",
      name: "task",
      arguments: { action: "wait", id: job.id, timeoutMs: 1000 },
    },
    ctx(mgr),
  );
  assert.equal(JSON.parse(waited.content).envelope.summary, "s");
});

test("task start forwards a positive timeoutMs and reports it", async () => {
  const mgr = new BackgroundTaskManager({ jobTimeoutMs: 600_000 });
  mgr.registerProducer("subagent", () => new Promise<string>(() => {}));
  const result = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: {
        action: "start",
        kind: "subagent",
        params: { prompt: "x" },
        timeoutMs: 120,
      },
    },
    ctx(mgr),
  );
  const started = JSON.parse(result.content);
  assert.equal(started.timeoutMs, 120);
  assert.equal(mgr.get(started.task_id)?.timeoutMs, 120);
  mgr.cancelAll();
});

test("task start accepts timeoutMs null to disable the job timer", async () => {
  const mgr = new BackgroundTaskManager({ jobTimeoutMs: 30 });
  mgr.registerProducer("subagent", async () => {
    await new Promise((r) => setTimeout(r, 80));
    return "done";
  });
  const started = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: {
        action: "start",
        kind: "subagent",
        params: { prompt: "x" },
        timeoutMs: null,
      },
    },
    ctx(mgr),
  );
  const parsed = JSON.parse(started.content);
  assert.equal(parsed.timeoutMs, null);
  await mgr.wait(parsed.task_id, 2000);
  assert.equal(mgr.get(parsed.task_id)?.status, "completed");
});

test("task wait rejects a null timeoutMs", async () => {
  const mgr = new BackgroundTaskManager();
  const job = mgr.startJob({ kind: "subagent", run: async () => "done" });
  const result = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: {
        action: "wait",
        id: job.id,
        timeoutMs: null,
      },
    },
    ctx(mgr),
  );
  assert.match(result.content, /^TOOL_ARGUMENT_INVALID/);
  assert.equal(result.isError, true);
});

test("task start JSON schema keeps an explicit null timeoutMs", () => {
  const repaired = repairToolInput(
    {
      action: "start",
      kind: "subagent",
      params: { prompt: "x" },
      timeoutMs: null,
    },
    taskTool.definition.parameters,
  ) as Record<string, unknown>;
  assert.equal(repaired.timeoutMs, null);
});

test("followup requires prompt, forwards overrides, and is blocked in plan mode", async () => {
  const mgr = new BackgroundTaskManager();
  const calls: Array<{ id: string; input: unknown }> = [];
  mgr.registerControl("subagent", {
    followup: async (id, input) => {
      calls.push({ id, input });
      return {
        task_id: id,
        child_session_id: "child-1",
        status: "queued",
        round: 1,
      };
    },
  });
  const missing = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: { action: "followup", id: "bg-1" },
    },
    ctx(mgr),
  );
  assert.match(missing.content, /^TOOL_ARGUMENT_INVALID/);
  assert.equal(missing.isError, true);
  const empty = await taskTool.execute(
    {
      id: "2",
      name: "task",
      arguments: { action: "followup", id: "bg-1", prompt: "   " },
    },
    ctx(mgr),
  );
  assert.match(empty.content, /^TOOL_ARGUMENT_INVALID/);
  const plan = await taskTool.execute(
    {
      id: "3",
      name: "task",
      arguments: { action: "followup", id: "bg-1", prompt: "hi" },
    },
    { ...ctx(mgr), mode: "plan" },
  );
  assert.equal(plan.isError, true);
  assert.equal(calls.length, 0);

  const ok = await taskTool.execute(
    {
      id: "4",
      name: "task",
      arguments: {
        action: "followup",
        id: "child-1",
        prompt: "hi",
        agent: "scout",
        model: "cheap",
      },
    },
    ctx(mgr),
  );
  assert.equal(ok.isError, undefined);
  assert.deepEqual(JSON.parse(ok.content), {
    task_id: "child-1",
    child_session_id: "child-1",
    status: "queued",
    round: 1,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, "child-1");
  assert.deepEqual(calls[0].input, {
    prompt: "hi",
    agent: "scout",
    model: "cheap",
  });
});

test("followup surfaces typed control errors and missing control", async () => {
  const mgr = new BackgroundTaskManager();
  const noControl = await taskTool.execute(
    {
      id: "1",
      name: "task",
      arguments: { action: "followup", id: "bg-1", prompt: "hi" },
    },
    ctx(mgr),
  );
  assert.equal(noControl.content, "JOB_CONTROL_UNAVAILABLE");
  assert.equal(noControl.isError, true);

  mgr.registerControl("subagent", {
    followup: async () => {
      throw Object.assign(
        new Error('No subagent task "bg-9". Subagent task ids: bg-1'),
        {
          code: "TASK_NOT_FOUND",
        },
      );
    },
  });
  const missing = await taskTool.execute(
    {
      id: "2",
      name: "task",
      arguments: { action: "followup", id: "bg-9", prompt: "hi" },
    },
    ctx(mgr),
  );
  assert.match(missing.content, /^TASK_NOT_FOUND: .*bg-1/);
  assert.equal(missing.isError, true);
});
