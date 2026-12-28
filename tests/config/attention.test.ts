import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../dist/config/schema.js";
import { DEFAULT_CONFIG } from "../../dist/config/defaults.js";
import { loadConfig } from "../../dist/config/load.js";

test("ui.attention defaults to notifications off, sound off, volume 0.5", () => {
  const cfg = ConfigSchema.parse({});
  assert.deepEqual(cfg.ui.attention, {
    notifications: false,
    sound: false,
    volume: 0.5,
  });
  assert.deepEqual(DEFAULT_CONFIG.ui.attention, cfg.ui.attention);
});

test("ui.attention volume is clamped to 0..1", () => {
  assert.equal(
    ConfigSchema.parse({ ui: { attention: { volume: -2 } } }).ui.attention
      .volume,
    0,
  );
  assert.equal(
    ConfigSchema.parse({ ui: { attention: { volume: 9 } } }).ui.attention
      .volume,
    1,
  );
  assert.equal(
    ConfigSchema.parse({ ui: { attention: { volume: 0.25 } } }).ui.attention
      .volume,
    0.25,
  );
  assert.throws(() =>
    ConfigSchema.parse({ ui: { attention: { volume: Number.NaN } } }),
  );
  assert.throws(() =>
    ConfigSchema.parse({ ui: { attention: { extra: true } } }),
  );
});

test("project config cannot change ui.attention", () => {
  const dir = mkdtempSync(join(tmpdir(), "attention-cfg-"));
  mkdirSync(join(dir, ".atom-lite"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      ui: { attention: { notifications: true, sound: false, volume: 0.75 } },
    }),
  );
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({
      ui: { attention: { notifications: false, sound: true, volume: 1 } },
    }),
  );
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.deepEqual(cfg.ui.attention, {
    notifications: true,
    sound: false,
    volume: 0.75,
  });
});
