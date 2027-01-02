// E2E: real multi-process service lifecycle tests spawning `dist/cli/main.js`:
// concurrent starts converging on one PID, version-agnostic status, restart/stop,
// port conflict handling, corrupt registration & SIGKILL recovery, registration
// self-eviction + `service logs`, `serve --stdio` (JSON announcement, env stripping,
// stdin-EOF exit), and foreground `serve 0 --no-browser`.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseSseStream } from "../../dist/client/sse.js";
import { VERSION } from "../../dist/version.js";

const CLI_MAIN = resolve("dist/cli/main.js");

interface ServiceReg {
  id: string;
  version: string;
  protocol: number;
  url: string;
  pid: number;
  password: string;
  startedAt: string;
}

interface PtyReg {
  instanceId: string;
  pid: number;
  protocol: number;
  socket: string;
  token: string;
  features: string[];
}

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
  serviceRegPath: string;
  ptyRegPath: string;
  serviceLogPath: string;
  env: NodeJS.ProcessEnv;
  extraPids: Set<number>;
  extraChildren: Set<ChildProcess>;
}

const activeEnvs = new Set<IsolatedEnv>();
const allocatedPorts = new Set<number>();

function createIsolatedEnv(prefix = "atom-e2e-svc-life-"): IsolatedEnv {
  const root = mkdtempSync(join(tmpdir(), prefix));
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
    ...(platform() !== "win32" ? { SHELL: "/bin/sh" } : {}),
    ...(platform() === "win32"
      ? { APPDATA: configHome, LOCALAPPDATA: stateHome }
      : {}),
  };
  delete env.ATOM_LITE_STANDALONE;
  delete env.ATOM_LITE_PASSWORD;
  delete env.ATOM_LITE_PTY_HANDOFF;
  delete env.ATOM_LITE_SURFACE;

  const iso: IsolatedEnv = {
    root,
    home,
    configHome,
    stateHome,
    cacheHome,
    agentDir,
    project,
    configDir,
    stateDir,
    serviceRegPath: join(stateDir, "service.json"),
    ptyRegPath: join(stateDir, "pty", "service.json"),
    serviceLogPath: join(stateDir, "logs", "service.log"),
    env,
    extraPids: new Set(),
    extraChildren: new Set(),
  };
  activeEnvs.add(iso);
  return iso;
}

async function allocateFreePort(): Promise<number> {
  const held: Array<ReturnType<typeof createServer>> = [];
  try {
    for (let attempt = 0; attempt < 30; attempt++) {
      const server = createServer();
      await new Promise<void>((res, rej) => {
        server.once("error", rej);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", rej);
          res();
        });
      });
      const address = server.address();
      assert.ok(address && typeof address === "object");
      held.push(server);
      if (!allocatedPorts.has(address.port)) {
        allocatedPorts.add(address.port);
        return address.port;
      }
    }
    throw new Error("Could not allocate a unique free ephemeral port");
  } finally {
    await Promise.all(
      held.map(
        (srv) =>
          new Promise<void>((res) => {
            srv.close(() => res());
          }),
      ),
    );
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  description: string,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  if (await predicate()) return;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
}

function readJsonIfExists<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function basicAuth(password: string): string {
  return `Basic ${Buffer.from(`atom-lite:${password}`, "utf8").toString("base64")}`;
}

function runCliAsync(
  iso: IsolatedEnv,
  args: string[],
  options: {
    timeoutMs?: number;
    extraEnv?: Record<string, string | undefined>;
  } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const env: NodeJS.ProcessEnv = { ...iso.env };
  if (options.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_MAIN, ...args], {
      cwd: iso.project,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    iso.extraChildren.add(child);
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
        new Error(
          `CLI timed out (${timeoutMs}ms): atom-lite ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    }, timeoutMs);
    child.once("error", (err) => {
      clearTimeout(timer);
      iso.extraChildren.delete(child);
      rejectRun(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      iso.extraChildren.delete(child);
      resolveRun({ status: code, stdout, stderr });
    });
  });
}

function killPidBestEffort(pid: unknown): void {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return;
  if (pid === process.pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

function cleanupIsolatedEnvSync(iso: IsolatedEnv): void {
  if (!activeEnvs.has(iso)) return;
  activeEnvs.delete(iso);
  const serviceReg = readJsonIfExists<Partial<ServiceReg>>(iso.serviceRegPath);
  const ptyReg = readJsonIfExists<Partial<PtyReg>>(iso.ptyRegPath);

  for (const child of iso.extraChildren) {
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
    }
  }
  iso.extraChildren.clear();

  try {
    spawnSync(process.execPath, [CLI_MAIN, "service", "stop"], {
      cwd: iso.project,
      env: iso.env,
      encoding: "utf8",
      timeout: 10_000,
    });
  } catch {
    // Fallback to SIGKILL below.
  }

  finishCleanup(iso, serviceReg, ptyReg);
}

async function cleanupIsolatedEnv(iso: IsolatedEnv): Promise<void> {
  if (!activeEnvs.has(iso)) return;
  activeEnvs.delete(iso);
  const serviceReg = readJsonIfExists<Partial<ServiceReg>>(iso.serviceRegPath);
  const ptyReg = readJsonIfExists<Partial<PtyReg>>(iso.ptyRegPath);

  for (const child of iso.extraChildren) {
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
    }
  }
  iso.extraChildren.clear();

  if (existsSync(iso.serviceRegPath) || existsSync(iso.ptyRegPath)) {
    try {
      await runCliAsync(iso, ["service", "stop"], { timeoutMs: 10_000 });
    } catch {
      // Fallback to SIGKILL below.
    }
  }

  finishCleanup(iso, serviceReg, ptyReg);
}

function finishCleanup(
  iso: IsolatedEnv,
  serviceReg: Partial<ServiceReg> | undefined,
  ptyReg: Partial<PtyReg> | undefined,
): void {
  const remainingServiceReg = readJsonIfExists<Partial<ServiceReg>>(
    iso.serviceRegPath,
  );
  const remainingPtyReg = readJsonIfExists<Partial<PtyReg>>(iso.ptyRegPath);
  killPidBestEffort(serviceReg?.pid);
  killPidBestEffort(remainingServiceReg?.pid);
  killPidBestEffort(ptyReg?.pid);
  killPidBestEffort(remainingPtyReg?.pid);
  for (const pid of iso.extraPids) {
    killPidBestEffort(pid);
  }
  iso.extraPids.clear();

  const socketPath = remainingPtyReg?.socket ?? ptyReg?.socket;
  if (platform() !== "win32" && typeof socketPath === "string" && socketPath) {
    try {
      unlinkSync(socketPath);
    } catch {
      // Already removed.
    }
  }

  try {
    rmSync(iso.root, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
}

interface SseCollector {
  readonly subscriberId: string;
  readonly events: Array<{ type: string; data: Record<string, unknown> }>;
  waitFor(
    predicate: (ev: { type: string; data: Record<string, unknown> }) => boolean,
    timeoutMs?: number,
  ): Promise<{ type: string; data: Record<string, unknown> }>;
  close(): void;
}

async function openSse(
  baseUrl: string,
  password: string,
  sessionId: string,
): Promise<SseCollector> {
  const controller = new AbortController();
  const res = await fetch(
    `${baseUrl}/api/event?sessionId=${encodeURIComponent(sessionId)}`,
    {
      headers: {
        Accept: "text/event-stream",
        Authorization: basicAuth(password),
      },
      signal: controller.signal,
    },
  );
  assert.equal(res.status, 200, "SSE endpoint should connect with 200");
  assert.ok(res.body, "SSE response must have a readable body");

  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  const waiters: Array<{
    predicate: (ev: { type: string; data: Record<string, unknown> }) => boolean;
    resolve: (ev: { type: string; data: Record<string, unknown> }) => void;
  }> = [];

  const pump = (async () => {
    try {
      for await (const frame of parseSseStream(res.body!, controller.signal)) {
        if (!frame.data) continue;
        let parsed: { type?: string; data?: Record<string, unknown> };
        try {
          parsed = JSON.parse(frame.data) as {
            type?: string;
            data?: Record<string, unknown>;
          };
        } catch {
          continue;
        }
        if (typeof parsed.type !== "string") continue;
        const ev = { type: parsed.type, data: parsed.data ?? {} };
        events.push(ev);
        for (let i = waiters.length - 1; i >= 0; i--) {
          const w = waiters[i]!;
          if (w.predicate(ev)) {
            waiters.splice(i, 1);
            w.resolve(ev);
          }
        }
      }
    } catch {
      // Aborted/closed.
    }
  })();
  void pump;

  const waitFor = (
    predicate: (ev: { type: string; data: Record<string, unknown> }) => boolean,
    timeoutMs = 10_000,
  ) => {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<{ type: string; data: Record<string, unknown> }>(
      (resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          rejectWait(
            new Error(`Timed out waiting for SSE event (${timeoutMs}ms)`),
          );
        }, timeoutMs);
        const entry = {
          predicate,
          resolve: (ev: { type: string; data: Record<string, unknown> }) => {
            clearTimeout(timer);
            resolveWait(ev);
          },
        };
        waiters.push(entry);
      },
    );
  };

  const connected = await waitFor((ev) => ev.type === "server.connected");
  const subscriberId = String(connected.data.subscriberId ?? "");
  assert.ok(
    subscriberId.length > 0,
    "server.connected must report subscriberId",
  );

  return {
    subscriberId,
    events,
    waitFor,
    close() {
      controller.abort();
    },
  };
}

after(() => {
  for (const iso of [...activeEnvs]) {
    cleanupIsolatedEnvSync(iso);
  }
});

describe("service lifecycle e2e", { concurrency: 3 }, () => {
  test("port conflict exits 1 with exact conflict message and no registration; releasing port lets service start succeed", async () => {
    const iso = createIsolatedEnv();
    const blocker = createServer();
    let blockerOpen = false;
    try {
      const port = await allocateFreePort();
      const setPort = await runCliAsync(iso, [
        "service",
        "set",
        "port",
        String(port),
      ]);
      assert.equal(setPort.status, 0, setPort.stderr);

      await new Promise<void>((res, rej) => {
        blocker.once("error", rej);
        blocker.listen(port, "127.0.0.1", () => {
          blocker.off("error", rej);
          blockerOpen = true;
          res();
        });
      });

      // `serve --service` waits up to EADDRINUSE_INCUMBENT_WAIT_MS (15s) then fails cleanly.
      const conflict = await runCliAsync(iso, ["serve", "--service"], {
        timeoutMs: 25_000,
      });
      assert.equal(conflict.status, 1);
      assert.match(
        conflict.stderr,
        new RegExp(
          `Managed service port ${port} on 127\\.0\\.0\\.1 is already in use by .+\\. Configure another port with \`atom-lite service set port ${port}\` and start the service again\\.`,
        ),
      );
      assert.equal(
        existsSync(iso.serviceRegPath),
        false,
        "port conflict must not leave a service registration file",
      );

      // Release the port -> `service start` succeeds cleanly.
      await new Promise<void>((res) => blocker.close(() => res()));
      blockerOpen = false;

      const started = await runCliAsync(iso, ["service", "start"]);
      assert.equal(started.status, 0, started.stderr);
      assert.equal(started.stdout.trim(), `http://127.0.0.1:${port}`);

      const reg = readJsonIfExists<ServiceReg>(iso.serviceRegPath);
      assert.ok(reg, "expected registration after port was released");
      iso.extraPids.add(reg.pid);
      assert.equal(isProcessAlive(reg.pid), true);
    } finally {
      if (blockerOpen) {
        await new Promise<void>((res) => blocker.close(() => res()));
      }
      await cleanupIsolatedEnv(iso);
    }
  });

  test("3 concurrent service starts converge on one PID; status, restart, and stop work cleanly", async () => {
    const iso = createIsolatedEnv();
    try {
      const port = await allocateFreePort();
      const setPort = await runCliAsync(iso, [
        "service",
        "set",
        "port",
        String(port),
      ]);
      assert.equal(setPort.status, 0, setPort.stderr);

      // 3 concurrent `atom-lite service start` spawns converge on one registration & live PID.
      const starts = await Promise.all([
        runCliAsync(iso, ["service", "start"]),
        runCliAsync(iso, ["service", "start"]),
        runCliAsync(iso, ["service", "start"]),
      ]);
      const expectedUrl = `http://127.0.0.1:${port}`;
      for (const s of starts) {
        assert.equal(s.status, 0, s.stderr);
        assert.equal(s.stdout.trim(), expectedUrl);
      }

      const reg1 = readJsonIfExists<ServiceReg>(iso.serviceRegPath);
      assert.ok(reg1, "expected service registration file");
      iso.extraPids.add(reg1.pid);
      assert.equal(reg1.url, expectedUrl);
      assert.equal(reg1.version, VERSION);
      assert.equal(reg1.protocol, 1);
      assert.equal(isProcessAlive(reg1.pid), true);

      const info1Res = await fetch(`${expectedUrl}/api/info`, {
        headers: { Authorization: basicAuth(reg1.password) },
      });
      assert.equal(info1Res.status, 200);
      const info1 = (await info1Res.json()) as {
        pid: number;
        status: string;
        version: string;
      };
      assert.equal(info1.pid, reg1.pid);
      assert.equal(info1.status, "ready");

      // `service status` prints URL; `service status --json` prints full ServerInfo JSON.
      const statusText = await runCliAsync(iso, ["service", "status"]);
      assert.equal(statusText.status, 0, statusText.stderr);
      assert.equal(statusText.stdout, `${expectedUrl}\n`);

      const statusJson = await runCliAsync(iso, [
        "service",
        "status",
        "--json",
      ]);
      assert.equal(statusJson.status, 0, statusJson.stderr);
      const parsedStatus = JSON.parse(statusJson.stdout) as {
        pid: number;
        status: string;
        version: string;
        urls: string[];
      };
      assert.equal(parsedStatus.pid, reg1.pid);
      assert.equal(parsedStatus.status, "ready");
      assert.equal(parsedStatus.version, VERSION);
      assert.ok(parsedStatus.urls.includes(expectedUrl));

      // `service restart` cleanly replaces PID.
      const restarted = await runCliAsync(iso, ["service", "restart"]);
      assert.equal(restarted.status, 0, restarted.stderr);
      assert.equal(restarted.stdout.trim(), expectedUrl);

      const reg2 = readJsonIfExists<ServiceReg>(iso.serviceRegPath);
      assert.ok(reg2, "expected new registration after restart");
      iso.extraPids.add(reg2.pid);
      assert.notEqual(reg2.pid, reg1.pid, "restart must replace daemon PID");
      await waitUntil(
        () => !isProcessAlive(reg1.pid),
        5000,
        "old daemon PID to exit after restart",
      );
      assert.equal(isProcessAlive(reg2.pid), true);

      const info2Res = await fetch(`${expectedUrl}/api/info`, {
        headers: { Authorization: basicAuth(reg2.password) },
      });
      assert.equal(info2Res.status, 200);
      const info2 = (await info2Res.json()) as { pid: number; status: string };
      assert.equal(info2.pid, reg2.pid);
      assert.equal(info2.status, "ready");

      // `service stop` exits 0, kills daemon, removes registration, and `service status` prints `stopped`.
      const stopped = await runCliAsync(iso, ["service", "stop"]);
      assert.equal(stopped.status, 0, stopped.stderr);
      await waitUntil(
        () => !isProcessAlive(reg2.pid),
        5000,
        "daemon PID to exit after stop",
      );
      assert.equal(existsSync(iso.serviceRegPath), false);

      const afterStopText = await runCliAsync(iso, ["service", "status"]);
      assert.equal(afterStopText.status, 0);
      assert.equal(afterStopText.stdout, "stopped\n");

      const afterStopJson = await runCliAsync(iso, [
        "service",
        "status",
        "--json",
      ]);
      assert.equal(afterStopJson.status, 0);
      assert.equal(afterStopJson.stdout, '{"status":"stopped"}\n');
    } finally {
      await cleanupIsolatedEnv(iso);
    }
  });

  test("service status is version-agnostic and reports an older-version fixture service as running", async () => {
    const iso = createIsolatedEnv();
    try {
      const fixtureScript = `
        import { createServer } from "node:http";
        import { mkdirSync, writeFileSync } from "node:fs";
        import { dirname } from "node:path";

        const regFile = process.env.FIXTURE_REG;
        const password = "legacy-fixture-password";
        const expectedAuth = "Basic " + Buffer.from("atom-lite:" + password, "utf8").toString("base64");
        const version = "0.0.1-legacy";

        let baseUrl = "";
        const server = createServer((req, res) => {
          if (req.headers.authorization !== expectedAuth) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { code: "unauthorized", message: "auth required" } }));
            return;
          }
          if (req.method === "GET" && req.url === "/api/info") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              version,
              protocol: 1,
              pid: process.pid,
              status: "ready",
              urls: [baseUrl],
              workspace: process.cwd(),
              capabilities: { persistentTerminals: false, nativePicker: false },
              paths: { state: dirname(regFile), config: dirname(regFile), sessions: dirname(regFile) },
            }));
            return;
          }
          if (req.method === "POST" && req.url === "/api/server/shutdown") {
            res.writeHead(202, { "content-type": "application/json" });
            res.end(JSON.stringify({ stopping: true }));
            setTimeout(() => { server.close(); process.exit(0); }, 10);
            return;
          }
          res.writeHead(404);
          res.end();
        });

        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          baseUrl = "http://127.0.0.1:" + addr.port;
          mkdirSync(dirname(regFile), { recursive: true });
          writeFileSync(regFile, JSON.stringify({
            id: "legacy-fixture-id",
            version,
            protocol: 1,
            url: baseUrl,
            pid: process.pid,
            password,
            startedAt: new Date().toISOString(),
          }, null, 2));
          process.stdout.write(baseUrl + "\\n");
        });
      `;

      const fixture = spawn(
        process.execPath,
        ["--input-type=module", "-e", fixtureScript],
        {
          cwd: iso.project,
          env: { ...iso.env, FIXTURE_REG: iso.serviceRegPath },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      iso.extraChildren.add(fixture);
      if (fixture.pid) iso.extraPids.add(fixture.pid);

      const fixtureUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
        let out = "";
        let err = "";
        const timer = setTimeout(
          () => rejectUrl(new Error(`fixture did not start:\n${out}\n${err}`)),
          10_000,
        );
        fixture.stdout?.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          const nl = out.indexOf("\n");
          if (nl >= 0) {
            clearTimeout(timer);
            resolveUrl(out.slice(0, nl).trim());
          }
        });
        fixture.stderr?.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        fixture.once("exit", (code) => {
          clearTimeout(timer);
          rejectUrl(new Error(`fixture exited (${code}):\n${out}\n${err}`));
        });
      });

      const statusText = await runCliAsync(iso, ["service", "status"]);
      assert.equal(statusText.status, 0, statusText.stderr);
      assert.equal(statusText.stdout, `${fixtureUrl}\n`);

      const statusJson = await runCliAsync(iso, [
        "service",
        "status",
        "--json",
      ]);
      assert.equal(statusJson.status, 0, statusJson.stderr);
      const parsed = JSON.parse(statusJson.stdout) as {
        version: string;
        pid: number;
        status: string;
      };
      assert.equal(parsed.version, "0.0.1-legacy");
      assert.equal(parsed.pid, fixture.pid);
      assert.equal(parsed.status, "ready");
    } finally {
      await cleanupIsolatedEnv(iso);
    }
  });

  test("corrupt registration file and SIGKILLed daemon both recover cleanly on next service start", async () => {
    const iso = createIsolatedEnv();
    try {
      const port = await allocateFreePort();
      assert.equal(
        (await runCliAsync(iso, ["service", "set", "port", String(port)]))
          .status,
        0,
      );

      // 1. Corrupt registration file recovers cleanly.
      mkdirSync(iso.stateDir, { recursive: true });
      writeFileSync(iso.serviceRegPath, "{corrupt json!!!", "utf8");

      const start1 = await runCliAsync(iso, ["service", "start"]);
      assert.equal(start1.status, 0, start1.stderr);
      assert.equal(start1.stdout.trim(), `http://127.0.0.1:${port}`);

      const reg1 = readJsonIfExists<ServiceReg>(iso.serviceRegPath);
      assert.ok(reg1, "valid registration should replace corrupt file");
      iso.extraPids.add(reg1.pid);
      assert.equal(isProcessAlive(reg1.pid), true);

      // 2. SIGKILLed daemon leaves stale registration and recovers cleanly on next start.
      process.kill(reg1.pid, "SIGKILL");
      await waitUntil(
        () => !isProcessAlive(reg1.pid),
        5000,
        "SIGKILLed daemon to exit",
      );
      assert.equal(
        existsSync(iso.serviceRegPath),
        true,
        "stale registration remains after SIGKILL",
      );

      const start2 = await runCliAsync(iso, ["service", "start"]);
      assert.equal(start2.status, 0, start2.stderr);
      assert.equal(start2.stdout.trim(), `http://127.0.0.1:${port}`);

      const reg2 = readJsonIfExists<ServiceReg>(iso.serviceRegPath);
      assert.ok(
        reg2,
        "new registration should replace stale SIGKILLed registration",
      );
      iso.extraPids.add(reg2.pid);
      assert.notEqual(reg2.pid, reg1.pid);
      assert.equal(isProcessAlive(reg2.pid), true);

      const infoRes = await fetch(`http://127.0.0.1:${port}/api/info`, {
        headers: { Authorization: basicAuth(reg2.password) },
      });
      assert.equal(infoRes.status, 200);
      assert.equal(((await infoRes.json()) as { pid: number }).pid, reg2.pid);
    } finally {
      await cleanupIsolatedEnv(iso);
    }
  });

  test("registration self-eviction shuts down the old daemon cleanly and service logs returns daemon output", async () => {
    const iso = createIsolatedEnv();
    try {
      const port = await allocateFreePort();
      assert.equal(
        (await runCliAsync(iso, ["service", "set", "port", String(port)]))
          .status,
        0,
      );

      const started = await runCliAsync(iso, ["service", "start"]);
      assert.equal(started.status, 0, started.stderr);

      const oldReg = readJsonIfExists<ServiceReg>(iso.serviceRegPath);
      assert.ok(oldReg, "expected registration after service start");
      iso.extraPids.add(oldReg.pid);
      const oldPtyReg = readJsonIfExists<PtyReg>(iso.ptyRegPath);
      if (oldPtyReg) iso.extraPids.add(oldPtyReg.pid);

      // Replace `<state>/service.json` with a different registration while old daemon runs.
      const replacement: ServiceReg = {
        ...oldReg,
        id: "replacement-registration-id",
        pid: 0,
      };
      writeFileSync(
        iso.serviceRegPath,
        JSON.stringify(replacement, null, 2) + "\n",
        { mode: 0o600 },
      );

      // Registration watcher polls every REGISTRATION_CHECK_MS (5s).
      await waitUntil(
        () => !isProcessAlive(oldReg.pid),
        15_000,
        "old daemon to self-evict after registration replacement",
        100,
      );

      // The evicted daemon must NOT delete the replacement registration it no longer owns.
      const afterEvictReg = readJsonIfExists<ServiceReg>(iso.serviceRegPath);
      assert.equal(afterEvictReg?.id, replacement.id);

      // `service logs` returns real daemon log output containing `service registration replaced`.
      const logsRes = await runCliAsync(iso, ["service", "logs"]);
      assert.equal(logsRes.status, 0, logsRes.stderr);
      assert.match(logsRes.stdout, /service registration replaced/);

      // Remove our dummy replacement registration so cleanup doesn't see a bogus file.
      try {
        unlinkSync(iso.serviceRegPath);
      } catch {
        // Ignore.
      }
    } finally {
      await cleanupIsolatedEnv(iso);
    }
  });

  test("serve --stdio --port 0 prints JSON URL, serves /api/info, strips internal env vars, and exits 0 on stdin EOF", async () => {
    const iso = createIsolatedEnv();
    let sse: SseCollector | undefined;
    try {
      // Missing ATOM_LITE_PASSWORD exits 1 cleanly.
      const missingPw = await runCliAsync(iso, [
        "serve",
        "--stdio",
        "--port",
        "0",
      ]);
      assert.equal(missingPw.status, 1);
      assert.match(
        missingPw.stderr,
        /ATOM_LITE_PASSWORD is required for serve --stdio/,
      );

      const secretPassword = "stdio-secret-password-e2e";
      const secretHandoff = JSON.stringify({
        instanceId: "leak-check-inst",
        ticket: "leak-check-ticket",
        expiresAt: Date.now() + 60_000,
      });

      const child = spawn(
        process.execPath,
        [CLI_MAIN, "serve", "--stdio", "--port", "0"],
        {
          cwd: iso.project,
          env: {
            ...iso.env,
            ATOM_LITE_PASSWORD: secretPassword,
            ATOM_LITE_PTY_HANDOFF: secretHandoff,
            ATOM_LITE_SURFACE: "headless",
            E2E_ENV_CANARY: "canary-ok-42",
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      iso.extraChildren.add(child);
      if (child.pid) iso.extraPids.add(child.pid);

      let allStdout = "";
      let allStderr = "";
      const firstLine = await new Promise<string>((resolveLine, rejectLine) => {
        const timer = setTimeout(
          () =>
            rejectLine(
              new Error(
                `serve --stdio did not print URL JSON:\nstdout:\n${allStdout}\nstderr:\n${allStderr}`,
              ),
            ),
          15_000,
        );
        child.stdout?.on("data", (chunk: Buffer) => {
          allStdout += chunk.toString("utf8");
          const nl = allStdout.indexOf("\n");
          if (nl >= 0) {
            clearTimeout(timer);
            resolveLine(allStdout.slice(0, nl));
          }
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          allStderr += chunk.toString("utf8");
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          rejectLine(
            new Error(
              `serve --stdio exited early (${code}):\nstdout:\n${allStdout}\nstderr:\n${allStderr}`,
            ),
          );
        });
      });

      const announced = JSON.parse(firstLine) as { url?: string };
      assert.match(announced.url ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
      const baseUrl = announced.url!;

      // Unauthenticated request rejected; authenticated `/api/info` succeeds.
      const unauth = await fetch(`${baseUrl}/api/info`);
      assert.equal(unauth.status, 401);

      const infoRes = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: basicAuth(secretPassword) },
      });
      assert.equal(infoRes.status, 200);
      const info = (await infoRes.json()) as {
        pid: number;
        status: string;
        capabilities: { persistentTerminals: boolean };
      };
      assert.equal(info.pid, child.pid);
      assert.equal(info.status, "ready");
      assert.equal(info.capabilities.persistentTerminals, false);

      // Verify internal env vars (`ATOM_LITE_PASSWORD`, `ATOM_LITE_PTY_HANDOFF`,
      // `ATOM_LITE_SURFACE`) are stripped from process.env and invisible to child shells.
      const createSessionRes = await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: {
          Authorization: basicAuth(secretPassword),
          "content-type": "application/json",
        },
        body: JSON.stringify({ workspace: iso.project, mode: "yolo" }),
      });
      assert.equal(createSessionRes.status, 201);
      const { session } = (await createSessionRes.json()) as {
        session: { id: string };
      };

      // Connect SSE first so terminal approval requests have an active subscriber,
      // then open the terminal and approve its access check.
      sse = await openSse(baseUrl, secretPassword, session.id);

      const approvalPromise = sse.waitFor(
        (ev) => ev.type === "approval.requested",
        10_000,
      );
      const createTermPromise = fetch(
        `${baseUrl}/api/sessions/${encodeURIComponent(session.id)}/terminals`,
        {
          method: "POST",
          headers: {
            Authorization: basicAuth(secretPassword),
            "content-type": "application/json",
          },
          body: JSON.stringify({ id: "env-check", cols: 120, rows: 24 }),
        },
      );
      const approvalEv = await approvalPromise;
      const approvalId = String(approvalEv.data.id ?? "");
      const approvalTurnId = String(approvalEv.data.turnId ?? "");
      assert.ok(approvalId.length > 0, "expected approval request id");

      const approveRes = await fetch(
        `${baseUrl}/api/sessions/${encodeURIComponent(session.id)}/approvals/${encodeURIComponent(approvalId)}`,
        {
          method: "POST",
          headers: {
            Authorization: basicAuth(secretPassword),
            "content-type": "application/json",
          },
          body: JSON.stringify({ decision: "approve", turnId: approvalTurnId }),
        },
      );
      assert.equal(approveRes.status, 200);

      const createTermRes = await createTermPromise;
      assert.equal(createTermRes.status, 201);

      const attachRes = await fetch(
        `${baseUrl}/api/sessions/${encodeURIComponent(session.id)}/terminals/env-check/attach`,
        {
          method: "POST",
          headers: {
            Authorization: basicAuth(secretPassword),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            subscriberId: sse.subscriberId,
            attachmentId: "att-env",
            cursor: 0,
          }),
        },
      );
      assert.equal(attachRes.status, 200);
      await sse.waitFor((ev) => ev.type === "terminal.replay_complete");

      const probeCmd =
        'printf "ENV""CHECK PW=<%s> HO=<%s> SF=<%s> CN=<%s> END\\n" "${ATOM_LITE_PASSWORD:-}" "${ATOM_LITE_PTY_HANDOFF:-}" "${ATOM_LITE_SURFACE:-}" "${E2E_ENV_CANARY:-}"\n';
      const inputRes = await fetch(
        `${baseUrl}/api/sessions/${encodeURIComponent(session.id)}/terminals/env-check/input`,
        {
          method: "POST",
          headers: {
            Authorization: basicAuth(secretPassword),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            subscriberId: sse.subscriberId,
            attachmentId: "att-env",
            data: probeCmd,
          }),
        },
      );
      assert.equal(inputRes.status, 200);

      let collectedOutput = "";
      const envRe =
        /ENVCHECK PW=<([^>]*)> HO=<([^>]*)> SF=<([^>]*)> CN=<([^>]*)> END/;
      await sse.waitFor((ev) => {
        if (ev.type !== "terminal.output") return false;
        collectedOutput += String(ev.data.data ?? "");
        return envRe.test(collectedOutput);
      }, 10_000);

      const match = envRe.exec(collectedOutput);
      assert.ok(match, `expected ENVCHECK output, got:\n${collectedOutput}`);
      assert.equal(match[1], "", "ATOM_LITE_PASSWORD must be stripped");
      assert.equal(match[2], "", "ATOM_LITE_PTY_HANDOFF must be stripped");
      assert.equal(match[3], "", "ATOM_LITE_SURFACE must be stripped");
      assert.equal(
        match[4],
        "canary-ok-42",
        "non-reserved env vars must still reach child shell",
      );

      sse.close();
      sse = undefined;

      // Closing stdin shuts down `serve --stdio` cleanly with exit code 0 and single stdout line.
      const exitPromise = new Promise<number | null>(
        (resolveExit, rejectExit) => {
          const timer = setTimeout(
            () =>
              rejectExit(new Error("serve --stdio did not exit on stdin EOF")),
            10_000,
          );
          child.once("exit", (code) => {
            clearTimeout(timer);
            resolveExit(code);
          });
        },
      );
      child.stdin?.end();
      const exitCode = await exitPromise;
      assert.equal(exitCode, 0);
      assert.deepEqual(
        allStdout.trim().split("\n"),
        [firstLine],
        "serve --stdio must emit only a single JSON line on stdout",
      );
    } finally {
      sse?.close();
      await cleanupIsolatedEnv(iso);
    }
  });

  test("foreground serve 0 --no-browser prints web UI URL with token and answers /api/info", async () => {
    const iso = createIsolatedEnv();
    try {
      const child = spawn(
        process.execPath,
        [CLI_MAIN, "serve", "0", "--no-browser"],
        {
          cwd: iso.project,
          env: iso.env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      iso.extraChildren.add(child);
      if (child.pid) iso.extraPids.add(child.pid);

      const banner = await new Promise<{
        url: string;
        port: number;
        token: string;
      }>((resolveBanner, rejectBanner) => {
        let out = "";
        let err = "";
        const timer = setTimeout(
          () =>
            rejectBanner(
              new Error(`serve 0 did not print banner:\n${out}\n${err}`),
            ),
          15_000,
        );
        const check = () => {
          const m = out.match(
            /atom-lite: web UI at (http:\/\/127\.0\.0\.1:(\d+)\/\?token=([^\s]+))/,
          );
          if (m) {
            clearTimeout(timer);
            resolveBanner({
              url: m[1]!,
              port: Number(m[2]),
              token: decodeURIComponent(m[3]!),
            });
          }
        };
        child.stdout?.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          check();
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          rejectBanner(
            new Error(`serve 0 exited early (${code}):\n${out}\n${err}`),
          );
        });
      });

      const baseUrl = `http://127.0.0.1:${banner.port}`;
      assert.ok(banner.token.length > 0);

      const unauth = await fetch(`${baseUrl}/api/info`);
      assert.equal(unauth.status, 401);

      const authRes = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: `Bearer ${banner.token}` },
      });
      assert.equal(authRes.status, 200);
      const info = (await authRes.json()) as {
        pid: number;
        status: string;
        version: string;
      };
      assert.equal(info.pid, child.pid);
      assert.equal(info.status, "ready");
      assert.equal(info.version, VERSION);

      const exitCode = await new Promise<number | null>((res, rej) => {
        const timer = setTimeout(
          () => rej(new Error("foreground serve did not exit on SIGTERM")),
          10_000,
        );
        child.once("exit", (code) => {
          clearTimeout(timer);
          res(code);
        });
        child.kill("SIGTERM");
      });
      assert.equal(exitCode, 0);
    } finally {
      await cleanupIsolatedEnv(iso);
    }
  });
});
