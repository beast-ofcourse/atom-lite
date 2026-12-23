// E2E: local extension install lifecycle through the real CLI, offline only.
// Each test owns its workspace; contracts cover install, dry-run, listing,
// trust, removal, self-heal and the local-only link surface.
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
  source: string;
  status: string;
  error?: string;
  toolCount?: number;
  language?: string;
  warnings?: string[];
}

interface Env {
  root: string;
  home: string;
  configHome: string;
  agentDir: string;
  project: string;
  fixtures: string;
  userConfigDir: string;
  projectConfigDir: string;
  userConfigPath: string;
  projectConfigPath: string;
  cli(
    args: string[],
    options?: { cwd?: string; env?: Record<string, string> },
  ): { status: number | null; stdout: string; stderr: string };
}

function setup(): Env {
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
    userConfigDir,
    projectConfigDir,
    userConfigPath,
    projectConfigPath: join(projectConfigDir, "config.json"),
    cli(args, options = {}) {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli", "main.js"), ...args],
        {
          cwd: options.cwd ?? project,
          env: {
            ...process.env,
            ATOM_LITE_TELEMETRY: "0",
            HOME: home,
            XDG_CONFIG_HOME: configHome,
            PI_CODING_AGENT_DIR: agentDir,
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

function raw<T>(path: string): T {
  return existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as T)
    : ({} as T);
}

interface Config {
  extensions?: {
    installed?: Record<string, Declaration>;
    trustedProjects?: string[];
  };
}

function installed(
  env: Env,
  path = env.userConfigPath,
): Record<string, Declaration> {
  return raw<Config>(path).extensions?.installed ?? {};
}

function fixtureFile(env: Env, name: string): string {
  const path = join(env.fixtures, `${name}.js`);
  writeFileSync(path, "export default () => {};\n");
  return path;
}

function installFixture(env: Env, name: string): string {
  const source = fixtureFile(env, name);
  const result = env.cli(["extension", "install", source]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return source;
}

test("installs a single local file into the canonical user directory", () => {
  const env = setup();
  try {
    const source = fixtureFile(env, "hello");
    const result = env.cli(["extension", "install", source]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Installing /);
    assert.match(result.stdout, /Installed hello \(/);
    const record = installed(env).hello;
    assert.equal(record.scope, "user");
    assert.equal(record.installKind, "local");
    assert.equal(record.enabled, true);
    assert.equal(record.source, source);
    const userDir = join(env.userConfigDir, "extensions");
    assert.ok(existsSync(join(userDir, "hello", "hello.js")));
    assert.ok(existsSync(join(userDir, "hello", "package.json")));
    assert.ok(existsSync(source), "original source must survive install");
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("installs a local directory with its manifest", () => {
  const env = setup();
  try {
    const dir = join(env.fixtures, "packaged");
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
    const result = env.cli(["extension", "install", dir]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Installed packaged \(/);
    assert.match(result.stdout, /session: read/);
    const record = installed(env).packaged;
    assert.equal(record.installKind, "local");
    assert.ok(
      existsSync(join(env.userConfigDir, "extensions", "packaged", "index.js")),
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("duplicate source is a no-op and a conflicting id is rejected", () => {
  const env = setup();
  try {
    const source = installFixture(env, "hello");
    const again = env.cli(["extension", "install", source]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /already installed/);

    const named = env.cli([
      "extension",
      "install",
      "--name",
      "hello-renamed",
      source,
    ]);
    assert.equal(named.status, 0, named.stdout + named.stderr);
    assert.match(named.stdout, /Installed hello-renamed \(/);
    assert.ok(installed(env)["hello-renamed"]);

    const otherDir = join(env.fixtures, "other");
    mkdirSync(otherDir, { recursive: true });
    const otherSource = join(otherDir, "hello.js");
    writeFileSync(otherSource, "export default () => {};\n");
    const conflict = env.cli(["extension", "install", otherSource]);
    assert.notEqual(conflict.status, 0);
    assert.match(conflict.stderr, /different source/);
    assert.equal(installed(env).hello.source, source);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("dry run prints entrypoints and manifest without writing", () => {
  const env = setup();
  try {
    const source = fixtureFile(env, "preview");
    const result = env.cli(["extension", "install", "--dry-run", source]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Would install preview \(/);
    assert.match(result.stdout, /Target: .*extensions\/preview/);
    assert.match(result.stdout, /Entrypoints: preview\.js/);
    assert.match(result.stdout, /Manifest: .*"preview\.js"/);
    assert.match(result.stdout, /Scopes: legacy-unscoped/);
    assert.equal(installed(env).preview, undefined);
    assert.equal(
      existsSync(join(env.userConfigDir, "extensions", "preview")),
      false,
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("list and list --json report declarations", () => {
  const env = setup();
  try {
    installFixture(env, "hello");
    const dir = join(env.fixtures, "packaged");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.js"), "export default () => {};\n");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ atom: { extensions: ["index.js"] } }),
    );
    assert.equal(env.cli(["extension", "install", dir]).status, 0);

    const list = env.cli(["extension", "list"]);
    assert.equal(list.status, 0, list.stdout + list.stderr);
    assert.match(list.stdout, /hello/);
    assert.match(list.stdout, /packaged/);
    assert.match(list.stdout, /user/);
    const json = env.cli(["extension", "list", "--json"]);
    assert.equal(json.status, 0, json.stdout + json.stderr);
    const records = JSON.parse(json.stdout) as Declaration[];
    assert.ok(Array.isArray(records));
    const hello = records.find((record) => record.id === "hello");
    assert.equal(hello?.source, join(env.fixtures, "hello.js"));
    assert.equal(hello?.scope, "user");
    assert.equal(hello?.enabled, true);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("doctor --json reports installed extensions", () => {
  const env = setup();
  try {
    installFixture(env, "hello");
    const result = env.cli(["extension", "doctor", "--json"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const records = JSON.parse(result.stdout) as DoctorRecord[];
    const hello = records.find((record) => record.id === "hello");
    assert.ok(hello);
    assert.equal(hello.source, "user");
    assert.equal(hello.language, "javascript");
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("disable and enable change discovery without dropping the declaration", () => {
  const env = setup();
  try {
    installFixture(env, "hello");
    const disabled = env.cli(["extension", "disable", "hello"]);
    assert.equal(disabled.status, 0, disabled.stdout + disabled.stderr);
    assert.equal(installed(env).hello.enabled, false);

    const off = (
      JSON.parse(
        env.cli(["extension", "doctor", "--json"]).stdout,
      ) as DoctorRecord[]
    ).find((record) => record.id === "hello");
    assert.equal(off?.status, "skipped");
    assert.equal(off?.error, "disabled");
    assert.equal(off?.toolCount, 0);

    const enabled = env.cli(["extension", "enable", "hello"]);
    assert.equal(enabled.status, 0, enabled.stdout + enabled.stderr);
    assert.equal(installed(env).hello.enabled, true);
    const on = (
      JSON.parse(
        env.cli(["extension", "doctor", "--json"]).stdout,
      ) as DoctorRecord[]
    ).find((record) => record.id === "hello");
    assert.notEqual(on?.status, "skipped");
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("remove archives the durable store and leaves the original source", () => {
  const env = setup();
  try {
    const source = installFixture(env, "hello");
    const storeFile = join(env.agentDir, "extension-state", "hello.json");
    mkdirSync(join(env.agentDir, "extension-state"), { recursive: true });
    writeFileSync(
      storeFile,
      JSON.stringify({ version: 1, value: { key: "v" } }),
    );
    const result = env.cli(["extension", "remove", "hello"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(installed(env).hello, undefined);
    assert.equal(
      existsSync(join(env.userConfigDir, "extensions", "hello")),
      false,
    );
    assert.ok(existsSync(`${storeFile}.bak`));
    assert.ok(existsSync(source), "original source must survive remove");
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("removing a missing id is a no-op", () => {
  const env = setup();
  try {
    const result = env.cli(["extension", "remove", "does-not-exist"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /No installed extension/);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("project install requires --approve and records a project declaration", () => {
  const env = setup();
  try {
    const dir = join(env.fixtures, "team-src");
    mkdirSync(dir, { recursive: true });
    const source = join(dir, "team.js");
    writeFileSync(source, "export default () => {};\n");

    const blocked = env.cli(["extension", "install", "-l", source]);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /--approve/);
    assert.equal(installed(env, env.projectConfigPath).team, undefined);

    const approved = env.cli([
      "extension",
      "install",
      "-l",
      "--approve",
      source,
    ]);
    assert.equal(approved.status, 0, approved.stdout + approved.stderr);
    const record = installed(env, env.projectConfigPath).team;
    assert.equal(record.scope, "project");
    assert.equal(record.installKind, "local");
    assert.ok(
      existsSync(join(env.projectConfigDir, "extensions", "team", "team.js")),
    );
    const trusted =
      raw<Config>(env.userConfigPath).extensions?.trustedProjects ?? [];
    assert.ok(trusted.includes(env.project));
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("project declarations obey the trust gate in discovery", () => {
  const env = setup();
  try {
    const source = fixtureFile(env, "team");
    assert.equal(
      env.cli(["extension", "install", "-l", "--approve", source]).status,
      0,
    );
    const config = raw<Config>(env.userConfigPath);
    if (!config.extensions) throw new Error("missing extensions config");
    config.extensions.trustedProjects = [];
    writeFileSync(env.userConfigPath, JSON.stringify(config));

    const records = JSON.parse(
      env.cli(["extension", "doctor", "--json"]).stdout,
    ) as DoctorRecord[];
    const team = records.find((record) => record.id === "team");
    assert.ok(team);
    assert.equal(team.status, "skipped");
    assert.equal(team.error, "project is not trusted");
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("uninstall alias removes by source string", () => {
  const env = setup();
  try {
    const source = installFixture(env, "alias");
    const result = env.cli(["extension", "uninstall", source]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(installed(env).alias, undefined);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("link accepts only local sources and help lists the command family", () => {
  const env = setup();
  try {
    const help = env.cli(["extension", "--help"]);
    assert.equal(help.status, 0, help.stdout + help.stderr);
    assert.match(help.stdout, /install/);
    assert.match(help.stdout, /doctor/);
    assert.doesNotMatch(help.stdout, /--no-approve/);
    assert.doesNotMatch(help.stdout, /-e SOURCE/);

    for (const source of ["npm:some-pkg@1", "git@example.test:repo.git"]) {
      const result = env.cli(["extension", "link", source]);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /only a local path/);
      assert.equal(Object.keys(installed(env)).length, 0);
    }
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("a bad declaration does not drop project trust decisions", () => {
  const env = setup();
  try {
    const config = raw<Config>(env.userConfigPath);
    config.extensions = config.extensions ?? {};
    config.extensions.installed = {
      ...(config.extensions.installed ?? {}),
      broken: { id: "broken" } as Declaration,
    };
    config.extensions.trustedProjects = [env.project];
    writeFileSync(env.userConfigPath, JSON.stringify(config));

    const result = env.cli(["extension", "list"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const after = raw<Config>(env.userConfigPath);
    assert.deepEqual(after.extensions?.trustedProjects, [env.project]);
    const records = JSON.parse(
      env.cli(["extension", "list", "--json"]).stdout,
    ) as Declaration[];
    assert.equal(
      records.find((record) => record.id === "broken"),
      undefined,
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test("doctor and list repair a missing local install without dropping its declaration", () => {
  const env = setup();
  try {
    const source = installFixture(env, "healed");
    const target = join(env.userConfigDir, "extensions", "healed");
    rmSync(target, { recursive: true, force: true });

    const doctor = JSON.parse(
      env.cli(["extension", "doctor", "--json"]).stdout,
    ) as DoctorRecord[];
    const healed = doctor.find((record) => record.id === "healed");
    assert.ok(healed, "declaration must survive a missing install directory");
    assert.notEqual(healed.status, "skipped");
    assert.ok(existsSync(join(target, "healed.js")));
    assert.equal(installed(env).healed.source, source);

    rmSync(target, { recursive: true, force: true });
    const list = env.cli(["extension", "list"]);
    assert.equal(list.status, 0, list.stdout + list.stderr);
    assert.match(list.stdout, /healed/);
    assert.ok(existsSync(join(target, "healed.js")));
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});
