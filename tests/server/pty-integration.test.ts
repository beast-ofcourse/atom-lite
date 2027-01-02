// Live integration tests for real pty-daemon spawning and handoff across
// startDaemon({ mode: "service", ptyDaemon: true, ... }) restarts:
// - Spawns real `dist/cli/main.js pty-daemon`, verifies capabilities.persistentTerminals === true
// - Creates a live terminal, runs a command, calls POST /api/server/pty/handoff,
//   closes daemon #1 with { keepPtyDaemon: true }, starts daemon #2 with ptyHandoff,
//   reattaches and observes the EXACT SAME shell PID and output before & after handoff
// - Verifies automatic fallback to LocalTerminalBackend (persistentTerminals: false)
//   when pty-daemon fails to start

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate environment BEFORE dynamically importing daemon modules.
const isolatedRoot = realpathSync(
  mkdtempSync(join(tmpdir(), "atom-pty-integ-")),
);
const isolatedHome = join(isolatedRoot, "home");
const isolatedConfig = join(isolatedRoot, "config");
const isolatedState = join(isolatedRoot, "state");
const isolatedPi = join(isolatedRoot, "pi");
const workspace = join(isolatedRoot, "workspace");
for (const dir of [
  isolatedHome,
  isolatedConfig,
  isolatedState,
  isolatedPi,
  workspace,
]) {
  mkdirSync(dir, { recursive: true });
}
process.env.HOME = isolatedHome;
process.env.XDG_CONFIG_HOME = isolatedConfig;
process.env.XDG_STATE_HOME = isolatedState;
process.env.PI_CODING_AGENT_DIR = isolatedPi;
process.env.ATOM_LITE_TELEMETRY = "0";

const { startDaemon } = await import("../../dist/server/daemon.js");
const { FakeProvider } = await import("../../dist/providers/fake.js");
const { defaultPtyRegistrationPath } = await import("../../dist/pty/daemon.js");
const { shutdownLsp } = await import("../../dist/lsp/index.js");
import type { DaemonEvent } from "../../dist/server/protocol.js";

function jsonReq(
  port: number,
  password: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any; text: string }> {
  const payload =
    body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : undefined;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        agent: false,
        headers: {
          authorization: `Bearer ${password}`,
          ...(payload !== undefined
            ? {
                "content-type": "application/json",
                "content-length": String(payload.byteLength),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any = undefined;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            // Non-JSON response.
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

interface SseClient {
  events: DaemonEvent[];
  subscriberId: string;
  waitFor(
    predicate: (ev: DaemonEvent) => boolean,
    fromIndex?: number,
    timeoutMs?: number,
  ): Promise<DaemonEvent>;
  close(): void;
}

function connectSse(
  port: number,
  password: string,
  query = "",
): Promise<SseClient> {
  return new Promise((resolveConnect, rejectConnect) => {
    const events: DaemonEvent[] = [];
    const listeners = new Set<(ev: DaemonEvent) => void>();
    let connected = false;
    let buffer = "";
    let resRef: IncomingMessage | undefined;

    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: `/api/event${query ? `?${query}` : ""}`,
        method: "GET",
        agent: false,
        headers: { authorization: `Bearer ${password}` },
      },
      (res) => {
        resRef = res;
        if (res.statusCode !== 200) {
          rejectConnect(new Error(`SSE failed with status ${res.statusCode}`));
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let idx: number;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!frame.startsWith("data: ")) continue;
            const parsed = JSON.parse(frame.slice(6)) as DaemonEvent;
            events.push(parsed);
            if (!connected && parsed.type === "server.connected") {
              connected = true;
              const subscriberId = String(
                (parsed.data as { subscriberId?: string })?.subscriberId ?? "",
              );
              resolveConnect({
                events,
                subscriberId,
                waitFor(predicate, fromIndex = 0, timeoutMs = 8000) {
                  for (let i = fromIndex; i < events.length; i++) {
                    if (predicate(events[i])) return Promise.resolve(events[i]);
                  }
                  return new Promise((resWait, rejWait) => {
                    const timer = setTimeout(() => {
                      listeners.delete(onEv);
                      rejWait(
                        new Error(
                          `SSE timeout waiting for event (seen ${events.length}: ${events.map((e) => e.type).join(", ")})`,
                        ),
                      );
                    }, timeoutMs);
                    const onEv = (ev: DaemonEvent) => {
                      if (predicate(ev)) {
                        clearTimeout(timer);
                        listeners.delete(onEv);
                        resWait(ev);
                      }
                    };
                    listeners.add(onEv);
                  });
                },
                close() {
                  resRef?.destroy();
                  req.destroy();
                },
              });
            }
            for (const fn of [...listeners]) fn(parsed);
          }
        });
      },
    );
    req.on("error", (err) => {
      if (!connected) rejectConnect(err);
    });
    req.end();
  });
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  label: string,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function bestEffortKillRegisteredPty(stateDir: string): void {
  try {
    const reg = JSON.parse(
      readFileSync(defaultPtyRegistrationPath(stateDir), "utf8"),
    ) as { pid?: number };
    if (typeof reg.pid === "number" && reg.pid > 0 && isPidAlive(reg.pid)) {
      process.kill(reg.pid, "SIGTERM");
    }
  } catch {
    // Already exited or registration cleaned up.
  }
}

after(async () => {
  bestEffortKillRegisteredPty(isolatedState);
  await shutdownLsp().catch(() => {});
  try {
    rmSync(isolatedRoot, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
});

describe("real pty-daemon handoff and fallback integration", () => {
  test("spawns real pty-daemon, hands off across daemon restart with identical shell PID and output", async () => {
    const password = "pty-handoff-secret";
    const sessionsDir = join(isolatedRoot, "sessions-pty");
    mkdirSync(sessionsDir, { recursive: true });

    const daemon1 = await startDaemon({
      mode: "service",
      ptyDaemon: true,
      resumeTurns: false,
      port: 0,
      password,
      workspace,
      sessionsDir,
      providerOverride: new FakeProvider([]),
    });

    let sse1: SseClient | undefined;
    let sse2: SseClient | undefined;
    let daemon2: Awaited<ReturnType<typeof startDaemon>> | undefined;
    let shellPid = 0;

    try {
      // 1. Verify /api/info advertises persistentTerminals === true.
      const info1 = await jsonReq(daemon1.port, password, "GET", "/api/info");
      assert.equal(info1.status, 200);
      assert.equal(info1.json.capabilities.persistentTerminals, true);

      // 2. Create persisted session and approve terminal creation.
      const createdSession = await jsonReq(
        daemon1.port,
        password,
        "POST",
        "/api/sessions",
        { workspace, title: "PTY Handoff Session", noTools: true },
      );
      assert.equal(createdSession.status, 201);
      const sessionId = createdSession.json.session.id as string;

      sse1 = await connectSse(
        daemon1.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );

      const createTermPromise = jsonReq(
        daemon1.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals`,
        { id: "persist-1", cols: 80, rows: 24 },
      );
      const appEv = await sse1.waitFor(
        (ev) => ev.type === "approval.requested",
      );
      await jsonReq(
        daemon1.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/approvals/${(appEv.data as any).id}`,
        { decision: "trust-session" },
      );
      const createdTerm = await createTermPromise;
      assert.equal(createdTerm.status, 201);
      assert.equal(createdTerm.json.terminal.id, "persist-1");
      shellPid = createdTerm.json.terminal.pid as number;
      assert.ok(typeof shellPid === "number" && shellPid > 0);

      // 3. Attach and execute a command printing the shell's PID before handoff.
      const att1 = await jsonReq(
        daemon1.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/persist-1/attach`,
        { subscriberId: sse1.subscriberId, attachmentId: "d1-att", cursor: 0 },
      );
      assert.equal(att1.status, 200);
      assert.equal(att1.json.role, "controller");
      await sse1.waitFor((ev) => ev.type === "terminal.replay_complete");

      await jsonReq(
        daemon1.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/persist-1/input`,
        {
          subscriberId: sse1.subscriberId,
          attachmentId: "d1-att",
          data: "echo BEFORE_HANDOFF_PID=$$\n",
          cols: 80,
          rows: 24,
        },
      );

      const collectOut = (client: SseClient) =>
        client.events
          .filter(
            (ev) =>
              ev.type === "terminal.output" &&
              (ev.data as any)?.id === "persist-1",
          )
          .map((ev) => String((ev.data as any).data))
          .join("");

      const expectedBefore = `BEFORE_HANDOFF_PID=${shellPid}`;
      await waitUntil(
        () => collectOut(sse1!).includes(expectedBefore),
        `pre-handoff output "${expectedBefore}"`,
      );

      // 4. Prepare PTY handoff and close daemon #1 with keepPtyDaemon: true.
      const handoffRes = await jsonReq(
        daemon1.port,
        password,
        "POST",
        "/api/server/pty/handoff",
        {},
      );
      assert.equal(handoffRes.status, 200);
      const handoff = handoffRes.json.handoff;
      assert.ok(handoff && typeof handoff.instanceId === "string");
      assert.ok(
        typeof handoff.ticket === "string" && handoff.ticket.length > 0,
      );
      assert.ok(
        typeof handoff.expiresAt === "number" && handoff.expiresAt > Date.now(),
      );

      sse1.close();
      sse1 = undefined;
      await daemon1.close({ keepPtyDaemon: true });

      // Shell process MUST survive daemon #1 exit!
      assert.equal(
        isPidAlive(shellPid),
        true,
        `shell PID ${shellPid} must survive daemon #1 close({ keepPtyDaemon: true })`,
      );

      // 5. Start daemon #2 claiming the handoff ticket!
      daemon2 = await startDaemon({
        mode: "service",
        ptyDaemon: true,
        ptyHandoff: handoff,
        resumeTurns: false,
        port: 0,
        password,
        workspace,
        sessionsDir,
        providerOverride: new FakeProvider([]),
      });

      const info2 = await jsonReq(daemon2.port, password, "GET", "/api/info");
      assert.equal(info2.status, 200);
      assert.equal(info2.json.capabilities.persistentTerminals, true);

      // Terminal list on daemon #2 reports the exact same surviving shell PID!
      const list2 = await jsonReq(
        daemon2.port,
        password,
        "GET",
        `/api/sessions/${sessionId}/terminals`,
      );
      assert.equal(list2.status, 200);
      const surviving = (list2.json.terminals as any[]).find(
        (t) => t.id === "persist-1",
      );
      assert.ok(surviving, "surviving terminal must be visible after handoff");
      assert.equal(surviving.pid, shellPid);
      assert.equal(surviving.finished, false);

      // 6. Reattach via SSE on daemon #2 -> observe pre-handoff replay AND run
      // a new command on the exact same shell PID!
      sse2 = await connectSse(
        daemon2.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );
      const att2 = await jsonReq(
        daemon2.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/persist-1/attach`,
        { subscriberId: sse2.subscriberId, attachmentId: "d2-att", cursor: 0 },
      );
      assert.equal(att2.status, 200);
      assert.equal(att2.json.role, "controller");
      await sse2.waitFor((ev) => ev.type === "terminal.replay_complete");

      assert.ok(
        collectOut(sse2).includes(expectedBefore),
        `reattached replay must preserve "${expectedBefore}"`,
      );

      await jsonReq(
        daemon2.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/persist-1/input`,
        {
          subscriberId: sse2.subscriberId,
          attachmentId: "d2-att",
          data: "echo AFTER_HANDOFF_PID=$$\n",
          cols: 80,
          rows: 24,
        },
      );

      const expectedAfter = `AFTER_HANDOFF_PID=${shellPid}`;
      await waitUntil(
        () => collectOut(sse2!).includes(expectedAfter),
        `post-handoff output "${expectedAfter}" with identical PID`,
      );

      // 7. Close daemon #2 (without keepPtyDaemon) shuts down pty-daemon and kills the shell.
      sse2.close();
      sse2 = undefined;
      await daemon2.close();
      daemon2 = undefined;

      await waitUntil(
        () => !isPidAlive(shellPid),
        `shell PID ${shellPid} to exit after daemon #2 closes pty-daemon`,
      );
    } finally {
      sse1?.close();
      sse2?.close();
      await daemon1.close().catch(() => {});
      await daemon2?.close().catch(() => {});
      bestEffortKillRegisteredPty(isolatedState);
    }
  });

  test("falls back to LocalTerminalBackend (persistentTerminals: false) when PTY daemon fails to start", async () => {
    const password = "pty-fallback-secret";
    const fallbackState = join(isolatedRoot, "state-fallback");
    mkdirSync(fallbackState, { recursive: true });
    const prevState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = fallbackState;

    const daemon = await startDaemon({
      mode: "service",
      ptyDaemon: true,
      ptyCommand: [process.execPath, "-e", "process.exit(1)"],
      ptyTimeoutMs: 400,
      resumeTurns: false,
      port: 0,
      password,
      workspace,
      sessionsDir: join(isolatedRoot, "sessions-fallback"),
      providerOverride: new FakeProvider([]),
    });

    let sse: SseClient | undefined;
    try {
      const info = await jsonReq(daemon.port, password, "GET", "/api/info");
      assert.equal(info.status, 200);
      assert.equal(info.json.capabilities.persistentTerminals, false);

      // Handoff returns null when running on LocalTerminalBackend fallback.
      const handoffRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/server/pty/handoff",
        {},
      );
      assert.equal(handoffRes.status, 200);
      assert.deepEqual(handoffRes.json, { handoff: null });

      // In-process terminals still function normally after fallback.
      const created = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        {
          workspace,
          noTools: true,
        },
      );
      const sessionId = created.json.session.id as string;

      sse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );
      const termPromise = jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals`,
        { id: "fallback-term", cols: 80, rows: 24 },
      );
      const appEv = await sse.waitFor((ev) => ev.type === "approval.requested");
      await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/approvals/${(appEv.data as any).id}`,
        { decision: "approve" },
      );
      const termRes = await termPromise;
      assert.equal(termRes.status, 201);

      await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/fallback-term/attach`,
        { subscriberId: sse.subscriberId, attachmentId: "fb-att", cursor: 0 },
      );
      await sse.waitFor((ev) => ev.type === "terminal.replay_complete");

      await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/fallback-term/input`,
        {
          subscriberId: sse.subscriberId,
          attachmentId: "fb-att",
          data: "echo FALLBACK_OK\n",
          cols: 80,
          rows: 24,
        },
      );
      await waitUntil(
        () =>
          sse!.events
            .filter((ev) => ev.type === "terminal.output")
            .map((ev) => String((ev.data as any).data))
            .join("")
            .includes("FALLBACK_OK"),
        "fallback terminal output FALLBACK_OK",
      );
    } finally {
      sse?.close();
      await daemon.close();
      process.env.XDG_STATE_HOME = prevState;
    }
  });
});
