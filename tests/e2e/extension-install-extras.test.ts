// E2E: link, scaffold, test-by-id and engine warnings through the real CLI.
// Offline only; every case isolates config, home and agent directories.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverExtensions,
  formatExtensionDiscovery,
} from "../../dist/extensions/discovery.js";

interface Declaration {
  id: string;
  source: string;
  scope: string;
  enabled: boolean;
  installKind?: string;
}

interface DoctorRecord {
  id: string;
  status?: string;
  error?: string;
  warnings?: string[];
}

interface Env {
  root: string;
  home: string;
  configHome: string;
  agentDir: string;
  project: string;
  fixtures: string;
  userConfigPath: string;
  cli(
    args: string[],
    overrides?: Record<string, string>,
  ): {
    status: number | null;
    stdout: string;
    stderr: string;
  };
}

function setup(): Env {
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-install-extras-"));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  const fixtures = join(root, "fixtures");
  for (const dir of [home, configHome, agentDir, project, fixtures])
    mkdirSync(dir, { recursive: true });
  const userConfigDir = join(configHome, "atom-lite");
  mkdirSync(userConfigDir, { recursive: true });
  const userConfigPath = join(userConfigDir, "config.json");
  writeFileSync(
    userConfigPath,
    JSON.stringify({ defaultProvider: "none", providers: {} }),
  );
  return {
    root,
    home,
    configHome,
    agentDir,
    project,
    fixtures,
    userConfigPath,
    cli(args, overrides = {}) {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli", "main.js"), ...args],
        {
          cwd: project,
          env: {
            ...process.env,
            ATOM_LITE_TELEMETRY: "0",
            HOME: home,
            XDG_CONFIG_HOME: configHome,
            PI_CODING_AGENT_DIR: agentDir,
            NO_COLOR: "1",
            ...overrides,
          },
          encoding: "utf8",
          input: "",
          timeout: 30000,
        },
      );
      return {
        status: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
    },
  };
}

function declarations(env: Env): Record<string, Declaration> {
  const config = JSON.parse(readFileSync(env.userConfigPath, "utf8")) as {
    extensions?: { installed?: Record<string, Declaration> };
  };
  return config.extensions?.installed ?? {};
}

test("link creates a symlink and a declaration reusing remove", () => {
  const env = setup();
  try {
    const source = join(env.fixtures, "linked");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "index.js"), "export default () => {};\n");
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({ atom: { extensions: ["index.js"] } }),
    );

    const linked = env.cli(["extension", "link", source]);
    assert.equal(linked.status, 0, linked.stdout + linked.stderr);
    assert.match(linked.stdout, /Linked linked \(/);
    const target = join(env.configHome, "atom-lite", "extensions", "linked");
    assert.equal(lstatSync(target).isSymbolicLink(), true);
    assert.equal(declarations(env).linked.source, source);

    const removed = env.cli(["extension", "remove", "linked"]);
    assert.equal(removed.status, 0, removed.stdout + removed.stderr);
    assert.equal(existsSync(target), false);
    assert.equal(existsSync(join(source, "index.js")), true);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("link falls back to a copy when symlinks are unavailable", () => {
  const env = setup();
  try {
    const preload = join(env.root, "no-symlink.cjs");
    writeFileSync(
      preload,
      [
        'const fs = require("node:fs");',
        "fs.symlinkSync = () => {",
        '  const error = new Error("symlinks unavailable");',
        '  error.code = "EPERM";',
        "  throw error;",
        "};",
        "",
      ].join("\n"),
    );
    const source = join(env.fixtures, "copied.js");
    writeFileSync(source, "export default () => {};\n");

    const result = env.cli(["extension", "link", source], {
      NODE_OPTIONS: `--require=${preload}`,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Linked copied \(/);
    const target = join(
      env.configHome,
      "atom-lite",
      "extensions",
      "copied",
      "copied.js",
    );
    assert.equal(lstatSync(target).isSymbolicLink(), false);
    assert.equal(existsSync(target), true);
    assert.equal(declarations(env).copied.source, source);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("scaffolds a TypeScript extension with a passing fixture", () => {
  const env = setup();
  try {
    const created = env.cli(["extension", "new", "sample-ts", "--lang", "ts"]);
    assert.equal(created.status, 0, created.stdout + created.stderr);
    assert.match(created.stdout, /Created sample-ts/);
    const dir = join(env.project, "sample-ts");
    assert.ok(existsSync(join(dir, "index.ts")));
    assert.ok(existsSync(join(dir, "test.ts")));
    const manifest = JSON.parse(
      readFileSync(join(dir, "package.json"), "utf8"),
    );
    assert.deepEqual(manifest.atom.extensions, ["index.ts"]);

    const result = env.cli(["extension", "test", join(dir, "test.ts")]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /PASS: fixture passed/);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("scaffolds a Lua extension with a passing fixture", () => {
  const env = setup();
  try {
    const created = env.cli([
      "extension",
      "new",
      "sample-lua",
      "--lang",
      "lua",
    ]);
    assert.equal(created.status, 0, created.stdout + created.stderr);
    assert.match(created.stdout, /Created sample-lua/);
    const dir = join(env.project, "sample-lua");
    assert.ok(existsSync(join(dir, "index.lua")));
    assert.ok(existsSync(join(dir, "test.lua")));
    const manifest = JSON.parse(
      readFileSync(join(dir, "package.json"), "utf8"),
    );
    assert.deepEqual(manifest.atom.extensions, ["index.lua"]);

    const result = env.cli(["extension", "test", join(dir, "test.lua")]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /PASS: fixture passed/);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("scaffolding rejects a name that escapes the project", () => {
  const env = setup();
  try {
    const result = env.cli(["extension", "new", "../escape", "--lang", "ts"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid extension name/);
    assert.equal(existsSync(join(env.root, "escape")), false);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("extension test resolves an installed id and keeps path behaviour", () => {
  const env = setup();
  try {
    const source = join(env.fixtures, "by-id.js");
    writeFileSync(
      source,
      [
        "export default () => {};",
        "export function test(ctx) { ctx.assert.equal(2, 2); }",
        "",
      ].join("\n"),
    );
    const install = env.cli(["extension", "install", source]);
    assert.equal(install.status, 0, install.stdout + install.stderr);

    const byId = env.cli(["extension", "test", "by-id"]);
    assert.equal(byId.status, 0, byId.stdout + byId.stderr);
    assert.match(byId.stdout, /PASS: fixture passed/);

    const byPath = env.cli(["extension", "test", source]);
    assert.equal(byPath.status, 0, byPath.stdout + byPath.stderr);
    assert.match(byPath.stdout, /PASS: fixture passed/);

    const missing = env.cli(["extension", "test"]);
    assert.notEqual(missing.status, 0);
    assert.equal(
      missing.stderr,
      "atom-lite: extension test requires a fixture path\n",
    );

    const unknown = env.cli(["extension", "test", "no-such-id"]);
    assert.notEqual(unknown.status, 0);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("an engine mismatch warns in discovery and doctor without failing", () => {
  const env = setup();
  try {
    const source = join(env.fixtures, "old-engine");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "index.js"), "export default () => {};\n");
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({
        name: "old-engine",
        version: "1.0.0",
        atom: {
          extensions: ["index.js"],
          engines: { "atom-lite": "0.0.1" },
        },
      }),
    );
    const install = env.cli(["extension", "install", source]);
    assert.equal(install.status, 0, install.stdout + install.stderr);

    const found = discoverExtensions({
      userDir: join(env.configHome, "atom-lite", "extensions"),
    }).find((entry) => entry.id === "old-engine");
    assert.ok(found);
    assert.deepEqual(found.errors, []);
    assert.equal(found.skipReason, undefined);
    assert.ok(
      found.warnings?.some((warning) => /engine mismatch/.test(warning)),
    );
    assert.match(formatExtensionDiscovery([found]), /engine mismatch/);

    const json = env.cli(["extension", "doctor", "--json"]);
    assert.equal(json.status, 0, json.stdout + json.stderr);
    const record = (JSON.parse(json.stdout) as DoctorRecord[]).find(
      (entry) => entry.id === "old-engine",
    );
    assert.ok(record);
    assert.equal(record.status, "loaded");
    assert.equal(record.error, undefined);
    assert.ok(
      record.warnings?.some((warning: string) =>
        /engine mismatch/.test(warning),
      ),
    );

    const text = env.cli(["extension", "doctor"]);
    assert.equal(text.status, 0, text.stdout + text.stderr);
    assert.match(text.stdout, /engine mismatch/);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});
