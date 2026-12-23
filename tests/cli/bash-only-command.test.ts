// Contract: /bash-only toggles the runtime bash-only flag through the command
// registry, refuses mid-turn, reports status, and never touches config.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCommandRegistry,
  type CommandContext,
} from "../../dist/cli/commands.js";

function harness(initial = false) {
  let state = initial;
  let turnActive = false;
  const lines: string[] = [];
  const calls: string[] = [];
  const runtimeWrites: string[] = [];
  const runtime = new Proxy(
    {},
    {
      set(_target, property) {
        runtimeWrites.push(String(property));
        return true;
      },
    },
  );
  const ctx: CommandContext = {
    session: { id: "s1", workspace: "/w", provider: "fake", messages: [] },
    runtime,
    approvals: { mode: "ask", isTrusted: () => false },
    appendLine: (text) => lines.push(text),
    clearContent: () => {},
    newSession: () => calls.push("new-session"),
    updateStatus: () => calls.push("status"),
    runDoctor: async () => "ok",
    runMcp: async () => {},
    runCompact: async () => {},
    runUpdate: async () => {},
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
    extensionDoctorJson: () => "",
    reloadExtensions: async () => {},
    switchModel: () => {},
    startProviderSetup: () => {},
    setVariant: () => {},
    setCodeMode: () => {},
    setTheme: () => {},
    listSkills: () => [],
    loadSkill: async () => true,
    listAgents: () => [],
    activateAgent: () => {},
    openAgentPicker: () => {},
    runTurn: async () => {},
    steer: async () => {},
    runUndo: () => {},
    runRedo: () => {},
    setProjectTrust: () => {},
    changeDirectory: () => {},
    requestExit: () => {},
    isTurnActive: () => turnActive,
    isBashOnly: () => state,
    setBashOnly: (enabled) => {
      calls.push(`setBashOnly:${enabled}`);
      state = enabled;
    },
  };
  return {
    registry: createCommandRegistry(),
    ctx,
    lines,
    calls,
    runtimeWrites: () => [...runtimeWrites],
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

test("/bash-only is registered with help and autocomplete", () => {
  const h = harness();
  const command = h.registry.get("bash-only");
  assert.ok(command, "command exists");
  assert.match(h.registry.helpText(), /\/bash-only/);
  assert.ok(
    h.registry.autocomplete().some((entry) => entry.name === "bash-only"),
  );
});

test("/bash-only bare toggles on then off", async () => {
  const h = harness(false);
  await run("/bash-only", h);
  assert.equal(h.state(), true);
  assert.deepEqual(h.calls, ["setBashOnly:true", "status"]);
  assert.match(h.lines[0], /^bash-only: on/);

  await run("/bash-only", h);
  assert.equal(h.state(), false);
  assert.deepEqual(h.calls, [
    "setBashOnly:true",
    "status",
    "setBashOnly:false",
    "status",
  ]);
  assert.match(h.lines[1], /^bash-only: off/);
});

test("/bash-only on and off are idempotent", async () => {
  const h = harness(false);
  await run("/bash-only on", h);
  assert.equal(h.state(), true);
  assert.match(h.lines[0], /^bash-only: on/);

  const linesBefore = h.lines.length;
  await run("/bash-only on", h);
  assert.equal(h.state(), true);
  assert.match(h.lines[linesBefore], /^bash-only: on/);

  await run("/bash-only off", h);
  assert.equal(h.state(), false);
  assert.match(h.lines.at(-1), /^bash-only: off/);

  const callsBefore = h.calls.length;
  await run("/bash-only off", h);
  assert.equal(h.state(), false);
  assert.equal(h.calls.length, callsBefore, "no setter call when unchanged");
  assert.match(h.lines.at(-1), /^bash-only: off/);
});

test("/bash-only status reports without changing state", async () => {
  const on = harness(true);
  await run("/bash-only status", on);
  assert.equal(on.state(), true);
  assert.deepEqual(on.calls, []);
  assert.equal(on.lines[0], "bash-only: on");

  const off = harness(false);
  await run("/bash-only status", off);
  assert.equal(off.state(), false);
  assert.equal(off.lines[0], "bash-only: off");
});

test("/bash-only with an unknown argument prints usage and changes nothing", async () => {
  const h = harness(false);
  await run("/bash-only maybe", h);
  assert.equal(h.state(), false);
  assert.deepEqual(h.calls, []);
  assert.equal(h.lines[0], "usage: /bash-only [on|off|toggle|status]");
});

test("/bash-only refuses to change state while a turn is running", async () => {
  const h = harness(false);
  h.setTurnActive(true);
  await run("/bash-only", h);
  assert.equal(h.state(), false);
  assert.deepEqual(h.calls, []);
  assert.equal(h.lines[0], "cannot change bash-only while a turn is running");

  const on = harness(true);
  on.setTurnActive(true);
  await run("/bash-only off", on);
  assert.equal(on.state(), true);
  assert.equal(on.lines[0], "cannot change bash-only while a turn is running");
});

test("/bash-only status still works while a turn is running", async () => {
  const h = harness(true);
  h.setTurnActive(true);
  await run("/bash-only status", h);
  assert.equal(h.lines[0], "bash-only: on");
  assert.deepEqual(h.calls, []);
});

test("/bash-only changes state only through the context callback", async () => {
  const h = harness(false);
  await run("/bash-only on", h);
  await run("/bash-only off", h);
  await run("/bash-only", h);
  assert.deepEqual(h.runtimeWrites(), []);
  assert.deepEqual(h.calls, [
    "setBashOnly:true",
    "status",
    "setBashOnly:false",
    "status",
    "setBashOnly:true",
    "status",
  ]);
});
