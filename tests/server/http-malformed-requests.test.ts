import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { createDaemonRequestHandler } from "../../dist/server/http.js";
import {
  DaemonHttpError,
  type DaemonRouteDeps,
  type SessionHostLike,
} from "../../dist/server/interfaces.js";
import {
  MAX_ATTACHMENT_BODY_BYTES,
  MAX_JSON_BODY_BYTES,
  TERMINAL_INPUT_MAX_BYTES,
} from "../../dist/service/protocol.js";
import type { SessionState } from "../../dist/server/protocol.js";

function makeSessionState(id = "s1"): SessionState {
  return {
    id,
    workspace: "/tmp/ws",
    title: "Test",
    provider: "fake",
    model: "fake-model",
    variant: "default",
    mode: "yolo",
    agent: null,
    codeMode: "direct",
    bashOnly: false,
    approvals: { mode: "ask", trusted: false },
    trusted: true,
    running: false,
    turnId: null,
    goal: null,
    pending: { approvals: [], questions: [], extensionUi: [] },
  };
}

async function startMalformedHarness(): Promise<{
  server: Server;
  port: number;
  baseUrl: string;
  lastAttachmentBytes: () => number;
  close: () => Promise<void>;
}> {
  let attachmentBytes = 0;
  const state = makeSessionState("s1");

  const host: SessionHostLike = {
    id: "s1",
    workspace: "/tmp/ws",
    ephemeral: false,
    lastActiveAt: Date.now(),
    running: false,
    hasPendingPrompts: false,
    info: () => state,
    getWithReplay: () => ({ session: state }),
    replay: () => undefined,
    history: () => [],
    tree: () => ({ entries: [], tree: [], leafId: null }),
    input: async () => ({ queued: false, turnId: "t1" }),
    editLastPrompt: async () => state,
    recall: () => ({ text: "hi" }),
    stop: async () => ({ stopped: true }),
    answerApproval: () => {},
    answerQuestion: () => {},
    answerExtensionUi: () => {},
    setModel: async () => state,
    setAgent: async () => state,
    setMode: () => state,
    setVariant: () => state,
    setCodeMode: () => state,
    setBashOnly: () => state,
    goal: async () => ({ session: state }),
    compact: async () => ({ session: state }),
    rewritePrompt: async (d) => ({ text: d }),
    btw: async (q) => ({ text: q }),
    undo: async () => ({ session: state }),
    redo: async () => ({ session: state }),
    navigateTree: async () => state,
    label: async () => state,
    fork: async () => state,
    clone: async () => state,
    rename: async () => state,
    setWorkspace: async () => state,
    resume: async () => ({ session: state, events: [] }),
    attachFile: (body) => {
      attachmentBytes = Buffer.byteLength(body.data, "utf8");
      return {
        id: body.id,
        name: body.name,
        path: `/tmp/${body.name}`,
        size: attachmentBytes,
        mime: body.mime,
      };
    },
    removeAttachment: () => {},
    loadSkill: async () => state,
    runCommand: async () => ({ output: "ok" }),
    diff: async () => ({ text: "" }),
    exportSession: () => ({ content: "", filename: "s1.md" }),
    toolsStatus: () => ({ entries: [], disabledCount: 0 }),
    setToolEnabled: () => ({ entries: [], disabledCount: 0 }),
    subagents: () => [],
    subagentsTranscript: () => undefined,
    stopSubagent: () => {},
    stopSubagents: () => {},
    checkTerminalAccess: async () => {},
    refreshTools: () => {},
    reloadExtensions: async () => {},
    models: async () => [],
    commands: () => ({
      extensionCommands: [],
      promptTemplates: [],
      skills: [],
    }),
    doctor: async () => "ok",
    resumeInterruptedTurn: async () => {},
    dispose: async () => {},
  };

  const deps: DaemonRouteDeps = {
    status: {
      current: () => "ready",
      ready: () => {},
      fail: () => {},
      beginStopping: () => {},
    },
    auth: {
      checkHostAndOrigin: () => ({ ok: true }),
      authorize: () => ({
        credential: "tok",
        pageToken: "tok",
        kind: "bearer",
        isSessionToken: false,
      }),
      issueSessionToken: () => "tok",
      sessionCookieHeader: (_h, tok) => `atom_lite_session=${tok}`,
      addAllowedHost: () => {},
      removeAllowedHost: () => {},
      addCorsOrigin: () => {},
      removeCorsOrigin: () => {},
    },
    pairing: {
      issue: () => ({ code: "c", expires_in: 300 }),
      consume: () => false,
    },
    events: {
      attach: (_req, res) => {
        res.writeHead(200);
        res.end();
        return "sub";
      },
      publish: (type, data, sessionId) => ({
        id: "1",
        type,
        sessionId,
        data,
        timestamp: "2026-01-01T00:00:00.000Z",
      }),
      sendToSubscriber: () => true,
      subscriberCount: () => 0,
      onSubscriberClose: () => () => {},
      closeAll: () => {},
    },
    sessions: {
      list: () => [],
      create: async () => ({ host, created: true }),
      open: async () => host,
      get: (id) => (id === "s1" ? host : undefined),
      getOrOpen: async (id) => {
        if (id !== "s1") {
          throw new DaemonHttpError(404, "not_found", `Unknown session: ${id}`);
        }
        return host;
      },
      allOpen: () => [host],
      delete: async () => true,
      sweepIdle: async () => 0,
      resumeInterruptedTurns: async () => {},
      refreshAllTools: () => {},
      reloadAllExtensions: async () => {},
      disposeAll: async () => {},
    },
    terminals: {
      persistent: false,
      create: async (input) => ({
        id: input.id,
        sessionId: input.sessionId,
        cols: input.cols ?? 80,
        rows: input.rows ?? 24,
        finished: false,
        exitCode: null,
        capped: false,
        outputChars: 0,
        controllerId: null,
        attachments: [],
      }),
      list: async () => [],
      get: async () => undefined,
      write: async () => {},
      resize: async () => {},
      attach: async (_id, input) => ({
        role: "controller",
        cols: 80,
        rows: 24,
        replayFrom: input.cursor,
        capped: false,
      }),
      detach: async () => {},
      takeover: async () => {},
      terminate: async () => {},
      detachSubscriber: async () => {},
      terminateSession: async () => {},
      liveCount: () => 0,
      close: async () => {},
    },
    workspaces: {
      get: () => {
        throw new Error("unused");
      },
      invalidate: () => {},
      allRoots: () => [],
    },
    webSurface: async () => false,
    getServerInfo: () => ({
      version: "1.1.7",
      protocol: 1,
      pid: process.pid,
      status: "ready",
      urls: [],
      workspace: "/tmp/ws",
      capabilities: { persistentTerminals: false, nativePicker: false },
      paths: { state: "/tmp", config: "/tmp", sessions: "/tmp" },
    }),
    defaultWorkspace: () => "/tmp/ws",
    listModels: async () => [],
    listProviders: () => [],
    connectProvider: async (id) => ({
      provider: id,
      model: "m",
      models: [],
      variant: "default",
    }),
    listAgents: () => [],
    listSkills: () => [],
    listCommands: async () => ({
      extensionCommands: [],
      promptTemplates: [],
      skills: [],
    }),
    listMcp: () => [],
    setMcpEnabled: async () => [],
    reconnectMcp: async () => [],
    extensionsReport: async () => ({
      report: "",
      doctor: "",
      doctorJson: "{}",
    }),
    reloadExtensions: async () => {},
    trustWorkspace: async () => {},
    doctor: async () => "ok",
    browseDirectories: () => ({ path: "/tmp", parent: "/", directories: [] }),
    pickWorkspace: async () => null,
    usageBreakdown: () => [],
    runTelemetry: async () => [],
    lspStatus: () => false,
    setLspEnabled: async (enabled) => enabled,
    requestShutdown: () => {},
    preparePtyHandoff: async () => null,
    shutdownPty: async () => {},
  };

  const handler = createDaemonRequestHandler(deps);
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    lastAttachmentBytes: () => attachmentBytes,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function rawHttp(
  port: number,
  requestLine: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; data: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ port, host: "127.0.0.1" });
    let data = "";
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      const match = /^HTTP\/1\.1 (\d{3})/.exec(data);
      resolve({ status: match ? Number(match[1]) : 0, data });
    };
    const timer = setTimeout(finish, 3000);
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      const lines = [
        requestLine,
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        "Connection: close",
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });
    socket.on("data", (chunk: string) => {
      data += chunk;
    });
    socket.on("end", finish);
    socket.on("close", finish);
    socket.on("error", (err) => {
      if (data) {
        finish();
        return;
      }
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function sendChunkedBody(
  port: number,
  path: string,
  chunks: Buffer[],
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "transfer-encoding": "chunked",
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(parts).toString("utf8"),
          });
        });
      },
    );
    // An early 413 response with Connection: close may reset the client write side.
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE" || err.code === "ECONNRESET") return;
      reject(err);
    });
    for (const chunk of chunks) {
      if (req.destroyed) break;
      req.write(chunk);
    }
    if (!req.destroyed) req.end();
  });
}

async function watchForCrashes(run: () => Promise<void>): Promise<unknown[]> {
  const crashes: unknown[] = [];
  const onCrash = (err: unknown): void => {
    crashes.push(err);
  };
  process.on("unhandledRejection", onCrash);
  process.on("uncaughtException", onCrash);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    process.off("unhandledRejection", onCrash);
    process.off("uncaughtException", onCrash);
  }
  return crashes;
}

test("malformed HTTP targets, Host headers, and percent-encoded segments return 400 without crashing", async () => {
  const h = await startMalformedHarness();
  try {
    const crashes = await watchForCrashes(async () => {
      const badTarget = await rawHttp(h.port, "GET http:// HTTP/1.1", {
        Host: "127.0.0.1",
      });
      assert.equal(badTarget.status, 400);

      const badHost = await rawHttp(h.port, "GET /api/info HTTP/1.1", {
        Host: "bad host:99999",
      });
      assert.equal(badHost.status, 400);

      const badEncodedPaths = [
        "GET /auth/connect/% HTTP/1.1",
        "GET /api/sessions/% HTTP/1.1",
        "GET /api/sessions/%E0%A4%A/events HTTP/1.1",
        "POST /api/mcp/%ZZ/reconnect HTTP/1.1",
        "POST /api/tools/%/enabled HTTP/1.1",
        "GET /api/subagents/%/transcript HTTP/1.1",
        "DELETE /api/sessions/s1/terminals/% HTTP/1.1",
        "POST /api/sessions/s1/commands/% HTTP/1.1",
        "POST /api/sessions/s1/approvals/% HTTP/1.1",
      ];
      for (const reqLine of badEncodedPaths) {
        const res = await rawHttp(h.port, reqLine, { Host: "127.0.0.1" });
        assert.equal(res.status, 400, `expected 400 for ${reqLine}`);
        assert.match(res.data, /"code":"invalid_request"/);
      }

      // Server remains healthy afterwards
      const ok = await fetch(`${h.baseUrl}/api/info`);
      assert.equal(ok.status, 200);
    });
    assert.deepEqual(crashes, []);
  } finally {
    await h.close();
  }
});

test("malformed JSON syntax and non-object JSON roots return 400 invalid_request", async () => {
  const h = await startMalformedHarness();
  try {
    const badPayloads = [
      "{",
      '{"text":',
      "not json at all",
      "null",
      "[]",
      "[1,2,3]",
      '"just a string"',
      "42",
      "true",
    ];
    for (const payload of badPayloads) {
      const res = await fetch(`${h.baseUrl}/api/sessions/s1/input`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      });
      assert.equal(res.status, 400, `expected 400 for body ${payload}`);
      const json = (await res.json()) as { error: { code: string } };
      assert.equal(json.error.code, "invalid_request");
    }
  } finally {
    await h.close();
  }
});

test("oversized standard JSON bodies return 413 payload_too_large for both Content-Length and chunked uploads", async () => {
  const h = await startMalformedHarness();
  try {
    // 1. Declared Content-Length > MAX_JSON_BODY_BYTES (1 MiB)
    const oversizePayload = JSON.stringify({
      text: "a".repeat(MAX_JSON_BODY_BYTES + 1024),
    });
    const resDeclared = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: h.port,
            path: "/api/sessions/s1/input",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(oversizePayload)),
            },
          },
          (res) => {
            const parts: Buffer[] = [];
            res.on("data", (c: Buffer) => parts.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(parts).toString("utf8"),
              }),
            );
          },
        );
        req.on("error", (err: NodeJS.ErrnoException) => {
          if (err.code === "EPIPE" || err.code === "ECONNRESET") return;
          reject(err);
        });
        req.end(oversizePayload);
      },
    );
    assert.equal(resDeclared.status, 413);
    assert.equal(JSON.parse(resDeclared.body).error.code, "payload_too_large");

    // 2. Chunked upload (no Content-Length) exceeding MAX_JSON_BODY_BYTES
    const chunk = Buffer.alloc(256 * 1024, "x");
    const resChunked = await sendChunkedBody(h.port, "/api/sessions/s1/input", [
      Buffer.from('{"text":"'),
      chunk,
      chunk,
      chunk,
      chunk,
      chunk, // 1.25 MiB > 1 MiB
      Buffer.from('"}'),
    ]);
    assert.equal(resChunked.status, 413);
    assert.equal(JSON.parse(resChunked.body).error.code, "payload_too_large");

    // 3. Multi-byte UTF-8 body where byte length > 1 MiB even though char length < 1 MiB
    // Each emoji is 4 UTF-8 bytes (2 UTF-16 code units), so 300_000 emojis = 1.2 MB > 1 MiB
    const multiByteBody = JSON.stringify({ text: "🚀".repeat(300_000) });
    assert.ok(multiByteBody.length < MAX_JSON_BODY_BYTES);
    assert.ok(Buffer.byteLength(multiByteBody, "utf8") > MAX_JSON_BODY_BYTES);
    const resUtf8 = await sendChunkedBody(h.port, "/api/sessions/s1/input", [
      Buffer.from(multiByteBody, "utf8"),
    ]);
    assert.equal(resUtf8.status, 413);
    assert.equal(JSON.parse(resUtf8.body).error.code, "payload_too_large");

    // Server still serves healthy requests afterwards
    const ok = await fetch(`${h.baseUrl}/api/info`);
    assert.equal(ok.status, 200);
  } finally {
    await h.close();
  }
});

test("attachments route allows >1 MiB payloads up to MAX_ATTACHMENT_BODY_BYTES (33 MiB) and rejects >limit with 413", async () => {
  const h = await startMalformedHarness();
  try {
    // 2 MiB attachment (well above 1 MiB MAX_JSON_BODY_BYTES, below 33_554_432) -> 200
    const twoMbData = "A".repeat(2 * 1024 * 1024);
    const okUpload = await fetch(`${h.baseUrl}/api/sessions/s1/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "large.bin",
        mime: "application/octet-stream",
        data: twoMbData,
      }),
    });
    assert.equal(okUpload.status, 200);
    const uploaded = (await okUpload.json()) as {
      attachment: { name: string; size: number };
    };
    assert.equal(uploaded.attachment.name, "large.bin");
    assert.equal(uploaded.attachment.size, twoMbData.length);
    assert.equal(h.lastAttachmentBytes(), twoMbData.length);

    // Declared Content-Length > MAX_ATTACHMENT_BODY_BYTES -> 413 immediately
    const overDeclared = await rawHttp(
      h.port,
      "POST /api/sessions/s1/attachments HTTP/1.1",
      {
        Host: "127.0.0.1",
        "Content-Type": "application/json",
        "Content-Length": String(MAX_ATTACHMENT_BODY_BYTES + 1),
      },
    );
    assert.equal(overDeclared.status, 413);
    assert.match(overDeclared.data, /"code":"payload_too_large"/);

    // Chunked streaming body > MAX_ATTACHMENT_BODY_BYTES -> 413
    const oneMb = Buffer.alloc(1024 * 1024, "B");
    const thirtyThreeChunks = [
      Buffer.from(
        '{"name":"huge.bin","mime":"application/octet-stream","data":"',
      ),
      ...Array.from({ length: 33 }, () => oneMb), // 33 MiB > 33_554_432 (32 MiB)
      Buffer.from('"}'),
    ];
    const overChunked = await sendChunkedBody(
      h.port,
      "/api/sessions/s1/attachments",
      thirtyThreeChunks,
    );
    assert.equal(overChunked.status, 413);
    assert.equal(JSON.parse(overChunked.body).error.code, "payload_too_large");
  } finally {
    await h.close();
  }
});

test("invalid field values, enums, terminal bounds, and unmatched routes/methods return proper 400/404/413 errors", async () => {
  const h = await startMalformedHarness();
  try {
    const cases: Array<{
      method: string;
      path: string;
      body?: unknown;
      expectedStatus: number;
      expectedCode: string;
    }> = [
      // Session creation validation
      {
        method: "POST",
        path: "/api/sessions",
        body: { mode: "turbo" },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions",
        body: { tools: [123] },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions",
        body: { timeBudgetSec: -1 },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions",
        body: { extensions: "bad" },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      // Approval/question/rename validation
      {
        method: "PATCH",
        path: "/api/sessions/s1",
        body: { title: "   " },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions/s1/approvals/r1",
        body: { decision: "maybe" },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions/s1/questions/q1",
        body: { answers: ["flat-not-nested"] },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      // Session-controls validation
      {
        method: "POST",
        path: "/api/sessions/s1/mode",
        body: { mode: "invalid" },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions/s1/codemode",
        body: { mode: "invalid" },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions/s1/bash-only",
        body: { enabled: "yes" },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions/s1/goal",
        body: { action: "explode" },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions/s1/export",
        body: { format: "pdf" },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions/s1/agent",
        body: { name: 123 },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      // Catalog validation
      {
        method: "POST",
        path: "/api/workspaces/trust",
        body: { workspace: "/tmp/ws", decision: "unknown" },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/lsp",
        body: { enabled: "true" },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/telemetry",
        body: { args: 42 },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      // Terminal validation & bounds
      {
        method: "POST",
        path: "/api/sessions/s1/terminals",
        body: { id: "t1", cols: 0 },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions/s1/terminals/t1/resize",
        body: {
          subscriberId: "sub",
          attachmentId: "att",
          cols: 80,
          rows: 1001,
        },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions/s1/terminals/t1/attach",
        body: { subscriberId: "sub", attachmentId: "att", cursor: -1 },
        expectedStatus: 400,
        expectedCode: "invalid_request",
      },
      {
        method: "POST",
        path: "/api/sessions/s1/terminals/t1/input",
        body: {
          subscriberId: "sub",
          attachmentId: "att",
          data: "x".repeat(TERMINAL_INPUT_MAX_BYTES + 1),
        },
        expectedStatus: 413,
        expectedCode: "payload_too_large",
      },
      // Unmatched API routes & wrong methods -> 404
      {
        method: "GET",
        path: "/api",
        expectedStatus: 404,
        expectedCode: "not_found",
      },
      {
        method: "POST",
        path: "/api/info",
        expectedStatus: 404,
        expectedCode: "not_found",
      },
      {
        method: "PUT",
        path: "/api/sessions",
        expectedStatus: 404,
        expectedCode: "not_found",
      },
      {
        method: "DELETE",
        path: "/api/models",
        expectedStatus: 404,
        expectedCode: "not_found",
      },
    ];

    for (const tc of cases) {
      const res = await fetch(`${h.baseUrl}${tc.path}`, {
        method: tc.method,
        headers:
          tc.body !== undefined ? { "content-type": "application/json" } : {},
        body: tc.body !== undefined ? JSON.stringify(tc.body) : undefined,
      });
      assert.equal(
        res.status,
        tc.expectedStatus,
        `${tc.method} ${tc.path} expected ${tc.expectedStatus}, got ${res.status}`,
      );
      const json = (await res.json()) as { error: { code: string } };
      assert.equal(
        json.error.code,
        tc.expectedCode,
        `${tc.method} ${tc.path} expected code ${tc.expectedCode}, got ${json.error.code}`,
      );
    }
  } finally {
    await h.close();
  }
});
