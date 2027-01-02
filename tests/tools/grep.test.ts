// grep tool: matches, modes, and the flags-vs-pattern boundary. Both engines
// (ripgrep when installed, JS fallback otherwise) must satisfy the same
// contract, so assertions avoid depending on which engine ran.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grepTool } from "../../dist/tools/index.js";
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
  return { id: "1", name: "grep", arguments: args };
}

// Contract pins (ticket 05): hidden files and hidden-directory contents are
// searched on both engines (--hidden semantics); dependency/VCS directories
// are not descended unless the glob pattern requires them.
test("hidden file and hidden directory contents are searched", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  mkdirSync(join(ws, ".hdir"), { recursive: true });
  writeFileSync(join(ws, ".hidden.txt"), "needle hidden file\n");
  writeFileSync(join(ws, ".hdir", "inner.txt"), "needle hidden dir\n");
  writeFileSync(join(ws, "visible.txt"), "needle visible\n");
  const r = await grepTool.execute(call({ pattern: "needle" }), ctx(ws));
  assert.match(r.content, /\.hidden\.txt:1:/);
  assert.match(r.content, /\.hdir\/inner\.txt:1:|\.hdir\\inner\.txt:1:/);
  assert.match(r.content, /visible\.txt:1:/);
});

test("dependency and VCS dirs are skipped unless the glob requires them", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  // No .gitignore: without one ripgrep would otherwise descend these dirs.
  for (const p of [
    "visible.txt",
    "node_modules/pkg.txt",
    "dist/out.txt",
    ".git/config.txt",
    ".next/n.txt",
    "a/node_modules/deep.txt",
  ]) {
    mkdirSync(join(ws, p, ".."), { recursive: true });
    writeFileSync(join(ws, p), "needle\n");
  }
  const r = await grepTool.execute(call({ pattern: "needle" }), ctx(ws));
  assert.match(r.content, /visible\.txt:1:/);
  assert.ok(!r.content.includes("node_modules"), r.content);
  assert.ok(!r.content.includes("dist/out.txt"), r.content);
  assert.ok(!r.content.includes(".git/config.txt"), r.content);
  assert.ok(!r.content.includes(".next"), r.content);
  const files = await grepTool.execute(
    call({ pattern: "needle", output_mode: "files_with_matches" }),
    ctx(ws),
  );
  assert.ok(!files.content.includes("node_modules"), files.content);
  const required = await grepTool.execute(
    call({ pattern: "needle", glob: "node_modules/**" }),
    ctx(ws),
  );
  assert.match(required.content, /node_modules\/pkg\.txt:1:/);
});

test("max_results caps content lines but count mode keeps full counts", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  writeFileSync(join(ws, "a.txt"), "hit\nhit\nhit\nhit\nhit\n");
  const capped = await grepTool.execute(
    call({ pattern: "hit", max_results: 2 }),
    ctx(ws),
  );
  assert.equal(capped.content.split("\n").filter(Boolean).length, 2);
  const counts = await grepTool.execute(
    call({ pattern: "hit", output_mode: "count", max_results: 2 }),
    ctx(ws),
  );
  assert.match(counts.content, /a\.txt: 5/);
});

test("content mode returns file:line: text", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  writeFileSync(join(ws, "a.txt"), "alpha\nneedle here\nlast\n");
  writeFileSync(join(ws, "b.txt"), "nothing to see\n");
  const r = await grepTool.execute(call({ pattern: "needle" }), ctx(ws));
  assert.match(r.content, /a\.txt:2:.*needle/);
  assert.ok(!r.content.includes("b.txt"));
});

test("files_with_matches and count modes", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  writeFileSync(join(ws, "a.txt"), "hit\nhit\n");
  writeFileSync(join(ws, "b.txt"), "hit\n");
  const files = await grepTool.execute(
    call({ pattern: "hit", output_mode: "files_with_matches" }),
    ctx(ws),
  );
  assert.match(files.content, /a\.txt/);
  assert.match(files.content, /b\.txt/);
  const counts = await grepTool.execute(
    call({ pattern: "hit", output_mode: "count" }),
    ctx(ws),
  );
  assert.match(counts.content, /a\.txt: 2/);
  assert.match(counts.content, /b\.txt: 1/);
});

test("no matches reports a friendly message", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  writeFileSync(join(ws, "a.txt"), "plain\n");
  const r = await grepTool.execute(call({ pattern: "zzznotfound" }), ctx(ws));
  assert.match(r.content, /no matches/i);
});

test("case insensitive flag widens matches", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  writeFileSync(join(ws, "a.txt"), "HELLO\nhello nothing\n");
  const r = await grepTool.execute(
    call({ pattern: "hello", case_sensitive: false }),
    ctx(ws),
  );
  assert.match(r.content, /1:/);
  assert.match(r.content, /2:/);
});

test("pattern starting with a dash is treated as a pattern, not a flag", async () => {
  // Regression: the pattern was passed without `--`, so "-foo" errored as an
  // unknown rg flag and silently degraded results.
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  writeFileSync(join(ws, "a.txt"), "value -foo end\n");
  const r = await grepTool.execute(call({ pattern: "-foo" }), ctx(ws));
  assert.match(r.content, /a\.txt:1:/);
  assert.ok(!r.isError);
});

test("context lines include neighbours with separator markers", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  writeFileSync(join(ws, "a.txt"), "one\ntwo\nthree\nneedle\nfive\nsix\n");
  const r = await grepTool.execute(
    call({ pattern: "needle", context: 1 }),
    ctx(ws),
  );
  assert.match(r.content, /a\.txt:4:/);
  assert.match(r.content, /(a\.txt-3-|a\.txt-5-)/);
});

test("workspace violation and missing path are explicit errors", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  const outside = await grepTool.execute(
    call({ pattern: "x", path: "../elsewhere" }),
    ctx(ws),
  );
  assert.equal(outside.content, "PATH_OUTSIDE_WORKSPACE");
  assert.equal(outside.isError, true);
  const missing = await grepTool.execute(
    call({ pattern: "x", path: "does/not/exist" }),
    ctx(ws),
  );
  assert.equal(missing.content, "PATH_NOT_FOUND");
  assert.equal(missing.isError, true);
});

test("shipped package docs are searchable by absolute path", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  const r = await grepTool.execute(
    call({ pattern: "can create extensions", path: packageDocsDir() }),
    ctx(ws),
  );
  assert.ok(!r.isError, r.content);
  assert.match(r.content, /extensions\.md:\d+:/);
});

test("only shipped package docs and examples are searchable outside the workspace", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  const denied = await grepTool.execute(
    call({ pattern: "atom-lite", path: join(packageRoot(), "package.json") }),
    ctx(ws),
  );
  assert.equal(denied.content, "PATH_OUTSIDE_WORKSPACE");
  assert.equal(denied.isError, true);
  const examples = await grepTool.execute(
    call({ pattern: "export", path: packageExamplesDir() }),
    ctx(ws),
  );
  assert.ok(!examples.isError, examples.content);
});

test("invalid regex reports INVALID_REGEX", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  writeFileSync(join(ws, "a.txt"), "x\n");
  const r = await grepTool.execute(call({ pattern: "(unbalanced" }), ctx(ws));
  assert.match(r.content, /INVALID_REGEX|no matches/i);
  // An invalid regex is a tool argument error either way; the JS engine
  // classifies it explicitly.
});

test("glob filter narrows the search", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  mkdirSync(join(ws, "sub"), { recursive: true });
  writeFileSync(join(ws, "a.txt"), "needle\n");
  writeFileSync(join(ws, "a.log"), "needle\n");
  const r = await grepTool.execute(
    call({ pattern: "needle", glob: "*.log" }),
    ctx(ws),
  );
  assert.match(r.content, /a\.log/);
  assert.ok(!r.content.includes("a.txt"));
});

// The JS fallback must keep walk order (and stay deterministic) when it
// scans files concurrently, and must skip dependency dirs like the walk does.
test("JS fallback is deterministic and skips dependency dirs", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  for (let i = 0; i < 16; i++) {
    mkdirSync(join(ws, `d${i}`), { recursive: true });
    writeFileSync(join(ws, `d${i}`, "f.txt"), "needle\nneedle\n");
  }
  mkdirSync(join(ws, "node_modules"), { recursive: true });
  writeFileSync(join(ws, "node_modules", "pkg.txt"), "needle\n");
  const emptyBin = mkdtempSync(join(tmpdir(), "grep-no-rg-"));
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = emptyBin;
    const args = { pattern: "needle", output_mode: "files_with_matches" };
    const first = await grepTool.execute(call(args), ctx(ws));
    const second = await grepTool.execute(call(args), ctx(ws));
    assert.equal(first.content, second.content);
    assert.ok(!first.content.includes("node_modules"), first.content);
    for (let i = 0; i < 16; i++)
      assert.match(first.content, new RegExp(`d${i}`));
    const counts = await grepTool.execute(
      call({ pattern: "needle", output_mode: "count" }),
      ctx(ws),
    );
    assert.match(counts.content, /: 2/);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

// Regression: fs.glob's AsyncIterable form lives on node:fs/promises. Calling
// the callback-based fs variant threw, so the JS fallback silently ignored
// `glob` on hosts without ripgrep (CI) and reported non-matching files.
test("glob filter narrows when ripgrep is unavailable", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  mkdirSync(join(ws, "sub"), { recursive: true });
  writeFileSync(join(ws, "a.txt"), "needle\n");
  writeFileSync(join(ws, "a.log"), "needle\n");
  const emptyBin = mkdtempSync(join(tmpdir(), "grep-no-rg-"));
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = emptyBin;
    const r = await grepTool.execute(
      call({ pattern: "needle", glob: "*.log" }),
      ctx(ws),
    );
    assert.match(r.content, /a\.log/);
    assert.ok(!r.content.includes("a.txt"));
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

// Adjacent matches inside one file share context lines; the fallback must not
// print the same line twice (that doubled the tokens the model read).
test("JS fallback emits each context line once for adjacent matches", async () => {
  const ws = mkdtempSync(join(tmpdir(), "grep-"));
  writeFileSync(
    join(ws, "a.txt"),
    ["l1", "needle one", "needle two", "l4", "l5"].join("\n") + "\n",
  );
  const emptyBin = mkdtempSync(join(tmpdir(), "grep-no-rg-"));
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = emptyBin;
    const r = await grepTool.execute(
      call({ pattern: "needle", context: 1 }),
      ctx(ws),
    );
    const lines = r.content.split("\n");
    assert.equal(lines.length, new Set(lines).size, r.content);
    assert.equal(lines.length, 4);
    assert.match(r.content, /a\.txt:2: needle one/);
    assert.match(r.content, /a\.txt:3: needle two/);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test("JS fallback stays inside the workspace for escaping globs and symlinks", async () => {
  const outer = mkdtempSync(join(tmpdir(), "grep-outer-"));
  const ws = join(outer, "ws");
  mkdirSync(ws);
  writeFileSync(join(outer, "outside.txt"), "needle outside\n");
  writeFileSync(join(ws, "inside.txt"), "needle inside\n");
  symlinkSync(join(outer, "outside.txt"), join(ws, "leak.txt"));
  const emptyBin = mkdtempSync(join(tmpdir(), "grep-no-rg-"));
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = emptyBin;
    const escaped = await grepTool.execute(
      call({ pattern: "needle", glob: "../outside.txt" }),
      ctx(ws),
    );
    assert.ok(!escaped.content.includes("needle"), escaped.content);

    const globbed = await grepTool.execute(
      call({ pattern: "needle", glob: "*.txt" }),
      ctx(ws),
    );
    assert.match(globbed.content, /inside\.txt:1: needle inside/);
    assert.ok(!globbed.content.includes("needle outside"), globbed.content);
    assert.ok(!globbed.content.includes("leak.txt"), globbed.content);

    const symlinkPath = await grepTool.execute(
      call({ pattern: "needle", path: "leak.txt" }),
      ctx(ws),
    );
    assert.equal(symlinkPath.content, "PATH_OUTSIDE_WORKSPACE");
    assert.equal(symlinkPath.isError, true);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});
