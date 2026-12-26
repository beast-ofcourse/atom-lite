import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { invokeRead as read } from "./read-test-helpers.ts";
import { editTool, writeTool } from "../../dist/tools/index.js";
import { renderAddedLines, renderDiff } from "../../dist/tools/diff.js";

// Contract: a same-size, same-mtime byte change is visible when the changed line is read again.
test("read sees a same-size same-mtime change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "read-mutate-"));
  const path = join(dir, "f.txt");
  writeFileSync(path, "alpha\nbeta\ngamma\n", "utf8");
  const before = await read(dir, { path: "f.txt", offset: 2, limit: 1 });
  assert.match(before.content, /2: beta/);

  const st = readFileSync(path);
  const at = new Date(1700000000000);
  // Change a byte on the returned line, keeping size and timestamps identical.
  writeFileSync(path, "alpha\nbetX\ngamma\n", "utf8");
  utimesSync(path, at, at);
  assert.equal(readFileSync(path).length, st.length);

  const after = await read(dir, { path: "f.txt", offset: 2, limit: 1 });
  assert.match(after.content, /2: betX/);
  assert.ok(!after.content.includes("beta"));
});

// Contract: edit and write need no prior read and no hash argument.
test("edit and write replace files without a hash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-write-no-hash-"));
  const path = join(dir, "f.txt");
  writeFileSync(path, "alpha\nbeta\ngamma\n", "utf8");
  const ctx = { workspace: dir, signal: new AbortController().signal } as any;

  const edit = await editTool.execute(
    {
      id: "1",
      name: "edit",
      arguments: { path: "f.txt", old_string: "beta", new_string: "BETA" },
    },
    ctx,
  );
  assert.ok(!edit.isError, edit.content);
  assert.equal(
    edit.content,
    "Edited f.txt.\nChanged lines (- old, + new):\n- beta\n+ BETA",
  );

  const write = await writeTool.execute(
    {
      id: "1",
      name: "write",
      arguments: { path: "f.txt", content: "gone\n" },
    },
    ctx,
  );
  assert.ok(!write.isError, write.content);
  assert.match(write.content, /^Wrote 5 bytes to f\.txt\.$/);
  assert.equal(readFileSync(path, "utf8"), "gone\n");
});

// Contract: an unchanged reread returns byte-identical output (cache-hit path must match a fresh decode).
test("read returns identical output on an unchanged reread", async () => {
  const dir = mkdtempSync(join(tmpdir(), "read-reread-"));
  writeFileSync(
    join(dir, "f.txt"),
    Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n") + "\n",
  );
  const first = await read(dir, { path: "f.txt", offset: 250, limit: 20 });
  const second = await read(dir, { path: "f.txt", offset: 250, limit: 20 });
  assert.equal(second.content, first.content);
  const tailFirst = await read(dir, { path: "f.txt", offset: 9999 });
  const tailSecond = await read(dir, { path: "f.txt", offset: 9999 });
  assert.equal(tailSecond.content, tailFirst.content);
  assert.match(tailFirst.content, /201: line 201/);
});

// Contract: past-end tails are exact for trailing-newline, unterminated, CRLF, and empty files.
test("read past-end edges stay exact", async () => {
  const dir = mkdtempSync(join(tmpdir(), "read-pastend-"));
  writeFileSync(join(dir, "term.txt"), "a\nb\nc\n");
  const atEnd = await read(dir, { path: "term.txt", offset: 4, limit: 2 });
  assert.match(atEnd.content, /offset 4 is past the end; the file has 3 lines/);
  assert.match(atEnd.content, /2: b\n3: c/);
  assert.doesNotMatch(atEnd.content, /Continue reading with offset/);

  writeFileSync(join(dir, "unterm.txt"), "a\nb\nc");
  const unterm = await read(dir, { path: "unterm.txt", offset: 99 });
  assert.match(unterm.content, /the file has 3 lines/);
  assert.match(unterm.content, /3: c$/);

  writeFileSync(join(dir, "crlf.txt"), "a\r\nb\r\nc\r\n");
  const crlf = await read(dir, { path: "crlf.txt", offset: 99, limit: 1 });
  assert.match(crlf.content, /3: c/);
  assert.ok(!crlf.content.includes("\r"));

  writeFileSync(join(dir, "empty.txt"), "");
  const empty = await read(dir, { path: "empty.txt", offset: 999 });
  assert.match(empty.content, /\(0 lines\)\n\(empty\)/);
  assert.doesNotMatch(empty.content, /past the end/);

  writeFileSync(join(dir, "nl.txt"), "\n");
  const nl = await read(dir, { path: "nl.txt", offset: 5 });
  assert.match(nl.content, /the file has 1 line\)/);
  assert.match(nl.content, /1: $/m);
});

// Contract: CRLF pages strip CR on every line including an unterminated final line.
test("read CRLF page edges strip CR exactly once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "read-crlf-edge-"));
  writeFileSync(join(dir, "f.txt"), "a\r\n\r\nb\r");
  const page = await read(dir, { path: "f.txt", offset: 2, limit: 2 });
  assert.match(page.content, /2: \n3: b$/);
  assert.ok(!page.content.includes("\r"));
  writeFileSync(join(dir, "g.txt"), "x\r\r\ny\n");
  const dbl = await read(dir, { path: "g.txt", limit: 1 });
  assert.match(dbl.content, /1: x\r\n/);
});

// Contract: long-line clamping counts code points, and an over-budget line yields a cursor at itself.
test("read long-line edges clamp by code points and cursor at the line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "read-long-edge-"));
  writeFileSync(join(dir, "exact.txt"), "y".repeat(2000) + "\n");
  const exact = await read(dir, { path: "exact.txt" });
  assert.doesNotMatch(exact.content, /line truncated/);

  writeFileSync(join(dir, "emoji.txt"), "😀".repeat(1500) + "\n");
  const emoji = await read(dir, { path: "emoji.txt" });
  assert.doesNotMatch(emoji.content, /line truncated/);
  assert.ok(emoji.content.includes("😀".repeat(1500)));

  writeFileSync(join(dir, "emoji2.txt"), "😀".repeat(2500) + "\n");
  const clamped = await read(dir, { path: "emoji2.txt" });
  assert.ok(clamped.content.includes("😀".repeat(2000)));
  assert.ok(!clamped.content.includes("😀".repeat(2001)));
  assert.match(clamped.content, /line truncated to 2000 chars/);

  writeFileSync(
    join(dir, "huge-mid.txt"),
    "short\n" + "z".repeat(60000) + "\nafter\n",
  );
  const head = await read(dir, { path: "huge-mid.txt" });
  assert.match(head.content, /1: short/);
  assert.match(head.content, /Continue reading with offset: 2/);
  assert.doesNotMatch(head.content, /3: after/);
  const atHuge = await read(dir, { path: "huge-mid.txt", offset: 2 });
  assert.match(atHuge.content, /no lines fit the output cap/);
  assert.match(atHuge.content, /Continue reading with offset: 2/);
});

// Contract: edit diffs equal the full-text diff for replacements, insertions, and CRLF edits.
test("edit diff matches renderDiff across shapes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "edit-diff-"));
  const ctx = { workspace: dir, signal: new AbortController().signal } as any;
  const cases: Array<[string, string, string]> = [
    ["one\ntwo\nthree\n", "two", "TWO"],
    ["a\nb\nc\nd\n", "b\nc", "X"],
    ["a\nb\nc\n", "b", "x\ny"],
    ["a\nb\nc\n", "b", "b\ninserted"],
    ["b\nc\n", "b", "inserted\nb"],
    ["a\r\nb\r\nc\r\n", "b", "B"],
    ["a\r\nb\r\nc\r\n", "b\r\nc", "X\nY"],
    ["a\nb\n", "b", "b"],
    ["a\nb\nc\n", "b\n", ""],
    ["a\n\n\nb\n", "\n\n", "\n"],
    ["x\nx\na\n", "a", "x"],
    ["a\nb", "b", "B\nz"],
  ];
  let n = 0;
  for (const [content, oldString, newString] of cases) {
    const p = `f${n++}.txt`;
    writeFileSync(join(dir, p), content);
    const r = await editTool.execute(
      {
        id: "1",
        name: "edit",
        arguments: { path: p, old_string: oldString, new_string: newString },
      },
      ctx,
    );
    assert.ok(!r.isError, r.content);
    const idx = content.indexOf(oldString);
    const expected = renderDiff(
      content,
      content.slice(0, idx) + newString + content.slice(idx + oldString.length),
    );
    assert.deepEqual(
      r.diff,
      expected,
      `${JSON.stringify(content)} ${oldString} -> ${newString}`,
    );
  }
});

test("renderDiff caps change regions at 400 lines", () => {
  const oldText = Array.from({ length: 250 }, (_, i) => `old ${i}`).join("\n");
  const newText = Array.from({ length: 250 }, (_, i) => `new ${i}`).join("\n");
  const diff = renderDiff(oldText, newText);
  assert.equal(diff.length, 401);
  assert.equal(diff[0], "- old 0");
  assert.equal(diff[199], "- old 199");
  assert.equal(diff[200], "+ new 0");
  assert.equal(diff[399], "+ new 199");
  assert.equal(diff[400], "... (100 more lines truncated)");
});

// Contract: added-lines diffs are bounded by the same display caps as replacement diffs.
test("write added-lines diff is bounded for large new files", async () => {
  assert.deepEqual(renderAddedLines("one\ntwo\n"), ["+ one", "+ two"]);
  assert.deepEqual(renderAddedLines(""), []);
  assert.deepEqual(renderAddedLines("x".repeat(200001)), [
    "(diff too large to display)",
  ]);
  const exact = renderAddedLines(
    Array.from({ length: 400 }, (_, i) => `L${i}`).join("\n") + "\n",
  );
  assert.equal(exact.length, 400);
  const many = renderAddedLines(
    Array.from({ length: 450 }, (_, i) => `L${i}`).join("\n") + "\n",
  );
  assert.equal(many.length, 401);
  assert.equal(many[0], "+ L0");
  assert.equal(many[399], "+ L399");
  assert.equal(many[400], "... (50 more lines truncated)");

  const dir = mkdtempSync(join(tmpdir(), "write-large-diff-"));
  const r = await writeTool.execute(
    {
      id: "1",
      name: "write",
      arguments: { path: "big.txt", content: "x".repeat(200001) },
    },
    { workspace: dir, signal: new AbortController().signal } as any,
  );
  assert.deepEqual(r.diff, ["(diff too large to display)"]);
});
