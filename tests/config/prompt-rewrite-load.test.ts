import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../dist/config/load.js";

test("loadConfig merges promptRewrite per key", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(userPath, JSON.stringify({ promptRewrite: { model: "m2" } }));
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.equal(cfg.promptRewrite.provider, "kilo");
  assert.equal(cfg.promptRewrite.model, "m2");
});

test("loadConfig project promptRewrite overrides user", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({ promptRewrite: { provider: "u", model: "um" } }),
  );
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({ promptRewrite: { provider: "p", model: "pm" } }),
  );
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.equal(cfg.promptRewrite.provider, "p");
  assert.equal(cfg.promptRewrite.model, "pm");
});
