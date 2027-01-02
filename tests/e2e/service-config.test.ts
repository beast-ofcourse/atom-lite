// E2E: real multi-process tests for `atom-lite service` configuration, help/version
// dispatch, 0600 persistence, sanitization/redaction, validation errors, reserved
// env protection, unset, and rotated log reading.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { VERSION } from "../../dist/version.js";

const CLI_MAIN = resolve("dist/cli/main.js");

interface IsolatedEnv {
  root: string;
  home: string;
  configHome: string;
  stateHome: string;
  cacheHome: string;
  agentDir: string;
  project: string;
  configDir: string;
  stateDir: string;
  serviceConfigPath: string;
  serviceRegPath: string;
  ptyRegPath: string;
  serviceLogPath: string;
  serviceRotatedLogPath: string;
  env: NodeJS.ProcessEnv;
}

const tempRoots = new Set<string>();

function createIsolatedEnv(prefix = "atom-e2e-svc-cfg-"): IsolatedEnv {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.add(root);

  const home = join(root, "home");
  const configHome = join(root, "config");
  const stateHome = join(root, "state");
  const cacheHome = join(root, "cache");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  for (const dir of [
    home,
    configHome,
    stateHome,
    cacheHome,
    agentDir,
    project,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  const configDir =
    platform() === "win32"
      ? join(configHome, "atom-lite")
      : platform() === "darwin"
        ? join(home, "Library", "Application Support", "atom-lite")
        : join(configHome, "atom-lite");

  const stateDir =
    platform() === "win32"
      ? join(stateHome, "atom-lite", "state")
      : platform() === "darwin"
        ? join(home, "Library", "Application Support", "atom-lite", "state")
        : join(stateHome, "atom-lite");

  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({ defaultProvider: "none", providers: {} }),
    "utf8",
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: stateHome,
    XDG_CACHE_HOME: cacheHome,
    PI_CODING_AGENT_DIR: agentDir,
    ATOM_LITE_TELEMETRY: "0",
    NO_COLOR: "1",
    ...(platform() === "win32"
      ? { APPDATA: configHome, LOCALAPPDATA: stateHome }
      : {}),
  };
  delete env.ATOM_LITE_STANDALONE;
  delete env.ATOM_LITE_PASSWORD;
  delete env.ATOM_LITE_PTY_HANDOFF;
  delete env.ATOM_LITE_SURFACE;

  const serviceLogPath = join(stateDir, "logs", "service.log");
  return {
    root,
    home,
    configHome,
    stateHome,
    cacheHome,
    agentDir,
    project,
    configDir,
    stateDir,
    serviceConfigPath: join(configDir, "service.json"),
    serviceRegPath: join(stateDir, "service.json"),
    ptyRegPath: join(stateDir, "pty", "service.json"),
    serviceLogPath,
    serviceRotatedLogPath: `${serviceLogPath}.1`,
    env,
  };
}

// Limit concurrent CLI spawns inside this file so parallel test files aren't CPU-starved.
const MAX_CONCURRENT_SPAWNS = 4;
let activeSpawns = 0;
const spawnQueue: Array<() => void> = [];

function acquireSpawnSlot(): Promise<void> {
  if (activeSpawns < MAX_CONCURRENT_SPAWNS) {
    activeSpawns += 1;
    return Promise.resolve();
  }
  return new Promise((res) => {
    spawnQueue.push(() => {
      activeSpawns += 1;
      res();
    });
  });
}

function releaseSpawnSlot(): void {
  activeSpawns = Math.max(0, activeSpawns - 1);
  const next = spawnQueue.shift();
  if (next) next();
}

async function runCli(
  iso: IsolatedEnv,
  args: string[],
  options: {
    nodeArgs?: string[];
    extraEnv?: Record<string, string | undefined>;
  } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  await acquireSpawnSlot();
  const env: NodeJS.ProcessEnv = { ...iso.env };
  if (options.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  return await new Promise<{
    status: number | null;
    stdout: string;
    stderr: string;
  }>((resolveRun, rejectRun) => {
    const child = spawn(
      process.execPath,
      [...(options.nodeArgs ?? []), CLI_MAIN, ...args],
      {
        cwd: iso.project,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectRun(
        new Error(`CLI timed out: atom-lite ${args.join(" ")}\n${stderr}`),
      );
    }, 30_000);
    child.once("error", (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolveRun({ status: code, stdout, stderr });
    });
  }).finally(() => {
    releaseSpawnSlot();
  });
}

after(() => {
  for (const root of tempRoots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
  tempRoots.clear();
});

describe("service config CLI e2e", { concurrency: true }, () => {
  test("service --help and service --version are handled by the service dispatcher", async () => {
    const iso = createIsolatedEnv();

    const helpResults = await Promise.all(
      [
        ["service"],
        ["service", "--help"],
        ["service", "-h"],
        ["service", "help"],
      ].map(async (args) => ({ args, r: await runCli(iso, args) })),
    );
    for (const { args, r } of helpResults) {
      assert.equal(r.status, 0, `expected exit 0 for ${args.join(" ")}`);
      assert.equal(r.stderr, "");
      assert.match(
        r.stdout,
        /^Usage: atom-lite service <subcommand> \[options\]/,
      );
      assert.match(
        r.stdout,
        /Config keys: disabled, hostname, port, password, cors, env, remote/,
      );
      assert.doesNotMatch(r.stdout, /atom-lite \[task\]/);
    }

    const [verLong, verShort, daemonHelp, unknown] = await Promise.all([
      runCli(iso, ["service", "--version"]),
      runCli(iso, ["service", "-v"]),
      runCli(iso, ["daemon", "--help"]),
      runCli(iso, ["service", "bogus"]),
    ]);

    assert.equal(verLong.status, 0);
    assert.equal(verLong.stderr, "");
    assert.equal(verLong.stdout, `${VERSION}\n`);

    // `-v` is accepted by the service dispatcher (not by the global bootstrap).
    assert.equal(verShort.status, 0);
    assert.equal(verShort.stderr, "");
    assert.equal(verShort.stdout, `${VERSION}\n`);

    // `daemon` alias routes to the same service dispatcher.
    assert.equal(daemonHelp.status, 0);
    assert.match(
      daemonHelp.stdout,
      /^Usage: atom-lite service <subcommand> \[options\]/,
    );

    assert.equal(unknown.status, 1);
    assert.equal(
      unknown.stderr,
      "atom-lite: Unknown service subcommand: bogus\n",
    );
  });

  test("service get omits password, redacts remote to {}, and service get password persists 0600 config", async () => {
    const iso = createIsolatedEnv();

    // Empty config defaults.
    const [empty, gDis, gHost, gPort, gCors, gEnv, gEnvMiss, gRemote] =
      await Promise.all([
        runCli(iso, ["service", "get"]),
        runCli(iso, ["service", "get", "disabled"]),
        runCli(iso, ["service", "get", "hostname"]),
        runCli(iso, ["service", "get", "port"]),
        runCli(iso, ["service", "get", "cors"]),
        runCli(iso, ["service", "get", "env"]),
        runCli(iso, ["service", "get", "env", "MISSING"]),
        runCli(iso, ["service", "get", "remote"]),
      ]);
    assert.equal(empty.status, 0);
    assert.deepEqual(JSON.parse(empty.stdout), {});
    assert.equal(gDis.stdout, "false\n");
    assert.equal(gHost.stdout, "\n");
    assert.equal(gPort.stdout, "\n");
    assert.equal(gCors.stdout, "[]\n");
    assert.deepEqual(JSON.parse(gEnv.stdout), {});
    assert.equal(gEnvMiss.stdout, "\n");
    assert.equal(gRemote.stdout, "false\n");

    // `service get password` generates and persists a 0600 `<config>/service.json`.
    const pw1 = await runCli(iso, ["service", "get", "password"]);
    assert.equal(pw1.status, 0);
    const password = pw1.stdout.trim();
    assert.match(password, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(existsSync(iso.serviceConfigPath), true);
    if (platform() !== "win32") {
      assert.equal(statSync(iso.serviceConfigPath).mode & 0o777, 0o600);
    }
    const persisted = JSON.parse(
      readFileSync(iso.serviceConfigPath, "utf8"),
    ) as Record<string, unknown>;
    assert.equal(persisted.password, password);

    // Subsequent `service get password` reuses the persisted password.
    const pw2 = await runCli(iso, ["service", "get", "password"]);
    assert.equal(pw2.status, 0);
    assert.equal(pw2.stdout.trim(), password);

    // Inject remote route into config to verify redaction by `service get`.
    writeFileSync(
      iso.serviceConfigPath,
      JSON.stringify(
        {
          password,
          port: 17317,
          remote: { route: "deadbeef01234567" },
          remoteAccepted: true,
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );

    const [sanitized, remoteFlag, extraArg, extraEnvArg, badKey] =
      await Promise.all([
        runCli(iso, ["service", "get"]),
        runCli(iso, ["service", "get", "remote"]),
        runCli(iso, ["service", "get", "port", "extra"]),
        runCli(iso, ["service", "get", "env", "FOO", "BAR"]),
        runCli(iso, ["service", "get", "nonexistent"]),
      ]);
    assert.equal(sanitized.status, 0);
    assert.equal(sanitized.stdout.includes(password), false);
    assert.equal(sanitized.stdout.includes("deadbeef01234567"), false);
    const parsed = JSON.parse(sanitized.stdout) as Record<string, unknown>;
    assert.equal("password" in parsed, false);
    assert.deepEqual(parsed.remote, {});
    assert.equal(parsed.port, 17317);
    assert.equal(parsed.remoteAccepted, true);
    assert.equal(remoteFlag.stdout, "true\n");

    // `service get` argument validation errors.
    assert.equal(extraArg.status, 1);
    assert.equal(
      extraArg.stderr,
      "atom-lite: Usage: atom-lite service get <key>\n",
    );
    assert.equal(extraEnvArg.status, 1);
    assert.equal(
      extraEnvArg.stderr,
      "atom-lite: Usage: atom-lite service get env [key]\n",
    );
    assert.equal(badKey.status, 1);
    assert.equal(
      badKey.stderr,
      "atom-lite: Unknown service config key: nonexistent\n",
    );
  });

  test("service set validates port, hostname, disabled, cors, env, password, and remote true/false", async () => {
    const iso = createIsolatedEnv();

    // Run read-only/validation-error checks concurrently first (none mutate config).
    const expectedCorsErr =
      "atom-lite: CORS must be a comma-separated list of HTTP(S) origins without paths or trailing slashes\n";
    const [
      noArgs,
      extra,
      unknownKey,
      badPortResults,
      badHostResults,
      badDisabledResults,
      emptyPw,
      badCorsResults,
      missingEnvVal,
      invalidEnvName,
      reservedResults,
      badRemoteResults,
      remoteUnavailable,
    ] = await Promise.all([
      runCli(iso, ["service", "set"]),
      runCli(iso, ["service", "set", "port", "18080", "extra"]),
      runCli(iso, ["service", "set", "bogus", "123"]),
      Promise.all(
        ["0", "-1", "65536", "80.5", "abc", ""].map(async (badPort) => ({
          badPort,
          r: await runCli(iso, ["service", "set", "port", badPort]),
        })),
      ),
      Promise.all(
        ["", "   "].map(async (badHost) => ({
          badHost,
          r: await runCli(iso, ["service", "set", "hostname", badHost]),
        })),
      ),
      Promise.all(
        ["yes", "1", "off", "TRUE"].map(async (badDisabled) => ({
          badDisabled,
          r: await runCli(iso, ["service", "set", "disabled", badDisabled]),
        })),
      ),
      runCli(iso, ["service", "set", "password", ""]),
      Promise.all(
        [
          "",
          "https://example.com/",
          "https://example.com/api",
          "ftp://example.com",
          "example.com",
          "https://example.com?a=1",
          "https://example.com#frag",
          "https://a.example.com,",
        ].map(async (badCors) => ({
          badCors,
          r: await runCli(iso, ["service", "set", "cors", badCors]),
        })),
      ),
      runCli(iso, ["service", "set", "env", "ONLY_KEY"]),
      runCli(iso, ["service", "set", "env", "BAD=KEY", "1"]),
      Promise.all(
        [
          "XDG_STATE_HOME",
          "ATOM_LITE_PASSWORD",
          "ATOM_LITE_PTY_HANDOFF",
          "ATOM_LITE_SURFACE",
        ].map(async (reserved) => ({
          reserved,
          r: await runCli(iso, ["service", "set", "env", reserved, "evil"]),
        })),
      ),
      Promise.all(
        ["maybe", "1", "yes"].map(async (badRemote) => ({
          badRemote,
          r: await runCli(iso, ["service", "set", "remote", badRemote]),
        })),
      ),
      runCli(iso, ["service", "set", "remote", "true"]),
    ]);

    assert.equal(noArgs.status, 1);
    assert.equal(
      noArgs.stderr,
      "atom-lite: Usage: atom-lite service set <key> <value>\n",
    );
    assert.equal(extra.status, 1);
    assert.equal(
      extra.stderr,
      "atom-lite: Usage: atom-lite service set <key> <value>\n",
    );
    assert.equal(unknownKey.status, 1);
    assert.equal(
      unknownKey.stderr,
      "atom-lite: Unknown service config key: bogus\n",
    );

    for (const { badPort, r } of badPortResults) {
      assert.equal(r.status, 1, `expected port "${badPort}" to fail`);
      assert.equal(r.stderr, "atom-lite: Port must be between 1 and 65535\n");
    }
    for (const { r } of badHostResults) {
      assert.equal(r.status, 1);
      assert.equal(r.stderr, "atom-lite: Hostname cannot be empty\n");
    }
    for (const { r } of badDisabledResults) {
      assert.equal(r.status, 1);
      assert.equal(r.stderr, "atom-lite: Disabled must be true or false\n");
    }
    assert.equal(emptyPw.status, 1);
    assert.equal(emptyPw.stderr, "atom-lite: Password cannot be empty\n");
    for (const { badCors, r } of badCorsResults) {
      assert.equal(r.status, 1, `expected cors "${badCors}" to fail`);
      assert.equal(r.stderr, expectedCorsErr);
    }
    assert.equal(missingEnvVal.status, 1);
    assert.equal(
      missingEnvVal.stderr,
      "atom-lite: Usage: atom-lite service set env <key> <value>\n",
    );
    assert.equal(invalidEnvName.status, 1);
    assert.equal(
      invalidEnvName.stderr,
      "atom-lite: Invalid environment variable name: BAD=KEY\n",
    );
    for (const { reserved, r } of reservedResults) {
      assert.equal(
        r.status,
        1,
        `expected reserved env ${reserved} to be rejected`,
      );
      assert.equal(
        r.stderr,
        `atom-lite: Cannot override reserved environment variable: ${reserved}\n`,
      );
    }
    for (const { r } of badRemoteResults) {
      assert.equal(r.status, 1);
      assert.equal(r.stderr, "atom-lite: Remote must be true or false\n");
    }
    // Without `@opentunnel/client` installed, `service set remote true` fails cleanly.
    assert.equal(remoteUnavailable.status, 1);
    assert.match(remoteUnavailable.stderr, /@opentunnel\/client/);
    assert.equal(existsSync(iso.serviceConfigPath), false);

    // Valid mutating writes run sequentially so each persists cleanly on top of the previous.
    assert.equal(
      (await runCli(iso, ["service", "set", "port", "18443"])).status,
      0,
    );
    if (platform() !== "win32") {
      assert.equal(statSync(iso.serviceConfigPath).mode & 0o777, 0o600);
    }
    assert.equal(
      (await runCli(iso, ["service", "set", "hostname", "0.0.0.0"])).status,
      0,
    );
    assert.equal(
      (await runCli(iso, ["service", "set", "disabled", "true"])).status,
      0,
    );
    assert.equal(
      (await runCli(iso, ["service", "get", "disabled"])).stdout,
      "true\n",
    );
    assert.equal(
      (await runCli(iso, ["service", "set", "disabled", "false"])).status,
      0,
    );
    assert.equal(
      (await runCli(iso, ["service", "set", "password", "my-custom-pw"]))
        .status,
      0,
    );
    assert.equal(
      (
        await runCli(iso, [
          "service",
          "set",
          "cors",
          "https://app.example.com, http://localhost:3000",
        ])
      ).status,
      0,
    );
    assert.equal(
      (
        await runCli(iso, [
          "service",
          "set",
          "env",
          "HTTPS_PROXY",
          "http://127.0.0.1:8080",
        ])
      ).status,
      0,
    );

    const [gPort, gHost, gDis, gPw, gCors, gEnvKey, gEnvAll] =
      await Promise.all([
        runCli(iso, ["service", "get", "port"]),
        runCli(iso, ["service", "get", "hostname"]),
        runCli(iso, ["service", "get", "disabled"]),
        runCli(iso, ["service", "get", "password"]),
        runCli(iso, ["service", "get", "cors"]),
        runCli(iso, ["service", "get", "env", "HTTPS_PROXY"]),
        runCli(iso, ["service", "get", "env"]),
      ]);
    assert.equal(gPort.stdout, "18443\n");
    assert.equal(gHost.stdout, "0.0.0.0\n");
    assert.equal(gDis.stdout, "false\n");
    assert.equal(gPw.stdout, "my-custom-pw\n");
    assert.equal(
      gCors.stdout,
      '["https://app.example.com","http://localhost:3000"]\n',
    );
    assert.equal(gEnvKey.stdout, "http://127.0.0.1:8080\n");
    assert.deepEqual(JSON.parse(gEnvAll.stdout), {
      HTTPS_PROXY: "http://127.0.0.1:8080",
    });

    // With an offline stub hook for optional `@opentunnel/client`, verify full
    // `service set remote true` -> route persistence + redaction -> `service set remote false`.
    const hookPath = join(iso.root, "stub-opentunnel-hook.mjs");
    writeFileSync(
      hookPath,
      [
        'import { registerHooks } from "node:module";',
        'const STUB_URL = "virtual:stub-opentunnel-client";',
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        '    if (specifier === "@opentunnel/client") {',
        "      return { url: STUB_URL, shortCircuit: true };",
        "    }",
        "    return nextResolve(specifier, context);",
        "  },",
        "  load(url, context, nextLoad) {",
        "    if (url === STUB_URL) {",
        "      return {",
        '        format: "module",',
        '        source: "export async function ensure() {} export async function hostname(r) { return r + \\".stub.invalid\\"; } export async function connect() { throw new Error(\\"unused\\"); }",',
        "        shortCircuit: true,",
        "      };",
        "    }",
        "    return nextLoad(url, context);",
        "  },",
        "});",
      ].join("\n") + "\n",
      "utf8",
    );

    const enableRemote = await runCli(
      iso,
      ["service", "set", "remote", "true"],
      {
        nodeArgs: ["--import", hookPath],
      },
    );
    assert.equal(enableRemote.status, 0, enableRemote.stderr);
    const rawAfterEnable = JSON.parse(
      readFileSync(iso.serviceConfigPath, "utf8"),
    ) as { remote?: { route?: string }; remoteAccepted?: boolean };
    assert.match(rawAfterEnable.remote?.route ?? "", /^[0-9a-f]{16}$/);
    assert.equal(rawAfterEnable.remoteAccepted, true);
    assert.equal(
      (await runCli(iso, ["service", "get", "remote"])).stdout,
      "true\n",
    );
    assert.deepEqual(
      (
        JSON.parse((await runCli(iso, ["service", "get"])).stdout) as Record<
          string,
          unknown
        >
      ).remote,
      {},
    );

    // Enabling remote again preserves the existing route token.
    const routeBefore = rawAfterEnable.remote!.route!;
    const reEnable = await runCli(iso, ["service", "set", "remote", "true"], {
      nodeArgs: ["--import", hookPath],
    });
    assert.equal(reEnable.status, 0, reEnable.stderr);
    const rawAfterReEnable = JSON.parse(
      readFileSync(iso.serviceConfigPath, "utf8"),
    ) as { remote?: { route?: string } };
    assert.equal(rawAfterReEnable.remote?.route, routeBefore);

    // Disabling remote removes `remote` while keeping `remoteAccepted: true`.
    const disableRemote = await runCli(iso, [
      "service",
      "set",
      "remote",
      "false",
    ]);
    assert.equal(disableRemote.status, 0, disableRemote.stderr);
    assert.equal(
      (await runCli(iso, ["service", "get", "remote"])).stdout,
      "false\n",
    );
    const rawAfterDisable = JSON.parse(
      readFileSync(iso.serviceConfigPath, "utf8"),
    ) as Record<string, unknown>;
    assert.equal("remote" in rawAfterDisable, false);
    assert.equal(rawAfterDisable.remoteAccepted, true);
  });

  test("service unset removes keys including unset disabled and validates arguments", async () => {
    const iso = createIsolatedEnv();

    writeFileSync(
      iso.serviceConfigPath,
      JSON.stringify(
        {
          disabled: true,
          hostname: "0.0.0.0",
          port: 18555,
          password: "secret-password",
          cors: ["https://app.example.com"],
          env: { ALPHA: "1", BETA: "2" },
          remote: { route: "0123456789abcdef" },
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );

    // `unset disabled` removes `disabled` and preserves all other keys.
    assert.equal(
      (await runCli(iso, ["service", "unset", "disabled"])).status,
      0,
    );
    assert.equal(
      (await runCli(iso, ["service", "get", "disabled"])).stdout,
      "false\n",
    );
    let raw = JSON.parse(readFileSync(iso.serviceConfigPath, "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal("disabled" in raw, false);
    assert.equal(raw.port, 18555);

    // `unset env <key>` removes one key, and removes `env` when empty.
    assert.equal(
      (await runCli(iso, ["service", "unset", "env", "ALPHA"])).status,
      0,
    );
    assert.deepEqual(
      JSON.parse((await runCli(iso, ["service", "get", "env"])).stdout),
      {
        BETA: "2",
      },
    );
    assert.equal(
      (await runCli(iso, ["service", "unset", "env", "BETA"])).status,
      0,
    );
    raw = JSON.parse(readFileSync(iso.serviceConfigPath, "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal("env" in raw, false);

    // Unset remaining keys.
    for (const key of [
      "hostname",
      "port",
      "cors",
      "password",
      "remote",
    ] as const) {
      assert.equal((await runCli(iso, ["service", "unset", key])).status, 0);
      raw = JSON.parse(readFileSync(iso.serviceConfigPath, "utf8")) as Record<
        string,
        unknown
      >;
      assert.equal(key in raw, false, `expected ${key} to be removed`);
    }
    assert.equal(raw.remoteAccepted, true);

    // Error cases concurrently.
    const [noArgs, extraUnset, unsetEnvNoName, unsetUnknown] =
      await Promise.all([
        runCli(iso, ["service", "unset"]),
        runCli(iso, ["service", "unset", "port", "extra"]),
        runCli(iso, ["service", "unset", "env"]),
        runCli(iso, ["service", "unset", "nope"]),
      ]);
    assert.equal(noArgs.status, 1);
    assert.equal(
      noArgs.stderr,
      "atom-lite: Usage: atom-lite service unset <key>\n",
    );
    assert.equal(extraUnset.status, 1);
    assert.equal(
      extraUnset.stderr,
      "atom-lite: Usage: atom-lite service unset <key>\n",
    );
    assert.equal(unsetEnvNoName.status, 1);
    assert.equal(
      unsetEnvNoName.stderr,
      "atom-lite: Usage: atom-lite service unset env <key>\n",
    );
    assert.equal(unsetUnknown.status, 1);
    assert.equal(
      unsetUnknown.stderr,
      "atom-lite: Unknown service config key: nope\n",
    );
  });

  test("service logs handles missing file, invalid --lines, and rotation fallback into service.log.1", async () => {
    const iso = createIsolatedEnv();

    // Missing log file + invalid `--lines` checks concurrently.
    const [missing, badLineResults, unknownOpt] = await Promise.all([
      runCli(iso, ["service", "logs"]),
      Promise.all(
        [
          ["service", "logs", "--lines"],
          ["service", "logs", "--lines", "0"],
          ["service", "logs", "--lines", "-5"],
          ["service", "logs", "--lines", "2.5"],
          ["service", "logs", "--lines=abc"],
          ["service", "logs", "-n", "0"],
          ["service", "logs", "-n=nope"],
        ].map(async (badArgs) => ({ badArgs, r: await runCli(iso, badArgs) })),
      ),
      runCli(iso, ["service", "logs", "--follow"]),
    ]);

    assert.equal(missing.status, 0);
    assert.equal(missing.stdout, "");
    assert.equal(missing.stderr, "");

    for (const { badArgs, r } of badLineResults) {
      assert.equal(r.status, 1, `expected failure for ${badArgs.join(" ")}`);
      assert.equal(r.stderr, "atom-lite: Lines must be a positive integer\n");
    }
    assert.equal(unknownOpt.status, 1);
    assert.equal(unknownOpt.stderr, "atom-lite: Unknown option: --follow\n");

    // Populate rotated `service.log.1` and current `service.log`.
    mkdirSync(join(iso.stateDir, "logs"), { recursive: true });
    writeFileSync(
      iso.serviceRotatedLogPath,
      "rot-1\nrot-2\nrot-3\nrot-4\n",
      "utf8",
    );
    writeFileSync(iso.serviceLogPath, "cur-1\ncur-2\n", "utf8");

    const [four, one, all] = await Promise.all([
      runCli(iso, ["service", "logs", "--lines", "4"]),
      runCli(iso, ["service", "logs", "--lines=1"]),
      runCli(iso, ["service", "logs", "-n", "10"]),
    ]);
    assert.equal(four.status, 0);
    assert.equal(four.stdout, "rot-3\nrot-4\ncur-1\ncur-2\n");
    assert.equal(one.status, 0);
    assert.equal(one.stdout, "cur-2\n");
    assert.equal(all.status, 0);
    assert.equal(all.stdout, "rot-1\nrot-2\nrot-3\nrot-4\ncur-1\ncur-2\n");
  });
});
