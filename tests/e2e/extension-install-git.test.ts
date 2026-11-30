// E2E: git extension install, pins, update, one-run cache and failure cleanup
// through the real CLI. Git URLs are rewritten to local bare repositories, so
// the suite never reaches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "atom-e2e-git-"));
const home = join(root, "home");
const configHome = join(root, "config");
const cacheHome = join(root, "cache");
const agentDir = join(root, "agent");
const project = join(root, "project");
const remotes = join(root, "remotes");
const work = join(root, "work");
for (const dir of [home, configHome, cacheHome, agentDir, project])
  mkdirSync(dir, { recursive: true });
mkdirSync(join(configHome, "atom-lite"), { recursive: true });
const userConfig = join(configHome, "atom-lite", "config.json");
writeFileSync(
  userConfig,
  JSON.stringify({ defaultProvider: "none", providers: {} }),
);
writeFileSync(
  join(home, ".gitconfig"),
  [
    `[url "file://${remotes}/"]`,
    "\tinsteadOf = https://example.test/",
    `[url "file://${remotes}/"]`,
    "\tinsteadOf = git@example.test:",
    "",
  ].join("\n"),
);

const env = {
  HOME: home,
  XDG_CONFIG_HOME: configHome,
  XDG_CACHE_HOME: cacheHome,
  PI_CODING_AGENT_DIR: agentDir,
  GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
  GIT_AUTHOR_NAME: "E2E",
  GIT_AUTHOR_EMAIL: "e2e@example.test",
  GIT_COMMITTER_NAME: "E2E",
  GIT_COMMITTER_EMAIL: "e2e@example.test",
  npm_config_cache: join(root, "npm-cache"),
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_update_notifier: "false",
};

function cli(
  args: string[],
  extra: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    [join(process.cwd(), "dist", "cli", "main.js"), ...args],
    {
      cwd: project,
      env: { ...process.env, ...env, ...extra },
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

function git(args: string[], cwd = root): string {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
  return (result.stdout ?? "").trim();
}

function makeRepo(name: string, marker: string): string {
  const bare = join(remotes, `${name}.git`);
  mkdirSync(dirname(bare), { recursive: true });
  git(["init", "--bare", "-q", bare]);
  const source = join(work, name);
  git(["clone", "-q", bare, source]);
  writeFileSync(join(source, "index.js"), "export default () => {};\n");
  writeFileSync(join(source, "marker.txt"), `${marker}\n`);
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({
      name,
      version: "1.0.0",
      atom: { extensions: ["index.js"] },
    }),
  );
  git(["add", "."], source);
  git(["commit", "-q", "-m", "initial"], source);
  git(["push", "-q", "origin", "HEAD"], source);
  return source;
}

function commitMarker(source: string, marker: string): string {
  writeFileSync(join(source, "marker.txt"), `${marker}\n`);
  git(["add", "marker.txt"], source);
  git(["commit", "-q", "-m", `marker ${marker}`], source);
  git(["push", "-q", "origin", "HEAD"], source);
  return git(["rev-parse", "HEAD"], source).slice(0, 7);
}

function installed(): Record<string, any> {
  const raw = JSON.parse(readFileSync(userConfig, "utf8"));
  return raw.extensions?.installed ?? {};
}

const userDir = join(configHome, "atom-lite", "extensions");
const oneRunCache = join(cacheHome, "atom-lite", "one-run");

function cachedMarker(match: string): string {
  for (const entry of readdirSync(oneRunCache)) {
    for (const id of readdirSync(join(oneRunCache, entry))) {
      const marker = join(oneRunCache, entry, id, "marker.txt");
      if (existsSync(marker)) {
        const content = readFileSync(marker, "utf8").trim();
        if (content.includes(match)) return content;
      }
    }
  }
  assert.fail(`no one-run cache entry with marker ${match}`);
}

test("installs git shorthand, HTTPS and SSH URL forms", () => {
  makeRepo("short", "short-v1");
  makeRepo("httpsform", "https-v1");
  makeRepo("scpform", "scp-v1");
  const shorthand = cli(["extension", "install", "git:example.test/short.git"]);
  assert.equal(shorthand.status, 0, shorthand.stdout + shorthand.stderr);
  assert.match(shorthand.stdout, /Installed short \(git:/);
  const https = cli([
    "extension",
    "install",
    "https://example.test/httpsform.git",
  ]);
  assert.equal(https.status, 0, https.stdout + https.stderr);
  assert.match(https.stdout, /Installed httpsform \(https:/);
  const ssh = cli(["extension", "install", "git@example.test:scpform.git"]);
  assert.equal(ssh.status, 0, ssh.stdout + ssh.stderr);
  assert.match(ssh.stdout, /Installed scpform \(git@/);
  for (const id of ["short", "httpsform", "scpform"]) {
    assert.equal(installed()[id].installKind, "git");
    assert.ok(existsSync(join(userDir, id, "index.js")));
  }
});

test("SSH and HTTPS forms of one repository deduplicate", () => {
  makeRepo("dupe", "dupe-v1");
  const first = cli(["extension", "install", "https://example.test/dupe.git"]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const again = cli(["extension", "install", "git@example.test:dupe.git"]);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /already installed/);
  assert.equal(installed().dupe.source, "https://example.test/dupe.git");
});

test("tag and commit refs are pinned and skipped on update", () => {
  const source = makeRepo("tagged", "tagged-v1");
  git(["tag", "v1.0.0"], source);
  git(["push", "-q", "origin", "v1.0.0"], source);
  const tagged = cli([
    "extension",
    "install",
    "https://example.test/tagged.git#v1.0.0",
  ]);
  assert.equal(tagged.status, 0, tagged.stdout + tagged.stderr);
  assert.equal(installed().tagged.pin, "v1.0.0");
  commitMarker(source, "tagged-v2");
  const update = cli(["extension", "update", "tagged"]);
  assert.equal(update.status, 0, update.stdout + update.stderr);
  assert.match(update.stdout, /already up to date \(pinned to v1\.0\.0\)/);
  assert.equal(
    readFileSync(join(userDir, "tagged", "marker.txt"), "utf8").trim(),
    "tagged-v1",
  );

  const commit = makeRepo("committed", "commit-v1");
  const sha = git(["rev-parse", "HEAD"], commit).slice(0, 8);
  const installedCommit = cli([
    "extension",
    "install",
    `git@example.test:committed.git@${sha}`,
  ]);
  assert.equal(
    installedCommit.status,
    0,
    installedCommit.stdout + installedCommit.stderr,
  );
  assert.equal(installed().committed.pin, sha);
});

test("branches track on update and report before and after", () => {
  const source = makeRepo("branchy", "branchy-v1");
  const first = cli([
    "extension",
    "install",
    "https://example.test/branchy.git",
  ]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(installed().branchy.pin, undefined);
  const before = git(["rev-parse", "HEAD"], source).slice(0, 7);
  const after = commitMarker(source, "branchy-v2");
  const update = cli(["extension", "update", "branchy"]);
  assert.equal(update.status, 0, update.stdout + update.stderr);
  assert.match(
    update.stdout,
    new RegExp(`Updated branchy: ${before} -> ${after}`),
  );
  assert.equal(
    readFileSync(join(userDir, "branchy", "marker.txt"), "utf8").trim(),
    "branchy-v2",
  );
});

test("failed clone removes the partial install directory", () => {
  const failed = cli([
    "extension",
    "install",
    "https://example.test/missing.git",
  ]);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /clone failed|fatal|not found|does not appear/i);
  assert.equal(existsSync(join(userDir, "missing")), false);
  assert.equal(installed().missing, undefined);
});

test("installs declared runtime dependencies offline", () => {
  const source = makeRepo("withdeps", "deps-v1");
  mkdirSync(join(source, "vendor", "helper"), { recursive: true });
  writeFileSync(
    join(source, "vendor", "helper", "package.json"),
    JSON.stringify({ name: "helper", version: "1.0.0", main: "index.js" }),
  );
  writeFileSync(
    join(source, "vendor", "helper", "index.js"),
    "module.exports = {};\n",
  );
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({
      name: "withdeps",
      version: "1.0.0",
      dependencies: { helper: "file:./vendor/helper" },
      atom: { extensions: ["index.js"] },
    }),
  );
  git(["add", "."], source);
  git(["commit", "-q", "-m", "add dependency"], source);
  git(["push", "-q", "origin", "HEAD"], source);
  const result = cli([
    "extension",
    "install",
    "https://example.test/withdeps.git",
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(
    existsSync(
      join(userDir, "withdeps", "node_modules", "helper", "package.json"),
    ),
  );
});

test("offline update skips with a warning", () => {
  makeRepo("offline", "offline-v1");
  const first = cli([
    "extension",
    "install",
    "https://example.test/offline.git",
  ]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const update = cli(["extension", "update", "offline"], {
    npm_config_offline: "true",
  });
  assert.equal(update.status, 0, update.stdout + update.stderr);
  assert.match(update.stderr, /skipping offline: offline/);
});

test("-e git sources are cached for one run and refreshed when unpinned", () => {
  const source = makeRepo("onecache", "cache-v1");
  const first = cli([
    "extension",
    "doctor",
    "--json",
    "-e",
    "https://example.test/onecache.git",
  ]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const records = JSON.parse(first.stdout);
  assert.ok(records.find((record: any) => record.id === "onecache"));
  assert.equal(installed().onecache, undefined);
  assert.equal(cachedMarker("cache-v1"), "cache-v1");

  commitMarker(source, "cache-v2");
  const again = cli([
    "extension",
    "doctor",
    "--json",
    "-e",
    "https://example.test/onecache.git",
  ]);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(cachedMarker("cache-v2"), "cache-v2");
});

test("-e pinned git sources skip refresh", () => {
  const source = makeRepo("onepin", "pin-v1");
  git(["tag", "v1.0.0"], source);
  git(["push", "-q", "origin", "v1.0.0"], source);
  const spec = "https://example.test/onepin.git#v1.0.0";
  const first = cli(["extension", "doctor", "--json", "-e", spec]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(cachedMarker("pin-v1"), "pin-v1");

  commitMarker(source, "pin-v2");
  const again = cli(["extension", "doctor", "--json", "-e", spec]);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(cachedMarker("pin-v1"), "pin-v1");
  assert.equal(installed().onepin, undefined);
});

test("-e with a local path keeps path semantics", () => {
  const dir = join(work, "localpath");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.js"), "export default () => {};\n");
  const before = readdirSync(oneRunCache).length;
  const result = cli(["extension", "doctor", "--json", "-e", dir]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const records = JSON.parse(result.stdout);
  assert.ok(records.find((record: any) => record.id === "localpath"));
  assert.equal(readdirSync(oneRunCache).length, before);
});
