import { test } from "node:test";
import assert from "node:assert/strict";
import { visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { ToolBox, formatToolArgs } from "../../dist/cli/tool-box.js";

const CYAN = "\x1b[36m";
const YELLOW = "\x1b[33m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const GREEN_BG = "\x1b[48;5;22m";
const RED_BG = "\x1b[48;5;52m";

function mouseEvent(
  type: TuiMouseEvent["type"],
  button: TuiMouseEvent["button"] = "left",
): TuiMouseEvent {
  return {
    type,
    button,
    x: 1,
    y: 1,
    screenX: 1,
    screenY: 1,
    width: 80,
    height: 24,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

test("tool call and live output use separate coloured panels", () => {
  const box = new ToolBox({
    id: "1",
    name: "bash",
    args: { command: "npm test" },
  });
  box.appendLive("running tests\nPASS one\n");
  const rows = box.render(60);
  const rendered = rows.join("\n");
  assert.match(rendered, /bash · running/);
  assert.match(rendered, /\$ npm test/);
  assert.match(rendered, /output · live/);
  assert.ok(rendered.includes(CYAN), "call panel is cyan");
  assert.ok(rendered.includes(YELLOW), "live output panel is yellow");
  assert.ok(
    rows.every((row) => row.startsWith(GREEN_BG)),
    "running panel sits on the green background",
  );
  for (const row of rows) {
    assert.ok(visibleWidth(row) <= 60, `width ${visibleWidth(row)}`);
  }
});

test("successful and failed results colour the output panel differently", () => {
  const ok = new ToolBox({ id: "1", name: "read", args: { path: "a.ts" } });
  ok.setResult("line one\nline two");
  const okRows = ok.render(60);
  assert.ok(okRows.join("\n").includes(GREEN));
  assert.ok(
    okRows.every((row) => row.startsWith(GREEN_BG)),
    "successful panel sits on the green background",
  );
  assert.match(okRows.join("\n"), /2 lines · ctrl\+o or click to expand/);

  ok.setExpanded(true);
  assert.match(ok.render(60).join("\n"), /line one/);

  const bad = new ToolBox({
    id: "2",
    name: "bash",
    args: { command: "false" },
  });
  bad.setResult("boom", { isError: true });
  const badRows = bad.render(60);
  assert.ok(
    badRows.every((row) => row.startsWith(RED_BG)),
    "failed panel sits on the red background",
  );
  assert.match(badRows.join("\n"), /✗ bash/);
});

test("diff results render expanded coloured lines", () => {
  const box = new ToolBox({ id: "1", name: "edit", args: { path: "a.ts" } });
  box.setResult("", {
    diff: ["--- a/a.ts", "+++ b/a.ts", "+added", "-removed"],
  });
  const rendered = box.render(60).join("\n");
  assert.ok(rendered.includes(GREEN));
  assert.ok(rendered.includes(RED));
  assert.match(rendered, /\+added/);
  assert.match(rendered, /-removed/);
});

test("toggleExpanded flips the expanded state", () => {
  const box = new ToolBox({ id: "1", name: "read", args: { path: "a.ts" } });
  assert.equal(box.isExpanded, false);
  assert.equal(box.toggleExpanded(), true);
  assert.equal(box.isExpanded, true);
  assert.equal(box.toggleExpanded(), false);
});

test("left click toggles a tool box once per click", () => {
  const box = new ToolBox({ id: "1", name: "read", args: { path: "a.ts" } });

  assert.equal(box.handleMouse(mouseEvent("press"))?.capture, true);
  assert.equal(box.isExpanded, false, "press alone must not toggle");

  assert.equal(box.handleMouse(mouseEvent("click"))?.handled, true);
  assert.equal(box.isExpanded, true);

  assert.equal(box.handleMouse(mouseEvent("click"))?.handled, true);
  assert.equal(box.isExpanded, false);

  assert.equal(box.handleMouse(mouseEvent("click", "right")), undefined);
  assert.equal(box.isExpanded, false, "other buttons must not toggle");
});

test("render caches per version+width and re-renders on mutation", () => {
  const box = new ToolBox({ id: "1", name: "bash", args: { command: "x" } });
  const first = box.render(60);
  assert.strictEqual(box.render(60), first, "repeat call serves the cache");

  box.appendLive("chunk\n");
  const running = box.render(60);
  assert.notStrictEqual(running, first, "live append re-renders");
  assert.strictEqual(box.render(60), running, "re-cached after append");

  box.setResult("done");
  const done = box.render(60);
  assert.notStrictEqual(done, running, "result re-renders");
  assert.strictEqual(box.render(60), done);

  box.toggleExpanded();
  const expanded = box.render(60);
  assert.notStrictEqual(expanded, done, "expansion re-renders");

  // A width change must re-render even with no version bump.
  const wide = box.render(120);
  assert.notStrictEqual(wide, expanded, "width change re-renders");
});

test("formatToolArgs picks the useful argument for common tools", () => {
  assert.equal(formatToolArgs("bash", { command: "ls\n-la" }), "$ ls -la");
  assert.equal(formatToolArgs("read", { path: "src/a.ts" }), "path: src/a.ts");
  assert.equal(
    formatToolArgs("webfetch", { url: "https://example.com" }),
    "url: https://example.com",
  );
  assert.equal(formatToolArgs("write", {}), "");
});
