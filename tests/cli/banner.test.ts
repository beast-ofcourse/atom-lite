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

test("the startup tip renders beside the logo, truncates, and can be cleared", () => {
  const banner = new Banner(darkTheme);
  banner.setTip("Shift+Tab rewrites your draft prompt in place");

  const rows = banner.render(120);
  assert.equal(rows.length, BANNER_LINES.length);
  const tipRow = stripTerminalSequences(rows[BANNER_LINES.length - 1]);
  assert.ok(tipRow.startsWith(BANNER_LINES[BANNER_LINES.length - 1]));
  assert.match(tipRow, /Tip: Shift\+Tab rewrites your draft prompt in place/);

  for (const row of banner.render(20)) {
    assert.ok(visibleWidth(row) <= 20, `width ${visibleWidth(row)}`);
  }

  banner.setTip(null);
  assert.deepEqual(
    banner.render(120).map((r) => stripTerminalSequences(r).trimEnd()),
    BANNER_LINES.map((l) => l.trimEnd()),
  );
});

test("the update hint and startup tip occupy separate rows", () => {
  const banner = new Banner(darkTheme);
  banner.setUpdateHint("v9.9.9 available · /update");
  banner.setTip("Tab toggles between plan and yolo mode");

  const rows = banner.render(120).map((r) => stripTerminalSequences(r));
  assert.match(rows[1], /v9\.9\.9 available · \/update/);
  assert.match(rows[2], /Tip: Tab toggles between plan and yolo mode/);
  assert.doesNotMatch(rows[1], /Tip:/);
});
