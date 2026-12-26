// Contract: freshness on the context-build path — an edited, newly created,
// or removed instruction file or SKILL.md lands on the next build (skills
// have no reuse window). Pins the ticket-08 regression class: async freshness
// checks serving stale instruction/skill text indefinitely.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../../dist/context/manager.js";
import {
  loadProjectInstructions,
  loadProjectInstructionsAsync,
  statSignature,
  statSignatureAsync,
} from "../../dist/context/instructions.js";
import {
  DefaultSkillRegistry,
  skillCacheSignature,
  skillCacheSignatureAsync,
} from "../../dist/skills/registry.js";

function manager(dir: string): ContextManager {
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
  });
}

function text(messages: any[]): string {
  return messages
    .map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    )
    .join("\n");
}

function touchFuture(path: string): void {
  const future = new Date(Date.now() + 60_000);
  utimesSync(path, future, future);
}

function writeSkill(
  ws: string,
  dirName: string,
  name: string,
  description: string,
): string {
  const dir = join(ws, ".agents", "skills", dirName);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(
    file,
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\nbody\n`,
  );
  return file;
}

test("a changed instruction file appears in the next build", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-fresh-instr-"));
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "guidance version one");
  const cm = manager(dir);
  assert.match(text(await cm.build(dir, [])), /guidance version one/);

  writeFileSync(file, "guidance version two, longer");
  touchFuture(file);
  const built = text(await cm.build(dir, []));
  assert.match(built, /guidance version two/);
  assert.doesNotMatch(built, /guidance version one/);
});

test("a newly created instruction file appears in the next build", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-fresh-instr-new-"));
  const cm = manager(dir);
  assert.doesNotMatch(text(await cm.build(dir, [])), /late guidance/);

  writeFileSync(join(dir, "CLAUDE.md"), "late guidance");
  assert.match(text(await cm.build(dir, [])), /late guidance/);
});

test("getInstructionTextsAsync reflects a change and a discovered path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-fresh-async-instr-"));
  mkdirSync(join(dir, "sub"));
  const nested = join(dir, "sub", "AGENTS.md");
  writeFileSync(nested, "nested one");
  const cm = manager(dir);
  assert.deepEqual(await cm.getInstructionTextsAsync(dir), []);

  cm.noteDiscoveredInstructions([nested]);
  assert.deepEqual(await cm.getInstructionTextsAsync(dir), [
    `Instructions from: ${realpathSync(nested)}\nnested one`,
  ]);

  writeFileSync(nested, "nested two");
  touchFuture(nested);
  assert.deepEqual(await cm.getInstructionTextsAsync(dir), [
    `Instructions from: ${realpathSync(nested)}\nnested two`,
  ]);
});

test("statSignatureAsync matches the sync signature format", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-fresh-sig-"));
  const present = join(dir, "AGENTS.md");
  writeFileSync(present, "x");
  const paths = [present, join(dir, "missing.md")];
  assert.equal(await statSignatureAsync(paths), statSignature(paths));
});

test("loadProjectInstructionsAsync returns the same texts as the sync loader", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-fresh-load-"));
  writeFileSync(join(dir, "AGENTS.md"), "root rules");
  symlinkSync(join(dir, "AGENTS.md"), join(dir, "CLAUDE.md"));
  const sync = loadProjectInstructions(dir, 30000, join(dir, "no-user.md"));
  const asyncTexts = await loadProjectInstructionsAsync(
    dir,
    30000,
    join(dir, "no-user.md"),
  );
  assert.deepEqual(asyncTexts, ["root rules"]);
  assert.deepEqual(asyncTexts, sync);
});

// Contract: MEMORY.md loads whole past the byte cap; AGENTS.md still truncates.
test("MEMORY.md is not truncated at maxProjectInstructionBytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-fresh-memory-"));
  writeFileSync(join(dir, "AGENTS.md"), "a".repeat(100));
  writeFileSync(join(dir, "MEMORY.md"), "m".repeat(100) + "memory-tail");
  const missing = join(dir, "no-user.md");
  const sync = loadProjectInstructions(dir, 10, missing, [], missing);
  assert.deepEqual(sync, ["a".repeat(10), "m".repeat(100) + "memory-tail"]);
  const asyncTexts = await loadProjectInstructionsAsync(
    dir,
    10,
    missing,
    [],
    missing,
  );
  assert.deepEqual(asyncTexts, sync);
});

// Editing an existing SKILL.md lands on the next build; adding/removing a
// skill does too. No freshness window may delay the pickup.
test("a changed skill file appears on the next build", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-fresh-skill-"));
  const file = writeSkill(dir, "alpha", "fresh-alpha", "first description");
  const cm = manager(dir);
  assert.match(text(await cm.build(dir, [])), /fresh-alpha: first description/);

  writeFileSync(
    file,
    "---\nname: fresh-alpha\ndescription: second description, longer\n---\nbody\n",
  );
  touchFuture(file);
  const built = text(await cm.build(dir, []));
  assert.match(built, /fresh-alpha: second description/);
  assert.doesNotMatch(built, /first description/);
});

test("a newly added skill appears and a removed skill disappears next build", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-fresh-skill-add-"));
  const cm = manager(dir);
  assert.doesNotMatch(text(await cm.build(dir, [])), /fresh-beta/);

  const file = writeSkill(dir, "beta", "fresh-beta", "beta desc");
  assert.match(text(await cm.build(dir, [])), /fresh-beta: beta desc/);

  rmSync(file);
  rmSync(join(dir, ".agents", "skills", "beta"), { recursive: true });
  assert.doesNotMatch(text(await cm.build(dir, [])), /fresh-beta/);
});

test("skillCacheSignatureAsync matches sync and changes on mutation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-fresh-skill-sig-"));
  const file = writeSkill(dir, "gamma", "fresh-gamma", "g");
  const before = await skillCacheSignatureAsync(dir);
  assert.equal(before, skillCacheSignature(dir));

  touchFuture(file);
  assert.notEqual(await skillCacheSignatureAsync(dir), before);
});

test("DefaultSkillRegistry.createAsync discovers the same skills as the sync constructor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-fresh-skill-reg-"));
  writeSkill(dir, "delta", "fresh-delta", "delta desc");
  const syncReg = new DefaultSkillRegistry(dir);
  const asyncReg = await DefaultSkillRegistry.createAsync(dir);
  assert.deepEqual(
    asyncReg
      .list()
      .map((s) => s.name)
      .sort(),
    syncReg
      .list()
      .map((s) => s.name)
      .sort(),
  );
  assert.match(asyncReg.indexText(), /fresh-delta: delta desc/);
});
