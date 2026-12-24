// Contract: write/edit compute the final post-format diff and stream it in
// bounded chunks before returning the same diff in the tool result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editTool } from "../../dist/tools/edit.js";
import { writeTool } from "../../dist/tools/write.js";

test("write streams the final diff in multiple ordered chunks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-diff-stream-"));
  const content =
    Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") + "\n";
  const chunks: string[][] = [];
  const result = await writeTool.execute(
    {
      id: "w1",
      name: "write",
      arguments: { path: "new.txt", content },
    },
    {
      workspace: dir,
      signal: new AbortController().signal,
      onToolDiff: (_call, lines) => chunks.push([...lines]),
    },
  );
  assert.ok(!result.isError, result.content);
  assert.ok(chunks.length > 1, `expected multiple chunks: ${chunks.length}`);
  assert.deepEqual(chunks.flat(), result.diff);
  assert.equal(
    chunks.reduce((n, chunk) => n + chunk.length, 0),
    40,
  );
});

test("edit streams the final diff in multiple ordered chunks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-diff-stream-edit-"));
  const original =
    Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n";
  writeFileSync(join(dir, "a.txt"), original);
  const chunks: string[][] = [];
  const result = await editTool.execute(
    {
      id: "e1",
      name: "edit",
      arguments: {
        path: "a.txt",
        old_string: "line 10",
        new_string: "line 10\nline 10a\nline 10b",
      },
    },
    {
      workspace: dir,
      signal: new AbortController().signal,
      onToolDiff: (_call, lines) => chunks.push([...lines]),
    },
  );
  assert.ok(!result.isError, result.content);
  assert.ok(chunks.length > 1, `expected multiple chunks: ${chunks.length}`);
  assert.deepEqual(chunks.flat(), result.diff);
  assert.ok(result.diff!.length > 1);
});

test("no streaming callback leaves write fast and unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-diff-no-stream-"));
  const result = await writeTool.execute(
    {
      id: "w2",
      name: "write",
      arguments: { path: "new.txt", content: "hello\n" },
    },
    {
      workspace: dir,
      signal: new AbortController().signal,
    },
  );
  assert.deepEqual(result.diff, ["+ hello"]);
});
