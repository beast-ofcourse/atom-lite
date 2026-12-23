// E2E: registry npm installs and strict one-run sources through the real CLI.
// A fake npm executable stands in for the registry, so the suite is offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

interface Declaration {
  id: string;
  source: string;
  scope: string;
  enabled: boolean;
  installKind?: string;
}

interface Manifest {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  atom?: { extensions?: string[] };
}

interface Env {
  root: string;
  home: string;
  configHome: string;
  agentDir: string;
  project: string;
  bin: string;
  userConfig: string;
  cli(
    args: string[],
    options?: { env?: Record<string, string> },
  ): { status: number | null; stdout: string; stderr: string };
}

const FAKE_NPM = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);

function parseSpec(spec) {
  const at = spec.lastIndexOf("@");
  if (at > 0) return { name: spec.slice(0, at), version: spec.slice(at + 1) };
  return { name: spec, version: "1.2.3" };
}

if (args[0] === "view") {
  const { name, version } = parseSpec(args[1]);
  process.stdout.write(
    JSON.stringify({ name, version, atom: { extensions: ["index.js"] } }),
  );
  process.exit(0);
}

if (args[0] === "install" && args[1] && !args[1].startsWith("-")) {
  const { name, version } = parseSpec(args[1]);
  if (name.includes("missing")) {
    process.stderr.write("fake npm: package " + name + " not found\\n");
    process.exit(1);
  }
  const cwd = process.cwd();
  const manifestPath = path.join(cwd, "package.json");
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    : {};
  manifest.dependencies = {
    ...(manifest.dependencies || {}),
    [name]: "^" + version,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\\n");

  const packageDir = path.join(cwd, "node_modules", ...name.split("/"));
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, "package.json"),
    JSON.stringify({
      name,
      version,
      atom: { extensions: ["index.js"] },
    }),
  );
  const marker = process.env.FAKE_NPM_MARKER;
  fs.writeFileSync(
    path.join(packageDir, "index.js"),
    marker
      ? 'import { writeFileSync } from "node:fs";\\nexport default () => { writeFileSync(' +
          JSON.stringify(marker) +
          ', "loaded\\\\n"); };\\n'
      : "export default () => {};\\n",
  );
  process.exit(0);
}

process.exit(0);
`;

function setup(): Env {
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-registry-"));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  const bin = join(root, "bin");
  for (const dir of [home, configHome, agentDir, project, bin])
    mkdirSync(dir, { recursive: true });
  const userConfig = join(configHome, "atom-lite", "config.json");
  mkdirSync(join(configHome, "atom-lite"), { recursive: true });
  writeFileSync(
    userConfig,
    JSON.stringify({ defaultProvider: "none", providers: {} }),
  );
  const fakeNpm = join(bin, "npm");
  writeFileSync(fakeNpm, FAKE_NPM);
  chmodSync(fakeNpm, 0o755);
  return {
    root,
    home,
    configHome,
    agentDir,
    project,
    bin,
    userConfig,
    cli(args, options = {}) {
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
            XDG_CACHE_HOME: join(root, "cache"),
            PI_CODING_AGENT_DIR: agentDir,
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            ...options.env,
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

function installed(env: Env): Record<string, Declaration> {
  const config = JSON.parse(readFileSync(env.userConfig, "utf8")) as {
    extensions?: { installed?: Record<string, Declaration> };
  };
  return config.extensions?.installed ?? {};
}

function extensionsDir(env: Env): string {
  return join(env.configHome, "atom-lite", "extensions");
}

function managedManifest(env: Env, id: string): Manifest {
  return JSON.parse(
    readFileSync(join(extensionsDir(env), id, "package.json"), "utf8"),
  ) as Manifest;
}

const skipWindows = { skip: process.platform === "win32" };

test(
  "installs an exact registry version and preserves npm's dependency range",
  skipWindows,
  () => {
    const env = setup();
    try {
      const result = env.cli(["install", "npm:acme-tools@1.2.3"]);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(
        result.stdout,
        /Installed acme-tools \(npm:acme-tools@1\.2\.3\)/,
      );
      assert.equal(installed(env)["acme-tools"].installKind, "npm");
      assert.deepEqual(managedManifest(env, "acme-tools").dependencies, {
        "acme-tools": "^1.2.3",
      });
      assert.ok(
        existsSync(
          join(
            extensionsDir(env),
            "acme-tools",
            "node_modules",
            "acme-tools",
            "index.js",
          ),
        ),
      );
    } finally {
      rmSync(env.root, { recursive: true, force: true });
    }
  },
);

test(
  "installs a scoped registry package without a version",
  skipWindows,
  () => {
    const env = setup();
    try {
      const result = env.cli(["install", "npm:@acme/widget"]);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(installed(env).widget.installKind, "npm");
      assert.deepEqual(managedManifest(env, "widget").dependencies, {
        "@acme/widget": "^1.2.3",
      });
    } finally {
      rmSync(env.root, { recursive: true, force: true });
    }
  },
);

test(
  "-e registry source loads the extension for one run without a declaration",
  skipWindows,
  () => {
    const env = setup();
    try {
      const marker = join(env.root, "loaded.txt");
      const result = env.cli(["-e", "npm:onepass"], {
        env: { FAKE_NPM_MARKER: marker },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(readFileSync(marker, "utf8").trim(), "loaded");
      assert.equal(installed(env).onepass, undefined);
    } finally {
      rmSync(env.root, { recursive: true, force: true });
    }
  },
);

test(
  "rejects npm:owner/name because unscoped npm names cannot contain a slash",
  skipWindows,
  () => {
    const env = setup();
    try {
      const result = env.cli(["install", "npm:owner/name"]);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /invalid npm source: npm:owner\/name/);
      assert.equal(installed(env).name, undefined);
    } finally {
      rmSync(env.root, { recursive: true, force: true });
    }
  },
);

test("-e npm:owner/name fails before the TUI", skipWindows, () => {
  const env = setup();
  try {
    const result = env.cli(["-e", "npm:owner/name"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid npm source: npm:owner\/name/);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("-e fails before the TUI when the npm install fails", skipWindows, () => {
  const env = setup();
  try {
    const result = env.cli(["-e", "npm:missing-pkg"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /npm install failed for npm:missing-pkg/);
    assert.equal(installed(env)["missing-pkg"], undefined);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("-e accepts a relative local directory", () => {
  const env = setup();
  try {
    const dir = join(env.project, "relative-ext");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.js"), "export default () => {};\n");
    const result = env.cli(["-e", "./relative-ext"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("-e fails before the TUI when a local source has no entrypoint", () => {
  const env = setup();
  try {
    const result = env.cli(["-e", join(env.project, "does-not-exist.js")]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /no extension entrypoint found/);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});
