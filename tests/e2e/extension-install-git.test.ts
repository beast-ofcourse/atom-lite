// E2E: git extension install, pins, update, self-heal, one-run cache and
// source-manifest scopes through the real CLI. Git URLs are rewritten to local
// bare repositories, so the suite never reaches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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
}

interface Config {
  extensions?: { installed?: Record<string, Declaration> };
}

interface Env {
  root: string;
  home: string;
  configHome: string;
  cacheHome: string;
  agentDir: string;
  project: string;
  remotes: string;
  work: string;
  userConfig: string;
  userDir: string;
  oneRunCache: string;
  env: Record<string, string>;
  cli(
    args: string[],
    extra?: Record<string, string>,
  ): {
    status: number | null;
    stdout: string;
    stderr: string;
  };
  git(args: string[], cwd?: string): string;
  makeRepo(
    name: string,
    marker: string,
    atom?: Record<string, unknown>,
  ): string;
  installed(): Record<string, Declaration>;
  installedProject(): Record<string, Declaration>;
}

function setup(): Env {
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
      "\tinsteadOf = https://github.com/",
      `[url "file://${remotes}/"]`,
      "\tinsteadOf = git@example.test:",
      "",
    ].join("\n"),
  );
  const env: Record<string, string> = {
    ATOM_LITE_TELEMETRY: "0",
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
  const api: Env = {
    root,
    home,
    configHome,
    cacheHome,
    agentDir,
    project,
    remotes,
    work,
    userConfig,
    userDir: join(configHome, "atom-lite", "extensions"),
    oneRunCache: join(cacheHome, "atom-lite", "one-run"),
    env,
    cli(args, extra = {}) {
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
    },
    git,
    makeRepo(name, marker, atom = { extensions: ["index.js"] }) {
      const bare = join(remotes, `${name}.git`);
      mkdirSync(dirname(bare), { recursive: true });
      git(["init", "--bare", "-q", bare]);
      const source = join(work, name);
      git(["clone", "-q", bare, source]);
      writeFileSync(join(source, "index.js"), "export default () => {};\n");
      writeFileSync(join(source, "marker.txt"), `${marker}\n`);
      writeFileSync(
        join(source, "package.json"),
        JSON.stringify({ name, version: "1.0.0", atom }),
      );
      git(["add", "."], source);
      git(["commit", "-q", "-m", "initial"], source);
      git(["push", "-q", "origin", "HEAD"], source);
      return source;
    },
    installed() {
      const config = JSON.parse(readFileSync(userConfig, "utf8")) as Config;
      return config.extensions?.installed ?? {};
    },
    installedProject() {
      const path = join(project, ".atom-lite", "config.json");
      if (!existsSync(path)) return {};
      const config = JSON.parse(readFileSync(path, "utf8")) as Config;
      return config.extensions?.installed ?? {};
    },
  };
  return api;
}

function commitMarker(env: Env, source: string, marker: string): string {
  writeFileSync(join(source, "marker.txt"), `${marker}\n`);
  env.git(["add", "marker.txt"], source);
  env.git(["commit", "-q", "-m", `marker ${marker}`], source);
  env.git(["push", "-q", "origin", "HEAD"], source);
  return env.git(["rev-parse", "HEAD"], source).slice(0, 7);
}

function cachedMarker(env: Env, match: string): string {
  for (const entry of readdirSync(env.oneRunCache)) {
    for (const id of readdirSync(join(env.oneRunCache, entry))) {
      const marker = join(env.oneRunCache, entry, id, "marker.txt");
      if (existsSync(marker)) {
        const content = readFileSync(marker, "utf8").trim();
        if (content.includes(match)) return content;
      }
    }
  }
  assert.fail(`no one-run cache entry with marker ${match}`);
}

test("installs git shorthand, HTTPS and SSH URL forms", () => {
  const env = setup();
  try {
    env.makeRepo("short", "short-v1");
    env.makeRepo("httpsform", "https-v1");
    env.makeRepo("scpform", "scp-v1");
    const shorthand = env.cli([
      "extension",
      "install",
      "git:example.test/short.git",
    ]);
    assert.equal(shorthand.status, 0, shorthand.stdout + shorthand.stderr);
    assert.match(shorthand.stdout, /Installed short \(git:/);
    const https = env.cli([
      "extension",
      "install",
      "https://example.test/httpsform.git",
    ]);
    assert.equal(https.status, 0, https.stdout + https.stderr);
    assert.match(https.stdout, /Installed httpsform \(https:/);
    const ssh = env.cli([
      "extension",
      "install",
      "git@example.test:scpform.git",
    ]);
    assert.equal(ssh.status, 0, ssh.stdout + ssh.stderr);
    assert.match(ssh.stdout, /Installed scpform \(git@/);
    for (const id of ["short", "httpsform", "scpform"]) {
      assert.equal(env.installed()[id].installKind, "git");
      assert.ok(existsSync(join(env.userDir, id, "index.js")));
    }
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("bare owner/repo and git:owner/repo use GitHub shorthand", () => {
  const env = setup();
  try {
    env.makeRepo("ghuser/bare", "bare-v1");
    env.makeRepo("ghuser/prefixed", "prefixed-v1");

    const bare = env.cli(["install", "ghuser/bare"]);
    assert.equal(bare.status, 0, bare.stdout + bare.stderr);
    assert.match(bare.stdout, /Installed bare \(ghuser\/bare\)/);

    const prefixed = env.cli(["install", "git:ghuser/prefixed"]);
    assert.equal(prefixed.status, 0, prefixed.stdout + prefixed.stderr);
    assert.match(
      prefixed.stdout,
      /Installed prefixed \(git:ghuser\/prefixed\)/,
    );

    assert.equal(env.installed().bare.installKind, "git");
    assert.equal(
      readFileSync(join(env.userDir, "bare", "marker.txt"), "utf8").trim(),
      "bare-v1",
    );
    assert.equal(
      readFileSync(join(env.userDir, "prefixed", "marker.txt"), "utf8").trim(),
      "prefixed-v1",
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("SSH and HTTPS forms of one repository deduplicate", () => {
  const env = setup();
  try {
    env.makeRepo("dupe", "dupe-v1");
    const first = env.cli([
      "extension",
      "install",
      "https://example.test/dupe.git",
    ]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const again = env.cli([
      "extension",
      "install",
      "git@example.test:dupe.git",
    ]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /already installed/);
    assert.equal(env.installed().dupe.source, "https://example.test/dupe.git");
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("git scopes come from the source manifest before trust and dry-run output", () => {
  const env = setup();
  try {
    env.makeRepo("scoped", "scoped-v1", {
      extensions: ["index.js"],
      permissions: { session: { read: true } },
    });
    const source = "https://example.test/scoped.git";
    const preview = env.cli(["extension", "install", "--dry-run", source]);
    assert.equal(preview.status, 0, preview.stdout + preview.stderr);
    assert.match(preview.stdout, /Entrypoints: index\.js/);
    assert.match(preview.stdout, /Manifest: .*"extensions"/);
    assert.match(preview.stdout, /Scopes: session: read/);
    assert.equal(env.installed().scoped, undefined);

    const blocked = env.cli(["extension", "install", "-l", source]);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /--approve/);
    assert.equal(env.installed().scoped, undefined);
    assert.equal(env.installedProject().scoped, undefined);

    const approved = env.cli([
      "extension",
      "install",
      "-l",
      "--approve",
      source,
    ]);
    assert.equal(approved.status, 0, approved.stdout + approved.stderr);
    assert.match(approved.stdout, /Installed scoped \(/);
    assert.match(approved.stdout, /session: read/);
    assert.equal(env.installedProject().scoped.scope, "project");
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("tag and commit refs are pinned and skipped on update", () => {
  const env = setup();
  try {
    const source = env.makeRepo("tagged", "tagged-v1");
    env.git(["tag", "v1.0.0"], source);
    env.git(["push", "-q", "origin", "v1.0.0"], source);
    const tagged = env.cli([
      "extension",
      "install",
      "https://example.test/tagged.git#v1.0.0",
    ]);
    assert.equal(tagged.status, 0, tagged.stdout + tagged.stderr);
    assert.equal(env.installed().tagged.pin, "v1.0.0");
    commitMarker(env, source, "tagged-v2");
    const update = env.cli(["extension", "update", "tagged"]);
    assert.equal(update.status, 0, update.stdout + update.stderr);
    assert.match(update.stdout, /already up to date \(pinned to v1\.0\.0\)/);
    assert.equal(
      readFileSync(join(env.userDir, "tagged", "marker.txt"), "utf8").trim(),
      "tagged-v1",
    );

    const commit = env.makeRepo("committed", "commit-v1");
    const sha = env.git(["rev-parse", "HEAD"], commit).slice(0, 8);
    const installedCommit = env.cli([
      "extension",
      "install",
      `git@example.test:committed.git@${sha}`,
    ]);
    assert.equal(
      installedCommit.status,
      0,
      installedCommit.stdout + installedCommit.stderr,
    );
    assert.equal(env.installed().committed.pin, sha);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("branches track on update and report before and after", () => {
  const env = setup();
  try {
    const source = env.makeRepo("branchy", "branchy-v1");
    const first = env.cli([
      "extension",
      "install",
      "https://example.test/branchy.git",
    ]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(env.installed().branchy.pin, undefined);
    const before = env.git(["rev-parse", "HEAD"], source).slice(0, 7);
    const after = commitMarker(env, source, "branchy-v2");
    const update = env.cli(["extension", "update", "branchy"]);
    assert.equal(update.status, 0, update.stdout + update.stderr);
    assert.match(
      update.stdout,
      new RegExp(`Updated branchy: ${before} -> ${after}`),
    );
    assert.equal(
      readFileSync(join(env.userDir, "branchy", "marker.txt"), "utf8").trim(),
      "branchy-v2",
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("failed clone removes the partial install directory", () => {
  const env = setup();
  try {
    const failed = env.cli([
      "extension",
      "install",
      "https://example.test/missing.git",
    ]);
    assert.notEqual(failed.status, 0);
    assert.match(
      failed.stderr,
      /clone failed|fatal|not found|does not appear/i,
    );
    assert.equal(existsSync(join(env.userDir, "missing")), false);
    assert.equal(env.installed().missing, undefined);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("installs declared runtime dependencies offline", () => {
  const env = setup();
  try {
    const source = env.makeRepo("withdeps", "deps-v1");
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
    env.git(["add", "."], source);
    env.git(["commit", "-q", "-m", "add dependency"], source);
    env.git(["push", "-q", "origin", "HEAD"], source);
    const result = env.cli([
      "extension",
      "install",
      "https://example.test/withdeps.git",
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(
      existsSync(
        join(env.userDir, "withdeps", "node_modules", "helper", "package.json"),
      ),
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("offline update skips with a warning", () => {
  const env = setup();
  try {
    env.makeRepo("offline", "offline-v1");
    const first = env.cli([
      "extension",
      "install",
      "https://example.test/offline.git",
    ]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const update = env.cli(["extension", "update", "offline"], {
      npm_config_offline: "true",
    });
    assert.equal(update.status, 0, update.stdout + update.stderr);
    assert.match(update.stderr, /skipping offline: offline/);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("doctor repairs a missing git install from its recorded source", () => {
  const env = setup();
  try {
    env.makeRepo("healed", "healed-v1");
    const spec = "https://example.test/healed.git";
    assert.equal(env.cli(["extension", "install", spec]).status, 0);
    const target = join(env.userDir, "healed");
    rmSync(target, { recursive: true, force: true });

    const doctor = JSON.parse(
      env.cli(["extension", "doctor", "--json"]).stdout,
    ) as DoctorRecord[];
    const healed = doctor.find((record) => record.id === "healed");
    assert.ok(healed, "declaration must survive a missing install directory");
    assert.notEqual(healed.status, "skipped");
    assert.equal(
      readFileSync(join(target, "marker.txt"), "utf8").trim(),
      "healed-v1",
    );
    assert.equal(env.installed().healed.source, spec);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("-e git sources are cached for one run and refreshed when unpinned", () => {
  const env = setup();
  try {
    const source = env.makeRepo("onecache", "cache-v1");
    const first = env.cli(["-e", "https://example.test/onecache.git"]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(env.installed().onecache, undefined);
    assert.equal(cachedMarker(env, "cache-v1"), "cache-v1");

    commitMarker(env, source, "cache-v2");
    const again = env.cli(["-e", "https://example.test/onecache.git"]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(cachedMarker(env, "cache-v2"), "cache-v2");
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("-e git source loads the extension for one run", () => {
  const env = setup();
  try {
    const source = env.makeRepo("oneload", "load-v1");
    const marker = join(env.root, "git-loaded.txt");
    writeFileSync(
      join(source, "index.js"),
      `import { writeFileSync } from "node:fs";\nexport default () => { writeFileSync(${JSON.stringify(marker)}, "loaded\\n"); };\n`,
    );
    env.git(["add", "index.js"], source);
    env.git(["commit", "-q", "-m", "marker factory"], source);
    env.git(["push", "-q", "origin", "HEAD"], source);

    const result = env.cli(["-e", "https://example.test/oneload.git"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(marker, "utf8").trim(), "loaded");
    assert.equal(env.installed().oneload, undefined);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("-e pinned git sources skip refresh", () => {
  const env = setup();
  try {
    const source = env.makeRepo("onepin", "pin-v1");
    env.git(["tag", "v1.0.0"], source);
    env.git(["push", "-q", "origin", "v1.0.0"], source);
    const spec = "https://example.test/onepin.git#v1.0.0";
    const first = env.cli(["-e", spec]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(cachedMarker(env, "pin-v1"), "pin-v1");

    commitMarker(env, source, "pin-v2");
    const again = env.cli(["-e", spec]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(cachedMarker(env, "pin-v1"), "pin-v1");
    assert.equal(env.installed().onepin, undefined);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("-e with a local path keeps path semantics", () => {
  const env = setup();
  try {
    const dir = join(env.work, "localpath");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.js"), "export default () => {};\n");
    const result = env.cli(["-e", dir]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(existsSync(env.oneRunCache), false);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});
