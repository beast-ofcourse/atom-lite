import { test } from "node:test";
import assert from "node:assert/strict";
import type { TUI } from "@earendil-works/pi-tui";
import { installEditorKeybindings } from "../../dist/cli/editor-keybindings.js";
import {
  SelectionEditor,
  injectInverse,
  inverse,
  orderSelection,
  selectionText,
} from "../../dist/cli/selection-editor.js";

const theme = { borderColor: (s: string) => s, selectList: {} };

function makeEditor(text = "", written: string[] = []): SelectionEditor {
  installEditorKeybindings();
  const tui = {
    terminal: { rows: 24, write: (s: string) => written.push(s) },
    requestRender: () => {},
  } as unknown as TUI;
  const editor = new SelectionEditor(tui, theme, {});
  editor.setText(text);
  return editor;
}

// legacy rxvt shift+arrow sequences pi-tui maps to shift+left/right/up/down
const SHIFT_LEFT = "\x1b[d";
const SHIFT_RIGHT = "\x1b[c";
const SHIFT_UP = "\x1b[a";
const SHIFT_DOWN = "\x1b[b";
const CTRL_C = "\x03";

test("orderSelection sorts start before end regardless of direction", () => {
  assert.deepEqual(
    orderSelection({
      start: { line: 1, col: 2 },
      end: { line: 0, col: 5 },
    }),
    { start: { line: 0, col: 5 }, end: { line: 1, col: 2 } },
  );
});

test("selectionText spans partial first/last lines and whole middle lines", () => {
  const lines = ["hello world", "middle", "tail end"];
  assert.equal(
    selectionText(lines, {
      start: { line: 0, col: 6 },
      end: { line: 2, col: 4 },
    }),
    "world\nmiddle\ntail",
  );
});

test("selectionText reverse direction normalizes", () => {
  assert.equal(
    selectionText(["abcdef"], {
      start: { line: 0, col: 4 },
      end: { line: 0, col: 1 },
    }),
    "bcd",
  );
});

test("shift+left selects backward, shift+right grows forward", () => {
  const editor = makeEditor("hello");
  editor.handleInput(SHIFT_LEFT);
  assert.equal(editor.getSelectedText(), "o");
  editor.handleInput(SHIFT_LEFT);
  assert.equal(editor.getSelectedText(), "lo");
  editor.handleInput(SHIFT_RIGHT);
  assert.equal(editor.getSelectedText(), "o");
});

test("xterm CSI-u shift+arrow sequences also select", () => {
  const editor = makeEditor("ab");
  editor.handleInput("\x1b[1;2D"); // shift+left
  assert.equal(editor.getSelectedText(), "b");
  editor.handleInput("\x1b[1;2A"); // shift+up on first line: no move, no loss
});

test("shift+up/down select across lines with sticky column", () => {
  const editor = makeEditor("one\ntwo\nthree");
  editor.handleInput(SHIFT_UP);
  // cursor (2,5) -> (1,3) sticky col: selection (1,3)-(2,5)
  assert.equal(editor.getSelectedText(), "\nthree");
  editor.handleInput(SHIFT_UP);
  assert.ok(editor.hasSelection());
});

test("plain left collapses selection to start, plain right to end", () => {
  const editor = makeEditor("hello");
  editor.handleInput(SHIFT_LEFT);
  editor.handleInput(SHIFT_LEFT);
  assert.equal(editor.getSelectedText(), "lo");
  editor.handleInput("\x1b[C"); // plain right
  assert.equal(editor.hasSelection(), false);
  assert.equal(editor.getText(), "hello");
});

test("typing a character replaces the selection", () => {
  const editor = makeEditor("hello world");
  editor.handleInput(SHIFT_LEFT); // select 'd'
  editor.handleInput(SHIFT_LEFT);
  editor.handleInput(SHIFT_LEFT); // select 'rld'
  assert.equal(editor.getSelectedText(), "rld");
  editor.handleInput("X");
  assert.equal(editor.getText(), "hello woX");
  assert.equal(editor.hasSelection(), false);
});

test("backspace removes only the selection", () => {
  const editor = makeEditor("hello");
  editor.handleInput(SHIFT_LEFT);
  editor.handleInput("\x7f"); // backspace
  assert.equal(editor.getText(), "hell");
  assert.equal(editor.hasSelection(), false);
});

test("delete removes only the selection", () => {
  const editor = makeEditor("hello");
  editor.handleInput(SHIFT_LEFT);
  editor.handleInput("\x1b[3~"); // delete
  assert.equal(editor.getText(), "hell");
});

test("selection spanning lines merges lines on delete", () => {
  const editor = makeEditor("one\ntwo\nthree");
  editor.handleInput(SHIFT_UP); // select 'three'
  editor.handleInput(SHIFT_UP); // select 'two\nthree'
  editor.handleInput("\x7f");
  assert.equal(editor.getText(), "one");
});

test("ctrl+c copies selected text via OSC52", () => {
  const written: string[] = [];
  const editor = makeEditor("hello", written);
  editor.handleInput(SHIFT_LEFT);
  editor.handleInput(SHIFT_LEFT);
  editor.handleInput(CTRL_C);
  assert.equal(editor.getText(), "hello"); // copy does not delete
  const osc52 = written.find((s) => s.startsWith("\x1b]52;c;"));
  assert.ok(osc52, "OSC52 clipboard write emitted");
  const payload = osc52!.slice("\x1b]52;c;".length, -1);
  assert.equal(Buffer.from(payload, "base64").toString("utf8"), "lo");
});

test("render highlights selected cells with inverse video", () => {
  const editor = makeEditor("hello");
  editor.handleInput(SHIFT_LEFT);
  editor.handleInput(SHIFT_LEFT);
  const out = editor.render(40).join("\n");
  assert.ok(out.includes("\x1b[7m"), "inverse on");
  assert.ok(out.includes("\x1b[27m"), "inverse off");
});

test("render without selection is unchanged passthrough", () => {
  const editor = makeEditor("hello");
  const out = editor.render(40).join("\n");
  // no selection inverse beyond pi-tui's own cursor inverse
  assert.ok(!out.includes("hello\x1b[7m")); // sanity, not strict
});

test("no selection while autocomplete picker open (shift+arrow no-op)", () => {
  const editor = makeEditor("hello");
  // force picker open state on the runtime internal
  (editor as unknown as { autocompleteState: unknown }).autocompleteState = {};
  editor.handleInput(SHIFT_LEFT);
  assert.equal(editor.hasSelection(), false);
  assert.equal(editor.getText(), "hello");
});

test("shift+arrow during selection keeps pi-tui grapheme handling (emoji atomic)", () => {
  const editor = makeEditor("a😀b");
  editor.handleInput(SHIFT_LEFT); // select 'b'
  assert.equal(editor.getSelectedText(), "b");
  editor.handleInput(SHIFT_LEFT); // select emoji + 'b' (emoji atomic)
  assert.equal(editor.getSelectedText(), "😀b");
});

test("deleteCurrentLine removes the cursor line and lands at its start", () => {
  const editor = makeEditor("one\ntwo\nthree");
  editor.handleInput(SHIFT_UP); // cursor to line 1 ("two")
  assert.equal(editor.deleteCurrentLine(), true);
  assert.equal(editor.getText(), "one\nthree");
  assert.deepEqual(editor.getCursor(), { line: 1, col: 0 });
});

test("deleteCurrentLine on the only line empties the prompt once", () => {
  const editor = makeEditor("hello");
  assert.equal(editor.deleteCurrentLine(), true);
  assert.equal(editor.getText(), "");
  assert.equal(editor.deleteCurrentLine(), false);
});

test("deleteAllText clears everything and is undoable", () => {
  const editor = makeEditor("one\ntwo");
  assert.equal(editor.deleteAllText(), true);
  assert.equal(editor.getText(), "");
  assert.equal(editor.deleteAllText(), false);
  editor.handleInput("\x1f"); // ctrl+- undo
  assert.equal(editor.getText(), "one\ntwo");
});

test("deleteCurrentLine clears any active selection", () => {
  const editor = makeEditor("hello");
  editor.handleInput(SHIFT_LEFT);
  assert.ok(editor.hasSelection());
  editor.deleteCurrentLine();
  assert.equal(editor.hasSelection(), false);
  assert.equal(editor.getText(), "");
});

test("injectInverse wraps a visible-cell span and protects inner resets", () => {
  const row = "  hello world  ";
  const out = injectInverse(row, 2, 7); // 'hello'
  assert.equal(out, `  \x1b[7mhello\x1b[27m world  `);
});

test("inverse re-emits inverse after inner resets", () => {
  assert.equal(inverse(`a\x1b[27mb`), `\x1b[7ma\x1b[27m\x1b[7mb\x1b[27m`);
});
