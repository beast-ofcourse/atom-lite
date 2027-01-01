import { test } from "node:test";
import assert from "node:assert/strict";
import { visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { UserBox } from "../../dist/cli/user-box.js";

const USER_BG = "\x1b[48;5;24m";

test("user box pads content with a coloured blank line above and below", () => {
  const rows = new UserBox("> hello").render(40);
  assert.equal(rows.length, 4);
  assert.equal(rows[3], "");
  for (const row of rows.slice(0, 3)) {
    assert.ok(
      row.startsWith(USER_BG),
      "padding and content share the box colour",
    );
    assert.equal(visibleWidth(row), 40);
  }
  assert.match(rows[0], /^[\x1b[\];0-9;5m ]+$/);
  assert.ok(!rows[0].includes("hello"));
  assert.match(rows[1], /hello/);
  assert.ok(!rows[2].includes("hello"));
});

test("user box height grows with wrapped lines, keeping the padding", () => {
  const rows = new UserBox(
    "> one\ntwo three four five six seven eight nine",
  ).render(20);
  assert.equal(rows.at(-1), "");
  assert.ok(rows.length > 4, "long message wraps to extra rows");
  for (const row of rows.slice(0, -1)) {
    assert.equal(visibleWidth(row), 20);
  }
});

test("user box claims a left press and reports the click to onMouse", () => {
  const box = new UserBox("> hi");
  const seen: string[] = [];
  box.onMouse = (event) => {
    seen.push(event.type);
    return true;
  };
  const event = (
    type: TuiMouseEvent["type"],
    button: TuiMouseEvent["button"] = "left",
  ): TuiMouseEvent => ({
    type,
    button,
    x: 1,
    y: 1,
    screenX: 1,
    screenY: 1,
    width: 10,
    height: 4,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.deepEqual(box.handleMouse(event("press")), {
    handled: true,
    capture: true,
  });
  assert.deepEqual(box.handleMouse(event("click")), { handled: true });
  assert.deepEqual(seen, ["press", "click"]);
  assert.equal(box.handleMouse(event("press", "right")), undefined);
  assert.deepEqual(seen, ["press", "click"]);
});

test("user box without onMouse declines mouse events", () => {
  const box = new UserBox("> hi");
  const event = (type: TuiMouseEvent["type"]): TuiMouseEvent => ({
    type,
    button: "left",
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 10,
    height: 4,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(box.handleMouse(event("press")), undefined);
  assert.equal(box.handleMouse(event("click")), undefined);
});
