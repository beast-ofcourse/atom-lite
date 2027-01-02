// Spec: service paths, secure atomic JSON writes, log rotation, service config
// validation/sanitization, log readers, selfCommand flag filtering, and port owner formatting.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  atomicWriteJson,
  ensureSecureDir,
  openServiceLogFd,
  ptyHandoffSidecarPath,
  ptyRegistrationPath,
  ptySocketPath,
  ptyStateDir,
  rotateLogIfNeeded,
  serviceConfigPath,
  serviceLogDir,
  serviceLogPath,
  serviceRegistrationPath,
  serviceRotatedLogPath,
  turnJournalDir,
  turnJournalPath,
} from "../../dist/service/paths.js";
import {
  ensureServicePassword,
  filterReservedServiceEnv,
  generateRemoteRoute,
  parseBooleanValue,
  parseCorsValue,
  parsePortValue,
  readServiceConfig,
  readServiceLogs,
  readServiceLogTail,
  sanitizedServiceConfig,
  validateEnvKey,
  writeServiceConfig,
} from "../../dist/service/config.js";
import {
  filterNodeFlags,
  selfCommand,
} from "../../dist/service/self-command.js";
import {
  describePortOwner,
  formatPortConflictMessage,
  parseLsofPortOwner,
  parseSsPortOwner,
} from "../../dist/service/port-owner.js";
import { RESERVED_SERVICE_ENV_VARS } from "../../dist/service/protocol.js";

const ENV_KEYS = [
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "PI_CODING_AGENT_DIR",
  "ATOM_LITE_TELEMETRY",
] as const;

let rootDir = "";
const savedEnv: Record<string, string | undefined> = {};

before(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  rootDir = mkdtempSync(join(tmpdir(), "atom-service-config-"));
  const home = join(rootDir, "home");
  const config = join(rootDir, "config");
  const state = join(rootDir, "state");
  const agent = join(rootDir, "agent");
  for (const dir of [home, config, state, agent]) {
    mkdirSync(dir, { recursive: true });
  }
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = config;
  process.env.XDG_STATE_HOME = state;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.ATOM_LITE_TELEMETRY = "0";
});

after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

describe("service paths and secure filesystem primitives", () => {
  test("computes isolated state, config, log, turn journal, and PTY paths", () => {
    assert.ok(serviceRegistrationPath().endsWith("service.json"));
    assert.ok(serviceConfigPath().endsWith("service.json"));
    assert.notEqual(serviceRegistrationPath(), serviceConfigPath());
    assert.equal(serviceLogPath(), join(serviceLogDir(), "service.log"));
    assert.equal(serviceRotatedLogPath(), `${serviceLogPath()}.1`);
    assert.equal(
      turnJournalPath("sess-123"),
      join(turnJournalDir(), "sess-123.json"),
    );
    assert.ok(ptyRegistrationPath().startsWith(ptyStateDir()));
    assert.equal(
      ptyHandoffSidecarPath("/tmp/custom-reg.json"),
      "/tmp/custom-reg.json.pty-handoff",
    );
    assert.equal(
      ptyHandoffSidecarPath(),
      `${serviceRegistrationPath()}.pty-handoff`,
    );

    const sock = ptySocketPath();
    if (process.platform === "win32") {
      assert.match(sock, /^\\\\\.\\pipe\\atom-lite-pty-[0-9a-f]{12}$/);
    } else {
      assert.match(sock, /atom-lite-pty[/\\][0-9a-f]{12}\.sock$/);
    }

    assert.throws(() => turnJournalPath("../escape"), /Invalid session id/);
    assert.throws(() => turnJournalPath("a/b"), /Invalid session id/);
    assert.throws(() => turnJournalPath(""), /Invalid session id/);
  });

  test("ensureSecureDir and atomicWriteJson enforce owner-only permissions and leave no tmp files", () => {
    const dir = join(rootDir, "secure-dir", "nested");
    ensureSecureDir(dir);
    if (process.platform !== "win32") {
      assert.equal(statSync(dir).mode & 0o777, 0o700);
    }

    const filePath = join(dir, "data.json");
    atomicWriteJson(filePath, { hello: "world", count: 2 });
    assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")), {
      hello: "world",
      count: 2,
    });
    if (process.platform !== "win32") {
      assert.equal(statSync(filePath).mode & 0o777, 0o600);
    }
    assert.deepEqual(readdirSync(dir), ["data.json"]);
  });

  test("atomicWriteJson cleans up temp file when rename fails", () => {
    const dir = join(rootDir, "rename-fail");
    mkdirSync(dir, { recursive: true });
    // Create a directory at the target path so renameSync fails with EISDIR/EPERM.
    const targetDir = join(dir, "occupied");
    mkdirSync(targetDir);

    assert.throws(() => atomicWriteJson(targetDir, { bad: true }));
    assert.deepEqual(readdirSync(dir), ["occupied"]);
  });

  test("rotateLogIfNeeded and openServiceLogFd rotate oversized logs and report startOffset", () => {
    const logPath = join(rootDir, "logs-test", "service.log");
    assert.equal(rotateLogIfNeeded(logPath, 10), false);

    const first = openServiceLogFd(logPath);
    assert.equal(first.startOffset, 0);
    if (process.platform !== "win32") {
      assert.equal(statSync(logPath).mode & 0o777, 0o600);
    }
    closeSync(first.fd);

    writeFileSync(logPath, "0123456789", "utf8"); // 10 bytes
    assert.equal(rotateLogIfNeeded(logPath, 11), false);
    assert.equal(rotateLogIfNeeded(logPath, 10), true);
    assert.equal(existsSync(logPath), false);
    assert.equal(readFileSync(`${logPath}.1`, "utf8"), "0123456789");

    // Replacing previous .1 on next rotation.
    writeFileSync(logPath, "abcdefghij", "utf8");
    assert.equal(rotateLogIfNeeded(logPath, 10), true);
    assert.equal(readFileSync(`${logPath}.1`, "utf8"), "abcdefghij");

    // Reopening appends and returns existing size as startOffset.
    writeFileSync(logPath, "hello", "utf8");
    const reopened = openServiceLogFd(logPath);
    assert.equal(reopened.startOffset, 5);
    closeSync(reopened.fd);
  });
});

describe("service configuration, sanitization, and validators", () => {
  test("readServiceConfig returns {} for missing or corrupt JSON and round-trips valid data", () => {
    const cfgPath = join(rootDir, "cfg", "service.json");
    assert.deepEqual(readServiceConfig(cfgPath), {});

    mkdirSync(join(rootDir, "cfg"), { recursive: true });
    writeFileSync(cfgPath, "{not valid json", "utf8");
    assert.deepEqual(readServiceConfig(cfgPath), {});

    const sample = {
      disabled: false,
      hostname: "127.0.0.1",
      port: 7400,
      password: "secret-password",
      cors: ["http://localhost:3000"],
      env: { NODE_ENV: "production" },
      remote: { route: "0123456789abcdef" },
      remoteAccepted: true,
    };
    writeServiceConfig(sample, cfgPath);
    assert.deepEqual(readServiceConfig(cfgPath), sample);
    if (process.platform !== "win32") {
      assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
    }
  });

  test("sanitizedServiceConfig omits password and replaces remote with {}", () => {
    const input = {
      port: 7317,
      password: "super-secret-value",
      remote: { route: "abcdef0123456789" },
      remoteAccepted: true,
    };
    const sanitized = sanitizedServiceConfig(input);
    assert.equal("password" in sanitized, false);
    assert.deepEqual(sanitized.remote, {});
    assert.equal(sanitized.port, 7317);
    assert.equal(sanitized.remoteAccepted, true);
    // Input is never mutated.
    assert.equal(input.password, "super-secret-value");
    assert.equal(input.remote.route, "abcdef0123456789");

    const withoutRemote = sanitizedServiceConfig({
      port: 7317,
      password: "secret",
    });
    assert.equal("remote" in withoutRemote, false);
    assert.equal("password" in withoutRemote, false);
  });

  test("ensureServicePassword generates, persists, and reuses 32-byte base64url password", () => {
    const cfgPath = join(rootDir, "cfg-pw", "service.json");
    writeServiceConfig({ port: 8123 }, cfgPath);

    const first = ensureServicePassword(cfgPath);
    assert.match(first, /^[A-Za-z0-9_-]{43}$/);
    const second = ensureServicePassword(cfgPath);
    assert.equal(second, first);
    assert.equal(readServiceConfig(cfgPath).port, 8123);
    assert.equal(readServiceConfig(cfgPath).password, first);
  });

  test("filterReservedServiceEnv and validateEnvKey enforce reserved env var rules", () => {
    const input: Record<string, string | undefined> = {
      CUSTOM_VAR: "ok",
      UNSET_VAR: undefined,
      XDG_STATE_HOME: "/bad",
      ATOM_LITE_PASSWORD: "bad",
      ATOM_LITE_PTY_HANDOFF: "bad",
      ATOM_LITE_SURFACE: "bad",
    };
    assert.deepEqual(filterReservedServiceEnv(input), { CUSTOM_VAR: "ok" });

    for (const reserved of RESERVED_SERVICE_ENV_VARS) {
      assert.throws(
        () => validateEnvKey(reserved),
        (err: Error) =>
          err.message ===
          `Cannot override reserved environment variable: ${reserved}`,
      );
    }
    assert.doesNotThrow(() => validateEnvKey("MY_CUSTOM_FLAG"));
  });

  test("parseBooleanValue, parsePortValue, parseCorsValue, and generateRemoteRoute match exact contracts", () => {
    assert.equal(parseBooleanValue("true", "Disabled"), true);
    assert.equal(parseBooleanValue("false", "Disabled"), false);
    assert.throws(
      () => parseBooleanValue("yes", "Disabled"),
      (err: Error) => err.message === "Disabled must be true or false",
    );
    assert.throws(
      () => parseBooleanValue("1", "Remote"),
      (err: Error) => err.message === "Remote must be true or false",
    );

    assert.equal(parsePortValue("1"), 1);
    assert.equal(parsePortValue("7317"), 7317);
    assert.equal(parsePortValue("65535"), 65535);
    for (const bad of ["0", "65536", "-1", "80.5", "abc", "", "1e3"]) {
      assert.throws(
        () => parsePortValue(bad),
        (err: Error) => err.message === "Port must be between 1 and 65535",
      );
    }

    assert.deepEqual(
      parseCorsValue("http://localhost:3000, https://app.example.com:8443"),
      ["http://localhost:3000", "https://app.example.com:8443"],
    );
    const corsMsg =
      "CORS must be a comma-separated list of HTTP(S) origins without paths or trailing slashes";
    for (const bad of [
      "",
      "http://localhost:3000/",
      "http://localhost:3000/api",
      "http://localhost:3000?x=1",
      "ws://localhost:3000",
      "not-a-url",
      "http://localhost:3000,",
    ]) {
      assert.throws(
        () => parseCorsValue(bad),
        (err: Error) => err.message === corsMsg,
      );
    }

    const r1 = generateRemoteRoute();
    const r2 = generateRemoteRoute();
    assert.match(r1, /^[0-9a-f]{16}$/);
    assert.match(r2, /^[0-9a-f]{16}$/);
    assert.notEqual(r1, r2);
  });

  test("readServiceLogs stitches rotated .1 tail and readServiceLogTail slices from startOffset", () => {
    const logPath = join(rootDir, "log-reader", "service.log");
    assert.equal(readServiceLogs(10, logPath), "");

    mkdirSync(join(rootDir, "log-reader"), { recursive: true });
    writeFileSync(`${logPath}.1`, "old1\nold2\nold3\nold4\n", "utf8");
    writeFileSync(logPath, "cur1\ncur2\n", "utf8");

    assert.equal(readServiceLogs(4, logPath), "old3\nold4\ncur1\ncur2");
    assert.equal(readServiceLogs(1, logPath), "cur2");
    assert.equal(
      readServiceLogs(10, logPath),
      "old1\nold2\nold3\nold4\ncur1\ncur2",
    );

    // Tail reading from startOffset and capping at limitBytes.
    writeFileSync(logPath, "prefix-line\nerror-tail-1234567890", "utf8");
    const offset = Buffer.byteLength("prefix-line\n", "utf8");
    assert.equal(
      readServiceLogTail(logPath, offset, 1024),
      "error-tail-1234567890",
    );
    assert.equal(readServiceLogTail(logPath, offset, 10), "1234567890");
    // Out-of-bounds startOffset (after log rotation) falls back to start of file.
    assert.equal(readServiceLogTail(logPath, 999999, 10), "1234567890");
  });
});

describe("selfCommand and port-owner helpers", () => {
  test("filterNodeFlags and selfCommand preserve safe flags and resolve realpath", () => {
    const flags = filterNodeFlags([
      "--inspect=9229",
      "--conditions",
      "development",
      "--conditions=node",
      "--experimental-ffi",
      "--use-system-ca",
      "--use-env-proxy",
      "--enable-source-maps",
      "--no-addons",
      "--no-warnings",
      "--disable-warning=ExperimentalWarning",
      "--import",
      "./setup.mjs",
      "--test",
    ]);
    assert.deepEqual(flags, [
      "--conditions",
      "development",
      "--conditions=node",
      "--experimental-ffi",
      "--use-system-ca",
      "--use-env-proxy",
      "--enable-source-maps",
      "--no-addons",
      "--no-warnings",
      "--disable-warning=ExperimentalWarning",
    ]);

    const realFile = join(rootDir, "real-entry.js");
    const linkFile = join(rootDir, "link-entry.js");
    writeFileSync(realFile, "console.log('hi');\n", "utf8");
    symlinkSync(realFile, linkFile);

    const cmd = selfCommand({
      execPath: "/usr/bin/node",
      execArgv: ["--no-warnings", "--inspect"],
      entrypoint: linkFile,
    });
    assert.equal(cmd[0], "/usr/bin/node");
    assert.equal(cmd[1], "--no-warnings");
    assert.equal(cmd[2], statSync(realFile).isFile() ? cmd[2] : "");
    assert.ok(cmd[2]!.endsWith("real-entry.js"));

    // Fallback when entrypoint does not exist on disk.
    const missing = selfCommand({
      execPath: "/usr/bin/node",
      execArgv: [],
      entrypoint: "/nonexistent/atom-lite/main.js",
    });
    assert.deepEqual(missing, [
      "/usr/bin/node",
      "/nonexistent/atom-lite/main.js",
    ]);
  });

  test("port-owner parsing and formatPortConflictMessage produce exact contract strings", async () => {
    assert.equal(parseLsofPortOwner("p4242\ncnode\n"), "PID 4242 (node)");
    assert.equal(
      parseSsPortOwner(
        'LISTEN 0 511 127.0.0.1:7317 0.0.0.0:* users:(("node",pid=5151,fd=20))\n',
        "127.0.0.1",
      ),
      "PID 5151 (node)",
    );

    assert.equal(
      formatPortConflictMessage(7317, "127.0.0.1", "PID 4242 (node)"),
      "Managed service port 7317 on 127.0.0.1 is already in use by PID 4242 (node). Configure another port with `atom-lite service set port 7317` and start the service again.",
    );
    assert.equal(describePortOwner(0, "127.0.0.1"), "another process");

    // Non-throwing live lookup against an ephemeral listener.
    const server = createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      const owner = describePortOwner(addr.port, "127.0.0.1");
      assert.ok(
        owner === "another process" || owner.includes(`PID ${process.pid}`),
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
