import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALT_D_CLEAR_WINDOW_MS,
  altDAction,
  removeCurrentLine,
} from "../../dist/cli/editor-delete.js";

// Contract: alt+d removes only the logical line under the cursor; the
// cursor lands at the start of the line that took its place.
test("removeCurrentLine removes first, middle, and last lines", () => {
  assert.deepEqual(removeCurrentLine(["one", "two", "three"], 0), {
    lines: ["two", "three"],
    cursorLine: 0,
  });
  assert.deepEqual(removeCurrentLine(["one", "two", "three"], 1), {
    lines: ["one", "three"],
    cursorLine: 1,
  });
  assert.deepEqual(removeCurrentLine(["one", "two", "three"], 2), {
    lines: ["one", "two"],
    cursorLine: 1,
  });
});

test("removeCurrentLine keeps one empty line for empty prompts", () => {
  assert.deepEqual(removeCurrentLine(["only"], 0), {
    lines: [""],
    cursorLine: 0,
  });
  assert.deepEqual(removeCurrentLine([""], 0), { lines: [""], cursorLine: 0 });
  assert.deepEqual(removeCurrentLine([], 0), { lines: [""], cursorLine: 0 });
});

test("removeCurrentLine handles trailing empty lines and clamps cursor", () => {
  assert.deepEqual(removeCurrentLine(["one", ""], 1), {
    lines: ["one"],
    cursorLine: 0,
  });
  assert.deepEqual(removeCurrentLine(["one", "two"], 99), {
    lines: ["one"],
    cursorLine: 0,
  });
});

// Contract: a second alt+d escalates to clear-all only inside the window.
test("altDAction escalates only within the clear window", () => {
  assert.equal(altDAction(null, 1_000), "line");
  assert.equal(altDAction(1_000, 1_000), "clearAll");
  assert.equal(altDAction(1_000, 1_000 + ALT_D_CLEAR_WINDOW_MS), "clearAll");
  assert.equal(altDAction(1_000, 1_000 + ALT_D_CLEAR_WINDOW_MS + 1), "line");
  assert.equal(altDAction(1_000, 999), "line");
});
