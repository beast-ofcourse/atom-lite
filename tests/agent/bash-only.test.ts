// Contract: bash-only mode offers the model exactly the bash tool in every
// Code Mode surface and refuses every other tool at execution.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import {
  bashTool,
  readTool,
  taskTool,
  writeTool,
} from "../../dist/tools/index.js";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";
import {
  BASH_ONLY_INSTRUCTION,
  bashOnlyBlockMessage,
} from "../../dist/runtime/modes.js";
import { toolSearchTool } from "../../dist/tools/tool-search.js";
import type { Tool, ToolCall, ToolResult } from "../../dist/tools/types.js";

interface ScriptedResponse {
  text?: string;
  toolCalls?: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }>;
  usage?: {
    input?: number;
    cacheRead?: number;
    cacheWrite?: number;
    output?: number;
  };
}

class ScriptedProvider {
  readonly id = "scripted";
  readonly model = "test-model";
  readonly requests: any[] = [];
  private responses: ScriptedResponse[];

  constructor(responses: ScriptedResponse[]) {
    this.responses = [...responses];
  }

  async generate(request: any) {
    this.requests.push(request);
    const next = this.responses.shift() ?? { text: "done" };
    return {
      message: {
        role: "assistant",
        content: next.text ? [{ type: "text", text: next.text }] : undefined,
        toolCalls: next.toolCalls,
      },
      toolCalls: next.toolCalls ?? [],
      finishReason: next.toolCalls?.length ? "tool_calls" : "stop",
      usage: next.usage,
    };
  }
}

function tempWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "bash-only-"));
}

function offeredTools(request: any): string[] {
  return (request.tools ?? []).map((tool: any) => tool.name);
}

function toolResults(session: any, id: string): any {
  return session.messages.find(
    (message: any) => message.role === "tool" && message.toolCallId === id,
  );
}

function makeDeferredTool(): Tool {
  return {
    definition: {
      name: "deferred_tool",
      description: "Deferred helper.",
      parameters: { type: "object", properties: {} },
    },
    exposure: "deferred",
    async execute(call: ToolCall): Promise<ToolResult> {
      return {
        toolCallId: call.id,
        name: "deferred_tool",
        content: "deferred ran",
      };
    },
  };
}

test("bash-only offers only bash in direct, hybrid, and execute surfaces", async () => {
  for (const surface of ["direct", "hybrid", "execute"] as const) {
    const dir = tempWorkspace();
    try {
      const provider = new ScriptedProvider([{ text: "done" }]);
      const runtime = new AgentRuntime({
        provider,
        workspace: dir,
        tools: [readTool, writeTool, bashTool],
        codeMode: { enabled: true, mode: surface },
        bashOnly: true,
      });
      await runtime.runAgentTurn(
        "hi",
        new InMemorySession("s", dir),
        new AbortController().signal,
      );
      assert.deepEqual(offeredTools(provider.requests[0]), ["bash"], surface);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("bash-only suppresses the Code Mode catalog while on and restores it when off", async () => {
  const dir = tempWorkspace();
  try {
    const provider = new ScriptedProvider([
      { text: "one" },
      { text: "two" },
      { text: "three" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [readTool, bashTool],
      codeMode: { enabled: true, mode: "hybrid" },
    });
    const session = new InMemorySession("s", dir);
    const run = () =>
      runtime.runAgentTurn("hi", session, new AbortController().signal);

    await run();
    assert.match(
      JSON.stringify(provider.requests[0].messages),
      /Hybrid Code Mode is active/,
    );

    runtime.setBashOnly(true);
    await run();
    assert.doesNotMatch(
      JSON.stringify(provider.requests[1].messages),
      /Hybrid Code Mode is active/,
    );
    assert.deepEqual(offeredTools(provider.requests[1]), ["bash"]);

    runtime.setBashOnly(false);
    await run();
    assert.match(
      JSON.stringify(provider.requests[2].messages),
      /Hybrid Code Mode is active/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash-only instruction appears in every request while on and never in history", async () => {
  assert.equal(
    BASH_ONLY_INSTRUCTION,
    'Bash-only mode is active. The only tool available is "bash"; every other tool is blocked. Do all work through bash: read with cat, search with grep/rg, edit with sed/heredocs/python, fetch with curl, and verify by running build/test commands. Pass cwd explicitly; cd does not persist between calls.',
  );
  const dir = tempWorkspace();
  try {
    const provider = new ScriptedProvider([
      { text: "one" },
      { text: "two" },
      { text: "three" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [readTool, bashTool],
      codeMode: { enabled: false },
      bashOnly: true,
    });
    const session = new InMemorySession("s", dir);
    await runtime.runAgentTurn("first", session, new AbortController().signal);
    await runtime.runAgentTurn("second", session, new AbortController().signal);

    for (const request of provider.requests) {
      const instructionMessages = request.messages.filter(
        (message: any) =>
          message.role === "system" &&
          message.content === BASH_ONLY_INSTRUCTION,
      );
      assert.equal(instructionMessages.length, 1);
    }
    assert.ok(
      !JSON.stringify(session.messages).includes(BASH_ONLY_INSTRUCTION),
      "instruction must not be stored in session history",
    );

    runtime.setBashOnly(false);
    await runtime.runAgentTurn("third", session, new AbortController().signal);
    assert.ok(
      !JSON.stringify(provider.requests[2].messages).includes(
        BASH_ONLY_INSTRUCTION,
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash-only instruction does not change the leading system prompt", async () => {
  const dir = tempWorkspace();
  try {
    const provider = new ScriptedProvider([{ text: "off" }, { text: "on" }]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [readTool, bashTool],
      codeMode: { enabled: false },
    });
    const session = new InMemorySession("s", dir);
    await runtime.runAgentTurn("hi", session, new AbortController().signal);
    const leadingOff = JSON.stringify(provider.requests[0].messages[0]);
    assert.ok(
      !provider.requests[0].messages.some(
        (message: any) => message.content === BASH_ONLY_INSTRUCTION,
      ),
    );

    runtime.setBashOnly(true);
    await runtime.runAgentTurn("hi", session, new AbortController().signal);
    assert.equal(
      JSON.stringify(provider.requests[1].messages[0]),
      leadingOff,
      "leading system prompt must be identical in the same session",
    );
    assert.ok(
      provider.requests[1].messages.some(
        (message: any) =>
          message.role === "system" &&
          message.content === BASH_ONLY_INSTRUCTION,
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash-only offers and runs the shell tool regardless of exposure", async () => {
  for (const exposure of ["hidden", "deferred", "codemode"] as const) {
    const dir = tempWorkspace();
    try {
      const provider = new ScriptedProvider([
        {
          toolCalls: [
            { id: "b1", name: "bash", arguments: { command: "echo exposed" } },
          ],
        },
        { text: "done" },
      ]);
      const runtime = new AgentRuntime({
        provider,
        workspace: dir,
        tools: [{ ...bashTool, exposure }, readTool],
        bashOnly: true,
        codeMode: { enabled: false },
      });
      const session = new InMemorySession("s", dir);
      await runtime.runAgentTurn("go", session, new AbortController().signal);
      assert.deepEqual(offeredTools(provider.requests[0]), ["bash"], exposure);
      const result = toolResults(session, "b1");
      assert.notEqual(result.isError, true, exposure);
      assert.match(result.content, /exposed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("bash-only live runtime flag blocks inner calls from a stale context snapshot", async () => {
  const dir = tempWorkspace();
  try {
    writeFileSync(join(dir, "a.txt"), "hello\n");
    const runtime = new AgentRuntime({
      provider: new ScriptedProvider([{ text: "done" }]),
      workspace: dir,
      tools: [readTool, bashTool],
      codeMode: { enabled: true, mode: "direct" },
    });
    runtime.setBashOnly(true);
    const staleContext = {
      workspace: dir,
      signal: new AbortController().signal,
      mode: "yolo" as const,
      bashOnly: false,
    };
    await assert.rejects(
      () =>
        runtime.runToolForCodeMode(
          "read",
          { path: "a.txt" },
          { key: "k1" },
          staleContext,
        ),
      (error: Error) => {
        assert.equal(error.message, bashOnlyBlockMessage("read"));
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash-only offers no tools when no shell tool is registered", async () => {
  const dir = tempWorkspace();
  try {
    const provider = new ScriptedProvider([{ text: "done" }]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [readTool],
      bashOnly: true,
      codeMode: { enabled: false },
    });
    await runtime.runAgentTurn(
      "hi",
      new InMemorySession("s", dir),
      new AbortController().signal,
    );
    assert.deepEqual(offeredTools(provider.requests[0]), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash-only blocks non-shell calls inside an execute script and runs inner bash calls", async () => {
  const dir = tempWorkspace();
  try {
    writeFileSync(join(dir, "a.txt"), "hello\n");
    const runtime = new AgentRuntime({
      provider: new ScriptedProvider([{ text: "done" }]),
      workspace: dir,
      tools: [readTool, bashTool],
      codeMode: { enabled: true, mode: "direct" },
      bashOnly: true,
    });
    const signal = new AbortController().signal;
    const context = {
      workspace: dir,
      signal,
      mode: "yolo" as const,
      bashOnly: true,
    };
    runtime.setCodeModeContext(context);
    const execute = runtime
      .getTools()
      .find((tool: any) => tool.definition.name === "execute")!;

    const blocked = await execute.execute(
      {
        id: "e1",
        name: "execute",
        arguments: { code: "return await tools.read({ path: 'a.txt' });" },
      },
      context,
    );
    assert.equal(blocked.isError, true);
    assert.match(
      blocked.content,
      /Bash-only mode is active\. The "read" tool is disabled in bash-only mode/,
    );

    const ran = await execute.execute(
      {
        id: "e2",
        name: "execute",
        arguments: {
          code: "return await tools.bash({ command: 'echo inner-script' });",
        },
      },
      context,
    );
    assert.notEqual(ran.isError, true);
    assert.match(ran.content, /inner-script/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash-only blocks non-shell direct calls while bash runs", async () => {
  const dir = tempWorkspace();
  try {
    writeFileSync(join(dir, "a.txt"), "hello\n");
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { id: "r1", name: "read", arguments: { path: "a.txt" } },
          { id: "b1", name: "bash", arguments: { command: "echo hi" } },
          {
            id: "w1",
            name: "write",
            arguments: { path: "x.txt", content: "x" },
          },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [readTool, writeTool, bashTool],
      mode: "yolo",
      bashOnly: true,
      codeMode: { enabled: false },
    });
    const session = new InMemorySession("s", dir);
    await runtime.runAgentTurn("go", session, new AbortController().signal);

    const readResult = toolResults(session, "r1");
    assert.equal(readResult.isError, true);
    assert.equal(readResult.content, bashOnlyBlockMessage("read"));
    const bashResult = toolResults(session, "b1");
    assert.notEqual(bashResult.isError, true);
    assert.match(bashResult.content, /hi/);
    const writeResult = toolResults(session, "w1");
    assert.equal(writeResult.isError, true);
    assert.equal(writeResult.content, bashOnlyBlockMessage("write"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setBashOnly toggles the offered surface live between turns", async () => {
  const dir = tempWorkspace();
  try {
    const provider = new ScriptedProvider([
      { text: "one" },
      { text: "two" },
      { text: "three" },
      { text: "four" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [readTool, bashTool],
      codeMode: { enabled: true, mode: "direct" },
    });
    const session = new InMemorySession("s", dir);
    const run = () =>
      runtime.runAgentTurn("hi", session, new AbortController().signal);

    await run();
    assert.deepEqual(offeredTools(provider.requests[0]), [
      "read",
      "bash",
      "execute",
    ]);

    runtime.setBashOnly(true);
    await run();
    assert.deepEqual(offeredTools(provider.requests[1]), ["bash"]);
    assert.equal(runtime.getBashOnly(), true);

    runtime.setBashOnly(false);
    await run();
    assert.deepEqual(offeredTools(provider.requests[2]), [
      "read",
      "bash",
      "execute",
    ]);
    assert.equal(runtime.getBashOnly(), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash-only hides and blocks tools loaded before toggling on", async () => {
  const dir = tempWorkspace();
  try {
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "deferred" },
          },
        ],
      },
      { toolCalls: [{ id: "d1", name: "deferred_tool", arguments: {} }] },
      { text: "loaded" },
      { toolCalls: [{ id: "d2", name: "deferred_tool", arguments: {} }] },
      { text: "blocked" },
      { text: "restored" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [makeDeferredTool(), bashTool, toolSearchTool],
      codeMode: { enabled: false },
    });
    const session = new InMemorySession("s", dir);
    await runtime.runAgentTurn(
      "load it",
      session,
      new AbortController().signal,
    );
    assert.ok(
      offeredTools(provider.requests[1]).includes("deferred_tool"),
      offeredTools(provider.requests[1]).join(","),
    );

    runtime.setBashOnly(true);
    await runtime.runAgentTurn(
      "call it",
      session,
      new AbortController().signal,
    );
    const bashOnlyRequest = provider.requests[3];
    assert.deepEqual(offeredTools(bashOnlyRequest), ["bash"]);
    const blocked = toolResults(session, "d2");
    assert.equal(blocked.isError, true);
    assert.equal(blocked.content, bashOnlyBlockMessage("deferred_tool"));

    runtime.setBashOnly(false);
    await runtime.runAgentTurn("again", session, new AbortController().signal);
    const afterToggleOff = provider.requests.at(-1);
    assert.ok(
      offeredTools(afterToggleOff).includes("deferred_tool"),
      offeredTools(afterToggleOff).join(","),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("toggling bash-only attributes the tools-changed cache miss to bash-only", async () => {
  const dir = tempWorkspace();
  try {
    const records: any[] = [];
    const provider = new ScriptedProvider([
      {
        text: "one",
        usage: { input: 0, cacheRead: 0, cacheWrite: 100, output: 5 },
      },
      {
        text: "two",
        usage: { input: 0, cacheRead: 0, cacheWrite: 100, output: 5 },
      },
    ]);
    const runtime = new AgentRuntime({
      provider,
      model: "bash-only-model",
      workspace: dir,
      tools: [readTool, bashTool],
      codeMode: { enabled: false },
      backgroundTasks: null,
      usageLedger: { record: (record: any) => records.push(record) },
    });
    const session = new InMemorySession("cache-session", dir);
    await runtime.runAgentTurn("one", session, new AbortController().signal);
    runtime.setBashOnly(true);
    await runtime.runAgentTurn("two", session, new AbortController().signal);

    assert.equal(records.length, 2);
    assert.deepEqual(records[0]!.cacheMiss, { reason: "first-request" });
    assert.deepEqual(records[1]!.cacheMiss, {
      reason: "tools-changed",
      detail: "bash-only",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash-only admits background bash jobs while blocking task", async () => {
  const dir = tempWorkspace();
  try {
    const backgroundTasks = new BackgroundTaskManager();
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          {
            id: "t1",
            name: "task",
            arguments: { action: "list" },
          },
          {
            id: "b1",
            name: "bash",
            arguments: {
              command: `node -e "process.stdout.write('bg-out')"`,
              background: true,
            },
          },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [bashTool, taskTool],
      bashOnly: true,
      codeMode: { enabled: false },
      backgroundTasks,
    });
    const session = new InMemorySession("s", dir);
    await runtime.runAgentTurn("go", session, new AbortController().signal);

    const taskResult = toolResults(session, "t1");
    assert.equal(taskResult.isError, true);
    assert.equal(taskResult.content, bashOnlyBlockMessage("task"));
    const bgResult = toolResults(session, "b1");
    assert.notEqual(bgResult.isError, true);
    const started = JSON.parse(bgResult.content);
    assert.equal(started.status, "started");
    const finished = await backgroundTasks.wait(started.task_id, 5000);
    assert.equal(finished?.status, "completed");
    await new Promise((resolve) => setImmediate(resolve));
    const notice = session.messages.find(
      (message: any) =>
        message.role === "system" &&
        String(message.content).includes("[background task completed]"),
    );
    assert.ok(notice, "background completion notifies the session");
    assert.match(String(notice.content), /bg-out/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash-only blocks Code Mode inner non-shell calls and runs inner bash calls", async () => {
  const dir = tempWorkspace();
  try {
    writeFileSync(join(dir, "a.txt"), "hello\n");
    const provider = new ScriptedProvider([{ text: "done" }]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [readTool, bashTool],
      codeMode: { enabled: true, mode: "direct" },
      bashOnly: true,
    });
    const atomContext = {
      workspace: dir,
      signal: new AbortController().signal,
      mode: "yolo" as const,
      bashOnly: true,
    };

    await assert.rejects(
      () =>
        runtime.runToolForCodeMode(
          "read",
          { path: "a.txt" },
          { key: "k1" },
          atomContext,
        ),
      (error: Error) => {
        assert.equal(error.message, bashOnlyBlockMessage("read"));
        return true;
      },
    );

    const shellOutput = await runtime.runToolForCodeMode(
      "bash",
      { command: "echo inner" },
      { key: "k2" },
      atomContext,
    );
    assert.match(String(shellOutput), /inner/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash-only composes with plan mode: bash keeps approvals, write reports bash-only", async () => {
  const dir = tempWorkspace();
  try {
    const prompts: string[] = [];
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { id: "b1", name: "bash", arguments: { command: "echo plan" } },
          {
            id: "w1",
            name: "write",
            arguments: { path: "x.txt", content: "x" },
          },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [bashTool, writeTool],
      mode: "plan",
      bashOnly: true,
      codeMode: { enabled: false },
      approvals: {
        mode: "ask",
        isTrusted: () => false,
        trustSession: () => {},
        nonInteractive: false,
        handler: async (request) => {
          prompts.push(request.command);
          return "approve";
        },
      },
    });
    const session = new InMemorySession("s", dir);
    await runtime.runAgentTurn("go", session, new AbortController().signal);

    assert.deepEqual(prompts, ["echo plan"]);
    const bashResult = toolResults(session, "b1");
    assert.notEqual(bashResult.isError, true);
    assert.match(bashResult.content, /plan/);
    const writeResult = toolResults(session, "w1");
    assert.equal(writeResult.isError, true);
    assert.equal(writeResult.content, bashOnlyBlockMessage("write"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash-only composition: plan mode without approvals denies bash but still reports bash-only for write", async () => {
  const dir = tempWorkspace();
  try {
    const provider = new ScriptedProvider([
      {
        toolCalls: [
          { id: "b1", name: "bash", arguments: { command: "echo plan" } },
          {
            id: "w1",
            name: "write",
            arguments: { path: "x.txt", content: "x" },
          },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [bashTool, writeTool],
      mode: "plan",
      bashOnly: true,
      codeMode: { enabled: false },
      approvals: {
        mode: "ask",
        isTrusted: () => false,
        trustSession: () => {},
        nonInteractive: true,
      },
    });
    const session = new InMemorySession("s", dir);
    await runtime.runAgentTurn("go", session, new AbortController().signal);

    const bashResult = toolResults(session, "b1");
    assert.equal(bashResult.isError, true);
    assert.equal(bashResult.content, "COMMAND_APPROVAL_REQUIRED");
    const writeResult = toolResults(session, "w1");
    assert.equal(writeResult.isError, true);
    assert.equal(writeResult.content, bashOnlyBlockMessage("write"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
