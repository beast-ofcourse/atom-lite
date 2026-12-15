import { test } from "node:test";
import assert from "node:assert/strict";
import { DiffView } from "../../dist/cli/diff-view.js";
import { GREEN, RED } from "../../dist/cli/panel.js";

const PANEL_BG = "\x1b[48;5;236m";
const ADDED_BG = "\x1b[48;5;22m";
const REMOVED_BG = "\x1b[48;5;52m";
const RESET = "\x1b[0m";

test("DiffView renders added and removed lines with colors", () => {
  const view = new DiffView({
    lines: ["--- a/a.ts", "+++ b/a.ts", "+added", "-removed"],
    path: "a.ts",
  });
  const rows = view.render(60);
  const rendered = rows.join("\n");
  assert.ok(rendered.includes(GREEN));
  assert.ok(rendered.includes(RED));
  assert.match(rendered, /\+added/);
  assert.match(rendered, /-removed/);
  assert.match(rendered, /a\.ts/);
  assert.ok(!rendered.includes("\x1b[40m"), "no legacy black background");

  const header = rows.find((row) => row.includes("diff · a.ts"));
  assert.ok(header?.startsWith(PANEL_BG), "header uses the shared panel bg");
  assert.ok(
    header?.includes(`${RESET}${PANEL_BG}`),
    "bold header reset does not punch a hole in the fill",
  );
  assert.ok(
    rows.find((row) => row.includes("+added"))?.startsWith(ADDED_BG),
    "added line carries the green tint",
  );
  assert.ok(
    rows.find((row) => row.includes("-removed"))?.startsWith(REMOVED_BG),
    "removed line carries the red tint",
  );
  assert.ok(
    rows.at(-1)?.includes("-removed"),
    "no trailing blank bar after the diff",
  );
});

test("DiffView truncates large diffs", () => {
  const lines = Array.from({ length: 500 }, (_, i) => `+ line ${i}`);
  const view = new DiffView({ lines, maxLines: 10 });
  const rendered = view.render(60).join("\n");
  assert.match(rendered, /more lines truncated/);
});
