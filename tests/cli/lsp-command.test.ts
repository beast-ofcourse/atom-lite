// Contract: /lsp toggles the whole LSP feature through the command registry,
// persists through the context setter, refuses mid-turn, and reports status in
// the shared text form used by the TUI and headless callers.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCommandRegistry,
  LSP_USAGE,
  runLspCommand,
  type CommandContext,
} from "../../dist/cli/commands.js";

function baseContext(): CommandContext {
  return {
    session: { id: "s1", workspace: "/w", provider: "fake", messages: [] },
    runtime: {},
    approvals: { mode: "ask", isTrusted: () => false },
    appendLine: () => {},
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
}

function harness(initial = false) {
  let state = initial;
  let turnActive = false;
  const lines: string[] = [];
  const calls: string[] = [];
  const ctx: CommandContext = {
    ...baseContext(),
    appendLine: (text) => lines.push(text),
    isTurnActive: () => turnActive,
    isLspEnabled: () => state,
    setLspEnabled: async (enabled) => {
      calls.push(`set:${enabled}`);
      state = enabled;
      return `LSP: ${enabled ? "on" : "off"} — applies next turn`;
    },
  };
  return {
    registry: createCommandRegistry(),
    ctx,
    lines,
    calls,
    state: () => state,
    setTurnActive: (active: boolean) => {
      turnActive = active;
    },
  };
}

async function run(command: string, h = harness()) {
  await h.registry.dispatch(command, h.ctx);
  return h;
}

test("/lsp is registered in help and autocomplete", () => {
  const registry = createCommandRegistry();
  assert.ok(registry.get("lsp"));
  assert.match(registry.helpText(), /\/lsp \[on\|off\|toggle\|status\]/);
  assert.match(registry.helpText(), /enable or disable LSP/);
  assert.ok(registry.autocomplete().some((entry) => entry.name === "lsp"));
});

test("/lsp bare toggles on then off and prints the next-turn confirmation", async () => {
  const h = harness(false);
  await run("/lsp", h);
  assert.equal(h.state(), true);
  assert.deepEqual(h.calls, ["set:true"]);
  assert.equal(h.lines[0], "LSP: on — applies next turn");

  await run("/lsp", h);
  assert.equal(h.state(), false);
  assert.deepEqual(h.calls, ["set:true", "set:false"]);
  assert.equal(h.lines[1], "LSP: off — applies next turn");
});

test("/lsp on, off, toggle, status, and unchanged states", async () => {
  const h = harness(false);
  await run("/lsp status", h);
  assert.equal(h.lines.at(-1), "LSP: off");

  await run("/lsp on", h);
  assert.equal(h.lines.at(-1), "LSP: on — applies next turn");
  await run("/lsp on", h);
  assert.equal(h.lines.at(-1), "LSP: on (unchanged)");

  await run("/lsp status", h);
  assert.equal(h.lines.at(-1), "LSP: on");

  await run("/lsp toggle", h);
  assert.equal(h.lines.at(-1), "LSP: off — applies next turn");
  await run("/lsp off", h);
  assert.equal(h.lines.at(-1), "LSP: off (unchanged)");
  assert.deepEqual(h.calls, ["set:true", "set:false"]);
});

test("/LSP resolves to the same command", async () => {
  const h = harness(false);
  await run("/LSP status", h);
  assert.equal(h.lines[0], "LSP: off");
  await run("/LSP on", h);
  assert.equal(h.state(), true);
  assert.equal(h.lines[1], "LSP: on — applies next turn");
});

test("/lsp refuses changes while a turn is running but still reports status", async () => {
  const h = harness(false);
  h.setTurnActive(true);
  await run("/lsp status", h);
  assert.equal(h.lines[0], "LSP: off");
  await run("/lsp on", h);
  assert.equal(h.lines[1], "cannot change LSP while a turn is running");
  assert.equal(h.state(), false);
  assert.deepEqual(h.calls, []);
});

test("/lsp unknown arguments print usage and change nothing", async () => {
  const h = harness(false);
  await run("/lsp maybe", h);
  assert.equal(h.lines[0], LSP_USAGE);
  assert.equal(h.state(), false);
  assert.deepEqual(h.calls, []);
});

test("runLspCommand reports when the surface has no setter", async () => {
  const output = await runLspCommand("on", { isEnabled: () => false });
  assert.equal(output, "LSP unavailable on this surface");
});
