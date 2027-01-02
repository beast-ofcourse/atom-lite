// Contract tests for `atom-lite service` subcommands, exact validation error
// messages, pairing flows (loopback SSH hint, non-loopback QR, --url, --remote
// consent/wait/timeout), and `atom-lite serve` argument parsing & validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SERVICE_HELP_TEXT,
  runServiceCommand,
} from "../../dist/cli/service-command.js";
import {
  SERVE_HELP_TEXT,
  parseServeArgs,
  runServeCommand,
} from "../../dist/cli/serve-command.js";
import type {
  DiscoverOptions,
  EnsureOptions,
  ServeRunOptions,
  ServiceCommandDeps,
  StopOptions,
} from "../../dist/service/interfaces.js";
import type {
  Endpoint,
  ServerInfo,
  ServiceConfigData,
} from "../../dist/service/protocol.js";

function makeServerInfo(overrides: Partial<ServerInfo> = {}): ServerInfo {
  return {
    version: "1.2.3",
    protocol: 1,
    pid: 4242,
    status: "ready",
    urls: ["http://127.0.0.1:7317"],
    workspace: "/tmp/workspace",
    capabilities: {
      persistentTerminals: true,
      nativePicker: false,
    },
    paths: {
      state: "/tmp/state",
      config: "/tmp/config",
      sessions: "/tmp/sessions",
    },
    ...overrides,
  };
}

interface Harness {
  deps: ServiceCommandDeps;
  stdout: () => string;
  stderr: () => string;
  config: () => ServiceConfigData;
  calls: {
    discover: Array<DiscoverOptions | undefined>;
    ensure: Array<EnsureOptions | undefined>;
    stop: Array<StopOptions | undefined>;
    readLogs: number[];
    ensureRemoteTunnel: number;
    writeConfig: ServiceConfigData[];
    confirmPrompts: string[];
    order: string[];
  };
}

function createHarness(
  initialConfig: ServiceConfigData = {},
  overrides: Partial<ServiceCommandDeps> = {},
): Harness {
  let currentConfig: ServiceConfigData = structuredClone(initialConfig);
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const calls: Harness["calls"] = {
    discover: [],
    ensure: [],
    stop: [],
    readLogs: [],
    ensureRemoteTunnel: 0,
    writeConfig: [],
    confirmPrompts: [],
    order: [],
  };

  const defaultEndpoint: Endpoint = {
    url: "http://127.0.0.1:7317",
    auth: { type: "basic", username: "atom-lite", password: "secret" },
  };

  const deps: ServiceCommandDeps = {
    version: "1.2.3",
    readConfig: () => structuredClone(currentConfig),
    writeConfig: (next) => {
      calls.order.push("writeConfig");
      currentConfig = structuredClone(next);
      calls.writeConfig.push(structuredClone(next));
    },
    ensurePassword: () => currentConfig.password ?? "generated-password",
    readLogs: (lines) => {
      calls.readLogs.push(lines);
      return "";
    },
    discover: async (opts) => {
      calls.order.push("discover");
      calls.discover.push(opts);
      return defaultEndpoint;
    },
    ensure: async (opts) => {
      calls.order.push("ensure");
      calls.ensure.push(opts);
      return defaultEndpoint;
    },
    stop: async (opts) => {
      calls.order.push("stop");
      calls.stop.push(opts);
    },
    fetchInfo: async () => makeServerInfo(),
    requestPair: async () => ({ code: "PAIRCODE123", expires_in: 300 }),
    listSessions: async () => [],
    ensureRemoteTunnel: async () => {
      calls.order.push("ensureRemoteTunnel");
      calls.ensureRemoteTunnel += 1;
    },
    remoteTunnelHostname: async (route) => `${route}.tunnel.example.dev`,
    isInteractive: () => false,
    confirmInteractive: async (prompt) => {
      calls.confirmPrompts.push(prompt);
      return false;
    },
    stdout: (text) => outChunks.push(text),
    stderr: (text) => errChunks.push(text),
    remotePollIntervalMs: 10,
    remoteWaitTimeoutMs: 200,
    ...overrides,
  };

  return {
    deps,
    stdout: () => outChunks.join(""),
    stderr: () => errChunks.join(""),
    config: () => currentConfig,
    calls,
  };
}

test("service help, version, and unknown subcommand handling", async () => {
  for (const args of [[], ["--help"], ["-h"], ["help"]]) {
    const h = createHarness();
    const code = await runServiceCommand(args, h.deps);
    assert.equal(code, 0);
    assert.equal(h.stdout(), SERVICE_HELP_TEXT);
    assert.equal(h.stderr(), "");
  }

  const hv = createHarness();
  assert.equal(await runServiceCommand(["--version"], hv.deps), 0);
  assert.equal(hv.stdout(), "1.2.3\n");

  const hu = createHarness();
  assert.equal(await runServiceCommand(["bogus"], hu.deps), 1);
  assert.equal(hu.stderr(), "atom-lite: Unknown service subcommand: bogus\n");
});

test("service start, stop, and restart use expected lifecycle options and ordering", async () => {
  const start = createHarness();
  assert.equal(await runServiceCommand(["start"], start.deps), 0);
  assert.equal(start.stdout(), "http://127.0.0.1:7317\n");
  assert.deepEqual(start.calls.ensure, [{ version: "1.2.3" }]);

  const stop = createHarness();
  assert.equal(await runServiceCommand(["stop"], stop.deps), 0);
  assert.deepEqual(stop.calls.stop, [{ terminals: "clear" }]);

  const restart = createHarness();
  assert.equal(await runServiceCommand(["restart"], restart.deps), 0);
  assert.equal(restart.stdout(), "http://127.0.0.1:7317\n");
  assert.deepEqual(restart.calls.stop, [{ terminals: "handoff" }]);
  assert.deepEqual(restart.calls.ensure, [{ version: "1.2.3" }]);
  assert.deepEqual(restart.calls.order, ["stop", "ensure"]);
});

test("service status is version-agnostic and supports --json in both running and stopped states", async () => {
  const stopped = createHarness(
    {},
    {
      discover: async (opts) => {
        stopped.calls.discover.push(opts);
        return undefined;
      },
    },
  );
  assert.equal(await runServiceCommand(["status"], stopped.deps), 0);
  assert.equal(stopped.stdout(), "stopped\n");
  assert.deepEqual(stopped.calls.discover, [{ version: undefined }]);

  const stoppedJson = createHarness({}, { discover: async () => undefined });
  assert.equal(
    await runServiceCommand(["status", "--json"], stoppedJson.deps),
    0,
  );
  assert.equal(stoppedJson.stdout(), '{"status":"stopped"}\n');

  const running = createHarness();
  assert.equal(await runServiceCommand(["status"], running.deps), 0);
  assert.equal(running.stdout(), "http://127.0.0.1:7317\n");
  assert.deepEqual(running.calls.discover, [{ version: undefined }]);

  const runningJson = createHarness();
  assert.equal(
    await runServiceCommand(["status", "--json"], runningJson.deps),
    0,
  );
  const parsed = JSON.parse(runningJson.stdout()) as ServerInfo;
  assert.equal(parsed.pid, 4242);
  assert.equal(parsed.status, "ready");
});

test("service health and sessions report live info or fail with stopped", async () => {
  const healthOk = createHarness();
  assert.equal(await runServiceCommand(["health"], healthOk.deps), 0);
  assert.equal(JSON.parse(healthOk.stdout()).version, "1.2.3");

  const healthStopped = createHarness({}, { discover: async () => undefined });
  assert.equal(await runServiceCommand(["health"], healthStopped.deps), 1);
  assert.equal(healthStopped.stderr(), "atom-lite: stopped\n");

  const sessionsOk = createHarness(
    {},
    {
      listSessions: async () => [
        {
          id: "sess-1",
          title: "Fix tests",
          workspace: "/repo",
          running: true,
        },
      ],
    },
  );
  assert.equal(await runServiceCommand(["sessions"], sessionsOk.deps), 0);
  assert.match(sessionsOk.stdout(), /sess-1/);
  assert.match(sessionsOk.stdout(), /Fix tests/);
  assert.match(sessionsOk.stdout(), /\[running\]/);

  const sessionsStopped = createHarness(
    {},
    { discover: async () => undefined },
  );
  assert.equal(await runServiceCommand(["sessions"], sessionsStopped.deps), 1);
  assert.equal(sessionsStopped.stderr(), "atom-lite: stopped\n");
});

test("service logs defaults to 50 lines, validates --lines, and prints nothing on empty log", async () => {
  const empty = createHarness();
  assert.equal(await runServiceCommand(["logs"], empty.deps), 0);
  assert.deepEqual(empty.calls.readLogs, [50]);
  assert.equal(empty.stdout(), "");

  const withLogs = createHarness(
    {},
    {
      readLogs: (lines) => {
        withLogs.calls.readLogs.push(lines);
        return "line-1\nline-2\n";
      },
    },
  );
  assert.equal(
    await runServiceCommand(["logs", "--lines", "12"], withLogs.deps),
    0,
  );
  assert.deepEqual(withLogs.calls.readLogs, [12]);
  assert.equal(withLogs.stdout(), "line-1\nline-2\n");

  for (const badArgs of [
    ["logs", "--lines"],
    ["logs", "--lines", "0"],
    ["logs", "--lines", "-3"],
    ["logs", "--lines", "2.5"],
    ["logs", "--lines=abc"],
  ]) {
    const h = createHarness();
    assert.equal(await runServiceCommand(badArgs, h.deps), 1);
    assert.equal(h.stderr(), "atom-lite: Lines must be a positive integer\n");
  }
});

test("service get hides password, redacts remote route to {}, and returns each key accurately", async () => {
  const full = createHarness({
    disabled: false,
    hostname: "0.0.0.0",
    port: 7317,
    password: "super-secret-password",
    cors: ["https://app.example.com"],
    env: { HTTPS_PROXY: "http://proxy:8080" },
    remote: { route: "abcdef0123456789" },
    remoteAccepted: true,
  });

  assert.equal(await runServiceCommand(["get"], full.deps), 0);
  const printed = JSON.parse(full.stdout()) as Record<string, unknown>;
  assert.equal("password" in printed, false);
  assert.deepEqual(printed.remote, {});
  assert.equal(printed.hostname, "0.0.0.0");
  assert.equal(printed.port, 7317);

  const runGet = async (
    args: string[],
    cfg: ServiceConfigData = full.config(),
  ) => {
    const h = createHarness(cfg);
    const code = await runServiceCommand(["get", ...args], h.deps);
    return { code, stdout: h.stdout(), stderr: h.stderr() };
  };

  assert.equal((await runGet(["disabled"])).stdout, "false\n");
  assert.equal(
    (await runGet(["disabled"], { disabled: true })).stdout,
    "true\n",
  );
  assert.equal((await runGet(["hostname"])).stdout, "0.0.0.0\n");
  assert.equal((await runGet(["hostname"], {})).stdout, "\n");
  assert.equal((await runGet(["port"])).stdout, "7317\n");
  assert.equal((await runGet(["port"], {})).stdout, "\n");
  assert.equal((await runGet(["password"])).stdout, "super-secret-password\n");
  assert.equal((await runGet(["password"], {})).stdout, "generated-password\n");
  assert.equal(
    (await runGet(["cors"])).stdout,
    '["https://app.example.com"]\n',
  );
  assert.equal((await runGet(["cors"], {})).stdout, "[]\n");
  assert.deepEqual(JSON.parse((await runGet(["env"])).stdout), {
    HTTPS_PROXY: "http://proxy:8080",
  });
  assert.equal(
    (await runGet(["env", "HTTPS_PROXY"])).stdout,
    "http://proxy:8080\n",
  );
  assert.equal((await runGet(["env", "MISSING"])).stdout, "\n");
  assert.equal((await runGet(["remote"])).stdout, "true\n");
  assert.equal((await runGet(["remote"], {})).stdout, "false\n");

  const extraArg = await runGet(["port", "extra"]);
  assert.equal(extraArg.code, 1);
  assert.equal(
    extraArg.stderr,
    "atom-lite: Usage: atom-lite service get <key>\n",
  );

  const unknown = await runGet(["unknownKey"]);
  assert.equal(unknown.code, 1);
  assert.equal(
    unknown.stderr,
    "atom-lite: Unknown service config key: unknownKey\n",
  );
});

test("service set validates every key, enforces reserved env protection, and handles remote", async () => {
  const nestedNonEnv = createHarness();
  assert.equal(
    await runServiceCommand(
      ["set", "port", "7317", "extra"],
      nestedNonEnv.deps,
    ),
    1,
  );
  assert.equal(
    nestedNonEnv.stderr(),
    "atom-lite: Usage: atom-lite service set <key> <value>\n",
  );

  // disabled
  const badDisabled = createHarness();
  assert.equal(
    await runServiceCommand(["set", "disabled", "yes"], badDisabled.deps),
    1,
  );
  assert.equal(
    badDisabled.stderr(),
    "atom-lite: Disabled must be true or false\n",
  );

  const disTrue = createHarness();
  assert.equal(
    await runServiceCommand(["set", "disabled", "true"], disTrue.deps),
    0,
  );
  assert.deepEqual(disTrue.calls.stop, [{ terminals: "clear" }]);
  assert.equal(disTrue.config().disabled, true);

  const disFalse = createHarness({ disabled: true });
  assert.equal(
    await runServiceCommand(["set", "disabled", "false"], disFalse.deps),
    0,
  );
  assert.equal(disFalse.calls.stop.length, 0);
  assert.equal(disFalse.config().disabled, false);

  // hostname & password
  const hostSet = createHarness();
  assert.equal(
    await runServiceCommand(["set", "hostname", "0.0.0.0"], hostSet.deps),
    0,
  );
  assert.equal(hostSet.calls.stop.length, 1);
  assert.equal(hostSet.config().hostname, "0.0.0.0");

  const passSet = createHarness();
  assert.equal(
    await runServiceCommand(["set", "password", "new-secret"], passSet.deps),
    0,
  );
  assert.equal(passSet.calls.stop.length, 1);
  assert.equal(passSet.config().password, "new-secret");

  // port
  for (const badPort of ["0", "-1", "65536", "80.5", "abc"]) {
    const h = createHarness();
    assert.equal(await runServiceCommand(["set", "port", badPort], h.deps), 1);
    assert.equal(h.stderr(), "atom-lite: Port must be between 1 and 65535\n");
    assert.equal(h.calls.stop.length, 0);
  }
  const goodPort = createHarness();
  assert.equal(
    await runServiceCommand(["set", "port", "8443"], goodPort.deps),
    0,
  );
  assert.equal(goodPort.calls.stop.length, 1);
  assert.equal(goodPort.config().port, 8443);

  // cors
  for (const badCors of [
    "https://example.com/",
    "https://example.com/path",
    "ftp://example.com",
    "example.com",
    "https://example.com?a=1",
    "https://a.example.com,",
  ]) {
    const h = createHarness();
    assert.equal(await runServiceCommand(["set", "cors", badCors], h.deps), 1);
    assert.equal(
      h.stderr(),
      "atom-lite: CORS must be a comma-separated list of HTTP(S) origins without paths or trailing slashes\n",
    );
  }
  const goodCors = createHarness();
  assert.equal(
    await runServiceCommand(
      ["set", "cors", "https://a.example.com, http://localhost:3000"],
      goodCors.deps,
    ),
    0,
  );
  assert.equal(goodCors.calls.stop.length, 1);
  assert.deepEqual(goodCors.config().cors, [
    "https://a.example.com",
    "http://localhost:3000",
  ]);

  // env
  const missingEnvVal = createHarness();
  assert.equal(
    await runServiceCommand(["set", "env", "FOO"], missingEnvVal.deps),
    1,
  );
  assert.equal(
    missingEnvVal.stderr(),
    "atom-lite: Usage: atom-lite service set env <key> <value>\n",
  );

  for (const reserved of [
    "XDG_STATE_HOME",
    "ATOM_LITE_PASSWORD",
    "ATOM_LITE_PTY_HANDOFF",
    "ATOM_LITE_SURFACE",
  ]) {
    const h = createHarness();
    assert.equal(
      await runServiceCommand(["set", "env", reserved, "val"], h.deps),
      1,
    );
    assert.equal(
      h.stderr(),
      `atom-lite: Cannot override reserved environment variable: ${reserved}\n`,
    );
    assert.equal(h.calls.stop.length, 0);
  }

  const goodEnv = createHarness();
  assert.equal(
    await runServiceCommand(
      ["set", "env", "HTTPS_PROXY", "http://proxy:8080"],
      goodEnv.deps,
    ),
    0,
  );
  assert.equal(goodEnv.calls.stop.length, 1);
  assert.deepEqual(goodEnv.config().env, { HTTPS_PROXY: "http://proxy:8080" });

  // remote
  const badRemote = createHarness();
  assert.equal(
    await runServiceCommand(["set", "remote", "maybe"], badRemote.deps),
    1,
  );
  assert.equal(badRemote.stderr(), "atom-lite: Remote must be true or false\n");

  const enableRemote = createHarness();
  assert.equal(
    await runServiceCommand(["set", "remote", "true"], enableRemote.deps),
    0,
  );
  assert.equal(enableRemote.calls.ensureRemoteTunnel, 1);
  assert.equal(enableRemote.calls.stop.length, 1);
  assert.match(enableRemote.config().remote?.route ?? "", /^[0-9a-f]{16}$/);
  assert.equal(enableRemote.config().remoteAccepted, true);

  const preserveRoute = createHarness({
    remote: { route: "1122334455667788" },
  });
  assert.equal(
    await runServiceCommand(["set", "remote", "true"], preserveRoute.deps),
    0,
  );
  assert.equal(preserveRoute.config().remote?.route, "1122334455667788");

  const disableRemote = createHarness({
    remote: { route: "1122334455667788" },
  });
  assert.equal(
    await runServiceCommand(["set", "remote", "false"], disableRemote.deps),
    0,
  );
  assert.equal(disableRemote.calls.stop.length, 1);
  assert.equal(disableRemote.config().remote, undefined);
  assert.equal(disableRemote.config().remoteAccepted, true);

  // unknown key
  const unknown = createHarness();
  assert.equal(
    await runServiceCommand(["set", "bogus", "123"], unknown.deps),
    1,
  );
  assert.equal(
    unknown.stderr(),
    "atom-lite: Unknown service config key: bogus\n",
  );
});

test("service unset removes keys and does NOT stop service for unset disabled", async () => {
  const unsetDisabled = createHarness({ disabled: true, port: 7317 });
  assert.equal(
    await runServiceCommand(["unset", "disabled"], unsetDisabled.deps),
    0,
  );
  assert.equal(unsetDisabled.calls.stop.length, 0);
  assert.equal("disabled" in unsetDisabled.config(), false);
  assert.equal(unsetDisabled.config().port, 7317);

  for (const key of ["hostname", "port", "password", "cors"] as const) {
    const h = createHarness({
      hostname: "0.0.0.0",
      port: 7317,
      password: "pw",
      cors: ["https://a.example"],
    });
    assert.equal(await runServiceCommand(["unset", key], h.deps), 0);
    assert.equal(h.calls.stop.length, 1);
    assert.equal(key in h.config(), false);
  }

  const unsetEnvNoName = createHarness({ env: { A: "1" } });
  assert.equal(
    await runServiceCommand(["unset", "env"], unsetEnvNoName.deps),
    1,
  );
  assert.equal(
    unsetEnvNoName.stderr(),
    "atom-lite: Usage: atom-lite service unset env <key>\n",
  );

  const unsetEnv = createHarness({ env: { A: "1", B: "2" } });
  assert.equal(
    await runServiceCommand(["unset", "env", "A"], unsetEnv.deps),
    0,
  );
  assert.equal(unsetEnv.calls.stop.length, 1);
  assert.deepEqual(unsetEnv.config().env, { B: "2" });

  const unsetRemote = createHarness({ remote: { route: "abcdef0123456789" } });
  assert.equal(
    await runServiceCommand(["unset", "remote"], unsetRemote.deps),
    0,
  );
  assert.equal(unsetRemote.calls.stop.length, 1);
  assert.equal(unsetRemote.config().remote, undefined);
  assert.equal(unsetRemote.config().remoteAccepted, true);

  const unsetUnknown = createHarness();
  assert.equal(
    await runServiceCommand(["unset", "nope"], unsetUnknown.deps),
    1,
  );
  assert.equal(
    unsetUnknown.stderr(),
    "atom-lite: Unknown service config key: nope\n",
  );
});

test("service pair rejects disabled service and --remote with --url", async () => {
  const disabled = createHarness({ disabled: true });
  assert.equal(await runServiceCommand(["pair"], disabled.deps), 1);
  assert.equal(
    disabled.stderr(),
    "atom-lite: Pairing requires the background service; run `atom-lite service unset disabled` first\n",
  );

  const conflict = createHarness();
  assert.equal(
    await runServiceCommand(
      ["pair", "--remote", "--url", "https://atom.example.com"],
      conflict.deps,
    ),
    1,
  );
  assert.equal(
    conflict.stderr(),
    "atom-lite: --remote cannot be combined with --url\n",
  );
});

test("service pair prints SSH port-forward hint for loopback-only links and QR code for LAN/--url links", async () => {
  const loopback = createHarness(
    {},
    {
      fetchInfo: async () =>
        makeServerInfo({ urls: ["http://127.0.0.1:7317"] }),
    },
  );
  assert.equal(await runServiceCommand(["pair"], loopback.deps), 0);
  const loopOut = loopback.stdout();
  assert.match(
    loopOut,
    /^Open a link to connect\. Links work once and expire in 5 minutes\.\n/,
  );
  assert.match(
    loopOut,
    /http:\/\/127\.0\.0\.1:7317\/auth\/connect\/PAIRCODE123/,
  );
  assert.match(loopOut, /ssh -L 7317:127\.0\.0\.1:7317 <host>/);
  assert.match(loopOut, /atom-lite service set hostname 0\.0\.0\.0/);

  const lan = createHarness(
    {},
    {
      fetchInfo: async () =>
        makeServerInfo({
          urls: ["http://127.0.0.1:7317", "http://192.168.1.25:7317"],
        }),
    },
  );
  assert.equal(await runServiceCommand(["pair"], lan.deps), 0);
  const lanOut = lan.stdout();
  assert.match(
    lanOut,
    /http:\/\/127\.0\.0\.1:7317\/auth\/connect\/PAIRCODE123/,
  );
  assert.match(
    lanOut,
    /http:\/\/192\.168\.1\.25:7317\/auth\/connect\/PAIRCODE123/,
  );
  assert.doesNotMatch(lanOut, /ssh -L/);
  // Terminal QR code renders Unicode block characters.
  assert.match(lanOut, /[▄▀█]/);

  const custom = createHarness();
  assert.equal(
    await runServiceCommand(
      ["pair", "--url", "https://atom.example.com/"],
      custom.deps,
    ),
    0,
  );
  const customOut = custom.stdout();
  assert.match(
    customOut,
    /https:\/\/atom\.example\.com\/auth\/connect\/PAIRCODE123/,
  );
  assert.match(customOut, /[▄▀█]/);
});

test("service pair --remote handles consent prompt, --yes, remoteAccepted skip, polling, and timeout hint", async () => {
  // 1. Non-interactive without --yes prints 3-line warning + guidance and exits 1.
  const nonInteractive = createHarness({}, { isInteractive: () => false });
  assert.equal(
    await runServiceCommand(["pair", "--remote"], nonInteractive.deps),
    1,
  );
  assert.match(
    nonInteractive.stderr(),
    /This will expose your Atom-lite server to the internet\.\nTraffic is end-to-end encrypted, and access requires your server password\.\nTo pair locally instead, run `atom-lite service pair` without the --remote flag\.\n/,
  );
  assert.match(
    nonInteractive.stderr(),
    /Run interactively or pass --yes to continue\./,
  );
  assert.equal(nonInteractive.calls.ensureRemoteTunnel, 0);

  // 2. Interactive declined exits 1 without enabling remote.
  const declined = createHarness(
    {},
    {
      isInteractive: () => true,
      confirmInteractive: async () => false,
    },
  );
  assert.equal(await runServiceCommand(["pair", "--remote"], declined.deps), 1);
  assert.equal(declined.calls.ensureRemoteTunnel, 0);

  // 3. Interactive accepted enables remote, polls until tunnel URL appears, prints link + QR.
  let pollCount = 0;
  const accepted = createHarness(
    {},
    {
      isInteractive: () => true,
      confirmInteractive: async (prompt) => {
        accepted.calls.confirmPrompts.push(prompt);
        return true;
      },
      fetchInfo: async () => {
        pollCount += 1;
        const route = accepted.config().remote?.route ?? "";
        if (pollCount < 3) {
          return makeServerInfo({ urls: ["http://127.0.0.1:7317"] });
        }
        return makeServerInfo({
          urls: [
            "http://127.0.0.1:7317",
            `https://${route}.tunnel.example.dev`,
          ],
        });
      },
    },
  );
  assert.equal(await runServiceCommand(["pair", "--remote"], accepted.deps), 0);
  assert.equal(accepted.calls.confirmPrompts.length, 1);
  assert.equal(accepted.calls.ensureRemoteTunnel, 1);
  assert.equal(pollCount, 3);
  const route = accepted.config().remote?.route ?? "";
  assert.match(route, /^[0-9a-f]{16}$/);
  assert.match(
    accepted.stdout(),
    new RegExp(
      `https://${route}\\.tunnel\\.example\\.dev/auth/connect/PAIRCODE123`,
    ),
  );
  assert.match(accepted.stdout(), /[▄▀█]/);

  // 4. --yes skips interactive prompt when non-interactive, still prints warning.
  const withYes = createHarness(
    {},
    {
      isInteractive: () => false,
      fetchInfo: async () => {
        const r = withYes.config().remote?.route ?? "";
        return makeServerInfo({
          urls: [`https://${r}.tunnel.example.dev`],
        });
      },
    },
  );
  assert.equal(
    await runServiceCommand(["pair", "--remote", "--yes"], withYes.deps),
    0,
  );
  assert.match(
    withYes.stderr(),
    /This will expose your Atom-lite server to the internet\./,
  );
  assert.equal(withYes.calls.ensureRemoteTunnel, 1);

  // 5. remoteAccepted=true skips both 3-line warning and confirmation prompt.
  const preAccepted = createHarness(
    { remoteAccepted: true },
    {
      isInteractive: () => false,
      fetchInfo: async () => {
        const r = preAccepted.config().remote?.route ?? "";
        return makeServerInfo({
          urls: [`https://${r}.tunnel.example.dev`],
        });
      },
    },
  );
  assert.equal(
    await runServiceCommand(["pair", "--remote"], preAccepted.deps),
    0,
  );
  assert.equal(preAccepted.stderr(), "");
  assert.equal(preAccepted.calls.ensureRemoteTunnel, 1);

  // 6. Existing config.remote skips warning/prompt/setup and pairs directly.
  const alreadyRemote = createHarness(
    { remote: { route: "fedcba9876543210" } },
    {
      isInteractive: () => false,
      fetchInfo: async () =>
        makeServerInfo({
          urls: ["https://fedcba9876543210.tunnel.example.dev"],
        }),
    },
  );
  assert.equal(
    await runServiceCommand(["pair", "--remote"], alreadyRemote.deps),
    0,
  );
  assert.equal(alreadyRemote.stderr(), "");
  assert.equal(alreadyRemote.calls.ensureRemoteTunnel, 0);
  assert.equal(alreadyRemote.calls.stop.length, 0);
  assert.match(
    alreadyRemote.stdout(),
    /https:\/\/fedcba9876543210\.tunnel\.example\.dev\/auth\/connect\/PAIRCODE123/,
  );

  // 7. Timeout waiting for tunnel prints exact retry + proxy hint and exits 1.
  const timedOut = createHarness(
    { remote: { route: "abcdef0123456789" }, remoteAccepted: true },
    {
      remotePollIntervalMs: 5,
      remoteWaitTimeoutMs: 25,
      fetchInfo: async () =>
        makeServerInfo({ urls: ["http://127.0.0.1:7317"] }),
    },
  );
  assert.equal(await runServiceCommand(["pair", "--remote"], timedOut.deps), 1);
  assert.equal(
    timedOut.stderr(),
    "Timed out waiting for the remote tunnel; run `atom-lite service pair --remote` again to retry.\n" +
      "Behind an HTTP proxy, give the background service its address with `atom-lite service set env HTTPS_PROXY <url>` (and `NODE_USE_ENV_PROXY=1` on Node 22, or `NO_PROXY` for hosts to reach directly).\n",
  );
});

test("parseServeArgs and runServeCommand validate modes, ports, CORS, and pass options to runServerProcess", async () => {
  // Default foreground mode with flags
  const fg = parseServeArgs([
    "8080",
    "--hostname",
    "0.0.0.0",
    "--cors",
    "https://a.example",
    "--cors=https://b.example:3000",
    "--no-browser",
    "--share",
    "--no-qr",
  ]);
  assert.equal(fg.ok, true);
  if (fg.ok) {
    assert.equal(fg.value.help, false);
    assert.deepEqual(fg.value.options, {
      mode: "default",
      hostname: "0.0.0.0",
      port: 8080,
      cors: ["https://a.example", "https://b.example:3000"],
      noBrowser: true,
      share: true,
      showQr: false,
    });
  }

  // Port 0 allowed in foreground and --stdio, rejected in --service
  const fgZero = parseServeArgs(["--port", "0"]);
  assert.equal(fgZero.ok, true);
  if (fgZero.ok) assert.equal(fgZero.value.options.port, 0);

  const stdioZero = parseServeArgs(["--stdio", "--port", "0"]);
  assert.equal(stdioZero.ok, true);
  if (stdioZero.ok) {
    assert.equal(stdioZero.value.options.mode, "stdio");
    assert.equal(stdioZero.value.options.port, 0);
  }

  const svcZero = parseServeArgs(["--port", "0", "--service"]);
  assert.equal(svcZero.ok, false);
  if (!svcZero.ok)
    assert.equal(svcZero.error, "Port must be between 1 and 65535");

  const svcValid = parseServeArgs(["--service", "--port", "7317"]);
  assert.equal(svcValid.ok, true);
  if (svcValid.ok) {
    assert.equal(svcValid.value.options.mode, "service");
    assert.equal(svcValid.value.options.port, 7317);
  }

  // Mutual exclusions
  for (const [args, expectedError] of [
    [["--service", "--stdio"], "--service cannot be combined with --stdio"],
    [["--share", "--service"], "--share cannot be combined with --service"],
    [["--share", "--stdio"], "--share cannot be combined with --stdio"],
    [
      ["7317", "--port", "8080"],
      "Cannot specify both a positional port and --port",
    ],
  ] as const) {
    const res = parseServeArgs([...args]);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error, expectedError);
  }

  // Invalid port and CORS
  assert.equal(parseServeArgs(["--port", "70000"]).ok, false);
  assert.equal(parseServeArgs(["--port", "abc"]).ok, false);
  assert.equal(parseServeArgs(["--cors", "https://example.com/"]).ok, false);
  assert.equal(
    parseServeArgs(["--cors", "https://example.com/path"]).ok,
    false,
  );

  // runServeCommand help vs execution vs error
  const helpOut: string[] = [];
  let ran = false;
  assert.equal(
    await runServeCommand(["--help"], {
      runServerProcess: async () => {
        ran = true;
      },
      stdout: (t) => helpOut.push(t),
    }),
    0,
  );
  assert.equal(ran, false);
  assert.equal(helpOut.join(""), SERVE_HELP_TEXT);

  let receivedOptions: ServeRunOptions | undefined;
  assert.equal(
    await runServeCommand(["--stdio", "--port", "0"], {
      runServerProcess: async (opts) => {
        receivedOptions = opts;
      },
    }),
    0,
  );
  assert.deepEqual(receivedOptions, {
    mode: "stdio",
    port: 0,
    showQr: true,
  });

  const errOut: string[] = [];
  assert.equal(
    await runServeCommand(["--service", "--stdio"], {
      runServerProcess: async () => {},
      stderr: (t) => errOut.push(t),
    }),
    1,
  );
  assert.equal(
    errOut.join(""),
    "atom-lite: --service cannot be combined with --stdio\n",
  );
});
