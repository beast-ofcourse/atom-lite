import { test } from "node:test";
import assert from "node:assert/strict";
import {
  openSearchablePicker,
  type PickerItem,
} from "../../dist/cli/picker.js";
import { ansiTheme } from "../../dist/cli/theme.js";

const ITEMS: PickerItem[] = [
  {
    value: "kilo\u0000kilo-auto/free",
    label: "kilo-auto/free",
    description: "Kilo",
  },
  {
    value: "openai\u0000gpt-4o-mini",
    label: "gpt-4o-mini",
    description: "OpenAI",
  },
  {
    value: "google\u0000gemini-2.5-flash",
    label: "gemini-2.5-flash",
    description: "Google",
  },
];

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

function textContent(component: any): string[] {
  if (typeof component?.text === "string") return [component.text];
  return (component?.children ?? []).flatMap(textContent);
}

test("picker moves with Kitty arrow press and ignores the release", () => {
  const h = harness();
  let picked: PickerItem | undefined;
  openSearchablePicker({
    tui: h.tui,
    container: h.container,
    title: "model",
    items: ITEMS,
    onSelect: (item) => (picked = item),
    onCancel: () => assert.fail("unexpected cancel"),
  });

  // Down press, then the matching release event, then Enter.
  h.send("\x1b[1;1:1B");
  h.send("\x1b[1;1:3B");
  h.send("\r");
  assert.equal(picked?.label, "gpt-4o-mini");
});

test("picker still supports legacy arrow sequences", () => {
  const h = harness();
  let picked: PickerItem | undefined;
  openSearchablePicker({
    tui: h.tui,
    container: h.container,
    title: "model",
    items: ITEMS,
    onSelect: (item) => (picked = item),
    onCancel: () => assert.fail("unexpected cancel"),
  });

  h.send("\x1b[B");
  h.send("\x1b[B");
  h.send("\r");
  assert.equal(picked?.label, "gemini-2.5-flash");
});

test("picker can keep the overlay open after a selection", () => {
  const h = harness();
  const picked: PickerItem[] = [];
  const picker = openSearchablePicker({
    tui: h.tui,
    container: h.container,
    title: "sessions",
    items: ITEMS,
    closeOnSelect: false,
    onSelect: (item) => picked.push(item),
    onCancel: () => assert.fail("unexpected cancel"),
  });

  h.send("\r");
  assert.equal(picked.length, 1);
  assert.equal(h.removed.length, 0);

  picker.close();
  assert.equal(h.removed.length, 1);
});

test("space toggles the highlighted item without closing or searching", () => {
  const h = harness();
  const toggled: string[] = [];
  const picker = openSearchablePicker({
    tui: h.tui,
    container: h.container,
    title: "mcp",
    items: ITEMS,
    closeOnSelect: false,
    onToggle: (item) => toggled.push(item.value),
    onSelect: () => assert.fail("unexpected select"),
    onCancel: () => assert.fail("unexpected cancel"),
  });

  h.send("\x1b[B");
  h.send(" ");
  assert.deepEqual(toggled, ["openai\u0000gpt-4o-mini"]);
  assert.equal(h.removed.length, 0);
  assert.ok(textContent(h.added[0]).join("\n").includes("type to search"));
  picker.close();
});

test("Kitty space toggles the highlighted item", () => {
  const h = harness();
  const toggled: string[] = [];
  openSearchablePicker({
    tui: h.tui,
    container: h.container,
    title: "mcp",
    items: ITEMS,
    onToggle: (item) => toggled.push(item.value),
    onSelect: () => assert.fail("unexpected select"),
    onCancel: () => assert.fail("unexpected cancel"),
  });

  h.send("\x1b[32u");
  assert.deepEqual(toggled, ["kilo\u0000kilo-auto/free"]);
});

test("space still types into the search when no toggle hook exists", () => {
  const h = harness();
  openSearchablePicker({
    tui: h.tui,
    container: h.container,
    title: "model",
    items: ITEMS,
    onSelect: () => {},
    onCancel: () => {},
  });

  h.send(" ");
  assert.ok(textContent(h.added[0]).join("\n").includes("search:"));
});

test("picker closes on Kitty and legacy Escape", () => {
  for (const escape of ["\x1b[27u", "\x1b"]) {
    const h = harness();
    let cancelled = false;
    openSearchablePicker({
      tui: h.tui,
      container: h.container,
      title: "model",
      items: ITEMS,
      onSelect: () => assert.fail("unexpected select"),
      onCancel: () => (cancelled = true),
    });
    h.send(escape);
    assert.equal(cancelled, true, `escape ${JSON.stringify(escape)}`);
  }
});

test("picker decodes Kitty printable keys into the search query", () => {
  const h = harness();
  let picked: PickerItem | undefined;
  openSearchablePicker({
    tui: h.tui,
    container: h.container,
    title: "model",
    items: ITEMS,
    onSelect: (item) => (picked = item),
    onCancel: () => assert.fail("unexpected cancel"),
  });

  // Kitty CSI-u for "gem".
  h.send("\x1b[103u");
  h.send("\x1b[101u");
  h.send("\x1b[109u");
  h.send("\r");
  assert.equal(picked?.label, "gemini-2.5-flash");
});

test("picker preselects the requested initial value", () => {
  const h = harness();
  let picked: PickerItem | undefined;
  openSearchablePicker({
    tui: h.tui,
    container: h.container,
    title: "theme",
    items: ITEMS,
    initialValue: ITEMS[1].value,
    onSelect: (item) => (picked = item),
    onCancel: () => assert.fail("unexpected cancel"),
  });

  h.send("\r");
  assert.equal(picked?.label, "gpt-4o-mini");
});

test("picker renders through theme tokens, including no-colour mode", () => {
  const h = harness();
  openSearchablePicker({
    tui: h.tui,
    container: h.container,
    title: "model",
    theme: ansiTheme,
    items: ITEMS,
    onSelect: () => {},
    onCancel: () => {},
  });

  h.send("g");
  const rendered = textContent(h.added[0]).join("\n");
  assert.ok(rendered.includes("search:"));
  assert.equal(rendered.includes("\x1b"), false);
});

test("picker calls onClose for select, cancel, and external close once each", () => {
  const h = harness();
  let closes = 0;
  const picker = openSearchablePicker({
    tui: h.tui,
    container: h.container,
    title: "subagents",
    items: ITEMS,
    onSelect: () => {},
    onCancel: () => {},
    onClose: () => closes++,
  });
  h.send("\r");
  assert.equal(closes, 1);
  picker.close();
  assert.equal(closes, 1);

  const h2 = harness();
  let cancels = 0;
  let closes2 = 0;
  openSearchablePicker({
    tui: h2.tui,
    container: h2.container,
    title: "subagents",
    items: ITEMS,
    onSelect: () => {},
    onCancel: () => {
      cancels++;
      assert.equal(closes2, 1);
    },
    onClose: () => closes2++,
  });
  h2.send("\x1b");
  assert.equal(cancels, 1);
  assert.equal(closes2, 1);
});
