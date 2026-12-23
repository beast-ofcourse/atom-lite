// Contract: in direct mode, MCP servers whose effective tools are not all
// direct are listed at the tail of the request as a system message (never in
// the leading system prompt) with their reach mechanism and description;
// hybrid/execute omit the list; setTools changes appear on the next request
// without rewriting the leading prompt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { ContextManager } from "../../dist/context/manager.js";
import { McpServerConfigSchema } from "../../dist/config/schema.js";
import { McpManager } from "../../dist/mcp/manager.js";
import { createMcpTools } from "../../dist/mcp/tools.js";
import type { McpTransportHandlers } from "../../dist/mcp/types.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { Tool, ToolCall, ToolResult } from "../../dist/tools/types.js";
import type { ModelRequest } from "../../dist/types.js";

const isolatedHome = mkdtempSync(join(tmpdir(), "atom-test-home-"));
process.env.HOME = isolatedHome;
process.env.XDG_CONFIG_HOME = join(isolatedHome, ".config");
process.env.PI_CODING_AGENT_DIR = join(isolatedHome, ".pi-agent");

function mcpTool(
  server: string,
  name: string,
  options: {
    exposure?: Tool["exposure"];
    description?: string;
  } = {},
): Tool {
  return {
    definition: {
      name: `mcp__${server}__${name}`,
      description: `${name} tool`,
      parameters: { type: "object", properties: {} },
    },
    ...(options.exposure !== undefined ? { exposure: options.exposure } : {}),
    mcpServer: {
      name: server,
      ...(options.description !== undefined
        ? { description: options.description }
        : {}),
    },
    async execute(call: ToolCall): Promise<ToolResult> {
      return { toolCallId: call.id, name: call.name, content: "ok" };
    },
  };
}

function createRuntime(
  tools: Tool[],
  mode: "direct" | "hybrid" | "execute" = "direct",
) {
  const workspace = mkdtempSync(join(tmpdir(), "mcp-prompt-"));
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider([], {
    respond: (request) => {
      requests.push(request);
      return { text: "done" };
    },
  });
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools,
    codeMode: { mode },
  });
  return { runtime, requests, workspace };
}

function textOf(message: { content?: unknown }): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part: { type?: string; text?: string }) =>
      part?.type === "text" ? (part.text ?? "") : "",
    )
    .join("");
}

function mcpLists(request: ModelRequest): string[] {
  return request.messages
    .filter((message) => message.role === "system")
    .map(textOf)
    .filter((text) => text.startsWith("MCP servers:"));
}

async function runTurn(
  runtime: AgentRuntime,
  workspace: string,
  session?: InMemorySession,
): Promise<string> {
  const active = session ?? new InMemorySession("s", workspace);
  return runtime.runAgentTurn("hi", active, new AbortController().signal);
}

test("a deferred MCP server is listed as a trailing system message in direct mode", async () => {
  const { runtime, requests, workspace } = createRuntime([
    mcpTool("app", "search", {
      exposure: "deferred",
      description: "App tools",
    }),
  ]);
  await runTurn(runtime, workspace);

  const request = requests[0]!;
  const last = request.messages[request.messages.length - 1]!;
  assert.equal(last.role, "system");
  assert.equal(
    textOf(last),
    "MCP servers:\n- mcp__app (tool_search): App tools.",
  );
  assert.deepEqual(mcpLists(request), [textOf(last)]);

  const leading = textOf(request.messages[0]!);
  assert.ok(!leading.includes("MCP servers:"));
  assert.ok(!leading.includes("App tools"));
  assert.ok(
    !(request.tools ?? []).some((tool) => tool.name === "mcp__app__search"),
  );
});

test("a codemode MCP server is listed with codemode", async () => {
  const { runtime, requests, workspace } = createRuntime([
    mcpTool("app", "run", {
      exposure: "codemode",
      description: "Script tools",
    }),
  ]);
  await runTurn(runtime, workspace);

  assert.deepEqual(mcpLists(requests[0]!), [
    "MCP servers:\n- mcp__app (codemode): Script tools.",
  ]);
});

test("mixed direct+deferred servers are listed while all-direct, hidden-only, and direct+hidden are omitted", async () => {
  const { runtime, requests, workspace } = createRuntime([
    mcpTool("mixed", "a", {
      exposure: "direct",
      description: "Mixed server",
    }),
    mcpTool("mixed", "b", { exposure: "deferred" }),
    mcpTool("direct", "a", {
      exposure: "direct",
      description: "Direct only",
    }),
    mcpTool("direct", "b", { exposure: "direct" }),
    mcpTool("hidden", "a", {
      exposure: "hidden",
      description: "Hidden only",
    }),
    mcpTool("hidden", "b", { exposure: "hidden" }),
    mcpTool("directHidden", "a", {
      exposure: "direct",
      description: "Direct and hidden",
    }),
    mcpTool("directHidden", "b", { exposure: "hidden" }),
  ]);
  await runTurn(runtime, workspace);

  assert.deepEqual(mcpLists(requests[0]!), [
    "MCP servers:\n- mcp__mixed (tool_search): Mixed server.",
  ]);
});

test("deferred+codemode lists both mechanisms, normalizes descriptions, and falls back to the server name", async () => {
  const { runtime, requests, workspace } = createRuntime([
    mcpTool("combo", "a", {
      exposure: "deferred",
      description: "  Combo tools...  ",
    }),
    mcpTool("combo", "b", { exposure: "codemode" }),
    mcpTool("bare", "a", { exposure: "deferred" }),
    mcpTool("override", "a", {
      exposure: "direct",
      description: "Overridden to direct",
    }),
  ]);
  await runTurn(runtime, workspace);

  assert.deepEqual(mcpLists(requests[0]!), [
    [
      "MCP servers:",
      "- mcp__bare (tool_search): MCP server bare.",
      "- mcp__combo (tool_search, codemode): Combo tools.",
    ].join("\n"),
  ]);
});

test("hybrid and execute surfaces omit the MCP server list", async () => {
  for (const mode of ["hybrid", "execute"] as const) {
    const { runtime, requests, workspace } = createRuntime(
      [
        mcpTool("app", "search", {
          exposure: "deferred",
          description: "App tools",
        }),
      ],
      mode,
    );
    await runTurn(runtime, workspace);

    assert.deepEqual(mcpLists(requests[0]!), [], mode);
    const all = requests[0]!.messages.map(textOf).join("\n");
    assert.ok(!all.includes("MCP servers:"), mode);
    assert.ok(!all.includes("mcp__app"), mode);
  }
});

test("setTools updates the trailing list on the next request without rewriting the leading system prompt", async () => {
  const { runtime, requests, workspace } = createRuntime([
    mcpTool("app", "search", {
      exposure: "deferred",
      description: "Old tools.",
    }),
  ]);
  const session = new InMemorySession("s", workspace);
  await runTurn(runtime, workspace, session);
  const leading = requests[0]!.messages[0]!;

  runtime.setTools([
    mcpTool("app", "search", {
      exposure: "codemode",
      description: "New tools...",
    }),
  ]);
  await runTurn(runtime, workspace, session);

  assert.deepEqual(requests[1]!.messages[0], leading);
  assert.ok(!textOf(leading).includes("MCP servers:"));
  assert.deepEqual(mcpLists(requests[0]!), [
    "MCP servers:\n- mcp__app (tool_search): Old tools.",
  ]);
  assert.deepEqual(mcpLists(requests[1]!), [
    "MCP servers:\n- mcp__app (codemode): New tools.",
  ]);
  const last = requests[1]!.messages[requests[1]!.messages.length - 1]!;
  assert.equal(textOf(last), "MCP servers:\n- mcp__app (codemode): New tools.");

  runtime.setTools([
    mcpTool("app", "search", {
      exposure: "direct",
      description: "Direct now",
    }),
  ]);
  await runTurn(runtime, workspace, session);
  assert.deepEqual(mcpLists(requests[2]!), []);
  assert.deepEqual(requests[2]!.messages[0], leading);
});

function fakeTransportFactory(state: {
  servers: Record<
    string,
    { tools?: Array<{ name: string }>; instructions?: string }
  >;
}) {
  class FakeTransport {
    name: string;
    handlers: McpTransportHandlers | undefined;
    constructor(name: string) {
      this.name = name;
    }
    setHandlers(handlers: McpTransportHandlers) {
      this.handlers = handlers;
    }
    async start() {}
    send(raw: unknown) {
      const message = raw as { id?: number | string; method?: string };
      const server = state.servers[this.name];
      if (message.method === "initialize") {
        queueMicrotask(() =>
          this.handlers?.onMessage({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              serverInfo: { name: this.name },
              ...(server?.instructions !== undefined
                ? { instructions: server.instructions }
                : {}),
            },
          }),
        );
      } else if (message.method === "tools/list") {
        queueMicrotask(() =>
          this.handlers?.onMessage({
            jsonrpc: "2.0",
            id: message.id,
            result: { tools: server?.tools ?? [] },
          }),
        );
      }
    }
    async close() {}
    stderrText() {
      return "";
    }
  }
  return (name: string) => new FakeTransport(name);
}

test("real McpTool metadata renders configured and instruction descriptions", async () => {
  const state = {
    servers: {
      app: {
        tools: [{ name: "find" }],
      },
      script: {
        instructions: "Script instructions\nMore details",
        tools: [{ name: "run" }],
      },
      plain: { tools: [{ name: "ping" }] },
      secret: { tools: [{ name: "whisper" }] },
    },
  };
  const manager = new McpManager({
    servers: {
      app: McpServerConfigSchema.parse({
        command: "fake",
        exposure: "deferred",
        description: "Application tools",
      }),
      script: McpServerConfigSchema.parse({
        command: "fake",
        exposure: "codemode",
      }),
      plain: McpServerConfigSchema.parse({
        command: "fake",
        codemode: false,
      }),
      secret: McpServerConfigSchema.parse({
        command: "fake",
        exposure: "hidden",
      }),
    },
    transportFactory: fakeTransportFactory(state),
  });
  try {
    await manager.syncTools();
    const { runtime, requests, workspace } = createRuntime(
      createMcpTools(manager),
    );
    await runTurn(runtime, workspace);

    const request = requests[0]!;
    assert.deepEqual(mcpLists(request), [
      [
        "MCP servers:",
        "- mcp__app (tool_search): Application tools.",
        "- mcp__script (codemode): Script instructions.",
      ].join("\n"),
    ]);
    const names = (request.tools ?? []).map((tool) => tool.name);
    assert.ok(names.includes("mcp__plain__ping"));
    assert.ok(!names.includes("mcp__app__find"));
    assert.ok(!names.includes("mcp__script__run"));
    assert.ok(!names.includes("mcp__secret__whisper"));
  } finally {
    await manager.close();
  }
});

test("ContextManager appends mcpServers after existing static messages and skips empty values", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "mcp-prompt-cm-"));
  const cm = new ContextManager({
    systemPrompt: "STABLE SYSTEM PROMPT",
    maxInputTokens: null,
    reserveOutputTokens: 4096,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: new FakeProvider([]),
    model: "m",
    userInstructionsPath: join(workspace, "missing-AGENTS.md"),
  });
  const history = [
    { role: "user" as const, content: [{ type: "text" as const, text: "q" }] },
  ];

  cm.setStaticContext({
    goal: "GOAL",
    ledger: "LEDGER",
    files: "a.txt",
    time: "TIME",
    mcpServers: "MCP servers:\n- mcp__app (deferred): App.",
  });
  const messages = await cm.build(workspace, history);
  assert.deepEqual(
    messages.map((message) => textOf(message)),
    [
      "STABLE SYSTEM PROMPT",
      "q",
      "GOAL",
      "LEDGER",
      "Active files:\na.txt",
      "TIME",
      "MCP servers:\n- mcp__app (deferred): App.",
    ],
  );

  cm.setStaticContext({ mcpServers: null });
  const withoutList = await cm.build(workspace, history);
  assert.deepEqual(
    withoutList.map((message) => textOf(message)),
    ["STABLE SYSTEM PROMPT", "q"],
  );
});
