import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeTool, editTool } from "../../dist/tools/index.js";
import {
  clearFormatterCache,
  formatFile,
  formatFileDetailed,
  mergeFormatterConfig,
  resolveFormatters,
} from "../../dist/tools/formatter.js";
import type { FormatterConfig } from "../../dist/config/schema.js";

function ctx(workspace: string, formatter?: FormatterConfig) {
  return { workspace, signal: new AbortController().signal, formatter };
}

const MARKER_SCRIPT = `
const fs = require("node:fs");
const f = process.argv[2];
let s = fs.readFileSync(f, "utf8").toUpperCase();
if (process.env.FMT_MARKER) s += process.env.FMT_MARKER + "\\n";
fs.writeFileSync(f, s);
`;

const FAIL_SCRIPT = `process.exit(1);\n`;

function markerConfig(dir: string): FormatterConfig {
  const script = join(dir, "fmt.cjs");
  writeFileSync(script, MARKER_SCRIPT);
  return {
    marker: {
      command: [process.execPath, script, "$FILE"],
      extensions: [".txt"],
      environment: { FMT_MARKER: "FORMATTED" },
    },
  };
}

function fakePrettier(dir: string): string {
  const script = join(dir, "prettier");
  writeFileSync(
    script,
    `#!/usr/bin/env node\nconst fs=require("node:fs");const f=process.argv[process.argv.length-1];fs.appendFileSync(f,"// prettier\\n");\n`,
  );
  chmodSync(script, 0o755);
  return script;
}

test("formatter off by default leaves write and edit byte-identical", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const w = await writeTool.execute(
    { id: "1", name: "write", arguments: { path: "a.txt", content: "hi\n" } },
    ctx(dir),
  );
  assert.equal(w.content, "Wrote 3 bytes to a.txt.");
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "hi\n");
  const w2 = await writeTool.execute(
    { id: "2", name: "write", arguments: { path: "b.txt", content: "hi\n" } },
    ctx(dir, false),
  );
  assert.equal(w2.content, "Wrote 3 bytes to b.txt.");
  const e = await editTool.execute(
    {
      id: "3",
      name: "edit",
      arguments: { path: "a.txt", old_string: "hi", new_string: "ho" },
    },
    ctx(dir),
  );
  assert.equal(
    e.content,
    "Edited a.txt.\nChanged lines (- old, + new):\n- hi\n+ ho",
  );
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "ho\n");
});

test("custom formatter runs after write and edit and results reflect it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const config = markerConfig(dir);
  const w = await writeTool.execute(
    { id: "1", name: "write", arguments: { path: "a.txt", content: "hi\n" } },
    ctx(dir, config),
  );
  const expected = "HI\nFORMATTED\n";
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), expected);
  assert.equal(
    w.content,
    `Wrote ${expected.length} bytes to a.txt. Formatted with marker.`,
  );
  assert.ok((w.diff ?? []).join("\n").includes("HI"));

  const e = await editTool.execute(
    {
      id: "2",
      name: "edit",
      arguments: { path: "a.txt", old_string: "HI", new_string: "bye" },
    },
    ctx(dir, config),
  );
  assert.equal(
    readFileSync(join(dir, "a.txt"), "utf8"),
    "BYE\nFORMATTED\nFORMATTED\n",
  );
  assert.ok(e.content.startsWith("Edited a.txt."));
  assert.ok(e.content.includes("Formatted with marker."));
  assert.ok((e.diff ?? []).join("\n").includes("BYE"));
});

test("failing formatter never fails write or edit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const script = join(dir, "fail.cjs");
  writeFileSync(script, FAIL_SCRIPT);
  const config: FormatterConfig = {
    broken: {
      command: [process.execPath, script, "$FILE"],
      extensions: [".txt"],
    },
  };
  const warnings: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    warnings.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const w = await writeTool.execute(
      { id: "1", name: "write", arguments: { path: "a.txt", content: "hi\n" } },
      ctx(dir, config),
    );
    assert.ok(!w.isError, w.content);
    assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "hi\n");
    assert.ok(w.content.startsWith("Wrote 3 bytes to a.txt."));
    assert.match(w.content, /Formatter broken failed/);
    const e = await editTool.execute(
      {
        id: "2",
        name: "edit",
        arguments: { path: "a.txt", old_string: "hi", new_string: "ho" },
      },
      ctx(dir, config),
    );
    assert.ok(!e.isError, e.content);
    assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "ho\n");
    assert.ok(e.content.startsWith("Edited a.txt."));
    assert.match(e.content, /Formatter broken failed/);
  } finally {
    process.stderr.write = origWrite;
  }
  assert.ok(
    warnings.some((text) => text.includes('formatter "broken" failed')),
  );
});

test("non-matching extension is untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const config = markerConfig(dir) as Record<string, unknown>;
  config.prettier = { disabled: true };
  const w = await writeTool.execute(
    { id: "1", name: "write", arguments: { path: "a.md", content: "hi\n" } },
    ctx(dir, config as FormatterConfig),
  );
  assert.equal(w.content, "Wrote 3 bytes to a.md.");
  assert.equal(readFileSync(join(dir, "a.md"), "utf8"), "hi\n");
});

test("files outside the workspace are not formatted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  const config = markerConfig(dir);
  const target = join(outside, "a.txt");
  writeFileSync(target, "hi\n");
  const result = await formatFile(target, { workspace: dir, config });
  assert.equal(result, false);
  assert.equal(readFileSync(target, "utf8"), "hi\n");
});

test("resolution: true lists built-ins in order, object disables and appends customs", () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const names = resolveFormatters(true, dir).map((f) => f.name);
  assert.equal(names.length, 26);
  assert.equal(names[0], "gofmt");
  assert.equal(names[names.length - 1], "dfmt");
  assert.ok(names.indexOf("prettier") < names.indexOf("ruff"));

  const warnings: string[] = [];
  const resolved = resolveFormatters(
    {
      prettier: { disabled: true },
      ruff: { command: ["myruff", "fmt", "$FILE"], environment: { A: "1" } },
      mine: { command: ["myfmt", "$FILE"], extensions: [".zz"] },
      incomplete: { command: ["only-cmd"] },
    },
    dir,
    {
      warn: (message) => warnings.push(message),
      which: () => false,
      exists: () => false,
      readFile: () => undefined,
    },
  );
  const resolvedNames = resolved.map((f) => f.name);
  assert.ok(!resolvedNames.includes("prettier"));
  assert.equal(resolvedNames[resolvedNames.length - 1], "mine");
  assert.ok(resolved.find((f) => f.name === "mine")?.builtIn === false);
  const ruff = resolved.find((f) => f.name === "ruff");
  assert.deepEqual(ruff?.command, ["myruff", "fmt", "$FILE"]);
  assert.deepEqual(ruff?.environment, { A: "1" });
  assert.ok(warnings.some((w) => w.includes('"incomplete"')));
  assert.deepEqual(resolveFormatters(false, dir), []);
});

test("layered merge: boolean resets, object merges fields and environment by key", () => {
  const merged = mergeFormatterConfig(
    {
      prettier: {
        disabled: true,
        environment: { A: "1", B: "1" },
        extensions: [".js"],
      },
    },
    {
      prettier: { disabled: false, environment: { B: "2" } },
      extra: { command: ["x"], extensions: [".x"] },
    },
  ) as Record<string, any>;
  assert.equal(merged.prettier.disabled, false);
  assert.deepEqual(merged.prettier.environment, { A: "1", B: "2" });
  assert.deepEqual(merged.prettier.extensions, [".js"]);
  assert.deepEqual(Object.keys(merged), ["prettier", "extra"]);
  assert.equal(mergeFormatterConfig({ a: {} }, false), false);
  assert.equal(mergeFormatterConfig({ a: {} }, true), true);
  assert.deepEqual(mergeFormatterConfig(false, { a: { disabled: true } }), {
    a: { disabled: true },
  });
  assert.deepEqual(mergeFormatterConfig(undefined, { a: {} }), { a: {} });
});

test("formatFile substitutes $FILE as one argv, sets cwd/env, matches final extension case-sensitively", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const calls: any[] = [];
  const deps = {
    which: () => true,
    exists: () => false,
    readFile: () => undefined,
    env: { PATH: process.env.PATH, SENTINEL: "parent" },
    warn: () => {},
    run: async (spec: any) => {
      calls.push(spec);
      return { code: 0 };
    },
  };
  const config: FormatterConfig = {
    mine: {
      command: ["myfmt", "--write", "$FILE"],
      extensions: [".match"],
      environment: { SENTINEL: "child", EXTRA: "1" },
    },
  };
  const target = join(dir, "a b.part.match");
  const result = await formatFile(target, { workspace: dir, config, deps });
  assert.deepEqual(result, { name: "mine" });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].command, ["myfmt", "--write", target]);
  assert.equal(calls[0].cwd, dir);
  assert.equal(calls[0].env.SENTINEL, "child");
  assert.equal(calls[0].env.EXTRA, "1");
  assert.equal(calls[0].timeoutMs, 30_000);

  calls.length = 0;
  assert.equal(
    await formatFile(join(dir, "x.MATCH"), { workspace: dir, config, deps }),
    false,
  );
  assert.equal(
    await formatFile(join(dir, "x.match.txt"), {
      workspace: dir,
      config,
      deps,
    }),
    false,
  );
  assert.equal(calls.length, 0);
});

test("first failing formatter falls through, first success stops", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const config: FormatterConfig = {
    first: { command: ["fa", "$FILE"], extensions: [".txt"] },
    second: { command: ["fb", "$FILE"], extensions: [".txt"] },
  };
  const seen: string[] = [];
  const warnings: string[] = [];
  const makeDeps = (codes: Record<string, number>) => ({
    which: () => true,
    exists: () => false,
    readFile: () => undefined,
    warn: (message: string) => warnings.push(message),
    run: async (spec: any) => {
      seen.push(spec.command[0]);
      return { code: codes[spec.command[0]] };
    },
  });
  const target = join(dir, "a.txt");
  assert.deepEqual(
    await formatFile(target, {
      workspace: dir,
      config,
      deps: makeDeps({ fa: 1, fb: 0 }),
    }),
    { name: "second" },
  );
  assert.deepEqual(seen, ["fa", "fb"]);
  assert.ok(
    warnings.some((w) =>
      w.includes(`formatter "second" formatted ${target} (fb ${target})`),
    ),
  );
  seen.length = 0;
  warnings.length = 0;
  assert.deepEqual(
    await formatFile(target, {
      workspace: dir,
      config,
      deps: makeDeps({ fa: 0, fb: 0 }),
    }),
    { name: "first" },
  );
  assert.deepEqual(seen, ["fa"]);
  assert.ok(
    warnings.some((w) =>
      w.includes(`formatter "first" formatted ${target} (fa ${target})`),
    ),
  );
});

test("formatter timeout is a failure, not a hang", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const warnings: string[] = [];
  const started = Date.now();
  const result = await formatFileDetailed(join(dir, "a.txt"), {
    workspace: dir,
    config: {
      slow: {
        command: [
          process.execPath,
          "-e",
          "setTimeout(() => {}, 10000)",
          "$FILE",
        ],
        extensions: [".txt"],
      },
    },
    deps: { timeoutMs: 200, warn: (m) => warnings.push(m) },
  });
  assert.equal(result.status, "failed");
  assert.ok(Date.now() - started < 5000);
  assert.ok(warnings.some((w) => w.includes("timed out")));
});

test("built-in detection honors injected which and package.json dependencies", () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const packageJson = JSON.stringify({ devDependencies: { prettier: "^3" } });
  const resolved = resolveFormatters(true, dir, {
    which: (name) => name === "gofmt" || name === "prettier",
    exists: () => false,
    readFile: () => packageJson,
    warn: () => {},
  });
  assert.equal(resolved.find((f) => f.name === "gofmt")?.enabled(), true);
  assert.equal(resolved.find((f) => f.name === "prettier")?.enabled(), true);
  assert.equal(resolved.find((f) => f.name === "biome")?.enabled(), false);
  assert.equal(resolved.find((f) => f.name === "rustfmt")?.enabled(), false);

  const withoutBinary = resolveFormatters(true, dir, {
    which: (name) => name === "gofmt",
    exists: () => false,
    readFile: () => packageJson,
    warn: () => {},
  });
  assert.equal(
    withoutBinary.find((f) => f.name === "prettier")?.enabled(),
    false,
  );
});

test("built-in detection mirrors OpenCode config, dependency, and probe requirements", () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const files: Record<string, string> = {
    "biome.json": "{}",
    "package.json": JSON.stringify({
      dependencies: { oxfmt: "^1", prettier: "^3" },
    }),
    "pyproject.toml": "[tool.ruff]\n",
    "requirements.txt": "ruff==0.1\n",
    ".clang-format": "{}\n",
    ".ocamlformat": "version = 0.26.0\n",
  };
  const binaries = new Set([
    "prettier",
    "oxfmt",
    "biome",
    "ruff",
    "clang-format",
    "ocamlformat",
    "air",
    "uv",
  ]);
  const probes: string[][] = [];
  const resolved = resolveFormatters(true, dir, {
    which: (name) => binaries.has(name),
    exists: (path) => {
      const rel = path.startsWith(dir + "/")
        ? path.slice(dir.length + 1)
        : path;
      return rel in files;
    },
    readFile: (path) => files[path.slice(dir.length + 1)],
    probe: (spec) => {
      probes.push(spec.command);
      return {
        code: 0,
        stdout:
          spec.command[0] === "air" ? "air: R language formatter\n" : "usage\n",
      };
    },
    warn: () => {},
  });
  const ready = (name: string) =>
    resolved.find((f) => f.name === name)?.enabled() === true;
  for (const name of [
    "oxfmt",
    "prettier",
    "biome",
    "ruff",
    "clang-format",
    "ocamlformat",
    "air",
    "uv",
  ]) {
    assert.equal(ready(name), true, name);
  }
  for (const name of ["gofmt", "pint", "shfmt", "rustfmt"]) {
    assert.equal(ready(name), false, name);
  }
  assert.deepEqual(probes, [
    ["air", "--help"],
    ["uv", "format", "--help"],
  ]);
  assert.deepEqual(resolved.find((f) => f.name === "uv")?.command, [
    "uv",
    "format",
    "--",
    "$FILE",
  ]);
  assert.ok(
    resolved.find((f) => f.name === "prettier")?.extensions.includes(".svelte"),
  );
  assert.ok(
    resolved.find((f) => f.name === "prettier")?.extensions.includes(".toml"),
  );
  assert.ok(
    resolved.find((f) => f.name === "prettier")?.extensions.includes(".xml"),
  );
  assert.ok(
    !resolved.find((f) => f.name === "oxfmt")?.extensions.includes(".vue"),
  );
  assert.ok(
    resolved.find((f) => f.name === "zig")?.extensions.includes(".zon"),
  );
  assert.ok(
    resolved.find((f) => f.name === "mix")?.extensions.includes(".heex"),
  );
  assert.ok(
    !resolved.find((f) => f.name === "shfmt")?.extensions.includes(".zsh"),
  );
});

test("fake prettier on PATH with a package.json dependency formats via writeTool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  fakePrettier(bin);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ devDependencies: { prettier: "^3" } }),
  );
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}${":"}${originalPath ?? ""}`;
  clearFormatterCache();
  try {
    const w = await writeTool.execute(
      { id: "1", name: "write", arguments: { path: "a.js", content: "x\n" } },
      ctx(dir, { oxfmt: { disabled: true } }),
    );
    assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "x\n// prettier\n");
    assert.ok(w.content.includes("Formatted with prettier."));
  } finally {
    process.env.PATH = originalPath;
    clearFormatterCache();
  }
});

test("project-local prettier binary is discovered without PATH", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const localBin = join(dir, "node_modules", ".bin");
  mkdirSync(localBin, { recursive: true });
  fakePrettier(localBin);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ devDependencies: { prettier: "^3" } }),
  );
  clearFormatterCache();
  try {
    const w = await writeTool.execute(
      { id: "1", name: "write", arguments: { path: "a.js", content: "x\n" } },
      ctx(dir, { oxfmt: { disabled: true } }),
    );
    assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "x\n// prettier\n");
    assert.ok(w.content.includes("Formatted with prettier."));
  } finally {
    clearFormatterCache();
  }
});

test("edit diff reflects formatter changes before the replaced region", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  await writeTool.execute(
    {
      id: "1",
      name: "write",
      arguments: { path: "a.txt", content: "one\ntwo\nthree\n" },
    },
    ctx(dir),
  );
  const script = join(dir, "prepend.cjs");
  writeFileSync(
    script,
    `const fs = require("node:fs");\nconst f = process.argv[2];\nfs.writeFileSync(f, "// header\\n" + fs.readFileSync(f, "utf8").toUpperCase());\n`,
  );
  const config: FormatterConfig = {
    prepend: {
      command: [process.execPath, script, "$FILE"],
      extensions: [".txt"],
    },
  };
  const e = await editTool.execute(
    {
      id: "2",
      name: "edit",
      arguments: { path: "a.txt", old_string: "three", new_string: "three!" },
    },
    ctx(dir, config),
  );
  assert.equal(
    readFileSync(join(dir, "a.txt"), "utf8"),
    "// header\nONE\nTWO\nTHREE!\n",
  );
  const diff = (e.diff ?? []).join("\n");
  assert.ok(diff.includes("+ // header"), diff);
  assert.ok(diff.includes("+ THREE!"), diff);
});

test("availability is cached until clearFormatterCache", () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const exe = join(bin, "atom-fmt-probe-xyz");
  writeFileSync(exe, "#!/bin/sh\nexit 0\n");
  chmodSync(exe, 0o755);
  const config: FormatterConfig = {
    probe: { command: ["atom-fmt-probe-xyz", "$FILE"], extensions: [".txt"] },
  };
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}${":"}${originalPath ?? ""}`;
  clearFormatterCache();
  try {
    const before = resolveFormatters(config, dir).find(
      (f) => f.name === "probe",
    );
    assert.equal(before?.enabled(), true);
    rmSync(exe);
    const cached = resolveFormatters(config, dir).find(
      (f) => f.name === "probe",
    );
    assert.equal(cached?.enabled(), true);
    clearFormatterCache();
    const after = resolveFormatters(config, dir).find(
      (f) => f.name === "probe",
    );
    assert.equal(after?.enabled(), false);
    assert.ok(!existsSync(exe));
  } finally {
    process.env.PATH = originalPath;
    clearFormatterCache();
  }
});
