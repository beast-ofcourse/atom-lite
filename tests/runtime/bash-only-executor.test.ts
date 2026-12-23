// Contract: bash-only mode gates every non-shell tool at the executor, allowing
// only the registered shell tool (resolved after alias repair) and naming the
// blocked tool in the error result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolExecutor } from "../../dist/runtime/tool-executor.js";
import { bashOnlyBlockMessage } from "../../dist/runtime/modes.js";
import type { Tool, ToolContext, ToolResult } from "../../dist/tools/types.js";
import type { ToolCall } from "../../dist/types.js";

function fakeTool(
  name: string,
  opts: {
    annotations?: Record<string, unknown>;
    run?: () => Promise<ToolResult> | ToolResult;
  } = {},
): Tool {
  return {
    definition: { name, description: name, parameters: {} },
    annotations: opts.annotations,
    execute: async (call: ToolCall): Promise<ToolResult> =>
      opts.run
        ? opts.run()
        : {
            toolCallId: call.id,
            name,
            content: `${name} ok`,
          },
  };
}

function call(name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id: `call-${name}-${Math.random()}`, name, arguments: args };
}

function runCtx(
  toolMap: Map<string, Tool>,
  overrides: Partial<ToolContext> = {},
): ToolContext & { toolMap: Map<string, Tool> } {
  return {
    workspace: "/tmp/atom-lite-executor-test",
    signal: new AbortController().signal,
    mode: "yolo",
    toolMap,
    ...overrides,
  };
}

test("bash-only blocks every non-shell tool and admits bash", async () => {
  const toolMap = new Map<string, Tool>([
    ["bash", fakeTool("bash")],
    ["read", fakeTool("read", { annotations: { readOnlyHint: true } })],
    ["write", fakeTool("write")],
    ["edit", fakeTool("edit")],
    ["mcp__srv__lookup", fakeTool("mcp__srv__lookup")],
    ["task", fakeTool("task")],
    ["todo", fakeTool("todo")],
  ]);
  const names = [...toolMap.keys()];
  const results = await new ToolExecutor().run(
    names.map((name) => call(name, { command: "ls" })),
    runCtx(toolMap, { bashOnly: true }),
    new AbortController().signal,
  );
  for (const [index, name] of names.entries()) {
    const result = results[index]!;
    if (name === "bash") {
      assert.equal(result.isError, undefined);
      assert.match(result.content, /bash ok/);
    } else {
      assert.equal(result.isError, true, name);
      assert.equal(result.content, bashOnlyBlockMessage(name));
      assert.match(result.content, /Bash-only mode is active/);
      assert.match(
        result.content,
        new RegExp(`The "${name}" tool is disabled`),
      );
      assert.match(result.content, /Use the "bash" tool for all work\./);
    }
  }
});

test("bash-only admits the shell tool through alias repair and blocks other names", async () => {
  let shellRan = false;
  const toolMap = new Map<string, Tool>([
    [
      "shell",
      fakeTool("shell", {
        run: () => {
          shellRan = true;
          return { toolCallId: "x", name: "shell", content: "shell ok" };
        },
      }),
    ],
    ["read", fakeTool("read")],
  ]);
  const results = await new ToolExecutor().run(
    [call("Bash", { command: "echo hi" }), call("read", { path: "a" })],
    runCtx(toolMap, { bashOnly: true }),
    new AbortController().signal,
  );
  assert.equal(shellRan, true);
  assert.match(results[0]!.content, /shell ok/);
  assert.equal(results[1]!.isError, true);
  assert.equal(results[1]!.content, bashOnlyBlockMessage("read"));
});

test("bash-only blocks before persona permissions and plan gating", async () => {
  let deniedRan = false;
  let readRan = false;
  const toolMap = new Map<string, Tool>([
    ["bash", fakeTool("bash")],
    [
      "read",
      fakeTool("read", {
        annotations: { readOnlyHint: true },
        run: () => {
          readRan = true;
          return { toolCallId: "x", name: "read", content: "read ok" };
        },
      }),
    ],
    [
      "write",
      fakeTool("write", {
        run: () => {
          deniedRan = true;
          return { toolCallId: "x", name: "write", content: "write ok" };
        },
      }),
    ],
  ]);
  const results = await new ToolExecutor().run(
    [call("read", { path: "a" }), call("write", { path: "a" })],
    runCtx(toolMap, {
      bashOnly: true,
      mode: "plan",
      agentPermissions: { write: { "*": "deny" } },
    }),
    new AbortController().signal,
  );
  assert.equal(readRan, false);
  assert.equal(deniedRan, false);
  assert.equal(results[0]!.content, bashOnlyBlockMessage("read"));
  assert.equal(results[1]!.content, bashOnlyBlockMessage("write"));
});

test("bash-only keeps persona permissions on the shell tool", async () => {
  let ran = false;
  const toolMap = new Map<string, Tool>([
    [
      "bash",
      fakeTool("bash", {
        run: () => {
          ran = true;
          return { toolCallId: "x", name: "bash", content: "bash ok" };
        },
      }),
    ],
  ]);
  const results = await new ToolExecutor().run(
    [call("bash", { command: "echo hi" })],
    runCtx(toolMap, {
      bashOnly: true,
      agentPermissions: { bash: { "*": "deny" } },
    }),
    new AbortController().signal,
  );
  assert.equal(ran, false);
  assert.equal(results[0]!.isError, true);
  assert.match(results[0]!.content, /^PERSONA_PERMISSION_DENIED: bash/);
});

test("bash-only does not allow anything when no shell tool is registered", async () => {
  const toolMap = new Map<string, Tool>([["read", fakeTool("read")]]);
  const results = await new ToolExecutor().run(
    [call("read", { path: "a" })],
    runCtx(toolMap, { bashOnly: true }),
    new AbortController().signal,
  );
  assert.equal(results[0]!.isError, true);
  assert.equal(results[0]!.content, bashOnlyBlockMessage("read"));
});
