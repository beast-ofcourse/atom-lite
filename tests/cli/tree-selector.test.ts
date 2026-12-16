// Contract: the interactive tree selector component — keyboard navigation,
// search, filters, folding, label editing/copying, and selection callbacks
// against a fake TUI container (spec stories 12-17, 21-23, 45-52, 87).
import { test } from "node:test";
import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { buildTree } from "../../dist/sessions/tree.js";
import { openTreeSelector } from "../../dist/cli/tree-selector.js";
import { ansiTheme } from "../../dist/cli/theme.js";

const TS = "2024-03-05T12:34:00.000Z";
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const PAGE_DOWN = "\x1b[6~";
const PAGE_UP = "\x1b[5~";
const CTRL_LEFT = "\x1b[1;5D";
const CTRL_RIGHT = "\x1b[1;5C";
const ENTER = "\r";
const ESC = "\x1b";
const BACKSPACE = "\x7f";

function ev(
  type: string,
  id: string,
  parentId: string | null,
  extra: any = {},
) {
  return {
    type,
    id,
    parentId,
    timestamp: TS,
    sessionId: "s1",
    seq: 0,
    ...extra,
  };
}
function user(id: string, parentId: string | null, text: string) {
  return ev("user_message", id, parentId, {
    message: { role: "user", content: [{ type: "text", text }] },
  });
}
function assistant(
  id: string,
  parentId: string | null,
  text: string,
  extraMsg: any = {},
) {
  return ev("assistant_message", id, parentId, {
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      ...extraMsg,
    },
  });
}

/** Default order: u1, a1, u3, a3(leaf), t1, u2(label), a2 */
function branchEntries() {
  return [
    ev("session_started", "s0", null, { workspace: "/w", provider: "fake" }),
    user("u1", "s0", "first prompt about login"),
    assistant("a1", "u1", "first reply", {
      toolCalls: [
        { id: "c1", name: "read", arguments: { path: "/tmp/alpha.txt" } },
      ],
    }),
    ev("tool_result", "t1", "a1", {
      toolCallId: "c1",
      name: "read",
      content: "file contents",
    }),
    user("u2", "a1", "alpha branch prompt"),
    assistant("a2", "u2", "alpha reply"),
    user("u3", "a1", "beta branch prompt"),
    assistant("a3", "u3", "beta reply"),
    ev("label", "l1", "a3", { targetId: "u2", label: "alpha mark" }),
  ];
}

function chainEntries(count: number) {
  const entries: any[] = [ev("session_started", "s0", null, {})];
  let parent = "s0";
  for (let i = 1; i <= count; i++) {
    entries.push(user(`u${i}`, parent, `message number ${i}`));
    parent = `u${i}`;
  }
  return entries;
}

function harness() {
  const listeners: ((data: string) => unknown)[] = [];
  const writes: string[] = [];
  const tui = {
    addInputListener(fn: (data: string) => unknown) {
      listeners.push(fn);
      return () => {
        const i = listeners.indexOf(fn);
        if (i !== -1) listeners.splice(i, 1);
      };
    },
    requestRender() {},
    terminal: {
      write(s: string) {
        writes.push(s);
      },
    },
  };
  const added: any[] = [];
  const removed: any[] = [];
  const container = {
    addChild(child: unknown) {
      added.push(child);
    },
    removeChild(child: unknown) {
      removed.push(child);
    },
  };
  return {
    tui,
    container,
    added,
    removed,
    writes,
    send(data: string) {
      for (const fn of [...listeners]) fn(data);
    },
    type(text: string) {
      for (const ch of text) this.send(ch);
    },
  };
}

function open(overrides: any = {}) {
  const h = harness();
  const state: any = {
    selected: [] as string[],
    cancelled: 0,
    labels: [] as [string, string | undefined][],
    copies: [] as string[],
    statuses: [] as string[],
    filters: [] as string[],
    restored: 0,
  };
  const selector = openTreeSelector({
    tui: h.tui,
    container: h.container,
    nodes: buildTree(branchEntries(), "a3"),
    currentLeafId: "a3",
    theme: ansiTheme,
    maxVisible: 10,
    onSelect: (id: string) => state.selected.push(id),
    onCancel: () => state.cancelled++,
    onLabelChange: (id: string, label?: string) =>
      state.labels.push([id, label]),
    onCopy: (text: string) => state.copies.push(text),
    onStatus: (msg: string) => state.statuses.push(msg),
    onFilterModeChange: (mode: string) => state.filters.push(mode),
    restoreFocus: () => state.restored++,
    ...overrides,
  });
  return { h, state, selector, lines: (w = 100) => selector.renderLines(w) };
}

test("renders title, help row, markers, labels and count under the ansi theme", () => {
  const { lines } = open();
  const out = lines(220).join("\n");
  assert.match(out, /Session Tree/);
  assert.match(out, /move/);
  assert.match(out, /copy/);
  assert.match(out, /label/);
  assert.match(out, /filters/);
  assert.match(out, /• user: first prompt/);
  assert.match(out, /● assistant: beta reply/);
  assert.match(out, /\[alpha mark\] user: alpha branch prompt/);
  assert.match(out, /├─/);
  assert.match(out, /\(\d+\/\d+\)/);
  assert.ok(!out.includes("\x1b"), "ansi theme must not emit escapes");
});

test("enter confirms the initial leaf selection and closes exactly once", () => {
  const { h, state, selector } = open();
  h.send(ENTER);
  assert.deepEqual(state.selected, ["a3"]);
  assert.equal(h.removed.length, 1);
  assert.equal(state.restored, 1);
  h.send(ENTER);
  assert.deepEqual(state.selected, ["a3"]);
  selector.close();
  assert.equal(h.removed.length, 1);
});

test("arrow movement wraps at both ends, including Kitty sequences", () => {
  const wrapped = open();
  // From leaf a3: up x3 reaches u1 (top of default view), one more wraps to a2.
  for (let i = 0; i < 3; i++) wrapped.h.send(UP);
  assert.equal(wrapped.selector.getSelectedId(), "u1");
  wrapped.h.send(UP);
  assert.equal(wrapped.selector.getSelectedId(), "a2");
  wrapped.h.send(ENTER);
  assert.deepEqual(wrapped.state.selected, ["a2"]);

  const kitty = open();
  kitty.h.send("\x1b[1;1:1B"); // Kitty down press
  kitty.h.send("\x1b[1;1:3B"); // release: ignored
  kitty.h.send(ENTER);
  assert.deepEqual(kitty.state.selected, ["t1"]);
});

test("page keys and left/right page by maxVisible", () => {
  const h = harness();
  let picked = "";
  openTreeSelector({
    tui: h.tui,
    container: h.container,
    nodes: buildTree(chainEntries(15), "u15"),
    currentLeafId: "u15",
    theme: ansiTheme,
    maxVisible: 4,
    onSelect: (id) => (picked = id),
    onCancel: () => assert.fail("unexpected cancel"),
  });
  assert.equal(h.added.length, 1);
  h.send(PAGE_UP);
  h.send(LEFT);
  h.send("\r");
  assert.equal(picked, "u7");
});

test("page down/right move forward through a long chain", () => {
  const h = harness();
  let picked = "";
  const selector = openTreeSelector({
    tui: h.tui,
    container: h.container,
    nodes: buildTree(chainEntries(15), "u1"),
    currentLeafId: "u1",
    initialSelectedId: "u1",
    theme: ansiTheme,
    maxVisible: 4,
    onSelect: (id) => (picked = id),
    onCancel: () => {},
  });
  h.send(PAGE_DOWN);
  assert.equal(selector.getSelectedId(), "u5");
  h.send(RIGHT);
  assert.equal(selector.getSelectedId(), "u9");
  h.send(ENTER);
  assert.equal(picked, "u9");
});

test("ctrl+left folds and ctrl+right unfolds the selected branch", () => {
  const { h, state, lines } = open();
  h.send(DOWN);
  h.send(DOWN); // a3 -> t1 -> u2
  h.send(CTRL_LEFT);
  let out = lines().join("\n");
  assert.match(out, /⊞/);
  assert.ok(!out.includes("alpha reply"), out);
  h.send(CTRL_RIGHT);
  out = lines().join("\n");
  assert.ok(out.includes("alpha reply"), out);
  assert.equal(state.selected.length, 0);
});

test("fold keys fall back to branch-segment navigation when not folding", () => {
  const { h, selector } = open();
  h.send(UP);
  h.send(UP);
  h.send(UP); // -> u1 (top segment start)
  assert.equal(selector.getSelectedId(), "u1");
  h.send(CTRL_RIGHT); // not folded: jump to the first child of the next branch point
  assert.equal(selector.getSelectedId(), "u3");
  h.send(DOWN);
  h.send(DOWN);
  h.send(DOWN);
  h.send(DOWN); // -> a2 (last row)
  assert.equal(selector.getSelectedId(), "a2");
  h.send(CTRL_LEFT);
  assert.equal(selector.getSelectedId(), "u2");
});

test("current leaf is derived from the tree nodes when omitted", () => {
  const { lines, selector } = open({ currentLeafId: undefined });
  assert.equal(selector.getSelectedId(), "a3");
  assert.match(lines(220).join("\n"), /● assistant: beta reply/);
});

test("typing searches, backspace edits, escape clears search then cancels", () => {
  const { h, state, lines, selector } = open();
  h.type("alpha");
  let out = lines().join("\n");
  assert.ok(out.includes("alpha branch prompt"), out);
  assert.ok(!out.includes("beta reply"), out);
  assert.equal(selector.getSearchQuery(), "alpha");

  h.send(BACKSPACE);
  assert.equal(selector.getSearchQuery(), "alph");

  h.send(ESC);
  assert.equal(selector.getSearchQuery(), "");
  assert.equal(state.cancelled, 0);
  assert.equal(h.removed.length, 0);
  assert.ok(lines().join("\n").includes("beta reply"));

  h.send(ESC);
  assert.equal(state.cancelled, 1);
  assert.equal(h.removed.length, 1);
});

test("searching and escape-clearing also clear folded branches", () => {
  const { h, lines } = open();
  h.send(DOWN);
  h.send(DOWN);
  h.send(CTRL_LEFT); // fold u2, hiding a2
  assert.ok(!lines().join("\n").includes("alpha reply"));
  h.type("z"); // any search change clears folds
  assert.ok(
    lines().join("\n").includes("no entries") ||
      lines().join("\n").includes("No entries"),
  );
  h.send(BACKSPACE); // back to empty query, folds stay cleared
  assert.ok(lines().join("\n").includes("alpha reply"));
});

test("filter shortcuts set modes, toggle, cycle, and persist via callback", () => {
  const { h, state, selector, lines } = open();
  h.send("\x14"); // ctrl+t no-tools
  assert.equal(selector.getFilterMode(), "no-tools");
  assert.ok(!lines().join("\n").includes("[read:"), lines().join("\n"));
  h.send("\x14"); // ctrl+t toggles back
  assert.equal(selector.getFilterMode(), "default");

  h.send("\x15"); // ctrl+u user-only
  assert.equal(selector.getFilterMode(), "user-only");
  h.send("\x0c"); // ctrl+l labeled-only
  assert.equal(selector.getFilterMode(), "labeled-only");
  h.send("\x01"); // ctrl+a all
  assert.equal(selector.getFilterMode(), "all");
  h.send("\x04"); // ctrl+d default
  assert.equal(selector.getFilterMode(), "default");

  h.send("\x0f"); // ctrl+o cycle forward
  assert.equal(selector.getFilterMode(), "no-tools");
  h.send("\x1b[111;6u"); // ctrl+shift+o cycle backward (Kitty)
  assert.equal(selector.getFilterMode(), "default");

  assert.deepEqual(state.filters, [
    "no-tools",
    "default",
    "user-only",
    "labeled-only",
    "all",
    "default",
    "no-tools",
    "default",
  ]);
});

test("filtering that hides the selection lands on the nearest visible ancestor", () => {
  const { h, state } = open();
  h.send(DOWN); // a3 -> t1
  h.send("\x14"); // no-tools hides t1; nearest visible ancestor is a1
  h.send(ENTER);
  assert.deepEqual(state.selected, ["a1"]);
});

test("initial filter and initial selection are honoured without a persist callback", () => {
  const { h, state, selector } = open({
    initialFilterMode: "user-only",
    initialSelectedId: "u2",
  });
  assert.equal(selector.getFilterMode(), "user-only");
  assert.equal(selector.getSelectedId(), "u2");
  h.send(ENTER);
  assert.deepEqual(state.selected, ["u2"]);
  assert.deepEqual(state.filters, []);
});

test("shift+l edits a label prefilled, sets it, and empty submit clears it", () => {
  const { h, state, lines } = open();
  h.send(DOWN);
  h.send(DOWN); // -> u2 (labelled "alpha mark")
  h.send("L"); // shift+l
  let out = lines().join("\n");
  assert.match(out, /Label \(empty to remove\)/);
  assert.ok(out.includes("alpha mark"), out);

  h.type("!");
  h.send(ENTER);
  assert.deepEqual(state.labels, [["u2", "alpha mark!"]]);
  assert.ok(lines().join("\n").includes("[alpha mark!]"));

  h.send("L");
  for (let i = 0; i < "alpha mark!".length; i++) h.send(BACKSPACE);
  h.send(ENTER);
  assert.deepEqual(state.labels, [
    ["u2", "alpha mark!"],
    ["u2", undefined],
  ]);
  assert.ok(!lines().join("\n").includes("[alpha mark"));
});

test("escape inside the label prompt cancels the edit without closing the selector", () => {
  const { h, state, lines } = open();
  h.send(DOWN);
  h.send(DOWN);
  h.send("\x1b[76;2u"); // Kitty shift+l
  h.type("xyz");
  h.send(ESC);
  assert.deepEqual(state.labels, []);
  assert.equal(state.cancelled, 0);
  assert.equal(h.removed.length, 0);
  const out = lines().join("\n");
  assert.ok(out.includes("[alpha mark]"), out);
  assert.ok(!out.includes("alpha markxyz"), out);
});

test("shift+t toggles label timestamps in the rendered rows", () => {
  const { h, lines } = open();
  assert.ok(!/\d{1,2}\/\d{1,2} \d{2}:\d{2}/.test(lines().join("\n")));
  h.send("T"); // shift+t
  const out = lines().join("\n");
  assert.match(out, /\d{1,2}\/\d{1,2} \d{2}:\d{2}/);
  assert.match(out, /label time/);
  h.send("T");
  assert.ok(!/\d{1,2}\/\d{1,2} \d{2}:\d{2}/.test(lines().join("\n")));
});

test("ctrl+x copies the selected text and reports success", () => {
  const { h, state, selector, lines } = open();
  h.send(UP);
  h.send(UP);
  h.send(UP); // a3 -> u3 -> a1 -> u1
  assert.equal(selector.getSelectedId(), "u1");
  h.send("\x18"); // ctrl+x
  assert.deepEqual(state.copies, ["first prompt about login"]);
  assert.deepEqual(state.statuses, ["Copied selected message to clipboard"]);
  assert.ok(
    lines().join("\n").includes("Copied selected message to clipboard"),
  );
  assert.equal(h.removed.length, 0);
});

test("ctrl+x on an entry without text reports no-text and never calls onCopy", () => {
  const h = harness();
  const copies: string[] = [];
  const statuses: string[] = [];
  const entries = [
    ev("session_started", "s0", null, {}),
    user("u1", "s0", "copy me"),
    ev("model_change", "m1", "u1", { modelId: "gpt-x" }),
  ];
  openTreeSelector({
    tui: h.tui,
    container: h.container,
    nodes: buildTree(entries, "m1"),
    currentLeafId: "m1",
    initialFilterMode: "all",
    theme: ansiTheme,
    onSelect: () => assert.fail("unexpected select"),
    onCancel: () => {},
    onCopy: (text: string) => copies.push(text),
    onStatus: (msg: string) => statuses.push(msg),
  });
  h.send("\x18");
  assert.deepEqual(copies, []);
  assert.deepEqual(statuses, ["Selected entry has no text to copy"]);
});

test("copy failure is reported and the selector stays open", () => {
  const h = harness();
  const statuses: string[] = [];
  openTreeSelector({
    tui: h.tui,
    container: h.container,
    nodes: buildTree(branchEntries(), "a3"),
    currentLeafId: "a3",
    theme: ansiTheme,
    onSelect: () => {},
    onCancel: () => {},
    onCopy: () => {
      throw new Error("clipboard boom");
    },
    onStatus: (msg: string) => statuses.push(msg),
  });
  h.send(UP);
  h.send(UP);
  h.send(UP);
  h.send("\x18");
  assert.equal(statuses.length, 1);
  assert.match(statuses[0], /boom/);
  assert.equal(h.removed.length, 0);
});

test("async copy rejection is reported after the promise settles", async () => {
  const h = harness();
  const statuses: string[] = [];
  openTreeSelector({
    tui: h.tui,
    container: h.container,
    nodes: buildTree(branchEntries(), "a3"),
    currentLeafId: "a3",
    theme: ansiTheme,
    onSelect: () => {},
    onCancel: () => {},
    onCopy: async () => {
      throw new Error("async boom");
    },
    onStatus: (msg: string) => statuses.push(msg),
  });
  h.send(UP);
  h.send(UP);
  h.send(UP);
  h.send("\x18");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(statuses.length, 1);
  assert.match(statuses[0], /async boom/);
});

test("without onCopy the selector writes OSC52 through the clipboard helper", () => {
  const h = harness();
  const statuses: string[] = [];
  openTreeSelector({
    tui: h.tui,
    container: h.container,
    nodes: buildTree(branchEntries(), "a3"),
    currentLeafId: "a3",
    theme: ansiTheme,
    onSelect: () => {},
    onCancel: () => {},
    onStatus: (msg: string) => statuses.push(msg),
  });
  h.send(UP);
  h.send(UP);
  h.send(UP);
  h.send("\x18");
  assert.equal(h.writes.length, 1);
  const match = /;([^;]+)\x07/.exec(h.writes[0]);
  assert.ok(match, JSON.stringify(h.writes[0]));
  assert.equal(
    Buffer.from(match[1], "base64").toString("utf8"),
    "first prompt about login",
  );
  assert.deepEqual(statuses, ["Copied selected message to clipboard"]);
});

test("ctrl+c cancels the selector", () => {
  const { h, state } = open();
  h.send("\x03");
  assert.equal(state.cancelled, 1);
  assert.deepEqual(state.selected, []);
});

test("the visible window is limited to maxVisible and keeps the selection in view", () => {
  const h = harness();
  const selector = openTreeSelector({
    tui: h.tui,
    container: h.container,
    nodes: buildTree(chainEntries(15), "u15"),
    currentLeafId: "u15",
    initialSelectedId: "u8",
    theme: ansiTheme,
    maxVisible: 4,
    onSelect: () => {},
    onCancel: () => {},
  });
  const out = selector.renderLines(100).join("\n");
  const userRows = out
    .split("\n")
    .filter((l) => l.includes("user: message number"));
  assert.equal(userRows.length, 4);
  assert.ok(
    userRows.some((l) => l.includes("message number 8")),
    out,
  );
});

test("terminalHeight derives maxVisible when maxVisible is omitted", () => {
  const h = harness();
  const selector = openTreeSelector({
    tui: h.tui,
    container: h.container,
    nodes: buildTree(chainEntries(15), "u15"),
    currentLeafId: "u15",
    theme: ansiTheme,
    terminalHeight: 10,
    onSelect: () => {},
    onCancel: () => {},
  });
  const out = selector.renderLines(100).join("\n");
  const userRows = out
    .split("\n")
    .filter((l) => l.includes("user: message number"));
  assert.equal(userRows.length, 5);
});

test("narrow renders clip every line and keep the selected anchor readable", () => {
  const { lines } = open();
  const rendered = lines(24);
  for (const line of rendered)
    assert.ok(visibleWidth(line) <= 24, JSON.stringify(line));
  const selected = rendered.find((l) => l.startsWith("›"));
  assert.ok(selected, rendered.join("\n"));
  assert.ok(selected.includes("assistant:"), selected);
});

test("an empty tree renders a no-entries line and ignores enter", () => {
  const h = harness();
  let selected = 0;
  const selector = openTreeSelector({
    tui: h.tui,
    container: h.container,
    nodes: [],
    currentLeafId: null,
    theme: ansiTheme,
    onSelect: () => selected++,
    onCancel: () => {},
  });
  const out = selector.renderLines(80).join("\n");
  assert.match(out, /No entries/);
  h.send(ENTER);
  assert.equal(selected, 0);
});
