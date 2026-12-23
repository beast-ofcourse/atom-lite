import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../dist/config/load.js";
import { readUserConfig, saveDisabledTools } from "../../dist/config/write.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "atom-disabled-tools-"));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2));
}

test("runtime.disabledTools is undefined when the key is absent and preserved when present", () => {
  const dir = tempDir();
  const absent = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "absent.json"),
  });
  assert.equal(absent.runtime.disabledTools, undefined);
  assert.equal("disabledTools" in absent.runtime, false);

  const userPath = join(dir, "user.json");
  writeJson(userPath, {
    runtime: {
      mode: "plan",
      disabledTools: ["webfetch", "bash", "bash", "", 42],
    },
  });
  const warnings: string[] = [];
  const present = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(present.runtime.disabledTools, ["webfetch", "bash"]);
  assert.equal(present.runtime.mode, "plan");
  assert.ok(
    warnings.some((warning) => warning.includes("disabledTools")),
    `expected a disabledTools warning, got ${JSON.stringify(warnings)}`,
  );

  const emptyPath = join(dir, "empty.json");
  writeJson(emptyPath, { runtime: { disabledTools: [] } });
  const empty = loadConfig({ projectRoot: dir, userConfigPath: emptyPath });
  assert.deepEqual(empty.runtime.disabledTools, []);
});

test("a non-array runtime.disabledTools is ignored with a warning", () => {
  const dir = tempDir();
  const userPath = join(dir, "user.json");
  writeJson(userPath, { runtime: { disabledTools: "bash" } });
  const warnings: string[] = [];
  const config = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(config.runtime.disabledTools, undefined);
  assert.ok(
    warnings.some((warning) => warning.includes("disabledTools")),
    `expected a disabledTools warning, got ${JSON.stringify(warnings)}`,
  );
});

test("project config cannot set or override runtime.disabledTools", () => {
  const dir = tempDir();
  mkdirSync(join(dir, ".atom-lite"));
  writeJson(join(dir, ".atom-lite", "config.json"), {
    runtime: { disabledTools: ["bash"] },
  });
  const warnings: string[] = [];
  const projectOnly = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "absent.json"),
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(projectOnly.runtime.disabledTools, undefined);
  assert.ok(
    warnings.some((warning) =>
      warning.includes("runtime.disabledTools from project config"),
    ),
    `expected a user-owned warning, got ${JSON.stringify(warnings)}`,
  );

  const userPath = join(dir, "user.json");
  writeJson(userPath, { runtime: { disabledTools: ["webfetch"] } });
  const both = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
  });
  assert.deepEqual(both.runtime.disabledTools, ["webfetch"]);
});

test("saveDisabledTools sorts, dedupes, preserves other user config, and never touches project config", () => {
  const dir = tempDir();
  const userPath = join(dir, "user.json");
  writeJson(userPath, {
    defaultProvider: "openai",
    runtime: { mode: "plan", maxParallelToolCalls: 3 },
    providers: { openai: { type: "openai-compatible", model: "gpt-4o-mini" } },
  });
  mkdirSync(join(dir, ".atom-lite"));
  const projectPath = join(dir, ".atom-lite", "config.json");
  const projectBefore = JSON.stringify({ runtime: { mode: "yolo" } });
  writeFileSync(projectPath, projectBefore);

  saveDisabledTools(["webfetch", "bash", "bash", " ", "grep"], userPath);
  const raw = readUserConfig(userPath) as any;
  assert.deepEqual(raw.runtime.disabledTools, ["bash", "grep", "webfetch"]);
  assert.equal(raw.runtime.mode, "plan");
  assert.equal(raw.runtime.maxParallelToolCalls, 3);
  assert.equal(raw.defaultProvider, "openai");
  assert.equal(raw.providers.openai.model, "gpt-4o-mini");
  assert.equal(readFileSync(projectPath, "utf8"), projectBefore);

  const loaded = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.deepEqual(loaded.runtime.disabledTools, ["bash", "grep", "webfetch"]);

  saveDisabledTools([], userPath);
  const resetRaw = readUserConfig(userPath) as any;
  assert.deepEqual(resetRaw.runtime.disabledTools, []);
  assert.equal(
    Object.prototype.hasOwnProperty.call(resetRaw.runtime, "disabledTools"),
    true,
  );
});
