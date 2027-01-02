import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { AtomLiteApiError, AtomLiteClient } from "../../dist/client/client.js";
import type { DaemonEvent, SessionState } from "../../dist/server/protocol.js";

interface RecordedRequest {
  method: string;
  path: string;
  search: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

function sampleSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: "sess-1",
    workspace: "/tmp/ws",
    title: "Test session",
    provider: "openai",
    model: "gpt-5",
    variant: "default",
    mode: "yolo",
    agent: null,
    codeMode: "direct",
    bashOnly: false,
    approvals: { mode: "ask", trusted: false },
    trusted: false,
    running: false,
    turnId: null,
    goal: null,
    pending: { approvals: [], questions: [], extensionUi: [] },
    ...overrides,
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  return JSON.parse(text);
}

async function startMockServer(
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    body: unknown,
  ) => void | Promise<void>,
): Promise<{ server: Server; baseUrl: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const isSse = url.pathname === "/api/event";
    const body = isSse ? undefined : await readJson(req);
    await handler(req, res, url, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

describe("AtomLiteClient", () => {
  test("sends Basic auth header when password is set and omits it when unset", async () => {
    const authHeaders: Array<string | undefined> = [];
    const srv = await startMockServer((req, res) => {
      authHeaders.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "1.1.7",
          protocol: 1,
          pid: 123,
          status: "ready",
          urls: [],
          workspace: "/tmp/ws",
          capabilities: { persistentTerminals: true, nativePicker: false },
          paths: { state: "/s", config: "/c", sessions: "/sess" },
        }),
      );
    });

    try {
      const authed = new AtomLiteClient({
        baseUrl: `${srv.baseUrl}///`,
        password: "secret-password",
      });
      assert.equal(authed.baseUrl, srv.baseUrl);
      const info = await authed.info();
      assert.equal(info.version, "1.1.7");

      const unauthed = new AtomLiteClient({ baseUrl: srv.baseUrl });
      await unauthed.info();

      const expected = `Basic ${Buffer.from("atom-lite:secret-password").toString("base64")}`;
      assert.deepEqual(authHeaders, [expected, undefined]);
    } finally {
      await srv.close();
    }
  });

  test("parses JSON API errors (with and without action), non-JSON errors, and server status 503", async () => {
    const srv = await startMockServer((_req, res, url) => {
      if (url.pathname === "/api/sessions") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "service_failed",
              message: "The background service could not start.",
              action: "Run `atom-lite service restart`",
            },
          }),
        );
        return;
      }
      if (url.pathname === "/api/providers") {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { code: "turn_running", message: "turn is active" },
          }),
        );
        return;
      }
      if (url.pathname === "/api/info") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "starting", version: "1.1.7" }));
        return;
      }
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("forbidden\n");
    });

    try {
      const client = new AtomLiteClient({ baseUrl: srv.baseUrl });

      await assert.rejects(
        () => client.listSessions(),
        (err: unknown) => {
          assert.ok(err instanceof AtomLiteApiError);
          assert.equal(err.status, 500);
          assert.equal(err.code, "service_failed");
          assert.equal(err.message, "The background service could not start.");
          assert.equal(err.action, "Run `atom-lite service restart`");
          return true;
        },
      );

      await assert.rejects(
        () => client.providers(),
        (err: unknown) => {
          assert.ok(err instanceof AtomLiteApiError);
          assert.equal(err.status, 409);
          assert.equal(err.code, "turn_running");
          assert.equal(err.message, "turn is active");
          assert.equal(err.action, undefined);
          return true;
        },
      );

      await assert.rejects(
        () => client.info(),
        (err: unknown) => {
          assert.ok(err instanceof AtomLiteApiError);
          assert.equal(err.status, 503);
          assert.equal(err.code, "service_starting");
          return true;
        },
      );

      await assert.rejects(
        () => client.mcp(),
        (err: unknown) => {
          assert.ok(err instanceof AtomLiteApiError);
          assert.equal(err.status, 403);
          assert.equal(err.code, "forbidden");
          assert.equal(err.message, "forbidden");
          return true;
        },
      );
    } finally {
      await srv.close();
    }
  });

  test("honors timeoutMs on info()", async () => {
    const srv = await startMockServer((_req, _res) => {
      // Intentionally never responds to trigger timeout.
    });
    try {
      const client = new AtomLiteClient({ baseUrl: srv.baseUrl });
      await assert.rejects(() => client.info(50));
    } finally {
      await srv.close();
    }
  });

  test("exercises every server, session, control, catalog, and terminal endpoint with exact wire paths and payloads", async () => {
    const seen: RecordedRequest[] = [];
    const sess = sampleSession();

    const srv = await startMockServer((req, res, url, body) => {
      seen.push({
        method: req.method ?? "GET",
        path: url.pathname,
        search: url.search,
        headers: req.headers,
        body,
      });

      const key = `${req.method} ${url.pathname}`;
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      switch (key) {
        // Server
        case "GET /api/info":
          return json(200, {
            version: "1.1.7",
            protocol: 1,
            pid: 42,
            status: "ready",
            urls: [srv.baseUrl],
            workspace: "/tmp/ws",
            capabilities: { persistentTerminals: true, nativePicker: true },
            paths: { state: "/s", config: "/c", sessions: "/sess" },
          });
        case "POST /api/server/pair":
          return json(200, { code: "abc123", expires_in: 300 });
        case "POST /api/server/shutdown":
          return json(202, { stopping: true });
        case "POST /api/server/pty/handoff":
          return json(200, {
            handoff: { instanceId: "i1", ticket: "t1", expiresAt: 99999 },
          });
        case "POST /api/server/pty/shutdown":
          res.writeHead(204);
          res.end();
          return;

        // Sessions
        case "GET /api/sessions":
          return json(200, {
            sessions: [
              { id: "sess-1", workspace: "/tmp/ws", provider: "openai" },
            ],
          });
        case "POST /api/sessions":
          return json(201, { session: sess });
        case "GET /api/sessions/sess-1":
          return json(200, { session: sess });
        case "PATCH /api/sessions/sess-1":
          return json(200, { session: sampleSession({ title: "Renamed" }) });
        case "DELETE /api/sessions/sess-1":
          return json(200, { deleted: true });
        case "GET /api/sessions/sess-1/events":
          return json(200, {
            events: [
              {
                type: "user_message",
                timestamp: "2027-01-01T00:00:00Z",
                sessionId: "sess-1",
                seq: 1,
                id: "e1",
                parentId: null,
                content: "hi",
              },
            ],
          });
        case "GET /api/sessions/sess-1/tree":
          return json(200, { entries: [], tree: [], leafId: "e1" });
        case "POST /api/sessions/sess-1/input":
          return json(200, { queued: false, turnId: "turn-1" });
        case "POST /api/sessions/sess-1/edit-last-prompt":
          return json(200, { session: sess });
        case "POST /api/sessions/sess-1/recall":
          return json(200, { text: "recalled prompt" });
        case "POST /api/sessions/sess-1/stop":
          return json(200, { stopped: true });
        case "POST /api/sessions/sess-1/approvals/req-1":
        case "POST /api/sessions/sess-1/questions/q-1":
        case "POST /api/sessions/sess-1/extension-ui/ui-1":
        case "POST /api/sessions/sess-1/attachments/remove":
        case "POST /api/extensions/reload":
        case "POST /api/workspaces/trust":
        case "POST /api/subagents/sub-1/stop":
        case "POST /api/subagents/stop":
        case "DELETE /api/sessions/sess-1/terminals/term-1":
        case "POST /api/sessions/sess-1/terminals/term-1/input":
        case "POST /api/sessions/sess-1/terminals/term-1/resize":
        case "POST /api/sessions/sess-1/terminals/term-1/detach":
        case "POST /api/sessions/sess-1/terminals/term-1/takeover":
          return json(200, { ok: true });

        // Session controls
        case "POST /api/sessions/sess-1/model":
        case "POST /api/sessions/sess-1/agent":
        case "POST /api/sessions/sess-1/mode":
        case "POST /api/sessions/sess-1/variant":
        case "POST /api/sessions/sess-1/codemode":
        case "POST /api/sessions/sess-1/bash-only":
        case "POST /api/sessions/sess-1/tree/navigate":
        case "POST /api/sessions/sess-1/tree/label":
        case "POST /api/sessions/sess-1/workspace":
        case "POST /api/sessions/sess-1/skill":
          return json(200, { session: sess });
        case "POST /api/sessions/sess-1/fork":
        case "POST /api/sessions/sess-1/clone":
          return json(201, { session: sampleSession({ id: "sess-2" }) });
        case "POST /api/sessions/sess-1/goal":
          return json(200, { session: sess, turnId: "goal-turn" });
        case "POST /api/sessions/sess-1/compact":
          return json(200, { session: sess, summary: "compacted" });
        case "POST /api/sessions/sess-1/rewrite-prompt":
          return json(200, { text: "rewritten" });
        case "POST /api/sessions/sess-1/btw":
          return json(200, { text: "btw answer" });
        case "POST /api/sessions/sess-1/undo":
        case "POST /api/sessions/sess-1/redo":
          return json(200, { session: sess });
        case "POST /api/sessions/sess-1/resume":
          return json(200, { session: sess, events: [] });
        case "POST /api/sessions/sess-1/attachments":
          return json(200, {
            attachment: {
              name: "a.txt",
              path: "/tmp/a.txt",
              size: 5,
              mime: "text/plain",
            },
          });
        case "POST /api/sessions/sess-1/commands/my%20cmd":
          return json(200, { output: "cmd ran" });
        case "POST /api/sessions/sess-1/diff":
          return json(200, { text: "diff --git" });
        case "POST /api/sessions/sess-1/export":
          return json(200, { content: "# md", filename: "session.md" });

        // Catalog, tools, LSP, subagents
        case "GET /api/models":
          return json(200, {
            models: [{ provider: "openai", model: "gpt-5" }],
          });
        case "GET /api/providers":
          return json(200, { providers: [] });
        case "POST /api/providers/connect":
          return json(200, {
            provider: "openai",
            model: "gpt-5",
            models: [],
            variant: "default",
          });
        case "GET /api/agents":
          return json(200, { agents: [] });
        case "GET /api/skills":
          return json(200, { skills: [] });
        case "GET /api/commands":
          return json(200, {
            extensionCommands: [],
            promptTemplates: [],
            skills: [],
          });
        case "GET /api/mcp":
        case "POST /api/mcp/srv%2F1/enabled":
        case "POST /api/mcp/srv%2F1/reconnect":
          return json(200, { servers: [] });
        case "GET /api/extensions":
          return json(200, { report: "r", doctor: "d", doctorJson: "{}" });
        case "GET /api/doctor":
          return json(200, { text: "all ok" });
        case "GET /api/directories":
          return json(200, {
            listing: { path: "/tmp", parent: "/", directories: [] },
          });
        case "POST /api/workspace/pick":
          return json(200, { path: "/tmp/picked" });
        case "GET /api/usage":
          return json(200, {
            breakdown: [{ key: "gpt-5", cost: 1, tokens: 100 }],
          });
        case "POST /api/telemetry":
          return json(200, { lines: ["telemetry: off"] });
        case "GET /api/tools":
        case "POST /api/tools/bash/enabled":
          return json(200, { entries: [], disabledCount: 0 });
        case "GET /api/lsp":
        case "POST /api/lsp":
          return json(200, { enabled: true });
        case "GET /api/subagents":
          return json(200, { subagents: [] });
        case "GET /api/subagents/task-1/transcript":
          return json(200, {
            transcript: { taskId: "task-1", items: [], truncated: false },
          });

        // Terminals
        case "POST /api/sessions/sess-1/terminals":
          return json(201, {
            terminal: {
              id: "term-1",
              cols: 80,
              rows: 24,
              finished: false,
              exitCode: null,
              capped: false,
              outputChars: 0,
              controllerId: null,
              attachments: [],
            },
          });
        case "GET /api/sessions/sess-1/terminals":
          return json(200, { terminals: [] });
        case "POST /api/sessions/sess-1/terminals/term-1/attach":
          return json(200, {
            role: "controller",
            cols: 80,
            rows: 24,
            replayFrom: 0,
            capped: false,
          });
        default:
          return json(404, {
            error: { code: "not_found", message: `Unhandled: ${key}` },
          });
      }
    });

    try {
      const c = new AtomLiteClient({ baseUrl: srv.baseUrl, password: "pw" });

      // Server
      assert.equal((await c.info()).pid, 42);
      assert.equal((await c.pair()).code, "abc123");
      assert.equal((await c.shutdown()).stopping, true);
      assert.equal((await c.preparePtyHandoff())?.ticket, "t1");
      await c.shutdownPty();

      // Sessions
      assert.equal(
        (await c.listSessions({ workspace: "/tmp/ws", query: "foo" })).length,
        1,
      );
      assert.equal(
        (await c.createSession({ workspace: "/tmp/ws" })).id,
        "sess-1",
      );
      assert.equal((await c.getSession("sess-1")).session.id, "sess-1");
      assert.equal(
        (await c.renameSession("sess-1", "Renamed")).title,
        "Renamed",
      );
      assert.equal(await c.deleteSession("sess-1"), true);
      assert.equal((await c.sessionEvents("sess-1")).length, 1);
      assert.equal((await c.sessionTree("sess-1")).leafId, "e1");
      assert.equal(
        (await c.input("sess-1", "hello", { steer: true })).turnId,
        "turn-1",
      );
      assert.equal((await c.editLastPrompt("sess-1", "edited")).id, "sess-1");
      assert.equal(await c.recall("sess-1", "prev"), "recalled prompt");
      assert.equal((await c.stop("sess-1")).stopped, true);
      await c.approval("sess-1", "req-1", "approve", "turn-1");
      await c.question("sess-1", "q-1", { answers: [["yes"]] });
      await c.extensionUi("sess-1", "ui-1", { value: "ok" });

      // Session controls
      await c.setModel("sess-1", "openai", "gpt-5");
      await c.setAgent("sess-1", "reviewer");
      await c.setMode("sess-1", "plan");
      await c.setVariant("sess-1", "high");
      await c.setCodeMode("sess-1", "hybrid");
      await c.setBashOnly("sess-1", true);
      assert.equal(
        (await c.goal("sess-1", { action: "set", statement: "ship" })).turnId,
        "goal-turn",
      );
      assert.equal((await c.compact("sess-1", "tests")).summary, "compacted");
      assert.equal(await c.rewritePrompt("sess-1", "draft"), "rewritten");
      assert.equal(await c.btw("sess-1", "why?"), "btw answer");
      await c.undo("sess-1", { keepFiles: true });
      await c.redo("sess-1");
      await c.navigateTree("sess-1", { entryId: "e1", summarize: true });
      await c.label("sess-1", "e1", "checkpoint");
      assert.equal((await c.fork("sess-1", "e1")).id, "sess-2");
      assert.equal((await c.clone("sess-1")).id, "sess-2");
      await c.setWorkspace("sess-1", "/tmp/ws2");
      assert.equal(
        (await c.resumeSession("sess-1", "sess-0")).session.id,
        "sess-1",
      );
      assert.equal(
        (
          await c.attachFile("sess-1", {
            name: "a.txt",
            mime: "text/plain",
            data: "aGVsbG8=",
          })
        ).name,
        "a.txt",
      );
      await c.removeAttachment("sess-1", "/tmp/a.txt");
      await c.loadSkill("sess-1", "tdd", "extra");
      assert.equal(
        (await c.runCommand("sess-1", "my cmd", "--flag")).output,
        "cmd ran",
      );
      assert.equal(await c.sessionDiff("sess-1", { stat: true }), "diff --git");
      assert.equal(
        (await c.exportSession("sess-1", { format: "md" })).filename,
        "session.md",
      );

      // Catalog, tools, LSP, subagents
      assert.equal(
        (await c.models({ workspace: "/tmp/ws", refresh: true })).length,
        1,
      );
      assert.deepEqual(await c.providers(), []);
      assert.equal(
        (await c.connectProvider("openai", "sk-test")).provider,
        "openai",
      );
      assert.deepEqual(await c.agents("/tmp/ws"), []);
      assert.deepEqual(await c.skills("/tmp/ws"), []);
      assert.deepEqual((await c.commands("/tmp/ws")).skills, []);
      assert.deepEqual(await c.mcp(), []);
      assert.deepEqual(await c.setMcpEnabled("srv/1", false), []);
      assert.deepEqual(await c.reconnectMcp("srv/1"), []);
      assert.equal(
        (await c.extensions({ workspace: "/tmp/ws", format: "json" })).report,
        "r",
      );
      await c.reloadExtensions();
      await c.trustWorkspace("/tmp/ws", "allow");
      assert.equal(await c.doctor("sess-1"), "all ok");
      assert.equal((await c.directories("/tmp")).path, "/tmp");
      assert.equal(await c.pickWorkspace(), "/tmp/picked");
      assert.equal((await c.usage())[0]?.key, "gpt-5");
      assert.deepEqual(await c.telemetry("status"), ["telemetry: off"]);
      assert.equal((await c.tools("sess-1")).disabledCount, 0);
      assert.equal(
        (await c.setToolEnabled("bash", false, "sess-1")).disabledCount,
        0,
      );
      assert.equal(await c.lspStatus(), true);
      assert.equal(await c.setLsp(true), true);
      assert.deepEqual(await c.subagents("sess-1"), []);
      assert.equal(
        (await c.subagentTranscript("task-1", "sess-1")).taskId,
        "task-1",
      );
      await c.stopSubagent("sub-1", "sess-1");
      await c.stopSubagents("sess-1");

      // Terminals
      assert.equal(
        (await c.createTerminal("sess-1", { id: "term-1", cols: 80, rows: 24 }))
          .id,
        "term-1",
      );
      assert.deepEqual(await c.listTerminals("sess-1"), []);
      await c.terminalInput("sess-1", "term-1", {
        subscriberId: "sub-1",
        attachmentId: "att-1",
        data: "ls\n",
      });
      await c.terminalResize("sess-1", "term-1", {
        subscriberId: "sub-1",
        attachmentId: "att-1",
        cols: 120,
        rows: 40,
      });
      assert.equal(
        (
          await c.terminalAttach("sess-1", "term-1", {
            subscriberId: "sub-1",
            attachmentId: "att-1",
            cursor: 0,
          })
        ).role,
        "controller",
      );
      await c.terminalDetach("sess-1", "term-1", {
        subscriberId: "sub-1",
        attachmentId: "att-1",
      });
      await c.terminalTakeover("sess-1", "term-1", {
        subscriberId: "sub-1",
        attachmentId: "att-1",
      });
      await c.terminateTerminal("sess-1", "term-1");

      // Spot-check query strings & bodies
      const listReq = seen.find(
        (r) => r.method === "GET" && r.path === "/api/sessions",
      );
      assert.equal(listReq?.search, "?workspace=%2Ftmp%2Fws&query=foo");

      const modelsReq = seen.find(
        (r) => r.method === "GET" && r.path === "/api/models",
      );
      assert.equal(modelsReq?.search, "?workspace=%2Ftmp%2Fws&refresh=1");

      const inputReq = seen.find(
        (r) => r.path === "/api/sessions/sess-1/input",
      );
      assert.deepEqual(inputReq?.body, { text: "hello", steer: true });

      const approvalReq = seen.find(
        (r) => r.path === "/api/sessions/sess-1/approvals/req-1",
      );
      assert.deepEqual(approvalReq?.body, {
        decision: "approve",
        turnId: "turn-1",
      });
    } finally {
      await srv.close();
    }
  });

  test("events() streams SSE, fires onOpen on every server.connected, reconnects after drop, and stops cleanly on close()", async () => {
    let connections = 0;
    const queries: string[] = [];
    const auths: Array<string | undefined> = [];

    const srv = await startMockServer((req, res, url) => {
      connections += 1;
      queries.push(url.search);
      auths.push(req.headers.authorization);

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });

      const writeEvent = (ev: DaemonEvent) => {
        res.write(`data: ${JSON.stringify(ev)}\n\n`);
      };

      writeEvent({
        id: `conn-${connections}`,
        type: "server.connected",
        data: { subscriberId: `sub-${connections}` },
        timestamp: new Date().toISOString(),
      });

      writeEvent({
        id: `notice-${connections}`,
        type: "notice",
        sessionId: "sess-1",
        data: { sessionId: "sess-1", message: `hello-${connections}` },
        timestamp: new Date().toISOString(),
      });

      if (connections === 1) {
        // Drop first connection to trigger auto-reconnect.
        res.end();
      }
      // Keep second connection open until client closes.
    });

    try {
      const client = new AtomLiteClient({
        baseUrl: srv.baseUrl,
        password: "sse-password",
      });
      const opens: string[] = [];
      const notices: string[] = [];
      const errors: Error[] = [];

      let resolveSecondOpen!: () => void;
      const secondOpen = new Promise<void>((resolve) => {
        resolveSecondOpen = resolve;
      });

      const handle = client.events({
        sessionId: "sess-1",
        types: ["notice", "agent.event"],
        subscriberId: "client-sub",
        reconnectDelayMs: 30,
        onOpen: (payload) => {
          opens.push(payload.subscriberId);
        },
        onEvent: (ev) => {
          if (ev.type === "notice") {
            const msg = (ev.data as { message: string }).message;
            notices.push(msg);
            if (notices.length === 2) {
              resolveSecondOpen();
            }
          }
        },
        onError: (err) => {
          errors.push(err);
        },
      });

      await secondOpen;
      handle.close();
      handle.close(); // idempotent
      await handle.done;

      assert.deepEqual(opens, ["sub-1", "sub-2"]);
      assert.deepEqual(notices, ["hello-1", "hello-2"]);
      assert.deepEqual(errors, []);
      assert.equal(
        queries[0],
        "?sessionId=sess-1&types=notice%2Cagent.event&subscriberId=client-sub",
      );
      assert.equal(
        auths[0],
        `Basic ${Buffer.from("atom-lite:sse-password").toString("base64")}`,
      );
    } finally {
      await srv.close();
    }
  });

  test("events() reports HTTP and malformed JSON errors to onError and recovers on reconnect", async () => {
    let attempts = 0;
    const srv = await startMockServer((_req, res) => {
      attempts += 1;
      if (attempts === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { code: "service_starting", message: "starting up" },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: {not-valid-json\n\n");
      res.write(
        `data: ${JSON.stringify({
          id: "c2",
          type: "server.connected",
          data: { subscriberId: "recovered" },
          timestamp: new Date().toISOString(),
        })}\n\n`,
      );
    });

    try {
      const client = new AtomLiteClient({ baseUrl: srv.baseUrl });
      const errors: Error[] = [];
      let resolveRecovered!: (id: string) => void;
      const recovered = new Promise<string>((resolve) => {
        resolveRecovered = resolve;
      });

      const handle = client.events({
        reconnectDelayMs: 25,
        onOpen: (payload) => resolveRecovered(payload.subscriberId),
        onEvent: () => {},
        onError: (err) => errors.push(err),
      });

      const subId = await recovered;
      handle.close();
      await handle.done;

      assert.equal(subId, "recovered");
      assert.equal(errors.length, 2);
      assert.ok(errors[0] instanceof AtomLiteApiError);
      assert.equal((errors[0] as AtomLiteApiError).code, "service_starting");
    } finally {
      await srv.close();
    }
  });
});
