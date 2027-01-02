import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../dist/config/load.js";
import { ConfigSchema } from "../../dist/config/schema.js";
import { DEFAULT_CONFIG } from "../../dist/config/defaults.js";

function workspace(): { dir: string; userPath: string; projectRoot: string } {
  const dir = mkdtempSync(join(tmpdir(), "atom-instructions-"));
  const projectRoot = join(dir, "project");
  mkdirSync(join(projectRoot, ".atom-lite"), { recursive: true });
  return { dir, userPath: join(dir, "user.json"), projectRoot };
}

function writeProjectConfig(projectRoot: string, config: unknown): void {
  writeFileSync(
    join(projectRoot, ".atom-lite", "config.json"),
    JSON.stringify(config),
  );
}

test("instructions defaults to an empty array", () => {
  const schemaDefaults = ConfigSchema.parse({});
  assert.deepEqual(schemaDefaults.instructions, []);
  assert.deepEqual(DEFAULT_CONFIG.instructions, []);
  assert.deepEqual(DEFAULT_CONFIG.instructions, schemaDefaults.instructions);

  const { dir, userPath, projectRoot } = workspace();
  const cfg = loadConfig({ projectRoot, userConfigPath: userPath });
  assert.deepEqual(cfg.instructions, []);
  rmSync(dir, { recursive: true, force: true });
});

test("schema accepts non-empty instruction entries and rejects invalid ones", () => {
  const cfg = ConfigSchema.parse({
    instructions: ["CONTRIBUTING.md", "docs/guidelines/*.md"],
  });
  assert.deepEqual(cfg.instructions, [
    "CONTRIBUTING.md",
    "docs/guidelines/*.md",
  ]);
  assert.throws(() => ConfigSchema.parse({ instructions: [""] }));
  assert.throws(() => ConfigSchema.parse({ instructions: [42] }));
  assert.throws(() => ConfigSchema.parse({ instructions: "CONTRIBUTING.md" }));
});

test("loadConfig reads user-only instructions in list order", () => {
  const { dir, userPath, projectRoot } = workspace();
  writeFileSync(
    userPath,
    JSON.stringify({ instructions: ["user-a.md", "user-b.md"] }),
  );
  const cfg = loadConfig({ projectRoot, userConfigPath: userPath });
  assert.deepEqual(cfg.instructions, ["user-a.md", "user-b.md"]);
  rmSync(dir, { recursive: true, force: true });
});

test("loadConfig reads project-only instructions in list order", () => {
  const { dir, userPath, projectRoot } = workspace();
  writeProjectConfig(projectRoot, {
    instructions: ["project-a.md", "project-b.md"],
  });
  const cfg = loadConfig({ projectRoot, userConfigPath: userPath });
  assert.deepEqual(cfg.instructions, ["project-a.md", "project-b.md"]);
  rmSync(dir, { recursive: true, force: true });
});

test("loadConfig concatenates user instructions before project instructions", () => {
  const { dir, userPath, projectRoot } = workspace();
  writeFileSync(
    userPath,
    JSON.stringify({ instructions: ["user-a.md", "user-b.md"] }),
  );
  writeProjectConfig(projectRoot, {
    instructions: ["project-a.md", "project-b.md"],
  });
  const cfg = loadConfig({ projectRoot, userConfigPath: userPath });
  assert.deepEqual(cfg.instructions, [
    "user-a.md",
    "user-b.md",
    "project-a.md",
    "project-b.md",
  ]);
  rmSync(dir, { recursive: true, force: true });
});

test("an invalid user instructions entry warns and drops only the user list", () => {
  const { dir, userPath, projectRoot } = workspace();
  writeFileSync(
    userPath,
    JSON.stringify({ instructions: ["user-good.md", ""] }),
  );
  writeProjectConfig(projectRoot, { instructions: ["project.md"] });
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(cfg.instructions, ["project.md"]);
  assert.ok(
    warnings.some((w) => w.includes("instructions")),
    warnings.join("\n"),
  );
  rmSync(dir, { recursive: true, force: true });
});

test("an invalid project instructions entry warns and keeps valid user entries", () => {
  const { dir, userPath, projectRoot } = workspace();
  writeFileSync(userPath, JSON.stringify({ instructions: ["user.md"] }));
  writeProjectConfig(projectRoot, { instructions: [42] });
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(cfg.instructions, ["user.md"]);
  assert.ok(
    warnings.some((w) => w.includes("instructions")),
    warnings.join("\n"),
  );
  rmSync(dir, { recursive: true, force: true });
});

test("project instructions cannot use absolute, home-relative, URL, or escaping entries", () => {
  const { dir, userPath, projectRoot } = workspace();
  writeFileSync(
    userPath,
    JSON.stringify({
      instructions: [
        "~/personal.md",
        "/etc/hostname",
        "https://example.com/user.md",
        "docs/a.md",
      ],
    }),
  );
  writeProjectConfig(projectRoot, {
    instructions: [
      "/etc/hosts",
      "~/secret.md",
      "https://example.com/project.md",
      "../outside.md",
      "docs/team.md",
    ],
  });
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot,
    userConfigPath: userPath,
    onWarning: (message) => warnings.push(message),
  });
  assert.deepEqual(cfg.instructions, [
    "~/personal.md",
    "/etc/hostname",
    "https://example.com/user.md",
    "docs/a.md",
    "docs/team.md",
  ]);
  for (const rejected of [
    "/etc/hosts",
    "~/secret.md",
    "https://example.com/project.md",
    "../outside.md",
  ]) {
    assert.ok(
      warnings.some(
        (w) =>
          w.includes("ignoring project instruction") && w.includes(rejected),
      ),
      `${rejected}: ${warnings.join("\n")}`,
    );
  }
  rmSync(dir, { recursive: true, force: true });
});
