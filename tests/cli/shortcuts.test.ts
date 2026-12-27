import { test } from "node:test";
import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  buildShortcutRows,
  formatShortcutsMarkdown,
  ShortcutTable,
  type ShortcutGroup,
} from "../../dist/cli/shortcuts.js";
import { darkTheme } from "../../dist/cli/theme.js";

function findRow(groups: ShortcutGroup[], action: string) {
  for (const group of groups) {
    const row = group.rows.find((candidate) => candidate.action === action);
    if (row) return row;
  }
  return undefined;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

test("background shell keybinding defaults to alt+b and can be disabled", () => {
  assert.equal(
    findRow(buildShortcutRows({}), "Move running shell command to background")
      ?.key,
    "alt+b",
  );
  assert.equal(
    findRow(
      buildShortcutRows({ backgroundShell: null }),
      "Move running shell command to background",
    )?.disabled,
    true,
  );
});

test("subagent panel keybinding defaults to ctrl+g and can be disabled", () => {
  assert.equal(
    findRow(buildShortcutRows({}), "Focus subagent panel")?.key,
    "ctrl+g",
  );
  assert.equal(
    findRow(
      buildShortcutRows({ toggleSubagentPanel: null }),
      "Focus subagent panel",
    )?.disabled,
    true,
  );
});

// Contract: configurable actions show their resolved binding, with config
// defaults when unset and (disabled) when explicitly null.
test("rows reflect configured bindings, defaults, and disabled actions", () => {
  const defaults = buildShortcutRows({});
  assert.equal(findRow(defaults, "Jump to transcript bottom")?.key, "ctrl+b");
  assert.equal(findRow(defaults, "Previous input history")?.key, "up");

  const configured = buildShortcutRows({
    jumpBottom: "ctrl+g",
    toggleThinking: null,
  });
  assert.equal(findRow(configured, "Jump to transcript bottom")?.key, "ctrl+g");
  const disabled = findRow(configured, "Toggle thinking display");
  assert.equal(disabled?.key, "(disabled)");
  assert.equal(disabled?.disabled, true);
});

// Contract: Home/End transcript jumps are built-in rows, not configurable.
test("home and end transcript jumps are listed", () => {
  const row = findRow(
    buildShortcutRows({}),
    "Jump to transcript start / end (empty prompt)",
  );
  assert.equal(row?.key, "home / end");
});

// Contract: cycle-variant rows appear only when the user bound them.
test("cycle variant rows appear only when configured", () => {
  assert.equal(
    findRow(buildShortcutRows({}), "Cycle model variant"),
    undefined,
  );
  const configured = buildShortcutRows({ cycleVariant: "ctrl+r" });
  assert.equal(findRow(configured, "Cycle model variant")?.key, "ctrl+r");
});

// Contract: editor delete rows document alt+d line/prompt deletion and the
// corrected ctrl+shift+backspace (line-start, not whole-line) behavior.
test("editor rows include alt+d deletions", () => {
  const groups = buildShortcutRows({});
  assert.equal(findRow(groups, "Delete current line in prompt")?.key, "alt+d");
  assert.equal(
    findRow(groups, "Delete entire prompt")?.key,
    "alt+d twice (fast)",
  );
  assert.equal(
    findRow(groups, "Delete to line start (Kitty terminals)")?.key,
    "ctrl+shift+backspace",
  );
});

// Contract: configured bindings outside the curated list still print.
test("unknown configured bindings are appended under Configured", () => {
  const groups = buildShortcutRows({ myThing: "ctrl+k" });
  const configured = groups.find((group) => group.title === "Configured");
  assert.deepEqual(configured?.rows, [{ key: "ctrl+k", action: "myThing" }]);
});

test("shortcuts format as GFM tables grouped by section", () => {
  const markdown = formatShortcutsMarkdown(
    buildShortcutRows({ toggleThinking: null }),
  );
  assert.ok(markdown.startsWith("## Keyboard shortcuts"));
  assert.match(markdown, /### Prompt\n\n\| Key \| Action \|/);
  assert.match(markdown, /\| --- \| --- \|/);
  assert.match(markdown, /\| `enter` \| Submit prompt/);
  assert.match(markdown, /### Turn and view/);
  assert.match(markdown, /### Editor/);
  assert.match(markdown, /\| \(disabled\) \| Toggle thinking display \|/);
  assert.ok(markdown.includes("| `ctrl+b` | Jump to transcript bottom |"));
});

test("shortcut markdown escapes table pipes and newlines in cells", () => {
  const markdown = formatShortcutsMarkdown([
    {
      title: "Custom",
      rows: [{ key: "ctrl+x", action: "Run a | b\nnext line" }],
    },
  ]);
  assert.ok(markdown.includes("Run a \\| b next line"));
});

// Contract: table renders aligned Key/Action columns with group headers and
// never exceeds the terminal width, wrapping long actions at narrow widths.
test("table renders grouped columns within width", () => {
  const table = new ShortcutTable(
    darkTheme,
    buildShortcutRows({ toggleThinking: null }),
  );

  const wide = table.render(80).map(stripAnsi);
  assert.ok(wide.some((line) => line.includes("Keyboard shortcuts")));
  assert.ok(
    wide.some((line) => line.includes("Key") && line.includes("Action")),
  );
  assert.ok(wide.some((line) => line.includes("Prompt")));
  assert.ok(wide.some((line) => line.includes("Turn and view")));
  assert.ok(wide.some((line) => line.includes("Editor")));
  assert.ok(wide.some((line) => line.includes("ctrl+b")));
  assert.ok(wide.some((line) => line.includes("(disabled)")));
  for (const line of table.render(80)) {
    assert.ok(visibleWidth(line) <= 80, line);
  }

  const narrowLines = table.render(40);
  for (const line of narrowLines) {
    assert.ok(visibleWidth(line) <= 40, stripAnsi(line));
  }
  const narrow = narrowLines.map(stripAnsi);
  assert.ok(
    narrow.some((line) => line.includes("│") && line.includes("Submit")),
    "table rows wrap inside the action column",
  );
});
