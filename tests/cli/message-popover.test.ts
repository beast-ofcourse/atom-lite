import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MESSAGE_POPOVER_WIDTH,
  openMessagePopover,
  type MessagePopoverAction,
  type MessagePopoverItem,
} from "../../dist/cli/message-popover.js";
import { ansiTheme, darkTheme } from "../../dist/cli/theme.js";

const ITEMS: MessagePopoverItem[] = [
  { action: "undo", label: "Undo" },
  { action: "undo-keep-files", label: "Undo without reverting files" },
  { action: "fork", label: "Fork from here" },
];

const withDisabled = (...disabled: MessagePopoverAction[]) =>
  ITEMS.map((item) =>
    disabled.includes(item.action) ? { ...item, disabled: true } : item,
  );

function harness() {
  const listeners: ((data: string) => unknown)[] = [];
  let component: any;
  let overlayOptions: any;
  let hidden = false;
  let hideCount = 0;
  let bounds: any = {
    row: 5,
    col: 10,
    width: MESSAGE_POPOVER_WIDTH,
    height: 7,
  };
  const tui = {
    addInputListener(fn: (data: string) => unknown) {
      listeners.push(fn);
      return () => {
        const i = listeners.indexOf(fn);
        if (i !== -1) listeners.splice(i, 1);
      };
    },
    showOverlay(c: unknown, o: unknown) {
      component = c;
      overlayOptions = o;
      return {
        hide() {
          hidden = true;
          hideCount++;
        },
        setHidden() {},
        isHidden: () => hidden,
        focus() {},
        unfocus() {},
        isFocused: () => false,
        getBounds: () => bounds,
      };
    },
    requestRender() {},
  };
  return {
    tui: tui as any,
    send(data: string) {
      for (const fn of [...listeners]) fn(data);
    },
    listenerCount: () => listeners.length,
    component: () => component,
    overlayOptions: () => overlayOptions,
    hidden: () => hidden,
    hideCount: () => hideCount,
    setBounds: (next: unknown) => {
      bounds = next;
    },
  };
}

function open(h: ReturnType<typeof harness>, overrides: any = {}) {
  const events: string[] = [];
  const handle = openMessagePopover({
    tui: h.tui,
    theme: ansiTheme,
    items: ITEMS,
    anchor: { x: 10, y: 5 },
    onSelect: (action: MessagePopoverAction) => events.push(`select:${action}`),
    onClose: () => events.push("close"),
    restoreFocus: () => events.push("restore"),
    ...overrides,
  });
  return { handle, events };
}

function strip(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function rendered(
  h: ReturnType<typeof harness>,
  width = MESSAGE_POPOVER_WIDTH,
): string[] {
  return (h.component().render(width) as string[]).map(strip);
}

test("popover renders all labels in a bordered box at the anchor, marker on first enabled item", () => {
  const h = harness();
  const { handle } = open(h);
  assert.equal(handle.isOpen(), true);
  assert.deepEqual(h.overlayOptions(), {
    anchor: "top-left",
    row: 5,
    col: 10,
    width: MESSAGE_POPOVER_WIDTH,
    maxHeight: ITEMS.length + 4,
  });

  const lines = rendered(h);
  assert.equal(lines.length, ITEMS.length + 4);
  for (const line of lines) assert.equal(line.length, MESSAGE_POPOVER_WIDTH);
  assert.ok(lines[0].startsWith("┌") && lines[0].endsWith("┐"));
  assert.ok(lines.at(-1)?.startsWith("└") && lines.at(-1)?.endsWith("┘"));
  assert.ok(lines[2].includes("▸ Undo"));
  assert.ok(lines[3].includes("Undo without reverting files"));
  assert.ok(!lines[3].includes("▸"));
  assert.ok(lines[4].includes("Fork from here"));
  handle.close();
});

test("popover selects the first enabled item when earlier items are disabled", () => {
  const h = harness();
  const items = withDisabled("undo");
  const { handle } = open(h, { items });
  const lines = rendered(h);
  assert.ok(!lines[2].includes("▸"));
  assert.ok(lines[3].includes("▸ Undo without reverting files"));

  h.send("\r");
  handle.close();
});

test("popover renders a disabled item (dimmed theme token keeps the label)", () => {
  const h = harness();
  const items = withDisabled("undo-keep-files");
  const { handle } = open(h, { items, theme: darkTheme });
  const lines = rendered(h);
  assert.ok(lines[3].includes("Undo without reverting files"));
  handle.close();
});

test("popover truncates rows to a narrower render width", () => {
  const h = harness();
  const { handle } = open(h);
  const lines = rendered(h, 20);
  assert.equal(lines.length, ITEMS.length + 4);
  for (const line of lines) assert.equal(line.length, 20);
  handle.close();
});

test("popover arrow keys move selection, skip disabled items, and wrap", () => {
  const h = harness();
  const items = withDisabled("undo-keep-files");
  const { events } = open(h, { items });

  h.send("\x1b[B");
  assert.ok(rendered(h)[4].includes("▸ Fork from here"));
  h.send("\x1b[B");
  assert.ok(rendered(h)[2].includes("▸ Undo"));
  h.send("\x1b[A");
  assert.ok(rendered(h)[4].includes("▸ Fork from here"));
  h.send("\r");
  assert.deepEqual(events, ["close", "restore", "select:fork"]);
});

test("popover ignores Kitty key releases and repeats", () => {
  const h = harness();
  const { events } = open(h);
  h.send("\x1b[1;1:1B");
  h.send("\x1b[1;1:3B");
  h.send("\x1b[1;1:2B");
  h.send("\r");
  assert.deepEqual(events, ["close", "restore", "select:undo-keep-files"]);
});

test("popover Enter closes before selecting and removes listener and overlay", () => {
  const h = harness();
  const { handle, events } = open(h);
  h.send("\x1b[B");
  h.send("\r");
  assert.deepEqual(events, ["close", "restore", "select:undo-keep-files"]);
  assert.equal(handle.isOpen(), false);
  assert.equal(h.hidden(), true);
  assert.equal(h.hideCount(), 1);
  assert.equal(h.listenerCount(), 0);

  h.send("\x1b[B");
  h.send("\r");
  assert.deepEqual(events, ["close", "restore", "select:undo-keep-files"]);
  assert.equal(h.hideCount(), 1);
});

test("popover Escape and Ctrl+C dismiss without selecting", () => {
  for (const key of ["\x1b", "\x03"]) {
    const h = harness();
    const { handle, events } = open(h);
    h.send(key);
    assert.deepEqual(events, ["close", "restore"], JSON.stringify(key));
    assert.equal(handle.isOpen(), false);
    assert.equal(h.hidden(), true);
    assert.equal(h.listenerCount(), 0);
  }
});

test("popover with all items disabled never selects and stays put", () => {
  const h = harness();
  const items = withDisabled("undo", "undo-keep-files", "fork");
  const { handle, events } = open(h, { items });
  h.send("\x1b[B");
  h.send("\x1b[A");
  h.send("\r");
  assert.equal(handle.isOpen(), true);
  assert.deepEqual(events, []);
  h.send("\x1b");
  assert.deepEqual(events, ["close", "restore"]);
});

test("popover mouse press on an enabled row selects it after closing", () => {
  const h = harness();
  const { handle, events } = open(h);
  assert.equal(handle.handleMousePress(15, 5 + 2 + 2), true);
  assert.deepEqual(events, ["close", "restore", "select:fork"]);
  assert.equal(handle.isOpen(), false);
  assert.equal(h.hidden(), true);
});

test("popover mouse press on disabled and border rows consumes but stays open", () => {
  const h = harness();
  const items = withDisabled("undo-keep-files");
  const { handle, events } = open(h, { items });
  assert.equal(handle.handleMousePress(15, 5), true);
  assert.equal(handle.handleMousePress(15, 5 + 2 + 1), true);
  assert.equal(handle.handleMousePress(15, 5 + 6), true);
  assert.equal(handle.isOpen(), true);
  assert.deepEqual(events, []);
  handle.close();
});

test("popover mouse press outside bounds dismisses without selecting", () => {
  const h = harness();
  const { handle, events } = open(h);
  assert.equal(handle.handleMousePress(10 + MESSAGE_POPOVER_WIDTH, 7), true);
  assert.deepEqual(events, ["close", "restore"]);
  assert.equal(handle.isOpen(), false);
  assert.equal(handle.handleMousePress(15, 7), false);
});

test("popover mouse press is not consumed when overlay bounds are unknown", () => {
  const h = harness();
  const { handle, events } = open(h);
  h.setBounds(undefined);
  assert.equal(handle.handleMousePress(15, 7), false);
  assert.equal(handle.isOpen(), true);
  assert.deepEqual(events, []);
  handle.close();
});

test("popover double close fires onClose exactly once", () => {
  const h = harness();
  const { handle, events } = open(h);
  handle.close();
  handle.close();
  assert.deepEqual(events, ["close", "restore"]);
  assert.equal(h.hideCount(), 1);
  assert.equal(h.listenerCount(), 0);

  h.send("\r");
  assert.deepEqual(events, ["close", "restore"]);
});

test("component handleMouse selects on left press inside the overlay", () => {
  const h = harness();
  const { events } = open(h);
  const press = (overrides: any = {}) =>
    h.component().handleMouse({
      type: "press",
      button: "left",
      x: 3,
      y: 2,
      screenX: 13,
      screenY: 8,
      width: MESSAGE_POPOVER_WIDTH,
      height: 7,
      shift: false,
      alt: false,
      ctrl: false,
      ...overrides,
    });
  assert.equal(press({ type: "click" }), undefined);
  assert.equal(press({ button: "right" }), undefined);
  assert.deepEqual(events, []);
  assert.deepEqual(press(), { handled: true, capture: true });
  assert.deepEqual(events, ["close", "restore", "select:undo-keep-files"]);
});
