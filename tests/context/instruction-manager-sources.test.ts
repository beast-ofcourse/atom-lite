import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ContextManager,
  type ContextManagerOptions,
} from "../../dist/context/manager.js";
import {
  initialBaseline,
  recordInstructionChange,
} from "../../dist/context/instruction-baseline.js";

function manager(
  dir: string,
  overrides: Partial<ContextManagerOptions> = {},
): ContextManager {
  return new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 100,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: {
      id: "fake",
      generate: async () => {
        throw new Error("compaction should not run");
      },
    } as any,
    model: "test",
    userInstructionsPath: join(dir, "missing-user-AGENTS.md"),
    userMemoryPath: join(dir, "missing-user-MEMORY.md"),
    ...overrides,
  });
}

function touchFuture(path: string): void {
  const future = new Date(Date.now() + 60_000);
  utimesSync(path, future, future);
}

function text(messages: any[]): string {
  return messages
    .map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    )
    .join("\n");
}

test("getInstructionSources returns ordered keyed sources", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-sources-"));
  mkdirSync(join(dir, "docs"), { recursive: true });
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, "AGENTS.md"), "agent rules");
  writeFileSync(join(dir, "CLAUDE.md"), "claude rules");
  writeFileSync(join(dir, "MEMORY.md"), "memory rules");
  writeFileSync(join(dir, "docs", "rules.md"), "configured rules");
  writeFileSync(join(dir, "sub", "AGENTS.md"), "discovered rules");
  const url = "https://example.com/rules.md";
  const cm = manager(dir, {
    instructions: ["docs/rules.md", url],
    instructionUrlContent: new Map([[url, "remote rules"]]),
  });
  cm.noteDiscoveredInstructions([join(dir, "sub", "AGENTS.md")]);

  const sources = cm.getInstructionSources(dir);
  assert.deepEqual(
    [...sources.entries()],
    [
      [join(dir, "AGENTS.md"), "agent rules"],
      [join(dir, "CLAUDE.md"), "claude rules"],
      [join(dir, "MEMORY.md"), "memory rules"],
      [join(dir, "docs", "rules.md"), "configured rules"],
      [join(dir, "sub", "AGENTS.md"), "discovered rules"],
      [url, "remote rules"],
    ],
  );
});

test("getInstructionTexts labels each source with its resolved path", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-labels-"));
  writeFileSync(join(dir, "AGENTS.md"), "agent rules");
  writeFileSync(join(dir, "CLAUDE.md"), "claude rules");
  const cm = manager(dir);

  assert.deepEqual(cm.getInstructionTexts(dir), [
    `Instructions from: ${join(dir, "AGENTS.md")}\nagent rules`,
    `Instructions from: ${join(dir, "CLAUDE.md")}\nclaude rules`,
  ]);
});

test("getInstructionTextsAsync labels sources and refreshes the sync cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-async-"));
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "async rules");
  const cm = manager(dir);

  assert.deepEqual(await cm.getInstructionTextsAsync(dir), [
    `Instructions from: ${file}\nasync rules`,
  ]);
  assert.deepEqual(cm.getInstructionTexts(dir), [
    `Instructions from: ${file}\nasync rules`,
  ]);

  writeFileSync(file, "async rules updated");
  touchFuture(file);
  assert.deepEqual(await cm.getInstructionTextsAsync(dir), [
    `Instructions from: ${file}\nasync rules updated`,
  ]);
  assert.deepEqual(cm.getInstructionTexts(dir), [
    `Instructions from: ${file}\nasync rules updated`,
  ]);
});

test("instruction cache invalidates when a file is edited", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-edit-"));
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "before");
  const cm = manager(dir);
  assert.deepEqual(cm.getInstructionTexts(dir), [
    `Instructions from: ${file}\nbefore`,
  ]);

  writeFileSync(file, "after");
  touchFuture(file);
  assert.deepEqual(cm.getInstructionTexts(dir), [
    `Instructions from: ${file}\nafter`,
  ]);
  assert.deepEqual(
    [...cm.getInstructionSources(dir).entries()],
    [[file, "after"]],
  );
});

test("instruction cache invalidates when a glob match is created", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-create-"));
  mkdirSync(join(dir, "docs"));
  const cm = manager(dir, {
    instructions: ["docs/*.md"],
    onInstructionWarning: () => {},
  });
  assert.deepEqual(cm.getInstructionTexts(dir), []);

  const file = join(dir, "docs", "rules.md");
  writeFileSync(file, "new rules");
  assert.deepEqual(cm.getInstructionTexts(dir), [
    `Instructions from: ${file}\nnew rules`,
  ]);
});

test("instruction cache invalidates when a file is deleted", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-delete-"));
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "gone soon");
  const cm = manager(dir);
  assert.deepEqual(cm.getInstructionTexts(dir), [
    `Instructions from: ${file}\ngone soon`,
  ]);

  rmSync(file);
  assert.deepEqual(cm.getInstructionTexts(dir), []);
  assert.deepEqual([...cm.getInstructionSources(dir).entries()], []);
});

test("a non-ENOENT read error preserves the last known instruction content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-read-error-"));
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "last good guidance");
  const cm = manager(dir);
  assert.match(text(await cm.build(dir, [])), /last good guidance/);

  rmSync(file);
  mkdirSync(file);
  assert.match(text(await cm.build(dir, [])), /last good guidance/);
  assert.deepEqual(await cm.getInstructionTextsAsync(dir), [
    `Instructions from: ${file}\nlast good guidance`,
  ]);
  assert.deepEqual(
    [...cm.getInstructionSources(dir).entries()],
    [[file, "last good guidance"]],
  );
});

test("deleting a previously loaded instruction file drops it from the next build", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-removed-"));
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "temporary guidance");
  const cm = manager(dir);
  assert.match(text(await cm.build(dir, [])), /temporary guidance/);

  rmSync(file);
  assert.doesNotMatch(text(await cm.build(dir, [])), /temporary guidance/);
  assert.deepEqual([...cm.getInstructionSources(dir).entries()], []);
});

test("a read error preserves keyed instruction state when no cache exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-state-previous-"));
  const file = join(dir, "AGENTS.md");
  mkdirSync(file);
  const cm = manager(dir);
  cm.setInstructionState(
    initialBaseline([`Instructions from: ${file}\nstate guidance`], 0, {
      [file]: "state guidance",
    }),
  );

  assert.deepEqual(cm.getInstructionTexts(dir), [
    `Instructions from: ${file}\nstate guidance`,
  ]);
});

test("configured URL content appears as a source and missing URL content is skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-url-"));
  const present = "https://example.com/present.md";
  const missing = "https://example.com/missing.md";
  const urlContent = new Map([[present, "remote rules"]]);
  const cm = manager(dir, {
    instructions: [present, missing],
    instructionUrlContent: urlContent,
  });

  assert.deepEqual(cm.getInstructionTexts(dir), [
    `Instructions from: ${present}\nremote rules`,
  ]);
  assert.deepEqual(
    [...cm.getInstructionSources(dir).entries()],
    [[present, "remote rules"]],
  );

  urlContent.set(present, "updated remote rules");
  assert.deepEqual(cm.getInstructionTexts(dir), [
    `Instructions from: ${present}\nupdated remote rules`,
  ]);
});

test("build renders labelled disk instructions before history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-build-"));
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "build rules");
  const cm = manager(dir);
  const history = [
    {
      role: "user" as const,
      content: [{ type: "text" as const, text: "hello" }],
    },
  ];

  const messages = await cm.build(dir, history);
  const contents = messages.map((message) => message.content);
  assert.equal(contents[0], "system");
  assert.equal(contents[1], `Instructions from: ${file}\nbuild rules`);
  assert.ok(
    messages.findIndex((message) => message.role === "user") > 1,
    "history follows the instruction message",
  );
});

test("build renders frozen instruction state and updates before history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-build-state-"));
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "disk rules");
  const cm = manager(dir);
  const baseline = initialBaseline(
    [`Instructions from: ${file}\nbaseline rules`],
    0,
    { [file]: "baseline rules" },
  );
  const updateText = `The instructions from ${file} changed. Here's the diff:\n\`\`\`diff\n@@ -1 +1 @@\n-baseline rules\n+updated rules\n\`\`\``;
  cm.setInstructionState(
    recordInstructionChange(
      baseline,
      [`Instructions from: ${file}\nupdated rules`],
      1,
      { sources: { [file]: "updated rules" }, text: updateText },
    ),
  );
  const history = [
    {
      role: "user" as const,
      content: [{ type: "text" as const, text: "hello" }],
    },
  ];

  const messages = await cm.build(dir, history);
  const contents = messages.map((message) => message.content);
  assert.equal(contents[0], "system");
  assert.equal(contents[1], `Instructions from: ${file}\nbaseline rules`);
  assert.equal(contents[2], updateText);
  assert.ok(
    messages.findIndex((message) => message.role === "user") > 2,
    "history follows the frozen instruction update",
  );
  assert.doesNotMatch(text(messages), /disk rules/);
});

test("loadedInstructionPaths includes configured local paths and excludes URLs", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-loaded-"));
  const configured = join(dir, "configured.md");
  writeFileSync(configured, "rules");
  const cm = manager(dir, {
    instructions: ["configured.md", "https://example.com/remote.md"],
  });

  assert.deepEqual(cm.loadedInstructionPaths(dir), [configured]);
});

test("non-ENOENT read errors without prior content warn through onInstructionWarning", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-warn-"));
  const file = join(dir, "AGENTS.md");
  mkdirSync(file);
  const warnings: string[] = [];
  const cm = manager(dir, {
    onInstructionWarning: (message) => warnings.push(message),
  });

  assert.deepEqual(cm.getInstructionTexts(dir), []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /AGENTS\.md/);
  assert.match(warnings[0], /EISDIR/);
});

test("a configured-only file replaced by a directory preserves its last content without a removal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-configured-dir-"));
  const file = join(dir, "configured.md");
  writeFileSync(file, "configured guidance");
  const warnings: string[] = [];
  const cm = manager(dir, {
    instructions: ["configured.md"],
    onInstructionWarning: (message) => warnings.push(message),
  });

  assert.match(text(await cm.build(dir, [])), /configured guidance/);
  rmSync(file);
  mkdirSync(file);

  const built = text(await cm.build(dir, []));
  assert.match(built, /configured guidance/);
  assert.doesNotMatch(built, /no longer apply/);
  assert.deepEqual(
    [...cm.getInstructionSources(dir).entries()],
    [[file, "configured guidance"]],
  );
  assert.deepEqual(warnings, []);
});

test("instruction warnings are emitted at most once per unique message per manager", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-warn-dedupe-"));
  const warnings: string[] = [];
  const cm = manager(dir, {
    instructions: ["missing.md"],
    onInstructionWarning: (message) => warnings.push(message),
  });

  assert.deepEqual(cm.getInstructionTexts(dir), []);
  cm.invalidateCaches();
  assert.deepEqual(cm.getInstructionTexts(dir), []);
  assert.deepEqual(warnings, ["instruction not found: missing.md"]);
});

test("getInstructions returns sources and labelled texts together with a fresh source map", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-manager-get-instructions-"));
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "rules");
  const cm = manager(dir);

  const result = cm.getInstructions(dir);
  assert.deepEqual([...result.sources.entries()], [[file, "rules"]]);
  assert.deepEqual(result.texts, [`Instructions from: ${file}\nrules`]);
  result.sources.set(join(dir, "fake.md"), "mutated");
  assert.deepEqual(
    [...cm.getInstructionSources(dir).entries()],
    [[file, "rules"]],
  );
});

test("discovered instructions are scoped to the workspace that discovered them", () => {
  const dirA = mkdtempSync(join(tmpdir(), "atom-manager-scope-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "atom-manager-scope-b-"));
  mkdirSync(join(dirA, "sub"));
  mkdirSync(join(dirB, "sub"));
  const nestedA = join(dirA, "sub", "AGENTS.md");
  const nestedB = join(dirB, "sub", "AGENTS.md");
  writeFileSync(nestedA, "A nested");
  writeFileSync(nestedB, "B nested");
  const cm = manager(dirA);

  assert.equal(cm.noteDiscoveredInstructions([nestedA], dirA), true);
  assert.equal(cm.noteDiscoveredInstructions([nestedB], dirB), true);
  assert.deepEqual([...cm.getInstructionSources(dirA).keys()], [nestedA]);
  assert.deepEqual([...cm.getInstructionSources(dirB).keys()], [nestedB]);
});
