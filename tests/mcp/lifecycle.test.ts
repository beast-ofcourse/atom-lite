import { test } from "node:test";
import assert from "node:assert/strict";
import { McpManager } from "../../dist/mcp/manager.js";
import { McpServerConfigSchema } from "../../dist/config/schema.js";
import { formatMcpDoctor, formatMcpStatus } from "../../dist/mcp/format.js";

function cfg(overrides: Record<string, unknown> = {}) {
  return McpServerConfigSchema.parse({
    command: "fake",
    protocol: "legacy",
    startupTimeoutMs: 5000,
    callTimeoutMs: 1000,
    ...overrides,
  });
}

test("syncTools gives up waiting after the grace period and joins later", async () => {
  let release!: () => void;
  let seen!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const seenPromise = new Promise<void>((r) => (seen = r));
  const transport: any = {
    handlers: undefined,
    setHandlers(h: any) {
      this.handlers = h;
    },
    async start() {},
    send(msg: any) {
      if (msg.method === "initialize") {
        queueMicrotask(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              serverInfo: {},
            },
          }),
        );
      } else if (msg.method === "tools/list") {
        seen();
        void gate.then(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "t" }] },
          }),
        );
      }
    },
    async close() {},
    stderrText() {
      return "";
    },
  };
  const manager = new McpManager({
    servers: { srv: cfg() },
    transportFactory: () => transport,
  });
  const started = Date.now();
  const early = await manager.syncTools({ waitMs: 150 });
  assert.deepEqual(early, []);
  assert.ok(
    Date.now() - started < 2000,
    "turn was not held by the slow server",
  );
  assert.equal(manager.status()[0].state, "connecting");

  await seenPromise;
  release();
  const tools = await manager.syncTools({ waitMs: 2000 });
  assert.equal(tools.length, 1);
  assert.equal(manager.status()[0].state, "ready");
  await manager.close();
});

function failingInitializeFactory(
  failTimes: number,
  code: number,
  counter: { count: number },
) {
  class FakeTransport {
    handlers: any;
    setHandlers(h: any) {
      this.handlers = h;
    }
    async start() {}
    send(msg: any) {
      if (msg.method === "initialize") {
        counter.count++;
        if (counter.count <= failTimes) {
          queueMicrotask(() =>
            this.handlers.onMessage({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code, message: `HTTP ${code}` },
            }),
          );
          return;
        }
        queueMicrotask(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              serverInfo: {},
            },
          }),
        );
      } else if (msg.method === "tools/list") {
        queueMicrotask(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "t" }] },
          }),
        );
      }
    }
    async close() {}
    stderrText() {
      return "";
    }
  }
  return () => new FakeTransport();
}

test("transient 503 failures retry a bounded number of times", async () => {
  const counter = { count: 0 };
  const manager = new McpManager({
    servers: { srv: cfg() },
    transportFactory: failingInitializeFactory(2, 503, counter),
  });
  const tools = await manager.syncTools();
  assert.equal(tools.length, 1);
  assert.equal(counter.count, 3);
  await manager.close();
});

test("400 failures are not retried as transient", async () => {
  const counter = { count: 0 };
  const manager = new McpManager({
    servers: { srv: cfg() },
    transportFactory: failingInitializeFactory(99, 400, counter),
  });
  await manager.syncTools();
  assert.equal(manager.status()[0].state, "failed");
  assert.equal(counter.count, 1);
  await manager.close();
});

test("unexpected close clears tools, resources and prompts", async () => {
  let transportRef: any;
  class FakeTransport {
    handlers: any;
    constructor() {
      transportRef = this;
    }
    setHandlers(h: any) {
      this.handlers = h;
    }
    async start() {}
    send(msg: any) {
      const reply = (result: unknown) =>
        queueMicrotask(() =>
          this.handlers.onMessage({ jsonrpc: "2.0", id: msg.id, result }),
        );
      if (msg.method === "initialize")
        reply({
          protocolVersion: "2025-06-18",
          capabilities: { resources: {}, prompts: {} },
          serverInfo: {},
        });
      else if (msg.method === "tools/list") reply({ tools: [{ name: "t" }] });
      else if (msg.method === "resources/list")
        reply({ resources: [{ uri: "x://a", mimeType: "text/plain" }] });
      else if (msg.method === "resources/templates/list")
        reply({ resourceTemplates: [] });
      else if (msg.method === "prompts/list")
        reply({ prompts: [{ name: "p", arguments: [] }] });
    }
    emitClose() {
      this.handlers?.onClose({ code: 1, signal: null });
    }
    async close() {}
    stderrText() {
      return "";
    }
  }
  const manager = new McpManager({
    servers: { srv: cfg() },
    transportFactory: () => new FakeTransport(),
  });
  await manager.syncTools();
  assert.equal(manager.resources().length, 1);
  assert.equal(manager.prompts().length, 1);

  transportRef.emitClose();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(manager.status()[0].state, "failed");
  assert.equal(manager.tools().length, 0);
  assert.equal(manager.resources().length, 0);
  assert.equal(manager.prompts().length, 0);

  await manager.reconnect("srv");
  assert.equal(manager.status()[0].state, "ready");
  assert.equal(manager.tools().length, 1);
  await manager.close();
});

test("status and doctor formats carry transport, protocol and auth state", () => {
  const statuses: any[] = [
    {
      name: "remote",
      state: "needs_auth",
      enabled: true,
      requiresApproval: false,
      toolCount: 0,
      tools: [],
      lastError: "needs auth: run /mcp auth remote",
      transport: "http",
      protocolVersion: "2025-11-25",
    },
    {
      name: "local",
      state: "ready",
      enabled: true,
      requiresApproval: true,
      toolCount: 2,
      tools: ["mcp__local__a"],
      transport: "stdio",
      protocolVersion: "2025-06-18",
    },
  ];
  const statusText = formatMcpStatus(statuses);
  assert.match(statusText, /remote: needs_auth/);
  assert.match(statusText, /http/);
  assert.match(statusText, /2025-11-25/);
  assert.match(statusText, /local: ready \(2 tools\) \[requires approval\]/);
  const doctor = formatMcpDoctor(statuses).join("\n");
  assert.match(doctor, /remote: needs_auth http 2025-11-25/);
  assert.match(doctor, /local: ready stdio 2025-06-18 2 tools/);
});
