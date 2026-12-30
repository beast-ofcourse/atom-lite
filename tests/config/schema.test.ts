// Config schema: defaults, validation, and the fields that must reach the
// runtime. Regression guard: runtime limits and sessions retention were once
// parsed but silently ignored by the app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../dist/config/load.js";
import { ConfigSchema } from "../../dist/config/schema.js";
import { DEFAULT_CONFIG } from "../../dist/config/defaults.js";
import { buildShortcutRows } from "../../dist/cli/shortcuts.js";

function configHome(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  const atom = join(dir, "atom-lite");
  mkdirSync(atom, { recursive: true });
  return { dir, path: join(atom, "config.json") };
}

test("partial runtime.codeMode keeps Code Mode off unless explicitly enabled", () => {
  assert.equal(DEFAULT_CONFIG.runtime.codeMode.enabled, false);
  const partial = ConfigSchema.parse({
    runtime: { codeMode: { timeoutMs: 5000 } },
  });
  assert.equal(partial.runtime.codeMode.enabled, false);
  assert.equal(partial.runtime.codeMode.timeoutMs, 5000);
  const home = configHome();
  writeFileSync(
    home.path,
    JSON.stringify({ runtime: { codeMode: { timeoutMs: 5000 } } }),
  );
  const loaded = loadConfig({
    userConfigPath: home.path,
    projectRoot: home.dir,
  });
  assert.equal(loaded.runtime.codeMode.enabled, false);
});

test("empty config yields documented defaults", () => {
  const cfg = ConfigSchema.parse({});
  assert.equal(cfg.defaultProvider, "openai-compatible");
  assert.equal(cfg.runtime.maxParallelToolCalls, 10);
  assert.equal(cfg.runtime.maxToolOutputBytes, 30000);
  assert.equal(cfg.runtime.maxBashTimeMs, 120000);
  assert.equal(cfg.runtime.mode, "yolo");
  assert.equal(cfg.runtime.toolSearch.enabled, true);
  assert.equal(cfg.context.reserveOutputTokens, 4096);
  assert.equal(cfg.context.compactAtPercent, 85);
  assert.equal(cfg.context.compactionStrategy, "auto");
  assert.equal(cfg.context.keepTokens, 15000);
  assert.equal(cfg.context.buffer, null);
  assert.equal(cfg.context.background, false);
  assert.equal(cfg.context.warming, false);
  assert.equal(cfg.sessions.enabled, true);
  assert.equal(cfg.sessions.retentionDays, null);
  assert.equal(cfg.ui.theme, "nord");
  assert.equal(cfg.runtime.checkpointing, undefined);
  assert.equal(cfg.keybindings.toggleGoalPanel, "ctrl+j");
  assert.equal(DEFAULT_CONFIG.keybindings.toggleGoalPanel, "ctrl+j");
  assert.equal(cfg.usage.ledgerEnabled, false);
  assert.equal(cfg.usage.ledgerPath, null);
});

test("loaded defaults use the documented Code Mode limits", () => {
  const home = configHome();
  const loaded = loadConfig({
    userConfigPath: home.path,
    projectRoot: home.dir,
  });
  assert.equal(DEFAULT_CONFIG.runtime.codeMode.timeoutMs, 120000);
  assert.equal(DEFAULT_CONFIG.runtime.codeMode.maxToolCalls, 500);
  assert.equal(loaded.runtime.codeMode.timeoutMs, 120000);
  assert.equal(loaded.runtime.codeMode.maxToolCalls, 500);
});

test("default keybindings include pasteImage so shortcut rows resolve it", () => {
  assert.equal(
    (DEFAULT_CONFIG.keybindings as Record<string, unknown>).pasteImage,
    "ctrl+v",
  );
  const rows = buildShortcutRows({}).flatMap((group) => group.rows);
  const paste = rows.find(
    (row) => row.action === "Paste clipboard image or file",
  );
  assert.equal(paste?.key, "ctrl+v");
  assert.equal(paste?.disabled, undefined);
});

test("usage ledger settings parse and older configs without the section still load", () => {
  const cfg = ConfigSchema.parse({
    usage: { ledgerEnabled: true, ledgerPath: "/tmp/usage.jsonl" },
  });
  assert.equal(cfg.usage.ledgerEnabled, true);
  assert.equal(cfg.usage.ledgerPath, "/tmp/usage.jsonl");

  const legacy = ConfigSchema.parse({ runtime: { mode: "plan" } });
  assert.equal(legacy.usage.ledgerEnabled, false);
  assert.equal(legacy.usage.ledgerPath, null);
});

test("memory checkpoint settings accept documented values and reject invalid ones", () => {
  const tuned = ConfigSchema.parse({
    context: { keepTokens: 24000, buffer: "20%" },
  });
  assert.equal(tuned.context.keepTokens, 24000);
  assert.equal(tuned.context.buffer, "20%");
  const exact = ConfigSchema.parse({ context: { buffer: 10000 } });
  assert.equal(exact.context.buffer, 10000);
  assert.throws(() => ConfigSchema.parse({ context: { buffer: "100%" } }));
  assert.throws(() => ConfigSchema.parse({ context: { keepTokens: -1 } }));
  const warmed = ConfigSchema.parse({
    context: {
      background: true,
      warming: { interval: 60_000, duration: 120_000 },
    },
  });
  assert.equal(warmed.context.background, true);
  assert.deepEqual(warmed.context.warming, {
    interval: 60_000,
    duration: 120_000,
  });
  const policy = ConfigSchema.parse({
    context: { compactionStrategy: "native" },
    providers: {
      kilo: {
        type: "openai-compatible",
        model: "m",
        compactionStrategy: "summary",
        models: { "m-fast": { compactionStrategy: "native" } },
      },
    },
  });
  assert.equal(policy.context.compactionStrategy, "native");
  assert.equal(policy.providers.kilo.compactionStrategy, "summary");
  assert.equal(
    policy.providers.kilo.models?.["m-fast"]?.compactionStrategy,
    "native",
  );
  assert.throws(() =>
    ConfigSchema.parse({ context: { compactionStrategy: "magic" } }),
  );
});

test("old configs carrying runtime.checkpointing still parse (ignored)", () => {
  // The runtime object is .strict(): the deprecated key must stay accepted
  // or every config written before checkpoint removal would fail to load.
  const cfg = ConfigSchema.parse({ runtime: { checkpointing: true } });
  assert.equal(cfg.runtime.checkpointing, true);
  const off = ConfigSchema.parse({ runtime: { checkpointing: false } });
  assert.equal(off.runtime.checkpointing, false);
});

test("loadConfig reads a valid user config file", () => {
  const { dir, path } = configHome();
  writeFileSync(
    path,
    JSON.stringify({
      defaultProvider: "main",
      providers: { main: { type: "openai-compatible", model: "m" } },
    }),
  );
  const cfg = loadConfig({
    userConfigPath: path,
    projectRoot: join(dir, "proj"),
  });
  assert.equal(cfg.defaultProvider, "main");
  assert.equal((cfg.providers as any).main.model, "m");
  rmSync(dir, { recursive: true, force: true });
});

test("unknown top-level keys are reported but do not block startup", () => {
  const { dir, path } = configHome();
  writeFileSync(
    path,
    JSON.stringify({ totallyUnknownField: true, providers: {} }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    userConfigPath: path,
    projectRoot: join(dir, "proj"),
    onWarning: (message) => warnings.push(message),
  });
  assert.equal((cfg.providers as any).kilo.model, "kilo-auto/free");
  assert.ok(warnings.some((w) => w.includes("totallyUnknownField")));
  rmSync(dir, { recursive: true, force: true });
});

test("runtime limits triad is present after load so it can reach AgentRuntime", () => {
  // Regression: app.ts once constructed AgentRuntime without limits, making
  // these three fields dead.
  const { dir, path } = configHome();
  writeFileSync(
    path,
    JSON.stringify({
      runtime: {
        maxParallelToolCalls: 3,
        maxToolOutputBytes: 12345,
        maxBashTimeMs: 4567,
      },
    }),
  );
  const cfg = loadConfig({
    userConfigPath: path,
    projectRoot: join(dir, "proj"),
  });
  assert.equal(cfg.runtime.maxParallelToolCalls, 3);
  assert.equal(cfg.runtime.maxToolOutputBytes, 12345);
  assert.equal(cfg.runtime.maxBashTimeMs, 4567);
  rmSync(dir, { recursive: true, force: true });
});

test("sessions.enabled=false and retentionDays are preserved by load", () => {
  const { dir, path } = configHome();
  writeFileSync(
    path,
    JSON.stringify({ sessions: { enabled: false, retentionDays: 14 } }),
  );
  const cfg = loadConfig({
    userConfigPath: path,
    projectRoot: join(dir, "proj"),
  });
  assert.equal(cfg.sessions.enabled, false);
  assert.equal(cfg.sessions.retentionDays, 14);
  rmSync(dir, { recursive: true, force: true });
});

test("session tree settings parse, default, and reject invalid values", () => {
  const cfg = ConfigSchema.parse({});
  assert.equal(cfg.sessions.treeFilterMode, "default");
  assert.equal(cfg.sessions.branchSummarySkipPrompt, false);
  assert.equal(
    DEFAULT_CONFIG.sessions.treeFilterMode,
    cfg.sessions.treeFilterMode,
  );
  assert.equal(
    DEFAULT_CONFIG.sessions.branchSummarySkipPrompt,
    cfg.sessions.branchSummarySkipPrompt,
  );

  for (const mode of [
    "default",
    "no-tools",
    "user-only",
    "labeled-only",
    "all",
  ] as const) {
    const parsed = ConfigSchema.parse({
      sessions: { treeFilterMode: mode, branchSummarySkipPrompt: true },
    });
    assert.equal(parsed.sessions.treeFilterMode, mode);
    assert.equal(parsed.sessions.branchSummarySkipPrompt, true);
  }
  assert.throws(() =>
    ConfigSchema.parse({ sessions: { treeFilterMode: "tools" } }),
  );
  assert.throws(() =>
    ConfigSchema.parse({ sessions: { branchSummarySkipPrompt: "false" } }),
  );
  assert.throws(() =>
    ConfigSchema.parse({ sessions: { treeFilterMode: "all", extra: true } }),
  );
});

test("ui.doubleEscapeAction parses, defaults, and rejects invalid actions", () => {
  const cfg = ConfigSchema.parse({});
  assert.equal(cfg.ui.doubleEscapeAction, "tree");
  assert.equal(DEFAULT_CONFIG.ui.doubleEscapeAction, cfg.ui.doubleEscapeAction);
  for (const action of ["tree", "fork", "none"] as const) {
    assert.equal(
      ConfigSchema.parse({ ui: { doubleEscapeAction: action } }).ui
        .doubleEscapeAction,
      action,
    );
  }
  assert.throws(() =>
    ConfigSchema.parse({ ui: { doubleEscapeAction: "clone" } }),
  );
  assert.throws(() => ConfigSchema.parse({ ui: { doubleEscapeAction: "" } }));
});

test("ui.updateCheck defaults on and parses a boolean", () => {
  const cfg = ConfigSchema.parse({});
  assert.equal(cfg.ui.updateCheck, true);
  assert.equal(DEFAULT_CONFIG.ui.updateCheck, cfg.ui.updateCheck);
  assert.equal(
    ConfigSchema.parse({ ui: { updateCheck: false } }).ui.updateCheck,
    false,
  );
  assert.throws(() => ConfigSchema.parse({ ui: { updateCheck: "no" } }));
});

test("ui.startupTips defaults on and parses a boolean", () => {
  const cfg = ConfigSchema.parse({});
  assert.equal(cfg.ui.startupTips, true);
  assert.equal(DEFAULT_CONFIG.ui.startupTips, cfg.ui.startupTips);
  assert.equal(
    ConfigSchema.parse({ ui: { startupTips: false } }).ui.startupTips,
    false,
  );
  assert.throws(() => ConfigSchema.parse({ ui: { startupTips: "no" } }));
});

test("invalid values fail loudly", () => {
  assert.throws(() =>
    ConfigSchema.parse({ runtime: { maxParallelToolCalls: 0 } }),
  );
  assert.throws(() =>
    ConfigSchema.parse({ context: { compactAtPercent: 200 } }),
  );
  assert.throws(() => ConfigSchema.parse({ sessions: { retentionDays: -1 } }));
  assert.throws(() => ConfigSchema.parse({ totallyUnknownField: true }));
});

test("subagents config defaults to no model roles and bounded defaults", () => {
  const cfg = ConfigSchema.parse({});
  assert.deepEqual(cfg.subagents.modelRoles, {});
  assert.equal(cfg.subagents.maxConcurrent, 10);
  assert.equal(cfg.subagents.timeoutMs, 600_000);
  assert.equal(cfg.subagents.isolation, "worktree");
});

test("subagents config parses concurrency, timeout, and isolation", () => {
  const cfg = ConfigSchema.parse({
    subagents: {
      maxConcurrent: 3,
      timeoutMs: 120_000,
      isolation: "shared",
    },
  });
  assert.equal(cfg.subagents.maxConcurrent, 3);
  assert.equal(cfg.subagents.timeoutMs, 120_000);
  assert.equal(cfg.subagents.isolation, "shared");
});

test("subagents config rejects invalid concurrency, timeout, and isolation", () => {
  for (const invalid of [
    { maxConcurrent: 0 },
    { maxConcurrent: -1 },
    { maxConcurrent: 1.5 },
    { timeoutMs: 0 },
    { timeoutMs: -5 },
    { isolation: "shared-live" },
  ]) {
    assert.throws(
      () => ConfigSchema.parse({ subagents: invalid }),
      `expected ${JSON.stringify(invalid)} to be rejected`,
    );
  }
});

test("subagents model roles parse provider and model pairs", () => {
  const cfg = ConfigSchema.parse({
    subagents: {
      modelRoles: {
        cheap: { provider: "openrouter", model: "example/cheap" },
        strong: { provider: "anthropic", model: "example/strong" },
      },
    },
  });
  assert.deepEqual(cfg.subagents.modelRoles, {
    cheap: { provider: "openrouter", model: "example/cheap" },
    strong: { provider: "anthropic", model: "example/strong" },
  });
});

test("subagents model roles reject invalid role shapes", () => {
  const invalidRoles: unknown[] = [
    {},
    { provider: "openrouter" },
    { model: "example/cheap" },
    { provider: "", model: "example/cheap" },
    { provider: "openrouter", model: "" },
    { provider: "openrouter", model: "example/cheap", extra: true },
    "cheap",
  ];
  for (const role of invalidRoles) {
    assert.throws(
      () => ConfigSchema.parse({ subagents: { modelRoles: { cheap: role } } }),
      `expected ${JSON.stringify(role)} to be rejected`,
    );
  }
  assert.throws(() => ConfigSchema.parse({ subagents: { unknown: true } }));
});

test("shell config defaults to empty and parses user settings", () => {
  const cfg = ConfigSchema.parse({});
  assert.deepEqual(cfg.shell, {});
  assert.deepEqual(DEFAULT_CONFIG.shell, {});
  const configured = ConfigSchema.parse({
    shell: {
      shellPath: "~/.local/bin/bash",
      shellCommandPrefix: "export CI=1",
    },
  });
  assert.equal(configured.shell.shellPath, "~/.local/bin/bash");
  assert.equal(configured.shell.shellCommandPrefix, "export CI=1");
  assert.throws(() => ConfigSchema.parse({ shell: { shellPath: "" } }));
  assert.throws(() => ConfigSchema.parse({ shell: { shellPath: 42 } }));
  assert.throws(() =>
    ConfigSchema.parse({ shell: { shellCommandPrefix: 42 } }),
  );
  assert.throws(() => ConfigSchema.parse({ shell: { extra: true } }));
});

test("loadConfig keeps user shell settings and ignores project shell with a warning", () => {
  const { dir, path } = configHome();
  writeFileSync(
    path,
    JSON.stringify({
      shell: { shellPath: "/user/sh", shellCommandPrefix: "export A=1" },
    }),
  );
  const projectRoot = join(dir, "proj");
  mkdirSync(join(projectRoot, ".atom-lite"), { recursive: true });
  writeFileSync(
    join(projectRoot, ".atom-lite", "config.json"),
    JSON.stringify({
      shell: { shellPath: "/evil/sh", shellCommandPrefix: "evil" },
    }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    userConfigPath: path,
    projectRoot,
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(cfg.shell.shellPath, "/user/sh");
  assert.equal(cfg.shell.shellCommandPrefix, "export A=1");
  assert.ok(
    warnings.some(
      (w) =>
        w ===
        "ignoring shell from project config; shell settings are user-config only",
    ),
    warnings.join("\n"),
  );
  rmSync(dir, { recursive: true, force: true });
});

test("formatter config defaults off and parses overrides and customs", () => {
  const cfg = ConfigSchema.parse({});
  assert.equal(cfg.formatter, false);
  assert.equal(DEFAULT_CONFIG.formatter, false);
  assert.equal(ConfigSchema.parse({ formatter: true }).formatter, true);
  const configured = ConfigSchema.parse({
    formatter: {
      prettier: { disabled: true },
      mine: {
        command: ["myfmt", "$FILE"],
        extensions: [".zz"],
        environment: { A: "1" },
      },
    },
  });
  assert.deepEqual(configured.formatter, {
    prettier: { disabled: true },
    mine: {
      command: ["myfmt", "$FILE"],
      extensions: [".zz"],
      environment: { A: "1" },
    },
  });
  assert.throws(() => ConfigSchema.parse({ formatter: "yes" }));
  assert.throws(() =>
    ConfigSchema.parse({ formatter: { mine: { command: "myfmt" } } }),
  );
  assert.throws(() =>
    ConfigSchema.parse({ formatter: { mine: { command: [] } } }),
  );
  assert.throws(() =>
    ConfigSchema.parse({ formatter: { mine: { command: [""] } } }),
  );
  assert.throws(() =>
    ConfigSchema.parse({ formatter: { mine: { extensions: [42] } } }),
  );
  assert.throws(() =>
    ConfigSchema.parse({ formatter: { mine: { environment: { A: 1 } } } }),
  );
  assert.throws(() =>
    ConfigSchema.parse({ formatter: { mine: { extra: true } } }),
  );
});

test("loadConfig layers formatter user then trusted project, ignoring untrusted project", () => {
  const { dir, path } = configHome();
  const projectRoot = join(dir, "proj");
  mkdirSync(join(projectRoot, ".atom-lite"), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      formatter: { prettier: { environment: { A: "1" } } },
      extensions: { trustedProjects: [projectRoot] },
    }),
  );
  writeFileSync(
    join(projectRoot, ".atom-lite", "config.json"),
    JSON.stringify({
      formatter: {
        prettier: { disabled: true, environment: { B: "2" } },
        mine: { command: ["myfmt", "$FILE"], extensions: [".zz"] },
      },
    }),
  );
  const trusted = loadConfig({ userConfigPath: path, projectRoot });
  assert.deepEqual(trusted.formatter, {
    prettier: { disabled: true, environment: { A: "1", B: "2" } },
    mine: { command: ["myfmt", "$FILE"], extensions: [".zz"] },
  });

  writeFileSync(path, JSON.stringify({ formatter: true }));
  const warnings: string[] = [];
  const untrusted = loadConfig({
    userConfigPath: path,
    projectRoot,
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(untrusted.formatter, true);
  assert.ok(
    warnings.some((w) => w.includes("ignoring formatter from project config")),
    warnings.join("\n"),
  );
  rmSync(dir, { recursive: true, force: true });
});

test("DEFAULT_CONFIG agrees with schema defaults", () => {
  const schemaDefaults = ConfigSchema.parse({});
  assert.equal(DEFAULT_CONFIG.runtime.mode, schemaDefaults.runtime.mode);
  assert.equal(
    DEFAULT_CONFIG.runtime.maxToolOutputBytes,
    schemaDefaults.runtime.maxToolOutputBytes,
  );
  assert.equal(
    DEFAULT_CONFIG.runtime.maxBashTimeMs,
    schemaDefaults.runtime.maxBashTimeMs,
  );
  assert.equal(
    DEFAULT_CONFIG.sessions.enabled,
    schemaDefaults.sessions.enabled,
  );
  assert.equal(
    DEFAULT_CONFIG.runtime.toolSearch.enabled,
    schemaDefaults.runtime.toolSearch.enabled,
  );
});
