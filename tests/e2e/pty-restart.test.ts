// E2E: persistent PTY daemon handoff across `atom-lite service restart` and
// clean teardown of daemon + PTY daemon + live shell process on `atom-lite service stop`.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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

interface TerminalInfo {
  id: string;
  sessionId?: string;
  pid?: number;
  cols: number;
  rows: number;
  finished: boolean;
  exitCode: number | null;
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
  ptyHandoffPath: string;
  env: NodeJS.ProcessEnv;
  trackedPids: Set<number>;
}

const activeEnvs = new Set<IsolatedEnv>();
const allocatedPorts = new Set<number>();

function createIsolatedEnv(prefix = "atom-e2e-pty-restart-"): IsolatedEnv {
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
    JSON.stringify({
      defaultProvider: "stub",
      providers: {
        stub: {
          type: "openai-compatible",
          baseUrl: "http://127.0.0.1:1/v1",
          model: "e2e-model",
          apiKey: "e2e-key",
        },
      },
    }),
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

  const serviceRegPath = join(stateDir, "service.json");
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
    serviceRegPath,
    ptyRegPath: join(stateDir, "pty", "service.json"),
    ptyHandoffPath: `${serviceRegPath}.pty-handoff`,
    env,
    trackedPids: new Set(),
  };
  activeEnvs.add(iso);
  return iso;
}

async function allocateFreePort(): Promise<number> {
  const held: Array<ReturnType<typeof createServer>> = [];
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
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
  timeoutMs = 30_000,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_MAIN, ...args], {
      cwd: iso.project,
      env: iso.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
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
      rejectRun(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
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

function cleanupIsolatedEnv(iso: IsolatedEnv): void {
  activeEnvs.delete(iso);
  const serviceReg = readJsonIfExists<Partial<ServiceReg>>(iso.serviceRegPath);
  const ptyReg = readJsonIfExists<Partial<PtyReg>>(iso.ptyRegPath);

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

  const remainingServiceReg = readJsonIfExists<Partial<ServiceReg>>(
    iso.serviceRegPath,
  );
  const remainingPtyReg = readJsonIfExists<Partial<PtyReg>>(iso.ptyRegPath);
  killPidBestEffort(serviceReg?.pid);
  killPidBestEffort(remainingServiceReg?.pid);
  killPidBestEffort(ptyReg?.pid);
  killPidBestEffort(remainingPtyReg?.pid);
  for (const pid of iso.trackedPids) {
    killPidBestEffort(pid);
  }
  iso.trackedPids.clear();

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
  outputText(): string;
  waitFor(
    predicate: (ev: { type: string; data: Record<string, unknown> }) => boolean,
    timeoutMs?: number,
  ): Promise<{ type: string; data: Record<string, unknown> }>;
  waitForOutput(pattern: RegExp, timeoutMs?: number): Promise<RegExpExecArray>;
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
  let outputBuffer = "";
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
        if (ev.type === "terminal.output") {
          outputBuffer += String(ev.data.data ?? "");
        }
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
            new Error(
              `Timed out waiting for SSE event (${timeoutMs}ms); output so far:\n${outputBuffer}`,
            ),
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

  const waitForOutput = async (
    pattern: RegExp,
    timeoutMs = 10_000,
  ): Promise<RegExpExecArray> => {
    const immediate = pattern.exec(outputBuffer);
    if (immediate) return immediate;
    await waitFor(
      (ev) => ev.type === "terminal.output" && pattern.test(outputBuffer),
      timeoutMs,
    );
    const match = pattern.exec(outputBuffer);
    assert.ok(match, `expected pattern ${pattern} in output:\n${outputBuffer}`);
    return match;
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
    outputText: () => outputBuffer,
    waitFor,
    waitForOutput,
    close() {
      controller.abort();
    },
  };
}

after(() => {
  for (const iso of [...activeEnvs]) {
    cleanupIsolatedEnv(iso);
  }
});

describe("persistent PTY daemon restart handoff e2e", () => {
  test("live shell survives service restart with identical PID and terminates cleanly on service stop", async () => {
    const iso = createIsolatedEnv();
    let sse1: SseCollector | undefined;
    let sse2: SseCollector | undefined;
    try {
      const port = await allocateFreePort();
      const setPort = await runCliAsync(iso, [
        "service",
        "set",
        "port",
        String(port),
      ]);
      assert.equal(setPort.status, 0, setPort.stderr);

      // 1. Start managed service and verify persistentTerminals capability.
      const started = await runCliAsync(iso, ["service", "start"]);
      assert.equal(started.status, 0, started.stderr);
      const baseUrl = started.stdout.trim();
      assert.equal(baseUrl, `http://127.0.0.1:${port}`);

      const reg1 = readJsonIfExists<ServiceReg>(iso.serviceRegPath);
      assert.ok(reg1, "expected service registration after start");
      iso.trackedPids.add(reg1.pid);

      const ptyReg1 = readJsonIfExists<PtyReg>(iso.ptyRegPath);
      assert.ok(
        ptyReg1,
        "expected PTY daemon registration at <state>/pty/service.json",
      );
      iso.trackedPids.add(ptyReg1.pid);
      assert.equal(isProcessAlive(ptyReg1.pid), true);

      const info1Res = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: basicAuth(reg1.password) },
      });
      assert.equal(info1Res.status, 200);
      const info1 = (await info1Res.json()) as {
        pid: number;
        status: string;
        capabilities: { persistentTerminals: boolean };
      };
      assert.equal(info1.pid, reg1.pid);
      assert.equal(info1.status, "ready");
      assert.equal(
        info1.capabilities.persistentTerminals,
        true,
        "managed service must report persistentTerminals === true",
      );

      // 2. Create session + open real terminal + attach via SSE + capture live shell PID.
      const sessionRes = await fetch(`${baseUrl}/api/sessions`, {
        method: "POST",
        headers: {
          Authorization: basicAuth(reg1.password),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workspace: iso.project,
          title: "pty-restart-e2e",
          mode: "yolo",
        }),
      });
      assert.equal(sessionRes.status, 201);
      const { session } = (await sessionRes.json()) as {
        session: { id: string };
      };

      const termId = "persist-term-1";
      // Open SSE before creating the terminal so the daemon's interactive
      // terminal approval prompt has an active subscriber to approve it.
      sse1 = await openSse(baseUrl, reg1.password, session.id);

      const approvalPromise = sse1.waitFor(
        (ev) => ev.type === "approval.requested",
        10_000,
      );
      const createTermPromise = fetch(
        `${baseUrl}/api/sessions/${encodeURIComponent(session.id)}/terminals`,
        {
          method: "POST",
          headers: {
            Authorization: basicAuth(reg1.password),
            "content-type": "application/json",
          },
          body: JSON.stringify({ id: termId, cols: 80, rows: 24 }),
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
            Authorization: basicAuth(reg1.password),
            "content-type": "application/json",
          },
          body: JSON.stringify({ decision: "approve", turnId: approvalTurnId }),
        },
      );
      assert.equal(approveRes.status, 200);

      const createTermRes = await createTermPromise;
      assert.equal(createTermRes.status, 201);
      const { terminal: createdTerm } = (await createTermRes.json()) as {
        terminal: TerminalInfo;
      };
      assert.equal(createdTerm.id, termId);
      assert.equal(createdTerm.finished, false);
      assert.equal(typeof createdTerm.pid, "number");
      assert.ok((createdTerm.pid ?? 0) > 0);
      iso.trackedPids.add(createdTerm.pid!);

      const attach1Res = await fetch(
        `${baseUrl}/api/sessions/${encodeURIComponent(session.id)}/terminals/${encodeURIComponent(termId)}/attach`,
        {
          method: "POST",
          headers: {
            Authorization: basicAuth(reg1.password),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            subscriberId: sse1.subscriberId,
            attachmentId: "att-before",
            cursor: 0,
          }),
        },
      );
      assert.equal(attach1Res.status, 200);
      const attach1 = (await attach1Res.json()) as { role: string };
      assert.equal(attach1.role, "controller");
      await sse1.waitFor((ev) => ev.type === "terminal.replay_complete");

      // Set a shell-local variable and print `$$` so we verify both exact PID and live shell state.
      const input1Res = await fetch(
        `${baseUrl}/api/sessions/${encodeURIComponent(session.id)}/terminals/${encodeURIComponent(termId)}/input`,
        {
          method: "POST",
          headers: {
            Authorization: basicAuth(reg1.password),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            subscriberId: sse1.subscriberId,
            attachmentId: "att-before",
            data: 'HANDOFF_STATE="alive-across-restart"; printf "SHELL""_BEFORE=%s\\n" "$$"\n',
          }),
        },
      );
      assert.equal(input1Res.status, 200);

      const beforeMatch = await sse1.waitForOutput(/SHELL_BEFORE=(\d+)/);
      const shellPid = Number(beforeMatch[1]);
      iso.trackedPids.add(shellPid);
      assert.equal(shellPid, createdTerm.pid);
      assert.equal(isProcessAlive(shellPid), true);

      // Close first SSE stream before restarting the daemon.
      sse1.close();
      sse1 = undefined;

      // 3. Restart the service -> daemon PID changes, PTY daemon + shell PID survive untouched.
      const restarted = await runCliAsync(iso, ["service", "restart"]);
      assert.equal(restarted.status, 0, restarted.stderr);
      assert.equal(restarted.stdout.trim(), baseUrl);

      const reg2 = readJsonIfExists<ServiceReg>(iso.serviceRegPath);
      assert.ok(reg2, "expected new service registration after restart");
      iso.trackedPids.add(reg2.pid);
      assert.notEqual(
        reg2.pid,
        reg1.pid,
        "service restart must spawn a new daemon PID",
      );

      await waitUntil(
        () => !isProcessAlive(reg1.pid),
        5000,
        "old daemon process to exit after restart",
      );
      assert.equal(isProcessAlive(reg2.pid), true);
      assert.equal(
        existsSync(iso.ptyHandoffPath),
        false,
        "PTY handoff sidecar should be removed once new daemon takes over",
      );

      const info2Res = await fetch(`${baseUrl}/api/info`, {
        headers: { Authorization: basicAuth(reg2.password) },
      });
      assert.equal(info2Res.status, 200);
      const info2 = (await info2Res.json()) as {
        pid: number;
        capabilities: { persistentTerminals: boolean };
      };
      assert.equal(info2.pid, reg2.pid);
      assert.equal(info2.capabilities.persistentTerminals, true);

      // PTY daemon PID & instanceId must be identical across restart.
      const ptyReg2 = readJsonIfExists<PtyReg>(iso.ptyRegPath);
      assert.ok(ptyReg2, "PTY daemon registration must persist across restart");
      assert.equal(ptyReg2.pid, ptyReg1.pid);
      assert.equal(ptyReg2.instanceId, ptyReg1.instanceId);
      assert.equal(isProcessAlive(ptyReg1.pid), true);
      assert.equal(isProcessAlive(shellPid), true);

      // Terminal listing on the new daemon still reports the same live shell PID.
      const listRes = await fetch(
        `${baseUrl}/api/sessions/${encodeURIComponent(session.id)}/terminals`,
        { headers: { Authorization: basicAuth(reg2.password) } },
      );
      assert.equal(
        listRes.status,
        200,
        `expected 200 listing terminals after restart, got ${listRes.status}: ${await listRes.clone().text()}`,
      );
      const { terminals } = (await listRes.json()) as {
        terminals: TerminalInfo[];
      };
      const surviving = terminals.find((t) => t.id === termId);
      assert.ok(
        surviving,
        "terminal must still be listed after daemon restart",
      );
      assert.equal(surviving.finished, false);
      assert.equal(surviving.pid, shellPid);

      // Reattach via SSE on the new daemon, verify replay + live I/O + unchanged shell PID.
      sse2 = await openSse(baseUrl, reg2.password, session.id);
      const attach2Res = await fetch(
        `${baseUrl}/api/sessions/${encodeURIComponent(session.id)}/terminals/${encodeURIComponent(termId)}/attach`,
        {
          method: "POST",
          headers: {
            Authorization: basicAuth(reg2.password),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            subscriberId: sse2.subscriberId,
            attachmentId: "att-after",
            cursor: 0,
          }),
        },
      );
      assert.equal(attach2Res.status, 200);
      const attach2 = (await attach2Res.json()) as { role: string };
      assert.equal(attach2.role, "controller");
      await sse2.waitFor((ev) => ev.type === "terminal.replay_complete");
      assert.match(
        sse2.outputText(),
        new RegExp(`SHELL_BEFORE=${shellPid}`),
        "reattach replay should include pre-restart output",
      );

      const input2Res = await fetch(
        `${baseUrl}/api/sessions/${encodeURIComponent(session.id)}/terminals/${encodeURIComponent(termId)}/input`,
        {
          method: "POST",
          headers: {
            Authorization: basicAuth(reg2.password),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            subscriberId: sse2.subscriberId,
            attachmentId: "att-after",
            data: 'printf "SHELL""_AFTER=%s:%s\\n" "$$" "$HANDOFF_STATE"\n',
          }),
        },
      );
      assert.equal(input2Res.status, 200);

      const afterMatch = await sse2.waitForOutput(
        /SHELL_AFTER=(\d+):([a-z0-9-]+)/,
      );
      assert.equal(
        Number(afterMatch[1]),
        shellPid,
        "live shell PID must be unchanged after daemon restart",
      );
      assert.equal(
        afterMatch[2],
        "alive-across-restart",
        "shell state must be preserved across daemon restart",
      );

      sse2.close();
      sse2 = undefined;

      // 4. `service stop` terminates daemon, PTY daemon, and live shell cleanly.
      const stopped = await runCliAsync(iso, ["service", "stop"]);
      assert.equal(stopped.status, 0, stopped.stderr);

      await waitUntil(
        () => !isProcessAlive(reg2.pid),
        5000,
        "daemon process to exit after service stop",
      );
      await waitUntil(
        () => !isProcessAlive(ptyReg1.pid),
        5000,
        "PTY daemon process to exit after service stop",
      );
      await waitUntil(
        () => !isProcessAlive(shellPid),
        5000,
        "shell process to exit after service stop",
      );

      assert.equal(existsSync(iso.serviceRegPath), false);
      assert.equal(existsSync(iso.ptyRegPath), false);
    } finally {
      sse1?.close();
      sse2?.close();
      cleanupIsolatedEnv(iso);
    }
  });
});
