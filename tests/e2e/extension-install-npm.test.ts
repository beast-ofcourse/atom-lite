// E2E: npm extension install, pins, update and one-run cache through the real
// CLI. Every fixture is local so the suite never reaches a registry.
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
writeFileSync(userConfig, JSON.stringify({ defaultProvider: "none", providers: {} }));

function cli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    [join(process.cwd(), "dist", "cli", "main.js"), ...args],
    {
      cwd: options.cwd ?? project,
      env: {
        ...process.env,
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
}

function raw(path: string): Record<string, any> {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

function installed(): Record<string, any> {
  return raw(userConfig).extensions?.installed ?? {};
}

function packageFixture(name: string, version: string, dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name,
      version,
      atom: {
        extensions: ["index.js"],
        permissions: { session: { read: true } },
      },
    }),
  );
  writeFileSync(join(dir, "index.js"), "export default () => {};\n");
  return dir;
}

test("installs a scoped npm package from a local file spec", () => {
  const source = packageFixture("@acme/widget", "1.0.0", join(fixtures, "widget"));
  const result = cli(["extension", "install", `npm:file:${source}`]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Installing npm:file:/);
  assert.match(result.stdout, /Installed widget \(/);
  const record = installed().widget;
  assert.ok(record, JSON.stringify(installed()));
  assert.equal(record.installKind, "npm");
  assert.equal(record.source, `npm:file:${source}`);
  assert.ok(existsSync(join(userConfig.replace(/config\.json$/, ""), "extensions", "widget", "node_modules", "@acme", "widget", "package.json")));
});

function packFixture(dir: string): string {
  const result = spawnSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["pack", dir, "--pack-destination", fixtures],
    { encoding: "utf8", timeout: 30000, cwd: fixtures },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const name = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name as string;
  return join(fixtures, `${name.replace(/^@/, "").replace("/", "-")}-2.0.0.tgz`);
}

test("tarball specs are pinned and bare specs are auto-detected as npm", () => {
  const dir = packageFixture("@acme/gadget", "2.0.0", join(fixtures, "gadget"));
  const tarball = packFixture(dir);
  const result = cli(["extension", "install", `npm:file:${tarball}`]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const record = installed().gadget;
  assert.equal(record.installKind, "npm");
  assert.equal(record.pin, "2.0.0");

  const list = cli(["extension", "list"]);
  assert.match(list.stdout, /gadget.*2\.0\.0/);

  const preview = cli(["extension", "install", "--dry-run", "@acme/other@1.2.3"]);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /Would install other \(/);
  assert.equal(installed().other, undefined);
});

test("directory specs stay unpinned and duplicates are detected before npm runs", () => {
  const source = packageFixture("tracker", "1.0.0", join(fixtures, "tracker"));
  const spec = `npm:file:${source}`;
  const first = cli(["extension", "install", spec]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(installed().tracker.pin, undefined);

  const again = cli(["extension", "install", spec]);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /already installed/);

  const other = packageFixture("tracker", "9.9.9", join(fixtures, "tracker-other"));
  const conflict = cli(["extension", "install", `npm:file:${other}`]);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /different source/);
});

test("install scripts run only with --allow-scripts", () => {
  function scripted(name: string, dir: string): string {
    packageFixture(name, "1.0.0", dir);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    manifest.scripts = {
      postinstall: "node -e \"require('node:fs').writeFileSync('ran.txt','yes')\"",
    };
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
    const packed = spawnSync(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["pack", dir, "--pack-destination", fixtures],
      { encoding: "utf8", timeout: 30000, cwd: fixtures },
    );
    assert.equal(packed.status, 0, packed.stdout + packed.stderr);
    return join(
      fixtures,
      `${name.replace(/^@/, "").replace("/", "-")}-1.0.0.tgz`,
    );
  }
  const blocked = scripted("@acme/hooks", join(fixtures, "hooks"));
  const allowed = scripted("@acme/hooks-allowed", join(fixtures, "hooks-allowed"));
  const extensionsDir = join(userConfig.replace(/config\.json$/, ""), "extensions");

  const first = cli(["extension", "install", `npm:file:${blocked}`]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(
    existsSync(join(extensionsDir, "hooks", "node_modules", "@acme", "hooks", "ran.txt")),
    false,
  );

  const second = cli(["extension", "install", "--allow-scripts", `npm:file:${allowed}`]);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.ok(
    existsSync(join(extensionsDir, "hooks-allowed", "node_modules", "@acme", "hooks-allowed", "ran.txt")),
  );
});

test("update reports before/after, no-op, and --all", () => {
  const source = packageFixture("changer", "1.0.0", join(fixtures, "changer"));
  const spec = `npm:file:${source}`;
  const install = cli(["extension", "install", spec]);
  assert.equal(install.status, 0, install.stdout + install.stderr);

  const manifestPath = join(source, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.version = "1.1.0";
  writeFileSync(manifestPath, JSON.stringify(manifest));

  const changed = cli(["extension", "update", "changer"]);
  assert.equal(changed.status, 0, changed.stdout + changed.stderr);
  assert.match(changed.stdout, /Updated changer: 1\.0\.0 -> 1\.1\.0/);
  assert.equal(installed().changer.source, spec);

  const noChange = cli(["extension", "update", "changer"]);
  assert.equal(noChange.status, 0, noChange.stdout + noChange.stderr);
  assert.match(noChange.stdout, /changer is already up to date/);

  const second = packageFixture("changer-two", "1.0.0", join(fixtures, "changer-two"));
  assert.equal(cli(["extension", "install", `npm:file:${second}`]).status, 0);
  const secondManifest = join(second, "package.json");
  const secondRaw = JSON.parse(readFileSync(secondManifest, "utf8"));
  secondRaw.version = "2.0.0";
  writeFileSync(secondManifest, JSON.stringify(secondRaw));

  const all = cli(["extension", "update", "--all"]);
  assert.equal(all.status, 0, all.stdout + all.stderr);
  assert.match(all.stdout, /Updated changer-two: 1\.0\.0 -> 2\.0\.0/);
  assert.match(all.stdout, /changer is already up to date/);
  assert.match(all.stdout, /gadget is already up to date \(pinned to 2\.0\.0\)/);
});

test("failed update keeps the previous install and reports recovery", () => {
  const source = join(fixtures, "changer");
  const target = join(userConfig.replace(/config\.json$/, ""), "extensions", "changer");
  const hidden = join(fixtures, "changer-hidden");
  renameSync(source, hidden);

  const failed = cli(["extension", "update", "changer"]);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /update failed for changer/);
  assert.match(failed.stderr, /npm:file:/);
  assert.match(failed.stderr, /reinstall|repin/);
  assert.ok(existsSync(join(target, "package.json")));
  assert.ok(installed().changer);

  renameSync(hidden, source);
});

test("offline update skips with a warning and keeps the install", () => {
  const before = installed().changer;
  const offline = cli(["extension", "update", "changer"], {
    env: { npm_config_offline: "true" },
  });
  assert.equal(offline.status, 0, offline.stdout + offline.stderr);
  assert.match(offline.stderr, /skipping changer: offline/);
  assert.deepEqual(installed().changer, before);
});

test("a missing install directory is reported and reinstalled without dropping the declaration", () => {
  const source = join(fixtures, "widget");
  const target = join(userConfig.replace(/config\.json$/, ""), "extensions", "widget");
  rmSync(target, { recursive: true, force: true });

  const doctor = JSON.parse(cli(["extension", "doctor", "--json"]).stdout);
  const widget = doctor.find((record: any) => record.id === "widget");
  assert.ok(widget);
  assert.equal(widget.status, "skipped");
  assert.match(widget.error, /install directory is missing/);
  assert.ok(installed().widget);

  const reinstall = cli(["extension", "install", `npm:file:${source}`]);
  assert.equal(reinstall.status, 0, reinstall.stdout + reinstall.stderr);
  assert.ok(existsSync(join(target, "node_modules", "@acme", "widget", "package.json")));
});

const oneRunCache = join(root, "cache", "atom-lite", "one-run");

function cachedManifest(match: string): Record<string, any> {
  for (const entry of readdirSync(oneRunCache)) {
    for (const id of readdirSync(join(oneRunCache, entry))) {
      const path = join(oneRunCache, entry, id, "package.json");
      if (!existsSync(path)) continue;
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      if (JSON.stringify(manifest.dependencies ?? {}).includes(match)) {
        return manifest;
      }
    }
  }
  assert.fail(`no one-run cache entry for ${match}`);
}

test("-e npm sources are cached for one run and refreshed when unpinned", () => {
  const dir = packageFixture("onepass", "1.0.0", join(fixtures, "onepass"));
  const run = cli(["extension", "doctor", "--json", "-e", `npm:file:${dir}`]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const records = JSON.parse(run.stdout);
  assert.ok(records.find((record: any) => record.id === "onepass"));
  assert.equal(installed().onepass, undefined);
  assert.equal(cachedManifest("onepass").version, "1.0.0");

  const manifestPath = join(dir, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.version = "2.0.0";
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const again = cli(["extension", "doctor", "--json", "-e", `npm:file:${dir}`]);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(cachedManifest("onepass").version, "2.0.0");
});

test("pinned one-run sources skip refresh", () => {
  const dir = packageFixture("@acme/onepin", "3.0.0", join(fixtures, "onepin"));
  let packed = spawnSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["pack", dir, "--pack-destination", fixtures],
    { encoding: "utf8", timeout: 30000, cwd: fixtures },
  );
  assert.equal(packed.status, 0, packed.stdout + packed.stderr);
  const tarball = join(fixtures, "acme-onepin-3.0.0.tgz");
  const spec = `npm:file:${tarball}`;

  const first = cli(["extension", "doctor", "--json", "-e", spec]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(cachedManifest("onepin-3.0.0.tgz").version, "3.0.0");

  const manifestPath = join(dir, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.version = "4.0.0";
  writeFileSync(manifestPath, JSON.stringify(manifest));
  packed = spawnSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["pack", dir, "--pack-destination", fixtures],
    { encoding: "utf8", timeout: 30000, cwd: fixtures },
  );
  assert.equal(packed.status, 0, packed.stdout + packed.stderr);
  cpSync(join(fixtures, "acme-onepin-4.0.0.tgz"), tarball);

  const second = cli(["extension", "doctor", "--json", "-e", spec]);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(cachedManifest("onepin-3.0.0.tgz").version, "3.0.0");
  assert.equal(installed().onepin, undefined);
});

test("-e with a local path keeps path semantics", () => {
  const dir = join(fixtures, "one-path");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.js"), "export default () => {};\n");
  const before = readdirSync(oneRunCache).length;
  const result = cli(["extension", "doctor", "--json", "-e", dir]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const records = JSON.parse(result.stdout);
  assert.ok(records.find((record: any) => record.id === "one-path"));
  assert.equal(readdirSync(oneRunCache).length, before);
});
