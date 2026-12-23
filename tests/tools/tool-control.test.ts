import { test } from "node:test";
import assert from "node:assert/strict";
import { buildToolInventory } from "../../dist/tools/inventory.js";
import { ToolControl } from "../../dist/tools/tool-control.js";
import { ToolDisabledState } from "../../dist/tools/user-disabled.js";
import type { Tool } from "../../dist/tools/types.js";

function hostTool(name: string): Tool {
  return {
    definition: {
      name,
      description: `${name} description`,
      parameters: { type: "object", properties: {} },
    },
    async execute(call) {
      return { toolCallId: call.id, name, content: name };
    },
  };
}

function fixture(options: { allowlist?: Set<string> } = {}) {
  const state = new ToolDisabledState();
  const changes: number[] = [];
  const persisted: string[][] = [];
  const inventory = () =>
    buildToolInventory({
      builtInTools: [hostTool("read"), hostTool("bash")],
      mcpTools: [
        {
          ...hostTool("mcp__srv__tool"),
          mcpServer: { name: "srv" },
        },
      ],
      allowlist: options.allowlist,
      disabledTools: state.snapshot(),
      codeModeEnabled: false,
    });
  const control = new ToolControl({
    state,
    inventory,
    onChange: () => changes.push(state.size),
    persist: (names) => persisted.push(names),
  });
  return { state, control, changes, persisted, inventory };
}

test("disable, enable, and toggle report state and persist through the shared control", () => {
  const f = fixture();
  assert.equal(f.control.setEnabled("bash", false).ok, true);
  assert.deepEqual(f.state.list(), ["bash"]);
  assert.equal(
    f.inventory().entries.find((entry) => entry.name === "bash")?.state,
    "off",
  );
  assert.deepEqual(f.changes, [1]);
  assert.deepEqual(f.persisted, [["bash"]]);

  const enabled = f.control.setEnabled("bash", true);
  assert.deepEqual(enabled, {
    ok: true,
    message: "bash: on (applies from next turn)",
  });
  assert.deepEqual(f.state.list(), []);
  assert.deepEqual(f.persisted, [["bash"], []]);

  const toggledOff = f.control.toggle("mcp__srv__tool");
  assert.deepEqual(toggledOff, {
    ok: true,
    message: "mcp__srv__tool: off (applies from next turn)",
  });
  assert.deepEqual(f.state.list(), ["mcp__srv__tool"]);
  const toggledOn = f.control.toggle("mcp__srv__tool");
  assert.deepEqual(toggledOn, {
    ok: true,
    message: "mcp__srv__tool: on (applies from next turn)",
  });
  assert.deepEqual(f.state.list(), []);
});

test("unknown and locked tools error without changing state or persisting", () => {
  const f = fixture({ allowlist: new Set(["read", "bash", "srv"]) });
  const unknown = f.control.toggle("nope");
  assert.deepEqual(unknown, { ok: false, error: "unknown tool: nope" });
  const locked = f.control.setEnabled("mcp__srv__tool", false);
  assert.deepEqual(locked, {
    ok: false,
    error: "tool mcp__srv__tool is locked: not in --tools allowlist",
  });
  assert.deepEqual(f.state.list(), []);
  assert.deepEqual(f.changes, []);
  assert.deepEqual(f.persisted, []);
});

test("reset clears disabled tools, persists an empty list, and is a no-op when empty", () => {
  const f = fixture();
  assert.deepEqual(f.control.reset(), {
    ok: true,
    message: "no tools are disabled",
  });
  assert.deepEqual(f.persisted, [[]]);
  assert.deepEqual(f.changes, []);

  f.control.setEnabled("bash", false);
  f.control.setEnabled("read", false);
  assert.deepEqual(f.state.list(), ["bash", "read"]);
  assert.deepEqual(f.control.reset(), {
    ok: true,
    message: "tools reset: all tools enabled",
  });
  assert.deepEqual(f.state.list(), []);
  assert.deepEqual(f.persisted, [[], ["bash"], ["bash", "read"], []]);
  assert.deepEqual(f.changes, [1, 2, 0]);
});

test("unknown names from config stay inert, are preserved on write-back, and apply when the tool appears", () => {
  const available = false;
  const state = new ToolDisabledState(["ghost_tool"]);
  const persisted: string[][] = [];
  const control = new ToolControl({
    state,
    inventory: () =>
      buildToolInventory({
        builtInTools: available
          ? [hostTool("bash"), hostTool("ghost_tool")]
          : [hostTool("bash")],
        disabledTools: state.snapshot(),
        codeModeEnabled: false,
      }),
    onChange: () => {},
    persist: (names) => persisted.push(names),
  });
  assert.equal(control.list().includes("ghost_tool"), false);
  assert.deepEqual(control.setEnabled("bash", false), {
    ok: true,
    message: "bash: off (applies from next turn)",
  });
  assert.deepEqual(persisted, [["bash", "ghost_tool"]]);
  const withGhost = buildToolInventory({
    builtInTools: [hostTool("bash"), hostTool("ghost_tool")],
    disabledTools: state.snapshot(),
    codeModeEnabled: false,
  });
  assert.equal(
    withGhost.entries.find((entry) => entry.name === "ghost_tool")?.state,
    "off",
  );
});

test("a persistence failure rolls back the state and skips onChange", () => {
  const state = new ToolDisabledState();
  let changes = 0;
  const control = new ToolControl({
    state,
    inventory: () =>
      buildToolInventory({
        builtInTools: [hostTool("bash")],
        disabledTools: state.snapshot(),
        codeModeEnabled: false,
      }),
    onChange: () => {
      changes += 1;
    },
    persist: () => {
      throw new Error("disk full");
    },
  });
  assert.throws(() => control.setEnabled("bash", false), /disk full/);
  assert.deepEqual(state.list(), []);
  assert.equal(changes, 0);

  state.disable("bash");
  assert.throws(() => control.reset(), /disk full/);
  assert.deepEqual(state.list(), ["bash"]);
  assert.equal(changes, 0);
});

test("without a persist callback toggling never writes configuration", () => {
  const state = new ToolDisabledState();
  const control = new ToolControl({
    state,
    inventory: () =>
      buildToolInventory({
        builtInTools: [hostTool("bash")],
        disabledTools: state.snapshot(),
        codeModeEnabled: false,
      }),
    onChange: () => {},
  });
  assert.deepEqual(control.setEnabled("bash", false), {
    ok: true,
    message: "bash: off (applies from next turn)",
  });
  assert.deepEqual(
    control.list(),
    "Built-in:\n  [off] bash — bash description",
  );
});
