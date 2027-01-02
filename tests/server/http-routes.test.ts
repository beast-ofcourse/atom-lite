import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { createDaemonRequestHandler } from "../../dist/server/http.js";
import {
  DaemonHttpError,
  type DaemonRouteDeps,
  type SessionHostLike,
} from "../../dist/server/interfaces.js";
import { SessionLockError } from "../../dist/sessions/lock.js";
import type {
  ServerInfo,
  ServerStatusKind,
} from "../../dist/service/protocol.js";
import type { SessionState } from "../../dist/server/protocol.js";
import type { TerminalInfo } from "../../dist/pty/protocol.js";

function makeSessionState(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: "s1",
    workspace: "/tmp/ws",
    title: "Test Session",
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
    ...overrides,
  };
}

function makeTerminalInfo(overrides: Partial<TerminalInfo> = {}): TerminalInfo {
  return {
    id: "term-1",
    sessionId: "s1",
    pid: 4242,
    cols: 80,
    rows: 24,
    finished: false,
    exitCode: null,
    capped: false,
    outputChars: 0,
    controllerId: "att-1",
    attachments: [{ id: "att-1", subscriberId: "sub-1", role: "controller" }],
    ...overrides,
  };
}

interface RecordedCall {
  name: string;
  args: unknown[];
}

function createMockHost(
  id: string,
  calls: RecordedCall[],
  overrides: Partial<SessionHostLike> = {},
): SessionHostLike {
  let state = makeSessionState({ id });
  let running = overrides.running ?? false;
  let lastActiveAt = overrides.lastActiveAt ?? 1000;

  const record = (name: string, ...args: unknown[]): void => {
    calls.push({ name: `host(${id}).${name}`, args });
  };

  const host: SessionHostLike = {
    id,
    workspace: "/tmp/ws",
    ephemeral: false,
    get lastActiveAt() {
      return lastActiveAt;
    },
    get running() {
      return running;
    },
    hasPendingPrompts: false,
    info: () => ({ ...state, running }),
    getWithReplay: () => {
      record("getWithReplay");
      return {
        session: { ...state, running },
        replay: { turnId: "t1", prompts: ["hi"], events: [], truncated: false },
      };
    },
    replay: () => undefined,
    history: () => {
      record("history");
      return [
        {
          id: "e1",
          parentId: null,
          type: "message",
          timestamp: "2026-01-01T00:00:00.000Z",
          message: { role: "user", content: "hello" },
        } as unknown as ReturnType<SessionHostLike["history"]>[number],
      ];
    },
    tree: () => {
      record("tree");
      return { entries: [], tree: [], leafId: "e1" };
    },
    input: async (body) => {
      record("input", body);
      return { queued: Boolean(body.steer), turnId: "turn-1" };
    },
    editLastPrompt: async (text) => {
      record("editLastPrompt", text);
      state = { ...state, title: `edited:${text}` };
      return state;
    },
    recall: (text) => {
      record("recall", text);
      return text === "missing"
        ? undefined
        : { text: text ?? "recalled prompt" };
    },
    stop: async () => {
      record("stop");
      return { stopped: true };
    },
    answerApproval: (requestId, decision, turnId) => {
      record("answerApproval", requestId, decision, turnId);
    },
    answerQuestion: (requestId, body) => {
      record("answerQuestion", requestId, body);
    },
    answerExtensionUi: (requestId, body) => {
      record("answerExtensionUi", requestId, body);
    },
    setModel: async (provider, model) => {
      record("setModel", provider, model);
      state = { ...state, provider, model };
      return state;
    },
    setAgent: async (name) => {
      record("setAgent", name);
      state = { ...state, agent: name };
      return state;
    },
    setMode: (mode) => {
      record("setMode", mode);
      state = { ...state, mode };
      return state;
    },
    setVariant: (variant) => {
      record("setVariant", variant);
      state = { ...state, variant };
      return state;
    },
    setCodeMode: (mode) => {
      record("setCodeMode", mode);
      state = { ...state, codeMode: mode };
      return state;
    },
    setBashOnly: (enabled) => {
      record("setBashOnly", enabled);
      state = { ...state, bashOnly: enabled };
      return state;
    },
    goal: async (body) => {
      record("goal", body);
      return { session: state, turnId: "turn-goal" };
    },
    compact: async (focus) => {
      record("compact", focus);
      return { session: state, summary: `compacted:${focus ?? ""}` };
    },
    rewritePrompt: async (draft) => {
      record("rewritePrompt", draft);
      return { text: `rewritten:${draft}` };
    },
    btw: async (question) => {
      record("btw", question);
      return { text: `answer:${question}` };
    },
    undo: async (options) => {
      record("undo", options);
      return {
        record: {
          id: "u1",
          turnIndex: 1,
          label: "undo-1",
          timestamp: 123,
          files: [],
        } as unknown as NonNullable<
          Awaited<ReturnType<SessionHostLike["undo"]>>["record"]
        >,
        session: state,
      };
    },
    redo: async () => {
      record("redo");
      return { session: state };
    },
    navigateTree: async (body) => {
      record("navigateTree", body);
      return state;
    },
    label: async (entryId, label) => {
      record("label", entryId, label);
      return state;
    },
    fork: async (entryId) => {
      record("fork", entryId);
      return makeSessionState({
        id: `${id}-fork`,
        title: `Fork of ${entryId}`,
      });
    },
    clone: async () => {
      record("clone");
      return makeSessionState({ id: `${id}-clone` });
    },
    rename: async (title) => {
      record("rename", title);
      state = { ...state, title };
      return state;
    },
    setWorkspace: async (path) => {
      record("setWorkspace", path);
      state = { ...state, workspace: path };
      return state;
    },
    resume: async (from) => {
      record("resume", from);
      return { session: state, events: [] };
    },
    attachFile: (body) => {
      record("attachFile", body.id, body.name, body.mime, body.data.length);
      return {
        id: body.id,
        name: body.name,
        path: `/tmp/ws/.attachments/${body.name}`,
        size: body.data.length,
        mime: body.mime,
      };
    },
    removeAttachment: (path) => {
      record("removeAttachment", path);
    },
    loadSkill: async (name, extra) => {
      record("loadSkill", name, extra);
      return state;
    },
    runCommand: async (name, args) => {
      record("runCommand", name, args);
      return { output: `cmd:${name}:${args ?? ""}` };
    },
    diff: async (options) => {
      record("diff", options);
      return { text: "diff --git a/x b/x" };
    },
    exportSession: (options) => {
      record("exportSession", options);
      return {
        content: "# Transcript",
        filename: `${id}.${options?.format ?? "md"}`,
      };
    },
    toolsStatus: () => {
      record("toolsStatus");
      return { entries: [], disabledCount: 1 };
    },
    setToolEnabled: (name, enabled) => {
      record("setToolEnabled", name, enabled);
      return { entries: [], disabledCount: enabled ? 0 : 1 };
    },
    subagents: () => {
      record("subagents");
      return [
        {
          id: "task-1",
          status: "running",
          startedAt: 100,
          elapsedMs: 50,
        },
      ];
    },
    subagentsTranscript: (taskId) => {
      record("subagentsTranscript", taskId);
      if (taskId === "missing") return undefined;
      return {
        taskId,
        updatedAt: 200,
        entries: [],
        truncated: false,
      };
    },
    stopSubagent: (taskId) => {
      record("stopSubagent", taskId);
    },
    stopSubagents: () => {
      record("stopSubagents");
    },
    checkTerminalAccess: async (shell) => {
      record("checkTerminalAccess", shell);
    },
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
    ...overrides,
  };

  return host;
}

interface Harness {
  server: Server;
  baseUrl: string;
  calls: RecordedCall[];
  publishedEvents: Array<{ type: string; data: unknown; sessionId?: string }>;
  setStatus: (next: ServerStatusKind) => void;
  setAuthorized: (ok: boolean) => void;
  setGuard: (
    fn: (
      req: IncomingMessage,
      url: URL,
      options?: { allowNullOrigin?: boolean },
    ) => { ok: boolean; corsOrigin?: string; isPreflight?: boolean },
  ) => void;
  setWebSurfaceHandled: (handled: boolean) => void;
  hosts: Map<string, SessionHostLike>;
  deps: DaemonRouteDeps;
  close: () => Promise<void>;
}

async function startHarness(): Promise<Harness> {
  const calls: RecordedCall[] = [];
  const publishedEvents: Array<{
    type: string;
    data: unknown;
    sessionId?: string;
  }> = [];
  let statusKind: ServerStatusKind = "ready";
  let authorized = true;
  let webSurfaceHandled = true;
  let lspEnabled = false;
  let guardFn: (
    req: IncomingMessage,
    url: URL,
    options?: { allowNullOrigin?: boolean },
  ) => { ok: boolean; corsOrigin?: string; isPreflight?: boolean } = (
    _req,
    _url,
    options,
  ) => {
    calls.push({ name: "auth.checkHostAndOrigin", args: [options] });
    return { ok: true };
  };

  const validCodes = new Set(["pair-valid-1", "pair-valid-2", "code-123"]);
  const hosts = new Map<string, SessionHostLike>();
  const defaultHost = createMockHost("s1", calls);
  hosts.set("s1", defaultHost);

  const terminalsMap = new Map<string, TerminalInfo>();

  const deps: DaemonRouteDeps = {
    status: {
      current: () => statusKind,
      ready: () => {
        statusKind = "ready";
      },
      fail: () => {
        statusKind = "failed";
      },
      beginStopping: () => {
        statusKind = "stopping";
      },
    },
    auth: {
      checkHostAndOrigin: (req, url, options) => guardFn(req, url, options),
      authorize: (req, url) => {
        calls.push({
          name: "auth.authorize",
          args: [req.method, url.pathname],
        });
        if (!authorized) return null;
        return {
          credential: "secret",
          pageToken: "page-tok",
          kind: "bearer",
          isSessionToken: false,
        };
      },
      issueSessionToken: () => {
        calls.push({ name: "auth.issueSessionToken", args: [] });
        return "session-tok-xyz";
      },
      sessionCookieHeader: (hostHeader, token) => {
        calls.push({
          name: "auth.sessionCookieHeader",
          args: [hostHeader, token],
        });
        return `atom_lite_session_7317=${token}; Path=/; HttpOnly; SameSite=Lax`;
      },
      addAllowedHost: () => {},
      removeAllowedHost: () => {},
      addCorsOrigin: () => {},
      removeCorsOrigin: () => {},
    },
    pairing: {
      issue: () => {
        calls.push({ name: "pairing.issue", args: [] });
        return { code: "issued-code-1", expires_in: 300 };
      },
      consume: (code) => {
        calls.push({ name: "pairing.consume", args: [code] });
        if (!validCodes.has(code)) return false;
        validCodes.delete(code);
        return true;
      },
    },
    events: {
      attach: (_req, res, options) => {
        calls.push({ name: "events.attach", args: [options] });
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write(
          `event: server.connected\ndata: ${JSON.stringify({ subscriberId: options.subscriberId ?? "sub-auto" })}\n\n`,
        );
        res.end();
        return options.subscriberId ?? "sub-auto";
      },
      publish: (type, data, sessionId) => {
        publishedEvents.push({ type, data, sessionId });
        return {
          id: `evt-${publishedEvents.length}`,
          type,
          sessionId,
          data,
          timestamp: "2026-01-01T00:00:00.000Z",
        };
      },
      sendToSubscriber: () => true,
      subscriberCount: () => 0,
      onSubscriberClose: () => () => {},
      closeAll: () => {},
    },
    sessions: {
      list: (workspace, query) => {
        calls.push({ name: "sessions.list", args: [workspace, query] });
        return [
          {
            id: "s1",
            title: "Test Session",
            workspace: workspace ?? "/tmp/ws",
            provider: "fake",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            messageCount: 2,
          },
        ];
      },
      create: async (input) => {
        calls.push({ name: "sessions.create", args: [input] });
        if (input.id && hosts.has(input.id)) {
          return { host: hosts.get(input.id)!, created: false };
        }
        const id = input.id ?? "s-new";
        const host = createMockHost(id, calls);
        hosts.set(id, host);
        return { host, created: true };
      },
      open: async (id) => {
        const host = hosts.get(id);
        if (!host)
          throw new DaemonHttpError(404, "not_found", `Unknown session: ${id}`);
        return host;
      },
      get: (id) => hosts.get(id),
      getOrOpen: async (id) => {
        calls.push({ name: "sessions.getOrOpen", args: [id] });
        const host = hosts.get(id);
        if (!host)
          throw new DaemonHttpError(404, "not_found", `Unknown session: ${id}`);
        return host;
      },
      allOpen: () => [...hosts.values()],
      delete: async (id) => {
        calls.push({ name: "sessions.delete", args: [id] });
        return hosts.delete(id);
      },
      sweepIdle: async () => 0,
      resumeInterruptedTurns: async () => {},
      refreshAllTools: () => {},
      reloadAllExtensions: async () => {},
      disposeAll: async () => {},
    },
    terminals: {
      persistent: true,
      create: async (input) => {
        calls.push({ name: "terminals.create", args: [input] });
        const info = makeTerminalInfo({
          id: input.id,
          sessionId: input.sessionId,
          cols: input.cols ?? 80,
          rows: input.rows ?? 24,
        });
        terminalsMap.set(input.id, info);
        return info;
      },
      list: async (sessionId) => {
        calls.push({ name: "terminals.list", args: [sessionId] });
        return [...terminalsMap.values()].filter(
          (t) => !sessionId || t.sessionId === sessionId,
        );
      },
      get: async (id) => terminalsMap.get(id),
      write: async (id, input) => {
        calls.push({ name: "terminals.write", args: [id, input] });
      },
      resize: async (id, input) => {
        calls.push({ name: "terminals.resize", args: [id, input] });
      },
      attach: async (id, input) => {
        calls.push({ name: "terminals.attach", args: [id, input] });
        return {
          role: "controller",
          cols: 100,
          rows: 30,
          replayFrom: input.cursor,
          capped: false,
        };
      },
      detach: async (id, input) => {
        calls.push({ name: "terminals.detach", args: [id, input] });
      },
      takeover: async (id, input) => {
        calls.push({ name: "terminals.takeover", args: [id, input] });
      },
      terminate: async (id) => {
        calls.push({ name: "terminals.terminate", args: [id] });
        terminalsMap.delete(id);
      },
      detachSubscriber: async () => {},
      terminateSession: async () => {},
      liveCount: () => terminalsMap.size,
      close: async () => {},
    },
    workspaces: {
      get: () => {
        throw new Error("not used directly");
      },
      invalidate: () => {},
      allRoots: () => ["/tmp/ws"],
    },
    webSurface: async (_req, res, url, auth) => {
      calls.push({ name: "webSurface", args: [url.pathname, auth.kind] });
      if (!webSurfaceHandled) return false;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html>ok</html>");
      return true;
    },
    getServerInfo: (): ServerInfo => ({
      version: "1.1.7",
      protocol: 1,
      pid: process.pid,
      status: statusKind,
      urls: ["http://127.0.0.1:7317"],
      workspace: "/tmp/ws",
      capabilities: { persistentTerminals: true, nativePicker: false },
      paths: { state: "/tmp/state", config: "/tmp/cfg", sessions: "/tmp/sess" },
    }),
    defaultWorkspace: () => "/tmp/ws",
    listModels: async (workspace, refresh) => {
      calls.push({ name: "listModels", args: [workspace, refresh] });
      return [{ provider: "fake", model: "fake-model", reasoning: true }];
    },
    listProviders: () => {
      calls.push({ name: "listProviders", args: [] });
      return [
        {
          id: "fake",
          label: "Fake",
          description: "Fake provider",
          configured: true,
          requiresKey: false,
          local: true,
          hasKey: false,
        },
      ];
    },
    connectProvider: async (id, apiKey) => {
      calls.push({ name: "connectProvider", args: [id, apiKey] });
      return {
        provider: id,
        model: "m1",
        models: [{ provider: id, model: "m1" }],
        variant: "default",
      };
    },
    listAgents: (workspace) => {
      calls.push({ name: "listAgents", args: [workspace] });
      return [{ name: "coder", description: "Coder agent", source: "bundled" }];
    },
    listSkills: (workspace) => {
      calls.push({ name: "listSkills", args: [workspace] });
      return [{ name: "review", description: "Code review", scope: "global" }];
    },
    listCommands: async (workspace) => {
      calls.push({ name: "listCommands", args: [workspace] });
      return {
        extensionCommands: [{ name: "hello", description: "Say hi" }],
        promptTemplates: [],
        skills: [{ name: "review", description: "Code review" }],
      };
    },
    listMcp: () => {
      calls.push({ name: "listMcp", args: [] });
      return [
        {
          name: "fs",
          state: "connected",
          enabled: true,
          requiresApproval: false,
          toolCount: 2,
          tools: ["read", "list"],
        },
      ];
    },
    setMcpEnabled: async (name, enabled) => {
      calls.push({ name: "setMcpEnabled", args: [name, enabled] });
      return [
        {
          name,
          state: enabled ? "connected" : "disabled",
          enabled,
          requiresApproval: false,
          toolCount: 0,
          tools: [],
        },
      ];
    },
    reconnectMcp: async (name) => {
      calls.push({ name: "reconnectMcp", args: [name] });
      return [
        {
          name,
          state: "connected",
          enabled: true,
          requiresApproval: false,
          toolCount: 1,
          tools: ["ping"],
        },
      ];
    },
    extensionsReport: async (workspace, format) => {
      calls.push({ name: "extensionsReport", args: [workspace, format] });
      return { report: "ext-report", doctor: "ext-doctor", doctorJson: "{}" };
    },
    reloadExtensions: async () => {
      calls.push({ name: "reloadExtensions", args: [] });
    },
    trustWorkspace: async (workspace, decision) => {
      calls.push({ name: "trustWorkspace", args: [workspace, decision] });
    },
    doctor: async (sessionId) => {
      calls.push({ name: "doctor", args: [sessionId] });
      return `doctor:${sessionId ?? "global"}`;
    },
    browseDirectories: (path) => {
      calls.push({ name: "browseDirectories", args: [path] });
      return {
        path: path ?? "/tmp",
        parent: "/",
        directories: [{ name: "ws", path: "/tmp/ws" }],
      };
    },
    pickWorkspace: async () => {
      calls.push({ name: "pickWorkspace", args: [] });
      return "/tmp/picked";
    },
    usageBreakdown: () => {
      calls.push({ name: "usageBreakdown", args: [] });
      return [{ key: "fake:fake-model", cost: 0.12, tokens: 500 }];
    },
    runTelemetry: async (args) => {
      calls.push({ name: "runTelemetry", args: [args] });
      return [`telemetry:${args}`];
    },
    lspStatus: () => {
      calls.push({ name: "lspStatus", args: [] });
      return lspEnabled;
    },
    setLspEnabled: async (enabled) => {
      calls.push({ name: "setLspEnabled", args: [enabled] });
      lspEnabled = enabled;
      return lspEnabled;
    },
    requestShutdown: () => {
      calls.push({ name: "requestShutdown", args: [] });
    },
    preparePtyHandoff: async () => {
      calls.push({ name: "preparePtyHandoff", args: [] });
      return { instanceId: "pty-1", ticket: "tkt-1", expiresAt: 999999 };
    },
    shutdownPty: async () => {
      calls.push({ name: "shutdownPty", args: [] });
    },
  };

  const handler = createDaemonRequestHandler(deps);
  const server = createServer((req, res) => {
    void handler(req, res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    server,
    baseUrl,
    calls,
    publishedEvents,
    setStatus: (next) => {
      statusKind = next;
    },
    setAuthorized: (ok) => {
      authorized = ok;
    },
    setGuard: (fn) => {
      guardFn = fn;
    },
    setWebSurfaceHandled: (handled) => {
      webSurfaceHandled = handled;
    },
    hosts,
    deps,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function jsonRequest(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; json: any; text: string }> {
  const target = new URL(path, baseUrl);
  const payload =
    body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : undefined;
  const reqHeaders: Record<string, string> = {
    ...(payload !== undefined
      ? {
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
        }
      : {}),
    ...headers,
  };

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: `${target.pathname}${target.search}`,
        method,
        headers: reqHeaders,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any = undefined;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            // non-JSON response
          }
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) respHeaders.append(k, item);
            } else if (v !== undefined) {
              respHeaders.set(k, v);
            }
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: respHeaders,
            json,
            text,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

test("readiness gate enforces starting/stopping/failed while keeping GET /api/info available", async () => {
  const h = await startHarness();
  try {
    // ready
    const infoReady = await jsonRequest(h.baseUrl, "GET", "/api/info");
    assert.equal(infoReady.status, 200);
    assert.equal(infoReady.json.status, "ready");
    assert.equal(infoReady.headers.get("retry-after"), null);

    // starting
    h.setStatus("starting");
    const infoStarting = await jsonRequest(h.baseUrl, "GET", "/api/info");
    assert.equal(infoStarting.status, 503);
    assert.equal(infoStarting.headers.get("retry-after"), "1");
    assert.equal(infoStarting.json.status, "starting");

    const apiStarting = await jsonRequest(h.baseUrl, "GET", "/api/sessions");
    assert.equal(apiStarting.status, 503);
    assert.equal(apiStarting.headers.get("retry-after"), "1");
    assert.deepEqual(apiStarting.json, {
      error: {
        code: "service_starting",
        message: "Background service is starting.",
      },
    });

    // Non-API webSurface still reachable while starting
    const webWhileStarting = await jsonRequest(h.baseUrl, "GET", "/");
    assert.equal(webWhileStarting.status, 200);

    // stopping
    h.setStatus("stopping");
    const infoStopping = await jsonRequest(h.baseUrl, "GET", "/api/info");
    assert.equal(infoStopping.status, 503);
    assert.equal(infoStopping.headers.get("retry-after"), "1");
    assert.equal(infoStopping.json.status, "stopping");

    const apiStopping = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions",
      {},
    );
    assert.equal(apiStopping.status, 503);
    assert.equal(apiStopping.headers.get("retry-after"), "1");
    assert.deepEqual(apiStopping.json, {
      error: {
        code: "service_stopping",
        message: "Background service is stopping.",
      },
    });

    // failed
    h.setStatus("failed");
    const infoFailed = await jsonRequest(h.baseUrl, "GET", "/api/info");
    assert.equal(infoFailed.status, 500);
    assert.equal(infoFailed.json.status, "failed");

    const apiFailed = await jsonRequest(h.baseUrl, "GET", "/api/models");
    assert.equal(apiFailed.status, 500);
    assert.deepEqual(apiFailed.json, {
      error: {
        code: "service_failed",
        message: "The background service could not start.",
        action:
          "Run `atom-lite service restart` after checking the service logs.",
      },
    });
  } finally {
    await h.close();
  }
});

test("auth 401 behavior, WWW-Authenticate omission, foreign Host/Origin 403, allowNullOrigin, and CORS preflight", async () => {
  const h = await startHarness();
  try {
    // Unauthenticated API without sec-fetch-mode includes WWW-Authenticate
    h.setAuthorized(false);
    const cliUnauth = await jsonRequest(h.baseUrl, "GET", "/api/sessions");
    assert.equal(cliUnauth.status, 401);
    assert.equal(
      cliUnauth.headers.get("www-authenticate"),
      'Basic realm="atom-lite"',
    );
    assert.deepEqual(cliUnauth.json, {
      error: { code: "unauthorized", message: "Authentication required" },
    });

    // Browser navigation still includes WWW-Authenticate
    const navUnauth = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/sessions",
      undefined,
      {
        "sec-fetch-mode": "navigate",
      },
    );
    assert.equal(navUnauth.status, 401);
    assert.equal(
      navUnauth.headers.get("www-authenticate"),
      'Basic realm="atom-lite"',
    );

    // Browser fetch (sec-fetch-mode: cors / same-origin) omits WWW-Authenticate
    for (const mode of ["cors", "same-origin", "no-cors"]) {
      const fetchUnauth = await jsonRequest(
        h.baseUrl,
        "GET",
        "/api/sessions",
        undefined,
        { "sec-fetch-mode": mode },
      );
      assert.equal(fetchUnauth.status, 401);
      assert.equal(fetchUnauth.headers.get("www-authenticate"), null);
      assert.equal(fetchUnauth.json.error.code, "unauthorized");
    }

    // Exact /api path is treated as API
    const rootApiUnauth = await jsonRequest(h.baseUrl, "GET", "/api");
    assert.equal(rootApiUnauth.status, 401);
    assert.equal(rootApiUnauth.json.error.code, "unauthorized");

    // Non-API unauthenticated returns text/plain
    const webUnauth = await jsonRequest(h.baseUrl, "GET", "/");
    assert.equal(webUnauth.status, 401);
    assert.match(webUnauth.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(webUnauth.text, "missing or invalid token\n");
    assert.equal(webUnauth.headers.get("www-authenticate"), null);

    // Foreign Host/Origin -> 403 plain text before auth
    h.calls.length = 0;
    h.setGuard(() => ({ ok: false }));
    const forbidden = await jsonRequest(h.baseUrl, "GET", "/api/info");
    assert.equal(forbidden.status, 403);
    assert.match(forbidden.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(forbidden.text, "forbidden\n");
    assert.equal(
      h.calls.some((c) => c.name === "auth.authorize"),
      false,
      "authorize must not run when host/origin is forbidden",
    );

    // CORS preflight -> 204 BEFORE auth, with CORS headers
    h.calls.length = 0;
    h.setGuard((req) => ({
      ok: true,
      corsOrigin: "https://app.example",
      isPreflight: req.method === "OPTIONS",
    }));
    const preflight = await jsonRequest(
      h.baseUrl,
      "OPTIONS",
      "/api/sessions",
      undefined,
      { origin: "https://app.example" },
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.text, "");
    assert.equal(
      preflight.headers.get("access-control-allow-origin"),
      "https://app.example",
    );
    assert.equal(preflight.headers.get("vary"), "Origin");
    assert.equal(
      preflight.headers.get("access-control-allow-headers"),
      "authorization, content-type, x-atom-lite-token",
    );
    assert.equal(
      preflight.headers.get("access-control-allow-methods"),
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    );
    assert.equal(preflight.headers.get("access-control-max-age"), "86400");
    assert.equal(
      h.calls.some((c) => c.name === "auth.authorize"),
      false,
      "preflight must bypass auth",
    );

    // Normal CORS request keeps CORS headers on JSON response
    h.setAuthorized(true);
    const corsInfo = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/info",
      undefined,
      {
        origin: "https://app.example",
      },
    );
    assert.equal(corsInfo.status, 200);
    assert.equal(
      corsInfo.headers.get("access-control-allow-origin"),
      "https://app.example",
    );
    assert.equal(corsInfo.headers.get("vary"), "Origin");

    // allowNullOrigin flag passed accurately to checkHostAndOrigin
    const seenNullOrigin: Array<{
      path: string;
      method: string;
      allowNullOrigin: boolean;
    }> = [];
    h.setGuard((req, url, options) => {
      seenNullOrigin.push({
        path: url.pathname,
        method: req.method ?? "GET",
        allowNullOrigin: Boolean(options?.allowNullOrigin),
      });
      return { ok: true };
    });
    for (const path of ["/image", "/media", "/file", "/download"]) {
      await jsonRequest(h.baseUrl, "GET", path);
    }
    await jsonRequest(h.baseUrl, "POST", "/image");
    await jsonRequest(h.baseUrl, "GET", "/api/info");
    assert.deepEqual(seenNullOrigin, [
      { path: "/image", method: "GET", allowNullOrigin: true },
      { path: "/media", method: "GET", allowNullOrigin: true },
      { path: "/file", method: "GET", allowNullOrigin: true },
      { path: "/download", method: "GET", allowNullOrigin: true },
      { path: "/image", method: "POST", allowNullOrigin: false },
      { path: "/api/info", method: "GET", allowNullOrigin: false },
    ]);

    // Non-API webSurface returning false produces 404 plain text
    h.setWebSurfaceHandled(false);
    const missingWeb = await jsonRequest(h.baseUrl, "GET", "/missing-page");
    assert.equal(missingWeb.status, 404);
    assert.equal(missingWeb.text, "not found\n");
  } finally {
    await h.close();
  }
});

test("pairing connect supports browser redirect + cookie, API JSON token, and 401 expired without auth", async () => {
  const h = await startHarness();
  try {
    h.setAuthorized(false);

    // Browser pairing -> 302 Location: / + Set-Cookie
    h.calls.length = 0;
    const browserOk = await jsonRequest(
      h.baseUrl,
      "GET",
      "/auth/connect/pair-valid-1",
      undefined,
      { accept: "text/html,application/xhtml+xml" },
    );
    assert.equal(browserOk.status, 302);
    assert.equal(browserOk.headers.get("location"), "/");
    assert.match(
      browserOk.headers.get("set-cookie") ?? "",
      /^atom_lite_session_7317=session-tok-xyz;/,
    );
    assert.equal(
      h.calls.some((c) => c.name === "auth.authorize"),
      false,
      "pairing connect must run before auth",
    );

    // Reusing same code as browser -> 401 plain text
    const browserExpired = await jsonRequest(
      h.baseUrl,
      "GET",
      "/auth/connect/pair-valid-1",
      undefined,
      { accept: "text/html" },
    );
    assert.equal(browserExpired.status, 401);
    assert.match(
      browserExpired.headers.get("content-type") ?? "",
      /^text\/plain/,
    );
    assert.equal(
      browserExpired.text,
      "This pairing link expired or was already used. Run `atom-lite service pair` to get a new one.",
    );

    // Non-browser pairing -> 200 JSON { token }
    const apiOk = await jsonRequest(
      h.baseUrl,
      "GET",
      "/auth/connect/code%2D123",
      undefined,
      { accept: "application/json" },
    );
    assert.equal(apiOk.status, 200);
    assert.deepEqual(apiOk.json, { token: "session-tok-xyz" });

    // Expired non-browser pairing -> 401 JSON unauthorized with same message
    const apiExpired = await jsonRequest(
      h.baseUrl,
      "GET",
      "/auth/connect/code-123",
      undefined,
      { accept: "application/json" },
    );
    assert.equal(apiExpired.status, 401);
    assert.deepEqual(apiExpired.json, {
      error: {
        code: "unauthorized",
        message:
          "This pairing link expired or was already used. Run `atom-lite service pair` to get a new one.",
      },
    });
  } finally {
    await h.close();
  }
});

test("server routes: /api/event, /api/server/pair, shutdown, pty handoff & shutdown", async () => {
  const h = await startHarness();
  try {
    const sse = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/event?sessionId=s1&types=turn.started,%20turn.completed,%20&subscriberId=sub-42",
    );
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.match(sse.text, /event: server\.connected/);
    const attachCall = h.calls.find((c) => c.name === "events.attach");
    assert.deepEqual(attachCall?.args[0], {
      sessionId: "s1",
      types: ["turn.started", "turn.completed"],
      subscriberId: "sub-42",
    });

    const pair = await jsonRequest(h.baseUrl, "POST", "/api/server/pair");
    assert.equal(pair.status, 200);
    assert.deepEqual(pair.json, { code: "issued-code-1", expires_in: 300 });

    const shutdown = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/server/shutdown",
    );
    assert.equal(shutdown.status, 202);
    assert.deepEqual(shutdown.json, { stopping: true });
    assert.ok(h.calls.some((c) => c.name === "requestShutdown"));

    const handoff = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/server/pty/handoff",
    );
    assert.equal(handoff.status, 200);
    assert.deepEqual(handoff.json, {
      handoff: { instanceId: "pty-1", ticket: "tkt-1", expiresAt: 999999 },
    });

    const ptyShutdown = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/server/pty/shutdown",
    );
    assert.equal(ptyShutdown.status, 204);
    assert.equal(ptyShutdown.text, "");
    assert.ok(h.calls.some((c) => c.name === "shutdownPty"));
  } finally {
    await h.close();
  }
});

test("session routes cover full CRUD, history, tree, prompt input, recall, stop, and interactive replies", async () => {
  const h = await startHarness();
  try {
    // GET /api/sessions
    const list = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/sessions?workspace=%2Ftmp%2Fws&query=test",
    );
    assert.equal(list.status, 200);
    assert.equal(list.json.sessions.length, 1);
    assert.deepEqual(h.calls.find((c) => c.name === "sessions.list")?.args, [
      "/tmp/ws",
      "test",
    ]);

    // POST /api/sessions -> 201 when created
    const created = await jsonRequest(h.baseUrl, "POST", "/api/sessions", {
      id: "s2",
      workspace: "/tmp/ws",
      mode: "plan",
      tools: ["read"],
      ephemeral: true,
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.session.id, "s2");

    // POST /api/sessions -> 200 when opening existing id
    const opened = await jsonRequest(h.baseUrl, "POST", "/api/sessions", {
      id: "s1",
    });
    assert.equal(opened.status, 200);
    assert.equal(opened.json.session.id, "s1");

    // GET /api/sessions/:id
    const got = await jsonRequest(h.baseUrl, "GET", "/api/sessions/s1");
    assert.equal(got.status, 200);
    assert.equal(got.json.session.id, "s1");
    assert.equal(got.json.replay.turnId, "t1");

    // PATCH /api/sessions/:id
    const renamed = await jsonRequest(h.baseUrl, "PATCH", "/api/sessions/s1", {
      title: "Renamed",
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.session.title, "Renamed");

    // GET /api/sessions/:id/events
    const events = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/sessions/s1/events",
    );
    assert.equal(events.status, 200);
    assert.equal(events.json.events.length, 1);

    // GET /api/sessions/:id/tree
    const tree = await jsonRequest(h.baseUrl, "GET", "/api/sessions/s1/tree");
    assert.equal(tree.status, 200);
    assert.deepEqual(tree.json, { entries: [], tree: [], leafId: "e1" });

    // POST /api/sessions/:id/input
    const input = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/input",
      {
        text: "hello world",
        steer: true,
      },
    );
    assert.equal(input.status, 200);
    assert.deepEqual(input.json, { queued: true, turnId: "turn-1" });

    // POST /api/sessions/:id/edit-last-prompt
    const edited = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/edit-last-prompt",
      { text: "updated prompt" },
    );
    assert.equal(edited.status, 200);
    assert.equal(edited.json.session.title, "edited:updated prompt");

    // POST /api/sessions/:id/recall -> 200 and 404
    const recalled = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/recall",
      { text: "draft" },
    );
    assert.equal(recalled.status, 200);
    assert.deepEqual(recalled.json, { text: "draft" });

    const recallMiss = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/recall",
      { text: "missing" },
    );
    assert.equal(recallMiss.status, 404);
    assert.equal(recallMiss.json.error.code, "not_found");

    // POST /api/sessions/:id/stop
    const stopped = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/stop",
    );
    assert.equal(stopped.status, 200);
    assert.deepEqual(stopped.json, { stopped: true });

    // POST /api/sessions/:id/approvals/:requestId
    for (const decision of ["approve", "deny", "trust-session"]) {
      const approval = await jsonRequest(
        h.baseUrl,
        "POST",
        "/api/sessions/s1/approvals/req-1",
        { decision, turnId: "turn-1" },
      );
      assert.equal(approval.status, 200);
      assert.deepEqual(approval.json, { ok: true });
    }

    // POST /api/sessions/:id/questions/:requestId
    const question = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/questions/q-1",
      { answers: [["yes"]], dismiss: false, message: "ok" },
    );
    assert.equal(question.status, 200);
    assert.deepEqual(question.json, { ok: true });

    // POST /api/sessions/:id/extension-ui/:requestId
    const extUi = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/extension-ui/ui-1",
      { value: "choice-a", cancelled: false },
    );
    assert.equal(extUi.status, 200);
    assert.deepEqual(extUi.json, { ok: true });

    // DELETE /api/sessions/:id
    const deleted = await jsonRequest(h.baseUrl, "DELETE", "/api/sessions/s2");
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.json, { deleted: true });
  } finally {
    await h.close();
  }
});

test("all 24 session-control routes dispatch cleanly and return expected shapes and status codes", async () => {
  const h = await startHarness();
  try {
    const model = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/model",
      {
        provider: "openai",
        model: "gpt-5",
      },
    );
    assert.equal(model.status, 200);
    assert.equal(model.json.session.provider, "openai");
    assert.equal(model.json.session.model, "gpt-5");

    const agentSet = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/agent",
      {
        name: "coder",
      },
    );
    assert.equal(agentSet.status, 200);
    assert.equal(agentSet.json.session.agent, "coder");

    const agentClear = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/agent",
      { name: null },
    );
    assert.equal(agentClear.status, 200);
    assert.equal(agentClear.json.session.agent, null);

    const mode = await jsonRequest(h.baseUrl, "POST", "/api/sessions/s1/mode", {
      mode: "plan",
    });
    assert.equal(mode.status, 200);
    assert.equal(mode.json.session.mode, "plan");

    const variant = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/variant",
      { variant: "high" },
    );
    assert.equal(variant.status, 200);
    assert.equal(variant.json.session.variant, "high");

    const codemode = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/codemode",
      { mode: "hybrid" },
    );
    assert.equal(codemode.status, 200);
    assert.equal(codemode.json.session.codeMode, "hybrid");

    const bashOnly = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/bash-only",
      { enabled: true },
    );
    assert.equal(bashOnly.status, 200);
    assert.equal(bashOnly.json.session.bashOnly, true);

    const goal = await jsonRequest(h.baseUrl, "POST", "/api/sessions/s1/goal", {
      action: "set",
      statement: "Ship daemon",
      criteria: ["All tests pass"],
    });
    assert.equal(goal.status, 200);
    assert.equal(goal.json.turnId, "turn-goal");

    const compact = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/compact",
      { focus: "keep decisions" },
    );
    assert.equal(compact.status, 200);
    assert.equal(compact.json.summary, "compacted:keep decisions");

    const rewrite = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/rewrite-prompt",
      { draft: "fix bug" },
    );
    assert.equal(rewrite.status, 200);
    assert.deepEqual(rewrite.json, { text: "rewritten:fix bug" });

    const btw = await jsonRequest(h.baseUrl, "POST", "/api/sessions/s1/btw", {
      question: "what file?",
    });
    assert.equal(btw.status, 200);
    assert.deepEqual(btw.json, { text: "answer:what file?" });

    const undo = await jsonRequest(h.baseUrl, "POST", "/api/sessions/s1/undo", {
      keepFiles: true,
    });
    assert.equal(undo.status, 200);
    assert.equal(undo.json.record.id, "u1");
    assert.equal(undo.json.session.id, "s1");

    const redo = await jsonRequest(h.baseUrl, "POST", "/api/sessions/s1/redo");
    assert.equal(redo.status, 200);
    assert.equal(redo.json.session.id, "s1");

    const nav = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/tree/navigate",
      { entryId: "e1", summarize: true, instructions: "brief" },
    );
    assert.equal(nav.status, 200);
    assert.equal(nav.json.session.id, "s1");

    const label = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/tree/label",
      { entryId: "e1", label: "checkpoint" },
    );
    assert.equal(label.status, 200);
    assert.equal(label.json.session.id, "s1");

    const forked = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/fork",
      {
        entryId: "e1",
      },
    );
    assert.equal(forked.status, 201);
    assert.equal(forked.json.session.id, "s1-fork");

    const cloned = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/clone",
    );
    assert.equal(cloned.status, 201);
    assert.equal(cloned.json.session.id, "s1-clone");

    const workspace = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/workspace",
      { path: "/tmp/other-ws" },
    );
    assert.equal(workspace.status, 200);
    assert.equal(workspace.json.session.workspace, "/tmp/other-ws");

    const resumed = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/resume",
      { from: "e1" },
    );
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.session.id, "s1");
    assert.deepEqual(resumed.json.events, []);

    const attached = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/attachments",
      { id: "a1", name: "hello.txt", mime: "text/plain", data: "aGVsbG8=" },
    );
    assert.equal(attached.status, 200);
    assert.equal(attached.json.attachment.name, "hello.txt");

    const removed = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/attachments/remove",
      { path: "/tmp/ws/.attachments/hello.txt" },
    );
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.json, { ok: true });

    const skill = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/skill",
      {
        name: "review",
        extra: "focus on auth",
      },
    );
    assert.equal(skill.status, 200);
    assert.equal(skill.json.session.id, "s1");

    const cmd = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/commands/my%3Acmd",
      { args: "--flag" },
    );
    assert.equal(cmd.status, 200);
    assert.deepEqual(cmd.json, { output: "cmd:my:cmd:--flag" });

    const diff = await jsonRequest(h.baseUrl, "POST", "/api/sessions/s1/diff", {
      stat: true,
      path: "src/index.ts",
    });
    assert.equal(diff.status, 200);
    assert.equal(diff.json.text, "diff --git a/x b/x");

    const exported = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/export",
      { format: "json", redact: true, force: false },
    );
    assert.equal(exported.status, 200);
    assert.deepEqual(exported.json, {
      content: "# Transcript",
      filename: "s1.json",
    });
  } finally {
    await h.close();
  }
});

test("all 25 catalog routes work including LSP 409 conflict while a turn is running", async () => {
  const h = await startHarness();
  try {
    const models = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/models?workspace=%2Ftmp%2Fws&refresh=true",
    );
    assert.equal(models.status, 200);
    assert.equal(models.json.models.length, 1);
    assert.deepEqual(h.calls.find((c) => c.name === "listModels")?.args, [
      "/tmp/ws",
      true,
    ]);

    const providers = await jsonRequest(h.baseUrl, "GET", "/api/providers");
    assert.equal(providers.status, 200);
    assert.equal(providers.json.providers[0].id, "fake");

    const connected = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/providers/connect",
      { id: "openai", apiKey: "sk-test" },
    );
    assert.equal(connected.status, 200);
    assert.equal(connected.json.provider, "openai");

    const agents = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/agents?workspace=/w",
    );
    assert.equal(agents.status, 200);
    assert.equal(agents.json.agents[0].name, "coder");

    const skills = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/skills?workspace=/w",
    );
    assert.equal(skills.status, 200);
    assert.equal(skills.json.skills[0].name, "review");

    const commands = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/commands?workspace=/w",
    );
    assert.equal(commands.status, 200);
    assert.equal(commands.json.extensionCommands[0].name, "hello");

    const mcp = await jsonRequest(h.baseUrl, "GET", "/api/mcp");
    assert.equal(mcp.status, 200);
    assert.equal(mcp.json.servers[0].name, "fs");

    const mcpEnabled = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/mcp/fs/enabled",
      { enabled: false },
    );
    assert.equal(mcpEnabled.status, 200);
    assert.equal(mcpEnabled.json.servers[0].enabled, false);

    const mcpReconnect = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/mcp/fs/reconnect",
    );
    assert.equal(mcpReconnect.status, 200);
    assert.equal(mcpReconnect.json.servers[0].state, "connected");

    const ext = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/extensions?workspace=/w&format=json",
    );
    assert.equal(ext.status, 200);
    assert.deepEqual(ext.json, {
      report: "ext-report",
      doctor: "ext-doctor",
      doctorJson: "{}",
    });

    const extReload = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/extensions/reload",
    );
    assert.equal(extReload.status, 200);
    assert.deepEqual(extReload.json, { ok: true });

    const trust = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/workspaces/trust",
      {
        workspace: "/tmp/ws",
        decision: "allow",
      },
    );
    assert.equal(trust.status, 200);
    assert.deepEqual(trust.json, { ok: true });

    const doctor = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/doctor?sessionId=s1",
    );
    assert.equal(doctor.status, 200);
    assert.deepEqual(doctor.json, { text: "doctor:s1" });

    const dirs = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/directories?path=/tmp",
    );
    assert.equal(dirs.status, 200);
    assert.equal(dirs.json.listing.path, "/tmp");

    const pick = await jsonRequest(h.baseUrl, "POST", "/api/workspace/pick");
    assert.equal(pick.status, 200);
    assert.deepEqual(pick.json, { path: "/tmp/picked" });

    const usage = await jsonRequest(h.baseUrl, "GET", "/api/usage");
    assert.equal(usage.status, 200);
    assert.equal(usage.json.breakdown[0].key, "fake:fake-model");

    const telemetry = await jsonRequest(h.baseUrl, "POST", "/api/telemetry", {
      args: "status",
    });
    assert.equal(telemetry.status, 200);
    assert.deepEqual(telemetry.json, { lines: ["telemetry:status"] });

    const tools = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/tools?sessionId=s1",
    );
    assert.equal(tools.status, 200);
    assert.equal(tools.json.disabledCount, 1);

    const toolToggle = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/tools/bash/enabled",
      { enabled: true, sessionId: "s1" },
    );
    assert.equal(toolToggle.status, 200);
    assert.equal(toolToggle.json.disabledCount, 0);

    // LSP get + post when idle
    const lspGet = await jsonRequest(h.baseUrl, "GET", "/api/lsp");
    assert.equal(lspGet.status, 200);
    assert.deepEqual(lspGet.json, { enabled: false });

    const lspSet = await jsonRequest(h.baseUrl, "POST", "/api/lsp", {
      enabled: true,
    });
    assert.equal(lspSet.status, 200);
    assert.deepEqual(lspSet.json, { enabled: true });

    // LSP post while an open session is running -> 409
    const runningHost = createMockHost("s-running", h.calls, { running: true });
    h.hosts.set("s-running", runningHost);
    const lspBusy = await jsonRequest(h.baseUrl, "POST", "/api/lsp", {
      enabled: false,
    });
    assert.equal(lspBusy.status, 409);
    assert.equal(
      lspBusy.json.error.message,
      "cannot change LSP while a turn is running",
    );
    h.hosts.delete("s-running");

    // Subagents
    const subagents = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/subagents?sessionId=s1",
    );
    assert.equal(subagents.status, 200);
    assert.equal(subagents.json.subagents[0].id, "task-1");

    const transcript = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/subagents/task-1/transcript?sessionId=s1",
    );
    assert.equal(transcript.status, 200);
    assert.equal(transcript.json.transcript.taskId, "task-1");

    const missingTranscript = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/subagents/missing/transcript?sessionId=s1",
    );
    assert.equal(missingTranscript.status, 404);
    assert.equal(missingTranscript.json.error.code, "not_found");

    const stopOne = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/subagents/task-1/stop?sessionId=s1",
    );
    assert.equal(stopOne.status, 200);
    assert.deepEqual(stopOne.json, { ok: true });

    const stopAll = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/subagents/stop?sessionId=s1",
    );
    assert.equal(stopAll.status, 200);
    assert.deepEqual(stopAll.json, { ok: true });
  } finally {
    await h.close();
  }
});

test("terminal routes handle lifecycle, ownership, and error event publication", async () => {
  const h = await startHarness();
  try {
    // POST /api/sessions/:id/terminals -> 201 + checkTerminalAccess called
    const created = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/terminals",
      { id: "t1", cols: 100, rows: 30 },
    );
    assert.equal(created.status, 201);
    assert.equal(created.json.terminal.id, "t1");
    assert.equal(created.json.terminal.cols, 100);
    assert.ok(h.calls.some((c) => c.name === "host(s1).checkTerminalAccess"));

    // GET /api/sessions/:id/terminals
    const list = await jsonRequest(
      h.baseUrl,
      "GET",
      "/api/sessions/s1/terminals",
    );
    assert.equal(list.status, 200);
    assert.equal(list.json.terminals.length, 1);

    // POST attach
    const attached = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/terminals/t1/attach",
      { subscriberId: "sub-1", attachmentId: "att-1", cursor: 0 },
    );
    assert.equal(attached.status, 200);
    assert.deepEqual(attached.json, {
      role: "controller",
      cols: 100,
      rows: 30,
      replayFrom: 0,
      capped: false,
    });

    // POST input
    const input = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/terminals/t1/input",
      {
        subscriberId: "sub-1",
        attachmentId: "att-1",
        data: "ls\n",
        cols: 100,
        rows: 30,
      },
    );
    assert.equal(input.status, 200);
    assert.deepEqual(input.json, { ok: true });

    // POST resize
    const resize = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/terminals/t1/resize",
      { subscriberId: "sub-1", attachmentId: "att-1", cols: 120, rows: 40 },
    );
    assert.equal(resize.status, 200);
    assert.deepEqual(resize.json, { ok: true });

    // POST takeover
    const takeover = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/terminals/t1/takeover",
      { subscriberId: "sub-2", attachmentId: "att-2" },
    );
    assert.equal(takeover.status, 200);
    assert.deepEqual(takeover.json, { ok: true });

    // POST detach
    const detach = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/terminals/t1/detach",
      { subscriberId: "sub-2", attachmentId: "att-2" },
    );
    assert.equal(detach.status, 200);
    assert.deepEqual(detach.json, { ok: true });

    // Cross-session terminal isolation -> 404
    h.hosts.set("s2", createMockHost("s2", h.calls));
    const crossSession = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s2/terminals/t1/input",
      { subscriberId: "sub-1", attachmentId: "att-1", data: "whoami\n" },
    );
    assert.equal(crossSession.status, 404);
    assert.equal(crossSession.json.error.code, "not_found");

    // Error on create (access denied -> 403) publishes SSE error event
    h.publishedEvents.length = 0;
    h.hosts.set(
      "s-denied",
      createMockHost("s-denied", h.calls, {
        checkTerminalAccess: async () => {
          throw new Error("terminal approval was denied");
        },
      }),
    );
    const denied = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s-denied/terminals",
      { id: "t-denied" },
    );
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error.code, "forbidden");
    assert.equal(h.publishedEvents.length, 1);
    assert.deepEqual(h.publishedEvents[0], {
      type: "error",
      sessionId: "s-denied",
      data: {
        sessionId: "s-denied",
        id: "t-denied",
        message: "terminal approval was denied",
      },
    });

    // Error on input (belongs to another tab -> 409) publishes SSE error event
    h.publishedEvents.length = 0;
    const origWrite = h.deps.terminals.write;
    h.deps.terminals.write = async () => {
      throw new Error("terminal session belongs to another tab");
    };
    const conflict = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/terminals/t1/input",
      { subscriberId: "sub-1", attachmentId: "att-1", data: "x" },
    );
    h.deps.terminals.write = origWrite;
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error.code, "conflict");
    assert.equal(h.publishedEvents.length, 1);
    assert.equal(h.publishedEvents[0].type, "error");
    assert.deepEqual(h.publishedEvents[0].data, {
      sessionId: "s1",
      id: "t1",
      message: "terminal session belongs to another tab",
    });

    // Error on attach (unknown terminal -> 404) publishes SSE error event
    h.publishedEvents.length = 0;
    const origAttach = h.deps.terminals.attach;
    h.deps.terminals.attach = async () => {
      throw new Error("unknown terminal session");
    };
    const missingAttach = await jsonRequest(
      h.baseUrl,
      "POST",
      "/api/sessions/s1/terminals/t-ghost/attach",
      { subscriberId: "sub-1", attachmentId: "att-1", cursor: 0 },
    );
    h.deps.terminals.attach = origAttach;
    assert.equal(missingAttach.status, 404);
    assert.equal(missingAttach.json.error.code, "not_found");
    assert.equal(h.publishedEvents.length, 1);
    assert.equal((h.publishedEvents[0].data as { id: string }).id, "t-ghost");

    // DELETE /api/sessions/:id/terminals/:terminalId
    const deleted = await jsonRequest(
      h.baseUrl,
      "DELETE",
      "/api/sessions/s1/terminals/t1",
    );
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.json, { ok: true });
  } finally {
    await h.close();
  }
});

test("error translation maps DaemonHttpError, SessionLockError, unknown Error, and 404 routes cleanly", async () => {
  const h = await startHarness();
  try {
    // Unknown route -> 404
    const notFound = await jsonRequest(h.baseUrl, "GET", "/api/does/not/exist");
    assert.equal(notFound.status, 404);
    assert.deepEqual(notFound.json, {
      error: { code: "not_found", message: "Route not found" },
    });

    // DaemonHttpError with action
    const origDoctor = h.deps.doctor;
    h.deps.doctor = async () => {
      throw new DaemonHttpError(409, "conflict", "Doctor busy", "Retry later.");
    };
    const typedErr = await jsonRequest(h.baseUrl, "GET", "/api/doctor");
    assert.equal(typedErr.status, 409);
    assert.deepEqual(typedErr.json, {
      error: {
        code: "conflict",
        message: "Doctor busy",
        action: "Retry later.",
      },
    });

    // SessionLockError (real instance) -> 409 session_locked
    h.deps.doctor = async () => {
      throw new SessionLockError("s-locked", {
        pid: 9999,
        host: "localhost",
        sessionId: "s-locked",
        startedAt: "2026-01-01T00:00:00.000Z",
      });
    };
    const lockErr = await jsonRequest(h.baseUrl, "GET", "/api/doctor");
    assert.equal(lockErr.status, 409);
    assert.equal(lockErr.json.error.code, "session_locked");
    assert.match(lockErr.json.error.message, /PID 9999/);

    // Duck-typed SessionLockError (name === "SessionLockError") -> 409 session_locked
    h.deps.doctor = async () => {
      const err = new Error("locked externally");
      err.name = "SessionLockError";
      throw err;
    };
    const duckLockErr = await jsonRequest(h.baseUrl, "GET", "/api/doctor");
    assert.equal(duckLockErr.status, 409);
    assert.deepEqual(duckLockErr.json, {
      error: { code: "session_locked", message: "locked externally" },
    });

    // Unknown Error -> 500 internal_error without leaking message or stack
    h.deps.doctor = async () => {
      throw new Error("SECRET_DB_PASSWORD=topsecret /etc/shadow");
    };
    const unknownErr = await jsonRequest(h.baseUrl, "GET", "/api/doctor");
    assert.equal(unknownErr.status, 500);
    assert.deepEqual(unknownErr.json, {
      error: { code: "internal_error", message: "Internal server error" },
    });
    assert.ok(!unknownErr.text.includes("SECRET_DB_PASSWORD"));
    assert.ok(!unknownErr.text.includes("at "));
    h.deps.doctor = origDoctor;
  } finally {
    await h.close();
  }
});
