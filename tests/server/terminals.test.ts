// Live HTTP + SSE terminal integration tests against real startDaemon():
// - create (201 + terminal.started), live output with monotonic cursors
// - attach replay (terminal.attached -> replay terminal.output -> terminal.replay_complete)
//   sent ONLY to attaching subscriber; live output sent ONLY to attached subscribers
// - controller vs observer input/resize rejection, takeover emitting
//   terminal.controller_changed, canonical size enforcement
// - live cap (4), duplicate id, plan-mode admission after approval
// - SSE disconnect detaching without killing shell, DELETE killing shell
// - daemon close() killing all shells including in-flight openTerminal race (M7)

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate environment BEFORE dynamically importing daemon modules.
const isolatedRoot = realpathSync(
  mkdtempSync(join(tmpdir(), "atom-terminals-api-")),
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
const { shutdownLsp } = await import("../../dist/lsp/index.js");
import type { DaemonEvent } from "../../dist/server/protocol.js";
import type { TerminalProcess } from "../../dist/web/terminal-process.js";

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
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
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

async function createApprovedTerminal(
  port: number,
  password: string,
  sessionId: string,
  sse: SseClient,
  body: Record<string, unknown>,
  decision: "approve" | "trust-session" | "deny" = "trust-session",
) {
  const fromIdx = sse.events.length;
  const reqPromise = jsonReq(
    port,
    password,
    "POST",
    `/api/sessions/${sessionId}/terminals`,
    body,
  );
  const approvalEv = await sse.waitFor(
    (ev) => ev.type === "approval.requested",
    fromIdx,
  );
  await jsonReq(
    port,
    password,
    "POST",
    `/api/sessions/${sessionId}/approvals/${(approvalEv.data as any).id}`,
    { decision },
  );
  return await reqPromise;
}

after(async () => {
  await shutdownLsp().catch(() => {});
  try {
    rmSync(isolatedRoot, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
});

describe("terminals live HTTP + SSE integration", () => {
  test("create, live output monotonic cursors, targeted attach replay, attached-only live output, controller/observer rejection, takeover, canonical size, disconnect detach, and DELETE", async () => {
    const password = "term-main-secret";
    const daemon = await startDaemon({
      port: 0,
      password,
      workspace,
      providerOverride: new FakeProvider([]),
    });

    let sub1: SseClient | undefined;
    let sub2: SseClient | undefined;
    let sub3: SseClient | undefined;
    try {
      const createdSession = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        { workspace, mode: "yolo", noTools: true },
      );
      assert.equal(createdSession.status, 201);
      const sessionId = createdSession.json.session.id as string;

      sub1 = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );
      sub2 = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );

      // 1. Create terminal (201 + terminal.started)
      const startIdx = sub1.events.length;
      const created = await createApprovedTerminal(
        daemon.port,
        password,
        sessionId,
        sub1,
        { id: "t-main", cols: 80, rows: 24 },
        "trust-session",
      );
      assert.equal(created.status, 201);
      assert.equal(created.json.terminal.id, "t-main");
      assert.equal(created.json.terminal.cols, 80);
      assert.equal(created.json.terminal.rows, 24);
      assert.equal(created.json.terminal.finished, false);
      const shellPid = created.json.terminal.pid as number | undefined;
      assert.ok(typeof shellPid === "number" && shellPid > 0);

      await sub1.waitFor(
        (ev) =>
          ev.type === "terminal.started" && (ev.data as any)?.id === "t-main",
        startIdx,
      );

      // 2. Attach sub1 as controller; write output and verify monotonic cursors
      // AND that unattached sub2 receives ZERO live terminal.output events.
      const sub2BeforeWrite = sub2.events.length;
      const att1 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-main/attach`,
        { subscriberId: sub1.subscriberId, attachmentId: "att-1", cursor: 0 },
      );
      assert.equal(att1.status, 200);
      assert.equal(att1.json.role, "controller");
      assert.equal(att1.json.cols, 80);
      assert.equal(att1.json.rows, 24);

      await sub1.waitFor((ev) => ev.type === "terminal.replay_complete");

      const write1 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-main/input`,
        {
          subscriberId: sub1.subscriberId,
          attachmentId: "att-1",
          data: "echo LIVE_MARKER_ALPHA\n",
          cols: 80,
          rows: 24,
        },
      );
      assert.equal(write1.status, 200);

      const write2 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-main/input`,
        {
          subscriberId: sub1.subscriberId,
          attachmentId: "att-1",
          data: "echo LIVE_MARKER_BETA\n",
          cols: 80,
          rows: 24,
        },
      );
      assert.equal(write2.status, 200);

      // Wait until both markers appear in sub1's output stream.
      const readAllOutput = (client: SseClient) =>
        client.events
          .filter(
            (ev) =>
              ev.type === "terminal.output" &&
              (ev.data as any)?.id === "t-main",
          )
          .map((ev) => String((ev.data as any).data))
          .join("");

      await waitUntil(
        () =>
          readAllOutput(sub1!).includes("LIVE_MARKER_ALPHA") &&
          readAllOutput(sub1!).includes("LIVE_MARKER_BETA"),
        "both live markers in sub1 terminal.output",
      );

      // Verify monotonic cursors on sub1's terminal.output events.
      const sub1Cursors = sub1.events
        .filter(
          (ev) =>
            ev.type === "terminal.output" && (ev.data as any)?.id === "t-main",
        )
        .map((ev) => Number((ev.data as any).cursor));
      assert.ok(sub1Cursors.length >= 1);
      for (let i = 1; i < sub1Cursors.length; i++) {
        assert.ok(
          sub1Cursors[i] > sub1Cursors[i - 1],
          `cursors must be strictly increasing: ${JSON.stringify(sub1Cursors)}`,
        );
      }

      // Unattached sub2 MUST NOT have received any terminal.output frames!
      assert.equal(
        sub2.events
          .slice(sub2BeforeWrite)
          .some((ev) => ev.type === "terminal.output"),
        false,
        "unattached subscriber must not receive live terminal.output",
      );

      // 3. Attach sub2 as observer -> replay events sent ONLY to sub2!
      const sub1BeforeSub2Attach = sub1.events.length;
      const sub2AttachStart = sub2.events.length;
      const att2 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-main/attach`,
        { subscriberId: sub2.subscriberId, attachmentId: "att-2", cursor: 0 },
      );
      assert.equal(att2.status, 200);
      assert.equal(att2.json.role, "observer");

      await sub2.waitFor(
        (ev) => ev.type === "terminal.replay_complete",
        sub2AttachStart,
      );
      const sub2AttachEvents = sub2.events.slice(sub2AttachStart);
      const idxAttached = sub2AttachEvents.findIndex(
        (ev) => ev.type === "terminal.attached",
      );
      const idxReplayOut = sub2AttachEvents.findIndex(
        (ev) => ev.type === "terminal.output",
      );
      const idxReplayComplete = sub2AttachEvents.findIndex(
        (ev) => ev.type === "terminal.replay_complete",
      );
      assert.ok(idxAttached >= 0, "sub2 must receive terminal.attached");
      assert.ok(
        idxReplayOut > idxAttached,
        "replay output must follow terminal.attached",
      );
      assert.ok(
        idxReplayComplete > idxReplayOut,
        "terminal.replay_complete must follow replay output",
      );
      assert.match(readAllOutput(sub2), /LIVE_MARKER_ALPHA/);
      assert.match(readAllOutput(sub2), /LIVE_MARKER_BETA/);

      // sub1 must NOT receive sub2's terminal.attached or terminal.replay_complete.
      await new Promise((r) => setTimeout(r, 40));
      const sub1AfterSub2Attach = sub1.events.slice(sub1BeforeSub2Attach);
      assert.equal(
        sub1AfterSub2Attach.some(
          (ev) =>
            ev.type === "terminal.attached" ||
            ev.type === "terminal.replay_complete",
        ),
        false,
        "attach replay events must be sent ONLY to attaching subscriber",
      );

      // 4. Takeover by sub2 emits terminal.controller_changed, transfers control,
      // and allows sub2 to resize.
      const takeoverIdx = sub1.events.length;
      const takeover = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-main/takeover`,
        { subscriberId: sub2.subscriberId, attachmentId: "att-2" },
      );
      assert.equal(takeover.status, 200);
      const ctrlEv = await sub1.waitFor(
        (ev) =>
          ev.type === "terminal.controller_changed" &&
          (ev.data as any)?.attachmentId === "att-2",
        takeoverIdx,
      );
      assert.equal((ctrlEv.data as any).id, "t-main");

      // Resize as new controller -> 200 + terminal.resized
      const resizeIdx = sub2.events.length;
      const resized = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-main/resize`,
        {
          subscriberId: sub2.subscriberId,
          attachmentId: "att-2",
          cols: 100,
          rows: 30,
        },
      );
      assert.equal(resized.status, 200);
      await sub2.waitFor(
        (ev) =>
          ev.type === "terminal.resized" &&
          (ev.data as any)?.cols === 100 &&
          (ev.data as any)?.rows === 30,
        resizeIdx,
      );

      // Matching canonical size input succeeds after resize.
      const matchingWrite = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-main/input`,
        {
          subscriberId: sub2.subscriberId,
          attachmentId: "att-2",
          data: "echo RESIZED_OK\n",
          cols: 100,
          rows: 30,
        },
      );
      assert.equal(matchingWrite.status, 200);
      await waitUntil(
        () => readAllOutput(sub2!).includes("RESIZED_OK"),
        "RESIZED_OK output after takeover & resize",
      );

      // 5. SSE disconnect detaches without killing the shell; disconnecting controller
      // promotes remaining observer, and disconnecting all keeps shell alive.
      const promoIdx = sub1.events.length;
      sub2.close();
      sub2 = undefined;
      await sub1.waitFor(
        (ev) =>
          ev.type === "terminal.controller_changed" &&
          (ev.data as any)?.attachmentId === "att-1",
        promoIdx,
      );

      // Disconnect last subscriber sub1 -> shell MUST stay alive!
      sub1.close();
      sub1 = undefined;
      await waitUntil(async () => {
        const list = await jsonReq(
          daemon.port,
          password,
          "GET",
          `/api/sessions/${sessionId}/terminals`,
        );
        const term = list.json?.terminals?.find((t: any) => t.id === "t-main");
        return Boolean(term && term.attachments.length === 0 && !term.finished);
      }, "all subscribers detached while shell stays alive");
      assert.equal(
        isPidAlive(shellPid),
        true,
        "shell must remain alive after SSE disconnect",
      );

      // Reconnect sub3, attach (becomes controller again), and DELETE kills the shell.
      sub3 = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );
      const att3 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-main/attach`,
        { subscriberId: sub3.subscriberId, attachmentId: "att-3", cursor: 0 },
      );
      assert.equal(att3.status, 200);
      assert.equal(att3.json.role, "controller");

      const exitIdx = sub3.events.length;
      const del = await jsonReq(
        daemon.port,
        password,
        "DELETE",
        `/api/sessions/${sessionId}/terminals/t-main`,
      );
      assert.equal(del.status, 200);
      await sub3.waitFor(
        (ev) =>
          ev.type === "terminal.exited" && (ev.data as any)?.id === "t-main",
        exitIdx,
      );
      await waitUntil(
        () => !isPidAlive(shellPid),
        "deleted shell process to exit",
      );
    } finally {
      sub1?.close();
      sub2?.close();
      sub3?.close();
      await daemon.close();
    }
  });

  test("rejects observer input (409), observer resize (409), and canonical size mismatch (400/409) with SSE error events", async (t) => {
    const password = "term-ownership-secret";
    const daemon = await startDaemon({
      port: 0,
      password,
      workspace,
      providerOverride: new FakeProvider([]),
    });

    let sub1: SseClient | undefined;
    let sub2: SseClient | undefined;
    try {
      const createdSession = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        { workspace, mode: "yolo", noTools: true },
      );
      const sessionId = createdSession.json.session.id as string;

      sub1 = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );
      sub2 = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );

      const created = await createApprovedTerminal(
        daemon.port,
        password,
        sessionId,
        sub1,
        { id: "t-guard", cols: 100, rows: 30 },
        "trust-session",
      );
      assert.equal(created.status, 201);

      const att1 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-guard/attach`,
        { subscriberId: sub1.subscriberId, attachmentId: "ctrl", cursor: 0 },
      );
      assert.equal(att1.status, 200);
      assert.equal(att1.json.role, "controller");

      const att2 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-guard/attach`,
        { subscriberId: sub2.subscriberId, attachmentId: "obs", cursor: 0 },
      );
      assert.equal(att2.status, 200);
      assert.equal(att2.json.role, "observer");

      await t.test(
        "observer input returns 409 conflict + SSE error",
        async () => {
          const errIdx = sub2!.events.length;
          const obsInput = await jsonReq(
            daemon.port,
            password,
            "POST",
            `/api/sessions/${sessionId}/terminals/t-guard/input`,
            {
              subscriberId: sub2!.subscriberId,
              attachmentId: "obs",
              data: "echo forbidden\n",
            },
          );
          await sub2!.waitFor(
            (ev) => ev.type === "error" && (ev.data as any)?.id === "t-guard",
            errIdx,
          );
          assert.equal(
            obsInput.status,
            409,
            `observer input must return 409 conflict, got ${obsInput.status}: ${obsInput.text}`,
          );
          assert.equal(obsInput.json.error.code, "conflict");
        },
      );

      await t.test(
        "observer resize returns 409 conflict + SSE error",
        async () => {
          const errIdx = sub2!.events.length;
          const obsResize = await jsonReq(
            daemon.port,
            password,
            "POST",
            `/api/sessions/${sessionId}/terminals/t-guard/resize`,
            {
              subscriberId: sub2!.subscriberId,
              attachmentId: "obs",
              cols: 80,
              rows: 24,
            },
          );
          await sub2!.waitFor(
            (ev) => ev.type === "error" && (ev.data as any)?.id === "t-guard",
            errIdx,
          );
          assert.equal(
            obsResize.status,
            409,
            `observer resize must return 409 conflict, got ${obsResize.status}: ${obsResize.text}`,
          );
          assert.equal(obsResize.json.error.code, "conflict");
        },
      );

      await t.test(
        "canonical size mismatch returns 400 or 409 + SSE error",
        async () => {
          const errIdx = sub1!.events.length;
          const badSize = await jsonReq(
            daemon.port,
            password,
            "POST",
            `/api/sessions/${sessionId}/terminals/t-guard/input`,
            {
              subscriberId: sub1!.subscriberId,
              attachmentId: "ctrl",
              data: "echo bad-size\n",
              cols: 80,
              rows: 24,
            },
          );
          await sub1!.waitFor(
            (ev) => ev.type === "error" && (ev.data as any)?.id === "t-guard",
            errIdx,
          );
          assert.ok(
            badSize.status === 400 || badSize.status === 409,
            `canonical size mismatch must return 400/409, got ${badSize.status}: ${badSize.text}`,
          );
          assert.match(
            String(badSize.json?.error?.message ?? ""),
            /canonical terminal size/i,
          );
        },
      );
    } finally {
      sub1?.close();
      sub2?.close();
      await daemon.close();
    }
  });

  test("enforces live terminal cap (4), duplicate id 409, and plan-mode admission after approval", async () => {
    const password = "term-limits-secret";
    const daemon = await startDaemon({
      port: 0,
      password,
      workspace,
      providerOverride: new FakeProvider([]),
    });

    let sse: SseClient | undefined;
    try {
      // Session in PLAN mode: interactive terminals are admitted after approval,
      // and denied with 403 when rejected.
      const created = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        {
          workspace,
          mode: "plan",
          noTools: true,
        },
      );
      assert.equal(created.status, 201);
      const sessionId = created.json.session.id as string;

      sse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );

      // Plan mode: deny -> 403 forbidden + SSE error.
      const denyIdx = sse.events.length;
      const denied = await createApprovedTerminal(
        daemon.port,
        password,
        sessionId,
        sse,
        { id: "plan-denied" },
        "deny",
      );
      assert.equal(denied.status, 403);
      assert.equal(denied.json.error.code, "forbidden");
      await sse.waitFor(
        (ev) => ev.type === "error" && (ev.data as any)?.id === "plan-denied",
        denyIdx,
      );

      // Plan mode: approve -> 201 + trust-session for remaining cap checks.
      const t1 = await createApprovedTerminal(
        daemon.port,
        password,
        sessionId,
        sse,
        { id: "cap-1" },
        "trust-session",
      );
      assert.equal(t1.status, 201);

      // Duplicate id -> 409 conflict + SSE error.
      const dupIdx = sse.events.length;
      const dup = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals`,
        { id: "cap-1" },
      );
      assert.equal(dup.status, 409);
      assert.equal(dup.json.error.code, "conflict");
      await sse.waitFor(
        (ev) => ev.type === "error" && (ev.data as any)?.id === "cap-1",
        dupIdx,
      );

      // Fill live cap to 4 total.
      for (const tid of ["cap-2", "cap-3", "cap-4"]) {
        const res = await jsonReq(
          daemon.port,
          password,
          "POST",
          `/api/sessions/${sessionId}/terminals`,
          { id: tid },
        );
        assert.equal(res.status, 201, `expected 201 for ${tid}`);
      }

      // 5th live terminal exceeds cap of 4 -> 409 conflict + SSE error.
      const capIdx = sse.events.length;
      const fifth = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals`,
        { id: "cap-5" },
      );
      assert.equal(fifth.status, 409);
      assert.equal(fifth.json.error.code, "conflict");
      assert.match(fifth.json.error.message, /at most four/i);
      await sse.waitFor(
        (ev) => ev.type === "error" && (ev.data as any)?.id === "cap-5",
        capIdx,
      );

      // Record PIDs before daemon.close() and verify close() kills all live shells.
      const listed = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${sessionId}/terminals`,
      );
      const pids = (listed.json.terminals as any[])
        .map((t) => t.pid)
        .filter((p): p is number => typeof p === "number" && p > 0);
      assert.equal(pids.length, 4);

      sse.close();
      sse = undefined;
      await daemon.close();

      for (const pid of pids) {
        await waitUntil(
          () => !isPidAlive(pid),
          `shell PID ${pid} to exit after daemon.close()`,
        );
      }
    } finally {
      sse?.close();
      await daemon.close();
    }
  });

  test("daemon close() waits for and kills an in-flight terminal open without leaking listeners (M7 shutdown race)", async () => {
    const password = "term-m7-secret";
    let openRequested = false;
    let resolveOpen!: (proc: TerminalProcess) => void;
    const pendingOpen = new Promise<TerminalProcess>((res) => {
      resolveOpen = res;
    });
    const kills: string[] = [];
    let dataListeners = 0;
    let exitListeners = 0;
    const fakeProc: TerminalProcess = {
      onData() {
        dataListeners += 1;
      },
      onExit() {
        exitListeners += 1;
      },
      write() {},
      resize() {},
      kill() {
        kills.push("kill");
      },
    };

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace,
      openTerminal: () => {
        openRequested = true;
        return pendingOpen;
      },
      providerOverride: new FakeProvider([]),
    });

    let sse: SseClient | undefined;
    try {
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

      // Start terminal creation and approve it so openTerminal() is actively in-flight.
      const createPromise = jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals`,
        { id: "m7-race" },
      ).catch(() => undefined);
      const appEv = await sse.waitFor((ev) => ev.type === "approval.requested");
      await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/approvals/${(appEv.data as any).id}`,
        { decision: "approve" },
      );

      await waitUntil(() => openRequested, "openTerminal to be called");

      // Call daemon.close() while openTerminal is still unresolved.
      const order: string[] = [];
      const closing = daemon.close().then(() => order.push("closed"));
      await new Promise((r) => setTimeout(r, 40));
      assert.deepEqual(
        order,
        [],
        "daemon.close() must wait for the in-flight terminal open",
      );

      // Resolve the in-flight terminal open -> daemon kills it immediately and finishes closing.
      resolveOpen(fakeProc);
      await closing;
      await createPromise;

      assert.deepEqual(kills, ["kill"]);
      assert.deepEqual(order, ["closed"]);
      assert.equal(
        dataListeners,
        0,
        "disposed terminal must not register data listeners",
      );
      assert.equal(
        exitListeners,
        0,
        "disposed terminal must not register exit listeners",
      );
    } finally {
      resolveOpen?.(fakeProc);
      sse?.close();
      await daemon.close();
    }
  });
});
