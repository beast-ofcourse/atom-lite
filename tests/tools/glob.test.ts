// glob tool: pattern matching, workspace guards, caps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globTool } from "../../dist/tools/index.js";
import {
  packageDocsDir,
  packageExamplesDir,
  packageRoot,
} from "../../dist/config/paths.js";
import type { ToolContext } from "../../dist/tools/types.js";

function ctx(workspace: string): ToolContext {
  return { workspace, signal: new AbortController().signal };
}

function call(args: Record<string, unknown>) {
  return { id: "1", name: "glob", arguments: args };
}

// Contract pins (ticket 05): hidden files match when the pattern names them;
// dependency dirs are pruned unless the pattern requires them.
test("hidden file matches an explicit hidden pattern", async () => {
  const ws = mkdtempSync(join(tmpdir(), "glob-"));
  writeFileSync(join(ws, ".hidden.txt"), "");
  writeFileSync(join(ws, "visible.txt"), "");
  for (const pattern of [".hidden.txt", ".*.txt"]) {
    const r = await globTool.execute(call({ pattern }), ctx(ws));
    assert.equal(r.content.trim(), ".hidden.txt", pattern);
  }
});

test("dependency dirs are pruned unless the pattern requires them", async () => {
  const ws = mkdtempSync(join(tmpdir(), "glob-"));
  for (const p of ["visible.txt", "node_modules/pkg.txt", "dist/out.txt"]) {
    mkdirSync(join(ws, p, ".."), { recursive: true });
    writeFileSync(join(ws, p), "");
  }
  const broad = await globTool.execute(call({ pattern: "**/*.txt" }), ctx(ws));
  assert.match(broad.content, /visible\.txt/);
  assert.ok(!broad.content.includes("node_modules"), broad.content);
  assert.ok(!broad.content.includes("dist/out.txt"), broad.content);
  const required = await globTool.execute(
    call({ pattern: "node_modules/**/*.txt" }),
    ctx(ws),
  );
  assert.match(required.content, /node_modules\/pkg\.txt/);
});

test("without ripgrep, dependency dirs are pruned the same way", async () => {
  const ws = mkdtempSync(join(tmpdir(), "glob-"));
  for (const p of ["visible.txt", "node_modules/pkg.txt", "dist/out.txt"]) {
    mkdirSync(join(ws, p, ".."), { recursive: true });
    writeFileSync(join(ws, p), "");
  }
  const emptyBin = mkdtempSync(join(tmpdir(), "glob-no-rg-"));
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = emptyBin;
    const broad = await globTool.execute(
      call({ pattern: "**/*.txt" }),
      ctx(ws),
    );
    assert.match(broad.content, /visible\.txt/);
    assert.ok(!broad.content.includes("node_modules"), broad.content);
    assert.ok(!broad.content.includes("dist/out.txt"), broad.content);
    const required = await globTool.execute(
      call({ pattern: "node_modules/**/*.txt" }),
      ctx(ws),
    );
    assert.match(required.content, /node_modules\/pkg\.txt/);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test("matches files by pattern, relative to workspace", async () => {
  const ws = mkdtempSync(join(tmpdir(), "glob-"));
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "a.ts"), "");
  writeFileSync(join(ws, "b.md"), "");
  const r = await globTool.execute(call({ pattern: "**/*.ts" }), ctx(ws));
  assert.match(r.content, /src\/a\.ts|src\\a\.ts/);
  assert.ok(!r.content.includes("b.md"));
});

test("no matches reports (no matches)", async () => {
  const ws = mkdtempSync(join(tmpdir(), "glob-"));
  const r = await globTool.execute(call({ pattern: "*.zzz" }), ctx(ws));
  assert.match(r.content, /no matches/i);
});

test("max_results caps the output", async () => {
  const ws = mkdtempSync(join(tmpdir(), "glob-"));
  for (let i = 0; i < 5; i++) writeFileSync(join(ws, `f${i}.txt`), "");
  const r = await globTool.execute(
    call({ pattern: "*.txt", max_results: 2 }),
    ctx(ws),
  );
  assert.equal(r.content.split("\n").filter((l) => l.trim()).length, 2);
});

test("defaults to 100 results and caps larger max_results", async () => {
  const ws = mkdtempSync(join(tmpdir(), "glob-"));
  for (let i = 0; i < 105; i++) {
    writeFileSync(join(ws, `f${String(i).padStart(3, "0")}.txt`), "");
  }
  const defaulted = await globTool.execute(call({ pattern: "*.txt" }), ctx(ws));
  assert.equal(defaulted.content.split("\n").length, 100);
  const capped = await globTool.execute(
    call({ pattern: "*.txt", max_results: 105 }),
    ctx(ws),
  );
  assert.equal(capped.content.split("\n").length, 100);
});

test("path scope and guards", async () => {
  const ws = mkdtempSync(join(tmpdir(), "glob-"));
  mkdirSync(join(ws, "sub"), { recursive: true });
  writeFileSync(join(ws, "sub", "s.txt"), "");
  const scoped = await globTool.execute(
    call({ pattern: "*.txt", path: "sub" }),
    ctx(ws),
  );
  assert.match(scoped.content, /s\.txt/);
  const outside = await globTool.execute(
    call({ pattern: "*.txt", path: ".." }),
    ctx(ws),
  );
  assert.equal(outside.content, "PATH_OUTSIDE_WORKSPACE");
  const missing = await globTool.execute(
    call({ pattern: "*.txt", path: "gone" }),
    ctx(ws),
  );
  assert.equal(missing.content, "PATH_NOT_FOUND");
});

test("package docs and examples are globbable by absolute path", async () => {
  const ws = mkdtempSync(join(tmpdir(), "glob-"));
  const docs = await globTool.execute(
    call({ pattern: "*.md", path: packageDocsDir() }),
    ctx(ws),
  );
  assert.ok(!docs.isError, docs.content);
  assert.match(docs.content, /extensions\.md/);
  const examples = await globTool.execute(
    call({ pattern: "*.ts", path: join(packageExamplesDir(), "extensions") }),
    ctx(ws),
  );
  assert.ok(!examples.isError, examples.content);
  assert.match(examples.content, /hello\.ts/);
});

test("only package docs and examples are globbable outside the workspace", async () => {
  const ws = mkdtempSync(join(tmpdir(), "glob-"));
  const denied = await globTool.execute(
    call({ pattern: "package.json", path: packageRoot() }),
    ctx(ws),
  );
  assert.equal(denied.content, "PATH_OUTSIDE_WORKSPACE");
  assert.equal(denied.isError, true);
});

test("without ripgrep, glob stays inside the workspace for escaping patterns and symlinks", async () => {
  const outer = mkdtempSync(join(tmpdir(), "glob-outer-"));
  const ws = join(outer, "ws");
  mkdirSync(ws);
  writeFileSync(join(outer, "outside.txt"), "");
  writeFileSync(join(ws, "inside.txt"), "");
  symlinkSync(join(outer, "outside.txt"), join(ws, "leak.txt"));
  const emptyBin = mkdtempSync(join(tmpdir(), "glob-no-rg-"));
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = emptyBin;
    for (const pattern of ["../outside.txt", join(outer, "outside.txt")]) {
      const escaped = await globTool.execute(call({ pattern }), ctx(ws));
      assert.ok(!escaped.content.includes("outside.txt"), escaped.content);
      assert.ok(!escaped.content.includes("leak.txt"), escaped.content);
      assert.match(escaped.content, /no matches/i);
    }
    const listed = await globTool.execute(call({ pattern: "*.txt" }), ctx(ws));
    assert.match(listed.content, /inside\.txt/);
    assert.ok(!listed.content.includes("outside.txt"), listed.content);
    assert.ok(!listed.content.includes("leak.txt"), listed.content);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});
