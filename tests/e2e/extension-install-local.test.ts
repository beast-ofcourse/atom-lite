// E2E: local extension install lifecycle through the real CLI, offline only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "atom-e2e-install-"));
const home = join(root, "home");
const configHome = join(root, "config");
const agentDir = join(root, "agent");
const project = join(root, "project");
const fixtures = join(root, "fixtures");
for (const dir of [home, configHome, agentDir, project, fixtures])
  mkdirSync(dir, { recursive: true });
const userConfigDir = join(configHome, "atom-lite");
const projectConfigDir = join(project, ".atom-lite");
mkdirSync(userConfigDir, { recursive: true });
mkdirSync(projectConfigDir, { recursive: true });
const userConfigPath = join(userConfigDir, "config.json");
const projectConfigPath = join(projectConfigDir, "config.json");
writeFileSync(
  userConfigPath,
  JSON.stringify({ defaultProvider: "none", providers: {} }),
);

function cli(args: string[], cwd = project): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(
    process.execPath,
    [join(process.cwd(), "dist", "cli", "main.js"), ...args],
    {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: configHome,
        PI_CODING_AGENT_DIR: agentDir,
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

function installed(path: string): Record<string, any> {
  return raw(path).extensions?.installed ?? {};
}

function fixtureFile(name: string): string {
  const path = join(fixtures, `${name}.js`);
  writeFileSync(path, "export default () => {};\n");
  return path;
}

test("installs a single local file into the canonical user directory", () => {
  const source = fixtureFile("hello");
  const userDir = join(userConfigDir, "extensions");
  const result = cli(["extension", "install", source]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Installing /);
  assert.match(result.stdout, /Installed hello \(/);
  const record = installed(userConfigPath).hello;
  assert.equal(record.scope, "user");
  assert.equal(record.installKind, "local");
  assert.equal(record.enabled, true);
  assert.equal(record.source, source);
  assert.ok(existsSync(join(userDir, "hello", "hello.js")));
  assert.ok(existsSync(join(userDir, "hello", "package.json")));
  assert.ok(existsSync(source), "original source must survive install");
});

test("installs a local directory with its manifest", () => {
  const dir = join(fixtures, "packaged");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.js"), "export default () => {};\n");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "packaged",
      version: "1.2.3",
      atom: {
        extensions: ["index.js"],
        permissions: { session: { read: true } },
      },
    }),
  );
  const result = cli(["extension", "install", dir]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Installed packaged \(/);
  const record = installed(userConfigPath).packaged;
  assert.equal(record.installKind, "local");
  assert.ok(existsSync(join(userConfigDir, "extensions", "packaged", "index.js")));
});

test("duplicate source is a no-op and a conflicting id is rejected", () => {
  const source = join(fixtures, "hello.js");
  const again = cli(["extension", "install", source]);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /already installed/);
  assert.equal(Object.keys(installed(userConfigPath).hello).length > 0, true);

  const named = cli(["extension", "install", "--name", "hello-renamed", source]);
  assert.equal(named.status, 0, named.stdout + named.stderr);
  assert.match(named.stdout, /Installed hello-renamed \(/);
  assert.ok(installed(userConfigPath)["hello-renamed"]);

  const otherDir = join(fixtures, "other");
  mkdirSync(otherDir, { recursive: true });
  const otherSource = join(otherDir, "hello.js");
  writeFileSync(otherSource, "export default () => {};\n");
  const conflict = cli(["extension", "install", otherSource]);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /different source/);
  assert.equal(installed(userConfigPath).hello.source, source);
});

test("dry run resolves the target without writing", () => {
  const source = fixtureFile("preview");
  const result = cli(["extension", "install", "--dry-run", source]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /preview/);
  assert.match(result.stdout, /extensions/);
  assert.equal(installed(userConfigPath).preview, undefined);
  assert.equal(
    existsSync(join(userConfigDir, "extensions", "preview")),
    false,
  );
});

test("list and list --json report declarations", () => {
  const list = cli(["extension", "list"]);
  assert.equal(list.status, 0, list.stdout + list.stderr);
  assert.match(list.stdout, /hello/);
  assert.match(list.stdout, /packaged/);
  assert.match(list.stdout, /user/);
  const json = cli(["extension", "list", "--json"]);
  assert.equal(json.status, 0, json.stdout + json.stderr);
  const records = JSON.parse(json.stdout);
  assert.ok(Array.isArray(records));
  const hello = records.find((record: any) => record.id === "hello");
  assert.equal(hello.source, join(fixtures, "hello.js"));
  assert.equal(hello.scope, "user");
  assert.equal(hello.enabled, true);
});

test("doctor --json reports installed extensions", () => {
  const result = cli(["extension", "doctor", "--json"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const records = JSON.parse(result.stdout);
  assert.ok(Array.isArray(records));
  const hello = records.find((record: any) => record.id === "hello");
  assert.ok(hello);
  assert.equal(hello.source, "user");
  assert.equal(hello.language, "javascript");
});

test("disable and enable change discovery without dropping the declaration", () => {
  const disabled = cli(["extension", "disable", "hello"]);
  assert.equal(disabled.status, 0, disabled.stdout + disabled.stderr);
  assert.equal(installed(userConfigPath).hello.enabled, false);

  const off = JSON.parse(cli(["extension", "doctor", "--json"]).stdout).find(
    (record: any) => record.id === "hello",
  );
  assert.equal(off.status, "skipped");
  assert.equal(off.error, "disabled");
  assert.equal(off.toolCount, 0);

  const enabled = cli(["extension", "enable", "hello"]);
  assert.equal(enabled.status, 0, enabled.stdout + enabled.stderr);
  assert.equal(installed(userConfigPath).hello.enabled, true);
  const on = JSON.parse(cli(["extension", "doctor", "--json"]).stdout).find(
    (record: any) => record.id === "hello",
  );
  assert.notEqual(on.status, "skipped");
});

test("remove archives the durable store and leaves the original source", () => {
  const storeFile = join(agentDir, "extension-state", "hello.json");
  mkdirSync(join(agentDir, "extension-state"), { recursive: true });
  writeFileSync(storeFile, JSON.stringify({ version: 1, value: { key: "v" } }));
  const source = join(fixtures, "hello.js");
  const result = cli(["extension", "remove", "hello"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(installed(userConfigPath).hello, undefined);
  assert.equal(existsSync(join(userConfigDir, "extensions", "hello")), false);
  assert.ok(existsSync(`${storeFile}.bak`));
  assert.ok(existsSync(source), "original source must survive remove");
});

test("removing a missing id is a no-op", () => {
  const result = cli(["extension", "remove", "does-not-exist"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /No installed extension/);
  const again = cli(["extension", "remove", "hello"]);
  assert.equal(again.status, 0, again.stdout + again.stderr);
});

test("project install requires --approve and records a project declaration", () => {
  const dir = join(fixtures, "team-src");
  mkdirSync(dir, { recursive: true });
  const source = join(dir, "team.js");
  writeFileSync(source, "export default () => {};\n");

  const blocked = cli(["extension", "install", "-l", source]);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /--approve/);
  assert.equal(installed(projectConfigPath).team, undefined);

  const approved = cli(["extension", "install", "-l", "--approve", source]);
  assert.equal(approved.status, 0, approved.stdout + approved.stderr);
  const record = installed(projectConfigPath).team;
  assert.equal(record.scope, "project");
  assert.equal(record.installKind, "local");
  assert.ok(existsSync(join(projectConfigDir, "extensions", "team", "team.js")));

  const trusted = raw(userConfigPath).extensions?.trustedProjects ?? [];
  assert.ok(trusted.includes(project));
});

test("project declarations obey the trust gate in discovery", () => {
  const config = raw(userConfigPath);
  config.extensions.trustedProjects = [];
  writeFileSync(userConfigPath, JSON.stringify(config));

  const records = JSON.parse(cli(["extension", "doctor", "--json"]).stdout);
  const team = records.find((record: any) => record.id === "team");
  assert.ok(team);
  assert.equal(team.status, "skipped");
  assert.equal(team.error, "project is not trusted");
});

test("uninstall alias removes by source string", () => {
  const source = fixtureFile("alias");
  const install = cli(["extension", "install", source]);
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const result = cli(["extension", "uninstall", source]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(installed(userConfigPath).alias, undefined);
});

test("help lists the extension command family", () => {
  const result = cli(["extension", "--help"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /install/);
  assert.match(result.stdout, /doctor/);
});

test("a bad declaration does not drop project trust decisions", () => {
  const config = raw(userConfigPath);
  config.extensions.installed.broken = { id: "broken" };
  config.extensions.trustedProjects = [project];
  writeFileSync(userConfigPath, JSON.stringify(config));

  const result = cli(["extension", "list"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const after = raw(userConfigPath);
  assert.deepEqual(after.extensions.trustedProjects, [project]);
  const records = JSON.parse(cli(["extension", "list", "--json"]).stdout);
  assert.equal(records.find((record: any) => record.id === "broken"), undefined);
});
