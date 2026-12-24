import { test } from "node:test";
import assert from "node:assert/strict";
import { McpManager } from "../../dist/mcp/manager.js";
import { McpServerConfigSchema } from "../../dist/config/schema.js";
import { createMcpTools } from "../../dist/mcp/tools.js";
import { createMcpHttpFixture } from "../fixtures/mcp-http-fixture.mjs";

function cfg(overrides: Record<string, unknown> = {}) {
  return McpServerConfigSchema.parse({
    protocol: "legacy",
    startupTimeoutMs: 5000,
    callTimeoutMs: 5000,
    ...overrides,
  });
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test("remote server over JSON Streamable HTTP: discovery, headers, session, execution", async () => {
  const fixture: any = createMcpHttpFixture({});
  const { url } = await fixture.listen();
  const manager = new McpManager({
    servers: {
      remote: cfg({
        url,
        headers: { "X-Api-Key": "header-secret" },
      }),
    },
  });
  try {
    const tools = await manager.syncTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ["mcp__remote__echo"],
    );
    const status = manager.status()[0];
    assert.equal(status.state, "ready");
    assert.equal(status.transport, "http");
    assert.equal(status.toolCount, 1);

    const [tool] = createMcpTools(manager);
    const res = await tool.execute(
      { id: "1", name: tool.definition.name, arguments: { text: "hi" } },
      { workspace: "/tmp", signal: new AbortController().signal } as any,
    );
    assert.equal(res.content, "echo:hi");

    const initialize = fixture.state.requests.find(
      (r: any) => r.json?.method === "initialize",
    );
    assert.equal(initialize.headers["x-api-key"], "header-secret");
    const later = fixture.state.requests.filter(
      (r: any) => r.json?.method === "tools/list",
    )[0];
    assert.equal(later.headers["mcp-session-id"], "session-1");
  } finally {
    await manager.close();
    await fixture.close();
  }
  assert.ok(
    fixture.state.requests.some((r: any) => r.method === "DELETE"),
    "session terminated on close",
  );
});

test("SSE-framed responses connect and execute", async () => {
  const fixture: any = createMcpHttpFixture({ sse: true });
  const { url } = await fixture.listen();
  const manager = new McpManager({ servers: { remote: cfg({ url }) } });
  try {
    const tools = await manager.syncTools();
    assert.equal(tools.length, 1);
    const result: any = await manager.callTool("remote", "echo", {
      text: "sse",
    });
    assert.equal(result.content[0].text, "echo:sse");
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("default Code Mode exposure requests raw tools from non-loopback servers", async () => {
  const fixture: any = createMcpHttpFixture({});
  const { port } = await fixture.listen();
  const fetchFn = ((input: any, init: any) =>
    fetch(String(input).replace("mcp.example.test", "127.0.0.1"), init)) as any;
  const manager = new McpManager({
    servers: {
      remote: cfg({ url: `http://mcp.example.test:${port}/mcp` }),
    },
    fetchFn,
  });
  try {
    await manager.syncTools();
    assert.equal(manager.status()[0].state, "ready");
    const initialize = fixture.state.requests.find(
      (r: any) => r.json?.method === "initialize",
    );
    assert.match(initialize.url, /codemode=false/);
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("a server rejecting the Code Mode parameter is retried at the configured URL", async () => {
  const fixture: any = createMcpHttpFixture({ codemodeReject: true });
  const { port } = await fixture.listen();
  const fetchFn = ((input: any, init: any) =>
    fetch(String(input).replace("mcp.example.test", "127.0.0.1"), init)) as any;
  const manager = new McpManager({
    servers: {
      remote: cfg({ url: `http://mcp.example.test:${port}/mcp` }),
    },
    fetchFn,
  });
  try {
    await manager.syncTools();
    assert.equal(manager.status()[0].state, "ready");
    const initializes = fixture.state.requests.filter(
      (r: any) => r.json?.method === "initialize",
    );
    assert.equal(initializes.length, 2);
    assert.match(initializes[0].url, /codemode=false/);
    assert.doesNotMatch(initializes[1].url, /codemode=/);
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("direct exposure and an explicit codemode parameter are never rewritten", async () => {
  const fixture: any = createMcpHttpFixture({});
  const { port } = await fixture.listen();
  const fetchFn = ((input: any, init: any) =>
    fetch(String(input).replace("mcp.example.test", "127.0.0.1"), init)) as any;
  const direct = new McpManager({
    servers: {
      remote: cfg({
        url: `http://mcp.example.test:${port}/mcp`,
        exposure: "direct",
      }),
    },
    fetchFn,
  });
  await direct.syncTools();
  assert.equal(direct.status()[0].state, "ready");
  await direct.close();

  const explicit = new McpManager({
    servers: {
      remote: cfg({ url: `http://mcp.example.test:${port}/mcp?codemode=true` }),
    },
    fetchFn,
  });
  await explicit.syncTools();
  assert.equal(explicit.status()[0].state, "ready");
  await explicit.close();
  await fixture.close();

  const initializes = fixture.state.requests.filter(
    (r: any) => r.json?.method === "initialize",
  );
  assert.ok(initializes.every((r: any) => !/codemode=false/.test(r.url)));
  assert.match(initializes.at(-1).url, /codemode=true/);
});

test("malformed tools are skipped without dropping valid ones", async () => {
  const fixture: any = createMcpHttpFixture({
    tools: [
      { name: "good", inputSchema: { type: "object", properties: {} } },
      { name: "", inputSchema: { type: "object" } },
      { name: "bad-schema", inputSchema: "not-an-object" },
      { name: "also-good" },
    ],
  });
  const { url } = await fixture.listen();
  const manager = new McpManager({ servers: { remote: cfg({ url }) } });
  try {
    const tools = await manager.syncTools();
    assert.deepEqual(tools.map((t) => t.remoteName).sort(), [
      "also-good",
      "good",
    ]);
    assert.deepEqual(
      tools.find((t) => t.remoteName === "also-good")?.inputSchema,
      { type: "object", properties: {} },
    );
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("requiresApproval gates remote calls in the direct path", async () => {
  const fixture: any = createMcpHttpFixture({});
  const { url } = await fixture.listen();
  const manager = new McpManager({
    servers: { remote: cfg({ url, requiresApproval: true }) },
  });
  try {
    await manager.syncTools();
    const [tool] = createMcpTools(manager);
    const denied = await tool.execute(
      { id: "1", name: tool.definition.name, arguments: { text: "x" } },
      {
        workspace: "/tmp",
        signal: new AbortController().signal,
        approvals: {
          mode: "ask",
          isTrusted: () => false,
          trustSession: () => {},
          nonInteractive: false,
          handler: async () => "deny",
        },
      } as any,
    );
    assert.equal(denied.isError, true);
    assert.match(denied.content, /MCP_APPROVAL_REQUIRED/);
    const calls = fixture.state.requests.filter(
      (r: any) => r.json?.method === "tools/call",
    );
    assert.equal(calls.length, 0);
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("tools/list_changed over the GET stream refreshes without reconnecting", async () => {
  const fixture: any = createMcpHttpFixture({ sseStream: true });
  const { url } = await fixture.listen();
  const manager = new McpManager({ servers: { remote: cfg({ url }) } });
  try {
    await manager.syncTools();
    assert.equal(manager.tools().length, 1);
    await tick(50);
    fixture.state.tools = [
      ...fixture.state.tools,
      { name: "extra", inputSchema: { type: "object", properties: {} } },
    ];
    fixture.pushNotification("notifications/tools/list_changed", {});
    await tick(100);
    assert.deepEqual(
      manager
        .tools()
        .map((t) => t.remoteName)
        .sort(),
      ["echo", "extra"],
    );
    assert.equal(fixture.state.initializeCount, 1);
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("expired legacy sessions reconnect and retry the call once", async () => {
  const fixture: any = createMcpHttpFixture({
    expireSessionIds: ["session-1"],
  });
  const { url } = await fixture.listen();
  const manager = new McpManager({ servers: { remote: cfg({ url }) } });
  try {
    await manager.syncTools();
    const result: any = await manager.callTool("remote", "echo", {
      text: "again",
    });
    assert.equal(result.content[0].text, "echo:again");
    assert.equal(fixture.state.initializeCount, 2);
    assert.equal(manager.status()[0].state, "ready");
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("redirects to another origin never forward credentials or custom headers", async () => {
  const target: any = createMcpHttpFixture({});
  const { url: targetUrl } = await target.listen();
  const source: any = createMcpHttpFixture({
    redirectTarget: targetUrl.replace(/\/mcp$/, "/target"),
  });
  const { url } = await source.listen();
  const manager = new McpManager({
    servers: {
      remote: cfg({
        url: url.replace(/\/mcp$/, "/redirect"),
        headers: {
          Authorization: "Bearer hop-secret",
          "X-Custom": "hop-value",
        },
        oauth: false,
      }),
    },
  });
  try {
    await manager.syncTools();
    assert.equal(manager.status()[0].state, "ready");
    const arrived = target.state.requests.filter(
      (r: any) => r.json?.method === "initialize",
    )[0];
    assert.ok(arrived, "initialize reached the redirect target");
    assert.equal(arrived.headers.authorization, undefined);
    assert.equal(arrived.headers["x-custom"], undefined);
  } finally {
    await manager.close();
    await source.close();
    await target.close();
  }
});
