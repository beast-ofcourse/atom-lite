// E2E: npm extension install, pins, update, self-heal, one-run cache and
// manifest preservation through the real CLI. Fixtures are local; no registry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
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
  pin?: string;
}

interface DoctorRecord {
  id: string;
  status: string;
  error?: string;
  warnings?: string[];
}

interface Manifest {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  atom?: {
    extensions?: string[];
    engines?: Record<string, string>;
    capabilities?: string[];
  };
}

interface Config {
  extensions?: { installed?: Record<string, Declaration> };
}

interface Env {
  root: string;
  home: string;
  configHome: string;
  agentDir: string;
  project: string;
  fixtures: string;
  cacheDir: string;
  userConfig: string;
  oneRunCache: string;
  cli(
    args: string[],
    options?: { env?: Record<string, string> },
  ): { status: number | null; stdout: string; stderr: string };
}

function setup(): Env {
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-npm-"));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  const fixtures = join(root, "fixtures");
  const cacheDir = join(root, "npm-cache");
  for (const dir of [home, configHome, agentDir, project, fixtures, cacheDir])
    mkdirSync(dir, { recursive: true });
  const userConfig = join(configHome, "atom-lite", "config.json");
  mkdirSync(join(configHome, "atom-lite"), { recursive: true });
  writeFileSync(
    userConfig,
    JSON.stringify({ defaultProvider: "none", providers: {} }),
  );
  return {
    root,
    home,
    configHome,
    agentDir,
    project,
    fixtures,
    cacheDir,
    userConfig,
    oneRunCache: join(root, "cache", "atom-lite", "one-run"),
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
            npm_config_cache: cacheDir,
            npm_config_audit: "false",
            npm_config_fund: "false",
            npm_config_update_notifier: "false",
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
  const config = JSON.parse(readFileSync(env.userConfig, "utf8")) as Config;
  return config.extensions?.installed ?? {};
}

function packageFixture(
  name: string,
  version: string,
  dir: string,
  atom: Record<string, unknown> = {
    extensions: ["index.js"],
    permissions: { session: { read: true } },
  },
): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name, version, atom }),
  );
  writeFileSync(join(dir, "index.js"), "export default () => {};\n");
  return dir;
}

function packFixture(env: Env, dir: string): string {
  const result = spawnSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["pack", dir, "--pack-destination", env.fixtures],
    { encoding: "utf8", timeout: 30000, cwd: env.fixtures },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const manifest = JSON.parse(
    readFileSync(join(dir, "package.json"), "utf8"),
  ) as Manifest;
  const name = manifest.name ?? "";
  return join(
    env.fixtures,
    `${name.replace(/^@/, "").replace("/", "-")}-${manifest.version}.tgz`,
  );
}

function extensionsDir(env: Env): string {
  return join(env.configHome, "atom-lite", "extensions");
}

test("installs a scoped npm package from a local file spec", () => {
  const env = setup();
  try {
    const source = packageFixture(
      "@acme/widget",
      "1.0.0",
      join(env.fixtures, "widget"),
    );
    const result = env.cli(["extension", "install", `npm:file:${source}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Installing npm:file:/);
    assert.match(result.stdout, /Installed widget \(/);
    const record = installed(env).widget;
    assert.ok(record, JSON.stringify(installed(env)));
    assert.equal(record.installKind, "npm");
    assert.equal(record.source, `npm:file:${source}`);
    assert.ok(
      existsSync(
        join(
          extensionsDir(env),
          "widget",
          "node_modules",
          "@acme",
          "widget",
          "package.json",
        ),
      ),
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("tarball specs are pinned and dry runs print resolved entrypoints and manifest", () => {
  const env = setup();
  try {
    const dir = packageFixture(
      "@acme/gadget",
      "2.0.0",
      join(env.fixtures, "gadget"),
    );
    const tarball = packFixture(env, dir);
    const result = env.cli(["extension", "install", `npm:file:${tarball}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(installed(env).gadget.pin, "2.0.0");
    assert.match(env.cli(["extension", "list"]).stdout, /gadget.*2\.0\.0/);

    const preview = env.cli(
      ["extension", "install", "--dry-run", "npm:file:" + dir],
      { env: { npm_config_offline: "true" } },
    );
    assert.equal(preview.status, 0, preview.stdout + preview.stderr);
    assert.match(preview.stdout, /Would install gadget \(/);
    assert.match(
      preview.stdout,
      /Entrypoints: node_modules\/@acme\/gadget\/index\.js/,
    );
    assert.match(preview.stdout, /Manifest: .*"extensions"/);
    assert.match(preview.stdout, /Scopes: session: read/);

    const bare = env.cli(
      ["extension", "install", "--dry-run", "@acme/other@1.2.3"],
      {
        env: { npm_config_offline: "true" },
      },
    );
    assert.equal(bare.status, 0, bare.stdout + bare.stderr);
    assert.match(bare.stdout, /Would install other \(/);
    assert.equal(installed(env).other, undefined);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("npm identity ignores version so the same package is a no-op", () => {
  const env = setup();
  try {
    const first = packageFixture(
      "tracker",
      "1.0.0",
      join(env.fixtures, "tracker"),
    );
    const spec = `npm:file:${first}`;
    assert.equal(env.cli(["extension", "install", spec]).status, 0);
    assert.equal(installed(env).tracker.pin, undefined);

    const again = env.cli(["extension", "install", spec]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /already installed/);

    const second = packageFixture(
      "tracker",
      "9.9.9",
      join(env.fixtures, "tracker-other"),
    );
    const samePackage = env.cli(["extension", "install", `npm:file:${second}`]);
    assert.equal(
      samePackage.status,
      0,
      samePackage.stdout + samePackage.stderr,
    );
    assert.match(samePackage.stdout, /already installed/);
    assert.equal(installed(env).tracker.source, spec);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("install scripts run only with --allow-scripts", () => {
  const env = setup();
  try {
    function scripted(name: string, dir: string): string {
      packageFixture(name, "1.0.0", dir);
      const manifest = JSON.parse(
        readFileSync(join(dir, "package.json"), "utf8"),
      ) as Manifest & {
        scripts?: Record<string, string>;
      };
      manifest.scripts = {
        postinstall:
          "node -e \"require('node:fs').writeFileSync('ran.txt','yes')\"",
      };
      writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
      return packFixture(env, dir);
    }
    const blocked = scripted("@acme/hooks", join(env.fixtures, "hooks"));
    const allowed = scripted(
      "@acme/hooks-allowed",
      join(env.fixtures, "hooks-allowed"),
    );

    const first = env.cli(["extension", "install", `npm:file:${blocked}`]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(
      existsSync(
        join(
          extensionsDir(env),
          "hooks",
          "node_modules",
          "@acme",
          "hooks",
          "ran.txt",
        ),
      ),
      false,
    );

    const second = env.cli([
      "extension",
      "install",
      "--allow-scripts",
      `npm:file:${allowed}`,
    ]);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.ok(
      existsSync(
        join(
          extensionsDir(env),
          "hooks-allowed",
          "node_modules",
          "@acme",
          "hooks-allowed",
          "ran.txt",
        ),
      ),
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("managed manifests preserve engines and capabilities so warnings fire", () => {
  const env = setup();
  try {
    const source = packageFixture(
      "old-engine",
      "1.0.0",
      join(env.fixtures, "old-engine"),
      {
        extensions: ["index.js"],
        engines: { "atom-lite": "0.0.1" },
        capabilities: ["session"],
      },
    );
    const result = env.cli(["extension", "install", `npm:file:${source}`]);
    assert.equal(result.status, 0, result.stdout + result.stderr);

    const managed = JSON.parse(
      readFileSync(
        join(extensionsDir(env), "old-engine", "package.json"),
        "utf8",
      ),
    ) as Manifest;
    assert.deepEqual(managed.atom?.engines, { "atom-lite": "0.0.1" });
    assert.deepEqual(managed.atom?.capabilities, ["session"]);

    const doctor = JSON.parse(
      env.cli(["extension", "doctor", "--json"]).stdout,
    ) as DoctorRecord[];
    const record = doctor.find((entry) => entry.id === "old-engine");
    assert.ok(record);
    assert.ok(
      record.warnings?.some((warning) => /engine mismatch/.test(warning)),
      JSON.stringify(record),
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("update reports before/after, no-op, and --all", () => {
  const env = setup();
  try {
    const source = packageFixture(
      "changer",
      "1.0.0",
      join(env.fixtures, "changer"),
    );
    const spec = `npm:file:${source}`;
    assert.equal(env.cli(["extension", "install", spec]).status, 0);

    const manifestPath = join(source, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
    manifest.version = "1.1.0";
    writeFileSync(manifestPath, JSON.stringify(manifest));

    const changed = env.cli(["extension", "update", "changer"]);
    assert.equal(changed.status, 0, changed.stdout + changed.stderr);
    assert.match(changed.stdout, /Updated changer: 1\.0\.0 -> 1\.1\.0/);
    assert.equal(installed(env).changer.source, spec);

    const noChange = env.cli(["extension", "update", "changer"]);
    assert.equal(noChange.status, 0, noChange.stdout + noChange.stderr);
    assert.match(noChange.stdout, /changer is already up to date/);

    const second = packageFixture(
      "changer-two",
      "1.0.0",
      join(env.fixtures, "changer-two"),
    );
    assert.equal(
      env.cli(["extension", "install", `npm:file:${second}`]).status,
      0,
    );
    const secondManifest = join(second, "package.json");
    const secondRaw = JSON.parse(
      readFileSync(secondManifest, "utf8"),
    ) as Manifest;
    secondRaw.version = "2.0.0";
    writeFileSync(secondManifest, JSON.stringify(secondRaw));

    const pinned = packageFixture(
      "@acme/gadget",
      "2.0.0",
      join(env.fixtures, "gadget"),
    );
    const tarball = packFixture(env, pinned);
    assert.equal(
      env.cli(["extension", "install", `npm:file:${tarball}`]).status,
      0,
    );

    const all = env.cli(["extension", "update", "--all"]);
    assert.equal(all.status, 0, all.stdout + all.stderr);
    assert.match(all.stdout, /Updated changer-two: 1\.0\.0 -> 2\.0\.0/);
    assert.match(all.stdout, /changer is already up to date/);
    assert.match(
      all.stdout,
      /gadget is already up to date \(pinned to 2\.0\.0\)/,
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("failed update keeps the install and reports the real fetch error", () => {
  const env = setup();
  try {
    const source = packageFixture(
      "changer",
      "1.0.0",
      join(env.fixtures, "changer"),
    );
    assert.equal(
      env.cli(["extension", "install", `npm:file:${source}`]).status,
      0,
    );
    const hidden = join(env.fixtures, "changer-hidden");
    renameSync(source, hidden);

    const failed = env.cli(["extension", "update", "changer"]);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /update failed for changer/);
    assert.match(failed.stderr, /npm:file:/);
    assert.match(failed.stderr, /repin/);
    assert.doesNotMatch(failed.stderr, /install directory is missing/);
    assert.ok(existsSync(join(extensionsDir(env), "changer", "package.json")));
    assert.ok(installed(env).changer);
    renameSync(hidden, source);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("update failure with a missing directory reports the recovery hint", () => {
  const env = setup();
  try {
    const source = packageFixture(
      "broken-target",
      "1.0.0",
      join(env.fixtures, "broken-target"),
    );
    assert.equal(
      env.cli(["extension", "install", `npm:file:${source}`]).status,
      0,
    );
    rmSync(join(extensionsDir(env), "broken-target"), {
      recursive: true,
      force: true,
    });
    const hidden = join(env.fixtures, "broken-target-hidden");
    renameSync(source, hidden);

    const failed = env.cli(["extension", "update", "broken-target"]);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /install directory is missing/);
    assert.match(failed.stderr, /repin/);
    renameSync(hidden, source);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("offline update skips with a warning and keeps the install", () => {
  const env = setup();
  try {
    const source = packageFixture(
      "changer",
      "1.0.0",
      join(env.fixtures, "changer"),
    );
    assert.equal(
      env.cli(["extension", "install", `npm:file:${source}`]).status,
      0,
    );
    const before = installed(env).changer;
    const offline = env.cli(["extension", "update", "changer"], {
      env: { npm_config_offline: "true" },
    });
    assert.equal(offline.status, 0, offline.stdout + offline.stderr);
    assert.match(offline.stderr, /skipping changer: offline/);
    assert.deepEqual(installed(env).changer, before);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("doctor repairs a missing npm install from its recorded source", () => {
  const env = setup();
  try {
    const source = packageFixture(
      "@acme/widget",
      "1.0.0",
      join(env.fixtures, "widget"),
    );
    const spec = `npm:file:${source}`;
    assert.equal(env.cli(["extension", "install", spec]).status, 0);
    const target = join(extensionsDir(env), "widget");
    rmSync(target, { recursive: true, force: true });

    const doctor = JSON.parse(
      env.cli(["extension", "doctor", "--json"]).stdout,
    ) as DoctorRecord[];
    const widget = doctor.find((record) => record.id === "widget");
    assert.ok(widget, "declaration must survive a missing install directory");
    assert.notEqual(widget.status, "skipped");
    assert.ok(
      existsSync(
        join(target, "node_modules", "@acme", "widget", "package.json"),
      ),
    );
    assert.equal(installed(env).widget.source, spec);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

function cachedManifest(env: Env, match: string): Manifest {
  for (const entry of readdirSync(env.oneRunCache)) {
    for (const id of readdirSync(join(env.oneRunCache, entry))) {
      const path = join(env.oneRunCache, entry, id, "package.json");
      if (!existsSync(path)) continue;
      const manifest = JSON.parse(readFileSync(path, "utf8")) as Manifest;
      if (JSON.stringify(manifest.dependencies ?? {}).includes(match)) {
        return manifest;
      }
    }
  }
  assert.fail(`no one-run cache entry for ${match}`);
}

test("-e npm sources are cached for one run and refreshed when unpinned", () => {
  const env = setup();
  try {
    const dir = packageFixture(
      "onepass",
      "1.0.0",
      join(env.fixtures, "onepass"),
    );
    const run = env.cli(["-e", `npm:file:${dir}`]);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(installed(env).onepass, undefined);
    assert.equal(cachedManifest(env, "onepass").version, "1.0.0");

    const manifestPath = join(dir, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
    manifest.version = "2.0.0";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const again = env.cli(["-e", `npm:file:${dir}`]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(cachedManifest(env, "onepass").version, "2.0.0");
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("pinned one-run sources skip refresh", () => {
  const env = setup();
  try {
    const dir = packageFixture(
      "@acme/onepin",
      "3.0.0",
      join(env.fixtures, "onepin"),
    );
    let packed = spawnSync(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["pack", dir, "--pack-destination", env.fixtures],
      { encoding: "utf8", timeout: 30000, cwd: env.fixtures },
    );
    assert.equal(packed.status, 0, packed.stdout + packed.stderr);
    const tarball = join(env.fixtures, "acme-onepin-3.0.0.tgz");
    const spec = `npm:file:${tarball}`;

    const first = env.cli(["-e", spec]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(cachedManifest(env, "onepin-3.0.0.tgz").version, "3.0.0");

    const manifestPath = join(dir, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
    manifest.version = "4.0.0";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    packed = spawnSync(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["pack", dir, "--pack-destination", env.fixtures],
      { encoding: "utf8", timeout: 30000, cwd: env.fixtures },
    );
    assert.equal(packed.status, 0, packed.stdout + packed.stderr);
    cpSync(join(env.fixtures, "acme-onepin-4.0.0.tgz"), tarball);

    const second = env.cli(["-e", spec]);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.equal(cachedManifest(env, "onepin-3.0.0.tgz").version, "3.0.0");
    assert.equal(installed(env).onepin, undefined);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("-e with a local path keeps path semantics", () => {
  const env = setup();
  try {
    const dir = join(env.fixtures, "one-path");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.js"), "export default () => {};\n");
    const result = env.cli(["-e", dir]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(existsSync(env.oneRunCache), false);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});
