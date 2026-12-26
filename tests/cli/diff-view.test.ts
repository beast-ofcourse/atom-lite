import { test } from "node:test";
import assert from "node:assert/strict";
import { DiffView } from "../../dist/cli/diff-view.js";
import { darkTheme } from "../../dist/cli/theme.js";

const PANEL_BG = "\x1b[48;5;236m";
const RESET = "\x1b[0m";

test("DiffView renders added and removed lines with colors", () => {
  const view = new DiffView({
    lines: ["--- a/a.ts", "+++ b/a.ts", "+added", "-removed"],
    path: "a.ts",
  });
  const rows = view.render(60);
  const rendered = rows.join("\n");
  assert.ok(rendered.includes(darkTheme.tokens.diffAdded("+added")));
  assert.ok(rendered.includes(darkTheme.tokens.diffRemoved("-removed")));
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
    rows
      .find((row) => row.includes("+added"))
      ?.startsWith(darkTheme.backgrounds.diffAdded),
    "added line carries the green tint",
  );
  assert.ok(
    rows
      .find((row) => row.includes("-removed"))
      ?.startsWith(darkTheme.backgrounds.diffRemoved),
    "removed line carries the red tint",
  );
  assert.ok(
    rows.at(-1)?.includes("-removed"),
    "no trailing blank bar after the diff",
  );
});

test("DiffView uses an explicit base background for context rows", () => {
  const base = "\x1b[48;5;100m";
  const view = new DiffView({
    lines: ["+added", "-removed", " context"],
    background: base,
  });
  const rows = view.render(60);
  assert.ok(
    rows.find((row) => row.includes("context"))?.startsWith(base),
    "context rows use the explicit background",
  );
  assert.ok(
    rows
      .find((row) => row.includes("+added"))
      ?.startsWith(darkTheme.backgrounds.diffAdded),
    "added rows keep their tint over the explicit background",
  );

  view.setBackground(undefined);
  assert.ok(
    view
      .render(60)
      .find((row) => row.includes("context"))
      ?.startsWith(PANEL_BG),
    "clearing the background falls back to the shared panel",
  );
});

test("DiffView truncates large diffs", () => {
  const lines = Array.from({ length: 500 }, (_, i) => `+ line ${i}`);
  const view = new DiffView({ lines, maxLines: 10 });
  const rendered = view.render(60).join("\n");
  assert.match(rendered, /more lines truncated/);
});

test("DiffView keeps a 400-line diff plus its truncation marker", () => {
  const lines = Array.from({ length: 400 }, (_, i) => `+ line ${i}`);
  lines.push("... (10 more lines truncated)");
  const view = new DiffView({ lines });
  const rendered = view.render(60).join("\n");
  assert.match(rendered, /\.\.\. \(10 more lines truncated\)/);
  assert.ok(!rendered.includes("… 1 more lines truncated"));
});

test("DiffView.appendLines grows the diff, updates counts, and invalidates the cache", () => {
  const view = new DiffView({ lines: ["+one"], path: "a.ts" });
  const first = view.render(60);
  assert.match(first.join("\n"), /\+1/);
  assert.match(first.join("\n"), /-0/);

  view.appendLines(["+two", "-old"]);
  const second = view.render(60);
  assert.notStrictEqual(second, first);
  assert.match(second.join("\n"), /\+2/);
  assert.match(second.join("\n"), /-1/);
  assert.match(second.join("\n"), /\+two/);
  assert.match(second.join("\n"), /-old/);
});
