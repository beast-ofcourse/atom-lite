import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ContextManager,
  type ContextManagerOptions,
} from "../../dist/context/manager.js";
import { discoverInstructionPaths } from "../../dist/context/instructions.js";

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

function text(messages: any[]): string {
  return messages
    .map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    )
    .join("\n");
}

// Contract: instruction files found beside a read are injected on the next context build.
test("discovered instruction files appear in the next model context", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-nested-instructions-"));
  mkdirSync(join(dir, "sub"));
  const nested = join(dir, "sub", "AGENTS.md");
  writeFileSync(nested, "nested guidance");
  const cm = manager(dir);

  assert.doesNotMatch(text(await cm.build(dir, [])), /nested guidance/);
  assert.equal(cm.noteDiscoveredInstructions([nested]), true);
  assert.match(text(await cm.build(dir, [])), /nested guidance/);
  assert.equal(cm.noteDiscoveredInstructions([nested]), false);
});

// Contract: root instruction files keep their existing behavior alongside discovered ones.
test("root instruction files still inject with discovered files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-nested-root-"));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "AGENTS.md"), "root guidance");
  writeFileSync(join(dir, "sub", "CLAUDE.md"), "child guidance");
  const cm = manager(dir);
  cm.noteDiscoveredInstructions([join(dir, "sub", "CLAUDE.md")]);
  const built = text(await cm.build(dir, []));
  assert.match(built, /root guidance/);
  assert.match(built, /child guidance/);
});

// Regression: a symlinked copy of an instruction file is injected only once.
test("discovered instruction files are deduplicated by resolved path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-nested-dedupe-"));
  mkdirSync(join(dir, "sub"));
  const real = join(dir, "sub", "AGENTS.md");
  const alias = join(dir, "sub", "CLAUDE.md");
  writeFileSync(real, "single copy");
  symlinkSync(real, alias);
  const cm = manager(dir);
  cm.noteDiscoveredInstructions([real, alias]);
  const built = text(await cm.build(dir, []));
  assert.equal(built.match(/single copy/g)?.length, 1);
});

// Contract: the signature includes discovered paths, so changes invalidate the cached instructions.
test("a discovered instruction file invalidates the context cache on change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-nested-cache-"));
  mkdirSync(join(dir, "sub"));
  const nested = join(dir, "sub", "AGENTS.md");
  writeFileSync(nested, "version one");
  const cm = manager(dir);
  cm.noteDiscoveredInstructions([nested]);
  assert.match(text(await cm.build(dir, [])), /version one/);

  writeFileSync(nested, "version two");
  const future = new Date(Date.now() + 5000);
  const { utimesSync } = await import("node:fs");
  utimesSync(nested, future, future);
  const built = text(await cm.build(dir, []));
  assert.match(built, /version two/);
  assert.doesNotMatch(built, /version one/);
});

// Contract: the upward walk stops at the workspace root and excludes it.
test("discovery walks up from a read path to the workspace root exclusive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-nested-walk-"));
  mkdirSync(join(dir, "a", "b"), { recursive: true });
  writeFileSync(join(dir, "AGENTS.md"), "root");
  writeFileSync(join(dir, "a", "CLAUDE.md"), "a rules");
  writeFileSync(join(dir, "a", "b", "AGENTS.md"), "b rules");
  writeFileSync(join(dir, "a", "b", "file.txt"), "file");
  const found = discoverInstructionPaths(dir, join(dir, "a", "b", "file.txt"));
  assert.deepEqual(found, [
    join(dir, "a", "b", "AGENTS.md"),
    join(dir, "a", "CLAUDE.md"),
  ]);
});

// Contract: global MEMORY.md beside the user instructions path injects like global AGENTS.md.
test("global MEMORY.md injects alongside workspace MEMORY.md", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-global-memory-"));
  const userDir = mkdtempSync(join(tmpdir(), "atom-user-memory-"));
  writeFileSync(join(userDir, "MEMORY.md"), "global memory");
  writeFileSync(join(dir, "MEMORY.md"), "workspace memory");
  const cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 100,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: {
      generate: async () => {
        throw new Error("compaction should not run");
      },
    } as any,
    model: "test",
    userInstructionsPath: join(userDir, "missing-user-AGENTS.md"),
  });
  const built = text(await cm.build(dir, []));
  assert.match(built, /global memory/);
  assert.match(built, /workspace memory/);
});

// Contract: discovery finds MEMORY.md beside a read path like other instruction files.
test("discovery finds MEMORY.md beside a read path", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-nested-memory-"));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "MEMORY.md"), "nested memory");
  writeFileSync(join(dir, "sub", "file.txt"), "file");
  assert.deepEqual(
    discoverInstructionPaths(dir, join(dir, "sub", "file.txt")),
    [join(dir, "sub", "MEMORY.md")],
  );
});

// Contract: discovery outside the workspace is skipped.
test("discovery returns no paths for a target outside the workspace", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-nested-external-"));
  const outside = mkdtempSync(join(tmpdir(), "atom-nested-outside-"));
  writeFileSync(join(outside, "AGENTS.md"), "outside");
  assert.deepEqual(
    discoverInstructionPaths(dir, join(outside, "file.txt")),
    [],
  );
});

// Contract: configured relative, glob, ~, and absolute entries load in list order.
test("configured relative, glob, home, and absolute instruction entries load in order", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-configured-paths-"));
  const home = mkdtempSync(join(tmpdir(), "atom-configured-home-"));
  const absoluteDir = mkdtempSync(join(tmpdir(), "atom-configured-abs-"));
  mkdirSync(join(dir, "nested"));
  mkdirSync(join(dir, "docs", "guidelines"), { recursive: true });
  writeFileSync(join(dir, "nested", "rules.md"), "relative rules");
  writeFileSync(join(dir, "docs", "guidelines", "b.md"), "guideline b");
  writeFileSync(join(dir, "docs", "guidelines", "a.md"), "guideline a");
  writeFileSync(join(home, "personal.md"), "home rules");
  const absolute = join(absoluteDir, "shared.md");
  writeFileSync(absolute, "absolute rules");
  const cm = manager(dir, {
    instructionHomeDir: home,
    instructions: [
      "nested/rules.md",
      "docs/guidelines/*.md",
      "~/personal.md",
      absolute,
    ],
  });

  assert.deepEqual(
    [...cm.getInstructionSources(dir).entries()],
    [
      [join(dir, "nested", "rules.md"), "relative rules"],
      [join(dir, "docs", "guidelines", "a.md"), "guideline a"],
      [join(dir, "docs", "guidelines", "b.md"), "guideline b"],
      [join(home, "personal.md"), "home rules"],
      [absolute, "absolute rules"],
    ],
  );
});

// Contract: a relative entry is searched from the workspace upward to the project root.
test("configured relative instruction entry is found at the project root above the workspace", () => {
  const outer = mkdtempSync(join(tmpdir(), "atom-configured-upward-"));
  const repo = join(outer, "repo");
  const workspace = join(repo, "packages", "app");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(outer, "shared.md"), "outside rules");
  writeFileSync(join(repo, "shared.md"), "project rules");
  const cm = manager(workspace, { instructions: ["shared.md"] });

  assert.deepEqual(
    [...cm.getInstructionSources(workspace).entries()],
    [[join(repo, "shared.md"), "project rules"]],
  );
});

// Regression: a configured alias of AGENTS.md is injected only once, under its real path.
test("a configured symlink to AGENTS.md loads once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-configured-dedupe-"));
  const agents = join(dir, "AGENTS.md");
  writeFileSync(agents, "single copy");
  symlinkSync(agents, join(dir, "alias.md"));
  const cm = manager(dir, { instructions: ["alias.md"] });

  assert.deepEqual(
    [...cm.getInstructionSources(dir).entries()],
    [[realpathSync(agents), "single copy"]],
  );
  const built = text(await cm.build(dir, []));
  assert.equal(built.match(/single copy/g)?.length, 1);
});

// Contract: a missing configured entry is skipped with a warning and does not throw.
test("a missing configured instruction entry is skipped with a warning", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-configured-missing-"));
  const warnings: string[] = [];
  const cm = manager(dir, {
    instructions: ["missing.md"],
    onInstructionWarning: (message) => warnings.push(message),
  });

  assert.doesNotThrow(() => cm.getInstructionTexts(dir));
  assert.deepEqual(cm.getInstructionTexts(dir), []);
  assert.deepEqual(warnings, ["instruction not found: missing.md"]);
});

// Contract: precedence is workspace files, configured files, discovered files, then URLs.
test("instruction precedence is workspace files, configured files, discovered files, then URLs", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-configured-order-"));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "AGENTS.md"), "workspace agents");
  writeFileSync(join(dir, "CLAUDE.md"), "workspace claude");
  writeFileSync(join(dir, "MEMORY.md"), "workspace memory");
  writeFileSync(join(dir, "configured.md"), "configured rules");
  writeFileSync(join(dir, "sub", "AGENTS.md"), "discovered rules");
  const url = "https://example.com/remote.md";
  const cm = manager(dir, {
    instructions: ["configured.md", url],
    instructionUrlContent: new Map([[url, "remote rules"]]),
    instructionHomeDir: dir,
  });
  cm.noteDiscoveredInstructions([join(dir, "sub", "AGENTS.md")]);

  assert.deepEqual(
    [...cm.getInstructionSources(dir).entries()].map(([key]) => key),
    [
      join(dir, "AGENTS.md"),
      join(dir, "CLAUDE.md"),
      join(dir, "MEMORY.md"),
      join(dir, "configured.md"),
      join(dir, "sub", "AGENTS.md"),
      url,
    ],
  );
  assert.deepEqual(cm.getInstructionTexts(dir), [
    `Instructions from: ${join(dir, "AGENTS.md")}\nworkspace agents`,
    `Instructions from: ${join(dir, "CLAUDE.md")}\nworkspace claude`,
    `Instructions from: ${join(dir, "MEMORY.md")}\nworkspace memory`,
    `Instructions from: ${join(dir, "configured.md")}\nconfigured rules`,
    `Instructions from: ${join(dir, "sub", "AGENTS.md")}\ndiscovered rules`,
    `Instructions from: ${url}\nremote rules`,
  ]);
});

// Contract: MEMORY.md stays uncapped while other sources honour maxProjectInstructionBytes.
test("configured instructions are capped while MEMORY.md stays whole", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-configured-cap-"));
  writeFileSync(join(dir, "AGENTS.md"), "A".repeat(50));
  writeFileSync(join(dir, "MEMORY.md"), "M".repeat(50));
  writeFileSync(join(dir, "rules.md"), "R".repeat(50));
  const cm = manager(dir, {
    maxProjectInstructionBytes: 10,
    instructions: ["rules.md"],
  });

  assert.deepEqual(
    [...cm.getInstructionSources(dir).entries()],
    [
      [join(dir, "AGENTS.md"), "A".repeat(10)],
      [join(dir, "MEMORY.md"), "M".repeat(50)],
      [join(dir, "rules.md"), "R".repeat(10)],
    ],
  );
});

// Contract: an empty configured file contributes no source and no message.
test("an empty configured instruction file is ignored", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-configured-empty-"));
  writeFileSync(join(dir, "empty.md"), "");
  const cm = manager(dir, { instructions: ["empty.md"] });

  assert.deepEqual(cm.getInstructionTexts(dir), []);
  assert.deepEqual([...cm.getInstructionSources(dir).entries()], []);
  assert.doesNotMatch(text(await cm.build(dir, [])), /Instructions from:/);
});
