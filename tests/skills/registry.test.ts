// Skill discovery: project skills override global on name collision, and the
// cache signature changes when skill files change.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  utimesSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DefaultSkillRegistry,
  skillCacheSignature,
} from "../../dist/skills/registry.js";

function skillDir(ws: string, name: string, description: string): void {
  const dir = join(ws, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\nbody\n`,
  );
}

test("discovers project skills with frontmatter metadata", () => {
  const ws = mkdtempSync(join(tmpdir(), "skills-"));
  skillDir(ws, "my-skill", "does things");
  const reg = new DefaultSkillRegistry(ws);
  const mine = reg.list().filter((s) => s.name === "my-skill");
  assert.equal(mine.length, 1);
  assert.equal(mine[0].scope, "project");
  assert.match(mine[0].description, /does things/);
  // load returns the full file including frontmatter
  const text = reg.load("my-skill");
  assert.ok(text?.includes("body"));
});

test("discovers skills whose SKILL.md uses CRLF line endings", () => {
  const ws = mkdtempSync(join(tmpdir(), "skills-crlf-"));
  const dir = join(ws, ".agents", "skills", "crlf");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    "---\r\nname: crlf\r\ndescription: works on windows\r\n---\r\n\r\n# crlf\r\nbody\r\n",
  );
  const reg = new DefaultSkillRegistry(ws);
  const skill = reg.list().find((s) => s.name === "crlf");
  assert.ok(skill);
  assert.equal(skill.description, "works on windows");
  assert.equal(skill.scope, "project");
});

test("load of an unknown skill returns undefined", () => {
  const ws = mkdtempSync(join(tmpdir(), "skills-"));
  const reg = new DefaultSkillRegistry(ws);
  assert.equal(reg.load("never-existed"), undefined);
});

test("directories without SKILL.md or name are ignored", () => {
  const ws = mkdtempSync(join(tmpdir(), "skills-"));
  skillDir(ws, "good", "ok");
  mkdirSync(join(ws, ".agents", "skills", "noskillfile"), { recursive: true });
  mkdirSync(join(ws, ".agents", "skills", "noname"), { recursive: true });
  writeFileSync(join(ws, ".agents", "skills", "noname", "SKILL.md"), "# x\n");
  const reg = new DefaultSkillRegistry(ws);
  const names = reg.list().map((s) => s.name);
  assert.ok(names.includes("good"));
  assert.ok(!names.includes("noskillfile"));
  assert.ok(!names.includes("noname"));
});

test("indexText lists skills for the system prompt", () => {
  const ws = mkdtempSync(join(tmpdir(), "skills-"));
  skillDir(ws, "alpha", "first");
  const reg = new DefaultSkillRegistry(ws);
  const text = reg.indexText();
  assert.match(text, /Available skills:/);
  assert.match(text, /- alpha: first/);
});

test("skillCacheSignature changes when a project skill file changes", () => {
  const ws = mkdtempSync(join(tmpdir(), "skills-sig-"));
  const before = skillCacheSignature(ws);
  skillDir(ws, "new-skill", "x");
  const after = skillCacheSignature(ws);
  assert.notEqual(before, after);
  // Touch the file's mtime: signature must change so caches invalidate.
  const file = join(ws, ".agents", "skills", "new-skill", "SKILL.md");
  const future = new Date(Date.now() + 5000);
  utimesSync(file, future, future);
  assert.notEqual(after, skillCacheSignature(ws));
});

test("signature is stable for an unchanged workspace", () => {
  const ws = mkdtempSync(join(tmpdir(), "skills-stable-"));
  skillDir(ws, "stable", "y");
  assert.equal(skillCacheSignature(ws), skillCacheSignature(ws));
});

test("missing project skills dir still yields a signature", () => {
  const ws = mkdtempSync(join(tmpdir(), "skills-none-"));
  rmSync(join(ws, ".agents", "skills"), { recursive: true, force: true });
  assert.equal(typeof skillCacheSignature(ws), "string");
});

// A YAML block scalar is a common way to write a multi-line description; the
// line-based parser used to keep only the ">" marker, leaving the skill
// unroutable.
test("block scalar descriptions are folded into one string", () => {
  const ws = mkdtempSync(join(tmpdir(), "skills-block-"));
  const dir = join(ws, ".agents", "skills", "folded");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: folded\ndescription: >\n  First line of meaning.\n  Use when the second line matters.\n---\nbody\n`,
  );
  const reg = new DefaultSkillRegistry(ws);
  const skill = reg.list().find((s) => s.name === "folded");
  assert.equal(
    skill?.description,
    "First line of meaning. Use when the second line matters.",
  );
  assert.match(reg.indexText(ws), /- folded: First line of meaning/);
});

// The index is billed on every request, so a long description is cut at a
// sentence boundary and keeps the trigger sentence when it fits.
test("index caps long descriptions at a sentence boundary", () => {
  const ws = mkdtempSync(join(tmpdir(), "skills-cap-"));
  const long =
    "First sentence explains the job in detail, with a list of files: a.txt, b.txt, and more of them, e.g. this one. " +
    "A middle sentence that is not a trigger and can be dropped without losing the routing signal. " +
    "Use when the user asks for this exact thing.";
  skillDir(ws, "capped", JSON.stringify(long));
  skillDir(ws, "short", "tiny");
  const reg = new DefaultSkillRegistry(ws);
  const index = reg.indexText(ws);
  const line = index.split("\n").find((l) => l.includes("- capped:"))!;
  assert.ok(line.length < long.length + 10, line);
  assert.match(line, /^\- capped: First sentence/);
  assert.match(line, /Use when the user asks for this exact thing\./);
  assert.doesNotMatch(line, /middle sentence/);
});

test("workspace skill paths render relative to the workspace", () => {
  const ws = mkdtempSync(join(tmpdir(), "skills-rel-"));
  skillDir(ws, "here", "ok");
  const reg = new DefaultSkillRegistry(ws);
  assert.match(reg.indexText(ws), /\(\.agents\/skills\/here\/SKILL\.md\)/);
});
