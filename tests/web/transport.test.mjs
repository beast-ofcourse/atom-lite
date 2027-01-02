import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createDaemonTransport,
  decodeTerminalInputFrame,
  translateSseEvent,
} from "../../web/transport.js";
import {
  downloadUrl,
  fileUrl,
  getWorkspace,
  imageUrl,
  mediaUrl,
  setWorkspace,
} from "../../web/file-urls.js";

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeEventSource.OPEN;
    this.closed = false;
    this.listeners = new Map();
    FakeEventSource.instances.push(this);
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type, payload) {
    const fns = this.listeners.get(type);
    if (!fns) return;
    const event =
      payload === undefined
        ? { type }
        : {
            type,
            data:
              typeof payload === "string" ? payload : JSON.stringify(payload),
          };
    for (const fn of [...fns]) fn(event);
  }

  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
}

function jsonResponse(body, status = 200, statusText = "OK") {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    async text() {
      if (body === undefined) return "";
      return typeof body === "string" ? body : JSON.stringify(body);
    },
    async json() {
      return body;
    },
  };
}

function makeSession(overrides = {}) {
  return {
    id: "sess-1",
    workspace: "/work/demo",
    title: "Demo chat",
    provider: "anthropic",
    model: "claude-sonnet",
    variant: "medium",
    mode: "yolo",
    agent: "builder",
    codeMode: "direct",
    bashOnly: false,
    approvals: { mode: "yolo", trusted: false },
    trusted: false,
    running: false,
    turnId: null,
    goal: null,
    context: { used: 1200, window: 200000 },
    pending: {
      approvals: [],
      questions: [],
      extensionUi: [],
    },
    ...overrides,
  };
}

function createHarness(handlers = {}, transportOptions = {}) {
  FakeEventSource.instances = [];
  const calls = [];
  const messages = [];
  const states = [];

  const defaultSession = makeSession();

  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const parsedUrl = new URL(url, "http://127.0.0.1:7317");
    const body =
      typeof init.body === "string" && init.body.length > 0
        ? JSON.parse(init.body)
        : init.body;
    const record = {
      method,
      url,
      pathname: parsedUrl.pathname,
      searchParams: parsedUrl.searchParams,
      headers: init.headers || {},
      body,
      signal: init.signal,
    };
    calls.push(record);

    const key = `${method} ${parsedUrl.pathname}`;
    if (typeof handlers[key] === "function") {
      return handlers[key](record);
    }
    if (typeof handlers.default === "function") {
      return handlers.default(record);
    }

    switch (key) {
      case "GET /api/info":
        return jsonResponse({
          version: "1.1.7",
          protocol: 1,
          pid: 123,
          status: "ready",
          urls: ["http://127.0.0.1:7317"],
          workspace: "/work/demo",
          capabilities: { persistentTerminals: true, nativePicker: true },
          paths: { state: "/s", config: "/c", sessions: "/ss" },
        });
      case "POST /api/sessions":
        return jsonResponse({
          session: makeSession({
            workspace: body?.workspace || "/work/demo",
          }),
          created: true,
        });
      case "GET /api/sessions/sess-1":
        return jsonResponse({ session: defaultSession });
      case "GET /api/sessions/sess-1/events":
        return jsonResponse({
          events: [{ type: "user", text: "hi" }],
        });
      case "GET /api/models":
        return jsonResponse({
          models: [
            {
              provider: "anthropic",
              model: "claude-sonnet",
              variants: ["default", "medium", "high"],
            },
          ],
        });
      case "GET /api/providers":
        return jsonResponse({
          providers: [
            { id: "anthropic", label: "Anthropic", configured: true },
          ],
        });
      case "GET /api/agents":
        return jsonResponse({
          agents: [
            { name: "builder", description: "Builds", source: "bundled" },
          ],
          active: "builder",
        });
      case "GET /api/skills":
        return jsonResponse({
          skills: [{ name: "review", description: "Code review" }],
        });
      case "GET /api/mcp":
        return jsonResponse({
          servers: [
            {
              name: "fs",
              state: "ready",
              enabled: true,
              toolCount: 2,
              tools: ["a", "b"],
            },
          ],
        });
      case "GET /api/tools":
        return jsonResponse({
          entries: [{ name: "bash", state: "on" }],
          disabledCount: 0,
          noTools: false,
        });
      case "GET /api/subagents":
        return jsonResponse({
          subagents: [{ id: "task-1", status: "running" }],
        });
      case "GET /api/sessions":
        return jsonResponse({
          sessions: [
            {
              id: "sess-1",
              title: "Demo chat",
              updatedAt: "2026-01-01T00:00:00Z",
              messageCount: 1,
            },
          ],
        });
      default:
        return jsonResponse({ ok: true });
    }
  };

  const transport = createDaemonTransport({
    token: "secret-tok",
    onMessage: (msg) => messages.push(msg),
    onConnectionState: (state) => states.push(state),
    fetchImpl,
    EventSourceImpl: FakeEventSource,
    locationSearch: "",
    randomUUID: () => "sub-uuid-1",
    ...transportOptions,
  });

  return { transport, calls, messages, states };
}

function encodeTerminalFrame(id, data, cols, rows) {
  const enc = new TextEncoder();
  const idBytes = enc.encode(id);
  const dataBytes = enc.encode(data);
  const frame = new Uint8Array(7 + idBytes.length + dataBytes.length);
  frame[0] = 1;
  frame[1] = (cols >> 8) & 0xff;
  frame[2] = cols & 0xff;
  frame[3] = (rows >> 8) & 0xff;
  frame[4] = rows & 0xff;
  frame[5] = (idBytes.length >> 8) & 0xff;
  frame[6] = idBytes.length & 0xff;
  frame.set(idBytes, 7);
  frame.set(dataBytes, 7 + idBytes.length);
  return frame;
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("daemon transport clears old subagent threads and ignores stale roster and transcript replies", async () => {
  const oldRoster = deferred();
  const oldTranscript = deferred();
  const { transport, messages, calls } = createHarness({
    "GET /api/sessions/sess-b": () =>
      jsonResponse({
        session: makeSession({ id: "sess-b", workspace: "/work/b" }),
      }),
    "GET /api/sessions/sess-b/events": () => jsonResponse({ events: [] }),
    "GET /api/subagents": (record) => {
      if (record.searchParams.get("sessionId") === "sess-b") {
        return jsonResponse({
          subagents: [{ id: "task-b", status: "running" }],
        });
      }
      if (
        record.searchParams.get("sessionId") === "sess-1" &&
        calls.filter(
          (call) =>
            call.pathname === "/api/subagents" &&
            call.searchParams.get("sessionId") === "sess-1",
        ).length > 1
      ) {
        return oldRoster.promise;
      }
      return jsonResponse({
        subagents: [{ id: "task-a", status: "running" }],
      });
    },
    "GET /api/subagents/task-a/transcript": () => oldTranscript.promise,
  });
  await transport.connect();
  const pendingRoster = transport.send({ type: "list_subagents" });
  const pendingTranscript = transport.send({
    type: "list_subagent_transcript",
    taskId: "task-a",
  });
  await transport.send({ type: "resume_session", id: "sess-b" });

  oldRoster.resolve(
    jsonResponse({ subagents: [{ id: "task-a", status: "running" }] }),
  );
  oldTranscript.resolve(
    jsonResponse({
      transcript: { state: { taskId: "task-a" } },
    }),
  );
  await Promise.all([pendingRoster, pendingTranscript]);
  await flushMicrotasks();

  const rosters = messages.filter((message) => message.type === "subagents");
  assert.deepEqual(rosters.at(-1), {
    type: "subagents",
    sessionId: "sess-b",
    subagents: [{ id: "task-b", status: "running" }],
  });
  assert.equal(
    messages.some(
      (message) =>
        message.type === "subagents_transcript" &&
        message.sessionId !== "sess-b",
    ),
    false,
  );
  transport.close();
});

test("daemon transport ignores delayed stop-subagent rosters after changing sessions", async () => {
  for (const action of ["stop_subagent", "stop_subagents"]) {
    const stopped = deferred();
    const { transport, messages } = createHarness({
      "POST /api/subagents/task-a/stop": () => stopped.promise,
      "POST /api/subagents/stop": () => stopped.promise,
      "GET /api/sessions/sess-b": () =>
        jsonResponse({ session: makeSession({ id: "sess-b" }) }),
      "GET /api/sessions/sess-b/events": () => jsonResponse({ events: [] }),
      "GET /api/subagents": (record) =>
        jsonResponse({
          subagents:
            record.searchParams.get("sessionId") === "sess-b"
              ? [{ id: "task-b", status: "running" }]
              : [{ id: "task-a", status: "running" }],
        }),
    });
    await transport.connect();
    const pending = transport.send({ type: action, id: "task-a" });
    await transport.send({ type: "resume_session", id: "sess-b" });
    const beforeLateReply = messages.length;
    stopped.resolve(
      jsonResponse({ subagents: [{ id: "task-a", status: "completed" }] }),
    );
    await pending;
    await flushMicrotasks();
    assert.deepEqual(
      messages.slice(beforeLateReply).filter((m) => m.type === "subagents"),
      [],
      action,
    );
    const roster = messages.filter((m) => m.type === "subagents").at(-1);
    assert.equal(roster.sessionId, "sess-b");
    assert.equal(roster.subagents[0].id, "task-b");
    transport.close();
  }
});

test("daemon transport ignores a compact response after changing sessions", async () => {
  const compaction = deferred();
  const { transport, messages } = createHarness({
    "POST /api/sessions/sess-1/compact": () => compaction.promise,
    "POST /api/sessions/sess-b/resume": () =>
      jsonResponse({
        session: makeSession({
          id: "sess-b",
          workspace: "/work/b",
          context: { used: 42, window: 100_000 },
        }),
      }),
    "GET /api/sessions/sess-b/events": () => jsonResponse({ events: [] }),
  });
  await transport.connect();
  const pending = transport.send({ type: "compact" });
  await flushMicrotasks();
  await transport.send({ type: "resume_session", id: "sess-b" });
  compaction.resolve(
    jsonResponse({
      status: "success",
      summary: "Old session summary",
      session: makeSession({
        id: "sess-1",
        workspace: "/work/a",
        context: { used: 99_000, window: 1_000_000 },
      }),
    }),
  );
  await pending;
  assert.equal(
    messages.some(
      (message) =>
        message.type === "event" &&
        message.event.type === "context_usage" &&
        message.event.window === 1_000_000,
    ),
    false,
  );
  assert.equal(
    messages.some((message) => message.message === "Context compacted."),
    false,
  );
  transport.close();
});

test("daemon transport reports an explicit compaction failure rather than a no-op", async () => {
  const { transport, messages } = createHarness({
    "POST /api/sessions/sess-1/compact": () =>
      jsonResponse({
        status: "failed",
        error: "Summarizer could not produce a valid summary.",
      }),
  });
  await transport.connect();
  await transport.send({ type: "compact" });
  assert.deepEqual(messages.at(-1), {
    type: "error",
    message: "Summarizer could not produce a valid summary.",
  });
  transport.close();
});

/* ---------------- file-urls.js ---------------- */

test("file-urls preserves backwards compatibility when workspace is unset and appends ?workspace= when set", () => {
  setWorkspace("");
  assert.equal(getWorkspace(), "");
  assert.equal(mediaUrl("a/b.mp4", "tok"), "/media?token=tok&path=a%2Fb.mp4");
  assert.equal(
    downloadUrl("a/b.zip", "tok"),
    "/download?token=tok&path=a%2Fb.zip",
  );
  assert.equal(imageUrl("a/b.png", "tok"), "/image?token=tok&path=a%2Fb.png");
  assert.equal(fileUrl("a/b.txt", "tok"), "/file?token=tok&path=a%2Fb.txt");

  setWorkspace("/repo/my project");
  assert.equal(getWorkspace(), "/repo/my project");
  assert.equal(
    mediaUrl("clip.mp4", "tok"),
    "/media?token=tok&path=clip.mp4&workspace=%2Frepo%2Fmy%20project",
  );
  assert.equal(
    downloadUrl("doc.pdf", "tok"),
    "/download?token=tok&path=doc.pdf&workspace=%2Frepo%2Fmy%20project",
  );
  assert.equal(
    imageUrl("img.png", "tok"),
    "/image?token=tok&path=img.png&workspace=%2Frepo%2Fmy%20project",
  );
  assert.equal(
    fileUrl("src/a.js", "tok"),
    "/file?token=tok&path=src%2Fa.js&workspace=%2Frepo%2Fmy%20project",
  );

  // Explicit workspace overrides module state (including empty string).
  assert.equal(
    fileUrl("src/a.js", "tok", "/other/ws"),
    "/file?token=tok&path=src%2Fa.js&workspace=%2Fother%2Fws",
  );
  assert.equal(
    fileUrl("src/a.js", "tok", ""),
    "/file?token=tok&path=src%2Fa.js",
  );

  setWorkspace(null);
  assert.equal(getWorkspace(), "");
});

/* ---------------- apiFetch ---------------- */

test("apiFetch attaches auth + JSON headers and throws structured errors", async () => {
  const { transport, calls } = createHarness({
    "POST /api/test": () =>
      jsonResponse(
        {
          error: {
            code: "turn_running",
            message: "turn already running",
            action: "wait",
          },
        },
        409,
        "Conflict",
      ),
  });

  await assert.rejects(
    () =>
      transport.apiFetch("/api/test", {
        method: "POST",
        body: { x: 1 },
      }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, "turn_running");
      assert.equal(err.message, "turn already running");
      assert.equal(err.action, "wait");
      return true;
    },
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.Authorization, "Bearer secret-tok");
  assert.equal(calls[0].headers["x-atom-lite-token"], "secret-tok");
  assert.equal(calls[0].headers["Content-Type"], "application/json");
});

/* ---------------- connect() ---------------- */

test("connect() executes full bootstrap sequence, synthesizes hello, replay, catalogs, and pending prompts (ignoring extensionUi)", async () => {
  const sessionWithPending = makeSession({
    id: "sess-open",
    workspace: "/work/open",
    goal: { statement: "Ship daemon", status: "active" },
    pending: {
      approvals: [
        {
          id: "apr-1",
          turnId: "t-9",
          request: {
            command: "rm -rf build",
            cwd: "/work/open",
            timeoutMs: 30000,
            sandboxed: false,
            tool: "bash",
          },
        },
      ],
      questions: [
        {
          id: "q-1",
          turnId: "t-9",
          questions: [{ header: "Env", question: "Target?", options: [] }],
        },
      ],
      extensionUi: [
        {
          id: "ext-1",
          kind: "confirm",
          title: "Ignored in browser",
        },
      ],
    },
  });

  const { transport, calls, messages } = createHarness(
    {
      "GET /api/sessions/sess-open": () =>
        jsonResponse({
          session: sessionWithPending,
          replay: {
            turnId: "t-9",
            prompts: ["continue"],
            events: [{ type: "assistant_delta", text: "working..." }],
            truncated: false,
          },
        }),
      "GET /api/sessions/sess-open/events": () =>
        jsonResponse({
          events: [{ type: "user", text: "start" }],
        }),
    },
    { locationSearch: "?session=sess-open" },
  );

  await transport.connect();

  assert.equal(transport.subscriberId, "sub-uuid-1");
  assert.equal(transport.sessionId, "sess-open");
  assert.equal(transport.workspace, "/work/open");

  // Verify EventSource opened with exact query parameters.
  assert.equal(FakeEventSource.instances.length, 1);
  const esUrl = new URL(FakeEventSource.instances[0].url, "http://127.0.0.1");
  assert.equal(esUrl.pathname, "/api/event");
  assert.equal(esUrl.searchParams.get("token"), "secret-tok");
  assert.equal(esUrl.searchParams.get("sessionId"), "sess-open");
  assert.equal(esUrl.searchParams.get("subscriberId"), "sub-uuid-1");

  // Verify catalog fetches ran with workspace & sessionId.
  const endpoints = calls.map((c) => `${c.method} ${c.pathname}`);
  assert.ok(endpoints.includes("GET /api/info"));
  assert.ok(endpoints.includes("GET /api/sessions/sess-open"));
  assert.ok(endpoints.includes("GET /api/sessions/sess-open/events"));
  assert.ok(endpoints.includes("GET /api/models"));
  assert.ok(endpoints.includes("GET /api/providers"));
  assert.ok(endpoints.includes("GET /api/agents"));
  assert.ok(endpoints.includes("GET /api/skills"));
  assert.ok(endpoints.includes("GET /api/mcp"));
  assert.ok(endpoints.includes("GET /api/tools"));
  assert.ok(endpoints.includes("GET /api/subagents"));
  assert.ok(endpoints.includes("GET /api/sessions"));

  const modelsCall = calls.find((c) => c.pathname === "/api/models");
  assert.equal(modelsCall.searchParams.get("workspace"), "/work/open");
  const toolsCall = calls.find((c) => c.pathname === "/api/tools");
  assert.equal(toolsCall.searchParams.get("sessionId"), "sess-open");
  const subagentsCall = calls.find((c) => c.pathname === "/api/subagents");
  assert.equal(subagentsCall.searchParams.get("sessionId"), "sess-open");

  // Verify synthesized messages.
  const byType = (type) => messages.find((m) => m.type === type);
  const hello = byType("hello");
  assert.deepEqual(hello, {
    type: "hello",
    sessionId: "sess-open",
    provider: "anthropic",
    model: "claude-sonnet",
    workspace: "/work/open",
    models: [
      {
        provider: "anthropic",
        model: "claude-sonnet",
        variants: ["default", "medium", "high"],
      },
    ],
    mode: "yolo",
    variant: "medium",
    effort: "medium",
    agent: "builder",
    agents: [{ name: "builder", description: "Builds", source: "bundled" }],
    readOnly: false,
    nativePicker: true,
    history: [{ type: "user", text: "start" }],
    context: { used: 1200, window: 200000 },
    goal: { statement: "Ship daemon", status: "active" },
    compacting: false,
  });

  assert.deepEqual(byType("replay"), {
    type: "replay",
    turnId: "t-9",
    prompts: ["continue"],
    events: [{ type: "assistant_delta", text: "working..." }],
    truncated: false,
  });

  assert.ok(byType("sessions"));
  assert.ok(byType("skills"));
  assert.ok(byType("mcp"));
  assert.ok(byType("tools"));
  assert.deepEqual(byType("subagents"), {
    type: "subagents",
    sessionId: "sess-open",
    subagents: [{ id: "task-1", status: "running" }],
  });

  assert.deepEqual(byType("approval_request"), {
    type: "approval_request",
    id: "apr-1",
    turnId: "t-9",
    request: {
      command: "rm -rf build",
      cwd: "/work/open",
      timeoutMs: 30000,
      sandboxed: false,
      tool: "bash",
    },
  });
  assert.deepEqual(byType("question_request"), {
    type: "question_request",
    id: "q-1",
    turnId: "t-9",
    questions: [{ header: "Env", question: "Target?", options: [] }],
  });
  assert.equal(
    messages.some((m) => m.id === "ext-1"),
    false,
    "extensionUi must be ignored per ADR 0025",
  );

  transport.close();
});

test("connect() falls back to POST /api/sessions when ?session=<id> returns 404", async () => {
  const { transport, calls, messages } = createHarness(
    {
      "GET /api/sessions/missing-id": () =>
        jsonResponse(
          { error: { code: "not_found", message: "missing" } },
          404,
          "Not Found",
        ),
    },
    { locationSearch: "?session=missing-id" },
  );

  await transport.connect();

  assert.ok(
    calls.some(
      (c) => c.method === "GET" && c.pathname === "/api/sessions/missing-id",
    ),
  );
  assert.ok(
    calls.some((c) => c.method === "POST" && c.pathname === "/api/sessions"),
  );
  assert.equal(messages[0].type, "hello");
  assert.equal(messages[0].sessionId, "sess-1");
  transport.close();
});

/* ---------------- SSE -> browser message translation ---------------- */

test("SSE events translate accurately across all daemon event types (named and enveloped)", async () => {
  const { transport, messages, states } = createHarness();
  await transport.connect();
  messages.length = 0;

  const es = FakeEventSource.instances[0];
  es.dispatch("server.connected", { subscriberId: "sub-uuid-1" });
  states.length = 0;

  // Named SSE events with DaemonEvent envelopes
  es.dispatch("agent.event", {
    id: "e1",
    type: "agent.event",
    sessionId: "sess-1",
    data: {
      sessionId: "sess-1",
      event: { type: "assistant_delta", text: "hi" },
    },
  });
  es.dispatch("turn.started", {
    sessionId: "sess-1",
    turnId: "t-1",
    input: "go",
  });
  es.dispatch("turn.stopping", { sessionId: "sess-1", turnId: "t-1" });
  es.dispatch("turn.completed", {
    sessionId: "sess-1",
    turnId: "t-1",
    outcome: "aborted",
    elapsedMs: 1500,
    outputTokens: 42,
    modelMs: 1100,
    thinkingMs: 300,
    modelCalls: 2,
    promptTokens: 500,
    cachedInputTokens: 250,
  });
  es.dispatch("turn.completed", {
    sessionId: "sess-1",
    turnId: "t-2",
    outcome: "completed",
    elapsedMs: 800,
  });
  es.dispatch("input.accepted", { sessionId: "sess-1", text: "hello" });
  es.dispatch("input.queued", {
    sessionId: "sess-1",
    text: "next",
    steer: true,
  });
  es.dispatch("input.recalled", { sessionId: "sess-1", text: "next" });
  es.dispatch("input.recall_failed", { sessionId: "sess-1", text: "gone" });
  es.dispatch("approval.requested", {
    sessionId: "sess-1",
    id: "a1",
    turnId: "t-1",
    request: {
      command: "ls",
      cwd: "/work/demo",
      timeoutMs: 1000,
      sandboxed: false,
    },
  });
  es.dispatch("approval.resolved", {
    sessionId: "sess-1",
    id: "a1",
    decision: "approve",
  });
  es.dispatch("question.requested", {
    sessionId: "sess-1",
    id: "q1",
    turnId: "t-1",
    questions: [{ question: "Pick?" }],
  });
  es.dispatch("question.resolved", {
    sessionId: "sess-1",
    id: "q1",
    outcome: { status: "answered" },
  });
  es.dispatch("terminal.started", { sessionId: "sess-1", id: "term-1" });
  es.dispatch("terminal.attached", {
    sessionId: "sess-1",
    id: "term-1",
    role: "controller",
    cols: 100,
    rows: 30,
    replayFrom: 0,
    capped: false,
  });
  es.dispatch("terminal.output", {
    sessionId: "sess-1",
    id: "term-1",
    data: "$ ",
    cursor: 2,
  });
  es.dispatch("terminal.replay_complete", {
    sessionId: "sess-1",
    id: "term-1",
  });
  es.dispatch("terminal.resized", {
    sessionId: "sess-1",
    id: "term-1",
    cols: 120,
    rows: 40,
  });
  es.dispatch("terminal.controller_changed", {
    sessionId: "sess-1",
    id: "term-1",
    attachmentId: "att-2",
  });
  es.dispatch("terminal.exited", {
    sessionId: "sess-1",
    id: "term-1",
    code: 0,
  });
  es.dispatch("subagents", {
    sessionId: "sess-1",
    subagents: [{ id: "sa-1", status: "done" }],
  });
  es.dispatch("subagents_transcript", {
    sessionId: "sess-1",
    taskId: "sa-1",
    transcript: { entries: [] },
  });
  es.dispatch("tools", {
    sessionId: "sess-1",
    entries: [{ name: "read", state: "on" }],
    disabledCount: 1,
    noTools: false,
  });
  es.dispatch("notice", { sessionId: "sess-1", message: "Heads up" });
  es.dispatch("error", {
    sessionId: "sess-1",
    id: "term-1",
    message: "pty err",
  });

  // Ignored events: extension UI & events for a different session
  es.dispatch("extension.ui.requested", {
    sessionId: "sess-1",
    id: "ext-9",
    kind: "input",
    title: "Skip me",
  });
  es.dispatch("notice", {
    sessionId: "other-session",
    message: "wrong session",
  });

  // Unnamed message envelope
  es.dispatch("message", {
    id: "e99",
    type: "notice",
    sessionId: "sess-1",
    data: { sessionId: "sess-1", message: "via default message" },
  });

  assert.deepEqual(messages, [
    { type: "event", event: { type: "assistant_delta", text: "hi" } },
    { type: "turn_start", turnId: "t-1" },
    { type: "turn_stopping" },
    {
      type: "turn_end",
      stopped: true,
      elapsedMs: 1500,
      outputTokens: 42,
      modelMs: 1100,
      thinkingMs: 300,
      modelCalls: 2,
      promptTokens: 500,
      cachedInputTokens: 250,
    },
    {
      type: "turn_end",
      stopped: false,
      elapsedMs: 800,
      outputTokens: undefined,
      modelMs: undefined,
      thinkingMs: undefined,
      modelCalls: undefined,
      promptTokens: undefined,
      cachedInputTokens: undefined,
    },
    { type: "user_input", text: "hello" },
    { type: "input_queued", text: "next", steer: true },
    { type: "input_recalled", text: "next" },
    { type: "input_recall_failed", text: "gone" },
    {
      type: "approval_request",
      id: "a1",
      turnId: "t-1",
      request: {
        command: "ls",
        cwd: "/work/demo",
        timeoutMs: 1000,
        sandboxed: false,
      },
    },
    { type: "approval_resolved", id: "a1", decision: "approve" },
    {
      type: "question_request",
      id: "q1",
      turnId: "t-1",
      questions: [{ question: "Pick?" }],
    },
    { type: "question_resolved", id: "q1" },
    { type: "terminal_started", id: "term-1" },
    {
      type: "terminal_attached",
      id: "term-1",
      role: "controller",
      cols: 100,
      rows: 30,
      replayFrom: 0,
      capped: false,
    },
    { type: "terminal_output", id: "term-1", data: "$ ", cursor: 2 },
    { type: "terminal_replay_complete", id: "term-1" },
    { type: "terminal_resized", id: "term-1", cols: 120, rows: 40 },
    {
      type: "terminal_controller_changed",
      id: "term-1",
      attachmentId: "att-2",
    },
    { type: "terminal_exited", id: "term-1", code: 0 },
    {
      type: "subagents",
      subagents: [{ id: "sa-1", status: "done" }],
      sessionId: "sess-1",
    },
    {
      type: "subagents_transcript",
      taskId: "sa-1",
      sessionId: "sess-1",
      transcript: { entries: [] },
    },
    {
      type: "tools",
      entries: [{ name: "read", state: "on" }],
      disabledCount: 1,
      noTools: false,
    },
    { type: "notice", message: "Heads up" },
    { type: "error", message: "pty err", id: "term-1" },
    { type: "notice", message: "via default message" },
  ]);

  assert.equal(translateSseEvent("extension.ui.resolved", { id: "x" }), null);
  assert.deepEqual(
    states,
    [],
    "named SSE error events must not trigger disconnected/reconnecting state",
  );
  transport.close();
});

/* ---------------- send(message) -> HTTP mappings ---------------- */

test("send(message) maps all core, session, model, runtime, prompt, btw, goal, catalog, and attachment actions", async () => {
  let recallStatus = 200;
  let editStatus = 200;
  let rewriteFail = false;
  let btwFail = false;
  let pickResult = { path: "/work/picked" };
  let sessionSeq = 1;

  const { transport, calls, messages } = createHarness({
    "POST /api/sessions": (req) => {
      const id = `sess-${sessionSeq++}`;
      return jsonResponse({
        session: makeSession({
          id,
          workspace: req.body?.workspace || "/work/demo",
        }),
      });
    },
    "GET /api/sessions/sess-other": () =>
      jsonResponse({
        session: makeSession({
          id: "sess-other",
          workspace: "/work/other",
          running: true,
        }),
        replay: {
          turnId: "t-77",
          prompts: ["resume me"],
          events: [],
          truncated: true,
        },
      }),
    "GET /api/sessions/sess-other/events": () =>
      jsonResponse({ events: [{ type: "user", text: "old" }] }),
    "POST /api/sessions/sess-1/recall": () =>
      recallStatus === 404
        ? jsonResponse({ error: { code: "not_found", message: "none" } }, 404)
        : jsonResponse({ text: "recalled text" }),
    "POST /api/sessions/sess-1/edit-last-prompt": () =>
      editStatus !== 200
        ? jsonResponse(
            { error: { code: "turn_running", message: "cannot edit now" } },
            editStatus,
          )
        : jsonResponse({ session: makeSession() }),
    "POST /api/sessions/sess-1/export": (req) =>
      jsonResponse({
        filename: `atom-lite-sess-1.${req.body.format}`,
        content: "# Export",
      }),
    "POST /api/sessions/sess-1/model": (req) =>
      jsonResponse({
        session: makeSession({
          provider: req.body.provider,
          model: req.body.model,
        }),
        models: [{ provider: req.body.provider, model: req.body.model }],
      }),
    "POST /api/sessions/sess-1/agent": (req) =>
      jsonResponse({
        session: makeSession({ agent: req.body.name }),
      }),
    "POST /api/workspace/pick": () => jsonResponse(pickResult),
    "GET /api/directories": (req) =>
      jsonResponse({
        path: req.searchParams.get("path") || "/work",
        parent: "/",
        directories: [{ name: "sub", path: "/work/sub" }],
      }),
    "POST /api/sessions/sess-1/variant": (req) =>
      jsonResponse({
        session: makeSession({ mode: "yolo", variant: req.body.variant }),
      }),
    "POST /api/sessions/sess-1/mode": (req) =>
      jsonResponse({
        session: makeSession({ mode: req.body.mode, variant: "medium" }),
      }),
    "POST /api/sessions/sess-1/rewrite-prompt": (req) =>
      rewriteFail
        ? jsonResponse(
            {
              error: { code: "prompt_rewrite_failed", message: "rewrite boom" },
            },
            500,
          )
        : jsonResponse({ text: `${req.body.draft} (polished)` }),
    "POST /api/sessions/sess-1/btw": (req) =>
      btwFail
        ? jsonResponse(
            { error: { code: "internal_error", message: "btw boom" } },
            500,
          )
        : jsonResponse({ text: `Answer to ${req.body.question}` }),
    "POST /api/sessions/sess-1/goal": (req) =>
      jsonResponse({
        session: makeSession({
          goal: {
            statement: req.body.statement || "Goal",
            status: req.body.action === "pause" ? "paused" : "active",
            criteria: req.body.criteria || [],
            constraints: req.body.constraints || "",
          },
        }),
      }),
    "POST /api/providers/connect": (req) =>
      jsonResponse({
        provider: req.body.id,
        model: "gpt-5",
        variant: "medium",
        models: [{ provider: req.body.id, model: "gpt-5" }],
      }),
    "POST /api/sessions/sess-1/attachments": (req) =>
      jsonResponse({
        id: req.body.id,
        name: req.body.name,
        path: `/tmp/${req.body.name}`,
        size: 12,
        mime: req.body.mime,
      }),
    "POST /api/mcp/fs/enabled": (req) =>
      jsonResponse({
        servers: [
          {
            name: "fs",
            state: req.body.enabled ? "ready" : "disabled",
            enabled: req.body.enabled,
            toolCount: 2,
            tools: [],
          },
        ],
      }),
    "POST /api/tools/bash/enabled": (req) =>
      jsonResponse({
        entries: [{ name: "bash", state: req.body.enabled ? "on" : "off" }],
        disabledCount: req.body.enabled ? 0 : 1,
        noTools: false,
      }),
    "GET /api/subagents/task-1/transcript": () =>
      jsonResponse({
        taskId: "task-1",
        transcript: {
          taskId: "task-1",
          entries: [{ type: "assistant", text: "done" }],
        },
      }),
  });

  await transport.connect();
  calls.length = 0;
  messages.length = 0;

  // input & steer & stop
  await transport.send({ type: "input", text: "hello", steer: true });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/input");
  assert.deepEqual(calls.at(-1).body, { text: "hello", steer: true });

  await transport.send({ type: "stop" });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/stop");

  // recall_input (200 & 404)
  await transport.send({ type: "recall_input", text: "queued" });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/recall");
  assert.deepEqual(messages.at(-1), {
    type: "input_recalled",
    text: "recalled text",
  });

  recallStatus = 404;
  await transport.send({ type: "recall_input", text: "queued" });
  assert.deepEqual(messages.at(-1), {
    type: "input_recall_failed",
    text: "queued",
  });

  // edit_last_prompt (200, 400, 409)
  await transport.send({ type: "edit_last_prompt", text: "better prompt" });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/edit-last-prompt");
  assert.deepEqual(calls.at(-1).body, { text: "better prompt" });

  editStatus = 409;
  await transport.send({ type: "edit_last_prompt", text: "retry" });
  assert.deepEqual(messages.at(-1), {
    type: "error",
    message: "cannot edit now",
  });

  editStatus = 400;
  await transport.send({ type: "edit_last_prompt", text: "" });
  assert.deepEqual(messages.at(-1), {
    type: "error",
    message: "cannot edit now",
  });

  // approval & question_response & question_dismiss
  await transport.send({
    type: "approval",
    id: "apr-1",
    turnId: 3,
    decision: "approve",
  });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/approvals/apr-1");
  assert.deepEqual(calls.at(-1).body, { decision: "approve", turnId: 3 });

  await transport.send({
    type: "question_response",
    id: "q-1",
    answers: [["yes"]],
  });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/questions/q-1");
  assert.deepEqual(calls.at(-1).body, { answers: [["yes"]] });

  await transport.send({ type: "question_dismiss", id: "q-1" });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/questions/q-1");
  assert.deepEqual(calls.at(-1).body, { dismiss: true });

  // export_session -> emits "export" (matching app.js handler!)
  await transport.send({ type: "export_session", format: "html" });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/export");
  assert.deepEqual(messages.at(-1), {
    type: "export",
    format: "html",
    filename: "atom-lite-sess-1.html",
    content: "# Export",
  });

  // switch_model, list_agents, switch_agent
  await transport.send({
    type: "switch_model",
    provider: "openai",
    model: "gpt-5",
  });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/model");
  assert.deepEqual(messages.at(-1), {
    type: "model_changed",
    provider: "openai",
    model: "gpt-5",
    models: [{ provider: "openai", model: "gpt-5" }],
  });

  await transport.send({ type: "list_agents" });
  assert.equal(calls.at(-1).pathname, "/api/agents");
  assert.equal(messages.at(-1).type, "agents");

  await transport.send({ type: "switch_agent", name: "reviewer" });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/agent");
  assert.equal(messages.at(-1).type, "agent_changed");
  assert.equal(messages.at(-1).agent, "reviewer");

  // set_variant, set_effort ("off" -> "none"), set_mode
  await transport.send({ type: "set_variant", variant: "high" });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/variant");
  assert.deepEqual(messages.at(-1), {
    type: "runtime_state",
    mode: "yolo",
    variant: "high",
    effort: "high",
  });

  await transport.send({ type: "set_effort", effort: "off" });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/variant");
  assert.deepEqual(calls.at(-1).body, { variant: "none" });
  assert.deepEqual(messages.at(-1), {
    type: "runtime_state",
    mode: "yolo",
    variant: "none",
    effort: "none",
  });

  await transport.send({ type: "set_mode", mode: "plan" });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/mode");
  assert.deepEqual(messages.at(-1), {
    type: "runtime_state",
    mode: "plan",
    variant: "medium",
    effort: "medium",
  });

  // rewrite_prompt (ok & fail)
  await transport.send({ type: "rewrite_prompt", draft: "fix bug" });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/rewrite-prompt");
  assert.deepEqual(messages.at(-1), {
    type: "prompt_rewritten",
    draft: "fix bug",
    text: "fix bug (polished)",
  });

  rewriteFail = true;
  await transport.send({ type: "rewrite_prompt", draft: "fix bug" });
  assert.deepEqual(messages.at(-1), {
    type: "prompt_rewrite_failed",
    draft: "fix bug",
    message: "rewrite boom",
  });

  // btw (ok & fail) -> emits "btw_answer" / "btw_error" (matching app.js!)
  await transport.send({ type: "btw", id: "btw-1", question: "why?" });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/btw");
  assert.deepEqual(messages.at(-1), {
    type: "btw_answer",
    id: "btw-1",
    question: "why?",
    answer: "Answer to why?",
  });

  btwFail = true;
  await transport.send({ type: "btw", id: "btw-2", question: "huh?" });
  assert.deepEqual(messages.at(-1), {
    type: "btw_error",
    id: "btw-2",
    question: "huh?",
    message: "btw boom",
  });

  // goals
  await transport.send({ type: "set_goal", statement: "Finish tests" });
  assert.deepEqual(calls.at(-1).body, {
    action: "set",
    statement: "Finish tests",
  });
  assert.equal(messages.at(-1).type, "goal_state");
  assert.equal(messages.at(-1).goal.statement, "Finish tests");

  await transport.send({ type: "set_goal_criteria", criteria: ["a", "b"] });
  assert.deepEqual(calls.at(-1).body, {
    action: "criteria",
    criteria: ["a", "b"],
  });

  await transport.send({
    type: "set_goal_constraints",
    constraints: "no deps",
  });
  assert.deepEqual(calls.at(-1).body, {
    action: "constraints",
    constraints: "no deps",
  });

  await transport.send({
    type: "goal_action",
    action: "complete",
    force: true,
  });
  assert.deepEqual(calls.at(-1).body, { action: "complete", force: true });
  assert.equal(messages.at(-1).type, "goal_state");

  // catalogs & providers & attachments & skills & mcp & tools & subagents
  await transport.send({ type: "refresh_models" });
  assert.equal(calls.at(-1).pathname, "/api/models");
  assert.equal(calls.at(-1).searchParams.get("refresh"), "1");
  assert.equal(messages.at(-1).type, "models");

  await transport.send({ type: "list_providers" });
  assert.equal(calls.at(-1).pathname, "/api/providers");
  assert.equal(messages.at(-1).type, "providers");

  messages.length = 0;
  await transport.send({
    type: "connect_provider",
    id: "openai",
    apiKey: "sk-1",
  });
  assert.equal(calls.at(-1).pathname, "/api/providers/connect");
  assert.deepEqual(
    messages.map((m) => m.type),
    ["model_changed", "models"],
  );

  await transport.send({
    type: "attach_file",
    id: "up-1",
    name: "a.txt",
    mime: "text/plain",
    data: "aGk=",
  });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/attachments");
  assert.deepEqual(messages.at(-1), {
    type: "attachment",
    id: "up-1",
    name: "a.txt",
    path: "/tmp/a.txt",
    size: 12,
    mime: "text/plain",
  });

  await transport.send({ type: "remove_attachment", path: "/tmp/a.txt" });
  assert.equal(
    calls.at(-1).pathname,
    "/api/sessions/sess-1/attachments/remove",
  );
  assert.deepEqual(messages.at(-1), {
    type: "attachment_removed",
    path: "/tmp/a.txt",
  });

  await transport.send({ type: "list_skills" });
  assert.equal(calls.at(-1).pathname, "/api/skills");
  assert.equal(messages.at(-1).type, "skills");

  await transport.send({ type: "list_mcp" });
  assert.equal(calls.at(-1).pathname, "/api/mcp");
  assert.equal(messages.at(-1).type, "mcp");

  await transport.send({ type: "set_mcp_enabled", name: "fs", enabled: false });
  assert.equal(calls.at(-1).pathname, "/api/mcp/fs/enabled");
  assert.deepEqual(calls.at(-1).body, { enabled: false });
  assert.equal(messages.at(-1).type, "mcp");

  await transport.send({ type: "list_tools" });
  assert.equal(calls.at(-1).pathname, "/api/tools");
  assert.equal(calls.at(-1).searchParams.get("sessionId"), "sess-1");
  assert.equal(messages.at(-1).type, "tools");

  await transport.send({
    type: "set_tool_enabled",
    name: "bash",
    enabled: false,
  });
  assert.equal(calls.at(-1).pathname, "/api/tools/bash/enabled");
  assert.equal(calls.at(-1).body.enabled, false);
  assert.equal(calls.at(-1).body.sessionId, "sess-1");
  assert.equal(messages.at(-1).type, "tools");
  assert.equal(messages.at(-1).disabledCount, 1);

  await transport.send({ type: "list_subagents" });
  assert.equal(calls.at(-1).pathname, "/api/subagents");
  assert.equal(calls.at(-1).searchParams.get("sessionId"), "sess-1");
  assert.equal(messages.at(-1).type, "subagents");

  await transport.send({ type: "list_subagent_transcript", taskId: "task-1" });
  assert.equal(calls.at(-1).pathname, "/api/subagents/task-1/transcript");
  assert.equal(calls.at(-1).searchParams.get("sessionId"), "sess-1");
  assert.equal(messages.at(-1).type, "subagents_transcript");
  assert.equal(messages.at(-1).taskId, "task-1");

  await transport.send({ type: "stop_subagent", id: "task-1" });
  assert.equal(calls.at(-1).pathname, "/api/subagents/task-1/stop");
  assert.equal(calls.at(-1).searchParams.get("sessionId"), "sess-1");

  await transport.send({ type: "stop_subagents" });
  assert.equal(calls.at(-1).pathname, "/api/subagents/stop");
  assert.equal(calls.at(-1).searchParams.get("sessionId"), "sess-1");

  // browse_directory, pick_workspace (picked & cancelled), switch_workspace
  await transport.send({ type: "browse_directory", path: "/work" });
  assert.equal(calls.at(-1).pathname, "/api/directories");
  assert.equal(calls.at(-1).searchParams.get("path"), "/work");
  assert.equal(messages.at(-1).type, "directory");

  messages.length = 0;
  await transport.send({ type: "pick_workspace" });
  assert.deepEqual(
    messages.map((m) => m.type),
    ["workspace_changed", "session_changed"],
  );
  assert.equal(transport.workspace, "/work/picked");

  pickResult = { path: null };
  await transport.send({ type: "pick_workspace" });
  assert.deepEqual(messages.at(-1), { type: "workspace_pick_cancelled" });

  messages.length = 0;
  await transport.send({ type: "switch_workspace", path: "/work/switched" });
  assert.equal(transport.workspace, "/work/switched");
  assert.deepEqual(
    messages.map((m) => m.type),
    ["workspace_changed", "session_changed"],
  );

  // new_session, resume_session, rename_session, delete_session
  messages.length = 0;
  await transport.send({ type: "new_session" });
  assert.deepEqual(
    messages.map((m) => m.type),
    ["session_changed", "workspace_changed", "subagents"],
  );

  messages.length = 0;
  await transport.send({ type: "resume_session", id: "sess-other" });
  assert.equal(transport.sessionId, "sess-other");
  assert.equal(transport.workspace, "/work/other");
  assert.deepEqual(
    messages.map((m) => m.type),
    ["session_changed", "replay", "subagents"],
  );
  assert.ok(
    FakeEventSource.instances.at(-1).url.includes("sessionId=sess-other"),
  );

  messages.length = 0;
  await transport.send({
    type: "rename_session",
    id: "sess-other",
    title: "Renamed",
  });
  assert.equal(calls.at(-2).method, "PATCH");
  assert.equal(calls.at(-2).pathname, "/api/sessions/sess-other");
  assert.deepEqual(calls.at(-2).body, { title: "Renamed" });
  assert.equal(calls.at(-1).pathname, "/api/sessions");
  assert.equal(messages.at(-1).type, "sessions");

  // Delete current session -> creates replacement session + emits session_changed + refreshes sessions
  messages.length = 0;
  const deletingCurrent = transport.sessionId;
  await transport.send({ type: "delete_session", id: deletingCurrent });
  assert.ok(
    calls.some(
      (c) =>
        c.method === "DELETE" &&
        c.pathname === `/api/sessions/${deletingCurrent}`,
    ),
  );
  assert.notEqual(transport.sessionId, deletingCurrent);
  assert.deepEqual(
    messages.map((m) => m.type),
    ["session_changed", "sessions"],
  );

  transport.close();
});

test("cancel_btw aborts in-flight btw request without emitting btw_error", async () => {
  let seenSignal = null;
  let rejectFetch = null;
  const { transport, messages } = createHarness({
    "POST /api/sessions/sess-1/btw": (req) => {
      seenSignal = req.signal;
      return new Promise((_, reject) => {
        rejectFetch = reject;
        req.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    },
  });

  await transport.connect();
  messages.length = 0;

  const pending = transport.send({
    type: "btw",
    id: "btw-cancel",
    question: "slow?",
  });
  await flushMicrotasks();
  await transport.send({ type: "cancel_btw", id: "btw-cancel" });
  await pending;

  assert.equal(seenSignal?.aborted, true);
  assert.equal(typeof rejectFetch, "function");
  assert.deepEqual(messages, []);
  transport.close();
});

/* ---------------- Terminals & sendBinary ---------------- */

test("terminal HTTP messages track attachmentId and include subscriberId", async () => {
  const { transport, calls, messages } = createHarness({
    "POST /api/sessions/sess-1/terminals/t-bad/attach": () =>
      jsonResponse(
        { error: { code: "not_found", message: "unknown terminal session" } },
        404,
      ),
  });

  await transport.connect();
  calls.length = 0;
  messages.length = 0;

  await transport.send({
    type: "terminal_open",
    id: "shell-1",
    cols: 80,
    rows: 24,
  });
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/terminals");
  assert.deepEqual(calls.at(-1).body, { id: "shell-1", cols: 80, rows: 24 });

  await transport.send({
    type: "terminal_attach",
    id: "shell-1",
    attachmentId: "att-1",
    cursor: 5,
  });
  assert.equal(
    calls.at(-1).pathname,
    "/api/sessions/sess-1/terminals/shell-1/attach",
  );
  assert.deepEqual(calls.at(-1).body, {
    subscriberId: "sub-uuid-1",
    attachmentId: "att-1",
    cursor: 5,
  });

  await transport.send({ type: "terminal_input", id: "shell-1", data: "ls\n" });
  assert.equal(
    calls.at(-1).pathname,
    "/api/sessions/sess-1/terminals/shell-1/input",
  );
  assert.deepEqual(calls.at(-1).body, {
    subscriberId: "sub-uuid-1",
    attachmentId: "att-1",
    data: "ls\n",
  });

  await transport.send({
    type: "terminal_resize",
    id: "shell-1",
    cols: 120,
    rows: 40,
  });
  assert.equal(
    calls.at(-1).pathname,
    "/api/sessions/sess-1/terminals/shell-1/resize",
  );
  assert.deepEqual(calls.at(-1).body, {
    subscriberId: "sub-uuid-1",
    attachmentId: "att-1",
    cols: 120,
    rows: 40,
  });

  await transport.send({
    type: "terminal_takeover",
    id: "shell-1",
    attachmentId: "att-2",
  });
  assert.equal(
    calls.at(-1).pathname,
    "/api/sessions/sess-1/terminals/shell-1/takeover",
  );
  assert.deepEqual(calls.at(-1).body, {
    subscriberId: "sub-uuid-1",
    attachmentId: "att-2",
  });

  // Subsequent resize uses updated attachmentId "att-2".
  await transport.send({
    type: "terminal_resize",
    id: "shell-1",
    cols: 100,
    rows: 30,
  });
  assert.equal(calls.at(-1).body.attachmentId, "att-2");

  await transport.send({
    type: "terminal_detach",
    id: "shell-1",
    attachmentId: "att-2",
  });
  assert.equal(
    calls.at(-1).pathname,
    "/api/sessions/sess-1/terminals/shell-1/detach",
  );
  assert.deepEqual(calls.at(-1).body, {
    subscriberId: "sub-uuid-1",
    attachmentId: "att-2",
  });

  await transport.send({ type: "terminal_close", id: "shell-1" });
  assert.equal(calls.at(-1).method, "DELETE");
  assert.equal(calls.at(-1).pathname, "/api/sessions/sess-1/terminals/shell-1");

  // Terminal errors carry `id` so createTerminalConnection routes them.
  await transport.send({
    type: "terminal_attach",
    id: "t-bad",
    attachmentId: "att-9",
    cursor: 0,
  });
  assert.deepEqual(messages.at(-1), {
    type: "error",
    id: "t-bad",
    message: "unknown terminal session",
  });

  transport.close();
});

test("sendBinary decodes binary terminal frame into JSON POST with subscriberId, attachmentId, cols, rows, and UTF-8 data", async () => {
  const { transport, calls } = createHarness();
  await transport.connect();
  await transport.send({
    type: "terminal_attach",
    id: "term-utf8",
    attachmentId: "att-bin",
    cursor: 0,
  });
  calls.length = 0;

  const frame = encodeTerminalFrame("term-utf8", "echo héllo\r", 300, 90);
  await transport.sendBinary(frame);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(
    calls[0].pathname,
    "/api/sessions/sess-1/terminals/term-utf8/input",
  );
  assert.deepEqual(calls[0].body, {
    subscriberId: "sub-uuid-1",
    attachmentId: "att-bin",
    data: "echo héllo\r",
    cols: 300,
    rows: 90,
  });

  // Also works with ArrayBuffer and non-zero byteOffset views.
  const padded = new Uint8Array(frame.length + 4);
  padded.set(frame, 2);
  const slicedView = new Uint8Array(padded.buffer, 2, frame.length);
  await transport.sendBinary(slicedView);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.data, "echo héllo\r");

  await transport.sendBinary(frame.buffer);
  assert.equal(calls.length, 3);

  // Malformed frames are safely ignored.
  assert.equal(
    decodeTerminalInputFrame(new Uint8Array([2, 0, 80, 0, 24, 0, 1, 97])),
    null,
  );
  assert.equal(decodeTerminalInputFrame(new Uint8Array([1, 0, 80])), null);
  await transport.sendBinary(new Uint8Array([0, 0, 0]));
  assert.equal(calls.length, 3);

  transport.close();
});

/* ---------------- Reconnect resync ---------------- */

test("reconnect resyncs session, replay, and pending approvals/questions on second server.connected", async () => {
  let getCount = 0;
  const { transport, calls, messages, states } = createHarness({
    "GET /api/sessions/sess-1": () => {
      getCount += 1;
      return jsonResponse({
        session: makeSession({
          id: "sess-1",
          compacting: true,
          running: true,
          pending: {
            approvals: [
              {
                id: "apr-reconnect",
                turnId: "t-20",
                request: {
                  command: "git status",
                  cwd: "/work/demo",
                  timeoutMs: 10000,
                  sandboxed: false,
                },
              },
            ],
            questions: [
              {
                id: "q-reconnect",
                turnId: "t-20",
                questions: [{ question: "Continue?" }],
              },
            ],
            extensionUi: [{ id: "ext-ignore", kind: "confirm", title: "No" }],
          },
        }),
        replay: {
          turnId: "t-20",
          prompts: ["check status"],
          events: [{ type: "assistant_delta", text: "checking..." }],
          truncated: false,
        },
      });
    },
    "GET /api/sessions/sess-1/events": () =>
      jsonResponse({
        events: [
          { type: "user", text: "hi" },
          { type: "assistant", text: "hello" },
        ],
      }),
  });

  await transport.connect();
  calls.length = 0;
  messages.length = 0;

  const es = FakeEventSource.instances[0];
  // First server.connected on initial stream does NOT trigger duplicate resync.
  es.dispatch("server.connected", { subscriberId: "sub-uuid-1" });
  await flushMicrotasks();
  assert.equal(getCount, 0);
  assert.equal(calls.length, 0);
  assert.equal(states.at(-1), "connected");

  // Transient SSE drop sets reconnecting state.
  es.readyState = FakeEventSource.CONNECTING;
  es.dispatch("error");
  assert.equal(states.at(-1), "reconnecting");

  // Second server.connected after reconnect triggers full resync.
  es.readyState = FakeEventSource.OPEN;
  es.dispatch("server.connected", { subscriberId: "sub-uuid-1" });
  await flushMicrotasks(10);

  assert.equal(states.at(-1), "connected");
  assert.equal(getCount, 1);
  assert.ok(
    calls.some(
      (c) => c.method === "GET" && c.pathname === "/api/sessions/sess-1",
    ),
  );
  assert.ok(
    calls.some(
      (c) => c.method === "GET" && c.pathname === "/api/sessions/sess-1/events",
    ),
  );

  assert.deepEqual(
    messages.map((m) => m.type),
    [
      "session_changed",
      "replay",
      "approval_request",
      "question_request",
      "subagents",
    ],
  );
  assert.equal(messages[0].history.length, 2);
  assert.equal(messages[1].turnId, "t-20");
  assert.equal(messages[2].id, "apr-reconnect");
  assert.equal(messages[3].id, "q-reconnect");
  assert.equal(messages[0].compacting, true);
  assert.equal(messages[4].subagents[0].id, "task-1");
  assert.equal(messages[4].sessionId, "sess-1");

  transport.close();
});

/* ---------------- web/app.js wiring invariants ---------------- */

test("web/app.js uses daemon transport, equal multi-tab mode, approval_resolved, and workspace-scoped file URLs", () => {
  const appJs = readFileSync(
    new URL("../../web/app.js", import.meta.url),
    "utf8",
  );
  assert.match(
    appJs,
    /import \{ createDaemonTransport \} from "\.\/transport\.js"/,
  );
  assert.match(
    appJs,
    /import \{ imageUrl, setWorkspace \} from "\.\/file-urls\.js"/,
  );
  assert.doesNotMatch(appJs, /new WebSocket\(/);
  assert.match(appJs, /case "approval_resolved":/);
  assert.match(appJs, /setWorkspace\(workspacePath\)/);
  assert.match(appJs, /WORKSPACE_ROUTES/);
  for (const route of [
    "/tree",
    "/file",
    "/diff",
    "/image",
    "/media",
    "/download",
  ]) {
    assert.ok(appJs.includes(`"${route}"`), `missing workspace route ${route}`);
  }
});
