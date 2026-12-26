import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionLoader } from "../../dist/extensions/loader.js";
import {
  buildToolInventory,
  formatToolInventory,
  resolveToolsAndInventory,
} from "../../dist/tools/inventory.js";
import {
  ToolDisabledState,
  disabledToolsHint,
  enabledToolsHint,
  toolDisabledMessage,
} from "../../dist/tools/user-disabled.js";
import { ToolControl } from "../../dist/tools/tool-control.js";
import { resolveModelTools } from "../../dist/extensions/tool-adapter.js";
import type { Tool } from "../../dist/tools/types.js";

function hostTool(
  name: string,
  description = `${name} description`,
  extra: Partial<Tool> = {},
): Tool {
  return {
    definition: {
      name,
      description,
      parameters: { type: "object", properties: {} },
    },
    async execute(call) {
      return { toolCallId: call.id, name, content: `ran:${name}` };
    },
    ...extra,
  };
}

function extensionTool(
  name: string,
  options: {
    description?: string;
    exposure?: "direct" | "model-only" | "hidden" | "codemode" | "deferred";
  } = {},
) {
  return {
    name,
    label: name,
    description: options.description ?? `${name} description`,
    ...(options.exposure ? { exposure: options.exposure } : {}),
    execute: async () => name,
  };
}

function fakeLoader(
  specs: Array<{
    id?: string;
    status: string;
    tools: ReturnType<typeof extensionTool>[];
    activeTools?: Set<string> | null;
  }>,
): any {
  return {
    list: () =>
      specs.map((spec) => ({
        status: spec.status,
        id: spec.id,
        registries: {
          tools: new Map(spec.tools.map((tool) => [tool.name, tool])),
          activeTools: spec.activeTools ?? null,
        },
      })),
  };
}

test("inventory groups built-in, extension, and MCP entries in deterministic order", () => {
  const loader = fakeLoader([
    {
      id: "beta",
      status: "loaded",
      tools: [extensionTool("zeta"), extensionTool("shared")],
    },
    {
      id: "alpha",
      status: "loaded",
      tools: [extensionTool("read"), extensionTool("shared")],
    },
  ]);
  const mcpTools: Tool[] = [
    hostTool("mcp__srv__one", "one", { mcpServer: { name: "srv" } }),
    hostTool("mcp__aaa__two", "two", { mcpServer: { name: "aaa" } }),
  ];
  const builtIn = [
    hostTool("read"),
    hostTool("bash"),
    hostTool("tool_search", "search", { exposure: "model-only" }),
  ];

  const inventory = buildToolInventory({
    builtInTools: builtIn,
    extensionLoader: loader,
    mcpTools,
    codeModeEnabled: true,
  });

  assert.equal(inventory.noTools, false);
  assert.deepEqual(
    inventory.entries.map((entry) => entry.name),
    [
      "bash",
      "execute",
      "read",
      "tool_search",
      // Name claiming follows loader order (beta then alpha), display sorts by id.
      "alpha_read",
      "alpha_shared",
      "shared",
      "zeta",
      "mcp__aaa__two",
      "mcp__srv__one",
    ],
  );
  const byName = new Map(inventory.entries.map((entry) => [entry.name, entry]));
  assert.deepEqual(byName.get("bash")?.origin, { kind: "builtin" });
  assert.deepEqual(byName.get("execute")?.origin, { kind: "builtin" });
  assert.equal(byName.get("tool_search")?.exposure, "model-only");
  assert.deepEqual(byName.get("alpha_read")?.origin, {
    kind: "extension",
    id: "alpha",
  });
  assert.deepEqual(byName.get("alpha_shared")?.origin, {
    kind: "extension",
    id: "alpha",
  });
  assert.deepEqual(byName.get("shared")?.origin, {
    kind: "extension",
    id: "beta",
  });
  assert.deepEqual(byName.get("mcp__srv__one")?.origin, {
    kind: "mcp",
    server: "srv",
  });
  assert.ok(inventory.entries.every((entry) => entry.state === "on"));
});

test("effective-state precedence reports locked reasons and off state", () => {
  const loader = fakeLoader([
    {
      id: "ext",
      status: "loaded",
      tools: [
        extensionTool("active"),
        extensionTool("inactive"),
        extensionTool("hidden", { exposure: "hidden" }),
        extensionTool("hidden-inactive", { exposure: "hidden" }),
      ],
      activeTools: new Set(["active", "hidden"]),
    },
    {
      id: "broken",
      status: "error",
      tools: [extensionTool("broken_tool")],
    },
  ]);
  const mcpTools: Tool[] = [
    hostTool("mcp__ready__visible", "visible", {
      mcpServer: { name: "ready" },
    }),
    hostTool("mcp__ready__hidden", "hidden", {
      mcpServer: { name: "ready" },
      exposure: "hidden",
    }),
  ];
  const inventory = buildToolInventory({
    builtInTools: [
      hostTool("allowed"),
      hostTool("allowlisted-out"),
      hostTool("disabled"),
      hostTool("client-locked"),
    ],
    extensionLoader: loader,
    mcpTools,
    mcpServers: [
      { name: "ready", state: "ready", enabled: true },
      {
        name: "dead",
        state: "failed",
        enabled: true,
        lastError: "connect ECONNREFUSED\nstack detail",
      },
      { name: "off", state: "disabled", enabled: false },
      { name: "idle", state: "idle", enabled: true },
    ],
    allowlist: new Set([
      "allowed",
      "disabled",
      "client-locked",
      "execute",
      "active",
      "inactive",
      "hidden",
      "hidden-inactive",
      "mcp__ready__visible",
      "mcp__ready__hidden",
      "broken_tool",
    ]),
    disabledTools: new Set(["disabled", "allowlisted-out", "active"]),
    isToolAvailable: (name) => name !== "client-locked",
    codeModeEnabled: true,
  });
  const byName = new Map(inventory.entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.get("allowed")?.state, "on");
  assert.equal(byName.get("allowlisted-out")?.state, "locked");
  assert.equal(
    byName.get("allowlisted-out")?.reason,
    "not in --tools allowlist",
  );
  assert.equal(byName.get("allowlisted-out")?.disabledByUser, true);
  assert.equal(byName.get("disabled")?.state, "off");
  assert.equal(byName.get("disabled")?.disabledByUser, true);
  assert.equal(byName.get("client-locked")?.state, "locked");
  assert.equal(
    byName.get("client-locked")?.reason,
    "unavailable in this client",
  );
  assert.equal(byName.get("active")?.state, "off");
  assert.equal(byName.get("inactive")?.state, "locked");
  assert.equal(byName.get("inactive")?.reason, "inactive (setActiveTools)");
  assert.equal(byName.get("hidden")?.state, "locked");
  assert.equal(byName.get("hidden")?.reason, "hidden exposure");
  assert.equal(byName.get("hidden-inactive")?.state, "locked");
  assert.equal(byName.get("hidden-inactive")?.reason, "hidden exposure");
  assert.equal(byName.get("broken_tool")?.state, "locked");
  assert.equal(
    byName.get("broken_tool")?.reason,
    "extension not loaded (error)",
  );
  assert.equal(byName.get("mcp__ready__visible")?.state, "on");
  assert.equal(byName.get("mcp__ready__hidden")?.state, "locked");
  assert.equal(byName.get("mcp__ready__hidden")?.reason, "hidden exposure");
  assert.equal(byName.get("mcp__dead")?.state, "locked");
  assert.equal(
    byName.get("mcp__dead")?.reason,
    "MCP server failed: connect ECONNREFUSED",
  );
  assert.equal(byName.get("mcp__off")?.state, "locked");
  assert.equal(byName.get("mcp__off")?.reason, "MCP server disabled");
  assert.equal(byName.get("mcp__idle")?.state, "locked");
  assert.equal(byName.get("mcp__idle")?.reason, "MCP server idle");
  assert.equal(byName.get("execute")?.state, "on");
});

test("--no-tools flags the inventory and listing prints the exact line", () => {
  const inventory = buildToolInventory({
    builtInTools: [hostTool("read")],
    useTools: false,
  });
  assert.equal(inventory.noTools, true);
  assert.deepEqual(inventory.entries, []);
  assert.equal(
    formatToolInventory(inventory),
    "tools are disabled (--no-tools)",
  );
});

test("formatToolInventory renders groups, markers, exposure, reasons, and filtering", () => {
  const inventory = buildToolInventory({
    builtInTools: [
      hostTool("bash", "Run shell commands\nlonger help"),
      hostTool("tool_search", "Search deferred tools", {
        exposure: "model-only",
      }),
    ],
    extensionLoader: fakeLoader([
      {
        id: "ext",
        status: "loaded",
        tools: [extensionTool("deferred_tool", { exposure: "deferred" })],
      },
    ]),
    mcpTools: [
      hostTool("mcp__srv__tool", "MCP tool", { mcpServer: { name: "srv" } }),
    ],
    allowlist: new Set(["bash", "tool_search", "ext", "deferred_tool"]),
    codeModeEnabled: false,
  });
  const text = formatToolInventory(inventory);
  assert.match(text, /^Built-in:/);
  assert.match(text, / {2}\[on\] bash — Run shell commands$/m);
  assert.match(
    text,
    / {2}\[on\] tool_search \[model-only\] — Search deferred tools$/m,
  );
  assert.match(text, /^Extension ext:$/m);
  assert.match(
    text,
    / {2}\[on\] deferred_tool \[deferred\] — deferred_tool description$/m,
  );
  assert.match(text, /^MCP srv:$/m);
  assert.match(
    text,
    / {2}\[locked: not in --tools allowlist\] mcp__srv__tool — MCP tool$/m,
  );
  assert.ok(!text.includes("longer help"));
  const filtered = formatToolInventory(inventory, "MCP");
  assert.match(filtered, /mcp__srv__tool/);
  assert.ok(!filtered.includes("bash"));
  assert.equal(formatToolInventory(inventory, "nope"), 'no tools match "nope"');
  assert.equal(
    formatToolInventory({ entries: [], noTools: false }),
    "no tools available",
  );
});

test("resolveToolsAndInventory applies allowlist and disabled sets across origins", () => {
  const loader = fakeLoader([
    {
      id: "ext",
      status: "loaded",
      tools: [extensionTool("ext_tool"), extensionTool("other_tool")],
    },
  ]);
  const mcpTools: Tool[] = [
    hostTool("mcp__srv__tool", "MCP tool", { mcpServer: { name: "srv" } }),
  ];
  const options = {
    builtInTools: [hostTool("read"), hostTool("bash"), hostTool("grep")],
    extensionLoader: loader,
    mcpTools,
    allowlist: new Set(["read", "bash", "ext_tool", "mcp__srv__tool"]),
    disabledTools: new Set(["bash", "ext_tool", "mcp__srv__tool"]),
    codeModeEnabled: false,
  };
  const { tools, inventory } = resolveToolsAndInventory(options);
  assert.deepEqual(
    tools.map((tool) => tool.definition.name),
    ["read"],
  );
  assert.deepEqual(
    resolveModelTools({
      builtInTools: options.builtInTools,
      mcpTools: options.mcpTools,
      loader: options.extensionLoader,
      allowlist: options.allowlist,
      disabledTools: options.disabledTools,
    }).map((tool) => tool.definition.name),
    ["read"],
  );
  const byName = new Map(inventory.entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.get("bash")?.state, "off");
  assert.equal(byName.get("ext_tool")?.state, "off");
  assert.equal(byName.get("mcp__srv__tool")?.state, "off");
  assert.equal(byName.get("other_tool")?.state, "locked");
  assert.equal(byName.get("other_tool")?.reason, "not in --tools allowlist");
});

test("resolveToolsAndInventory applies the client availability predicate to both tools and inventory", () => {
  const options = {
    builtInTools: [hostTool("read"), hostTool("locked")],
    isToolAvailable: (name: string) => name !== "locked",
    codeModeEnabled: false,
  };
  const { tools, inventory } = resolveToolsAndInventory(options);
  assert.deepEqual(
    tools.map((tool) => tool.definition.name),
    ["read"],
  );
  const locked = inventory.entries.find((entry) => entry.name === "locked");
  assert.equal(locked?.state, "locked");
  assert.equal(locked?.reason, "unavailable in this client");
});

test("synthetic execute is locked when no other tool is available", () => {
  const inventory = buildToolInventory({
    builtInTools: [hostTool("read")],
    disabledTools: new Set(["read"]),
    codeModeEnabled: true,
  });
  const byName = new Map(inventory.entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.get("read")?.state, "off");
  assert.equal(byName.get("execute")?.state, "locked");
  assert.equal(byName.get("execute")?.reason, "no available tools");
});

test("ToolDisabledState keeps sorted unique names and isolates snapshots", () => {
  const state = new ToolDisabledState(["webfetch", "bash", "bash"]);
  assert.deepEqual(state.list(), ["bash", "webfetch"]);
  assert.equal(state.size, 2);
  assert.equal(state.has("bash"), true);
  const snapshot = state.snapshot();
  state.enable("bash");
  assert.equal(snapshot.has("bash"), true);
  assert.equal(state.has("bash"), false);
  assert.equal(state.toggle("grep"), true);
  assert.equal(state.has("grep"), true);
  assert.equal(state.toggle("grep"), false);
  assert.equal(state.has("grep"), false);
  state.reset();
  assert.equal(state.size, 0);
  assert.deepEqual(state.list(), []);
});

test("real ExtensionLoader tools appear under their extension with collision-renamed final names", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-inventory-ext-"));
  writeFileSync(
    join(dir, "demo.js"),
    [
      "export default (api) => {",
      '  api.registerTool({ name: "read", label: "read", description: "extension read", execute: async () => "ext" });',
      '  api.registerTool({ name: "demo_tool", label: "demo", description: "demo tool", exposure: "deferred", execute: async () => "demo" });',
      "};",
      "",
    ].join("\n"),
  );
  const loader = new ExtensionLoader({
    userDir: dir,
    agentDir: join(dir, "agent"),
  });
  await loader.loadAll();
  const inventory = buildToolInventory({
    builtInTools: [hostTool("read", "built-in read")],
    extensionLoader: loader as any,
    codeModeEnabled: false,
  });
  const renamed = inventory.entries.find((entry) => entry.name === "demo_read");
  assert.ok(renamed, JSON.stringify(inventory.entries, null, 2));
  assert.deepEqual(renamed?.origin, { kind: "extension", id: "demo" });
  assert.equal(renamed?.description, "extension read");
  const deferred = inventory.entries.find(
    (entry) => entry.name === "demo_tool",
  );
  assert.deepEqual(deferred?.origin, { kind: "extension", id: "demo" });
  assert.equal(deferred?.exposure, "deferred");
  assert.equal(
    inventory.entries.find((entry) => entry.name === "read")?.state,
    "on",
  );
});

test("locked extension tools never shadow active names and reserved execute is renamed", () => {
  const loader = fakeLoader([
    {
      id: "alpha",
      status: "loaded",
      tools: [
        extensionTool("shared", { exposure: "hidden" }),
        extensionTool("execute"),
      ],
    },
    {
      id: "beta",
      status: "loaded",
      tools: [extensionTool("shared")],
    },
  ]);
  const inventory = buildToolInventory({
    extensionLoader: loader,
    codeModeEnabled: false,
  });
  const byName = new Map(inventory.entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.get("shared")?.state, "on");
  assert.deepEqual(byName.get("shared")?.origin, {
    kind: "extension",
    id: "beta",
  });
  assert.equal(byName.get("alpha_shared")?.state, "locked");
  assert.equal(byName.get("alpha_shared")?.reason, "hidden exposure");
  assert.equal(byName.get("alpha_execute")?.state, "locked");
  assert.equal(byName.get("alpha_execute")?.reason, "reserved name (execute)");

  const { control, state } = (() => {
    const state = new ToolDisabledState();
    const control = new ToolControl({
      state,
      inventory: () =>
        buildToolInventory({
          extensionLoader: loader,
          disabledTools: state.snapshot(),
          codeModeEnabled: false,
        }),
      onChange: () => {},
    });
    return { control, state };
  })();
  assert.deepEqual(control.setEnabled("shared", false), {
    ok: true,
    message: "shared: off (applies from next turn)",
  });
  assert.deepEqual(state.list(), ["shared"]);
});

test("bash-only mode keeps only the shell tool on and locks the rest", () => {
  const inventory = buildToolInventory({
    builtInTools: [hostTool("bash"), hostTool("read")],
    mcpTools: [
      hostTool("mcp__srv__tool", "MCP tool", { mcpServer: { name: "srv" } }),
    ],
    codeModeEnabled: true,
    bashOnly: true,
  });
  const byName = new Map(inventory.entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.get("bash")?.state, "on");
  assert.equal(byName.get("read")?.state, "locked");
  assert.equal(byName.get("read")?.reason, "bash-only mode");
  assert.equal(byName.get("execute")?.state, "locked");
  assert.equal(byName.get("execute")?.reason, "bash-only mode");
  assert.equal(byName.get("mcp__srv__tool")?.state, "locked");
  assert.equal(byName.get("mcp__srv__tool")?.reason, "bash-only mode");
});

test("the disabled filter keeps applying across extension reloads and for tools that appear later", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-inventory-reload-"));
  const file = join(dir, "ext.js");
  const writeExtension = (tools: string[]) => {
    writeFileSync(
      file,
      [
        "export default (api) => {",
        ...tools.map(
          (name) =>
            `  api.registerTool({ name: ${JSON.stringify(name)}, label: ${JSON.stringify(name)}, description: ${JSON.stringify(`${name} description`)}, execute: async () => ${JSON.stringify(name)} });`,
        ),
        "};",
        "",
      ].join("\n"),
    );
  };
  writeExtension(["later_tool"]);
  const loader = new ExtensionLoader({
    userDir: dir,
    agentDir: join(dir, "agent"),
  });
  await loader.loadAll();
  const disabled = new Set(["later_tool", "future_tool"]);
  const resolve = () =>
    resolveToolsAndInventory({
      extensionLoader: loader as any,
      disabledTools: disabled,
      codeModeEnabled: false,
    });

  const first = resolve();
  assert.ok(!first.tools.some((tool) => tool.definition.name === "later_tool"));
  assert.equal(
    first.inventory.entries.find((entry) => entry.name === "later_tool")?.state,
    "off",
  );
  assert.equal(
    first.inventory.entries.find((entry) => entry.name === "future_tool"),
    undefined,
  );

  writeExtension(["other_tool"]);
  await loader.loadAll();
  const mid = resolve();
  assert.deepEqual(
    mid.tools.map((tool) => tool.definition.name),
    ["other_tool"],
  );
  assert.equal(
    mid.inventory.entries.find((entry) => entry.name === "other_tool")?.state,
    "on",
  );

  writeExtension(["later_tool", "future_tool"]);
  await loader.loadAll();
  const after = resolve();
  assert.deepEqual(
    after.tools.map((tool) => tool.definition.name),
    [],
  );
  assert.equal(
    after.inventory.entries.find((entry) => entry.name === "later_tool")?.state,
    "off",
  );
  assert.equal(
    after.inventory.entries.find((entry) => entry.name === "future_tool")
      ?.state,
    "off",
  );
});

test("hint and disabled messages are stable and sorted", () => {
  assert.equal(disabledToolsHint([]), null);
  assert.equal(
    disabledToolsHint(["webfetch", "bash", "bash"]),
    "User-disabled tools (unavailable, do not call): bash, webfetch.",
  );
  assert.equal(
    toolDisabledMessage("bash"),
    "TOOL_DISABLED_BY_USER: bash was disabled by the user via /tools; do not call it.",
  );
});

test("enabled tools hint is stable and sorted", () => {
  assert.equal(enabledToolsHint([]), null);
  assert.equal(
    enabledToolsHint(["webfetch", "bash", "bash"]),
    "User-enabled tools (available again): bash, webfetch.",
  );
});
