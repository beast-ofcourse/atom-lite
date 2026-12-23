import { test } from "node:test";
import assert from "node:assert/strict";
import {
  diffInstructionSources,
  renderInstructionUpdate,
} from "../../dist/context/instruction-deltas.js";

test("diffInstructionSources classifies added, changed, removed, and unchanged entries in map order", () => {
  const previous = new Map([
    ["z-removed.md", "removed z"],
    ["a.md", "old a"],
    ["b.md", "same b"],
    ["a-removed.md", "removed a"],
  ]);
  const current = new Map([
    ["z-added.md", "added z"],
    ["a.md", "new a"],
    ["b.md", "same b"],
    ["a-added.md", "added a"],
  ]);

  assert.deepEqual(diffInstructionSources(previous, current), {
    added: [
      { key: "z-added.md", content: "added z" },
      { key: "a-added.md", content: "added a" },
    ],
    changed: [{ key: "a.md", previous: "old a", current: "new a" }],
    removed: [{ key: "z-removed.md" }, { key: "a-removed.md" }],
  });
});

test("empty content is treated as absent", () => {
  const previous = new Map([
    ["emptied.md", "was here"],
    ["placeholder.md", ""],
    ["removed-empty.md", ""],
    ["was-empty.md", ""],
  ]);
  const current = new Map([
    ["emptied.md", ""],
    ["placeholder.md", ""],
    ["filled.md", "now filled"],
    ["was-empty.md", "now present"],
  ]);

  assert.deepEqual(diffInstructionSources(previous, current), {
    added: [
      { key: "filled.md", content: "now filled" },
      { key: "was-empty.md", content: "now present" },
    ],
    changed: [],
    removed: [{ key: "emptied.md" }],
  });
});

test("renderInstructionUpdate returns undefined for an empty diff", () => {
  assert.equal(
    renderInstructionUpdate({ added: [], changed: [], removed: [] }),
    undefined,
  );
});

test("renderInstructionUpdate renders added and removed parts exactly", () => {
  assert.equal(
    renderInstructionUpdate({
      added: [{ key: "/repo/AGENTS.md", content: "rule one\nrule two" }],
      changed: [],
      removed: [{ key: "/repo/old.md" }],
    }),
    [
      "Instructions from: /repo/AGENTS.md",
      "rule one",
      "rule two",
      "",
      "The instructions from /repo/old.md no longer apply.",
    ].join("\n"),
  );
});

test("renderInstructionUpdate prefers the diff when it is shorter than the replacement", () => {
  const previousLines = [
    "rule one: read before writing",
    "rule two: keep changes focused",
    "rule three: verify every change",
    "rule four: prefer simple designs",
    "rule five: handle edge cases",
    "rule six: document decisions",
    "rule seven: keep tests fast",
    "rule eight: never hide failures",
    "rule nine: review the diff",
    "rule ten: commit in small steps",
    "rule eleven: run the tests",
    "rule twelve: report the evidence",
  ];
  const currentLines = [...previousLines];
  currentLines[4] = "rule five: handle every edge case";

  assert.equal(
    renderInstructionUpdate({
      added: [],
      changed: [
        {
          key: "/repo/AGENTS.md",
          previous: previousLines.join("\n"),
          current: currentLines.join("\n"),
        },
      ],
      removed: [],
    }),
    [
      "The instructions from /repo/AGENTS.md changed. Here's the diff:",
      "```diff",
      "@@ -2,7 +2,7 @@",
      " rule two: keep changes focused",
      " rule three: verify every change",
      " rule four: prefer simple designs",
      "-rule five: handle edge cases",
      "+rule five: handle every edge case",
      " rule six: document decisions",
      " rule seven: keep tests fast",
      " rule eight: never hide failures",
      "```",
    ].join("\n"),
  );
});

test("renderInstructionUpdate falls back to the replacement when the diff is not shorter", () => {
  assert.equal(
    renderInstructionUpdate({
      added: [],
      changed: [
        {
          key: "/repo/AGENTS.md",
          previous: "old rule",
          current: "new rule",
        },
      ],
      removed: [],
    }),
    [
      "The instructions changed:",
      "Instructions from: /repo/AGENTS.md",
      "new rule",
    ].join("\n"),
  );
});

test("multi-hunk diffs use three context lines and hunk headers without file headers", () => {
  const previousLines = Array.from(
    { length: 20 },
    (_, index) =>
      `guidance line ${String(index + 1).padStart(2, "0")}: keep it clear`,
  );
  const currentLines = [...previousLines];
  currentLines[2] = "guidance line 03: changed guidance";
  currentLines[17] = "guidance line 18: changed guidance";

  const output = renderInstructionUpdate({
    added: [],
    changed: [
      {
        key: "/repo/AGENTS.md",
        previous: previousLines.join("\n"),
        current: currentLines.join("\n"),
      },
    ],
    removed: [],
  });

  assert.equal(
    output,
    [
      "The instructions from /repo/AGENTS.md changed. Here's the diff:",
      "```diff",
      "@@ -1,6 +1,6 @@",
      " guidance line 01: keep it clear",
      " guidance line 02: keep it clear",
      "-guidance line 03: keep it clear",
      "+guidance line 03: changed guidance",
      " guidance line 04: keep it clear",
      " guidance line 05: keep it clear",
      " guidance line 06: keep it clear",
      "@@ -15,6 +15,6 @@",
      " guidance line 15: keep it clear",
      " guidance line 16: keep it clear",
      " guidance line 17: keep it clear",
      "-guidance line 18: keep it clear",
      "+guidance line 18: changed guidance",
      " guidance line 19: keep it clear",
      " guidance line 20: keep it clear",
      "```",
    ].join("\n"),
  );

  const firstHunk = output!.indexOf("@@");
  assert.doesNotMatch(output!.slice(0, firstHunk), /---|\+\+\+/);
});

test("renderInstructionUpdate joins added, changed, and removed parts with blank lines and no trailing blank line", () => {
  const output = renderInstructionUpdate({
    added: [{ key: "/repo/new.md", content: "new rule" }],
    changed: [
      {
        key: "/repo/AGENTS.md",
        previous: "old rule",
        current: "new rule",
      },
    ],
    removed: [{ key: "/repo/gone.md" }],
  });

  assert.equal(
    output,
    [
      "Instructions from: /repo/new.md",
      "new rule",
      "",
      "The instructions changed:",
      "Instructions from: /repo/AGENTS.md",
      "new rule",
      "",
      "The instructions from /repo/gone.md no longer apply.",
    ].join("\n"),
  );
  assert.ok(output && !output.endsWith("\n"));
});

test("pure deletions and insertions produce hunks with accurate line ranges", () => {
  const previousLines = Array.from(
    { length: 20 },
    (_, index) =>
      `rule ${String(index + 1).padStart(2, "0")}: keep the workspace clean`,
  );
  const currentLines = [
    ...previousLines.slice(0, 2),
    ...previousLines.slice(3, 15),
    "rule extra: follow this too",
    ...previousLines.slice(15),
  ];

  const output = renderInstructionUpdate({
    added: [],
    changed: [
      {
        key: "/repo/AGENTS.md",
        previous: previousLines.join("\n"),
        current: currentLines.join("\n"),
      },
    ],
    removed: [],
  });

  assert.equal(
    output,
    [
      "The instructions from /repo/AGENTS.md changed. Here's the diff:",
      "```diff",
      "@@ -1,6 +1,5 @@",
      " rule 01: keep the workspace clean",
      " rule 02: keep the workspace clean",
      "-rule 03: keep the workspace clean",
      " rule 04: keep the workspace clean",
      " rule 05: keep the workspace clean",
      " rule 06: keep the workspace clean",
      "@@ -13,6 +12,7 @@",
      " rule 13: keep the workspace clean",
      " rule 14: keep the workspace clean",
      " rule 15: keep the workspace clean",
      "+rule extra: follow this too",
      " rule 16: keep the workspace clean",
      " rule 17: keep the workspace clean",
      " rule 18: keep the workspace clean",
      "```",
    ].join("\n"),
  );
});

test("CRLF input does not add carriage returns or spurious blank lines to the diff", () => {
  const previousLines = Array.from(
    { length: 15 },
    (_, index) => `rule ${String(index + 1).padStart(2, "0")}: keep it clear`,
  );
  const currentLines = [...previousLines];
  currentLines[7] = "rule 08: changed rule";
  const previous = `${previousLines.join("\r\n")}\r\n`;
  const current = `${currentLines.join("\r\n")}\r\n`;

  const output = renderInstructionUpdate({
    added: [],
    changed: [{ key: "/repo/CRLF.md", previous, current }],
    removed: [],
  });

  assert.equal(
    output,
    [
      "The instructions from /repo/CRLF.md changed. Here's the diff:",
      "```diff",
      "@@ -5,7 +5,7 @@",
      " rule 05: keep it clear",
      " rule 06: keep it clear",
      " rule 07: keep it clear",
      "-rule 08: keep it clear",
      "+rule 08: changed rule",
      " rule 09: keep it clear",
      " rule 10: keep it clear",
      " rule 11: keep it clear",
      "```",
    ].join("\n"),
  );
  assert.ok(output && !output.includes("\r"));
});

test("a trailing newline does not add a spurious final empty line to the diff", () => {
  const previousLines = Array.from(
    { length: 15 },
    (_, index) => `rule ${String(index + 1).padStart(2, "0")}: keep it clear`,
  );
  const currentLines = [...previousLines];
  currentLines[13] = "rule 14: changed rule";
  const previous = `${previousLines.join("\n")}\n`;
  const current = `${currentLines.join("\n")}\n`;

  const output = renderInstructionUpdate({
    added: [],
    changed: [{ key: "/repo/AGENTS.md", previous, current }],
    removed: [],
  });

  assert.equal(
    output,
    [
      "The instructions from /repo/AGENTS.md changed. Here's the diff:",
      "```diff",
      "@@ -11,5 +11,5 @@",
      " rule 11: keep it clear",
      " rule 12: keep it clear",
      " rule 13: keep it clear",
      "-rule 14: keep it clear",
      "+rule 14: changed rule",
      " rule 15: keep it clear",
      "```",
    ].join("\n"),
  );
});

test("a large file with a small middle edit produces a correct diff", () => {
  const previousLines = Array.from(
    { length: 10000 },
    (_, index) => `rule ${index + 1}`,
  );
  const currentLines = [...previousLines];
  currentLines[4999] = "rule 5000 updated";

  const output = renderInstructionUpdate({
    added: [],
    changed: [
      {
        key: "/repo/AGENTS.md",
        previous: previousLines.join("\n"),
        current: currentLines.join("\n"),
      },
    ],
    removed: [],
  });

  assert.equal(
    output,
    [
      "The instructions from /repo/AGENTS.md changed. Here's the diff:",
      "```diff",
      "@@ -4997,7 +4997,7 @@",
      " rule 4997",
      " rule 4998",
      " rule 4999",
      "-rule 5000",
      "+rule 5000 updated",
      " rule 5001",
      " rule 5002",
      " rule 5003",
      "```",
    ].join("\n"),
  );
});

test("a huge completely changed pair falls back to the replacement quickly", () => {
  const previous = Array.from(
    { length: 10000 },
    (_, index) => `old rule ${index + 1}`,
  ).join("\n");
  const current = Array.from(
    { length: 10000 },
    (_, index) => `new rule ${index + 1}`,
  ).join("\n");

  const startedAt = performance.now();
  const output = renderInstructionUpdate({
    added: [],
    changed: [{ key: "/repo/MEMORY.md", previous, current }],
    removed: [],
  });
  const elapsed = performance.now() - startedAt;

  assert.equal(
    output,
    `The instructions changed:\nInstructions from: /repo/MEMORY.md\n${current}`,
  );
  assert.ok(
    elapsed < 1000,
    `expected the replacement fallback to be fast, took ${elapsed}ms`,
  );
});
