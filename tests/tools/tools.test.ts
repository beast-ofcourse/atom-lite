import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readTool,
  writeTool,
  editTool,
  bashTool,
} from "../../dist/tools/index.js";
import {
  packageDocsDir,
  packageExamplesDir,
  packageRoot,
} from "../../dist/config/paths.js";

function ctx(workspace: string) {
  return { workspace, signal: new AbortController().signal };
}

test("read returns numbered lines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "a.txt"), "line1\nline2\n");
  const r = await readTool.execute(
    { id: "1", name: "read", arguments: { path: "a.txt" } },
    ctx(dir),
  );
  assert.match(r.content, /1: line1/);
});

test("write and edit preserve an existing file mode and keep the default for new files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-mode-"));
  const secret = join(dir, "secret.txt");
  writeFileSync(secret, "token\n");
  chmodSync(secret, 0o600);
  const written = await writeTool.execute(
    {
      id: "1",
      name: "write",
      arguments: { path: "secret.txt", content: "updated\n" },
    },
    ctx(dir),
  );
  assert.ok(!written.isError, written.content);
  assert.equal(statSync(secret).mode & 0o777, 0o600);

  const edited = await editTool.execute(
    {
      id: "2",
      name: "edit",
      arguments: {
        path: "secret.txt",
        old_string: "updated",
        new_string: "rotated",
      },
    },
    ctx(dir),
  );
  assert.ok(!edited.isError, edited.content);
  assert.equal(statSync(secret).mode & 0o777, 0o600);

  const script = join(dir, "run.sh");
  writeFileSync(script, "#!/bin/sh\necho hi\n");
  chmodSync(script, 0o755);
  const scriptEdit = await editTool.execute(
    {
      id: "3",
      name: "edit",
      arguments: {
        path: "run.sh",
        old_string: "hi",
        new_string: "bye",
      },
    },
    ctx(dir),
  );
  assert.ok(!scriptEdit.isError, scriptEdit.content);
  assert.equal(statSync(script).mode & 0o777, 0o755);

  const fresh = join(dir, "fresh.txt");
  const created = await writeTool.execute(
    {
      id: "4",
      name: "write",
      arguments: { path: "fresh.txt", content: "new\n" },
    },
    ctx(dir),
  );
  assert.ok(!created.isError, created.content);
  assert.equal(statSync(fresh).mode & 0o777, 0o666 & ~process.umask());
});

test("write creates and replaces a file without a hash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const r1 = await writeTool.execute(
    { id: "1", name: "write", arguments: { path: "b.txt", content: "hi" } },
    ctx(dir),
  );
  assert.match(r1.content, /Wrote 2 bytes/);
  const r2 = await writeTool.execute(
    {
      id: "2",
      name: "write",
      arguments: { path: "b.txt", content: "ho" },
    },
    ctx(dir),
  );
  assert.ok(!r2.isError, r2.content);
  assert.match(r2.content, /Wrote 2 bytes to b\.txt\./);
  assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "ho");
});

test("edit exact match and ambiguous handling", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "c.txt"), "foo\nfoo\n");
  const r = await editTool.execute(
    {
      id: "1",
      name: "edit",
      arguments: { path: "c.txt", old_string: "foo", new_string: "bar" },
    },
    ctx(dir),
  );
  assert.equal(r.isError, true);
  assert.match(r.content, /EDIT_AMBIGUOUS_MATCH/);
  writeFileSync(join(dir, "d.txt"), "foo\n");
  const r2 = await editTool.execute(
    {
      id: "2",
      name: "edit",
      arguments: { path: "d.txt", old_string: "foo", new_string: "bar" },
    },
    ctx(dir),
  );
  assert.ok(!r2.isError);
  assert.equal(readFileSync(join(dir, "d.txt"), "utf8"), "bar\n");
});

test("edit not found", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "e.txt"), "hello\n");
  const r = await editTool.execute(
    {
      id: "1",
      name: "edit",
      arguments: { path: "e.txt", old_string: "nope", new_string: "x" },
    },
    ctx(dir),
  );
  assert.equal(r.isError, true);
  assert.match(r.content, /EDIT_NOT_FOUND/);
});

test("edit applies multiple disjoint replacements in one call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "batch.txt"), "OLD_A\nkeep\nOLD_B\n");
  const r = await editTool.execute(
    {
      id: "1",
      name: "edit",
      arguments: {
        path: "batch.txt",
        edits: [
          { old_string: "OLD_A", new_string: "NEW_A" },
          { old_string: "OLD_B", new_string: "NEW_B" },
        ],
      },
    },
    ctx(dir),
  );
  assert.equal(r.isError, undefined);
  assert.match(r.content, /2 edits/);
  assert.equal(
    readFileSync(join(dir, "batch.txt"), "utf8"),
    "NEW_A\nkeep\nNEW_B\n",
  );
});

test("edit rejects overlapping or ambiguous batches without writing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "batch.txt"), "alpha beta\n");
  const overlap = await editTool.execute(
    {
      id: "1",
      name: "edit",
      arguments: {
        path: "batch.txt",
        edits: [
          { old_string: "alpha", new_string: "X" },
          { old_string: "alpha beta", new_string: "Y" },
        ],
      },
    },
    ctx(dir),
  );
  assert.equal(overlap.isError, true);
  assert.match(overlap.content, /EDIT_OVERLAPPING_EDITS/);
  assert.equal(readFileSync(join(dir, "batch.txt"), "utf8"), "alpha beta\n");

  const ambiguous = await editTool.execute(
    {
      id: "2",
      name: "edit",
      arguments: {
        path: "batch.txt",
        edits: [
          { old_string: "alpha", new_string: "X" },
          { old_string: "beta", new_string: "Y" },
          { old_string: "a", new_string: "Z" },
        ],
      },
    },
    ctx(dir),
  );
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content, /EDIT_AMBIGUOUS_MATCH/);
  assert.equal(readFileSync(join(dir, "batch.txt"), "utf8"), "alpha beta\n");
});

test("edit batch supports replaceAll per entry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "batch.txt"), "OLD\nkeep\nOLD\n");
  const r = await editTool.execute(
    {
      id: "1",
      name: "edit",
      arguments: {
        path: "batch.txt",
        edits: [
          { old_string: "OLD", new_string: "NEW", replaceAll: true },
          { old_string: "keep", new_string: "KEEP" },
        ],
      },
    },
    ctx(dir),
  );
  assert.equal(r.isError, undefined);
  assert.equal(
    readFileSync(join(dir, "batch.txt"), "utf8"),
    "NEW\nKEEP\nNEW\n",
  );
});

test("bash runs command and returns output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const r = await bashTool.execute(
    { id: "1", name: "bash", arguments: { command: "echo hello" } },
    ctx(dir),
  );
  assert.match(r.content, /hello/);
  assert.match(r.content, /exit_code: 0/);
});

test("bash warns about shell-based file editing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: "sed -i 's/one/ONE/' a.txt" },
    },
    ctx(dir),
  );
  assert.match(r.content, /cwd:/);
  assert.match(r.content, /shell-based file editing detected/);
});

test("bash warns about Windows shell-based file editing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: "Set-Content -Path a.txt -Value one" },
    },
    ctx(dir),
  );
  assert.match(r.content, /shell-based file editing detected/);
});

test("bash does not flag python heredoc scripts as file editing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: "python3 - <<'PY'\nprint('hello')\nPY" },
    },
    ctx(dir),
  );
  assert.doesNotMatch(r.content, /shell-based file editing detected/);
});

test("path escape rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const r = await readTool.execute(
    { id: "1", name: "read", arguments: { path: "../etc/passwd" } },
    ctx(dir),
  );
  assert.equal(r.isError, true);
  assert.match(r.content, /PATH_OUTSIDE_WORKSPACE/);
});

test("workspace files whose names start with two dots are readable and writable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "..notes.txt"), "hidden by name only\n");
  const r = await readTool.execute(
    { id: "1", name: "read", arguments: { path: "..notes.txt" } },
    ctx(dir),
  );
  assert.ok(!r.isError, r.content);
  assert.match(r.content, /1: hidden by name only/);
  const w = await writeTool.execute(
    {
      id: "2",
      name: "write",
      arguments: { path: "..created.txt", content: "ok" },
    },
    ctx(dir),
  );
  assert.ok(!w.isError, w.content);
  assert.equal(readFileSync(join(dir, "..created.txt"), "utf8"), "ok");
});

test("read allows shipped package docs by absolute path, write stays workspace-only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const docPath = join(packageDocsDir(), "extensions.md");
  const r = await readTool.execute(
    { id: "1", name: "read", arguments: { path: docPath, limit: 5 } },
    ctx(dir),
  );
  assert.ok(!r.isError, r.content);
  assert.match(r.content, /Extensions/);
  const w = await writeTool.execute(
    {
      id: "2",
      name: "write",
      arguments: {
        path: join(packageDocsDir(), "__should_not_exist__.md"),
        content: "x",
      },
    },
    ctx(dir),
  );
  assert.equal(w.isError, true);
  assert.match(w.content, /PATH_OUTSIDE_WORKSPACE/);
});

test("read allows only shipped package docs and examples outside the workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const rootPkg = await readTool.execute(
    {
      id: "1",
      name: "read",
      arguments: { path: join(packageRoot(), "package.json"), limit: 1 },
    },
    ctx(dir),
  );
  assert.equal(rootPkg.isError, true);
  assert.match(rootPkg.content, /PATH_OUTSIDE_WORKSPACE/);
  const examples = await readTool.execute(
    {
      id: "2",
      name: "read",
      arguments: {
        path: join(packageExamplesDir(), "extensions", "hello.ts"),
        limit: 1,
      },
    },
    ctx(dir),
  );
  assert.ok(!examples.isError, examples.content);
});

test("symlink escape rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  writeFileSync(join(outside, "secret.txt"), "secret");
  try {
    symlinkSync(join(outside, "secret.txt"), join(dir, "link.txt"));
  } catch {
    return; // symlinks may be unsupported
  }
  const r = await readTool.execute(
    { id: "1", name: "read", arguments: { path: "link.txt" } },
    ctx(dir),
  );
  assert.equal(r.isError, true);
  assert.match(r.content, /PATH_OUTSIDE_WORKSPACE/);
});

test("read offset/limit slices lines without changing numbering", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "range.txt"), "a\nbb\nccc\n");
  const cases: Array<
    [number | undefined, number | undefined, string, string | null]
  > = [
    [1, 2, "1: a\n2: bb", "Continue reading with offset: 3"],
    [2, 2, "2: bb\n3: ccc", null],
    [3, 5, "3: ccc", null],
    [2, 1, "2: bb", "Continue reading with offset: 3"],
    [9, 1, "3: ccc", null],
  ];
  for (const [offset, limit, expected, cursor] of cases) {
    const r = await readTool.execute(
      {
        id: "1",
        name: "read",
        arguments: { path: "range.txt", offset, limit },
      },
      ctx(dir),
    );
    assert.ok(r.content.includes(expected), `${offset}/${limit}: ${r.content}`);
    if (cursor)
      assert.ok(r.content.includes(cursor), `${offset}/${limit}: ${r.content}`);
    else assert.doesNotMatch(r.content, /Continue reading with offset/);
  }
  const pastEnd = await readTool.execute(
    { id: "1", name: "read", arguments: { path: "range.txt", offset: 9 } },
    ctx(dir),
  );
  assert.match(
    pastEnd.content,
    /offset 9 is past the end; the file has 3 lines/,
  );
});

test("read handles CRLF ranges", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "crlf.txt"), "a\r\nb\r\nc\r\n");
  const r = await readTool.execute(
    {
      id: "1",
      name: "read",
      arguments: { path: "crlf.txt", offset: 2, limit: 1 },
    },
    ctx(dir),
  );
  assert.match(r.content, /2: b/);
  assert.ok(!r.content.includes("\r"), "CR should be stripped");
});

test("bash streams stdout and stderr while running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const chunks: Array<{ stream: string; text: string }> = [];
  const c = {
    ...ctx(dir),
    onToolOutput: (
      _call: unknown,
      stream: "stdout" | "stderr",
      text: string,
    ) => {
      chunks.push({ stream, text });
    },
  };
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: "echo out; echo err >&2" },
    },
    c,
  );
  assert.match(r.content, /out/);
  assert.ok(
    chunks.some((c) => c.stream === "stdout" && c.text.includes("out")),
  );
  assert.ok(
    chunks.some((c) => c.stream === "stderr" && c.text.includes("err")),
  );
});

test("bash coalesces chatty live output without losing any content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const stdoutChunks: string[] = [];
  const c = {
    ...ctx(dir),
    onToolOutput: (
      _call: unknown,
      stream: "stdout" | "stderr",
      text: string,
    ) => {
      if (stream === "stdout") stdoutChunks.push(text);
    },
  };
  // 200 tiny writes in a tight loop: pre-coalescing this produced one TUI
  // event per chunk (hundreds of events in a few ms).
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: {
        command: 'for i in $(seq 1 200); do echo "line-$i"; done',
      },
    },
    c,
  );
  const live = stdoutChunks.join("");
  // Nothing lost: the live stream carries every line the result carries.
  assert.match(live, /line-1\n/);
  assert.match(live, /line-200\n/);
  assert.ok(!live.includes("line-201"));
  // And it was actually coalesced, not one event per line.
  assert.ok(
    stdoutChunks.length < 200,
    `expected coalescing, got ${stdoutChunks.length} chunks`,
  );
  assert.match(r.content, /line-200/);
});

test("bash resolves even when a detached descendant holds the pipes open", async () => {
  if (process.platform === "win32") return; // setsid/POSIX pipes
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const start = Date.now();
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: "setsid sleep 20 & echo launched" },
    },
    ctx(dir),
  );
  const elapsed = Date.now() - start;
  // Without the close-guard the tool would block until the sleeping
  // grandchild (20s) exits, even though the shell finished instantly.
  assert.ok(elapsed < 6000, `took ${elapsed}ms`);
  assert.match(r.content, /launched/);
  assert.match(r.content, /exit_code: 0/);
});

test("bash gives stdin-reading commands EOF instead of hanging", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const start = Date.now();
  const r = await bashTool.execute(
    { id: "1", name: "bash", arguments: { command: "cat" } },
    ctx(dir),
  );
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 6000, `took ${elapsed}ms`);
  assert.match(r.content, /exit_code: 0/);
});

test("bash with an already-aborted turn signal does not start the command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const controller = new AbortController();
  controller.abort();
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: "echo ran > marker.txt" },
    },
    { ...ctx(dir), signal: controller.signal },
  );
  assert.equal(r.isError, true);
  assert.equal(r.content, "USER_CANCELLED");
  assert.equal(existsSync(join(dir, "marker.txt")), false);
});

test("write and edit attach pre-computed diffs to the result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const created = await writeTool.execute(
    {
      id: "1",
      name: "write",
      arguments: { path: "new.txt", content: "one\ntwo\n" },
    },
    ctx(dir),
  );
  assert.deepEqual(created.diff, ["+ one", "+ two"]);

  const edited = await editTool.execute(
    {
      id: "2",
      name: "edit",
      arguments: { path: "new.txt", old_string: "one", new_string: "ONE" },
    },
    ctx(dir),
  );
  assert.ok(edited.diff?.includes("- one"));
  assert.ok(edited.diff?.includes("+ ONE"));
});

test("edit inserts replacement text literally", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "a.txt"), "x $& $1 $$ $' `y`");
  const res = await editTool.execute(
    {
      id: "1",
      name: "edit",
      arguments: {
        path: "a.txt",
        old_string: "x $& $1 $$ $' `y`",
        new_string: "replaced $& $1 $$ $' `y`",
      },
    },
    ctx(dir),
  );
  assert.ok(!res.isError);
  assert.equal(
    readFileSync(join(dir, "a.txt"), "utf8"),
    "replaced $& $1 $$ $' `y`",
  );
});

// A failed edit must return enough to correct itself in one step: an
// ambiguous match names the line numbers, and a miss shows the nearby text.
test("edit failures are actionable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "f.ts"), "const a = 1;\nconst a = 2;\n");
  const ambiguous = await editTool.execute(
    {
      id: "1",
      name: "edit",
      arguments: {
        path: "f.ts",
        old_string: "const a =",
        new_string: "let a =",
      },
    },
    ctx(dir),
  );
  assert.equal(ambiguous.isError, true);
  assert.match(
    ambiguous.content,
    /EDIT_AMBIGUOUS_MATCH: 2 matches at lines 1, 2/,
  );

  const miss = await editTool.execute(
    {
      id: "2",
      name: "edit",
      arguments: {
        path: "f.ts",
        old_string: "const a = 2;\nconst b = 3;",
        new_string: "x",
      },
    },
    ctx(dir),
  );
  assert.equal(miss.isError, true);
  assert.match(miss.content, /EDIT_NOT_FOUND/);
  assert.match(miss.content, /line 2/);
  assert.match(miss.content, /2: const a = 2;/);
});

test("edit replaceAll rewrites every occurrence in one call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  writeFileSync(join(dir, "g.ts"), "foo(1)\nfoo(2)\nfoo(3)\n");
  const r = await editTool.execute(
    {
      id: "1",
      name: "edit",
      arguments: {
        path: "g.ts",
        old_string: "foo(",
        new_string: "bar(",
        replaceAll: true,
      },
    },
    ctx(dir),
  );
  assert.ok(!r.isError, r.content);
  assert.match(r.content, /3 occurrences/);
  assert.equal(
    readFileSync(join(dir, "g.ts"), "utf8"),
    "bar(1)\nbar(2)\nbar(3)\n",
  );
});
