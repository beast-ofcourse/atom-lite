import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editTool } from "../../dist/tools/index.js";
import { renderDiff } from "../../dist/tools/diff.js";
import {
  matchAndReplace,
  normalizeForMatch,
} from "../../dist/tools/edit-match.js";

function ctx(workspace: string) {
  return { workspace, signal: new AbortController().signal } as any;
}

function edit(
  dir: string,
  path: string,
  old_string: string,
  new_string: string,
  replaceAll?: boolean,
) {
  return editTool.execute(
    {
      id: "1",
      name: "edit",
      arguments: { path, old_string, new_string, replaceAll },
    },
    ctx(dir),
  );
}

test("normalizeForMatch maps typography and line endings", () => {
  const input =
    "\u2018x\u2019 \u201Cy\u201D \u2013 \u2212\u00A0\u2009\u2003\u3000end\r\nnext\r";
  assert.equal(
    normalizeForMatch(input),
    "'x' \"y\" - -" + " ".repeat(4) + "end\nnext",
  );
});

test("CRLF file matches LF old_string and keeps CRLF", () => {
  const source = "a\r\nb\r\nc\r\n";
  const result = matchAndReplace(source, "b\nc", "X\nY");
  assert.equal(result.tier, 2);
  assert.equal(result.matches.length, 1);
  const [match] = result.matches;
  assert.equal(source.slice(match.start, match.end), "b\r\nc");
  assert.equal(result.apply(), "a\r\nX\r\nY\r\n");
  assert.equal(result.text, "a\r\nX\r\nY\r\n");
});

test("LF file matches CRLF old_string and new_string", () => {
  const source = "a\nb\nc\n";
  const result = matchAndReplace(source, "b\r\nc", "X\r\nY");
  assert.equal(result.tier, 2);
  assert.equal(result.apply(), "a\nX\nY\n");
});

test("curly quotes, dashes, and special spaces match", () => {
  const quotes = matchAndReplace(
    "say \u201Chi\u201D\n",
    'say "hi"',
    'say "bye"',
  );
  assert.equal(quotes.tier, 2);
  assert.equal(quotes.apply(), 'say "bye"\n');

  const dash = matchAndReplace("a\u2014b\n", "a-b", "a/b");
  assert.equal(dash.tier, 2);
  assert.equal(dash.apply(), "a/b\n");

  for (const space of ["\u00A0", "\u2009", "\u2002", "\u2003", "\u3000"]) {
    const r = matchAndReplace(`a${space}b\n`, "a b", "a b");
    assert.equal(r.tier, 2, JSON.stringify(space));
    assert.equal(r.apply(), "a b\n");
  }
});

test("exact tier wins over normalized matches", () => {
  const source = 'say "hi"\nsay \u201Chi\u201D\n';
  const result = matchAndReplace(source, 'say "hi"', "x");
  assert.equal(result.tier, 1);
  assert.equal(result.matches.length, 1);
  assert.equal(
    source.slice(result.matches[0].start, result.matches[0].end),
    'say "hi"',
  );
});

test("line-wise tier ignores trailing whitespace", () => {
  const source = "foo   \nbar\t\nbaz\n";
  const result = matchAndReplace(source, "foo\nbar", "X\nY");
  assert.equal(result.tier, 3);
  assert.equal(
    source.slice(result.matches[0].start, result.matches[0].end),
    "foo   \nbar\t",
  );
  assert.equal(result.apply(), "X\nY\nbaz\n");

  const reverse = matchAndReplace("foo\nbar\n", "foo  \nbar ", "X\nY");
  assert.equal(reverse.tier, 3);
  assert.equal(reverse.apply(), "X\nY\n");
});

test("line-wise tier requires the requested trailing newline", () => {
  const missing = matchAndReplace("a\nb", "b\n", "B\n");
  assert.equal(missing.tier, null);
  assert.deepEqual(missing.matches, []);

  const present = matchAndReplace("a\nb \n", "b\n", "B\n");
  assert.equal(present.tier, 3);
  assert.equal(present.apply(), "a\nB\n");
});

test("mixed endings keep untouched and unchanged lines byte-identical", () => {
  const source = "a\r\nb\nc\r\nd\n";
  const result = matchAndReplace(source, "a\nb\nc", "a\nB\nc");
  assert.equal(result.tier, 2);
  const out = result.apply();
  assert.equal(out, "a\r\nB\r\nc\r\nd\n");
  assert.ok(out.startsWith("a\r\n"));
  assert.ok(out.endsWith("c\r\nd\n"));
});

test("mixed endings keep unchanged middle lines aligned by LCS", () => {
  const source = "a\r\nb\nc\r\n";
  const result = matchAndReplace(source, "a\nb\nc", "x\nb\ny");
  assert.equal(result.tier, 2);
  assert.equal(result.apply(), "x\r\nb\ny\r\n");
});

test("ambiguous normalized matches are reported, not guessed", async () => {
  const source = "\u201Cx\u201D\n\u201Cx\u201D\n";
  const result = matchAndReplace(source, '"x"', "y");
  assert.equal(result.tier, 2);
  assert.equal(result.matches.length, 2);

  const dir = mkdtempSync(join(tmpdir(), "edit-norm-ambig-"));
  writeFileSync(join(dir, "f.txt"), source);
  const r = await edit(dir, "f.txt", '"x"', "y");
  assert.equal(r.isError, true);
  assert.match(r.content, /EDIT_AMBIGUOUS_MATCH: 2 matches at lines 1, 2/);
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), source);

  const all = await edit(dir, "f.txt", '"x"', "y", true);
  assert.ok(!all.isError, all.content);
  assert.equal(
    all.content,
    "Edited f.txt, 2 occurrences.\nChanged lines (- old, + new):\n- \u201Cx\u201D\n- \u201Cx\u201D\n+ y\n+ y",
  );
  assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), "y\ny\n");
});

test("edit preserves CRLF and untouched bytes on disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-norm-crlf-"));
  writeFileSync(join(dir, "f.txt"), "keep\r\nchange\r\nkeep2\r\n");
  const r = await edit(dir, "f.txt", "change", "CHANGED\nline2");
  assert.ok(!r.isError, r.content);
  assert.equal(
    r.content,
    "Edited f.txt.\nChanged lines (- old, + new):\n- change\n+ CHANGED\n+ line2",
  );
  assert.equal(
    readFileSync(join(dir, "f.txt"), "utf8"),
    "keep\r\nCHANGED\r\nline2\r\nkeep2\r\n",
  );

  writeFileSync(join(dir, "g.txt"), "a\r\nb\r\nc\r\n");
  const fuzzy = await edit(dir, "g.txt", "b\nc", "X\nY");
  assert.ok(!fuzzy.isError, fuzzy.content);
  assert.equal(readFileSync(join(dir, "g.txt"), "utf8"), "a\r\nX\r\nY\r\n");
  assert.equal((fuzzy.details as { matchTier: number }).matchTier, 2);
});

test("not-found hint fires only for a long already-present new_string", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-norm-hint-"));
  const present = "const x = computeSomethingImportant(value);\n";
  writeFileSync(join(dir, "f.ts"), present);
  const r = await edit(
    dir,
    "f.ts",
    "const x = 1;",
    "const x = computeSomethingImportant(value);",
  );
  assert.equal(r.isError, true);
  assert.match(r.content, /EDIT_NOT_FOUND/);
  assert.match(
    r.content,
    /new_string is already in the file, so this edit may already be applied\./,
  );
  assert.equal(readFileSync(join(dir, "f.ts"), "utf8"), present);

  writeFileSync(join(dir, "g.txt"), "hello\n");
  const short = await edit(dir, "g.txt", "nope", "hello");
  assert.equal(short.isError, true);
  assert.match(short.content, /EDIT_NOT_FOUND/);
  assert.doesNotMatch(short.content, /already in the file/);
});

test("edit result shows a bounded diff and points to the file when cut", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-norm-snippet-"));
  const oldLine = "a".repeat(5000);
  const newLine = "b".repeat(5000);
  writeFileSync(join(dir, "f.txt"), `before\n${oldLine}\nafter\n`);
  const r = await edit(dir, "f.txt", oldLine, newLine);
  assert.ok(!r.isError, r.content);
  assert.match(
    r.content,
    /^Edited f\.txt\.\nChanged lines \(- old, \+ new\):\n- a+/,
  );
  assert.match(r.content, /\[\.\.\. diff cut; read f\.txt to see the rest\]/);
  assert.ok(r.content.length < 3_500, `content length ${r.content.length}`);
  assert.ok((r.diff?.join("\n").length ?? 0) > 3_000);
  assert.ok(r.diff?.includes(`+ ${newLine}`));
});

test("exact match diff is unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-norm-exact-"));
  const content = "a\r\nb\r\nc\r\n";
  writeFileSync(join(dir, "f.txt"), content);
  const r = await edit(dir, "f.txt", "b", "B");
  assert.ok(!r.isError, r.content);
  assert.equal(r.details, undefined);
  const idx = content.indexOf("b");
  assert.deepEqual(
    r.diff,
    renderDiff(content, content.slice(0, idx) + "B" + content.slice(idx + 1)),
  );
});
