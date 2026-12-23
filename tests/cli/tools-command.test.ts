import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCommandRegistry,
  type CommandContext,
} from "../../dist/cli/commands.js";

const USAGE =
  "usage: /tools [list [query] | off <name> | on <name> | toggle <name> | reset]";

function baseContext(): {
  ctx: CommandContext;
  lines: string[];
  calls: string[];
} {
  const lines: string[] = [];
  const calls: string[] = [];
  const ctx: CommandContext = {
    session: { id: "s1", workspace: "/w", provider: "fake", messages: [] },
    runtime: {},
    approvals: { mode: "ask", isTrusted: () => false },
    appendLine: (text) => lines.push(text),
    clearContent: () => {},
    newSession: () => {},
    updateStatus: () => {},
    runDoctor: async () => "ok",
    runMcp: async () => {},
    runCompact: async () => {},
    runExport: async () => {},
    openModelPicker: () => {},
    openProviderPicker: () => {},
    openKeybindings: () => {},
    appendShortcuts: () => {},
    openVariantPicker: () => {},
    openThemePicker: () => {},
    openSessionsPicker: () => {},
    showUsage: () => {},
    searchSessions: () => {},
    renameSession: () => {},
    listExtensions: () => "",
    extensionDoctor: () => "",
    extensionDoctorJson: () => "[]",
    reloadExtensions: async () => {},
    switchModel: () => {},
    startProviderSetup: () => {},
    setVariant: () => {},
    setCodeMode: () => {},
    setTheme: () => {},
    setProjectTrust: () => {},
    listSkills: () => [],
    loadSkill: async () => true,
    listAgents: () => [],
    activateAgent: () => {},
    openAgentPicker: () => {},
    runTurn: async () => {},
    steer: async () => {},
    changeDirectory: () => {},
    requestExit: () => {},
  };
  return { ctx, lines, calls };
}

function withToolsContext(overrides: Partial<CommandContext> = {}) {
  const base = baseContext();
  const ctx: CommandContext = {
    ...base.ctx,
    listTools: (query) => {
      base.calls.push(`list:${query ?? ""}`);
      return query === "nope"
        ? 'no tools match "nope"'
        : `TOOLS[${query ?? ""}]`;
    },
    setToolEnabled: (name, enabled) => {
      base.calls.push(`set:${name}:${enabled}`);
      return `${name}: ${enabled ? "on" : "off"} (applies from next turn)`;
    },
    toggleTool: (name) => {
      base.calls.push(`toggle:${name}`);
      return `${name}: off (applies from next turn)`;
    },
    resetTools: () => {
      base.calls.push("reset");
      return "tools reset: all tools enabled";
    },
    ...overrides,
  };
  return { ...base, ctx };
}

async function run(ctx: CommandContext, input: string) {
  const registry = createCommandRegistry();
  return registry.dispatch(input, ctx);
}

test("the /tools command is registered in help and autocomplete", () => {
  const registry = createCommandRegistry();
  assert.ok(registry.get("tools"));
  assert.match(registry.helpText(), /\/tools \[list \[query\]/);
  assert.match(registry.helpText(), /list, enable, or disable tools/);
  assert.ok(registry.autocomplete().some((entry) => entry.name === "tools"));
});

test("/tools opens the picker when available and falls back to the listing otherwise", async () => {
  const opened = withToolsContext({
    openToolsPicker: () => true,
  });
  await run(opened.ctx, "/tools");
  assert.deepEqual(opened.calls, []);
  assert.deepEqual(opened.lines, []);

  const fallback = withToolsContext();
  await run(fallback.ctx, "/tools");
  assert.deepEqual(fallback.calls, ["list:"]);
  assert.deepEqual(fallback.lines, ["TOOLS[]"]);

  const declined = withToolsContext({ openToolsPicker: () => false });
  await run(declined.ctx, "/tools");
  assert.deepEqual(declined.calls, ["list:"]);
  assert.deepEqual(declined.lines, ["TOOLS[]"]);
});

test("/tools list passes the optional query", async () => {
  const h = withToolsContext();
  await run(h.ctx, "/tools list");
  await run(h.ctx, "/tools list nope");
  assert.deepEqual(h.calls, ["list:", "list:nope"]);
  assert.deepEqual(h.lines, ["TOOLS[]", 'no tools match "nope"']);
});

test("/tools off, on, toggle, bare name, and reset dispatch to the shared operations", async () => {
  const h = withToolsContext();
  await run(h.ctx, "/tools off bash");
  await run(h.ctx, "/tools on bash");
  await run(h.ctx, "/tools toggle grep");
  await run(h.ctx, "/tools bash");
  await run(h.ctx, "/tools reset");
  assert.deepEqual(h.calls, [
    "set:bash:false",
    "set:bash:true",
    "toggle:grep",
    "toggle:bash",
    "reset",
  ]);
  assert.deepEqual(h.lines, [
    "bash: off (applies from next turn)",
    "bash: on (applies from next turn)",
    "grep: off (applies from next turn)",
    "bash: off (applies from next turn)",
    "tools reset: all tools enabled",
  ]);
});

test("missing names print usage and change nothing", async () => {
  const h = withToolsContext();
  for (const input of ["/tools off", "/tools on", "/tools toggle"]) {
    await run(h.ctx, input);
  }
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.lines, [USAGE, USAGE, USAGE]);
});

test("errors from the shared control are printed verbatim", async () => {
  const h = withToolsContext({
    toggleTool: (name) => `unknown tool: ${name}`,
    setToolEnabled: (name) => `tool ${name} is locked: MCP server disabled`,
  });
  await run(h.ctx, "/tools ghost");
  await run(h.ctx, "/tools off mcp__srv__tool");
  assert.deepEqual(h.lines, [
    "unknown tool: ghost",
    "tool mcp__srv__tool is locked: MCP server disabled",
  ]);
});
