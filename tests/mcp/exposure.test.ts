// Contract: MCP server/tool exposure configuration resolves to effective
// exposures, descriptions, and McpTool metadata, and runtime.toolSearch is
// validated with its documented default.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient } from "../../dist/mcp/client.js";
import type { McpTransportHandlers } from "../../dist/mcp/types.js";
import {
  McpManager,
  resolveServerExposure,
  resolveToolExposure,
} from "../../dist/mcp/manager.js";
import { createMcpTools } from "../../dist/mcp/tools.js";
import { loadConfig } from "../../dist/config/load.js";
import {
  ConfigSchema,
  MCP_EXPOSURES,
  McpServerConfigSchema,
} from "../../dist/config/schema.js";

function serverConfig(overrides: Record<string, unknown> = {}) {
  return McpServerConfigSchema.parse({
    command: "fake",
    enabled: true,
    startupTimeoutMs: 1000,
    callTimeoutMs: 1000,
    ...overrides,
  });
}

interface FakeServerState {
  instructions?: unknown;
  tools?: Array<{ name: string }>;
}

function makeFactory(state: { servers: Record<string, FakeServerState> }) {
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
      const msg = raw as { id?: number | string; method?: string };
      const s = state.servers[this.name];
      if (msg.method === "initialize") {
        queueMicrotask(() =>
          this.handlers?.onMessage({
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
          this.handlers?.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: s?.tools ?? [] },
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

async function connectServer(
  configOverrides: Record<string, unknown>,
  serverState: FakeServerState,
) {
  const state = { servers: { srv: serverState } };
  const manager = new McpManager({
    servers: { srv: serverConfig(configOverrides) },
    transportFactory: makeFactory(state),
  });
  await manager.syncTools();
  return {
    manager,
    tools: manager.tools(),
    mcpTools: createMcpTools(manager),
  };
}

test("MCP_EXPOSURES lists the four supported exposures", () => {
  assert.deepEqual(MCP_EXPOSURES, ["direct", "codemode", "deferred", "hidden"]);
});

test("McpServerConfigSchema defaults and validates exposure fields", () => {
  const defaults = McpServerConfigSchema.parse({ command: "node" });
  assert.equal(defaults.codemode, true);
  assert.equal(defaults.exposure, undefined);
  assert.deepEqual(defaults.toolExposure, {});
  assert.equal(defaults.description, undefined);

  for (const exposure of MCP_EXPOSURES) {
    const parsed = McpServerConfigSchema.parse({
      command: "node",
      exposure,
      toolExposure: { read_file: exposure },
      description: "Server description",
    });
    assert.equal(parsed.exposure, exposure);
    assert.equal(parsed.toolExposure.read_file, exposure);
    assert.equal(parsed.description, "Server description");
  }

  assert.throws(() =>
    McpServerConfigSchema.parse({ command: "node", exposure: "model-only" }),
  );
  assert.throws(() =>
    McpServerConfigSchema.parse({
      command: "node",
      toolExposure: { read_file: "model-only" },
    }),
  );
  assert.throws(() =>
    McpServerConfigSchema.parse({ command: "node", extra: true }),
  );
});

test("resolveServerExposure defaults to codemode and maps codemode false to direct", () => {
  assert.equal(resolveServerExposure(serverConfig()), "codemode");
  assert.equal(
    resolveServerExposure(serverConfig({ codemode: false })),
    "direct",
  );
  assert.equal(
    resolveServerExposure(serverConfig({ codemode: true })),
    "codemode",
  );
  for (const exposure of MCP_EXPOSURES) {
    assert.equal(resolveServerExposure(serverConfig({ exposure })), exposure);
  }
  assert.equal(
    resolveServerExposure(
      serverConfig({ exposure: "deferred", codemode: false }),
    ),
    "deferred",
  );
  assert.equal(
    resolveServerExposure(serverConfig({ exposure: "direct", codemode: true })),
    "direct",
  );
});

test("loadConfig warns when mcp codemode and exposure disagree, exposure wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-mcp-"));
  try {
    const userPath = join(dir, "user.json");
    writeFileSync(
      userPath,
      JSON.stringify({
        mcpServers: {
          mismatch: { command: "node", codemode: false, exposure: "codemode" },
          mismatch2: { command: "node", codemode: true, exposure: "direct" },
          agreeTrue: { command: "node", codemode: true, exposure: "codemode" },
          agreeFalse: { command: "node", codemode: false, exposure: "direct" },
          exposureOnly: { command: "node", exposure: "deferred" },
          codemodeOnly: { command: "node", codemode: false },
        },
      }),
    );
    const warnings: string[] = [];
    const cfg = loadConfig({
      projectRoot: dir,
      userConfigPath: userPath,
      onWarning: (message) => warnings.push(message),
    });
    assert.deepEqual(warnings, [
      'mcpServers.mismatch: both codemode and exposure are set; using exposure "codemode"',
      'mcpServers.mismatch2: both codemode and exposure are set; using exposure "direct"',
    ]);
    assert.equal(cfg.mcpServers.mismatch.codemode, false);
    assert.equal(cfg.mcpServers.mismatch.exposure, "codemode");
    assert.equal(resolveServerExposure(cfg.mcpServers.mismatch), "codemode");
    assert.equal(cfg.mcpServers.agreeFalse.exposure, "direct");
    assert.equal(resolveServerExposure(cfg.mcpServers.agreeFalse), "direct");
    assert.equal(cfg.mcpServers.exposureOnly.codemode, true);
    assert.equal(cfg.mcpServers.exposureOnly.exposure, "deferred");
    assert.equal(
      resolveServerExposure(cfg.mcpServers.exposureOnly),
      "deferred",
    );
    assert.equal(cfg.mcpServers.codemodeOnly.codemode, false);
    assert.equal(cfg.mcpServers.codemodeOnly.exposure, undefined);
    assert.equal(resolveServerExposure(cfg.mcpServers.codemodeOnly), "direct");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig does not warn when only one of codemode or exposure is set", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-mcp-"));
  try {
    const userPath = join(dir, "user.json");
    writeFileSync(
      userPath,
      JSON.stringify({
        mcpServers: {
          onlyExposure: { command: "node", exposure: "hidden" },
          onlyCodemode: { command: "node", codemode: false },
        },
      }),
    );
    const warnings: string[] = [];
    loadConfig({
      projectRoot: dir,
      userConfigPath: userPath,
      onWarning: (message) => warnings.push(message),
    });
    assert.deepEqual(warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveToolExposure prefers exact names over wildcards", () => {
  const config = serverConfig({
    exposure: "deferred",
    toolExposure: { read_file: "direct", "read_*": "hidden" },
  });
  assert.equal(resolveToolExposure(config, "read_file"), "direct");
  assert.equal(resolveToolExposure(config, "read_dir"), "hidden");
});

test("resolveToolExposure uses the first matching wildcard in declaration order", () => {
  const firstRead = serverConfig({
    toolExposure: { "read_*": "direct", "*_file": "hidden" },
  });
  assert.equal(resolveToolExposure(firstRead, "read_file"), "direct");

  const firstSuffix = serverConfig({
    toolExposure: { "*_file": "hidden", "read_*": "direct" },
  });
  assert.equal(resolveToolExposure(firstSuffix, "read_file"), "hidden");
});

test("resolveToolExposure wildcard matches any substring", () => {
  const config = serverConfig({
    exposure: "deferred",
    toolExposure: {
      "read_*": "direct",
      "*_write": "codemode",
      "*": "hidden",
    },
  });
  assert.equal(resolveToolExposure(config, "read_file"), "direct");
  assert.equal(resolveToolExposure(config, "file_write"), "codemode");
  assert.equal(resolveToolExposure(config, "anything"), "hidden");
  assert.equal(resolveToolExposure(config, "read_"), "direct");
});

test("resolveToolExposure treats non-wildcard pattern characters literally", () => {
  const config = serverConfig({
    exposure: "deferred",
    toolExposure: { "a.b*": "direct" },
  });
  assert.equal(resolveToolExposure(config, "a.bx"), "direct");
  assert.equal(resolveToolExposure(config, "axbx"), "deferred");
});

test("resolveToolExposure falls back to server exposure when nothing matches", () => {
  const config = serverConfig({
    exposure: "hidden",
    toolExposure: { read_file: "direct" },
  });
  assert.equal(resolveToolExposure(config, "read_file"), "direct");
  assert.equal(resolveToolExposure(config, "read_files"), "hidden");
  assert.equal(resolveToolExposure(serverConfig(), "anything"), "codemode");
});

test("resolveToolExposure hidden hides every tool", () => {
  const config = serverConfig({
    exposure: "hidden",
    toolExposure: { "*": "hidden" },
  });
  assert.equal(resolveToolExposure(config, "a"), "hidden");
  assert.equal(resolveToolExposure(config, "b"), "hidden");
});

test("manager.tools applies server exposure to every tool", async () => {
  const toolNames = ["alpha", "beta"];
  const serverTools = toolNames.map((name) => ({ name }));
  const defaultServer = await connectServer({}, { tools: serverTools });
  assert.deepEqual(
    defaultServer.tools.map((tool) => tool.exposure),
    ["codemode", "codemode"],
  );

  const legacyDirect = await connectServer(
    { codemode: false },
    { tools: serverTools },
  );
  assert.deepEqual(
    legacyDirect.tools.map((tool) => tool.exposure),
    ["direct", "direct"],
  );

  for (const exposure of MCP_EXPOSURES) {
    const server = await connectServer({ exposure }, { tools: serverTools });
    assert.deepEqual(
      server.tools.map((tool) => tool.exposure),
      [exposure, exposure],
    );
  }
});

test("manager.tools applies per-tool toolExposure overrides", async () => {
  const { tools } = await connectServer(
    {
      exposure: "deferred",
      toolExposure: {
        alpha: "direct",
        "beta_*": "hidden",
        "*": "codemode",
      },
    },
    {
      tools: [{ name: "alpha" }, { name: "beta_read" }, { name: "gamma" }],
    },
  );
  assert.deepEqual(
    tools.map((tool) => [tool.remoteName, tool.exposure]),
    [
      ["alpha", "direct"],
      ["beta_read", "hidden"],
      ["gamma", "codemode"],
    ],
  );
});

test("manager.tools serverDescription prefers config description over instructions", async () => {
  const fromConfig = await connectServer(
    { description: "  Configured server  " },
    {
      tools: [{ name: "t" }],
      instructions: "Instruction line\nSecond line",
    },
  );
  assert.equal(fromConfig.tools[0].serverDescription, "Configured server");

  const fromInstructions = await connectServer(
    {},
    {
      tools: [{ name: "t" }],
      instructions: "  First instruction line  \nSecond line",
    },
  );
  assert.equal(
    fromInstructions.tools[0].serverDescription,
    "First instruction line",
  );

  const none = await connectServer({}, { tools: [{ name: "t" }] });
  assert.equal("serverDescription" in none.tools[0], false);
});

test("mcp client exposes initialize instructions as a string only", async () => {
  const withInstructions = {
    servers: { srv: { instructions: "Line one\nLine two" } },
  };
  const client = new McpClient(makeFactory(withInstructions)("srv"));
  const result = await client.connect({ startupTimeoutMs: 1000 });
  assert.equal(result.instructions, "Line one\nLine two");
  assert.equal(client.instructionsValue, "Line one\nLine two");

  const nonString = { servers: { srv: { instructions: 42 } } };
  const ignoredClient = new McpClient(makeFactory(nonString)("srv"));
  const ignoredResult = await ignoredClient.connect({
    startupTimeoutMs: 1000,
  });
  assert.equal(ignoredResult.instructions, undefined);
  assert.equal(ignoredClient.instructionsValue, undefined);
});

test("McpTool exposes resolved exposure and server metadata", async () => {
  const { mcpTools } = await connectServer(
    {
      description: "Service tools",
      exposure: "deferred",
      toolExposure: { pub: "direct" },
    },
    { tools: [{ name: "pub" }, { name: "priv" }] },
  );

  const pub = mcpTools.find(
    (tool) => tool.definition.name === "mcp__srv__pub",
  )!;
  assert.equal(pub.exposure, "direct");
  assert.deepEqual(pub.mcpServer, {
    name: "srv",
    description: "Service tools",
  });

  const priv = mcpTools.find(
    (tool) => tool.definition.name === "mcp__srv__priv",
  )!;
  assert.equal(priv.exposure, "deferred");
  assert.deepEqual(priv.mcpServer, {
    name: "srv",
    description: "Service tools",
  });
});

test("McpTool omits server description when neither config nor instructions provide one", async () => {
  const { mcpTools } = await connectServer({}, { tools: [{ name: "t" }] });
  assert.equal(mcpTools[0].exposure, "codemode");
  assert.deepEqual(mcpTools[0].mcpServer, {
    name: "srv",
  });
  assert.equal("description" in mcpTools[0].mcpServer!, false);
});

test("runtime.toolSearch defaults enabled and parses false", () => {
  const cfg = ConfigSchema.parse({});
  assert.equal(cfg.runtime.toolSearch.enabled, true);
  assert.equal(
    ConfigSchema.parse({ runtime: { toolSearch: {} } }).runtime.toolSearch
      .enabled,
    true,
  );
  assert.equal(
    ConfigSchema.parse({ runtime: { toolSearch: { enabled: false } } }).runtime
      .toolSearch.enabled,
    false,
  );
  assert.throws(() =>
    ConfigSchema.parse({
      runtime: { toolSearch: { enabled: true, extra: 1 } },
    }),
  );
  assert.throws(() =>
    ConfigSchema.parse({ runtime: { toolSearch: { enabled: "no" } } }),
  );

  const dir = mkdtempSync(join(tmpdir(), "atom-mcp-"));
  try {
    const userPath = join(dir, "user.json");
    writeFileSync(
      userPath,
      JSON.stringify({ runtime: { toolSearch: { enabled: false } } }),
    );
    const loaded = loadConfig({ projectRoot: dir, userConfigPath: userPath });
    assert.equal(loaded.runtime.toolSearch.enabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
