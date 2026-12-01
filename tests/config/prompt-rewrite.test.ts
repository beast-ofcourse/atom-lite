import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigSchema } from "../../dist/config/schema.js";

test("ConfigSchema promptRewrite defaults", () => {
  const cfg: any = ConfigSchema.parse({});
  assert.deepEqual(cfg.promptRewrite, {
    provider: "kilo",
    model: "kilo-auto/free",
  });
});

test("ConfigSchema rejects unknown promptRewrite key", () => {
  assert.throws(() =>
    ConfigSchema.parse({ promptRewrite: { provider: "kilo", foo: 1 } }),
  );
});

test("ConfigSchema promptRewrite coexists with others", () => {
  const cfg: any = ConfigSchema.parse({
    defaultProvider: "kilo",
    promptRewrite: { provider: "local", model: "llama3" },
  });
  assert.equal(cfg.promptRewrite.provider, "local");
  assert.equal(cfg.promptRewrite.model, "llama3");
  assert.equal(cfg.defaultProvider, "kilo");
});

test("ConfigSchema absent promptRewrite gets defaults", () => {
  const cfg: any = ConfigSchema.parse({ providers: {} });
  assert.equal(cfg.promptRewrite.provider, "kilo");
  assert.equal(cfg.promptRewrite.model, "kilo-auto/free");
});
