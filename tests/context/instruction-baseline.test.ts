// Contract: instruction state is a frozen baseline plus hash-identified
// updates; compaction folds current text into a new baseline, and replay can
// rewind updates without touching the baseline.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  currentInstructionTexts,
  foldInstructionBaseline,
  hashInstructions,
  initialBaseline,
  latestInstructionSources,
  recordInstructionChange,
  renderedInstructionTexts,
  rewindInstructionBaseline,
} from "../../dist/context/instruction-baseline.js";

test("initial baseline renders its frozen text", () => {
  const state = initialBaseline(["rule one", "rule two"], 0);
  assert.deepEqual(renderedInstructionTexts(state), ["rule one", "rule two"]);
  assert.equal(state.baselineSeq, 0);
});

test("a keyed baseline renders each source labelled in insertion order", () => {
  const state = initialBaseline(
    [
      "Instructions from: /ws/AGENTS.md\nrule one",
      "Instructions from: /ws/CLAUDE.md\nrule two",
    ],
    0,
    { "/ws/AGENTS.md": "rule one", "/ws/CLAUDE.md": "rule two" },
  );
  assert.deepEqual(state.baselineSources, {
    "/ws/AGENTS.md": "rule one",
    "/ws/CLAUDE.md": "rule two",
  });
  assert.deepEqual(renderedInstructionTexts(state), [
    "Instructions from: /ws/AGENTS.md\nrule one",
    "Instructions from: /ws/CLAUDE.md\nrule two",
  ]);
});

test("a changed instruction set appends one hash-identified update", () => {
  const initial = initialBaseline(["rule one"], 0);
  const changed = recordInstructionChange(initial, ["rule one", "rule two"], 7);
  assert.equal(changed.updates.length, 1);
  assert.equal(changed.updates[0].seq, 7);
  assert.equal(
    changed.updates[0].hash,
    hashInstructions(["rule one", "rule two"]),
  );
  assert.deepEqual(renderedInstructionTexts(changed), ["rule one", "rule two"]);
  const same = recordInstructionChange(changed, ["rule one", "rule two"], 8);
  assert.equal(same, changed);
});

test("an update stores sources and renders its frozen text instead of values", () => {
  const initial = initialBaseline(
    ["Instructions from: /ws/AGENTS.md\nrule one"],
    0,
    { "/ws/AGENTS.md": "rule one" },
  );
  const updateText =
    "The instructions from /ws/AGENTS.md changed. Here's the diff:\n```diff\n@@ -1 +1 @@\n-rule one\n+rule one changed\n```";
  const sources = { "/ws/AGENTS.md": "rule one changed" };
  const changed = recordInstructionChange(
    initial,
    ["Instructions from: /ws/AGENTS.md\nrule one changed"],
    4,
    { sources, text: updateText },
  );
  assert.equal(changed.updates.length, 1);
  assert.deepEqual(changed.updates[0].sources, {
    "/ws/AGENTS.md": "rule one changed",
  });
  assert.notEqual(changed.updates[0].sources, sources);
  assert.equal(changed.updates[0].text, updateText);
  assert.deepEqual(renderedInstructionTexts(changed), [
    "Instructions from: /ws/AGENTS.md\nrule one",
    updateText,
  ]);
  const same = recordInstructionChange(changed, changed.updates[0].values, 5, {
    sources,
    text: "ignored",
  });
  assert.equal(same, changed);
});

test("legacy state without keyed sources renders raw texts exactly as before", () => {
  const legacy = {
    schemaVersion: 1,
    baselineSeq: 0,
    baseline: ["raw"],
    updates: [{ seq: 1, hash: "x", values: ["later"] }],
  };
  const snapshot = structuredClone(legacy);
  assert.deepEqual(renderedInstructionTexts(legacy), ["raw", "later"]);
  assert.deepEqual(legacy, snapshot);
});

test("keyed metadata is omitted when not provided", () => {
  const state = initialBaseline(["raw"], 0);
  assert.equal("baselineSources" in state, false);
  const changed = recordInstructionChange(state, ["later"], 1, {});
  assert.equal("sources" in changed.updates[0], false);
  assert.equal("text" in changed.updates[0], false);
});

test("keyed state renders labelled baseline texts plus frozen update text, deduped and skipping empty strings", () => {
  const baseline = initialBaseline(
    [
      "Instructions from: /ws/AGENTS.md\nrule one",
      "Instructions from: /ws/CLAUDE.md\nrule two",
    ],
    0,
    {
      "/ws/AGENTS.md": "rule one",
      "/ws/CLAUDE.md": "rule two",
      "/ws/EMPTY.md": "",
    },
  );
  const updateText =
    "The instructions from /ws/AGENTS.md changed. Here's the diff:\n```diff\n@@ -1 +1 @@\n-rule one\n+rule one changed\n```";
  const changed = recordInstructionChange(
    baseline,
    ["Instructions from: /ws/AGENTS.md\nrule one changed"],
    3,
    {
      sources: {
        "/ws/AGENTS.md": "rule one changed",
        "/ws/CLAUDE.md": "rule two",
      },
      text: updateText,
    },
  );
  const repeated = recordInstructionChange(changed, ["later"], 4, {
    text: updateText,
  });
  const blank = recordInstructionChange(repeated, ["later still"], 5, {
    text: "",
  });
  assert.deepEqual(renderedInstructionTexts(blank), [
    "Instructions from: /ws/AGENTS.md\nrule one",
    "Instructions from: /ws/CLAUDE.md\nrule two",
    updateText,
  ]);
});

test("a fold freezes current text and drops earlier updates", () => {
  const changed = recordInstructionChange(initialBaseline(["old"]), ["new"], 4);
  const folded = foldInstructionBaseline(changed, ["new"], 9);
  assert.deepEqual(folded.baseline, ["new"]);
  assert.equal(folded.baselineSeq, 9);
  assert.deepEqual(folded.updates, []);
  assert.deepEqual(renderedInstructionTexts(folded), ["new"]);
});

test("a keyed fold freezes current sources and renders the labelled baseline once", () => {
  const updateText =
    "The instructions from /ws/AGENTS.md changed. Here's the diff:\n```diff\n@@ -1 +1 @@\n-old\n+new\n```";
  let state = initialBaseline(["Instructions from: /ws/AGENTS.md\nold"], 0, {
    "/ws/AGENTS.md": "old",
  });
  state = recordInstructionChange(
    state,
    ["Instructions from: /ws/AGENTS.md\nnew"],
    4,
    {
      sources: { "/ws/AGENTS.md": "new" },
      text: updateText,
    },
  );
  const sources = { "/ws/AGENTS.md": "new", "/ws/EMPTY.md": "" };
  const folded = foldInstructionBaseline(
    state,
    [
      "Instructions from: /ws/AGENTS.md\nnew",
      "Instructions from: /ws/EMPTY.md\n",
    ],
    9,
    sources,
  );
  assert.deepEqual(folded.baseline, [
    "Instructions from: /ws/AGENTS.md\nnew",
    "Instructions from: /ws/EMPTY.md\n",
  ]);
  assert.deepEqual(folded.baselineSources, sources);
  assert.notEqual(folded.baselineSources, sources);
  assert.equal(folded.baselineSeq, 9);
  assert.deepEqual(folded.updates, []);
  assert.deepEqual(renderedInstructionTexts(folded), [
    "Instructions from: /ws/AGENTS.md\nnew",
  ]);
  sources["/ws/AGENTS.md"] = "mutated after fold";
  assert.deepEqual(renderedInstructionTexts(folded), [
    "Instructions from: /ws/AGENTS.md\nnew",
  ]);
});

test("rewind drops updates at or after a sequence", () => {
  let state = initialBaseline(["base"]);
  state = recordInstructionChange(state, ["one"], 3);
  state = recordInstructionChange(state, ["two"], 6);
  const rewound = rewindInstructionBaseline(state, 6);
  assert.equal(rewound.updates.length, 1);
  assert.equal(rewound.updates[0].seq, 3);
  assert.deepEqual(renderedInstructionTexts(rewound), ["base", "one"]);
});

test("rewind preserves baseline sources and drops updates at or after the target", () => {
  const baselineSources = { "/ws/AGENTS.md": "base" };
  let state = initialBaseline(
    ["Instructions from: /ws/AGENTS.md\nbase"],
    0,
    baselineSources,
  );
  state = recordInstructionChange(state, ["update one"], 3, {
    sources: { "/ws/AGENTS.md": "one" },
    text: "update one",
  });
  state = recordInstructionChange(state, ["update two"], 6, {
    sources: { "/ws/AGENTS.md": "two" },
    text: "update two",
  });
  const rewound = rewindInstructionBaseline(state, 6);
  assert.deepEqual(rewound.baselineSources, baselineSources);
  assert.equal(rewound.updates.length, 1);
  assert.equal(rewound.updates[0].seq, 3);
  assert.deepEqual(renderedInstructionTexts(rewound), [
    "Instructions from: /ws/AGENTS.md\nbase",
    "update one",
  ]);
});

test("latestInstructionSources returns the latest update sources, else baseline sources, else undefined", () => {
  const legacy = {
    schemaVersion: 1,
    baselineSeq: 0,
    baseline: ["raw"],
    updates: [{ seq: 1, hash: "x", values: ["later"] }],
  };
  assert.equal(latestInstructionSources(legacy), undefined);

  const baselineSources = {
    "/ws/AGENTS.md": "base",
    "/ws/CLAUDE.md": "keep",
  };
  let state = initialBaseline(
    [
      "Instructions from: /ws/AGENTS.md\nbase",
      "Instructions from: /ws/CLAUDE.md\nkeep",
    ],
    0,
    baselineSources,
  );
  const fromBaseline = latestInstructionSources(state);
  assert.deepEqual(fromBaseline, baselineSources);
  assert.notEqual(fromBaseline, state.baselineSources);
  fromBaseline!["/ws/AGENTS.md"] = "mutated";
  assert.equal(state.baselineSources?.["/ws/AGENTS.md"], "base");

  const updateSources = {
    "/ws/AGENTS.md": "changed",
    "/ws/CLAUDE.md": "keep",
  };
  state = recordInstructionChange(state, ["update"], 4, {
    sources: updateSources,
    text: "update",
  });
  const fromUpdate = latestInstructionSources(state);
  assert.deepEqual(fromUpdate, updateSources);
  assert.notEqual(fromUpdate, state.updates.at(-1)?.sources);
  fromUpdate!["/ws/AGENTS.md"] = "mutated";
  assert.equal(state.updates.at(-1)?.sources?.["/ws/AGENTS.md"], "changed");

  state = recordInstructionChange(state, ["no sources"], 5, {
    text: "update without sources",
  });
  assert.deepEqual(latestInstructionSources(state), baselineSources);
});

test("repeated text across updates is not rendered twice", () => {
  let state = initialBaseline(["base"]);
  state = recordInstructionChange(state, ["base", "new"], 2);
  state = recordInstructionChange(state, ["base", "new", "later"], 5);
  assert.deepEqual(renderedInstructionTexts(state), ["base", "new", "later"]);
});

test("currentInstructionTexts returns the latest update values deduped, else the rendered baseline", () => {
  const baseline = initialBaseline(
    ["Instructions from: /ws/AGENTS.md\nold"],
    0,
    { "/ws/AGENTS.md": "old" },
  );
  assert.deepEqual(currentInstructionTexts(baseline), [
    "Instructions from: /ws/AGENTS.md\nold",
  ]);

  const updated = recordInstructionChange(
    baseline,
    [
      "Instructions from: /ws/AGENTS.md\nnew",
      "Instructions from: /ws/CLAUDE.md\nclaude",
      "Instructions from: /ws/AGENTS.md\nnew",
      "",
    ],
    3,
    {
      sources: {
        "/ws/AGENTS.md": "new",
        "/ws/CLAUDE.md": "claude",
      },
      text: "The instructions from /ws/AGENTS.md changed. Here's the diff:\n```diff\n@@ -1 +1 @@\n-old\n+new\n```",
    },
  );
  assert.deepEqual(currentInstructionTexts(updated), [
    "Instructions from: /ws/AGENTS.md\nnew",
    "Instructions from: /ws/CLAUDE.md\nclaude",
  ]);
});
