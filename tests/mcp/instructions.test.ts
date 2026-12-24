import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { McpServerConfigSchema } from "../../dist/config/schema.js";
import { McpManager } from "../../dist/mcp/manager.js";
import { createMcpTools } from "../../dist/mcp/tools.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { ModelRequest } from "../../dist/types.js";

function fakeFactory(state: any, transports: Map<string, any>) {
  class FakeTransport {
    name: string;
    handlers: any;
    constructor(name: string) {
      this.name = name;
      transports.set(name, this);
    }
    setHandlers(h: any) {
      this.handlers = h;
    }
    async start() {}
    send(msg: any) {
      const s = state.servers[this.name];
      if (msg.method === "initialize") {
        queueMicrotask(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              serverInfo: { name: this.name },
              ...(s?.instructions !== undefined
                ? { instructions: s.instructions }
                : {}),
            },
          }),
        );
      } else if (msg.method === "tools/list") {
        queueMicrotask(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: s?.tools ?? [] },
          }),
        );
      }
    }
    emitClose() {
      this.handlers?.onClose({ code: 1, signal: null });
    }
    async close() {}
    stderrText() {
      return "";
    }
  }
  return (name: string) => new FakeTransport(name);
}

function cfg(overrides: Record<string, unknown> = {}) {
  return McpServerConfigSchema.parse({
    command: "fake",
    startupTimeoutMs: 1000,
    callTimeoutMs: 1000,
    ...overrides,
  });
}

async function setup(
  servers: Record<string, any>,
  mode: "direct" | "hybrid" | "execute" = "direct",
) {
  const workspace = mkdtempSync(join(tmpdir(), "mcp-instructions-"));
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider([], {
    respond: (request: ModelRequest) => {
      requests.push(request);
      return { text: "done" };
    },
  });
  const transports = new Map<string, any>();
  const manager = new McpManager({
    servers: Object.fromEntries(
      Object.entries(servers).map(
        ([name, s]) => [name, cfg(s.config ?? {})] as any,
      ),
    ) as any,
    transportFactory: fakeFactory(
      {
        servers: Object.fromEntries(
          Object.entries(servers).map(([name, s]) => [
            name,
            { tools: s.tools, instructions: s.instructions },
          ]),
        ),
      },
      transports,
    ),
  });
  await manager.syncTools();
  const runtime = new AgentRuntime({
    provider,
    workspace,
    tools: createMcpTools(manager),
    codeMode: { mode },
  });
  const session = new InMemorySession("s", workspace);
  await runtime.runAgentTurn("hi", session, new AbortController().signal);
  const allText = (requests[0]!.messages as any[])
    .map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    )
    .join("\n");
  return {
    manager,
    runtime,
    requests,
    session,
    workspace,
    allText,
    transports,
  };
}

test("full instructions appear in a labelled block with the server name", async () => {
  const { allText, manager } = await setup({
    app: {
      tools: [{ name: "find" }],
      instructions: "First rule line\nSecond rule line\nThird rule line",
      config: { exposure: "direct" },
    },
  });
  assert.ok(allText.includes("<mcp_instructions>"));
  assert.ok(allText.includes('name="app"'));
  assert.ok(
    allText.includes("First rule line\nSecond rule line\nThird rule line"),
  );
  await manager.close();
});

test("Code Mode servers get the execute path hint; direct servers do not", async () => {
  const { allText, manager } = await setup({
    scripted: {
      tools: [{ name: "run" }],
      instructions: "Script rules",
      config: {},
    },
    plain: {
      tools: [{ name: "ping" }],
      instructions: "Plain rules",
      config: { codemode: false },
    },
  });
  assert.match(allText, /tools\.mcp\.scripted\.run/);
  const plainBlock =
    /<server name="plain">[\s\S]*?<\/server>/.exec(allText)?.[0] ?? "";
  assert.ok(plainBlock.includes("Plain rules"));
  assert.ok(!plainBlock.includes("tools.mcp.plain"), plainBlock);
  await manager.close();
});

test("servers with no reachable tool contribute no instructions", async () => {
  const { allText, manager } = await setup({
    secret: {
      tools: [{ name: "whisper" }],
      instructions: "Hidden rules",
      config: { exposure: "hidden" },
    },
  });
  assert.ok(!allText.includes("Hidden rules"));
  assert.ok(!allText.includes("<mcp_instructions>"));
  await manager.close();
});

test("instruction blocks are ordered by server name", async () => {
  const { allText, manager } = await setup({
    zebra: {
      tools: [{ name: "z" }],
      instructions: "Zebra rules",
      config: { exposure: "direct" },
    },
    alpha: {
      tools: [{ name: "a" }],
      instructions: "Alpha rules",
      config: { exposure: "direct" },
    },
  });
  assert.ok(allText.indexOf('name="alpha"') < allText.indexOf('name="zebra"'));
  await manager.close();
});

test("instructions disappear after failure and return after reconnect", async () => {
  const { manager, runtime, session, requests, transports } = await setup({
    app: {
      tools: [{ name: "find" }],
      instructions: "Vanishing rules",
      config: { exposure: "direct" },
    },
  });
  const textOf = (request: ModelRequest) =>
    (request.messages as any[])
      .map((m) =>
        typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      )
      .join("\n");
  assert.ok(textOf(requests[0]!).includes("Vanishing rules"));

  transports.get("app").emitClose();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(manager.status()[0].state, "failed");
  assert.equal(manager.tools().length, 0);
  runtime.setTools(createMcpTools(manager));
  await runtime.runAgentTurn("again", session, new AbortController().signal);
  assert.ok(!textOf(requests[1]!).includes("Vanishing rules"));

  await manager.reconnect("app");
  assert.equal(manager.tools()[0].instructions, "Vanishing rules");
  runtime.setTools(createMcpTools(manager));
  await runtime.runAgentTurn("third", session, new AbortController().signal);
  assert.ok(textOf(requests[2]!).includes("Vanishing rules"));
  await manager.close();
});
