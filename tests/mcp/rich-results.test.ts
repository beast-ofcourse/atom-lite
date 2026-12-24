import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { McpManager } from "../../dist/mcp/manager.js";
import { McpServerConfigSchema } from "../../dist/config/schema.js";
import { createMcpTools, normalizeMcpResult } from "../../dist/mcp/tools.js";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";

function makeFactory(state: any) {
  class FakeTransport {
    name: string;
    handlers: any;
    constructor(name: string) {
      this.name = name;
    }
    setHandlers(h: any) {
      this.handlers = h;
    }
    async start() {}
    send(msg: any) {
      const s = state.servers[this.name];
      if (msg.method === "initialize")
        queueMicrotask(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              serverInfo: { name: this.name },
            },
          }),
        );
      else if (msg.method === "tools/list")
        queueMicrotask(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: s?.tools ?? [] },
          }),
        );
      else if (msg.method === "tools/call")
        queueMicrotask(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: s?.callResults?.[msg.params.name] ??
              s?.callResult ?? {
                content: [{ type: "text", text: "ok" }],
              },
          }),
        );
    }
    async close() {}
    stderrText() {
      return "";
    }
  }
  return (name: string) => new FakeTransport(name);
}

function serverConfig() {
  return McpServerConfigSchema.parse({
    command: "fake",
    startupTimeoutMs: 1000,
    callTimeoutMs: 1000,
  });
}

async function connectedManager(callResults: Record<string, unknown>) {
  const state = {
    servers: {
      srv: {
        tools: Object.keys(callResults).map((name) => ({ name })),
        callResults,
      },
    },
  };
  const manager = new McpManager({
    servers: { srv: serverConfig() },
    transportFactory: makeFactory(state),
  });
  await manager.syncTools();
  return manager;
}

const ctx = () => ({
  workspace: "/tmp",
  signal: new AbortController().signal,
});

test("text, image and text parts map to ordered text and image results", async () => {
  const manager = await connectedManager({
    t: {
      content: [
        { type: "text", text: "before" },
        { type: "image", mimeType: "image/png", data: PNG },
        { type: "text", text: "after" },
      ],
    },
  });
  const [tool] = createMcpTools(manager);
  const res = await tool.execute(
    { id: "1", name: tool.definition.name, arguments: {} },
    ctx() as any,
  );
  assert.equal(res.isError, false);
  assert.equal(res.content, "before\nafter");
  assert.deepEqual(res.images, [{ data: PNG, mime: "image/png" }]);
  await manager.close();
});

test("structuredContent is preserved directly and returned inside Code Mode", async () => {
  const manager = await connectedManager({
    t: {
      content: [{ type: "text", text: "shape" }],
      structuredContent: { answer: 42, nested: { ok: true } },
    },
  });
  const tools = createMcpTools(manager);
  const [tool] = tools;
  const res = await tool.execute(
    { id: "1", name: tool.definition.name, arguments: {} },
    ctx() as any,
  );
  assert.deepEqual(res.structuredContent, { answer: 42, nested: { ok: true } });

  const runtime = new AgentRuntime({
    provider: new FakeProvider([]),
    workspace: "/tmp",
    tools,
  });
  const value = await runtime.runToolForCodeMode(
    tool.definition.name,
    {},
    { key: "inner-1" },
    { ...ctx(), codeModeImages: [] } as any,
  );
  assert.deepEqual(value, { answer: 42, nested: { ok: true } });
  await manager.close();
});

test("content-only JSON text is parsed for Code Mode but stays verbatim directly", async () => {
  const manager = await connectedManager({
    t: { content: [{ type: "text", text: '{"x":1,"y":[2]}' }] },
  });
  const tools = createMcpTools(manager);
  const [tool] = tools;
  const direct = await tool.execute(
    { id: "1", name: tool.definition.name, arguments: {} },
    ctx() as any,
  );
  assert.equal(direct.content, '{"x":1,"y":[2]}');

  const runtime = new AgentRuntime({
    provider: new FakeProvider([]),
    workspace: "/tmp",
    tools,
  });
  const value = await runtime.runToolForCodeMode(
    tool.definition.name,
    {},
    { key: "inner-2" },
    { ...ctx(), codeModeImages: [] } as any,
  );
  assert.deepEqual(value, { x: 1, y: [2] });
  await manager.close();
});

test("text resources inline, binary resources and audio save to files, links report URIs", async () => {
  const blob = Buffer.from([0, 1, 2, 255]).toString("base64");
  const manager = await connectedManager({
    t: {
      content: [
        {
          type: "resource",
          resource: {
            uri: "mcp://note",
            mimeType: "text/plain",
            text: "inlined note",
          },
        },
        {
          type: "resource",
          resource: {
            uri: "mcp://blob",
            mimeType: "application/octet-stream",
            blob,
          },
        },
        { type: "resource_link", uri: "mcp://linked" },
        { type: "audio", mimeType: "audio/mpeg", data: blob },
      ],
    },
  });
  const [tool] = createMcpTools(manager);
  const res = await tool.execute(
    { id: "1", name: tool.definition.name, arguments: {} },
    ctx() as any,
  );
  assert.match(res.content, /inlined note/);
  assert.match(res.content, /\[resource_link mcp:\/\/linked\]/);
  const savedMatches = [
    ...res.content.matchAll(/saved to (\S+) \((\d+) bytes\)/g),
  ];
  assert.equal(savedMatches.length, 2);
  for (const match of savedMatches) {
    assert.equal(Number(match[2]), 4);
    assert.ok(existsSync(match[1]), match[1]);
    assert.deepEqual([...readFileSync(match[1])], [0, 1, 2, 255]);
  }
  assert.match(res.content, /application\/octet-stream/);
  assert.match(res.content, /audio\/mpeg/);
  await manager.close();
});

test("isError fails the call naming server and tool in both paths", async () => {
  const manager = await connectedManager({
    t: { content: [{ type: "text", text: "server blew up" }], isError: true },
  });
  const tools = createMcpTools(manager);
  const [tool] = tools;
  const direct = await tool.execute(
    { id: "1", name: tool.definition.name, arguments: {} },
    ctx() as any,
  );
  assert.equal(direct.isError, true);
  assert.match(direct.content, /srv\/t/);
  assert.match(direct.content, /server blew up/);

  const runtime = new AgentRuntime({
    provider: new FakeProvider([]),
    workspace: "/tmp",
    tools,
  });
  await assert.rejects(
    () =>
      runtime.runToolForCodeMode(tool.definition.name, {}, { key: "inner-3" }, {
        ...ctx(),
        codeModeImages: [],
      } as any),
    /srv\/t/,
  );
  await manager.close();
});

test("declared output schema mismatch does not fail a completed call", async () => {
  const manager = await connectedManager({
    t: {
      content: [{ type: "text", text: "freeform" }],
      structuredContent: { unexpected: true },
    },
  });
  const [tool] = createMcpTools(manager);
  const res = await tool.execute(
    { id: "1", name: tool.definition.name, arguments: {} },
    ctx() as any,
  );
  assert.equal(res.isError, false);
  assert.equal(res.content, "freeform");
  assert.deepEqual(res.structuredContent, { unexpected: true });
  await manager.close();
});

test("oversized text is capped with a notice naming the limit", async () => {
  const manager = await connectedManager({
    t: { content: [{ type: "text", text: "x".repeat(500) }] },
  });
  const [tool] = createMcpTools(manager);
  const res = await tool.execute(
    { id: "1", name: tool.definition.name, arguments: {} },
    { ...ctx(), maxToolOutputBytes: 100 } as any,
  );
  assert.ok(Buffer.byteLength(res.content, "utf8") <= 100);
  assert.match(res.content, /truncated/);
  assert.match(res.content, /100/);
  await manager.close();
});

test("normalizeMcpResult keeps invalid images as placeholders", () => {
  const normalized = normalizeMcpResult(
    {
      content: [
        { type: "image", mimeType: "image/png", data: "!!not-base64!!" },
        { type: "text", text: "kept" },
      ],
    },
    { server: "srv", tool: "t" },
  );
  assert.equal(normalized.images, undefined);
  assert.match(normalized.content, /kept/);
  assert.match(normalized.content, /image unavailable/);
});
