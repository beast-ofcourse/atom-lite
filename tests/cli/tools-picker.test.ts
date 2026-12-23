import { test } from "node:test";
import assert from "node:assert/strict";
import {
  openToolsPicker,
  toolPickerItem,
  toolPickerStatus,
} from "../../dist/cli/tools-picker.js";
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

function harness() {
  const listeners: ((data: string) => unknown)[] = [];
  const tui = {
    addInputListener(fn: (data: string) => unknown) {
      listeners.push(fn);
      return () => {
        const i = listeners.indexOf(fn);
        if (i !== -1) listeners.splice(i, 1);
      };
    },
    requestRender() {},
  };
  const added: any[] = [];
  const removed: any[] = [];
  const container = {
    addChild(child: unknown) {
      added.push(child);
    },
    removeChild(child: unknown) {
      removed.push(child);
    },
  };
  return {
    tui,
    container,
    added,
    removed,
    send(data: string) {
      for (const fn of [...listeners]) fn(data);
    },
  };
}

function renderTree(component: any, width = 160): string[] {
  if (!component) return [];
  if (typeof component.getSelectedItem === "function") {
    return component.render(width);
  }
  if (typeof component.text === "string") return [component.text];
  return (component.children ?? []).flatMap((child: any) =>
    renderTree(child, width),
  );
}

function fixture() {
  const state = new ToolDisabledState();
  const inventory = () =>
    buildToolInventory({
      builtInTools: [hostTool("bash"), hostTool("webfetch")],
      extensionLoader: {
        list: () => [
          {
            id: "ext",
            status: "loaded",
            registries: {
              tools: new Map([
                [
                  "deferred_tool",
                  {
                    name: "deferred_tool",
                    label: "deferred_tool",
                    description: "Deferred capability",
                    exposure: "deferred",
                    execute: async () => "ok",
                  },
                ],
              ]),
              activeTools: null,
            },
          },
        ],
      },
      mcpServers: [{ name: "srv", state: "disabled", enabled: false }],
      disabledTools: state.snapshot(),
      codeModeEnabled: false,
    });
  return { state, inventory };
}

test("toolPickerItem formats on, off, locked, origin, exposure, and reason", () => {
  const on = toolPickerItem({
    name: "bash",
    description: "Run commands\nmore",
    origin: { kind: "builtin" },
    exposure: "direct",
    state: "on",
    disabledByUser: false,
  });
  assert.equal(on.label, "[on] bash");
  assert.equal(on.description, "Built-in · Run commands");

  const off = toolPickerItem({
    name: "deferred_tool",
    description: "Deferred capability",
    origin: { kind: "extension", id: "ext" },
    exposure: "deferred",
    state: "off",
    disabledByUser: true,
  });
  assert.equal(off.label, "[off] deferred_tool");
  assert.equal(
    off.description,
    "Extension ext · [deferred] · Deferred capability",
  );

  const locked = toolPickerItem({
    name: "mcp__srv",
    description: "MCP server srv",
    origin: { kind: "mcp", server: "srv" },
    exposure: "direct",
    state: "locked",
    reason: "MCP server disabled",
    disabledByUser: false,
  });
  assert.equal(locked.label, "[locked] mcp__srv");
  assert.equal(
    locked.description,
    "MCP srv · MCP server srv · locked: MCP server disabled",
  );
  assert.equal(
    toolPickerStatus([
      { ...locked, state: "off", reason: undefined },
      { ...locked, state: "locked" },
    ]),
    "↑/↓ select · space toggle · enter close · 1 disabled · applies from next turn",
  );
});

function fixtureControl() {
  const f = fixture();
  const control = new ToolControl({
    state: f.state,
    inventory: () => f.inventory(),
    onChange: () => {},
  });
  return { ...f, control };
}

test("Space toggles the highlighted tool in place and updates labels and count", () => {
  const h = harness();
  const { state, inventory, control } = fixtureControl();
  let closed = 0;
  let restored = 0;
  const handle = openToolsPicker({
    tui: h.tui,
    container: h.container,
    getEntries: () => inventory().entries,
    toggleTool: (name) => {
      const result = control.toggle(name);
      return result.ok ? result.message : result.error;
    },
    onClose: () => {
      closed += 1;
    },
    restoreFocus: () => {
      restored += 1;
    },
  });
  const initial = renderTree(h.added[0]).join("\n");
  assert.match(initial, /\[on\] bash/);
  assert.match(initial, /\[on\] webfetch/);
  assert.match(initial, /\[on\] deferred_tool/);
  assert.match(initial, /\[locked\] mcp__srv/);
  assert.match(initial, /0 disabled · applies from next turn/);

  h.send(" ");
  assert.equal(state.has("bash"), true);
  const afterOff = renderTree(h.added[0]).join("\n");
  assert.match(afterOff, /\[off\] bash/);
  assert.match(afterOff, /1 disabled · applies from next turn/);
  assert.equal(h.removed.length, 0, "picker stays open after toggle");

  h.send(" ");
  assert.equal(state.has("bash"), false);
  const afterOn = renderTree(h.added[0]).join("\n");
  assert.match(afterOn, /\[on\] bash/);
  assert.match(afterOn, /0 disabled · applies from next turn/);

  h.send("\r");
  assert.equal(closed, 1);
  assert.equal(restored, 1, "Enter restores focus");
  assert.equal(h.removed.length, 1);
  handle.close();
  assert.equal(closed, 1, "close is idempotent");
});

test("Space on a locked row changes nothing and explains the reason in the status line", () => {
  const h = harness();
  const { state, inventory, control } = fixtureControl();
  openToolsPicker({
    tui: h.tui,
    container: h.container,
    getEntries: () => inventory().entries,
    toggleTool: (name) => {
      const result = control.toggle(name);
      return result.ok ? result.message : result.error;
    },
    onClose: () => {},
    restoreFocus: () => {},
  });
  for (const ch of "mcp__srv") h.send(ch);
  const filtered = renderTree(h.added[0]).join("\n");
  assert.match(filtered, /\[locked\] mcp__srv/);
  h.send(" ");
  assert.equal(state.size, 0);
  const after = renderTree(h.added[0]).join("\n");
  assert.match(after, /\[locked\] mcp__srv/);
  assert.match(after, /tool mcp__srv is locked: MCP server disabled/);
  assert.equal(h.removed.length, 0);
});

test("typing filters tools, no-match text is tools-specific, and Escape closes and restores focus", () => {
  const h = harness();
  const { inventory, control } = fixtureControl();
  let restored = 0;
  let closed = 0;
  openToolsPicker({
    tui: h.tui,
    container: h.container,
    getEntries: () => inventory().entries,
    toggleTool: (name) => {
      const result = control.toggle(name);
      return result.ok ? result.message : result.error;
    },
    onClose: () => {
      closed += 1;
    },
    restoreFocus: () => {
      restored += 1;
    },
  });
  for (const ch of "web") h.send(ch);
  const filtered = renderTree(h.added[0]).join("\n");
  assert.match(filtered, /\[on\] webfetch/);
  assert.ok(!filtered.includes("[on] bash"));
  assert.ok(!filtered.includes("deferred_tool"));

  for (const ch of "zzz") h.send(ch);
  assert.match(renderTree(h.added[0]).join("\n"), /no tools match "webzzz"/);

  h.send("\x1b");
  assert.equal(closed, 1);
  assert.equal(restored, 1);
  assert.equal(h.removed.length, 1);
});
