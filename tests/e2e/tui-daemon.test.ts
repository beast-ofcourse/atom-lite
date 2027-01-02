// E2E (PTY): bare interactive TUI auto-starts the shared background daemon,
// exchanges a streamed prompt/reply over HTTP+SSE, leaves the daemon running
// after `/exit`, and a second bare TUI reuses the exact same daemon PID.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { createRequire } from "node:module";
import { platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI_MAIN = resolve("dist/cli/main.js");

let ptyModule: typeof import("node-pty") | undefined;
let ptyLoadError: string | undefined;
try {
  const require = createRequire(import.meta.url);
  ptyModule = require("node-pty") as typeof import("node-pty");
} catch (err) {
  ptyLoadError = err instanceof Error ? err.message : String(err);
}

interface ServiceRegistrationJson {
  id: string;
  version: string;
  protocol: number;
  url: string;
  pid: number;
  password: string;
  startedAt: string;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });

const waitWithTimeout = async <T>(
  promise: Promise<T>,
  ms: number,
  fallback: T,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(fallback), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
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

async function allocateFreePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rej);
      res();
    });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const port = addr.port;
  await new Promise<void>((res) => server.close(() => res()));
  return port;
}

function readJsonFile<T>(filePath: string): T | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  description: string,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  if (await predicate()) return;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
}

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

after(async () => {
  for (const fn of cleanupCallbacks.reverse()) {
    try {
      await fn();
    } catch {
      // Best-effort cleanup.
    }
  }
});

test("bare interactive TUI auto-starts shared daemon, survives /exit, and reuses the same PID", async (t) => {
  if (!ptyModule) {
    t.skip(`node-pty unavailable: ${ptyLoadError ?? "failed to load"}`);
    return;
  }
  const pty = ptyModule;

  // 1. Start local OpenAI-compatible stub provider.
  let replyCount = 0;
  const stubServer: Server = createHttpServer(async (req, res) => {
    for await (const _chunk of req) {
      // drain request body
    }
    if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: "daemon-e2e-model", context_length: 65536 }],
        }),
      );
      return;
    }
    if (
      req.method === "POST" &&
      (req.url ?? "").endsWith("/chat/completions")
    ) {
      replyCount += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: `DAEMON-TUI-REPLY-${replyCount}` } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {} }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 6,
            total_tokens: 16,
          },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((res) =>
    stubServer.listen(0, "127.0.0.1", () => res()),
  );
  const stubPort = (stubServer.address() as { port: number }).port;
  cleanupCallbacks.push(async () => {
    stubServer.closeAllConnections?.();
    await new Promise<void>((res) => stubServer.close(() => res()));
  });

  // 2. Prepare isolated config/state/home/workspace directories and env.
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-tui-daemon-"));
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
    JSON.stringify({
      defaultProvider: "stub",
      providers: {
        stub: {
          type: "openai-compatible",
          baseUrl: `http://127.0.0.1:${stubPort}/v1`,
          model: "daemon-e2e-model",
          apiKey: "daemon-e2e-key",
        },
      },
      extensions: { trustedProjects: [realpathSync(project)] },
    }),
    "utf8",
  );

  const serviceRegPath = join(stateDir, "service.json");
  const ptyRegPath = join(stateDir, "pty", "service.json");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_STATE_HOME: stateHome,
    XDG_CACHE_HOME: cacheHome,
    PI_CODING_AGENT_DIR: agentDir,
    ATOM_LITE_TELEMETRY: "0",
    TERM: "xterm-256color",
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

  const activePtys = new Set<ReturnType<typeof pty.spawn>>();
  const trackedDaemonPids = new Set<number>();

  const runServiceCli = (args: string[]) =>
    spawnSync(process.execPath, [CLI_MAIN, "service", ...args], {
      cwd: project,
      env,
      encoding: "utf8",
      timeout: 30_000,
    });

  cleanupCallbacks.push(async () => {
    for (const proc of activePtys) {
      try {
        proc.kill();
      } catch {
        // Already exited.
      }
    }
    activePtys.clear();

    const svcBeforeStop = readJsonFile<ServiceRegistrationJson>(serviceRegPath);
    if (svcBeforeStop?.pid) trackedDaemonPids.add(svcBeforeStop.pid);
    const ptyBeforeStop = readJsonFile<{ pid?: number }>(ptyRegPath);
    if (ptyBeforeStop?.pid) trackedDaemonPids.add(ptyBeforeStop.pid);

    try {
      runServiceCli(["stop"]);
    } catch {
      // Fallback to SIGKILL below.
    }

    for (const pid of trackedDaemonPids) {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && isProcessAlive(pid)) {
        await sleep(50);
      }
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
    trackedDaemonPids.clear();
    rmSync(root, { recursive: true, force: true });
  });

  // 3. Configure a unique free ephemeral port so we never collide with 7317.
  const daemonPort = await allocateFreePort();
  const setPortRes = runServiceCli(["set", "port", String(daemonPort)]);
  assert.equal(
    setPortRes.status,
    0,
    `service set port failed: ${setPortRes.stderr}`,
  );
  assert.equal(
    existsSync(serviceRegPath),
    false,
    "service.json should not exist before first TUI launch",
  );

  const launchTui = () => {
    let raw = "";
    let exited = false;
    let resolveExit!: (code: number) => void;
    const exitPromise = new Promise<number>((res) => {
      resolveExit = res;
    });
    const proc = pty.spawn(process.execPath, [CLI_MAIN], {
      name: "xterm-256color",
      cols: 160,
      rows: 32,
      cwd: project,
      env: env as Record<string, string>,
    });
    activePtys.add(proc);
    proc.onData((data: string) => {
      raw += data;
    });
    proc.onExit(({ exitCode }) => {
      exited = true;
      activePtys.delete(proc);
      resolveExit(exitCode);
    });
    const waitFor = async (
      needle: string,
      since: number,
      label: string,
      timeoutMs = 30_000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (stripAnsi(raw.slice(since)).includes(needle)) return;
        if (exited) {
          assert.fail(
            `TUI exited before ${label} (${JSON.stringify(needle)}); tail: ${stripAnsi(raw.slice(since)).slice(-1200)}`,
          );
        }
        await sleep(100);
      }
      assert.fail(
        `Timed out waiting for ${label} (${JSON.stringify(needle)}); tail: ${stripAnsi(raw.slice(since)).slice(-1200)}`,
      );
    };
    return {
      proc,
      waitFor,
      exitPromise,
      length: () => raw.length,
    };
  };

  // 4. First bare TUI launch: auto-starts the shared background daemon.
  const tui1 = launchTui();
  await tui1.waitFor("ready", 0, "first TUI ready");

  await waitUntil(
    () => existsSync(serviceRegPath),
    10_000,
    "service.json registration created by auto-started daemon",
  );
  const reg1 = readJsonFile<ServiceRegistrationJson>(serviceRegPath);
  assert.ok(reg1, "service.json must parse as valid JSON");
  assert.ok(
    Number.isInteger(reg1.pid) && reg1.pid > 0,
    `expected live daemon PID, got ${reg1.pid}`,
  );
  assert.ok(
    reg1.url.includes(`:${daemonPort}`),
    `expected daemon URL on port ${daemonPort}, got ${reg1.url}`,
  );
  assert.equal(
    isProcessAlive(reg1.pid),
    true,
    `auto-started daemon PID ${reg1.pid} must be alive`,
  );
  trackedDaemonPids.add(reg1.pid);

  const ptyReg1 = readJsonFile<{ pid?: number }>(ptyRegPath);
  if (ptyReg1?.pid) trackedDaemonPids.add(ptyReg1.pid);

  const beforePrompt1 = tui1.length();
  tui1.proc.write("hello daemon\r");
  await tui1.waitFor(
    "DAEMON-TUI-REPLY-1",
    beforePrompt1,
    "first stub LLM reply in TUI",
  );

  tui1.proc.write("/exit\r");
  const exit1 = await waitWithTimeout(tui1.exitPromise, 15_000, -1);
  assert.equal(
    exit1,
    0,
    `first TUI should exit cleanly via /exit (got ${exit1})`,
  );

  // 5. Background daemon must remain running after the TUI exits.
  assert.equal(
    isProcessAlive(reg1.pid),
    true,
    `daemon PID ${reg1.pid} must stay alive after TUI exit`,
  );
  const statusAfterExit = runServiceCli(["status"]);
  assert.equal(statusAfterExit.status, 0, statusAfterExit.stderr);
  assert.equal(
    statusAfterExit.stdout.trim(),
    reg1.url,
    "service status must report the running daemon URL after TUI exit",
  );

  // 6. Second bare TUI launch: must reuse the exact same daemon PID.
  const tui2 = launchTui();
  await tui2.waitFor("ready", 0, "second TUI ready");

  const beforePrompt2 = tui2.length();
  tui2.proc.write("second tui prompt\r");
  await tui2.waitFor(
    "DAEMON-TUI-REPLY-2",
    beforePrompt2,
    "second stub LLM reply in TUI",
  );

  const reg2 = readJsonFile<ServiceRegistrationJson>(serviceRegPath);
  assert.ok(reg2, "service.json must still exist during second TUI");
  assert.equal(
    reg2.pid,
    reg1.pid,
    `second TUI must reuse the exact same daemon PID (expected ${reg1.pid}, got ${reg2.pid})`,
  );

  const statusJson = runServiceCli(["status", "--json"]);
  assert.equal(statusJson.status, 0, statusJson.stderr);
  const parsedInfo = JSON.parse(statusJson.stdout) as {
    pid: number;
    status: string;
  };
  assert.equal(parsedInfo.status, "ready");
  assert.equal(parsedInfo.pid, reg1.pid);

  tui2.proc.write("/exit\r");
  const exit2 = await waitWithTimeout(tui2.exitPromise, 15_000, -1);
  assert.equal(
    exit2,
    0,
    `second TUI should exit cleanly via /exit (got ${exit2})`,
  );

  // 7. Cleanly stop the service and verify it exits.
  const stopRes = runServiceCli(["stop"]);
  assert.equal(stopRes.status, 0, stopRes.stderr);
  await waitUntil(
    () => !isProcessAlive(reg1.pid),
    10_000,
    `daemon PID ${reg1.pid} to exit after service stop`,
  );
  trackedDaemonPids.delete(reg1.pid);
});
