import { test } from "node:test";
import assert from "node:assert/strict";
import { McpManager } from "../../dist/mcp/manager.js";
import { McpServerConfigSchema } from "../../dist/config/schema.js";
import type { McpServerConfig } from "../../dist/config/schema.js";

function config(overrides: Record<string, unknown> = {}): McpServerConfig {
  return McpServerConfigSchema.parse({
    command: "fake",
    startupTimeoutMs: 1000,
    callTimeoutMs: 1000,
    ...overrides,
  });
}

function fakeFactory(behavior: {
  respondVersion?: (requested: string) => string;
  rejectModern?: boolean;
  initializeCount?: { count: number; versions: string[] };
}) {
  class FakeTransport {
    handlers: any;
    setHandlers(h: any) {
      this.handlers = h;
    }
    async start() {}
    send(msg: any) {
      if (msg.method === "initialize") {
        behavior.initializeCount!.count++;
        behavior.initializeCount!.versions.push(msg.params.protocolVersion);
        if (
          behavior.rejectModern &&
          msg.params.protocolVersion === "2026-07-28"
        ) {
          queueMicrotask(() =>
            this.handlers.onMessage({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32602, message: "unsupported protocol version" },
            }),
          );
          return;
        }
        queueMicrotask(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: (
                behavior.respondVersion ?? (() => "2025-06-18")
              )(msg.params.protocolVersion),
              capabilities: {},
              serverInfo: { name: "srv" },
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

test("legacy revisions through 2025-11-25 connect and report the negotiated version", async () => {
  for (const version of [
    "2024-11-05",
    "2025-03-26",
    "2025-06-18",
    "2025-11-25",
  ]) {
    const manager = new McpManager({
      servers: { srv: config({ protocol: "legacy" }) },
      transportFactory: fakeFactory({
        respondVersion: () => version,
        initializeCount: { count: 0, versions: [] },
      }),
    });
    const tools = await manager.syncTools();
    assert.equal(tools.length, 1, version);
    assert.equal(manager.status()[0].protocolVersion, version);
    await manager.close();
  }
});

test("legacy mode never probes for the modern revision", async () => {
  const counter = { count: 0, versions: [] as string[] };
  const manager = new McpManager({
    servers: { srv: config({ protocol: "legacy" }) },
    transportFactory: fakeFactory({ initializeCount: counter }),
  });
  await manager.syncTools();
  assert.deepEqual(counter.versions, ["2025-11-25"]);
  await manager.close();
});

test("auto negotiates 2026-07-28 and falls back to legacy when it is rejected", async () => {
  const modern = new McpManager({
    servers: { srv: config() },
    transportFactory: fakeFactory({
      respondVersion: (requested) => requested,
      initializeCount: { count: 0, versions: [] },
    }),
  });
  await modern.syncTools();
  assert.equal(modern.status()[0].protocolVersion, "2026-07-28");
  await modern.close();

  const fallback = new McpManager({
    servers: { srv: config() },
    transportFactory: fakeFactory({
      rejectModern: true,
      initializeCount: { count: 0, versions: [] },
    }),
  });
  const tools = await fallback.syncTools();
  assert.equal(tools.length, 1);
  assert.equal(fallback.status()[0].protocolVersion, "2025-06-18");
  await fallback.close();

  // A legacy server that simply answers with its own revision also falls back.
  const passive = new McpManager({
    servers: { srv: config() },
    transportFactory: fakeFactory({
      initializeCount: { count: 0, versions: [] },
    }),
  });
  await passive.syncTools();
  assert.equal(passive.status()[0].protocolVersion, "2025-06-18");
  await passive.close();
});

test("pinned 2026-07-28 never falls back to a legacy server", async () => {
  const counter = { count: 0, versions: [] as string[] };
  const manager = new McpManager({
    servers: { srv: config({ protocol: "2026-07-28" }) },
    transportFactory: fakeFactory({ initializeCount: counter }),
  });
  await manager.syncTools();
  const status = manager.status()[0];
  assert.equal(status.state, "failed");
  assert.match(status.lastError ?? "", /Unsupported MCP protocol version/);
  assert.match(status.lastError ?? "", /2025-06-18/);
  assert.match(status.lastError ?? "", /2026-07-28/);
  assert.equal(counter.count, 1);
  await manager.close();
});

test("unsupported revisions fail clearly and are not retried as transient", async () => {
  const counter = { count: 0, versions: [] as string[] };
  const manager = new McpManager({
    servers: { srv: config() },
    transportFactory: fakeFactory({
      respondVersion: () => "1999-01-01",
      initializeCount: counter,
    }),
  });
  await manager.syncTools();
  const status = manager.status()[0];
  assert.equal(status.state, "failed");
  assert.match(status.lastError ?? "", /1999-01-01/);
  assert.match(status.lastError ?? "", /legacy/);
  assert.equal(counter.count, 1);
  await manager.close();
});
