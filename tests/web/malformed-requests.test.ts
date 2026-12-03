// Reason: bug C3 (critical bug audit) - malformed request targets, cookie
// escapes and WebSocket payloads used to reach unguarded `new URL`,
// `decodeURIComponent` and dispatch code, rejecting or exiting the process.
// Containment means a 400/401/error reply and a server that keeps serving.

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { WebSocket } from "ws";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import {
  InMemorySession,
  type JsonlSessionStore,
} from "../../dist/sessions/store.js";
import { startWebServer } from "../../dist/web/server.js";

function buildRuntime(workspace = mkdtempSync(join(tmpdir(), "web-ws-"))) {
  let trusted = false;
  const approvals = {
    mode: "ask" as const,
    handler: undefined,
    isTrusted: () => trusted,
    trustSession: () => {
      trusted = true;
    },
    resetTrust: () => {
      trusted = false;
    },
    nonInteractive: false,
  };
  const runtime = new AgentRuntime({
    provider: new FakeProvider([]),
    workspace,
    tools: [],
    mode: "yolo",
    approvals,
  });
  const session = new InMemorySession("s1", workspace, "fake");
  return { runtime, session, approvals, workspace };
}

async function startServer(extras: { store?: JsonlSessionStore } = {}) {
  const built = buildRuntime();
  return startWebServer({
    runtime: built.runtime,
    session: built.session,
    approvals: built.approvals,
    providerName: "fake",
    model: "fake-model",
    store: extras.store,
    workspace: built.workspace,
    port: 0,
    openBrowser: false,
  });
}

interface RawReply {
  data: string;
  closed: boolean;
}

function rawExchange(
  port: number,
  payload: string,
  waitForClose = false,
  timeoutMs = 3000,
): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    const socket = connect({ port, host: "127.0.0.1" });
    let data = "";
    let settled = false;
    const finish = (closed: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ data, closed });
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(payload));
    socket.on("data", (chunk: string) => {
      data += chunk;
      if (!waitForClose && data.includes("\r\n")) finish(false);
    });
    socket.on("close", () => finish(true));
    socket.on("error", (err) => {
      // A reset after the server's reply is still the expected destruction.
      if (data) {
        finish(true);
        return;
      }
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function statusOf(reply: RawReply): number {
  const match = /^HTTP\/1\.1 (\d{3})/.exec(reply.data);
  return match ? Number(match[1]) : 0;
}

function rawHttp(
  port: number,
  requestLine: string,
  headers: Record<string, string> = {},
): Promise<RawReply> {
  const lines = [
    requestLine,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    "",
    "",
  ];
  return rawExchange(port, lines.join("\r\n"));
}

function upgradeRequest(
  port: number,
  target: string,
  headers: Record<string, string> = {},
): Promise<RawReply> {
  const lines = [
    `GET ${target} HTTP/1.1`,
    "Host: 127.0.0.1",
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    "",
    "",
  ];
  return rawExchange(port, lines.join("\r\n"), true);
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Run with process-level crash listeners so a leak is asserted, not fatal. */
async function watchForCrashes(run: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const record = (err: unknown): void => {
    seen.push(err);
  };
  process.on("unhandledRejection", record);
  process.on("uncaughtException", record);
  try {
    await run();
    // Rejections are reported after the microtask queue drains.
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    process.off("unhandledRejection", record);
    process.off("uncaughtException", record);
  }
  return seen;
}

// Reason: bug C3 - `GET http://` made `new URL` throw inside the handler's
// floating async IIFE (unhandledRejection) and a bad cookie escape made
// `decodeURIComponent` throw before auth; both exited the process.
test("malformed HTTP targets and cookies are answered without crashing", async () => {
  const server = await startServer();
  try {
    const crashes = await watchForCrashes(async () => {
      const badTarget = await rawHttp(server.port, "GET http:// HTTP/1.1", {
        Host: "127.0.0.1",
      });
      assert.equal(statusOf(badTarget), 400);

      for (const cookie of ["atom_lite_token=%", "atom_lite_token=%E0%A4%A"]) {
        const badCookie = await rawHttp(server.port, "GET / HTTP/1.1", {
          Host: "127.0.0.1",
          Cookie: cookie,
        });
        assert.equal(statusOf(badCookie), 401);
      }

      const garbage = await rawExchange(server.port, "BOGUS\r\n\r\n", true);
      assert.equal(garbage.closed, true);

      const alive = await fetch(server.url);
      assert.equal(alive.status, 200);
    });
    assert.deepEqual(crashes, []);
  } finally {
    await server.close();
  }
});

// Reason: bug C3 - the upgrade listener was a bare synchronous EventEmitter
// callback: a malformed target or cookie escaped as uncaughtException.
test("malformed WebSocket upgrades are answered and destroyed", async () => {
  const server = await startServer();
  try {
    const crashes = await watchForCrashes(async () => {
      const badTarget = await upgradeRequest(server.port, "http://");
      assert.equal(statusOf(badTarget), 400);
      assert.equal(badTarget.closed, true);

      const badCookie = await upgradeRequest(server.port, "/", {
        Cookie: "atom_lite_token=%",
      });
      assert.equal(statusOf(badCookie), 401);
      assert.equal(badCookie.closed, true);

      const ws = new WebSocket(server.wsUrl);
      ws.on("error", () => {});
      try {
        await once(ws, "open");
      } finally {
        ws.close();
      }
    });
    assert.deepEqual(crashes, []);
  } finally {
    await server.close();
  }
});

// Reason: bug C3 - a synchronous throw inside handleClientMessage escaped the
// EventEmitter listener as uncaughtException; dispatch must be contained and
// reported to that client only.
test("a ws message that throws synchronously becomes an error reply", async () => {
  const throwingStore = {
    create: () => {
      throw new Error("store exploded");
    },
    listSessions: () => [],
    resume: () => undefined,
  } as unknown as JsonlSessionStore;
  const server = await startServer({ store: throwingStore });
  const ws = new WebSocket(server.wsUrl);
  const messages: any[] = [];
  ws.on("error", () => {});
  ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
  try {
    const crashes = await watchForCrashes(async () => {
      await once(ws, "open");
      ws.send(JSON.stringify({ type: "new_session" }));
      await waitUntil(
        () => messages.some((message) => message.type === "error"),
        "the error reply",
      );
      const error = messages.find((message) => message.type === "error");
      assert.match(error.message, /store exploded/);

      ws.send(JSON.stringify({ type: "list_sessions" }));
      await waitUntil(
        () => messages.some((message) => message.type === "sessions"),
        "the sessions reply",
      );

      const other = new WebSocket(server.wsUrl);
      other.on("error", () => {});
      try {
        await once(other, "open");
      } finally {
        other.close();
      }
    });
    assert.deepEqual(crashes, []);
  } finally {
    ws.close();
    await server.close();
  }
});
