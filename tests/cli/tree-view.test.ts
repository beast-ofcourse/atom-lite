// Contract: the pure tree-view model — flattening, the five filter modes
// (spec stories 18-23: default hides bookkeeping/tool-only/usage but never
// the current leaf; `all` shows every entry), search, folding, and
// nearest-visible-ancestor selection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTree } from "../../dist/sessions/tree.js";
import {
  buildTreeView,
  buildTreeViewRows,
  clipTreeViewLines,
  nextTreeFilterMode,
  treeEntryCopyText,
  treeEntrySummary,
} from "../../dist/cli/tree-view.js";

const TS = "2024-03-05T12:34:00.000Z";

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
      content: text ? [{ type: "text", text }] : [],
      ...extraMsg,
    },
  });
}
function toolAssistant(id: string, parentId: string | null) {
  return assistant(id, parentId, "", {
    toolCalls: [
      { id: "c1", name: "read", arguments: { path: "/tmp/alpha.txt" } },
    ],
  });
}
function toolResult(
  id: string,
  parentId: string | null,
  content = "file contents",
) {
  return ev("tool_result", id, parentId, {
    toolCallId: "c1",
    name: "read",
    content,
  });
}

/** s0 -> u1 -> a1 -> [t1, u2 -> a2 (label), u3 -> a3(leaf)] */
function branchEntries() {
  return [
    ev("session_started", "s0", null, { workspace: "/w", provider: "fake" }),
    user("u1", "s0", "first prompt about login"),
    assistant("a1", "u1", "first reply", {
      toolCalls: [
        { id: "c1", name: "read", arguments: { path: "/tmp/alpha.txt" } },
      ],
    }),
    toolResult("t1", "a1"),
    user("u2", "a1", "alpha branch prompt"),
    assistant("a2", "u2", "alpha reply"),
    user("u3", "a1", "beta branch prompt"),
    assistant("a3", "u3", "beta reply"),
    ev("label", "l1", "a3", { targetId: "u2", label: "alpha mark" }),
  ];
}

/** Linear chain with bookkeeping, tool-only assistant, usage and a label on u1. */
function linearEntries() {
  return [
    ev("session_started", "s0", null, { workspace: "/w", provider: "fake" }),
    user("u1", "s0", "fix login bug"),
    toolAssistant("aTool", "u1"),
    toolResult("t1", "aTool"),
    assistant("a1", "t1", "login page renders"),
    ev("model_change", "m1", "a1", { modelId: "gpt-x" }),
    ev("label", "l1", "m1", { targetId: "u1", label: "login bookmark" }),
    ev("usage", "us1", "l1", { tokens: 42 }),
    user("u2", "us1", "unrelated cooking recipe"),
  ];
}

function rowById(rows: any[], id: string) {
  const row = rows.find((r) => r.entryId === id);
  assert.ok(row, `row ${id} exists in ${rows.map((r) => r.entryId).join(",")}`);
  return row;
}
function ids(rows: any[]) {
  return rows.map((r) => r.entryId);
}

test("flattening shows branch connectors, active-path and leaf markers", () => {
  const rows = buildTreeViewRows({
    nodes: buildTree(branchEntries(), "a3"),
    currentLeafId: "a3",
    filterMode: "all",
  });
  // Active branch (u3/a3) is ordered first among a1's children.
  assert.deepEqual(ids(rows), [
    "s0",
    "u1",
    "a1",
    "u3",
    "a3",
    "l1",
    "t1",
    "u2",
    "a2",
  ]);
  assert.match(rowById(rows, "u2").line, /└⊟/);
  assert.match(rowById(rows, "u3").line, /├⊟/);
  assert.match(rowById(rows, "a3").line, /│/);
  assert.match(rowById(rows, "u1").line, /• user: first prompt/);
  assert.match(rowById(rows, "a3").line, /● assistant: beta reply/);
  assert.equal(rowById(rows, "a3").isCurrentLeaf, true);
  assert.equal(rowById(rows, "u1").isOnActivePath, true);
  assert.equal(rowById(rows, "u2").isOnActivePath, false);
  assert.equal(rowById(rows, "u2").label, "alpha mark");
  assert.match(
    rowById(rows, "u2").line,
    /\[alpha mark\] user: alpha branch prompt/,
  );
  assert.match(rowById(rows, "t1").line, /\[read: \/tmp\/alpha\.txt\]/);
});

test("default view hides bookkeeping, usage and tool-only assistant entries", () => {
  const rows = buildTreeViewRows({
    nodes: buildTree(linearEntries(), "u2"),
    currentLeafId: "u2",
  });
  assert.deepEqual(ids(rows), ["u1", "t1", "a1", "u2"]);
  assert.match(
    rowById(rows, "u1").line,
    /\[login bookmark\] user: fix login bug/,
  );
});

test("tool-only assistant is shown when it is the current leaf", () => {
  const rows = buildTreeViewRows({
    nodes: buildTree(linearEntries(), "aTool"),
    currentLeafId: "aTool",
  });
  assert.ok(ids(rows).includes("aTool"));
  assert.match(rowById(rows, "aTool").line, /● assistant: \(no content\)/);
});

test("error and aborted tool-only assistant replies stay visible", () => {
  const errored = [
    user("u1", null, "hello"),
    assistant("a1", "u1", "", { errorMessage: "boom failed" }),
    user("u2", "a1", "next"),
  ];
  const aborted = [
    user("u1", null, "hello"),
    assistant("a1", "u1", "", { stopReason: "aborted" }),
    user("u2", "a1", "next"),
  ];
  for (const entries of [errored, aborted]) {
    const rows = buildTreeViewRows({
      nodes: buildTree(entries, "u2"),
      currentLeafId: "u2",
    });
    assert.ok(ids(rows).includes("a1"), ids(rows).join(","));
  }
  const errRows = buildTreeViewRows({
    nodes: buildTree(errored, "u2"),
    currentLeafId: "u2",
  });
  assert.match(rowById(errRows, "a1").text, /assistant: boom failed/);
  const abRows = buildTreeViewRows({
    nodes: buildTree(aborted, "u2"),
    currentLeafId: "u2",
  });
  assert.match(rowById(abRows, "a1").text, /assistant: \(aborted\)/);
});

test("all five filter modes select their entry sets", () => {
  const nodes = buildTree(linearEntries(), "u2");
  const cases: Record<string, string[]> = {
    default: ["u1", "t1", "a1", "u2"],
    "no-tools": ["u1", "a1", "u2"],
    "user-only": ["u1", "u2"],
    "labeled-only": ["u1"],
    all: ["s0", "u1", "aTool", "t1", "a1", "m1", "l1", "us1", "u2"],
  };
  for (const [filterMode, expected] of Object.entries(cases)) {
    const rows = buildTreeViewRows({
      nodes,
      currentLeafId: "u2",
      filterMode: filterMode as any,
    });
    assert.deepEqual(ids(rows), expected, filterMode);
  }
});

test("nextTreeFilterMode cycles forward and backward", () => {
  assert.equal(nextTreeFilterMode("default"), "no-tools");
  assert.equal(nextTreeFilterMode("all"), "default");
  assert.equal(nextTreeFilterMode("default", -1), "all");
  assert.equal(nextTreeFilterMode("no-tools", -1), "default");
});

test("search requires every word and matches text or label, case-insensitively", () => {
  const nodes = buildTree(linearEntries(), "u2");
  const loginBug = buildTreeViewRows({
    nodes,
    currentLeafId: "u2",
    searchQuery: "LOGIN bug",
  });
  assert.deepEqual(ids(loginBug), ["u1"]);
  const byLabel = buildTreeViewRows({
    nodes,
    currentLeafId: "u2",
    searchQuery: "bookmark",
  });
  assert.deepEqual(ids(byLabel), ["u1"]);
  const login = buildTreeViewRows({
    nodes,
    currentLeafId: "u2",
    searchQuery: "login",
  });
  assert.deepEqual(ids(login), ["u1", "a1"]);
});

test("folding hides descendants of a folded visible node", () => {
  const rows = buildTreeViewRows({
    nodes: buildTree(branchEntries(), "a3"),
    currentLeafId: "a3",
    filterMode: "all",
    foldedIds: ["u2"],
  });
  assert.ok(!ids(rows).includes("a2"));
  assert.equal(rowById(rows, "u2").isFolded, true);
  assert.match(rowById(rows, "u2").line, /⊞/);
});

test("filters are applied before folding: folding a filtered-out node hides nothing", () => {
  const rows = buildTreeViewRows({
    nodes: buildTree(branchEntries(), "a3"),
    currentLeafId: "a3",
    filterMode: "user-only",
    foldedIds: ["a1"],
  });
  assert.deepEqual(ids(rows), ["u1", "u3", "u2"]);
});

test("selection falls back to the nearest visible ancestor", () => {
  const nodes = buildTree(linearEntries(), "u2");
  const view = buildTreeView({
    nodes,
    currentLeafId: "u2",
    filterMode: "no-tools",
    selectedId: "t1",
  });
  assert.equal(view.selectedId, "u1");

  const branch = buildTree(branchEntries(), "a3");
  const folded = buildTreeView({
    nodes: branch,
    currentLeafId: "a3",
    filterMode: "all",
    foldedIds: ["u2"],
    selectedId: "a2",
  });
  assert.equal(folded.selectedId, "u2");

  const searched = buildTreeView({
    nodes: branch,
    currentLeafId: "a3",
    searchQuery: "prompt",
    selectedId: "a3",
  });
  assert.equal(searched.selectedId, "u3");
});

test("label timestamps are shown only when requested", () => {
  const nodes = buildTree(branchEntries(), "a3");
  const off = buildTreeViewRows({
    nodes,
    currentLeafId: "a3",
    filterMode: "all",
  });
  assert.ok(
    !/\d{1,2}\/\d{1,2} \d{2}:\d{2}/.test(rowById(off, "u2").line),
    rowById(off, "u2").line,
  );
  const on = buildTreeViewRows({
    nodes,
    currentLeafId: "a3",
    filterMode: "all",
    showLabelTimestamps: true,
  });
  assert.match(rowById(on, "u2").line, /\d{1,2}\/\d{1,2} \d{2}:\d{2} /);
  assert.match(rowById(on, "u2").line, /\[alpha mark\]/);
});

test("label overrides win over node labels", () => {
  const nodes = buildTree(branchEntries(), "a3");
  const rows = buildTreeViewRows({
    nodes,
    currentLeafId: "a3",
    filterMode: "all",
    labelOverrides: new Map([["u2", { label: "renamed mark" }]]),
  });
  assert.equal(rowById(rows, "u2").label, "renamed mark");
  const cleared = buildTreeViewRows({
    nodes,
    currentLeafId: "a3",
    filterMode: "all",
    labelOverrides: new Map([["u2", { label: undefined }]]),
  });
  assert.equal(rowById(cleared, "u2").label, undefined);
  assert.ok(!rowById(cleared, "u2").line.includes("[alpha mark]"));
});

test("one-line summaries cover every entry type", () => {
  const entries = [
    user("u1", null, "hello\nworld"),
    assistant("a1", "u1", "hi there"),
    toolAssistant("a2", "a1"),
    toolResult("t1", "a2", "output"),
    ev("custom_message", "c1", "t1", {
      customType: "note",
      content: "custom body",
    }),
    ev("context_compacted", "cp1", "c1", {
      tokensBefore: 2500,
      summary: "earlier stuff",
    }),
    ev("branch_summary", "b1", "cp1", { summary: "tried a thing" }),
    ev("model_change", "m1", "b1", { modelId: "gpt-x" }),
    ev("thinking_level_change", "th1", "m1", { thinkingLevel: "high" }),
    ev("session_renamed", "r1", "th1", { title: "My session" }),
    ev("label", "l1", "r1", { targetId: "u1", label: "start" }),
  ];
  const rows = buildTreeViewRows({
    nodes: buildTree(entries, "l1"),
    currentLeafId: "l1",
    filterMode: "all",
  });
  const text = (id: string) => rowById(rows, id).text;
  assert.equal(text("u1"), "user: hello world");
  assert.equal(text("a1"), "assistant: hi there");
  assert.equal(text("t1"), "[read: /tmp/alpha.txt]");
  assert.equal(text("c1"), "[note]: custom body");
  assert.equal(text("cp1"), "[compaction: 3k tokens]");
  assert.equal(text("b1"), "[branch summary]: tried a thing");
  assert.equal(text("m1"), "[model: gpt-x]");
  assert.equal(text("th1"), "[thinking: high]");
  assert.equal(text("r1"), "[title: My session]");
  assert.equal(text("l1"), "[label: start]");
  assert.equal(
    treeEntrySummary(
      assistant("ax", null, "", { stopReason: "aborted" } as any),
    ),
    "assistant: (aborted)",
  );
});

test("copy text extraction covers message-like entries and empty cases", () => {
  assert.equal(treeEntryCopyText(user("u1", null, "  spaced  ")), "  spaced  ");
  assert.equal(
    treeEntryCopyText(
      assistant("a1", null, "", { errorMessage: "kaput" } as any),
    ),
    "kaput",
  );
  assert.equal(
    treeEntryCopyText(toolResult("t1", null, "tool output")),
    "tool output",
  );
  assert.equal(
    treeEntryCopyText(
      ev("custom_message", "c1", null, { customType: "n", content: "body" }),
    ),
    "body",
  );
  assert.equal(
    treeEntryCopyText(
      ev("context_compacted", "cp1", null, { summary: "summary text" }),
    ),
    "summary text",
  );
  assert.equal(
    treeEntryCopyText(
      ev("branch_summary", "b1", null, { summary: "branch text" }),
    ),
    "branch text",
  );
  assert.equal(
    treeEntryCopyText(ev("label", "l1", null, { label: "x" })),
    undefined,
  );
  assert.equal(
    treeEntryCopyText(ev("model_change", "m1", null, { modelId: "x" })),
    undefined,
  );
  assert.equal(treeEntryCopyText(user("u2", null, "   ")), undefined);
});

test("horizontal clipping keeps the gutter and the selected row anchor visible", () => {
  const entries = [
    ev("session_started", "s0", null, {}),
    user("u1", "s0", "root prompt"),
    assistant("a1", "u1", "root reply"),
    user("u2a", "a1", "alpha prompt"),
    user("u2b", "a1", "beta prompt"),
    assistant("a2a", "u2a", "alpha reply"),
    assistant("a2b", "u2a", "alpha other reply"),
    user("u3", "a2a", "deep branch prompt that keeps going and going"),
    user("u3b", "a2a", "deep sibling prompt"),
  ];
  const rows = buildTreeViewRows({
    nodes: buildTree(entries, "u3"),
    currentLeafId: "u3",
    filterMode: "all",
  });
  const lines = clipTreeViewLines(rows, 14);
  for (const line of lines) assert.ok(line.length <= 14, JSON.stringify(line));
  const selectedIndex = rows.findIndex((r) => r.isSelected);
  const selectedLine = lines[selectedIndex];
  assert.ok(selectedLine.startsWith("› "), JSON.stringify(selectedLine));
  assert.ok(selectedLine.includes("user:"), JSON.stringify(selectedLine));
  assert.ok(
    lines.every((l) => /^› |^  /.test(l)),
    lines.join("\n"),
  );
});

test("default view hides Atom-lite bookkeeping entries, all view shows them", () => {
  const entries = [
    ev("session_started", "s0", null, { workspace: "/w", provider: "fake" }),
    ev("provider_selected", "p1", "s0", { provider: "fake" }),
    user("u1", "p1", "first prompt"),
    ev("goal_updated", "g1", "u1", { goal: null }),
    assistant("a1", "g1", "first reply"),
    ev("skill_loaded", "sk1", "a1", { name: "demo" }),
    ev("approval_requested", "ap1", "sk1", {}),
    ev("todos_updated", "td1", "ap1", { todos: [] }),
    ev("config_change", "cc1", "td1", {}),
    user("u2", "cc1", "second prompt"),
  ];
  const nodes = buildTree(entries, "u2");
  const defaults = buildTreeViewRows({ nodes, currentLeafId: "u2" });
  assert.deepEqual(ids(defaults), ["u1", "a1", "u2"]);
  const noTools = buildTreeViewRows({
    nodes,
    currentLeafId: "u2",
    filterMode: "no-tools",
  });
  assert.deepEqual(ids(noTools), ["u1", "a1", "u2"]);
  const all = buildTreeViewRows({
    nodes,
    currentLeafId: "u2",
    filterMode: "all",
  });
  assert.deepEqual(ids(all), [
    "s0",
    "p1",
    "u1",
    "g1",
    "a1",
    "sk1",
    "ap1",
    "td1",
    "cc1",
    "u2",
  ]);
});

test("the current leaf is never hidden by the default or no-tools view", () => {
  // A label entry that advanced the leaf stays visible with the leaf marker.
  const labelLeaf = buildTreeViewRows({
    nodes: buildTree(linearEntries(), "l1"),
    currentLeafId: "l1",
  });
  assert.ok(ids(labelLeaf).includes("l1"), ids(labelLeaf).join(","));
  assert.match(rowById(labelLeaf, "l1").line, /●/);

  const usageLeaf = buildTreeViewRows({
    nodes: buildTree(linearEntries(), "us1"),
    currentLeafId: "us1",
    filterMode: "no-tools",
  });
  assert.ok(ids(usageLeaf).includes("us1"), ids(usageLeaf).join(","));
  assert.match(rowById(usageLeaf, "us1").line, /●/);
});

test("all view includes usage records and tool-only assistant entries", () => {
  const rows = buildTreeViewRows({
    nodes: buildTree(linearEntries(), "u2"),
    currentLeafId: "u2",
    filterMode: "all",
  });
  assert.ok(ids(rows).includes("us1"), "usage record is shown in all");
  assert.ok(ids(rows).includes("aTool"), "tool-only assistant is shown in all");
});
