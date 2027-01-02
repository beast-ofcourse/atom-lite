// Spec: end-to-end service lifecycle — discover, incumbent, stop (SIGTERM/SIGKILL,
// stale cleanup, PTY handoff), ensure (reuse, spawn, version-mismatch replacement,
// 3-timeout unresponsive recovery with PID-reuse guard, failure surfacing), and
// startStandalone (stdin lease, readiness parsing, early exit, timeout, close escalation).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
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
import {
  discover,
  ensure,
  incumbent,
  stop,
} from "../../dist/service/lifecycle.js";
import { startStandalone } from "../../dist/service/standalone.js";
import {
  readRegistration,
  writeRegistration,
} from "../../dist/service/registration.js";
import {
  atomicWriteJson,
  ptyHandoffSidecarPath,
} from "../../dist/service/paths.js";
import {
  PASSWORD_ENV,
  PROTOCOL_VERSION,
  PTY_HANDOFF_ENV,
  SERVICE_USERNAME,
  SURFACE_ENV,
  type ServiceRegistration,
} from "../../dist/service/protocol.js";

const ENV_KEYS = [
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "PI_CODING_AGENT_DIR",
  "ATOM_LITE_TELEMETRY",
] as const;

let rootDir = "";
let fixtureScriptPath = "";
let standaloneFixturePath = "";
const savedEnv: Record<string, string | undefined> = {};
const spawnedPids = new Set<number>();
const capturedWarnings: string[] = [];
let origConsoleWarn: typeof console.warn | undefined;

function trackPid(pid: number | undefined): void {
  if (typeof pid === "number" && pid > 0) spawnedPids.add(pid);
}

function killTracked(): void {
  for (const pid of spawnedPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
  spawnedPids.clear();
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reusable fake service process script controlled via env vars:
 * - FIXTURE_REG_FILE: path to registration JSON
 * - FIXTURE_ID, FIXTURE_VERSION, FIXTURE_PROTOCOL, FIXTURE_PASSWORD
 * - FIXTURE_INFO_STATUS (default 200), FIXTURE_HANG ("1" to stall /api/info)
 * - FIXTURE_IGNORE_SHUTDOWN ("1"), FIXTURE_IGNORE_SIGTERM ("1")
 * - FIXTURE_HANDOFF_TICKET (ticket string returned by /api/server/pty/handoff)
 * - FIXTURE_ENV_DUMP_FILE (write JSON of received env vars)
 * - FIXTURE_READY_AFTER_MS (delay before switching from 503 to 200)
 */
const FAKE_SERVICE_SOURCE = `
import { createServer } from "node:http";
import { writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const regFile = process.env.FIXTURE_REG_FILE;
const id = process.env.FIXTURE_ID || ("svc-" + process.pid + "-" + Date.now());
const version = process.env.FIXTURE_VERSION || "1.0.0";
const protocol = Number(process.env.FIXTURE_PROTOCOL || "1");
const password = process.env.FIXTURE_PASSWORD || "fixture-secret";
const hang = process.env.FIXTURE_HANG === "1";
const ignoreShutdown = process.env.FIXTURE_IGNORE_SHUTDOWN === "1";
const ignoreSigterm = process.env.FIXTURE_IGNORE_SIGTERM === "1";
const handoffTicket = process.env.FIXTURE_HANDOFF_TICKET || "";
const readyAfterMs = Number(process.env.FIXTURE_READY_AFTER_MS || "0");
let statusCode = Number(process.env.FIXTURE_INFO_STATUS || (readyAfterMs > 0 ? "503" : "200"));

if (process.env.FIXTURE_ENV_DUMP_FILE) {
  mkdirSync(dirname(process.env.FIXTURE_ENV_DUMP_FILE), { recursive: true });
  writeFileSync(
    process.env.FIXTURE_ENV_DUMP_FILE,
    JSON.stringify({
      pid: process.pid,
      handoff: process.env.ATOM_LITE_PTY_HANDOFF ?? null,
    }),
    "utf8",
  );
}

if (readyAfterMs > 0) {
  setTimeout(() => {
    statusCode = 200;
  }, readyAfterMs);
}

if (ignoreSigterm) {
  process.on("SIGTERM", () => {
    // Intentionally ignore SIGTERM to test SIGKILL escalation.
  });
} else {
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
}

let server;
function cleanup() {
  try {
    server?.close();
  } catch {}
}

server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/api/info") {
    if (hang) {
      return; // Never reply.
    }
    res.writeHead(statusCode, { "content-type": "application/json" });
    res.end(JSON.stringify({ version, protocol, pid: process.pid }));
    return;
  }
  if (req.method === "POST" && req.url === "/api/server/pty/handoff") {
    res.writeHead(200, { "content-type": "application/json" });
    if (handoffTicket) {
      res.end(
        JSON.stringify({
          handoff: {
            instanceId: "pty-" + id,
            ticket: handoffTicket,
            expiresAt: Date.now() + 60_000,
          },
        }),
      );
    } else {
      res.end(JSON.stringify({ handoff: null }));
    }
    return;
  }
  if (req.method === "POST" && req.url === "/api/server/shutdown") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    if (!ignoreShutdown) {
      setTimeout(() => {
        try {
          unlinkSync(regFile);
        } catch {}
        cleanup();
        process.exit(0);
      }, 10);
    }
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  const url = "http://127.0.0.1:" + addr.port;
  mkdirSync(dirname(regFile), { recursive: true });
  writeFileSync(
    regFile,
    JSON.stringify({
      id,
      version,
      protocol,
      url,
      pid: process.pid,
      password,
      startedAt: new Date().toISOString(),
    }),
    "utf8",
  );
});
`;

const STANDALONE_FIXTURE_SOURCE = `
const mode = process.env.STANDALONE_MODE || "ready";
const args = process.argv.slice(2);

if (mode === "early-exit") {
  process.exit(9);
}

if (mode === "hang-ready") {
  process.stdin.resume();
  // Never emit ready JSON.
  setInterval(() => {}, 1000);
} else {
  // Emit a non-JSON preamble line first to verify JSON line scanning.
  process.stdout.write("starting standalone server...\\n");
  process.stdout.write(
    JSON.stringify({
      url: "http://127.0.0.1:43210",
      args,
      passwordLen: (process.env.ATOM_LITE_PASSWORD || "").length,
      surface: process.env.ATOM_LITE_SURFACE,
    }) + "\\n",
  );

  if (mode === "ignore-eof") {
    process.stdin.resume();
    setInterval(() => {}, 1000);
  } else if (mode === "ignore-term") {
    process.on("SIGTERM", () => {});
    process.stdin.resume();
    setInterval(() => {}, 1000);
  } else {
    process.stdin.resume();
    process.stdin.once("end", () => process.exit(0));
    process.stdin.once("close", () => process.exit(0));
  }
}
`;

async function spawnFixtureService(
  regFile: string,
  env: Record<string, string>,
): Promise<ServiceRegistration> {
  const child = spawn(process.execPath, [fixtureScriptPath], {
    env: { ...process.env, FIXTURE_REG_FILE: regFile, ...env },
    stdio: "ignore",
  });
  trackPid(child.pid);

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const reg = readRegistration(regFile);
    if (reg && reg.pid === child.pid) {
      return reg;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Fixture service did not write registration in time");
}

before(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  rootDir = mkdtempSync(join(tmpdir(), "atom-service-lifecycle-"));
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

  fixtureScriptPath = join(rootDir, "fake-service.mjs");
  writeFileSync(fixtureScriptPath, FAKE_SERVICE_SOURCE, "utf8");

  standaloneFixturePath = join(rootDir, "fake-standalone.mjs");
  writeFileSync(standaloneFixturePath, STANDALONE_FIXTURE_SOURCE, "utf8");

  origConsoleWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    capturedWarnings.push(args.map(String).join(" "));
  };
});

after(() => {
  if (origConsoleWarn) {
    console.warn = origConsoleWarn;
  }
  killTracked();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

describe("service lifecycle and standalone", { concurrency: 2 }, () => {
  describe("discover and incumbent", () => {
    test("discover requires ready + compatible + matching version while incumbent accepts waiting/failed", async () => {
      const regFile = join(rootDir, "disc", "service.json");
      let statusCode = 200;
      let protocol = PROTOCOL_VERSION;
      let version = "1.2.0";

      const server = createServer((req, res) => {
        if (req.url === "/api/info") {
          res.writeHead(statusCode, { "content-type": "application/json" });
          res.end(JSON.stringify({ version, protocol, pid: process.pid }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );

      try {
        const addr = server.address();
        assert.ok(addr && typeof addr === "object");
        const url = `http://127.0.0.1:${addr.port}`;
        writeRegistration(
          {
            id: "disc-1",
            version,
            protocol,
            url,
            pid: process.pid,
            password: "pw",
            startedAt: new Date().toISOString(),
          },
          regFile,
        );

        // Ready + matching version -> discover succeeds.
        const ep = await discover({ file: regFile, version: "1.2.0" });
        assert.equal(ep?.url, url);
        assert.equal(ep?.auth?.username, SERVICE_USERNAME);
        assert.equal(ep?.auth?.password, "pw");

        // Version mismatch -> discover returns undefined, incumbent (version-agnostic) returns it.
        assert.equal(
          await discover({ file: regFile, version: "2.0.0" }),
          undefined,
        );
        const inc = await incumbent({ file: regFile, url });
        assert.equal(inc?.service.state, "ready");
        assert.equal(inc?.endpoint.url, url);
        assert.equal(
          await incumbent({ file: regFile, url: "http://127.0.0.1:9999" }),
          undefined,
        );

        // Waiting (503) -> discover returns undefined, incumbent still returns service.
        statusCode = 503;
        assert.equal(
          await discover({ file: regFile, version: "1.2.0" }),
          undefined,
        );
        const incWaiting = await incumbent({ file: regFile, url });
        assert.equal(incWaiting?.service.state, "waiting");

        // Failed (500) -> discover returns undefined, incumbent still returns service.
        statusCode = 500;
        assert.equal(
          await discover({ file: regFile, version: "1.2.0" }),
          undefined,
        );
        const incFailed = await incumbent({ file: regFile, url });
        assert.equal(incFailed?.service.state, "failed");

        // Incompatible protocol -> both return undefined.
        statusCode = 200;
        protocol = PROTOCOL_VERSION + 1;
        assert.equal(await discover({ file: regFile }), undefined);
        assert.equal(await incumbent({ file: regFile, url }), undefined);

        // ensure() surfaces incompatible protocol and failed (500) decisions without spawning.
        await assert.rejects(
          () =>
            ensure({
              file: regFile,
              version: "1.2.0",
              command: [process.execPath, "-e", "process.exit(99)"],
            }),
          (err: Error) =>
            err.message ===
            "Background service uses an incompatible protocol. Update this client or explicitly restart the service.",
        );

        protocol = PROTOCOL_VERSION;
        statusCode = 500;
        await assert.rejects(
          () =>
            ensure({
              file: regFile,
              version: "1.2.0",
              command: [process.execPath, "-e", "process.exit(99)"],
            }),
          (err: Error) => err.message === "Background service failed to start",
        );

        // Ready + compatible -> ensure() reuses immediately without spawning.
        statusCode = 200;
        let startCalls = 0;
        const reused = await ensure({
          file: regFile,
          version: "1.2.0",
          command: [process.execPath, "-e", "process.exit(99)"],
          onStart() {
            startCalls += 1;
          },
        });
        assert.equal(reused.url, url);
        assert.equal(startCalls, 0);
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe("stop", { concurrency: 2 }, () => {
    test("stops a live service cleanly with PTY handoff sidecar", async () => {
      const handoffRegFile = join(rootDir, "stop-handoff", "service.json");
      const reg1 = await spawnFixtureService(handoffRegFile, {
        FIXTURE_ID: "stop-clean",
        FIXTURE_HANDOFF_TICKET: "ticket-clean",
      });
      await stop({
        file: handoffRegFile,
        terminals: "handoff",
        timing: { stopPollIntervalMs: 10, stopPollAttempts: 30 },
      });
      assert.equal(isAlive(reg1.pid), false);
      assert.equal(existsSync(handoffRegFile), false);
      assert.equal(existsSync(ptyHandoffSidecarPath(handoffRegFile)), true);
    });

    test("escalates to SIGKILL when SIGTERM is ignored and clears stale registrations", async () => {
      const killRegFile = join(rootDir, "stop-kill", "service.json");
      const reg2 = await spawnFixtureService(killRegFile, {
        FIXTURE_ID: "stop-stubborn",
        FIXTURE_IGNORE_SHUTDOWN: "1",
        FIXTURE_IGNORE_SIGTERM: "1",
      });
      await stop({
        file: killRegFile,
        terminals: "clear",
        timing: { stopPollIntervalMs: 10, stopPollAttempts: 4 },
      });
      assert.equal(isAlive(reg2.pid), false);
      assert.equal(existsSync(killRegFile), false);

      // Stale dead PID registration is removed without throwing.
      const staleFile = join(rootDir, "stop-stale", "service.json");
      writeRegistration(
        {
          id: "stale-1",
          version: "1.0.0",
          protocol: PROTOCOL_VERSION,
          url: "http://127.0.0.1:1",
          pid: 999999,
          password: "pw",
          startedAt: new Date().toISOString(),
        },
        staleFile,
      );
      await stop({ file: staleFile });
      assert.equal(existsSync(staleFile), false);
    });
  });

  describe("ensure", { concurrency: 2 }, () => {
    test("spawns contender when missing, fires onStart('missing'), waits for ready, and completes stale handoff", async () => {
      const regFile = join(rootDir, "ensure-spawn", "service.json");
      const dumpFile = join(rootDir, "ensure-spawn", "env-dump.json");
      const starts: Array<{ reason: string; prev?: string }> = [];

      // Seed an unexpired handoff sidecar from an earlier service to verify propagation and cleanup.
      atomicWriteJson(ptyHandoffSidecarPath(regFile), {
        source: { id: "previous-svc", pid: 111, url: "http://127.0.0.1:1" },
        handoff: {
          instanceId: "pty-prev",
          ticket: "ticket-pass-through",
          expiresAt: Date.now() + 60_000,
        },
        expiresAt: Date.now() + 60_000,
      });

      const endpoint = await ensure({
        file: regFile,
        version: "2.0.0",
        command: [process.execPath, fixtureScriptPath],
        env: {
          FIXTURE_REG_FILE: regFile,
          FIXTURE_ID: "fresh-svc",
          FIXTURE_VERSION: "2.0.0",
          FIXTURE_READY_AFTER_MS: "60",
          FIXTURE_ENV_DUMP_FILE: dumpFile,
        },
        timing: {
          pollIntervalMs: 20,
          requestTimeoutMs: 500,
          spawnDelayMs: 1000,
          maxSpawnDelayMs: 2000,
          ensureTimeoutMs: 5000,
        },
        onStart(reason, previousVersion) {
          starts.push({ reason, prev: previousVersion });
        },
      });

      const reg = readRegistration(regFile);
      assert.ok(reg);
      trackPid(reg.pid);

      assert.equal(endpoint.url, reg.url);
      assert.deepEqual(starts, [{ reason: "missing", prev: undefined }]);

      // Contender received ATOM_LITE_PTY_HANDOFF, and sidecar was removed once new service became ready.
      const dumped = JSON.parse(readFileSync(dumpFile, "utf8")) as {
        handoff: string | null;
      };
      assert.ok(dumped.handoff);
      assert.equal(JSON.parse(dumped.handoff).ticket, "ticket-pass-through");
      assert.equal(existsSync(ptyHandoffSidecarPath(regFile)), false);

      await stop({
        file: regFile,
        timing: { stopPollIntervalMs: 15, stopPollAttempts: 30 },
      });
    });

    test("replaces version-mismatched service with PTY handoff and fires onStart('version-mismatch', prev)", async () => {
      const regFile = join(rootDir, "ensure-upgrade", "service.json");
      const dumpFile = join(rootDir, "ensure-upgrade", "env-dump.json");
      const oldReg = await spawnFixtureService(regFile, {
        FIXTURE_ID: "svc-v1",
        FIXTURE_VERSION: "1.0.0",
        FIXTURE_HANDOFF_TICKET: "upgrade-ticket-42",
      });

      const starts: Array<{ reason: string; prev?: string }> = [];
      const endpoint = await ensure({
        file: regFile,
        version: "2.0.0",
        command: [process.execPath, fixtureScriptPath],
        env: {
          FIXTURE_REG_FILE: regFile,
          FIXTURE_ID: "svc-v2",
          FIXTURE_VERSION: "2.0.0",
          FIXTURE_ENV_DUMP_FILE: dumpFile,
        },
        timing: {
          pollIntervalMs: 20,
          requestTimeoutMs: 500,
          spawnDelayMs: 500,
          maxSpawnDelayMs: 1000,
          ensureTimeoutMs: 5000,
          stopPollIntervalMs: 15,
          stopPollAttempts: 30,
        },
        onStart(reason, prev) {
          starts.push({ reason, prev });
        },
      });

      const newReg = readRegistration(regFile);
      assert.ok(newReg);
      trackPid(newReg.pid);

      assert.equal(newReg.id, "svc-v2");
      assert.equal(endpoint.url, newReg.url);
      assert.equal(isAlive(oldReg.pid), false);
      assert.deepEqual(starts, [{ reason: "version-mismatch", prev: "1.0.0" }]);

      const dumped = JSON.parse(readFileSync(dumpFile, "utf8")) as {
        handoff: string | null;
      };
      assert.ok(dumped.handoff);
      assert.equal(JSON.parse(dumped.handoff).ticket, "upgrade-ticket-42");
      assert.equal(existsSync(ptyHandoffSidecarPath(regFile)), false);

      await stop({
        file: regFile,
        timing: { stopPollIntervalMs: 15, stopPollAttempts: 30 },
      });
    });

    test("recovers after 3 consecutive probe timeouts, logs warning, clears handoff, and kills hung process", async () => {
      const regFile = join(rootDir, "ensure-hang", "service.json");
      const hungReg = await spawnFixtureService(regFile, {
        FIXTURE_ID: "hung-svc",
        FIXTURE_VERSION: "1.0.0",
        FIXTURE_HANG: "1",
      });

      // Seed sidecar to confirm unresponsive recovery clears it.
      atomicWriteJson(ptyHandoffSidecarPath(regFile), {
        source: { id: hungReg.id, pid: hungReg.pid, url: hungReg.url },
        handoff: {
          instanceId: "pty-hung",
          ticket: "should-be-cleared",
          expiresAt: Date.now() + 60_000,
        },
        expiresAt: Date.now() + 60_000,
      });

      const warnStart = capturedWarnings.length;
      try {
        const endpoint = await ensure({
          file: regFile,
          version: "1.0.0",
          command: [process.execPath, fixtureScriptPath],
          env: {
            FIXTURE_REG_FILE: regFile,
            FIXTURE_ID: "recovered-svc",
            FIXTURE_VERSION: "1.0.0",
          },
          timing: {
            pollIntervalMs: 15,
            requestTimeoutMs: 60,
            spawnDelayMs: 5000,
            maxSpawnDelayMs: 10000,
            ensureTimeoutMs: 5000,
            stopPollIntervalMs: 10,
            stopPollAttempts: 30,
          },
        });

        const newReg = readRegistration(regFile);
        assert.ok(newReg);
        trackPid(newReg.pid);
        assert.equal(newReg.id, "recovered-svc");
        assert.equal(endpoint.url, newReg.url);
        assert.equal(isAlive(hungReg.pid), false);
        assert.equal(existsSync(ptyHandoffSidecarPath(regFile)), false);
        assert.ok(
          capturedWarnings
            .slice(warnStart)
            .includes(
              "Background service is unresponsive; recovery cannot preserve persistent terminals",
            ),
        );
      } finally {
        await stop({
          file: regFile,
          timing: { stopPollIntervalMs: 10, stopPollAttempts: 30 },
        });
      }
    });

    test("PID-reuse guard avoids killing a replacement service whose registration changed during timeouts", async () => {
      const guardRegFile = join(rootDir, "ensure-pid-guard", "service.json");
      const dummyChild = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 60000)"],
        { stdio: "ignore" },
      );
      assert.ok(dummyChild.pid);
      trackPid(dummyChild.pid);
      const dummyPid = dummyChild.pid;

      let probeCount = 0;
      let healthyUrl = "";
      const guardServer = createServer((req, res) => {
        if (req.url === "/api/info") {
          probeCount += 1;
          if (probeCount <= 3) {
            if (probeCount === 3) {
              // Simulate a new service replacing the registration with the SAME pid while probe 3 is in flight.
              writeRegistration(
                {
                  id: "guard-new-id",
                  version: "1.0.0",
                  protocol: PROTOCOL_VERSION,
                  url: healthyUrl,
                  pid: dummyPid,
                  password: "pw",
                  startedAt: new Date().toISOString(),
                },
                guardRegFile,
              );
            }
            req.once("close", () => res.destroy());
            return; // Stall probes 1..3.
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              version: "1.0.0",
              protocol: PROTOCOL_VERSION,
              pid: dummyPid,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) =>
        guardServer.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = guardServer.address();
        assert.ok(addr && typeof addr === "object");
        healthyUrl = `http://127.0.0.1:${addr.port}`;
        writeRegistration(
          {
            id: "guard-old-id",
            version: "1.0.0",
            protocol: PROTOCOL_VERSION,
            url: healthyUrl,
            pid: dummyPid,
            password: "pw",
            startedAt: new Date().toISOString(),
          },
          guardRegFile,
        );

        const ep = await ensure({
          file: guardRegFile,
          version: "1.0.0",
          command: [process.execPath, "-e", "process.exit(0)"],
          timing: {
            pollIntervalMs: 15,
            requestTimeoutMs: 200,
            spawnDelayMs: 5000,
            maxSpawnDelayMs: 10000,
            ensureTimeoutMs: 4000,
          },
        });
        assert.equal(ep.url, healthyUrl);
        assert.equal(readRegistration(guardRegFile)?.id, "guard-new-id");
        assert.equal(isAlive(dummyPid), true);
      } finally {
        try {
          process.kill(dummyPid, "SIGKILL");
        } catch {
          // Already exited.
        }
        guardServer.closeAllConnections?.();
        await new Promise<void>((resolve) =>
          guardServer.close(() => resolve()),
        );
      }
    });

    test("surfaces contender crash failure cleanly", async () => {
      const crashRegFile = join(rootDir, "ensure-crash", "service.json");
      await assert.rejects(
        () =>
          ensure({
            file: crashRegFile,
            command: [
              process.execPath,
              "-e",
              "process.stderr.write('boom-startup\\n'); process.exit(3);",
            ],
            timing: {
              pollIntervalMs: 15,
              spawnDelayMs: 500,
              maxSpawnDelayMs: 1000,
              ensureTimeoutMs: 5000,
            },
          }),
        (err: Error) => {
          assert.match(err.message, /^Server process exited with code 3\n/);
          assert.match(err.message, /boom-startup/);
          return true;
        },
      );
    });

    test("surfaces ensure timeout error when no service becomes ready", async () => {
      const timeoutRegFile = join(rootDir, "ensure-timeout", "service.json");
      await assert.rejects(
        () =>
          ensure({
            file: timeoutRegFile,
            command: [process.execPath, "-e", "process.exit(0)"],
            timing: {
              pollIntervalMs: 15,
              spawnDelayMs: 500,
              maxSpawnDelayMs: 1000,
              ensureTimeoutMs: 150,
            },
          }),
        (err: Error) =>
          err.message ===
          "Timed out waiting for the background service to start",
      );
    });
  });

  describe("startStandalone", { concurrency: 2 }, () => {
    test("launches serve --stdio with generated password/surface and closes cleanly via stdin EOF", async () => {
      const handle = await startStandalone({
        command: [process.execPath, standaloneFixturePath],
        surface: "cli",
        port: 0,
        timeoutMs: 3000,
      });
      trackPid(handle.pid);

      assert.equal(handle.endpoint.url, "http://127.0.0.1:43210");
      assert.equal(handle.endpoint.auth?.type, "basic");
      assert.equal(handle.endpoint.auth?.username, SERVICE_USERNAME);
      assert.match(handle.endpoint.auth?.password ?? "", /^[A-Za-z0-9_-]{43}$/);
      assert.ok(handle.pid && isAlive(handle.pid));

      await handle.close();
      assert.equal(isAlive(handle.pid!), false);
      // Idempotent second close.
      await handle.close();
    });

    test("fails immediately on early child exit and rejects with timeout message when never ready", async () => {
      await assert.rejects(
        () =>
          startStandalone({
            command: [process.execPath, standaloneFixturePath],
            env: { STANDALONE_MODE: "early-exit" },
            timeoutMs: 3000,
          }),
        /Standalone server exited with code 9/,
      );

      await assert.rejects(
        () =>
          startStandalone({
            command: [process.execPath, standaloneFixturePath],
            env: { STANDALONE_MODE: "hang-ready" },
            timeoutMs: 100,
            closeTermMs: 30,
            closeKillMs: 80,
          }),
        (err: Error) =>
          err.message === "Standalone server did not become ready",
      );
    });

    test("escalates close() to SIGTERM and SIGKILL when child ignores stdin EOF and SIGTERM", async () => {
      // 1. Ignores stdin EOF -> killed by SIGTERM.
      const h1 = await startStandalone({
        command: [process.execPath, standaloneFixturePath],
        env: { STANDALONE_MODE: "ignore-eof" },
        timeoutMs: 3000,
        closeTermMs: 40,
        closeKillMs: 500,
      });
      trackPid(h1.pid);
      await h1.close();
      assert.equal(isAlive(h1.pid!), false);

      // 2. Ignores stdin EOF and SIGTERM -> killed by SIGKILL.
      const h2 = await startStandalone({
        command: [process.execPath, standaloneFixturePath],
        env: { STANDALONE_MODE: "ignore-term" },
        timeoutMs: 3000,
        closeTermMs: 30,
        closeKillMs: 70,
      });
      trackPid(h2.pid);
      await h2.close();
      assert.equal(isAlive(h2.pid!), false);
    });

    test("passes ATOM_LITE_PASSWORD, ATOM_LITE_SURFACE, and serve --stdio --port args", async () => {
      const captureFile = join(rootDir, "standalone-capture.json");
      const captureScript = join(rootDir, "standalone-capture.mjs");
      writeFileSync(
        captureScript,
        `
      import { writeFileSync } from "node:fs";
      writeFileSync(
        ${JSON.stringify(captureFile)},
        JSON.stringify({
          argv: process.argv.slice(2),
          password: process.env[${JSON.stringify(PASSWORD_ENV)}],
          surface: process.env[${JSON.stringify(SURFACE_ENV)}],
          custom: process.env.CUSTOM_STANDALONE_VAR,
        }),
      );
      process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:45555" }) + "\\n");
      process.stdin.resume();
      process.stdin.once("end", () => process.exit(0));
      `,
        "utf8",
      );

      const handle = await startStandalone({
        command: [process.execPath, captureScript],
        surface: "headless",
        port: 8765,
        env: { CUSTOM_STANDALONE_VAR: "yes" },
        timeoutMs: 3000,
      });
      trackPid(handle.pid);
      try {
        const captured = JSON.parse(readFileSync(captureFile, "utf8")) as {
          argv: string[];
          password: string;
          surface: string;
          custom: string;
        };
        assert.deepEqual(captured.argv, ["serve", "--stdio", "--port", "8765"]);
        assert.equal(captured.password, handle.endpoint.auth?.password);
        assert.equal(captured.surface, "headless");
        assert.equal(captured.custom, "yes");
      } finally {
        await handle.close();
      }
    });
  });
});
