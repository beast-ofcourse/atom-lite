import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  LSP_DIAGNOSTICS_TOTAL_BUDGET_MS,
  executeToolBatchPipeline,
  type ToolBatchRequest,
  type ToolProgressEvent,
} from "../../dist/agent/tool-pipeline.js";
import { ToolExecutor } from "../../dist/runtime/tool-executor.js";
import { LockManager, executeToolBatch } from "../../dist/runtime/scheduler.js";
import type { AtomEvent } from "../../dist/extensions/types.js";
import type { Tool, ToolContext, ToolResult } from "../../dist/tools/types.js";
import type { ToolCall } from "../../dist/types.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTool(
  name: string,
  opts: {
    annotations?: Record<string, unknown>;
    execute?: (
      call: ToolCall,
      ctx: ToolContext,
    ) => Promise<ToolResult> | ToolResult;
  } = {},
): Tool {
  return {
    definition: { name, description: name, parameters: {} },
    annotations: opts.annotations,
    execute: async (call, ctx) =>
      opts.execute
        ? opts.execute(call, ctx)
        : {
            toolCallId: call.id,
            name: call.name,
            content: `${name} ok`,
          },
  };
}

function makeToolContext(
  workspace: string,
  signal: AbortSignal,
  overrides: Partial<ToolContext> = {},
): ToolContext {
  return {
    workspace,
    signal,
    mode: "yolo",
    ...overrides,
  };
}

function makePipelineReq(
  overrides: Partial<ToolBatchRequest> & {
    toolCalls: ToolCall[];
    toolMap: Map<string, Tool>;
  },
): ToolBatchRequest {
  const signal = overrides.signal ?? new AbortController().signal;
  const workspace = overrides.workspace ?? "/tmp/atom-tool-pipeline-test";
  return {
    step: 1,
    workspace,
    toolContext: makeToolContext(workspace, signal),
    maxParallelToolCalls: 4,
    maxToolOutputBytes: 10000,
    signal,
    lockManager: new LockManager(),
    bashConcurrency: "parallel",
    truncateOutput: (content, limit) =>
      content.length > limit
        ? `${content.slice(0, limit)}[truncated]`
        : content,
    touchFile: async () => {},
    getDiagnostics: async () => new Map(),
    ...overrides,
  };
}

test("ToolExecutor fires onToolStart and onToolComplete progressively as each tool starts and finishes", async () => {
  const slowGate = deferred<void>();
  const fastDone = deferred<void>();
  const timeline: string[] = [];
  const completed: Array<{
    callId: string;
    index: number;
    result: ToolResult;
    durationMs: number;
  }> = [];

  const toolMap = new Map<string, Tool>([
    [
      "slow",
      makeTool("slow", {
        annotations: { readOnlyHint: true },
        execute: async (call) => {
          timeline.push(`exec:${call.id}`);
          await slowGate.promise;
          return { toolCallId: call.id, name: "slow", content: "slow done" };
        },
      }),
    ],
    [
      "fast",
      makeTool("fast", {
        annotations: { readOnlyHint: true },
        execute: async (call) => {
          timeline.push(`exec:${call.id}`);
          await new Promise((r) => setTimeout(r, 10));
          return { toolCallId: call.id, name: "fast", content: "fast done" };
        },
      }),
    ],
  ]);

  const calls: ToolCall[] = [
    { id: "c-slow", name: "slow", arguments: { path: "a.txt" } },
    { id: "c-fast", name: "fast", arguments: { path: "b.txt" } },
  ];
  const signal = new AbortController().signal;

  const runPromise = new ToolExecutor({ maxParallelToolCalls: 4 }).run(
    calls,
    {
      ...makeToolContext("/tmp/ws", signal),
      toolMap,
      onToolStart: (call, index) => {
        timeline.push(`start:${call.id}:${index}`);
      },
      onToolComplete: (call, result, index, durationMs) => {
        timeline.push(`complete:${call.id}:${index}`);
        completed.push({ callId: call.id, index, result, durationMs });
        if (call.id === "c-fast") fastDone.resolve();
      },
    },
    signal,
  );

  // Fast tool completes BEFORE slow tool is released.
  await fastDone.promise;
  assert.equal(completed.length, 1);
  assert.equal(completed[0].callId, "c-fast");
  assert.equal(completed[0].index, 1);
  assert.ok(completed[0].durationMs >= 0);

  slowGate.resolve();
  const results = await runPromise;

  assert.equal(results.length, 2);
  assert.equal(completed.length, 2);
  assert.equal(completed[1].callId, "c-slow");
  assert.equal(completed[1].index, 0);
  // Exact result objects stored in results[i] are passed to onToolComplete.
  assert.strictEqual(completed[0].result, results[1]);
  assert.strictEqual(completed[1].result, results[0]);
  // start fired before exec for each tool; fast completed before slow completed.
  assert.ok(
    timeline.indexOf("start:c-slow:0") < timeline.indexOf("exec:c-slow"),
  );
  assert.ok(
    timeline.indexOf("start:c-fast:1") < timeline.indexOf("exec:c-fast"),
  );
  assert.ok(
    timeline.indexOf("complete:c-fast:1") <
      timeline.indexOf("complete:c-slow:0"),
  );
});

test("ToolExecutor fires onToolComplete for blocked, cancelled, missing, and errored calls and swallows callback errors", async () => {
  const started: string[] = [];
  const completed: Array<{
    id: string;
    index: number;
    isError?: boolean;
    content: string;
    durationMs: number;
  }> = [];

  const toolMap = new Map<string, Tool>([
    ["write", makeTool("write")],
    [
      "boom",
      makeTool("boom", {
        annotations: { readOnlyHint: true },
        execute: async () => {
          throw new Error("kaboom");
        },
      }),
    ],
    [
      "ok",
      makeTool("ok", {
        annotations: { readOnlyHint: true },
      }),
    ],
  ]);

  const calls: ToolCall[] = [
    { id: "c-disabled", name: "ok", arguments: {} },
    { id: "c-plan", name: "write", arguments: { path: "a.txt" } },
    { id: "c-boom", name: "boom", arguments: {} },
  ];
  const signal = new AbortController().signal;

  const results = await executeToolBatch(
    calls,
    toolMap,
    makeToolContext("/tmp/ws", signal, {
      mode: "plan",
      isToolDisabled: (name) => name === "ok",
    }),
    4,
    signal,
    new LockManager(),
    "parallel",
    {
      onToolStart: (call) => {
        started.push(call.id);
        throw new Error("onToolStart boom");
      },
      onToolComplete: (call, result, index, durationMs) => {
        completed.push({
          id: call.id,
          index,
          isError: result.isError,
          content: result.content,
          durationMs,
        });
        throw new Error("onToolComplete boom");
      },
    },
  );

  assert.equal(results.length, 3);
  // Only c-boom actually entered tool.execute.
  assert.deepEqual(started, ["c-boom"]);
  // Every single call reported completion despite throwing callbacks.
  assert.equal(completed.length, 3);
  const byId = new Map(completed.map((c) => [c.id, c]));
  assert.equal(byId.get("c-disabled")?.isError, true);
  assert.equal(byId.get("c-disabled")?.durationMs, 0);
  assert.equal(byId.get("c-plan")?.isError, true);
  assert.match(byId.get("c-boom")?.content ?? "", /COMMAND_FAILED: kaboom/);

  // Yolo mode: TOOL_NOT_FOUND and persona permission deny both fire onToolComplete without onToolStart.
  const yoloStarted: string[] = [];
  const yoloCompleted: Array<{
    id: string;
    content: string;
    durationMs: number;
  }> = [];
  const yoloResults = await executeToolBatch(
    [
      { id: "c-missing", name: "nope", arguments: {} },
      { id: "c-perm", name: "write", arguments: { path: "secret.txt" } },
    ],
    toolMap,
    makeToolContext("/tmp/ws", signal, {
      mode: "yolo",
      agentPermissions: { write: { "*": "deny" } },
    }),
    4,
    signal,
    new LockManager(),
    "parallel",
    {
      onToolStart: (call) => yoloStarted.push(call.id),
      onToolComplete: (call, result, _index, durationMs) =>
        yoloCompleted.push({
          id: call.id,
          content: result.content,
          durationMs,
        }),
    },
  );
  assert.deepEqual(yoloStarted, []);
  assert.equal(yoloResults[0].content, "TOOL_NOT_FOUND: nope");
  assert.match(yoloResults[1].content, /^PERSONA_PERMISSION_DENIED: write/);
  assert.equal(yoloCompleted.length, 2);
  assert.equal(yoloCompleted[0].durationMs, 0);
  assert.equal(yoloCompleted[1].durationMs, 0);

  // Aborted signal also fires onToolComplete with USER_CANCELLED.
  const abortController = new AbortController();
  abortController.abort();
  const cancelledCompletions: ToolResult[] = [];
  const cancelledResults = await executeToolBatch(
    [{ id: "c-cancel", name: "ok", arguments: {} }],
    toolMap,
    makeToolContext("/tmp/ws", abortController.signal),
    4,
    abortController.signal,
    undefined,
    "parallel",
    {
      onToolComplete: (_call, result) => {
        cancelledCompletions.push(result);
      },
    },
  );
  assert.equal(cancelledResults[0].content, "USER_CANCELLED");
  assert.equal(cancelledCompletions.length, 1);
  assert.strictEqual(cancelledCompletions[0], cancelledResults[0]);
});

test("executeToolBatchPipeline handles extension tool_call mutation, blocking, and terminate", async () => {
  const executedCalls: ToolCall[] = [];
  const extensionEvents: Array<{ event: AtomEvent; payload: any }> = [];
  const progress: ToolProgressEvent[] = [];
  const toolRuns: Array<{
    name: string;
    isError?: boolean;
    durationMs?: number;
  }> = [];
  const changedPaths: string[] = [];
  const bashCommands: string[] = [];
  const touchedPaths: string[] = [];
  const diagPaths: string[] = [];

  const toolMap = new Map<string, Tool>([
    [
      "write",
      makeTool("write", {
        execute: async (call) => {
          executedCalls.push({ ...call, arguments: { ...call.arguments } });
          return {
            toolCallId: call.id,
            name: "write",
            content: `wrote ${String(call.arguments.path)}:${String(call.arguments.content)}`,
          };
        },
      }),
    ],
    [
      "bash",
      makeTool("bash", {
        execute: async (call) => {
          executedCalls.push({ ...call, arguments: { ...call.arguments } });
          return {
            toolCallId: call.id,
            name: "bash",
            content: `ran ${String(call.arguments.command)}`,
          };
        },
      }),
    ],
  ]);

  const calls: ToolCall[] = [
    { id: "c1", name: "write", arguments: { path: "orig.ts", content: "v1" } },
    {
      id: "c2",
      name: "write",
      arguments: { path: "blocked.ts", content: "secret" },
    },
    { id: "c3", name: "bash", arguments: { command: "echo hi" } },
  ];

  const dispatchExtension = async (event: AtomEvent, payload: any) => {
    extensionEvents.push({ event, payload: structuredClone(payload) });
    if (event === "tool_call") {
      if (payload.toolCallId === "c1") {
        // In-place input mutation via payload.input reassignment.
        payload.input = { path: "mutated.ts", content: "v2" };
        return [];
      }
      if (payload.toolCallId === "c2") {
        return [{ block: true, terminate: true }];
      }
      if (payload.toolCallId === "c3") {
        // Returned decision.input override.
        return [{ input: { command: "echo patched" } }];
      }
    }
    return [];
  };

  const outcome = await executeToolBatchPipeline(
    makePipelineReq({
      step: 3,
      workspace: "/ws",
      toolCalls: calls,
      toolMap,
      dispatchExtension,
      onProgress: (ev) => progress.push(ev),
      onToolRun: (name, isError, durationMs) =>
        toolRuns.push({ name, isError, durationMs }),
      onChangedPath: (p) => changedPaths.push(p),
      onBashCommand: (cmd) => bashCommands.push(cmd),
      touchFile: async (absPath) => {
        touchedPaths.push(absPath);
      },
      getDiagnostics: async (absPath) => {
        diagPaths.push(absPath);
        return new Map();
      },
    }),
  );

  // Blocked call never executed.
  assert.deepEqual(
    executedCalls.map((c) => c.id),
    ["c1", "c3"],
  );
  // Mutations applied before execution and tracking.
  assert.equal(executedCalls[0].arguments.path, "mutated.ts");
  assert.equal(executedCalls[0].arguments.content, "v2");
  assert.equal(executedCalls[1].arguments.command, "echo patched");
  assert.deepEqual(changedPaths, ["mutated.ts"]);
  assert.deepEqual(bashCommands, ["echo patched"]);
  assert.deepEqual(touchedPaths, [path.resolve("/ws", "mutated.ts")]);
  assert.deepEqual(diagPaths, [path.resolve("/ws", "mutated.ts")]);

  // BlockedIds & terminate flags.
  assert.deepEqual([...outcome.blockedIds], ["c2"]);
  assert.equal(outcome.terminate, true);
  assert.ok(outcome.firstToolStartAt !== null);
  assert.ok(outcome.batchDurationMs >= 0);

  // Blocked progress event + tool_execution_start / tool_execution_end hooks.
  const blockedProgress = progress.find((p) => p.toolCallId === "c2");
  assert.deepEqual(blockedProgress, {
    toolCallId: "c2",
    name: "write",
    status: "blocked",
    step: 3,
    isError: true,
  });
  const blockedExecEvents = extensionEvents
    .filter((e) => e.payload?.toolCallId === "c2")
    .map((e) => e.event);
  assert.deepEqual(blockedExecEvents, [
    "tool_call",
    "tool_execution_start",
    "tool_execution_end",
  ]);
  const blockedEndEvent = extensionEvents.find(
    (e) => e.event === "tool_execution_end" && e.payload?.toolCallId === "c2",
  );
  assert.equal(blockedEndEvent?.payload.isError, true);
  assert.equal(blockedEndEvent?.payload.result.content, "blocked by extension");

  // Ordered results include blocked call in its original position.
  assert.deepEqual(
    outcome.orderedResults.map((r) => r.toolCallId),
    ["c1", "c2", "c3"],
  );
  assert.equal(outcome.orderedResults[0].content, "wrote mutated.ts:v2");
  assert.equal(outcome.orderedResults[1].content, "blocked by extension");
  assert.equal(outcome.orderedResults[1].isError, true);
  assert.equal(outcome.orderedResults[2].content, "ran echo patched");

  // onToolRun reported only for executed tools, not blocked ones.
  assert.deepEqual(
    toolRuns.map((t) => t.name),
    ["write", "bash"],
  );
  for (const run of toolRuns) {
    assert.equal(typeof run.durationMs, "number");
  }
});

test("executeToolBatchPipeline patches tool_result via extensions and preserves toolCalls order despite out-of-order completion", async () => {
  const firstGate = deferred<void>();
  const completionOrder: string[] = [];

  const toolMap = new Map<string, Tool>([
    [
      "read",
      makeTool("read", {
        annotations: { readOnlyHint: true },
        execute: async (call) => {
          if (call.id === "c1") {
            await firstGate.promise;
          }
          completionOrder.push(call.id);
          return {
            toolCallId: call.id,
            name: "read",
            content: `raw-${call.id}`,
            details: { original: true },
          };
        },
      }),
    ],
  ]);

  const progressEvents: ToolProgressEvent[] = [];
  const dispatchExtension = Object.assign(
    async (event: AtomEvent, payload: any) => {
      if (event === "tool_call" && payload.toolCallId === "c2") {
        return [{ block: true }];
      }
      if (event === "tool_result") {
        payload.content = `patched:${payload.content}`;
        payload.details = { patched: payload.toolCallId };
        payload.structuredContent = { ok: true, id: payload.toolCallId };
        payload.isError = payload.toolCallId === "c3";
        payload.usage = { tokens: 7 };
      }
      return [];
    },
    {
      hasHandler: (event: AtomEvent) =>
        event === "tool_call" ||
        event === "tool_result" ||
        event === "tool_execution_start" ||
        event === "tool_execution_end",
    },
  );

  const pipelinePromise = executeToolBatchPipeline(
    makePipelineReq({
      step: 2,
      toolCalls: [
        { id: "c1", name: "read", arguments: { path: "a.txt" } },
        { id: "c2", name: "read", arguments: { path: "b.txt" } },
        { id: "c3", name: "read", arguments: { path: "c.txt" } },
      ],
      toolMap,
      dispatchExtension,
      onProgress: (ev) => {
        progressEvents.push(ev);
        if (ev.toolCallId === "c3" && ev.status === "completed") {
          firstGate.resolve();
        }
      },
    }),
  );

  const outcome = await pipelinePromise;

  // c3 completed before c1, yet orderedResults preserves [c1, c2, c3].
  assert.deepEqual(completionOrder, ["c3", "c1"]);
  assert.deepEqual(
    outcome.orderedResults.map((r) => r.toolCallId),
    ["c1", "c2", "c3"],
  );

  assert.equal(outcome.orderedResults[0].content, "patched:raw-c1");
  assert.deepEqual(outcome.orderedResults[0].details, { patched: "c1" });
  assert.deepEqual(outcome.orderedResults[0].structuredContent, {
    ok: true,
    id: "c1",
  });
  assert.equal(outcome.orderedResults[0].isError, false);
  assert.deepEqual(outcome.orderedResults[0].usage, { tokens: 7 });

  // Blocked call c2 was NOT passed through tool_result patching.
  assert.equal(outcome.orderedResults[1].content, "blocked by extension");
  assert.equal(outcome.orderedResults[1].isError, true);

  assert.equal(outcome.orderedResults[2].content, "patched:raw-c3");
  assert.equal(outcome.orderedResults[2].isError, true);
});

test("output truncation is applied before LSP diagnostics are appended", async () => {
  const truncateInputs: string[] = [];
  const returnedResults: ToolResult[] = [];

  const toolMap = new Map<string, Tool>([
    [
      "write",
      makeTool("write", {
        execute: async (call) => {
          const result: ToolResult = {
            toolCallId: call.id,
            name: "write",
            content: "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ",
          };
          returnedResults.push(result);
          return result;
        },
      }),
    ],
  ]);

  const outcome = await executeToolBatchPipeline(
    makePipelineReq({
      workspace: "/ws",
      maxToolOutputBytes: 10,
      toolCalls: [{ id: "w1", name: "write", arguments: { path: "app.ts" } }],
      toolMap,
      truncateOutput: (content, limit) => {
        truncateInputs.push(content);
        return content.length > limit
          ? `${content.slice(0, limit)}...[cut]`
          : content;
      },
      getDiagnostics: async (absPath) =>
        new Map([[absPath, [{ message: "TS2322: Type mismatch" }]]]),
    }),
  );

  // truncateOutput ran on the raw tool output, NOT on the diagnostics suffix.
  assert.deepEqual(truncateInputs, ["0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"]);
  const expected =
    "0123456789...[cut]\nLSP diagnostics:\nTS2322: Type mismatch";
  assert.equal(outcome.orderedResults[0].content, expected);
  // Diagnostics mutated the ToolResult object in place.
  assert.strictEqual(outcome.orderedResults[0], returnedResults[0]);
  assert.equal(returnedResults[0].content, expected);
});

test("overlapping LSP diagnostics starts immediately after write/edit while slow sibling is still running", async () => {
  const siblingGate = deferred<void>();
  const diagStarted = deferred<void>();
  const diagFinished = deferred<void>();
  const events: string[] = [];
  const returnedById = new Map<string, ToolResult>();

  const toolMap = new Map<string, Tool>([
    [
      "write",
      makeTool("write", {
        execute: async (call) => {
          events.push("write:done");
          const result: ToolResult = {
            toolCallId: call.id,
            name: "write",
            content: "written",
          };
          returnedById.set(call.id, result);
          return result;
        },
      }),
    ],
    [
      "edit",
      makeTool("edit", {
        execute: async (call) => {
          events.push("edit:done");
          const result: ToolResult = {
            toolCallId: call.id,
            name: "edit",
            content: "edited",
          };
          returnedById.set(call.id, result);
          return result;
        },
      }),
    ],
    [
      "read",
      makeTool("read", {
        annotations: { readOnlyHint: true },
        execute: async (call) => {
          await siblingGate.promise;
          events.push("read:done");
          return { toolCallId: call.id, name: "read", content: "read ok" };
        },
      }),
    ],
  ]);

  let diagCalls = 0;
  const pipelinePromise = executeToolBatchPipeline(
    makePipelineReq({
      workspace: "/ws",
      toolCalls: [
        { id: "w1", name: "write", arguments: { path: "a.ts" } },
        { id: "e1", name: "edit", arguments: { path: "b.ts" } },
        { id: "r1", name: "read", arguments: { path: "c.ts" } },
      ],
      toolMap,
      lspBudgetMs: 500,
      getDiagnostics: async (absPath) => {
        diagCalls++;
        events.push(`diag:start:${path.basename(absPath)}`);
        if (diagCalls === 2) diagStarted.resolve();
        await new Promise((r) => setTimeout(r, 15));
        events.push(`diag:end:${path.basename(absPath)}`);
        if (events.filter((e) => e.startsWith("diag:end:")).length === 2) {
          diagFinished.resolve();
        }
        return new Map([
          [absPath, [{ message: `diag for ${path.basename(absPath)}` }]],
        ]);
      },
    }),
  );

  // Both write and edit diagnostics start AND finish while slow read sibling is still blocked!
  await diagStarted.promise;
  await diagFinished.promise;
  assert.ok(
    !events.includes("read:done"),
    "diagnostics finished before slow sibling ended",
  );

  const afterSiblingStart = Date.now();
  siblingGate.resolve();
  const outcome = await pipelinePromise;
  const settleWaitMs = Date.now() - afterSiblingStart;

  // Since diagnostics already finished during the batch, post-batch settle is near-instant.
  assert.ok(
    settleWaitMs < 300,
    `expected near-zero post-batch wait, got ${settleWaitMs}ms`,
  );
  // Non-write/edit tool (`read`) did not trigger getDiagnostics.
  assert.equal(diagCalls, 2);

  assert.equal(
    outcome.orderedResults[0].content,
    "written\nLSP diagnostics:\ndiag for a.ts",
  );
  assert.equal(
    outcome.orderedResults[1].content,
    "edited\nLSP diagnostics:\ndiag for b.ts",
  );
  assert.equal(outcome.orderedResults[2].content, "read ok");
  assert.strictEqual(outcome.orderedResults[0], returnedById.get("w1"));
  assert.strictEqual(outcome.orderedResults[1], returnedById.get("e1"));
});

test("overlapping LSP diagnostics overlaps with a slow bash sibling", async () => {
  const bashGate = deferred<void>();
  const bashStarted = deferred<void>();
  const diagFinished = deferred<void>();
  let bashDone = false;

  const toolMap = new Map<string, Tool>([
    [
      "write",
      makeTool("write", {
        execute: async (call) => ({
          toolCallId: call.id,
          name: "write",
          content: "wrote file",
        }),
      }),
    ],
    [
      "bash",
      makeTool("bash", {
        execute: async (call) => {
          bashStarted.resolve();
          await bashGate.promise;
          bashDone = true;
          return { toolCallId: call.id, name: "bash", content: "bash ok" };
        },
      }),
    ],
  ]);

  const pipelinePromise = executeToolBatchPipeline(
    makePipelineReq({
      workspace: "/ws",
      toolCalls: [
        { id: "w1", name: "write", arguments: { path: "main.ts" } },
        { id: "b1", name: "bash", arguments: { command: "npm test" } },
      ],
      toolMap,
      lspBudgetMs: 500,
      getDiagnostics: async (absPath) => {
        await bashStarted.promise;
        const map = new Map([[absPath, [{ message: "unused import" }]]]);
        diagFinished.resolve();
        return map;
      },
    }),
  );

  // Diagnostics complete while bash is actively running and blocked on bashGate.
  await diagFinished.promise;
  assert.equal(bashDone, false);

  bashGate.resolve();
  const outcome = await pipelinePromise;
  assert.equal(
    outcome.orderedResults[0].content,
    "wrote file\nLSP diagnostics:\nunused import",
  );
  assert.equal(outcome.orderedResults[1].content, "bash ok");
});

test("shared LSP budget keeps fast diagnostics and never mutates slow results after timeout", async () => {
  const slowDiagGate = deferred<Map<string, Array<{ message: string }>>>();
  const returnedById = new Map<string, ToolResult>();

  const toolMap = new Map<string, Tool>([
    [
      "write",
      makeTool("write", {
        execute: async (call) => {
          const result: ToolResult = {
            toolCallId: call.id,
            name: "write",
            content: `written:${String(call.arguments.path)}`,
          };
          returnedById.set(call.id, result);
          return result;
        },
      }),
    ],
  ]);

  const startedAt = Date.now();
  const outcome = await executeToolBatchPipeline(
    makePipelineReq({
      workspace: "/ws",
      lspBudgetMs: 60,
      toolCalls: [
        { id: "w-fast", name: "write", arguments: { path: "fast.ts" } },
        { id: "w-slow-1", name: "write", arguments: { path: "slow1.ts" } },
        { id: "w-slow-2", name: "write", arguments: { path: "slow2.ts" } },
        { id: "w-err", name: "write", arguments: { path: "err.ts" } },
      ],
      toolMap,
      getDiagnostics: async (absPath) => {
        const base = path.basename(absPath);
        if (base === "fast.ts") {
          return new Map([[absPath, [{ message: "fast lint warning" }]]]);
        }
        if (base === "err.ts") {
          throw new Error("lsp crashed");
        }
        return slowDiagGate.promise;
      },
    }),
  );
  const elapsedMs = Date.now() - startedAt;

  // Bounded by ONE shared budget (~60ms), not per-file sequential budgets.
  assert.ok(elapsedMs < 500, `shared LSP budget exceeded: ${elapsedMs}ms`);

  const fastRes = outcome.orderedResults[0];
  const slowRes1 = outcome.orderedResults[1];
  const slowRes2 = outcome.orderedResults[2];
  const errRes = outcome.orderedResults[3];

  assert.equal(
    fastRes.content,
    "written:fast.ts\nLSP diagnostics:\nfast lint warning",
  );
  assert.strictEqual(fastRes, returnedById.get("w-fast"));
  assert.equal(slowRes1.content, "written:slow1.ts");
  assert.equal(slowRes2.content, "written:slow2.ts");
  assert.equal(errRes.content, "written:err.ts");

  // Resolve slow diagnostics AFTER pipeline returned: MUST NOT mutate result.content!
  slowDiagGate.resolve(
    new Map([
      ["/ws/slow.ts", [{ message: "late diagnostic must not appear" }]],
    ]),
  );
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(slowRes1.content, "written:slow1.ts");
  assert.equal(slowRes2.content, "written:slow2.ts");
  assert.equal(returnedById.get("w-slow-1")?.content, "written:slow1.ts");
  assert.equal(returnedById.get("w-slow-2")?.content, "written:slow2.ts");
});

test("hasEndTurn and hasQuestionDismissed flags and empty/all-blocked timing invariants", async () => {
  assert.equal(LSP_DIAGNOSTICS_TOTAL_BUDGET_MS, 1000);

  const toolMap = new Map<string, Tool>([
    [
      "submit_result",
      makeTool("submit_result", {
        execute: async (call) => ({
          toolCallId: call.id,
          name: "submit_result",
          content: "submitted",
          endTurn: true,
        }),
      }),
    ],
    [
      "question",
      makeTool("question", {
        execute: async (call) => ({
          toolCallId: call.id,
          name: "question",
          content: "dismissed",
          details: { questionDismissed: true },
        }),
      }),
    ],
  ]);

  // 1. hasEndTurn = true, hasQuestionDismissed = false
  const endTurnOutcome = await executeToolBatchPipeline(
    makePipelineReq({
      toolCalls: [{ id: "e1", name: "submit_result", arguments: {} }],
      toolMap,
    }),
  );
  assert.equal(endTurnOutcome.hasEndTurn, true);
  assert.equal(endTurnOutcome.hasQuestionDismissed, false);

  // 2. hasQuestionDismissed = true when signal is NOT aborted
  const dismissedOutcome = await executeToolBatchPipeline(
    makePipelineReq({
      toolCalls: [{ id: "q1", name: "question", arguments: {} }],
      toolMap,
    }),
  );
  assert.equal(dismissedOutcome.hasEndTurn, false);
  assert.equal(dismissedOutcome.hasQuestionDismissed, true);

  // 3. hasQuestionDismissed = false when signal IS aborted (even if tool_result injects details)
  const abortController = new AbortController();
  abortController.abort();
  const abortedOutcome = await executeToolBatchPipeline(
    makePipelineReq({
      signal: abortController.signal,
      toolContext: makeToolContext("/tmp/ws", abortController.signal),
      toolCalls: [{ id: "q2", name: "question", arguments: {} }],
      toolMap,
      dispatchExtension: async (event, payload: any) => {
        if (event === "tool_result") {
          payload.details = { questionDismissed: true };
        }
        return [];
      },
    }),
  );
  assert.equal(abortedOutcome.hasQuestionDismissed, false);

  // 4. All calls blocked => firstToolStartAt is null and batchDurationMs is 0
  const allBlockedOutcome = await executeToolBatchPipeline(
    makePipelineReq({
      toolCalls: [{ id: "b1", name: "submit_result", arguments: {} }],
      toolMap,
      dispatchExtension: async (event) =>
        event === "tool_call" ? [{ block: true }] : [],
    }),
  );
  assert.equal(allBlockedOutcome.firstToolStartAt, null);
  assert.equal(allBlockedOutcome.batchDurationMs, 0);
  assert.equal(allBlockedOutcome.hasEndTurn, false);
  assert.deepEqual([...allBlockedOutcome.blockedIds], ["b1"]);
});
