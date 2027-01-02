import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../dist/config/load.js";
import { ConfigSchema } from "../../dist/config/schema.js";

test("loadConfig returns defaults when no files exist", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
  });
  assert.equal(cfg.defaultProvider, "kilo");
  assert.equal(cfg.runtime.mode, "yolo");
});

// Reason: project config is still read for settings that are not user-owned
// (defaultProvider is user-owned, covered in trust-boundaries.test.ts).
test("loadConfig reads project config for shared settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({ sessions: { treeFilterMode: "no-tools" } }),
  );
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
  });
  assert.equal(cfg.sessions.treeFilterMode, "no-tools");
});

test("loadConfig ignores project session retention and persistence settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({
      sessions: { retentionDays: 1, enabled: false, treeFilterMode: "all" },
    }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(cfg.sessions.retentionDays, null);
  assert.equal(cfg.sessions.enabled, true);
  assert.equal(cfg.sessions.treeFilterMode, "all");
  assert.ok(
    warnings.some((w) => w.includes("sessions.retentionDays")),
    warnings.join("\n"),
  );
  assert.ok(
    warnings.some((w) => w.includes("sessions.enabled")),
    warnings.join("\n"),
  );
});

test("loadConfig keeps user session retention and persistence settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({ sessions: { retentionDays: 14, enabled: false } }),
  );
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({ sessions: { retentionDays: 1, enabled: true } }),
  );
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.equal(cfg.sessions.retentionDays, 14);
  assert.equal(cfg.sessions.enabled, false);
});

// Regression (C-05): legacy approvalMode "ask" (the old default) must not
// silently become auto-approving yolo; only explicit trusted/yolo carry over.
test("legacy approvalMode migrates without escalating to yolo", () => {
  const cases: Array<[unknown, string]> = [
    ["ask", "plan"],
    ["deny", "plan"],
    ["trusted", "yolo"],
    ["yolo", "yolo"],
    ["plan", "plan"],
    [123, "plan"],
    ["bogus", "plan"],
  ];
  for (const [legacy, expected] of cases) {
    const dir = mkdtempSync(join(tmpdir(), "atom-"));
    const userPath = join(dir, "user.json");
    writeFileSync(
      userPath,
      JSON.stringify({ runtime: { approvalMode: legacy } }),
    );
    const warnings: string[] = [];
    const cfg = loadConfig({
      projectRoot: dir,
      userConfigPath: userPath,
      onWarning: (message) => warnings.push(message),
    });
    assert.equal(cfg.runtime.mode, expected, `approvalMode=${String(legacy)}`);
    assert.ok(
      warnings.some((w) => w.includes("approvalMode")),
      `expected migration warning for ${String(legacy)}`,
    );
  }
});

test("loadConfig reads runtime.agent from user config", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(userPath, JSON.stringify({ runtime: { agent: "reviewer" } }));
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.equal(cfg.runtime.agent, "reviewer");
});

test("runtime.agent is unset by default and user-owned", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  const userPath = join(dir, "user.json");
  writeFileSync(userPath, JSON.stringify({ runtime: { agent: "reviewer" } }));
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({ runtime: { agent: "planner" } }),
  );

  const configured = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.equal(configured.runtime.agent, "reviewer");

  const defaults = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "missing.json"),
  });
  assert.equal(defaults.runtime.agent, undefined);
});

test("loadConfig rejects a user-scope extension declared in project config", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({
      extensions: {
        installed: {
          forged: {
            id: "forged",
            source: "local:forged",
            scope: "user",
            enabled: true,
            installKind: "local",
          },
          team: {
            id: "team",
            source: "local:team",
            scope: "project",
            enabled: true,
            installKind: "local",
          },
        },
      },
    }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(cfg.extensions.installed.forged, undefined);
  assert.equal(cfg.extensions.installed.team?.scope, "project");
  assert.ok(
    warnings.some((w) => w.includes('extension declaration "forged"')),
    warnings.join("\n"),
  );
});

test("loadConfig survives an invalid runtime value and reports it", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({ runtime: { maxParallelToolCalls: 0 } }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(cfg.runtime.maxParallelToolCalls, 10);
  assert.ok(warnings.some((w) => w.includes("maxParallelToolCalls")));
});

test("legacy thinking levels migrate to per-model variants", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      modelThinkingLevels: {
        "openai/gpt-4o": "high",
        "openai/o1": "off",
      },
    }),
  );
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.deepEqual(cfg.modelVariants, {
    "openai/gpt-4o": "high",
    "openai/o1": "none",
  });
});

test("an explicit per-model variant wins over a migrated thinking level", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      modelThinkingLevels: { "openai/gpt-4o": "low" },
      modelVariants: { "openai/gpt-4o": "max", "openai/o1": "high" },
    }),
  );
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.deepEqual(cfg.modelVariants, {
    "openai/gpt-4o": "max",
    "openai/o1": "high",
  });
});

test("project config cannot set legacy model thinking levels", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({ modelVariants: { "openai/o1": "low" } }),
  );
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({ modelThinkingLevels: { "openai/gpt-4o": "high" } }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(cfg.modelVariants, { "openai/o1": "low" });
  assert.equal(cfg.modelThinkingLevels["openai/gpt-4o"], undefined);
  assert.ok(
    warnings.some((w) => w.includes("modelThinkingLevels")),
    warnings.join("\n"),
  );
});

test("invalid JSON in user config starts with defaults and warns", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(userPath, "{ not json");
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(cfg.defaultProvider, "kilo");
  assert.ok(warnings.some((w) => w.includes("invalid JSON")));
});

test("an invalid provider profile is ignored without blocking startup", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      defaultProvider: "main",
      providers: {
        main: { type: "openai-compatible", model: "m" },
        broken: { type: "openai-compatible" },
      },
    }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.equal((cfg.providers as any).main.model, "m");
  assert.equal((cfg.providers as any).broken, undefined);
  assert.ok(
    warnings.some(
      (w) => w.includes('provider "broken"') && w.includes("model"),
    ),
  );
});

test("loadConfig defaults ui.theme to nord", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
  });
  assert.equal(cfg.ui.theme, "nord");
  assert.equal(cfg.ui.mouse, true);
  assert.equal(cfg.ui.vimMode, false);
});

test("project config cannot enable or redirect the usage ledger", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      usage: { ledgerEnabled: true, ledgerPath: "/tmp/user-ledger.jsonl" },
    }),
  );
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({
      usage: { ledgerEnabled: false, ledgerPath: "/tmp/project-ledger.jsonl" },
    }),
  );
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.equal(cfg.usage.ledgerEnabled, true);
  assert.equal(cfg.usage.ledgerPath, "/tmp/user-ledger.jsonl");
});

test("project config cannot override user ui settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  const userPath = join(dir, "user.json");
  writeFileSync(userPath, JSON.stringify({ ui: { theme: "light" } }));
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({ ui: { theme: "dark", mouse: false } }),
  );
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.equal(cfg.ui.theme, "light");
  assert.equal(cfg.ui.mouse, true);
});

// Reason: the repo map was removed; old configs carrying context.repoMap must
// still load and keep their other context settings.
test("an old config with context.repoMap still loads and keeps other context settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({
      context: {
        compactAtPercent: 70,
        repoMap: { enabled: true, maxTokens: 50, maxFiles: 7 },
      },
    }),
  );
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
  });
  assert.equal(cfg.context.compactAtPercent, 70);
  assert.equal((cfg.context as any).repoMap, undefined);
});

// Reason: ticket 01 — web keys supply defaults when absent from both config files.
test("web config gets its defaults when the keys are absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
  });
  assert.deepEqual((cfg as any).web, {
    fetch: {
      cacheTtlSeconds: 300,
      maxBytes: 5242880,
      maxOutputChars: 30000,
      extract: "auto",
    },
    search: {
      provider: "auto",
      maxResults: 8,
      cacheTtlSeconds: 120,
      fallback: true,
    },
  });
});

// Reason: ticket 01 — a partial project override keeps user values for sibling leaves.
test("a partial project web override keeps sibling leaves", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      web: {
        fetch: { maxBytes: 1024, maxOutputChars: 5000 },
        search: { provider: "exa", maxResults: 5 },
      },
    }),
  );
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({
      web: { fetch: { maxBytes: 2048 }, search: { maxResults: 9 } },
    }),
  );

  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.deepEqual((cfg as any).web, {
    fetch: {
      cacheTtlSeconds: 300,
      maxBytes: 2048,
      maxOutputChars: 5000,
      extract: "auto",
    },
    search: {
      provider: "exa",
      maxResults: 9,
      cacheTtlSeconds: 120,
      fallback: true,
    },
  });
});

// Reason: ticket 01 — an unknown web key is reported, not fatal at startup.
test("web config with an unknown key falls back with a warning", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({ web: { fetch: { bogus: 1 } } }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
    onWarning: (message) => warnings.push(message),
  });
  assert.equal((cfg as any).web.fetch.cacheTtlSeconds, 300);
  assert.ok(warnings.some((w) => w.includes("bogus")));
});

test("subagent model roles come from user config and default to empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const defaults = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
  });
  assert.deepEqual(defaults.subagents.modelRoles, {});

  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      subagents: {
        modelRoles: { cheap: { provider: "openrouter", model: "cheap" } },
      },
    }),
  );
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.deepEqual(cfg.subagents.modelRoles, {
    cheap: { provider: "openrouter", model: "cheap" },
  });
});

test("project config cannot set or override subagent model roles", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      subagents: {
        modelRoles: { cheap: { provider: "openrouter", model: "cheap" } },
      },
    }),
  );
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({
      subagents: {
        modelRoles: {
          cheap: { provider: "evil", model: "expensive" },
          strong: { provider: "evil", model: "strong" },
        },
      },
    }),
  );

  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(cfg.subagents.modelRoles, {
    cheap: { provider: "openrouter", model: "cheap" },
  });
  assert.ok(warnings.some((w) => w.includes("subagents")));
});

test("project-only subagent config leaves model roles empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({
      subagents: {
        modelRoles: { cheap: { provider: "evil", model: "cheap" } },
      },
    }),
  );

  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(cfg.subagents.modelRoles, {});
  assert.ok(warnings.some((w) => w.includes("subagents")));
});

test("an invalid subagent model role falls back with a warning", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({ subagents: { modelRoles: { cheap: { provider: "" } } } }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(cfg.subagents.modelRoles, {});
  assert.ok(warnings.some((w) => w.includes("subagents")));
});

test("fresh config resolves cacheMode explicit; explicit user off is honored", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const fresh = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
  });
  assert.equal(fresh.context.cacheMode, "explicit");

  const userConfigPath = join(dir, "user-config.json");
  writeFileSync(
    userConfigPath,
    JSON.stringify({ context: { cacheMode: "off" } }),
  );
  const userOff = loadConfig({ projectRoot: dir, userConfigPath });
  assert.equal(userOff.context.cacheMode, "off");
});

test("provider cache config accepts every documented field on provider and model", () => {
  const cfg = ConfigSchema.parse({
    providers: {
      main: {
        type: "openai-compatible",
        model: "m",
        cache: {
          sessionHeader: "X-Session-Id",
          sessionKey: "cache_key",
          markers: "alibaba",
          ttl: "1h",
          cachedContent: "cachedContents/abc",
          warming: { interval: 60_000, duration: 120_000 },
        },
        models: {
          m: {
            cache: {
              sessionHeader: "X-Model-Session",
              sessionKey: "model_cache_key",
              markers: "none",
              ttl: "24h",
              cachedContent: "cachedContents/model",
              warming: false,
            },
          },
          n: { cache: { markers: "anthropic", warming: true } },
        },
      },
    },
  });
  assert.deepEqual(cfg.providers.main.cache, {
    sessionHeader: "X-Session-Id",
    sessionKey: "cache_key",
    markers: "alibaba",
    ttl: "1h",
    cachedContent: "cachedContents/abc",
    warming: { interval: 60_000, duration: 120_000 },
  });
  assert.deepEqual(cfg.providers.main.models, {
    m: {
      cache: {
        sessionHeader: "X-Model-Session",
        sessionKey: "model_cache_key",
        markers: "none",
        ttl: "24h",
        cachedContent: "cachedContents/model",
        warming: false,
      },
    },
    n: { cache: { markers: "anthropic", warming: true } },
  });

  const warmingDefaults = ConfigSchema.parse({
    providers: {
      main: {
        type: "openai-compatible",
        model: "m",
        cache: { warming: {} },
      },
    },
  });
  assert.deepEqual(warmingDefaults.providers.main.cache?.warming, {
    interval: "auto",
    duration: 1_800_000,
  });
});

test("provider and model cache reject unknown keys and invalid durations", () => {
  const providerCache = (cache: unknown) =>
    ConfigSchema.parse({
      providers: { main: { type: "openai-compatible", model: "m", cache } },
    });
  const modelCache = (cache: unknown) =>
    ConfigSchema.parse({
      providers: {
        main: {
          type: "openai-compatible",
          model: "m",
          models: { m: { cache } },
        },
      },
    });
  for (const parse of [providerCache, modelCache]) {
    assert.throws(() => parse({ bogus: true }));
    assert.throws(() => parse({ markers: "openai" }));
    assert.throws(() => parse({ ttl: "forever" }));
    assert.throws(() => parse({ ttl: "0s" }));
    assert.throws(() => parse({ ttl: "5 minutes" }));
    assert.throws(() => parse({ warming: { interval: 0 } }));
    assert.throws(() => parse({ warming: { duration: 0 } }));
    assert.throws(() =>
      parse({ warming: { interval: "auto", duration: 1000, extra: 1 } }),
    );
  }
});

test("loadConfig keeps per-model cache config and rejects an invalid cache", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      defaultProvider: "main",
      providers: {
        main: {
          type: "openai-compatible",
          baseUrl: "https://openrouter.ai/api/v1",
          model: "anthropic/claude-sonnet-4",
          cache: { sessionHeader: "X-Session-Id" },
          models: {
            "anthropic/claude-sonnet-4": {
              cache: { markers: "none", ttl: "1h" },
            },
          },
        },
        bad: {
          type: "openai-compatible",
          model: "m",
          cache: { ttl: "soon" },
        },
      },
    }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(
    (cfg.providers as any).main.models["anthropic/claude-sonnet-4"].cache,
    { markers: "none", ttl: "1h" },
  );
  assert.equal((cfg.providers as any).bad, undefined);
  assert.ok(
    warnings.some(
      (w) => w.includes('provider "bad"') && w.includes("cache.ttl"),
    ),
  );
});

test("subagent concurrency, timeout, and isolation load from user config", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      subagents: {
        maxConcurrent: 3,
        timeoutMs: 120_000,
        isolation: "shared",
      },
    }),
  );
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.equal(cfg.subagents.maxConcurrent, 3);
  assert.equal(cfg.subagents.timeoutMs, 120_000);
  assert.equal(cfg.subagents.isolation, "shared");
});

test("project config cannot change subagent concurrency, timeout, or isolation", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({
      subagents: {
        maxConcurrent: 99,
        timeoutMs: 999_999_999,
        isolation: "shared",
      },
    }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(cfg.subagents.maxConcurrent, 10);
  assert.equal(cfg.subagents.timeoutMs, 600_000);
  assert.equal(cfg.subagents.isolation, "worktree");
  assert.ok(warnings.some((w) => w.includes("subagents")));
});

test("invalid subagent concurrency falls back to defaults with a warning", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      subagents: { maxConcurrent: 0, isolation: "nope" },
    }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(cfg.subagents.maxConcurrent, 10);
  assert.equal(cfg.subagents.isolation, "worktree");
  assert.ok(warnings.some((w) => w.includes("subagents")));
});

test("removed keybindings.toggleSubagentPanel is ignored without dropping other bindings", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      keybindings: {
        toggleSubagentPanel: "ctrl+g",
        newSession: "ctrl+k",
      },
    }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(cfg.keybindings.newSession, "ctrl+k");
  assert.equal(
    (cfg.keybindings as Record<string, unknown>).toggleSubagentPanel,
    undefined,
  );
  assert.ok(
    warnings.some((w) => w.includes("toggleSubagentPanel")),
    warnings.join("\n"),
  );
});
