// Runtime enforcement of user-disabled tools (/tools): offered tool list,
// execution backstop, model-only hint, Code Mode, tool_search, aliases, and
// synthetic `execute`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { toolDisabledMessage } from "../../dist/tools/user-disabled.js";
import { toolSearchTool } from "../../dist/tools/tool-search.js";
import type { Tool, ToolCall, ToolResult } from "../../dist/tools/types.js";
import type { ModelRequest } from "../../dist/types.js";

type TestTool = Tool & { runs: number };

function makeTool(
  name: string,
  options: {
    exposure?: Tool["exposure"];
    description?: string;
    parameters?: Record<string, unknown>;
    mcpServer?: Tool["mcpServer"];
  } = {},
): TestTool {
  const tool: TestTool = {
    definition: {
      name,
      description: options.description ?? `${name} description`,
      parameters: options.parameters ?? { type: "object", properties: {} },
    },
    ...(options.exposure ? { exposure: options.exposure } : {}),
    ...(options.mcpServer ? { mcpServer: options.mcpServer } : {}),
    runs: 0,
    async execute(call: ToolCall): Promise<ToolResult> {
      tool.runs += 1;
      return { toolCallId: call.id, name, content: `ran:${name}` };
    },
  };
  return tool;
}

function capture(requests: ModelRequest[]) {
  return (request: ModelRequest): undefined => {
    requests.push(request);
    return undefined;
  };
}

function toolNames(request: ModelRequest): string[] {
  return (request.tools ?? []).map((tool) => tool.name);
}

function systemTexts(request: ModelRequest): string[] {
  return request.messages
    .filter((message) => message.role === "system")
    .map((message) =>
      typeof message.content === "string" ? message.content : "",
    );
}

function hintTexts(request: ModelRequest): string[] {
  return systemTexts(request).filter((text) =>
    text.startsWith("User-disabled tools"),
  );
}

function enabledHintTexts(request: ModelRequest): string[] {
  return systemTexts(request).filter((text) =>
    text.startsWith("User-enabled tools"),
  );
}

function messageTexts(session: InMemorySession): string[] {
  return session.messages.map((message) => {
    if (typeof message.content === "string") return message.content;
    return (message.content ?? [])
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
  });
}

test("disabling tools removes them from the next request and adds a model-only hint", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-"));
  const bash = makeTool("bash");
  const ext = makeTool("ext_tool");
  const mcp = makeTool("mcp__srv__tool", { mcpServer: { name: "srv" } });
  const tools = [bash, ext, mcp];
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider(
    [{ text: "one" }, { text: "two" }, { text: "three" }, { text: "four" }],
    { respond: capture(requests) },
  );
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools,
    codeMode: { enabled: true, mode: "direct" },
    backgroundTasks: null,
  });
  const session = new InMemorySession("toggle-session", workspace);
  const signal = new AbortController().signal;

  await runtime.runAgentTurn("turn one", session, signal);
  assert.deepEqual(toolNames(requests[0]).sort(), [
    "bash",
    "execute",
    "ext_tool",
    "mcp__srv__tool",
  ]);
  assert.deepEqual(hintTexts(requests[0]), []);

  runtime.setDisabledTools(["bash", "ext_tool", "mcp__srv__tool"]);
  runtime.setTools(tools);
  await runtime.runAgentTurn("turn two", session, signal);
  assert.deepEqual(toolNames(requests[1]), ["execute"]);
  assert.deepEqual(hintTexts(requests[1]), [
    "User-disabled tools (unavailable, do not call): bash, ext_tool, mcp__srv__tool.",
  ]);
  assert.ok(
    !messageTexts(session).some((text) => text.includes("User-disabled tools")),
    "hint must never be stored in the session transcript",
  );

  runtime.setDisabledTools([]);
  runtime.setTools(tools);
  await runtime.runAgentTurn("turn three", session, signal);
  assert.deepEqual(toolNames(requests[2]).sort(), [
    "bash",
    "execute",
    "ext_tool",
    "mcp__srv__tool",
  ]);
  assert.deepEqual(hintTexts(requests[2]), []);
  assert.deepEqual(enabledHintTexts(requests[2]), [
    "User-enabled tools (available again): bash, ext_tool, mcp__srv__tool.",
  ]);

  await runtime.runAgentTurn("turn four", session, signal);
  assert.deepEqual(enabledHintTexts(requests[3]), []);
  assert.ok(
    !messageTexts(session).some((text) => text.includes("User-enabled tools")),
    "enabled hint must never be stored in the session transcript",
  );
});

test("re-disabling a tool before the next request drops it from the enabled hint", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-redisable-"));
  const bash = makeTool("bash");
  const read = makeTool("read");
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider(
    [{ text: "one" }, { text: "two" }, { text: "three" }, { text: "four" }],
    { respond: capture(requests) },
  );
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: [bash, read],
    codeMode: { enabled: false },
    backgroundTasks: null,
  });
  const session = new InMemorySession("redisable-session", workspace);
  const signal = new AbortController().signal;

  await runtime.runAgentTurn("turn one", session, signal);
  runtime.setDisabledTools(["bash", "read"]);
  runtime.setTools([bash, read]);
  await runtime.runAgentTurn("turn two", session, signal);
  assert.deepEqual(hintTexts(requests[1]), [
    "User-disabled tools (unavailable, do not call): bash, read.",
  ]);

  runtime.setDisabledTools([]);
  runtime.setTools([bash, read]);
  runtime.setDisabledTools(["read"]);
  runtime.setTools([bash, read]);
  await runtime.runAgentTurn("turn three", session, signal);
  assert.deepEqual(hintTexts(requests[2]), [
    "User-disabled tools (unavailable, do not call): read.",
  ]);
  assert.deepEqual(enabledHintTexts(requests[2]), [
    "User-enabled tools (available again): bash.",
  ]);

  await runtime.runAgentTurn("turn four", session, signal);
  assert.deepEqual(enabledHintTexts(requests[3]), []);
});

test("a direct call to a disabled tool returns TOOL_DISABLED_BY_USER without executing", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-backstop-"));
  const bash = makeTool("bash");
  const read = makeTool("read");
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider(
    [
      {
        toolCalls: [
          { id: "c1", name: "bash", arguments: { command: "echo hi" } },
        ],
      },
      { text: "done" },
    ],
    { respond: capture(requests) },
  );
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: [bash, read],
    disabledTools: ["bash"],
    codeMode: { enabled: false },
    backgroundTasks: null,
  });
  const session = new InMemorySession("backstop-session", workspace);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  assert.equal(bash.runs, 0, "disabled tool must never execute");
  assert.ok(!toolNames(requests[0]).includes("bash"));
  const result = session.messages.find(
    (message) => message.role === "tool" && message.toolCallId === "c1",
  );
  assert.equal(result?.isError, true);
  assert.equal(
    result?.role === "tool" ? result.content : "",
    toolDisabledMessage("bash"),
  );
});

test("an alias call to a disabled tool is blocked and the alias target never runs", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-alias-"));
  const shell = makeTool("shell");
  const provider = new FakeProvider([
    {
      toolCalls: [
        { id: "a1", name: "bash", arguments: { command: "echo hi" } },
      ],
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: [shell],
    disabledTools: ["bash"],
    codeMode: { enabled: false },
    backgroundTasks: null,
  });
  const session = new InMemorySession("alias-session", workspace);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  assert.equal(shell.runs, 0, "alias target must never execute");
  const result = session.messages.find(
    (message) => message.role === "tool" && message.toolCallId === "a1",
  );
  assert.equal(result?.isError, true);
  assert.equal(
    result?.role === "tool" ? result.content : "",
    toolDisabledMessage("bash"),
  );
});

test("the Bash alias is blocked when bash is disabled and the alias target never runs", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-bash-alias-"));
  const shell = makeTool("shell");
  const provider = new FakeProvider([
    {
      toolCalls: [
        { id: "b1", name: "Bash", arguments: { command: "echo hi" } },
      ],
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: [shell],
    disabledTools: ["bash"],
    codeMode: { enabled: false },
    backgroundTasks: null,
  });
  const session = new InMemorySession("bash-alias-session", workspace);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  assert.equal(shell.runs, 0, "alias target must never execute");
  const result = session.messages.find(
    (message) => message.role === "tool" && message.toolCallId === "b1",
  );
  assert.equal(result?.isError, true);
  assert.equal(
    result?.role === "tool" ? result.content : "",
    toolDisabledMessage("bash"),
  );
});

test("disabling synthetic execute removes it from the offered tools and blocks calls", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-execute-"));
  const read = makeTool("read");
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider(
    [
      {
        toolCalls: [
          { id: "e1", name: "execute", arguments: { code: "return 1;" } },
        ],
      },
      { text: "done" },
    ],
    { respond: capture(requests) },
  );
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: [read],
    disabledTools: ["execute"],
    codeMode: { enabled: true, mode: "direct" },
    backgroundTasks: null,
  });
  const session = new InMemorySession("execute-session", workspace);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  assert.deepEqual(toolNames(requests[0]), ["read"]);
  const result = session.messages.find(
    (message) => message.role === "tool" && message.toolCallId === "e1",
  );
  assert.equal(result?.isError, true);
  assert.equal(
    result?.role === "tool" ? result.content : "",
    toolDisabledMessage("execute"),
  );
});

test("Code Mode scripts cannot reach a disabled tool and the implementation never runs", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-codemode-"));
  const bash = makeTool("bash");
  const read = makeTool("read");
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "cm1",
          name: "execute",
          arguments: {
            code: "return await tools.bash({ command: 'echo hi' });",
          },
        },
      ],
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: [bash, read],
    disabledTools: ["bash"],
    codeMode: { enabled: true, mode: "direct" },
    backgroundTasks: null,
  });
  const session = new InMemorySession("codemode-session", workspace);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  assert.equal(bash.runs, 0, "disabled tool must never execute in scripts");
  const result = session.messages.find(
    (message) => message.role === "tool" && message.toolCallId === "cm1",
  );
  assert.equal(result?.isError, true);
  assert.equal(
    result?.role === "tool" ? result.content : "",
    toolDisabledMessage("bash"),
  );
});

test("Code Mode execute catalog and script search omit a disabled tool", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-catalog-"));
  const bash = makeTool("bash");
  const read = makeTool("read");
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider(
    [
      {
        toolCalls: [
          {
            id: "cat1",
            name: "execute",
            arguments: {
              code: 'const r = await search("bash"); return r.items;',
            },
          },
        ],
      },
      { text: "done" },
    ],
    { respond: capture(requests) },
  );
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: [bash, read],
    disabledTools: ["bash"],
    codeMode: { enabled: true, mode: "execute" },
    backgroundTasks: null,
  });
  const session = new InMemorySession("catalog-session", workspace);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  const catalog = systemTexts(requests[0])
    .map((text) => {
      const at = text.indexOf("Code Mode tools");
      return at === -1 ? "" : text.slice(at);
    })
    .find((text) => text.length > 0);
  assert.ok(catalog, "execute mode renders the Code Mode catalog");
  assert.ok(!catalog.includes("bash"), `catalog must omit bash: ${catalog}`);
  assert.ok(catalog.includes("read"), `catalog keeps read: ${catalog}`);
  const result = session.messages.find(
    (message) => message.role === "tool" && message.toolCallId === "cat1",
  );
  assert.notEqual(result?.isError, true);
  assert.equal(result?.role === "tool" ? result.content : "", "[]");
  assert.equal(bash.runs, 0);
});

test("a tool toggled off while a Code Mode script runs is blocked with TOOL_DISABLED_BY_USER", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-midturn-"));
  const bash = makeTool("bash");
  let runtimeRef: AgentRuntime | undefined;
  const toggleTool = makeTool("toggle_tool");
  toggleTool.execute = async (call: ToolCall): Promise<ToolResult> => {
    toggleTool.runs += 1;
    runtimeRef?.setDisabledTools(["bash"]);
    return { toolCallId: call.id, name: "toggle_tool", content: "toggled" };
  };
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "mid1",
          name: "execute",
          arguments: {
            code: "await tools.toggle_tool({}); return await tools.bash({ command: 'echo hi' });",
          },
        },
      ],
    },
    { text: "done" },
  ]);
  runtimeRef = new AgentRuntime({
    provider,
    workspace,
    tools: [toggleTool, bash],
    codeMode: { enabled: true, mode: "direct" },
    backgroundTasks: null,
  });
  const session = new InMemorySession("midturn-session", workspace);
  await runtimeRef.runAgentTurn("go", session, new AbortController().signal);

  assert.equal(bash.runs, 0, "disabled tool must never execute");
  const result = session.messages.find(
    (message) => message.role === "tool" && message.toolCallId === "mid1",
  );
  assert.equal(result?.isError, true);
  assert.ok(
    (result?.role === "tool" ? result.content : "").startsWith(
      toolDisabledMessage("bash"),
    ),
    `expected disabled error prefix, got: ${result?.role === "tool" ? result.content : ""}`,
  );
});

test("boot generate() filters disabled tools from the offered list", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-generate-"));
  const bash = makeTool("bash");
  const read = makeTool("read");
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider([{ text: "btw answer" }], {
    respond: capture(requests),
  });
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: [bash, read],
    disabledTools: ["bash"],
    codeMode: { enabled: false },
    backgroundTasks: null,
  });
  const session = new InMemorySession("generate-session", workspace);
  await runtime.generate(
    "side question",
    session,
    new AbortController().signal,
    {
      tools: runtime.getTools(),
    },
  );
  assert.deepEqual(toolNames(requests[0]), ["read"]);
});

test("tool_search never returns, loads, or offers a disabled deferred tool", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-search-"));
  const secret = makeTool("secret_tool", {
    exposure: "deferred",
    description: "Secret deferred capability",
  });
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider(
    [
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "secret" },
          },
        ],
      },
      { text: "done" },
    ],
    { respond: capture(requests) },
  );
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: [secret, toolSearchTool],
    disabledTools: ["secret_tool"],
    codeMode: { enabled: true, mode: "direct" },
    backgroundTasks: null,
  });
  assert.deepEqual(runtime.activateTools(["secret_tool"]), []);
  const session = new InMemorySession("search-session", workspace);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  const searchResult = session.messages.find(
    (message) => message.role === "tool" && message.toolCallId === "s1",
  );
  assert.notEqual(searchResult?.isError, true);
  assert.match(
    searchResult?.role === "tool" ? searchResult.content : "",
    /No matching tools found/,
  );
  assert.ok(!toolNames(requests[1]).includes("secret_tool"));
  assert.equal(secret.runs, 0);
});

test("an already-loaded deferred tool disappears when disabled and returns when re-enabled", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-loaded-"));
  const later = makeTool("later_tool", {
    exposure: "deferred",
    description: "Later capability",
  });
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider(
    [
      // turn 1: load the deferred tool
      {
        toolCalls: [
          { id: "l1", name: "tool_search", arguments: { query: "later" } },
        ],
      },
      { text: "loaded" },
      // turn 2: call the loaded tool
      { toolCalls: [{ id: "l2", name: "later_tool", arguments: {} }] },
      { text: "used" },
      // turn 3: disabled, no call
      { text: "after disable" },
      // turn 4: re-enabled, call again
      { toolCalls: [{ id: "l3", name: "later_tool", arguments: {} }] },
      { text: "after enable" },
    ],
    { respond: capture(requests) },
  );
  const allTools = [later, toolSearchTool];
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: allTools,
    codeMode: { enabled: true, mode: "direct" },
    backgroundTasks: null,
  });
  const session = new InMemorySession("loaded-session", workspace);
  const signal = new AbortController().signal;

  await runtime.runAgentTurn("load it", session, signal);
  await runtime.runAgentTurn("use it", session, signal);
  assert.equal(later.runs, 1);

  runtime.setDisabledTools(["later_tool"]);
  runtime.setTools([toolSearchTool]);
  await runtime.runAgentTurn("now disabled", session, signal);
  // turn 3's request is index 4 (two requests per tool-using turn)
  assert.ok(!toolNames(requests[4]).includes("later_tool"));
  assert.deepEqual(hintTexts(requests[4]), [
    "User-disabled tools (unavailable, do not call): later_tool.",
  ]);

  runtime.setDisabledTools([]);
  runtime.setTools(allTools);
  await runtime.runAgentTurn("now enabled", session, signal);
  assert.ok(toolNames(requests[5]).includes("later_tool"));
  assert.deepEqual(enabledHintTexts(requests[5]), [
    "User-enabled tools (available again): later_tool.",
  ]);
  assert.equal(later.runs, 2);
});

test("disabled tools stay excluded after a toolset refresh (extension reload / MCP reconnect)", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-reload-"));
  const bash = makeTool("bash");
  const mcp = makeTool("mcp__srv__tool", { mcpServer: { name: "srv" } });
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider([{ text: "after reload" }], {
    respond: capture(requests),
  });
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: [bash, mcp],
    codeMode: { enabled: false },
    backgroundTasks: null,
  });
  runtime.setDisabledTools(["bash", "mcp__srv__tool"]);
  // Simulate the refresh every reload / MCP tools_changed / trust change runs.
  runtime.setTools([bash, mcp]);
  const session = new InMemorySession("reload-session", workspace);
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  assert.deepEqual(toolNames(requests[0]), []);
  assert.deepEqual(hintTexts(requests[0]), [
    "User-disabled tools (unavailable, do not call): bash, mcp__srv__tool.",
  ]);
});

test("disabled MCP tools are not advertised in the MCP server list or instructions", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-mcp-prompt-"));
  const mcp = makeTool("mcp__srv__find", {
    exposure: "deferred",
    description: "Server tools.",
    mcpServer: {
      name: "srv",
      description: "Server description",
      instructions: "SERVER_INSTRUCTIONS_MUST_NOT_LEAK",
    },
  });
  const requests: ModelRequest[] = [];
  const runtime = new AgentRuntime({
    provider: new FakeProvider([{ text: "done" }], {
      respond: capture(requests),
    }),
    workspace,
    tools: [mcp],
    disabledTools: ["mcp__srv__find"],
    codeMode: { mode: "direct" },
    backgroundTasks: null,
  });
  await runtime.runAgentTurn(
    "hi",
    new InMemorySession("mcp-disabled-session", workspace),
    new AbortController().signal,
  );

  const all = requests[0]
    .messages!.map((message) =>
      typeof message.content === "string"
        ? message.content
        : (message.content ?? [])
            .map((part) => (part.type === "text" ? part.text : ""))
            .join(""),
    )
    .join("\n");
  assert.ok(!all.includes("MCP servers:"));
  assert.ok(!all.includes("Server description"));
  assert.ok(!all.includes("SERVER_INSTRUCTIONS_MUST_NOT_LEAK"));
});

test("toggling a disabled alias target off and on keeps the tool blocked while off", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-toggle-target-"));
  const shell = makeTool("shell");
  const provider = new FakeProvider([
    {
      toolCalls: [
        { id: "t1", name: "bash", arguments: { command: "echo hi" } },
      ],
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: [shell],
    disabledTools: ["shell"],
    codeMode: { enabled: false },
    backgroundTasks: null,
  });
  const session = new InMemorySession("target-session", workspace);
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  assert.equal(shell.runs, 0);
  const result = session.messages.find(
    (message) => message.role === "tool" && message.toolCallId === "t1",
  );
  assert.equal(result?.isError, true);
});
