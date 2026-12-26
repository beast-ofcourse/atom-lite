import { test } from "node:test";
import assert from "node:assert/strict";
import {
  visibleWidth,
  stripTerminalSequences,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
  ToolBox,
  formatCompactToolLine,
  formatToolArgs,
  isCompactTool,
} from "../../dist/cli/tool-box.js";
import { ansiTheme, darkTheme, lightTheme } from "../../dist/cli/theme.js";

const RESET = "\x1b[0m";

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

test("running box uses pi's neutral pending surface", () => {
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
  assert.ok(rendered.includes("\x1b[2m"), "live output is muted");
  assert.ok(
    rows
      .slice(0, -1)
      .every((row) => row.startsWith(darkTheme.backgrounds.toolPending)),
    "running box sits on the pending surface",
  );
  assert.equal(rows.at(-1), "", "plain separator follows the panel");
  for (const row of rows) {
    assert.ok(visibleWidth(row) <= 60, `width ${visibleWidth(row)}`);
  }
});

test("successful and failed results colour the box surface", () => {
  const ok = new ToolBox({ id: "1", name: "write", args: { path: "a.ts" } });
  ok.setResult("line one\nline two");
  const okRows = ok.render(60);
  assert.ok(
    okRows
      .slice(0, -1)
      .every((row) => row.startsWith(darkTheme.backgrounds.toolSuccess)),
    "successful box sits on the success surface",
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
    badRows
      .slice(0, -1)
      .every((row) => row.startsWith(darkTheme.backgrounds.toolError)),
    "failed box sits on the error surface",
  );
  assert.match(badRows.join("\n"), /✗ bash/);
});

test("diff results render expanded coloured lines", () => {
  const box = new ToolBox({ id: "1", name: "edit", args: { path: "a.ts" } });
  box.setResult("", {
    diff: ["--- a/a.ts", "+++ b/a.ts", "+added", "-removed"],
  });
  const rows = box.render(60);
  const rendered = rows.join("\n");
  assert.ok(rendered.includes(darkTheme.tokens.diffAdded("+added")));
  assert.ok(rendered.includes(darkTheme.tokens.diffRemoved("-removed")));
  assert.match(rendered, /\+added/);
  assert.match(rendered, /-removed/);
  assert.ok(!rendered.includes("\x1b[40m"), "no legacy black diff background");

  const header = rows.find((row) => row.includes("diff · a.ts"));
  assert.ok(
    header?.startsWith(darkTheme.backgrounds.toolSuccess),
    "diff header shares the box surface",
  );
  assert.ok(
    header?.includes(`${RESET}${darkTheme.backgrounds.toolSuccess}`),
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
    rows.at(-2)?.startsWith(darkTheme.backgrounds.toolSuccess),
    "single neutral bottom pad inside the panel",
  );
  assert.equal(rows.at(-1), "", "plain separator follows the panel");
});

test("appendDiff streams lines into a running diff block before the result", () => {
  const box = new ToolBox({ id: "1", name: "edit", args: { path: "a.ts" } });
  box.appendDiff(["+one"]);
  const first = box.render(60);
  const firstText = first.join("\n");
  assert.match(firstText, /edit · running/);
  assert.match(firstText, /diff · a\.ts/);
  assert.match(firstText, /\+one/);
  assert.match(firstText, /\+1/);
  assert.ok(!firstText.includes("waiting for output"));
  assert.ok(
    first
      .find((row) => row.includes("diff · a.ts"))
      ?.startsWith(darkTheme.backgrounds.toolPending),
    "running diff header uses the pending surface",
  );
  assert.ok(
    first
      .find((row) => row.includes("+one"))
      ?.startsWith(darkTheme.backgrounds.diffAdded),
    "running diff keeps the added-line tint",
  );

  box.appendDiff(["+two", "-old"]);
  const second = box.render(60).join("\n");
  assert.match(second, /\+2/);
  assert.match(second, /-1/);
  assert.match(second, /-old/);

  box.setResult("Edited a.ts", { diff: ["+one", "+two", "-old"] });
  const done = box.render(60).join("\n");
  assert.match(done, /✓ edit/);
  assert.ok(done.includes(darkTheme.backgrounds.toolSuccess));
});

test("tool box honours light and no-colour themes", () => {
  const light = new ToolBox({
    id: "1",
    name: "write",
    args: { path: "a.ts" },
    theme: lightTheme,
  });
  light.setResult("written");
  const lightRows = light.render(60);
  assert.ok(
    lightRows
      .slice(0, -1)
      .every((row) => row.startsWith(lightTheme.backgrounds.toolSuccess)),
    "light box uses the light success surface",
  );

  const plain = new ToolBox({
    id: "2",
    name: "edit",
    args: { path: "a.ts" },
    theme: ansiTheme,
  });
  plain.setResult("", { diff: ["+added", "-removed"] });
  assert.ok(
    !plain.render(60).join("\n").includes("\x1b[48;"),
    "no-colour theme emits no background at all",
  );
});

test("setTheme re-renders an existing box and its diff", () => {
  const box = new ToolBox({ id: "1", name: "edit", args: { path: "a.ts" } });
  box.setResult("", { diff: ["+added"] });
  const before = box.render(60);
  assert.ok(before.join("\n").includes(darkTheme.backgrounds.toolSuccess));
  box.setTheme(ansiTheme);
  const after = box.render(60);
  assert.notStrictEqual(after, before, "theme switch drops the render cache");
  assert.ok(!after.join("\n").includes("\x1b[48;"));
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

test("isCompactTool covers the read-only one-line tools only", () => {
  for (const name of ["read", "grep", "glob", "websearch", "webfetch"]) {
    assert.equal(isCompactTool(name), true, name);
  }
  for (const name of ["bash", "edit", "write", "question", "task"]) {
    assert.equal(isCompactTool(name), false, name);
  }
});

test("compact read line carries the path and requested range", () => {
  const detail = (args: Record<string, unknown>) =>
    formatCompactToolLine("read", args)?.detail;
  assert.equal(detail({ path: "src/mcp/tools.ts" }), "src/mcp/tools.ts");
  assert.equal(
    detail({ path: "src/agent/loop.ts", offset: 960, limit: 200 }),
    "src/agent/loop.ts:960-1159",
  );
  assert.equal(detail({ path: "a.ts", offset: 10 }), "a.ts:10");
  assert.equal(detail({ path: "a.ts", limit: 20 }), "a.ts:1-20");
  assert.equal(detail({ path: "a.ts", offset: 0, limit: 20 }), "a.ts:1-20");
});

test("compact grep line quotes the pattern, names the path and counts matches", () => {
  assert.deepEqual(
    formatCompactToolLine("grep", {
      pattern: "images|ImagePart",
      path: "src/agent/loop.ts",
    }),
    {
      symbol: "✱",
      label: "Grep",
      detail: '"images|ImagePart" in src/agent/loop.ts',
    },
  );

  const result = (lines: string[], isError = false) => ({ lines, isError });
  const counted = (lines: string[], args: Record<string, unknown> = {}) =>
    formatCompactToolLine("grep", { pattern: "needle", ...args }, result(lines))
      ?.detail;

  assert.equal(
    counted(["a.ts:1: needle", "a.ts-2- context", "a.ts:3: needle"]),
    '"needle" (2 matches)',
  );
  assert.equal(counted(["a.ts:1: needle"]), '"needle" (1 match)');
  assert.equal(counted(["(no matches)"]), '"needle" (0 matches)');
  assert.equal(
    counted(["a.ts", "b.ts"], { output_mode: "files_with_matches" }),
    '"needle" (2 matches)',
  );
  assert.equal(
    counted(["a.ts: 3", "b.ts: 4"], { output_mode: "count" }),
    '"needle" (7 matches)',
  );
  assert.equal(
    formatCompactToolLine(
      "grep",
      { pattern: "needle" },
      result(["PATH_NOT_FOUND"], true),
    )?.detail,
    '"needle"',
    "a failed search shows no count",
  );
});

test("compact glob and web lines summarise their arguments", () => {
  assert.deepEqual(
    formatCompactToolLine("glob", {
      pattern: "node_modules/@earendil-works/pi-tui/**/*.js",
    }),
    {
      symbol: "✱",
      label: "Glob",
      detail: '"node_modules/@earendil-works/pi-tui/**/*.js"',
    },
  );
  const globDetail = (lines: string[], args: Record<string, unknown> = {}) =>
    formatCompactToolLine(
      "glob",
      { pattern: "**/*.ts", ...args },
      { lines, isError: false },
    )?.detail;
  assert.equal(
    globDetail(["src/a.ts", "src/b.ts"], { path: "src" }),
    '"**/*.ts" in src (2 files)',
  );
  assert.equal(globDetail(["src/a.ts"]), '"**/*.ts" (1 file)');
  assert.equal(globDetail(["(no matches)"]), '"**/*.ts" (0 files)');

  assert.deepEqual(formatCompactToolLine("websearch", { query: "pi tui" }), {
    symbol: "✱",
    label: "WebSearch",
    detail: '"pi tui"',
  });
  assert.deepEqual(
    formatCompactToolLine("webfetch", {
      url: "https://developers.openai.com/api/docs/guides/tools-computer-use",
    }),
    {
      symbol: "%",
      label: "WebFetch",
      detail:
        "https://developers.openai.com/api/docs/guides/tools-computer-use",
    },
  );
  assert.equal(formatCompactToolLine("bash", { command: "ls" }), undefined);
});

test("compact tool boxes render one line and keep expansion", () => {
  const box = new ToolBox({ id: "1", name: "read", args: { path: "a.ts" } });
  const plain = (rows: string[]) => rows.map(stripTerminalSequences);
  assert.deepEqual(plain(box.render(80)), ["→ Read a.ts"]);

  box.setResult("line one\nline two");
  assert.deepEqual(plain(box.render(80)), ["→ Read a.ts"]);

  box.setExpanded(true);
  assert.deepEqual(plain(box.render(80)), [
    "→ Read a.ts",
    "line one",
    "line two",
  ]);
});

test("compact tool errors stay one red line without a count", () => {
  const box = new ToolBox({ id: "1", name: "grep", args: { pattern: "x" } });
  box.setResult("boom", { isError: true });
  const rows = box.render(80);
  assert.equal(rows.length, 1);
  assert.ok(
    rows[0].startsWith(darkTheme.tokens.error("✱ Grep")),
    "error reads in red foreground",
  );
  assert.equal(stripTerminalSequences(rows[0]), '✱ Grep "x"');
});
