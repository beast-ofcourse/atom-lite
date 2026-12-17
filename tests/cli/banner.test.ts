import { test } from "node:test";
import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { BANNER_LINES, Banner } from "../../dist/cli/banner.js";
import { ansiTheme, darkTheme } from "../../dist/cli/theme.js";

test("banner renders a top-left themed symbol", () => {
  const rows = new Banner(darkTheme).render(100);
  assert.equal(rows.length, BANNER_LINES.length);
  const tokenized = darkTheme.tokens.banner("x");
  const prefix = tokenized.slice(0, tokenized.indexOf("x"));
  const suffix = tokenized.slice(tokenized.indexOf("x") + 1);
  assert.ok(rows.every((row) => row.includes(prefix) && row.endsWith(suffix)));

  // Top-left: no leading padding; symbol lines start at column 0.
  assert.ok(!rows[0].startsWith(" "));
  assert.deepEqual(
    rows.map((r) => stripTerminalSequences(r).trimEnd()),
    BANNER_LINES.map((l) => l.trimEnd()),
  );
});

test("no-colour banner emits no escape sequences", () => {
  for (const row of new Banner(ansiTheme).render(100)) {
    assert.equal(stripTerminalSequences(row), row);
  }
});

test("banner truncates instead of overflowing a narrow terminal", () => {
  for (const row of new Banner().render(24)) {
    assert.ok(visibleWidth(row) <= 24, `width ${visibleWidth(row)}`);
  }
});

test("the update hint renders beside the logo and can be cleared", () => {
  const banner = new Banner(darkTheme);
  banner.setUpdateHint("v9.9.9 available · /update");
  const rows = banner.render(100);
  assert.equal(rows.length, BANNER_LINES.length);

  const middle = stripTerminalSequences(rows[1]);
  assert.ok(middle.startsWith(BANNER_LINES[1]));
  assert.match(middle, /v9\.9\.9 available · \/update/);

  for (const row of banner.render(20)) {
    assert.ok(visibleWidth(row) <= 20, `width ${visibleWidth(row)}`);
  }

  banner.setUpdateHint(null);
  assert.deepEqual(
    banner.render(100).map((r) => stripTerminalSequences(r).trimEnd()),
    BANNER_LINES.map((l) => l.trimEnd()),
  );
});
