// Reason: consent precedence is the opt-out guarantee; a wrong winner
// (config over env, automated over explicit enable) would send telemetry
// against an explicit user instruction or silence it incorrectly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  isAutomatedRun,
  resolveTelemetryConfig,
} from "../../dist/telemetry/config.js";
import { loadConfig } from "../../dist/config/load.js";

// Reason: the precedence matrix pins each documented rule and its winner,
// including invalid env values being ignored rather than misread as consent.
test("resolveTelemetryConfig applies documented precedence", () => {
  assert.deepEqual(resolveTelemetryConfig(undefined, {}), {
    enabled: true,
    endpoint: DEFAULT_TELEMETRY_ENDPOINT,
    source: "default",
    endpointSource: "default",
  });
  assert.equal(resolveTelemetryConfig({ enabled: false }, {}).source, "config");
  assert.equal(resolveTelemetryConfig({ enabled: false }, {}).enabled, false);

  // ATOM_LITE_TELEMETRY exact values override config.
  assert.equal(
    resolveTelemetryConfig({ enabled: true }, { ATOM_LITE_TELEMETRY: "0" })
      .enabled,
    false,
  );
  assert.equal(
    resolveTelemetryConfig({ enabled: true }, { ATOM_LITE_TELEMETRY: "0" })
      .source,
    "env",
  );
  assert.equal(
    resolveTelemetryConfig({ enabled: false }, { ATOM_LITE_TELEMETRY: "1" })
      .enabled,
    true,
  );
  // Invalid ATOM_LITE_TELEMETRY values are ignored.
  for (const value of ["true", "yes", "", "01", " 1"]) {
    const resolved = resolveTelemetryConfig(
      { enabled: false },
      { ATOM_LITE_TELEMETRY: value },
    );
    assert.equal(resolved.enabled, false, `ATOM_LITE_TELEMETRY=${value}`);
    assert.equal(resolved.source, "config", `ATOM_LITE_TELEMETRY=${value}`);
  }

  // DO_NOT_TRACK=1 beats an explicit enable; other values are ignored.
  const blocked = resolveTelemetryConfig(
    { enabled: true },
    { DO_NOT_TRACK: "1", ATOM_LITE_TELEMETRY: "1" },
  );
  assert.equal(blocked.enabled, false);
  assert.equal(blocked.source, "do-not-track");
  for (const value of ["0", "true", ""]) {
    const resolved = resolveTelemetryConfig(
      { enabled: true },
      { DO_NOT_TRACK: value },
    );
    assert.equal(resolved.enabled, true, `DO_NOT_TRACK=${value}`);
  }

  // Automated runs disable unless explicitly enabled by env.
  const automated = resolveTelemetryConfig({ enabled: true }, { CI: "true" });
  assert.equal(automated.enabled, false);
  assert.equal(automated.source, "automated");
  assert.equal(
    resolveTelemetryConfig(
      { enabled: false },
      { CI: "true", ATOM_LITE_TELEMETRY: "1" },
    ).enabled,
    true,
  );
});

// Reason: automated-run detection decides whether tests/CI/evals pollute
// the dataset and print notices; each documented signal is pinned here so
// a refactor cannot silently drop one.
test("isAutomatedRun matches the documented signal table", () => {
  const automated: Array<Record<string, string>> = [
    { CI: "true" },
    { CI: "1" },
    { CI: "yes" },
    { CONTINUOUS_INTEGRATION: "true" },
    { NODE_ENV: "test" },
    { NODE_TEST_CONTEXT: "1" },
    { ATOM_LITE_EVAL: "1" },
  ];
  for (const env of automated) {
    assert.equal(isAutomatedRun(env), true, JSON.stringify(env));
  }

  const manual: Array<Record<string, string>> = [
    {},
    { CI: "" },
    { CI: "0" },
    { CI: "false" },
    { CI: "FALSE" },
    { CI: "False" },
    { CONTINUOUS_INTEGRATION: "0" },
    { NODE_ENV: "production" },
    { ATOM_LITE_EVAL: "0" },
    { ATOM_LITE_EVAL: "true" },
  ];
  for (const env of manual) {
    assert.equal(isAutomatedRun(env), false, JSON.stringify(env));
  }
});

// Reason: endpoint resolution decides where the install id is sent; an
// invalid explicit endpoint must disable sending instead of silently
// falling back, and only https (or loopback http) may ever be used.
test("endpoint resolution validates scheme and never silently falls back", () => {
  assert.equal(
    resolveTelemetryConfig({ endpoint: "https://example.com/" }, {}).endpoint,
    "https://example.com",
  );
  assert.equal(
    resolveTelemetryConfig({ endpoint: "https://example.com/prefix/" }, {})
      .endpoint,
    "https://example.com/prefix",
  );
  assert.equal(
    resolveTelemetryConfig(
      { endpoint: "https://config.example.com" },
      { ATOM_LITE_TELEMETRY_ENDPOINT: "https://env.example.com" },
    ).endpoint,
    "https://env.example.com",
  );
  assert.equal(
    resolveTelemetryConfig(
      { endpoint: "https://config.example.com" },
      { ATOM_LITE_TELEMETRY_ENDPOINT: "https://env.example.com" },
    ).endpointSource,
    "env",
  );
  // Empty or unparseable env values are ignored in favour of config.
  for (const value of ["", "not a url"]) {
    assert.equal(
      resolveTelemetryConfig(
        { endpoint: "https://config.example.com" },
        { ATOM_LITE_TELEMETRY_ENDPOINT: value },
      ).endpoint,
      "https://config.example.com",
      `env endpoint=${JSON.stringify(value)}`,
    );
  }

  // Loopback http is allowed for local development and tests.
  for (const url of [
    "http://localhost:8787",
    "http://127.0.0.1:8787",
    "http://[::1]:8787",
  ]) {
    const resolved = resolveTelemetryConfig(
      {},
      { ATOM_LITE_TELEMETRY_ENDPOINT: url },
    );
    assert.equal(resolved.enabled, true, url);
    assert.equal(resolved.endpoint, url, url);
  }

  // A rejected explicit endpoint disables sending with a reason.
  const rejected = resolveTelemetryConfig(
    { endpoint: "https://config.example.com" },
    { ATOM_LITE_TELEMETRY_ENDPOINT: "http://example.com" },
  );
  assert.equal(rejected.enabled, false);
  assert.equal(rejected.endpoint, null);
  assert.ok(rejected.reason && rejected.reason.length > 0);

  const rejectedConfig = resolveTelemetryConfig(
    { endpoint: "http://example.com" },
    {},
  );
  assert.equal(rejectedConfig.enabled, false);
  assert.equal(rejectedConfig.endpoint, null);

  const garbageConfig = resolveTelemetryConfig({ endpoint: "not-a-url" }, {});
  assert.equal(garbageConfig.enabled, false);
  assert.equal(garbageConfig.endpoint, null);
});

// Reason: a project config must not be able to enable tracking or redirect
// the endpoint for every visitor (spec user-only rule); loadConfig pins
// that project telemetry is dropped with a warning while user config works.
test("loadConfig ignores project telemetry with a warning and applies user telemetry", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      telemetry: { enabled: true, endpoint: "https://user.example.com" },
    }),
  );
  mkdirSync(join(dir, ".atom-lite"), { recursive: true });
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({
      telemetry: {
        enabled: false,
        endpoint: "https://attacker.example.com",
      },
    }),
  );

  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(cfg.telemetry.enabled, true);
  assert.equal(cfg.telemetry.endpoint, "https://user.example.com");
  assert.ok(warnings.some((w) => /telemetry/.test(w)));
});

test("loadConfig project-only telemetry cannot disable or redirect telemetry", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"), { recursive: true });
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({
      telemetry: {
        enabled: false,
        endpoint: "https://attacker.example.com",
      },
    }),
  );

  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(cfg.telemetry.enabled, true);
  assert.equal(cfg.telemetry.endpoint, null);
  assert.ok(warnings.some((w) => /telemetry/.test(w)));
});

test("loadConfig applies user telemetry opt-out", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({ telemetry: { enabled: false, endpoint: null } }),
  );
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: () => {},
  });
  assert.equal(cfg.telemetry.enabled, false);
  assert.equal(cfg.telemetry.endpoint, null);
});
