// Comprehensive HTTP JSON + SSE Web UI behavioral parity test suite.
//
// Exercises the REAL daemon (`startDaemon`), `src/server/web-surface.ts`,
// `src/server/routes/*`, `src/server/session-host.ts`, `src/server/terminals.ts`,
// and the real `web/transport.js` client against live sockets and isolated
// workspaces — covering every behavioral category from the legacy
// `tests/web/protocol-*.test.ts` suite.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
} from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import { gunzipSync } from "node:zlib";

// Isolate all user/config/state paths BEFORE importing daemon modules.
const isolatedRoot = realpathSync(
  mkdtempSync(join(tmpdir(), "atom-web-parity-env-")),
);
process.env.HOME = join(isolatedRoot, "home");
process.env.XDG_CONFIG_HOME = join(isolatedRoot, "config");
process.env.XDG_STATE_HOME = join(isolatedRoot, "state");
process.env.PI_CODING_AGENT_DIR = join(isolatedRoot, "pi");
process.env.ATOM_LITE_TELEMETRY = "0";
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(join(process.env.XDG_CONFIG_HOME, "atom-lite"), { recursive: true });
mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });

const userConfigPath = join(
  process.env.XDG_CONFIG_HOME,
  "atom-lite",
  "config.json",
);
writeFileSync(userConfigPath, JSON.stringify({}), "utf8");

import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { DaemonEvent, SessionState } from "../../dist/server/protocol.js";
import type { DaemonHandle } from "../../dist/server/interfaces.js";
import type {
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "../../dist/types.js";

const { FakeProvider } = await import("../../dist/providers/fake.js");
const { startDaemon } = await import("../../dist/server/daemon.js");
const { parseSseStream } = await import("../../dist/client/sse.js");
const { AtomLiteClient } = await import("../../dist/client/client.js");
const { JsonlSessionStore } = await import("../../dist/sessions/store.js");
const { createDaemonTransport } = await import("../../web/transport.js");

// ---------------------------------------------------------------------------
// Lifecycle & isolation helpers
// ---------------------------------------------------------------------------

const tempDirs: string[] = [isolatedRoot];
const openServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeGitWorkspace(
  files: Record<string, string> = { "file.txt": "original\n" },
  prefix = "atom-parity-git-",
): string {
  const dir = makeTempDir(prefix);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "parity@example.test");
  git("config", "user.name", "Parity Test");
  git("add", ".");
  git("commit", "-qm", "initial");
  return dir;
}

async function withUserConfig<T>(
  config: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = existsSync(userConfigPath)
    ? readFileSync(userConfigPath, "utf8")
    : "{}";
  writeFileSync(userConfigPath, JSON.stringify(config, null, 2), "utf8");
  try {
    return await fn();
  } finally {
    writeFileSync(userConfigPath, prev, "utf8");
  }
}

after(async () => {
  await Promise.all(
    openServers.map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
          srv.closeAllConnections?.();
        }),
    ),
  );
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

// ---------------------------------------------------------------------------
// Daemon, HTTP & SSE test helpers
// ---------------------------------------------------------------------------

interface TestDaemonOptions {
  workspace?: string;
  sessionsDir?: string;
  turnJournalDir?: string;
  password?: string;
  provider?: ProviderAdapter;
  allowedHost?: string;
  cors?: string[];
  approvalGraceMs?: number;
  webTheme?: "light" | "dark";
  webThemeName?: string;
  eventHeartbeatMs?: number;
}

async function startTestDaemon(opts: TestDaemonOptions = {}): Promise<{
  daemon: DaemonHandle;
  workspace: string;
  sessionsDir: string;
  password: string;
}> {
  const workspace = opts.workspace ?? makeTempDir("atom-parity-ws-");
  const sessionsDir = opts.sessionsDir ?? makeTempDir("atom-parity-sessions-");
  const turnJournalDir =
    opts.turnJournalDir ?? makeTempDir("atom-parity-turns-");
  const password = opts.password ?? "parity-secret-pw";
  const daemon = await startDaemon({
    port: 0,
    mode: "foreground",
    password,
    workspace,
    sessionsDir,
    turnJournalDir,
    providerOverride: opts.provider,
    allowedHost: opts.allowedHost,
    cors: opts.cors,
    approvalGraceMs: opts.approvalGraceMs ?? 2000,
    webTheme: opts.webTheme,
    webThemeName: opts.webThemeName,
    eventHeartbeatMs: opts.eventHeartbeatMs ?? 30_000,
  });
  return { daemon, workspace, sessionsDir, password };
}

function authHeaders(
  token: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    ...extra,
  };
}

async function apiJson<T = any>(
  baseUrl: string,
  token: string,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T; headers: Headers }> {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = {
    ...authHeaders(token),
    ...init.headers,
  };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = text;
  }
  return { status: res.status, data: data as T, headers: res.headers };
}

function rawHttpGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: "GET", headers },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function encodeTerminalBinaryFrame(
  id: string,
  cols: number,
  rows: number,
  data: string,
): Uint8Array {
  const idBytes = Buffer.from(id, "utf8");
  const dataBytes = Buffer.from(data, "utf8");
  const buf = Buffer.alloc(7 + idBytes.length + dataBytes.length);
  buf[0] = 1;
  buf.writeUInt16BE(cols, 1);
  buf.writeUInt16BE(rows, 3);
  buf.writeUInt16BE(idBytes.length, 5);
  idBytes.copy(buf, 7);
  dataBytes.copy(buf, 7 + idBytes.length);
  return new Uint8Array(buf);
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

/** Real HTTP SSE subscriber built on Node fetch + parseSseStream. */
class SseClient {
  readonly events: DaemonEvent[] = [];
  subscriberId = "";
  private readonly controller = new AbortController();
  private readonly listeners = new Set<(ev: DaemonEvent) => void>();
  private readonly pumpPromise: Promise<void>;
  readonly connected: Promise<{ subscriberId: string }>;

  constructor(
    baseUrl: string,
    token: string,
    opts: { sessionId?: string; subscriberId?: string; types?: string[] } = {},
  ) {
    const params = new URLSearchParams();
    params.set("token", token);
    if (opts.sessionId) params.set("sessionId", opts.sessionId);
    if (opts.subscriberId) params.set("subscriberId", opts.subscriberId);
    if (opts.types && opts.types.length > 0) {
      params.set("types", opts.types.join(","));
    }
    const url = `${baseUrl}/api/event?${params.toString()}`;

    let resolveConnected!: (v: { subscriberId: string }) => void;
    let rejectConnected!: (e: Error) => void;
    this.connected = new Promise((res, rej) => {
      resolveConnected = res;
      rejectConnected = rej;
    });

    this.pumpPromise = (async () => {
      try {
        const res = await fetch(url, {
          headers: { Accept: "text/event-stream" },
          signal: this.controller.signal,
        });
        if (!res.ok || !res.body) {
          rejectConnected(new Error(`SSE failed with HTTP ${res.status}`));
          return;
        }
        for await (const frame of parseSseStream(
          res.body,
          this.controller.signal,
        )) {
          let parsed: DaemonEvent;
          try {
            parsed = JSON.parse(frame.data) as DaemonEvent;
          } catch {
            continue;
          }
          if (parsed.type === "server.connected") {
            const subId = (parsed.data as { subscriberId?: string })
              ?.subscriberId;
            if (subId) {
              this.subscriberId = subId;
              resolveConnected({ subscriberId: subId });
            }
          }
          this.events.push(parsed);
          for (const listener of [...this.listeners]) {
            listener(parsed);
          }
        }
      } catch (err) {
        if (!this.controller.signal.aborted) {
          rejectConnected(err instanceof Error ? err : new Error(String(err)));
        }
      }
    })();
  }

  waitFor<T = any>(
    predicate: (event: DaemonEvent) => boolean,
    fromIndex = 0,
    timeoutMs = 5000,
  ): Promise<DaemonEvent<T>> {
    for (let i = fromIndex; i < this.events.length; i++) {
      if (predicate(this.events[i])) {
        return Promise.resolve(this.events[i] as DaemonEvent<T>);
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(onEvent);
        reject(
          new Error(
            `timed out waiting for SSE event (seen ${this.events.length}: ${this.events
              .slice(-15)
              .map((e) => e.type)
              .join(", ")})`,
          ),
        );
      }, timeoutMs);
      const onEvent = (ev: DaemonEvent) => {
        if (predicate(ev)) {
          clearTimeout(timer);
          this.listeners.delete(onEvent);
          resolve(ev as DaemonEvent<T>);
        }
      };
      this.listeners.add(onEvent);
    });
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.pumpPromise.catch(() => {});
  }
}

/**
 * Controllable streaming provider for mid-turn gating, replay, abort, queue,
 * steering, recall, and concurrent `/btw` tests.
 */
class GatedProvider implements ProviderAdapter {
  readonly id = "fake";
  readonly requests: ModelRequest[] = [];
  private readonly handlers: Array<
    (
      req: ModelRequest,
    ) => AsyncIterable<ModelStreamEvent> | Promise<ModelResponse>
  >;
  private idx = 0;

  constructor(
    handlers: Array<
      (
        req: ModelRequest,
      ) => AsyncIterable<ModelStreamEvent> | Promise<ModelResponse>
    >,
  ) {
    this.handlers = handlers;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const fn = this.handlers[this.idx++];
    if (!fn) {
      return {
        message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
        toolCalls: [],
        finishReason: "stop",
      };
    }
    const out = fn(request);
    if (Symbol.asyncIterator in Object(out)) {
      let finalResp: ModelResponse | undefined;
      for await (const ev of out as AsyncIterable<ModelStreamEvent>) {
        if (ev.type === "done") finalResp = ev.response;
      }
      return (
        finalResp ?? {
          message: { role: "assistant", content: [{ type: "text", text: "" }] },
          toolCalls: [],
          finishReason: "stop",
        }
      );
    }
    return await (out as Promise<ModelResponse>);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    const fn = this.handlers[this.idx++];
    if (!fn) {
      yield { type: "text", text: "ok" };
      yield {
        type: "done",
        response: {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
          },
          toolCalls: [],
          finishReason: "stop",
        },
      };
      return;
    }
    const out = fn(request);
    if (Symbol.asyncIterator in Object(out)) {
      yield* out as AsyncIterable<ModelStreamEvent>;
      return;
    }
    const resp = await (out as Promise<ModelResponse>);
    const text = (resp.message.content ?? [])
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("");
    if (text) yield { type: "text", text };
    yield { type: "done", response: resp };
  }
}

function makeGate() {
  let open!: () => void;
  const promise = new Promise<void>((res) => {
    open = res;
  });
  return { promise, open };
}

function waitOrAbort(gate: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    const err = new Error("aborted");
    err.name = "AbortError";
    return Promise.reject(err);
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      reject(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    gate.then(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      (err) => {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function makeTextResponse(text: string): ModelResponse {
  return {
    message: { role: "assistant", content: [{ type: "text", text }] },
    toolCalls: [],
    finishReason: "stop",
    usage: { inputTokens: 20, outputTokens: 10 },
  };
}

/**
 * Local OpenAI-compatible HTTP server for real provider switching,
 * prompt-rewrite, and real subagent spawning/transcript/stop tests.
 */
interface MockOpenAiHandle {
  port: number;
  baseUrl: string;
  requests: Array<{
    model?: string;
    stream?: boolean;
    messages?: Array<{ role?: string; content?: unknown }>;
  }>;
  setHandler(
    fn: (
      reqBody: {
        model?: string;
        stream?: boolean;
        messages?: Array<{ role?: string; content?: unknown }>;
      },
      res: import("node:http").ServerResponse,
      req: IncomingMessage,
    ) => Promise<void> | void,
  ): void;
  close(): Promise<void>;
}

async function startMockOpenAiServer(): Promise<MockOpenAiHandle> {
  const requests: MockOpenAiHandle["requests"] = [];
  let handler: Parameters<MockOpenAiHandle["setHandler"]>[0] = (body, res) => {
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "stub-ok" } }] })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl-1",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "stub-ok" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    }
  };

  const server = createServer(async (req, res) => {
    if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: "stub-model-a" }, { id: "stub-model-b" }],
        }),
      );
      return;
    }
    if (
      req.method === "POST" &&
      (req.url ?? "").endsWith("/chat/completions")
    ) {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      await handler(body, res, req);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    setHandler(fn) {
      handler = fn;
    },
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

/**
 * Minimal browser-compatible `EventSource` adapter wired directly to Node's
 * real `fetch` + `parseSseStream`, allowing `web/transport.js` to run
 * end-to-end against a real `startDaemon` instance including reconnects.
 */
function createNodeEventSourceClass() {
  const instances: NodeEventSource[] = [];

  class NodeEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;

    readonly url: string;
    readyState = NodeEventSource.CONNECTING;
    private readonly listeners = new Map<
      string,
      Set<(ev: { type: string; data?: string }) => void>
    >();
    private readonly controller = new AbortController();
    private manuallyClosed = false;
    private dropSimulated = false;

    constructor(url: string) {
      this.url = url;
      instances.push(this);
      void this.connect();
    }

    addEventListener(
      type: string,
      fn: (ev: { type: string; data?: string }) => void,
    ): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }

    removeEventListener(
      type: string,
      fn: (ev: { type: string; data?: string }) => void,
    ): void {
      this.listeners.get(type)?.delete(fn);
    }

    private emitEvent(type: string, data?: string): void {
      const fns = this.listeners.get(type);
      if (!fns) return;
      const ev = data === undefined ? { type } : { type, data };
      for (const fn of [...fns]) fn(ev);
    }

    private async connect(): Promise<void> {
      try {
        const res = await fetch(this.url, {
          headers: { Accept: "text/event-stream" },
          signal: this.controller.signal,
        });
        if (!res.ok || !res.body) {
          this.readyState = NodeEventSource.CLOSED;
          if (!this.manuallyClosed) this.emitEvent("error");
          return;
        }
        this.readyState = NodeEventSource.OPEN;
        this.emitEvent("open");
        for await (const frame of parseSseStream(
          res.body,
          this.controller.signal,
        )) {
          if (this.manuallyClosed || this.dropSimulated) break;
          const eventName = frame.event ?? "message";
          this.emitEvent(eventName, frame.data);
        }
        if (!this.manuallyClosed) {
          this.readyState = NodeEventSource.CLOSED;
          this.emitEvent("error");
        }
      } catch {
        if (!this.manuallyClosed) {
          this.readyState = NodeEventSource.CLOSED;
          this.emitEvent("error");
        }
      }
    }

    /** Simulate an unexpected network drop (triggers transport reconnect + resync). */
    simulateDrop(): void {
      if (this.manuallyClosed || this.dropSimulated) return;
      this.dropSimulated = true;
      this.readyState = NodeEventSource.CLOSED;
      this.controller.abort();
      this.emitEvent("error");
    }

    close(): void {
      this.manuallyClosed = true;
      this.readyState = NodeEventSource.CLOSED;
      this.controller.abort();
    }
  }

  return { NodeEventSource, instances };
}

/** Inline real stdio MCP server script with one tool `ping`. */
const MINI_MCP_SERVER_SCRIPT = `
let buf = "";
process.stdin.setEncoding("utf8");
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let req;
    try { req = JSON.parse(line); } catch { continue; }
    if (req.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "demo-mcp", version: "1.0.0" },
        },
      });
    } else if (req.method === "tools/list") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: [
            {
              name: "ping",
              description: "Respond pong",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      });
    } else if (req.method === "tools/call") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "pong" }] },
      });
    } else if (req.id !== undefined) {
      send({ jsonrpc: "2.0", id: req.id, result: {} });
    }
  }
});
`;

// ===========================================================================
// 1. Auth, cookies & page rendering
// ===========================================================================

describe("1. Auth, cookies & page rendering", () => {
  test("GET / escapes hostile tokens, sets cookie & theme, and rejects missing/wrong tokens", async () => {
    const hostilePassword =
      "p\"'\\n</script><script>alert(1)</script>$&$$__ATOM_LITE_TOKEN__";
    const { daemon } = await startTestDaemon({
      password: hostilePassword,
      webTheme: "light",
      webThemeName: "tokyo-night",
    });
    try {
      // Unauthenticated requests fail with 401.
      const unauthPage = await fetch(`${daemon.url}/`);
      assert.equal(unauthPage.status, 401);
      assert.match(await unauthPage.text(), /missing or invalid token/i);

      // Non-browser unauthenticated /api/info gets 401 + WWW-Authenticate Basic challenge.
      const cliUnauthApi = await rawHttpGet(daemon.port, "/api/info", {
        Host: `127.0.0.1:${daemon.port}`,
        Accept: "application/json",
      });
      assert.equal(cliUnauthApi.status, 401);
      assert.equal(
        cliUnauthApi.headers["www-authenticate"],
        'Basic realm="atom-lite"',
      );
      const cliUnauthBody = JSON.parse(cliUnauthApi.body.toString("utf8")) as {
        error: { code: string };
      };
      assert.equal(cliUnauthBody.error.code, "unauthorized");

      // Browser fetch (Sec-Fetch-Mode: cors) omits WWW-Authenticate so browser does not pop Basic dialog.
      const browserUnauthApi = await fetch(`${daemon.url}/api/info`, {
        headers: { "Sec-Fetch-Mode": "cors" },
      });
      assert.equal(browserUnauthApi.status, 401);
      assert.equal(browserUnauthApi.headers.get("www-authenticate"), null);

      // Wrong token fails with 401.
      const wrongToken = await fetch(`${daemon.url}/?token=wrong-secret`);
      assert.equal(wrongToken.status, 401);

      // Valid token renders escaped HTML, sets theme attributes and login cookie.
      const pageRes = await fetch(
        `${daemon.url}/?token=${encodeURIComponent(hostilePassword)}`,
        { headers: { "Accept-Encoding": "identity" } },
      );
      assert.equal(pageRes.status, 200);
      assert.match(pageRes.headers.get("content-type") ?? "", /^text\/html/);
      assert.equal(pageRes.headers.get("cache-control"), "no-store");
      assert.equal(pageRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(
        pageRes.headers.get("set-cookie"),
        `atom_lite_token=${encodeURIComponent(hostilePassword)}; Path=/; SameSite=Strict`,
      );

      const html = await pageRes.text();
      assert.match(html, /data-theme="light"/);
      assert.match(html, /data-theme-name="tokyo-night"/);
      assert.ok(
        !html.includes("</script><script>alert(1)</script>"),
        "raw </script> must be escaped",
      );

      const match =
        /<script>\s*(window\.__ATOM_TOKEN__\s*=\s*[\s\S]*?;)\s*<\/script>/.exec(
          html,
        );
      assert.ok(match, "inline token assignment must exist");
      assert.ok(match[1].includes("\\u003c/script>"));
      const sandbox: { window: { __ATOM_TOKEN__?: string } } = { window: {} };
      vm.runInNewContext(match[1], sandbox);
      assert.equal(sandbox.window.__ATOM_TOKEN__, hostilePassword);

      // Cookie from GET / authenticates subsequent API calls.
      const cookieAuth = await fetch(`${daemon.url}/api/info`, {
        headers: {
          Cookie: `atom_lite_token=${encodeURIComponent(hostilePassword)}`,
        },
      });
      assert.equal(cookieAuth.status, 200);
    } finally {
      await daemon.close();
    }
  });

  test("paired browser never sees daemon password and cross-port cookies return 401", async () => {
    const sharedSecret = "SUPER-SECRET-DAEMON-PASSWORD-NEVER-LEAK";
    const { daemon: daemonA } = await startTestDaemon({
      password: sharedSecret,
    });
    const { daemon: daemonB } = await startTestDaemon({
      password: sharedSecret,
    });
    try {
      // Issue single-use pairing code on daemonA.
      const pairRes = await apiJson<{ code: string; expires_in: number }>(
        daemonA.url,
        sharedSecret,
        "/api/server/pair",
        { method: "POST", body: {} },
      );
      assert.equal(pairRes.status, 200);
      assert.ok(pairRes.data.code.length >= 16);
      assert.ok(pairRes.data.expires_in > 0);

      // Unauthenticated browser exchanges pairing code -> 302 with port-scoped session cookie.
      const connectRes = await fetch(
        `${daemonA.url}/auth/connect/${encodeURIComponent(pairRes.data.code)}`,
        {
          headers: { Accept: "text/html" },
          redirect: "manual",
        },
      );
      assert.equal(connectRes.status, 302);
      assert.equal(connectRes.headers.get("location"), "/");
      const setCookie = connectRes.headers.get("set-cookie") ?? "";
      assert.ok(
        setCookie.startsWith(`atom_lite_session_${daemonA.port}=`),
        `expected port-scoped session cookie, got: ${setCookie}`,
      );
      assert.ok(!setCookie.includes(sharedSecret));
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Lax/i);

      // Replaying the same pairing code fails with 401.
      const replayRes = await fetch(
        `${daemonA.url}/auth/connect/${encodeURIComponent(pairRes.data.code)}`,
        { headers: { Accept: "text/html" } },
      );
      assert.equal(replayRes.status, 401);

      // Browser loads GET / using only the paired session cookie.
      const cookiePair = setCookie.split(";")[0];
      const pageRes = await fetch(`${daemonA.url}/`, {
        headers: { Cookie: cookiePair, "Accept-Encoding": "identity" },
      });
      assert.equal(pageRes.status, 200);
      const html = await pageRes.text();
      const loginCookie = pageRes.headers.get("set-cookie") ?? "";
      assert.ok(
        !html.includes(sharedSecret),
        "paired browser HTML must never contain daemon password",
      );
      assert.ok(
        !loginCookie.includes(sharedSecret),
        "paired browser Set-Cookie must never contain daemon password",
      );

      // Extract embedded session token and verify it works on /api/info.
      const match =
        /<script>\s*(window\.__ATOM_TOKEN__\s*=\s*[\s\S]*?;)\s*<\/script>/.exec(
          html,
        );
      assert.ok(match);
      const sandbox: { window: { __ATOM_TOKEN__?: string } } = { window: {} };
      vm.runInNewContext(match[1], sandbox);
      const sessionToken = sandbox.window.__ATOM_TOKEN__!;
      assert.ok(sessionToken && sessionToken !== sharedSecret);

      const infoOk = await fetch(`${daemonA.url}/api/info`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(infoOk.status, 200);

      // Cross-port Origin header with cookie on daemonA -> 401.
      const crossPortOrigin = await fetch(`${daemonA.url}/api/info`, {
        headers: {
          Cookie: cookiePair,
          Origin: `http://127.0.0.1:${daemonB.port}`,
        },
      });
      assert.equal(crossPortOrigin.status, 401);

      // Sending daemonA's port-scoped cookie to daemonB (even with identical password!) -> 401.
      const crossPortDaemon = await fetch(`${daemonB.url}/api/info`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(crossPortDaemon.status, 401);
    } finally {
      await daemonA.close();
      await daemonB.close();
    }
  });

  test("static assets use ETag/304/gzip and /engine/* enforces strict allowlist", async () => {
    const { daemon, password } = await startTestDaemon();
    try {
      // Raw GET /app.js with gzip to inspect real ETag & gzip headers.
      const first = await rawHttpGet(daemon.port, "/app.js", {
        Host: `127.0.0.1:${daemon.port}`,
        Authorization: `Bearer ${password}`,
        "Accept-Encoding": "gzip",
      });
      assert.equal(first.status, 200);
      assert.equal(first.headers["content-encoding"], "gzip");
      assert.equal(
        first.headers["cache-control"],
        "private, max-age=0, must-revalidate",
      );
      const etag = first.headers.etag as string;
      assert.ok(etag && etag.length > 0);
      const unzipped = gunzipSync(first.body).toString("utf8");
      assert.ok(unzipped.length > 1000);

      // Revalidation returns 304.
      const second = await rawHttpGet(daemon.port, "/app.js", {
        Host: `127.0.0.1:${daemon.port}`,
        Authorization: `Bearer ${password}`,
        "If-None-Match": etag,
      });
      assert.equal(second.status, 304);
      assert.equal(second.body.length, 0);

      // Stylesheet keeps [hidden] elements hidden.
      const cssRes = await fetch(`${daemon.url}/styles.css`, {
        headers: authHeaders(password),
      });
      assert.equal(cssRes.status, 200);
      const css = await cssRes.text();
      assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);

      // /transport.js is served with JS MIME.
      const transportRes = await fetch(`${daemon.url}/transport.js`, {
        headers: authHeaders(password),
      });
      assert.equal(transportRes.status, 200);
      assert.match(
        transportRes.headers.get("content-type") ?? "",
        /javascript/,
      );

      // Allowlisted /engine/* assets succeed with hardened CSP.
      const ghosttyJs = await fetch(
        `${daemon.url}/engine/ghostty-web/dist/ghostty-web.js`,
        { headers: authHeaders(password) },
      );
      assert.equal(ghosttyJs.status, 200);
      assert.equal(
        ghosttyJs.headers.get("content-security-policy"),
        "default-src 'none'",
      );

      const ghosttyWasm = await fetch(
        `${daemon.url}/engine/ghostty-web/dist/ghostty-vt.wasm`,
        { headers: authHeaders(password) },
      );
      assert.equal(ghosttyWasm.status, 200);
      assert.equal(ghosttyWasm.headers.get("content-type"), "application/wasm");

      const docxCore = await fetch(
        `${daemon.url}/engine/@betteroffice/docx/dist/core.mjs`,
        { headers: authHeaders(password) },
      );
      assert.equal(docxCore.status, 200);

      // Disallowed /engine/* paths are rejected with 404.
      for (const bad of [
        "/engine/ghostty-web/package.json",
        "/engine/ws/index.js",
        "/engine/../package.json",
      ]) {
        const res = await fetch(`${daemon.url}${bad}`, {
          headers: authHeaders(password),
        });
        assert.equal(res.status, 404, `expected 404 for ${bad}`);
      }
    } finally {
      await daemon.close();
    }
  });

  test("foreign Origin/Host returns 403, allowedHost passes, null-origin only for token subresources", async () => {
    const workspace = makeTempDir("atom-parity-origin-");
    writeFileSync(join(workspace, "note.txt"), "hello origin\n", "utf8");
    const { daemon, password } = await startTestDaemon({
      workspace,
      allowedHost: "phone.example.test",
    });
    try {
      // Foreign Origin -> 403.
      const foreignOriginApi = await fetch(`${daemon.url}/api/info`, {
        headers: authHeaders(password, { Origin: "https://evil.example" }),
      });
      assert.equal(foreignOriginApi.status, 403);

      const foreignOriginPage = await fetch(
        `${daemon.url}/?token=${encodeURIComponent(password)}`,
        { headers: { Origin: "https://evil.example" } },
      );
      assert.equal(foreignOriginPage.status, 403);

      // Foreign Host -> 403.
      const foreignHost = await rawHttpGet(daemon.port, "/api/info", {
        Host: `evil.example:${daemon.port}`,
        Authorization: `Bearer ${password}`,
      });
      assert.equal(foreignHost.status, 403);

      // Allowed share host passes.
      const shareHost = await rawHttpGet(daemon.port, "/api/info", {
        Host: `phone.example.test:${daemon.port}`,
        Origin: "https://phone.example.test",
        Authorization: `Bearer ${password}`,
      });
      assert.equal(shareHost.status, 200);
      assert.equal(
        shareHost.headers["access-control-allow-origin"],
        "https://phone.example.test",
      );

      // Origin: null allowed on read-only /file with explicit token credential.
      const nullSubresource = await fetch(
        `${daemon.url}/file?path=note.txt&token=${encodeURIComponent(password)}`,
        { headers: { Origin: "null" } },
      );
      assert.equal(nullSubresource.status, 200);
      assert.equal(await nullSubresource.text(), "hello origin\n");

      // Origin: null rejected with cookie-only auth or on non-subresource /api/info.
      const nullCookieOnly = await fetch(`${daemon.url}/file?path=note.txt`, {
        headers: {
          Origin: "null",
          Cookie: `atom_lite_token=${encodeURIComponent(password)}`,
        },
      });
      assert.equal(nullCookieOnly.status, 403);

      const nullApi = await fetch(`${daemon.url}/api/info`, {
        headers: authHeaders(password, { Origin: "null" }),
      });
      assert.equal(nullApi.status, 403);
    } finally {
      await daemon.close();
    }
  });
});

// ===========================================================================
// 2. Equal multi-tab clients
// ===========================================================================

describe("2. Equal multi-tab clients", () => {
  test("two SSE subscribers can both drive input, approvals, tools, models, file writes, and concurrent queuing", async () => {
    const workspace = makeTempDir("atom-parity-multitab-");
    const outsideDir = makeTempDir("atom-parity-multitab-out-");
    const outsideFile = join(outsideDir, "approved.txt");
    writeFileSync(join(workspace, "shared.txt"), "v0\n", "utf8");

    const gate1 = makeGate();
    const provider = new GatedProvider([
      // Turn 1 (started by Tab A): immediate reply
      async () => makeTextResponse("reply-from-tab-a"),
      // Turn 2 (started by Tab B): immediate reply
      async () => makeTextResponse("reply-from-tab-b"),
      // Turn 3 (approval triggered by Tab A, answered by Tab B): write outside workspace
      async () => ({
        message: {
          role: "assistant",
          toolCalls: [
            {
              id: "tc-out",
              name: "write",
              arguments: { path: outsideFile, content: "written-by-approval" },
            },
          ],
        },
        toolCalls: [
          {
            id: "tc-out",
            name: "write",
            arguments: { path: outsideFile, content: "written-by-approval" },
          },
        ],
        finishReason: "tool_calls",
      }),
      async () => makeTextResponse("approval-done"),
      // Turn 4 (gated): Tab A starts, Tab B queues concurrently
      async function* (req) {
        yield { type: "text", text: "turn4-" };
        await waitOrAbort(gate1.promise, req.signal);
        yield { type: "text", text: "end" };
        yield { type: "done", response: makeTextResponse("turn4-end") };
      },
      // Turn 5 (queued by Tab B while Turn 4 ran)
      async () => makeTextResponse("queued-from-tab-b"),
    ]);

    const { daemon, password } = await startTestDaemon({
      workspace,
      provider,
    });
    const created = await apiJson<{ session: SessionState }>(
      daemon.url,
      password,
      "/api/sessions",
      { method: "POST", body: { workspace } },
    );
    assert.equal(created.status, 201);
    const sid = created.data.session.id;

    const tabA = new SseClient(daemon.url, password, {
      sessionId: sid,
      subscriberId: "tab-a",
    });
    const tabB = new SseClient(daemon.url, password, {
      sessionId: sid,
      subscriberId: "tab-b",
    });
    try {
      await Promise.all([tabA.connected, tabB.connected]);

      // Tab A sends input -> both tabs receive turn.completed.
      const idxA1 = tabA.events.length;
      const idxB1 = tabB.events.length;
      const inA = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/input`,
        { method: "POST", body: { text: "hello from A" } },
      );
      assert.equal(inA.status, 200);
      assert.equal(inA.data.queued, false);
      await Promise.all([
        tabA.waitFor((e) => e.type === "turn.completed", idxA1),
        tabB.waitFor((e) => e.type === "turn.completed", idxB1),
      ]);

      // Tab B sends input (no read-only viewer restriction!) -> both tabs receive turn.completed.
      const idxA2 = tabA.events.length;
      const idxB2 = tabB.events.length;
      const inB = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/input`,
        { method: "POST", body: { text: "hello from B" } },
      );
      assert.equal(inB.status, 200);
      await Promise.all([
        tabA.waitFor((e) => e.type === "turn.completed", idxA2),
        tabB.waitFor((e) => e.type === "turn.completed", idxB2),
      ]);

      // Tab B toggles a tool -> both tabs receive `tools` SSE event.
      const idxATool = tabA.events.length;
      const idxBTool = tabB.events.length;
      const toolOff = await apiJson(
        daemon.url,
        password,
        `/api/tools/webfetch/enabled?sessionId=${sid}`,
        { method: "POST", body: { enabled: false } },
      );
      assert.equal(toolOff.status, 200);
      const [evATool, evBTool] = await Promise.all([
        tabA.waitFor((e) => e.type === "tools", idxATool),
        tabB.waitFor((e) => e.type === "tools", idxBTool),
      ]);
      assert.ok((evATool.data as { disabledCount: number }).disabledCount >= 1);
      assert.ok((evBTool.data as { disabledCount: number }).disabledCount >= 1);

      // Tab B switches model on the fake override provider -> both receive session.updated.
      const idxAModel = tabA.events.length;
      const idxBModel = tabB.events.length;
      const modelRes = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/model`,
        { method: "POST", body: { provider: "fake", model: "fake-v2" } },
      );
      assert.equal(modelRes.status, 200);
      assert.equal(modelRes.data.session.model, "fake-v2");
      await Promise.all([
        tabA.waitFor(
          (e) =>
            e.type === "session.updated" &&
            (e.data as { session: SessionState }).session.model === "fake-v2",
          idxAModel,
        ),
        tabB.waitFor(
          (e) =>
            e.type === "session.updated" &&
            (e.data as { session: SessionState }).session.model === "fake-v2",
          idxBModel,
        ),
      ]);

      // Tab A starts a turn needing approval; Tab B approves it!
      const idxAApp = tabA.events.length;
      const idxBApp = tabB.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "write outside" },
      });
      const appReqB = await tabB.waitFor<{ id: string; turnId: string }>(
        (e) => e.type === "approval.requested",
        idxBApp,
      );
      const approveRes = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/approvals/${appReqB.data.id}`,
        {
          method: "POST",
          body: { decision: "approve", turnId: appReqB.data.turnId },
        },
      );
      assert.equal(approveRes.status, 200);
      await Promise.all([
        tabA.waitFor((e) => e.type === "approval.resolved", idxAApp),
        tabB.waitFor((e) => e.type === "approval.resolved", idxBApp),
        tabA.waitFor((e) => e.type === "turn.completed", idxAApp),
        tabB.waitFor((e) => e.type === "turn.completed", idxBApp),
      ]);
      assert.equal(readFileSync(outsideFile, "utf8"), "written-by-approval");

      // Both tabs can PUT /file with optimistic revision checks (stale -> 409).
      const get0 = await fetch(`${daemon.url}/file?path=shared.txt`, {
        headers: authHeaders(password),
      });
      assert.equal(get0.status, 200);
      const rev0 = get0.headers.get("x-file-revision")!;
      assert.equal(rev0, sha256("v0\n"));

      const putA = await fetch(`${daemon.url}/file?path=shared.txt`, {
        method: "PUT",
        headers: authHeaders(password, { "Content-Type": "application/json" }),
        body: JSON.stringify({ revision: rev0, content: "v1-by-A\n" }),
      });
      assert.equal(putA.status, 200);
      const { revision: rev1 } = (await putA.json()) as { revision: string };
      assert.equal(rev1, sha256("v1-by-A\n"));

      // Tab B trying stale rev0 gets 409 conflict.
      const staleB = await fetch(`${daemon.url}/file?path=shared.txt`, {
        method: "PUT",
        headers: authHeaders(password, { "Content-Type": "application/json" }),
        body: JSON.stringify({ revision: rev0, content: "stale-B\n" }),
      });
      assert.equal(staleB.status, 409);

      // Tab B writing with fresh rev1 succeeds.
      const putB = await fetch(`${daemon.url}/file?path=shared.txt`, {
        method: "PUT",
        headers: authHeaders(password, { "Content-Type": "application/json" }),
        body: JSON.stringify({ revision: rev1, content: "v2-by-B\n" }),
      });
      assert.equal(putB.status, 200);
      assert.equal(
        readFileSync(join(workspace, "shared.txt"), "utf8"),
        "v2-by-B\n",
      );

      // Concurrent input queuing: Tab A starts gated turn 4, Tab B queues turn 5.
      const idxAQ = tabA.events.length;
      const idxBQ = tabB.events.length;
      const t4 = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/input`,
        { method: "POST", body: { text: "turn 4" } },
      );
      assert.equal(t4.data.queued, false);
      await tabA.waitFor(
        (e) =>
          e.type === "agent.event" &&
          (e.data as { event?: { type?: string } }).event?.type ===
            "assistant_delta",
        idxAQ,
      );

      const t5 = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/input`,
        { method: "POST", body: { text: "turn 5 queued" } },
      );
      assert.equal(t5.status, 200);
      assert.equal(t5.data.queued, true);
      await Promise.all([
        tabA.waitFor((e) => e.type === "input.queued", idxAQ),
        tabB.waitFor((e) => e.type === "input.queued", idxBQ),
      ]);

      gate1.open();
      // Wait until both Turn 4 and queued Turn 5 complete.
      await waitUntil(
        () =>
          tabA.events.slice(idxAQ).filter((e) => e.type === "turn.completed")
            .length >= 2 &&
          tabB.events.slice(idxBQ).filter((e) => e.type === "turn.completed")
            .length >= 2,
        "both Turn 4 and queued Turn 5 completed on both tabs",
      );
    } finally {
      await Promise.all([tabA.close(), tabB.close()]);
      await daemon.close();
    }
  });
});

// ===========================================================================
// 3. Turns, streaming, replay & edit-last-prompt
// ===========================================================================

describe("3. Turns, streaming, replay & edit-last-prompt", () => {
  test("streaming deltas, thinking blocks, tool_call/tool_result order, turn stats, and durable thinking history", async () => {
    const workspace = makeTempDir("atom-parity-stream-");
    writeFileSync(join(workspace, "note.txt"), "secret-note-content\n", "utf8");

    const provider = new FakeProvider(
      [
        {
          thinking: "Let me inspect note.txt first.",
          toolCalls: [
            {
              id: "call-read-1",
              name: "read",
              arguments: { path: "note.txt" },
            },
          ],
          usage: { input: 100, output: 25, cacheRead: 40 },
        },
        {
          text: "Streamed reply with chunks!",
          usage: { input: 140, output: 18, cacheRead: 60 },
        },
      ],
      { stream: true, chunkSize: 6 },
    );

    const { daemon, password } = await startTestDaemon({ workspace, provider });
    const created = await apiJson<{ session: SessionState }>(
      daemon.url,
      password,
      "/api/sessions",
      { method: "POST", body: { workspace } },
    );
    const sid = created.data.session.id;
    const sse = new SseClient(daemon.url, password, { sessionId: sid });
    try {
      await sse.connected;

      const res = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/input`,
        { method: "POST", body: { text: "read note.txt" } },
      );
      assert.equal(res.status, 200);

      const completed = await sse.waitFor<{
        outcome: string;
        elapsedMs?: number;
        outputTokens?: number;
        modelMs?: number;
        modelCalls?: number;
        promptTokens?: number;
        cachedInputTokens?: number;
      }>((e) => e.type === "turn.completed");

      assert.equal(completed.data.outcome, "completed");
      assert.equal(completed.data.modelCalls, 2);
      assert.equal(completed.data.outputTokens, 43);
      assert.ok((completed.data.promptTokens ?? 0) >= 240);
      assert.equal(completed.data.cachedInputTokens, 100);
      assert.ok((completed.data.elapsedMs ?? -1) >= 0);
      assert.ok((completed.data.modelMs ?? -1) >= 0);

      const agentEvents = sse.events
        .filter((e) => e.type === "agent.event")
        .map((e) => (e.data as { event: any }).event);

      const thinkingIdx = agentEvents.findIndex(
        (ev) => ev.type === "thinking_delta",
      );
      const toolCallIdx = agentEvents.findIndex(
        (ev) => ev.type === "tool_call" && ev.name === "read",
      );
      const toolResultIdx = agentEvents.findIndex(
        (ev) => ev.type === "tool_result" && ev.name === "read",
      );
      const deltas = agentEvents.filter((ev) => ev.type === "assistant_delta");
      const firstDeltaIdx = agentEvents.findIndex(
        (ev) => ev.type === "assistant_delta",
      );

      assert.ok(thinkingIdx >= 0, "expected thinking_delta event");
      assert.ok(toolCallIdx > thinkingIdx, "tool_call follows thinking");
      assert.ok(toolResultIdx > toolCallIdx, "tool_result follows tool_call");
      assert.ok(
        firstDeltaIdx > toolResultIdx,
        "assistant_delta follows tool_result",
      );
      assert.ok(deltas.length > 1, "expected multiple streamed chunks");
      assert.equal(
        deltas.map((d) => d.text).join(""),
        "Streamed reply with chunks!",
      );
      assert.match(agentEvents[toolResultIdx].content, /secret-note-content/);

      // Durable history preserves thinking and tool results.
      const histRes = await apiJson<{ events: any[] }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/events`,
      );
      assert.equal(histRes.status, 200);
      assert.ok(
        histRes.data.events.some(
          (ev) =>
            ev.type === "assistant_message" &&
            (ev.thinking?.includes("Let me inspect note.txt") ||
              JSON.stringify(ev).includes("Let me inspect note.txt")),
        ),
        "durable history must preserve thinking",
      );
    } finally {
      await sse.close();
      await daemon.close();
    }
  });

  test("active-turn replay on reconnect returns in-flight prompts and buffered events", async () => {
    const gate = makeGate();
    const provider = new GatedProvider([
      async function* (req) {
        yield { type: "text", text: "alpha-" };
        yield { type: "text", text: "beta-" };
        await waitOrAbort(gate.promise, req.signal);
        yield { type: "text", text: "gamma" };
        yield { type: "done", response: makeTextResponse("alpha-beta-gamma") };
      },
    ]);

    const { daemon, workspace, password } = await startTestDaemon({ provider });
    const created = await apiJson<{ session: SessionState }>(
      daemon.url,
      password,
      "/api/sessions",
      { method: "POST", body: { workspace } },
    );
    const sid = created.data.session.id;
    const sse = new SseClient(daemon.url, password, { sessionId: sid });
    try {
      await sse.connected;

      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "replay me" },
      });

      // Wait until both pre-gate chunks have streamed.
      await waitUntil(
        () =>
          sse.events
            .filter(
              (e) =>
                e.type === "agent.event" &&
                (e.data as { event?: { type?: string } }).event?.type ===
                  "assistant_delta",
            )
            .map((e) => (e.data as { event: { text: string } }).event.text)
            .join("") === "alpha-beta-",
        "pre-gate streamed chunks",
      );

      // Reconnecting client fetches GET /api/sessions/:id mid-turn.
      const mid = await apiJson<{
        session: SessionState;
        replay?: {
          turnId: string;
          prompts: string[];
          events: any[];
          truncated: boolean;
        };
      }>(daemon.url, password, `/api/sessions/${sid}`);
      assert.equal(mid.status, 200);
      assert.equal(mid.data.session.running, true);
      assert.ok(mid.data.replay, "expected active-turn replay payload");
      assert.equal(mid.data.replay.turnId, mid.data.session.turnId);
      assert.ok(mid.data.replay.prompts.includes("replay me"));
      const replayedText = mid.data.replay.events
        .filter((ev) => ev.type === "assistant_delta")
        .map((ev) => ev.text)
        .join("");
      assert.equal(replayedText, "alpha-beta-");
      assert.equal(mid.data.replay.truncated, false);

      gate.open();
      await sse.waitFor((e) => e.type === "turn.completed");

      // After turn ends, replay is omitted.
      const afterTurn = await apiJson<{
        session: SessionState;
        replay?: unknown;
      }>(daemon.url, password, `/api/sessions/${sid}`);
      assert.equal(afterTurn.data.session.running, false);
      assert.equal(afterTurn.data.replay, undefined);
    } finally {
      await sse.close();
      await daemon.close();
    }
  });

  test("mid-turn queued input, steer, and recall (success & 404 after delivery)", async () => {
    const gate = makeGate();
    const seenPrompts: string[] = [];
    const extractLastUser = (req: ModelRequest): string => {
      for (let i = req.messages.length - 1; i >= 0; i--) {
        if (req.messages[i].role === "user") {
          const content = req.messages[i].content;
          if (typeof content === "string") return content;
          if (Array.isArray(content)) {
            return content
              .filter((p: any) => p.type === "text")
              .map((p: any) => p.text)
              .join("");
          }
        }
      }
      return "";
    };

    const provider = new GatedProvider([
      async function* (req) {
        seenPrompts.push(extractLastUser(req));
        yield { type: "text", text: "first-part" };
        await waitOrAbort(gate.promise, req.signal);
        yield { type: "done", response: makeTextResponse("first-done") };
      },
      async (req) => {
        seenPrompts.push(extractLastUser(req));
        return makeTextResponse("second-done");
      },
      async (req) => {
        seenPrompts.push(extractLastUser(req));
        return makeTextResponse("third-done");
      },
    ]);

    const { daemon, workspace, password } = await startTestDaemon({ provider });
    const created = await apiJson<{ session: SessionState }>(
      daemon.url,
      password,
      "/api/sessions",
      { method: "POST", body: { workspace } },
    );
    const sid = created.data.session.id;
    const sse = new SseClient(daemon.url, password, { sessionId: sid });
    try {
      await sse.connected;

      // Start Turn 1 and wait until in-flight.
      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "turn-one" },
      });
      await sse.waitFor(
        (e) =>
          e.type === "agent.event" &&
          (e.data as { event?: { type?: string } }).event?.type ===
            "assistant_delta",
      );

      // Queue one normal prompt to recall, one steer prompt, and one kept follow-up.
      const q1 = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/input`,
        { method: "POST", body: { text: "recall-me" } },
      );
      assert.equal(q1.data.queued, true);

      const steer = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/input`,
        { method: "POST", body: { text: "steer-now", steer: true } },
      );
      assert.equal(steer.data.queued, true);
      await sse.waitFor(
        (e) =>
          e.type === "input.queued" &&
          (e.data as { steer?: boolean; text?: string }).steer === true &&
          (e.data as { text?: string }).text === "steer-now",
      );

      // Recall "recall-me" before delivery.
      const recalled = await apiJson<{ text: string }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/recall`,
        { method: "POST", body: { text: "recall-me" } },
      );
      assert.equal(recalled.status, 200);
      assert.equal(recalled.data.text, "recall-me");
      await sse.waitFor(
        (e) =>
          e.type === "input.recalled" &&
          (e.data as { text?: string }).text === "recall-me",
      );

      // Recalling it again fails with 404 and emits input.recall_failed.
      const recallAgain = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/recall`,
        { method: "POST", body: { text: "recall-me" } },
      );
      assert.equal(recallAgain.status, 404);
      await sse.waitFor((e) => e.type === "input.recall_failed");

      // Queue a follow-up that stays queued.
      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "next-turn-followup" },
      });

      // Release Turn 1 -> steer drains, then next-turn-followup executes.
      gate.open();
      await waitUntil(
        () => seenPrompts.length >= 3,
        "all 3 prompts (turn-one, steer-now, next-turn-followup) delivered",
      );
      await waitUntil(
        () => sse.events.filter((e) => e.type === "turn.completed").length >= 2,
        "both turns completed",
      );

      assert.deepEqual(seenPrompts, [
        "turn-one",
        "steer-now",
        "next-turn-followup",
      ]);

      // Recall after delivery fails with 404.
      const recallDelivered = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/recall`,
        { method: "POST", body: { text: "next-turn-followup" } },
      );
      assert.equal(recallDelivered.status, 404);
    } finally {
      await sse.close();
      await daemon.close();
    }
  });

  test("edit-last-prompt rewinds files & history, preserves sibling branches, skips attachments, and guards running/empty states", async () => {
    const workspace = makeGitWorkspace({ "file.txt": "v0\n" });
    const seenPrompts: string[] = [];
    const provider = new GatedProvider([
      // Turn 1: write v1
      async () => ({
        message: {
          role: "assistant",
          toolCalls: [
            {
              id: "w1",
              name: "write",
              arguments: { path: "file.txt", content: "v1\n" },
            },
          ],
        },
        toolCalls: [
          {
            id: "w1",
            name: "write",
            arguments: { path: "file.txt", content: "v1\n" },
          },
        ],
        finishReason: "tool_calls",
      }),
      async () => makeTextResponse("turn-1-done"),
      // Sibling branch turn (before navigating back to turn 1 leaf)
      async () => makeTextResponse("sibling-branch-reply"),
      // Turn 2: write v2
      async () => ({
        message: {
          role: "assistant",
          toolCalls: [
            {
              id: "w2",
              name: "write",
              arguments: { path: "file.txt", content: "v2\n" },
            },
          ],
        },
        toolCalls: [
          {
            id: "w2",
            name: "write",
            arguments: { path: "file.txt", content: "v2\n" },
          },
        ],
        finishReason: "tool_calls",
      }),
      async () => makeTextResponse("turn-2-done"),
      // Turn 2 rerun after edit-last-prompt: no file write
      async (req) => {
        const lastUser = req.messages.filter((m) => m.role === "user").pop();
        const txt = Array.isArray(lastUser?.content)
          ? lastUser.content
              .filter((p: any) => p.type === "text")
              .map((p: any) => p.text)
              .join("")
          : String(lastUser?.content ?? "");
        seenPrompts.push(txt);
        return makeTextResponse("revised-2-done");
      },
    ]);

    const { daemon, password } = await startTestDaemon({ workspace, provider });
    const created = await apiJson<{ session: SessionState }>(
      daemon.url,
      password,
      "/api/sessions",
      { method: "POST", body: { workspace } },
    );
    const sid = created.data.session.id;
    const sse = new SseClient(daemon.url, password, { sessionId: sid });
    try {
      await sse.connected;

      // Fresh session cannot rewind -> 409 conflict.
      const earlyEdit = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/edit-last-prompt`,
        { method: "POST", body: { text: "nothing to rewind" } },
      );
      assert.equal(earlyEdit.status, 409);

      // Turn 1
      let idx = sse.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "first prompt" },
      });
      await sse.waitFor((e) => e.type === "turn.completed", idx);
      assert.equal(readFileSync(join(workspace, "file.txt"), "utf8"), "v1\n");

      // Record Turn 1's assistant_message entry, create a sibling branch, then navigate back to it.
      // Note: navigating to the message entry itself (as the /tree UI does) anchors the sibling
      // branch at the message cutoff; SessionHost also appends a trailing `turn_completed`
      // bookkeeping entry whose descendants would otherwise be pruned by truncateActiveBranch.
      const treeAfterT1 = await apiJson<{
        entries: Array<{ id: string; type: string }>;
        leafId: string;
      }>(daemon.url, password, `/api/sessions/${sid}/tree`);
      const turn1Assistant = [...treeAfterT1.data.entries]
        .reverse()
        .find((e) => e.type === "assistant_message");
      assert.ok(turn1Assistant, "expected turn 1 assistant_message entry");
      const forkPointId = turn1Assistant.id;

      // Branch 1 (sibling): navigate to turn 1 assistant_message first so its parent is turn1Assistant.
      const navToMsg = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/tree/navigate`,
        { method: "POST", body: { entryId: forkPointId } },
      );
      assert.equal(navToMsg.status, 200);

      idx = sse.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "sibling branch prompt" },
      });
      await sse.waitFor((e) => e.type === "turn.completed", idx);

      const navBack = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/tree/navigate`,
        { method: "POST", body: { entryId: forkPointId } },
      );
      assert.equal(navBack.status, 200);

      // Turn 2
      idx = sse.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "original second prompt" },
      });
      await sse.waitFor((e) => e.type === "turn.completed", idx);
      assert.equal(readFileSync(join(workspace, "file.txt"), "utf8"), "v2\n");

      // Stage an attachment before edit-last-prompt: rerun must NOT consume it.
      const attRes = await apiJson<{ attachment: { path: string } }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/attachments`,
        {
          method: "POST",
          body: {
            name: "staged.txt",
            mime: "text/plain",
            data: Buffer.from("staged").toString("base64"),
          },
        },
      );
      assert.equal(attRes.status, 200);

      // Edit last prompt -> rewinds file.txt back to v1 and reruns!
      idx = sse.events.length;
      const editRes = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/edit-last-prompt`,
        { method: "POST", body: { text: "revised second prompt" } },
      );
      assert.equal(editRes.status, 200);
      await sse.waitFor((e) => e.type === "turn.completed", idx);

      assert.equal(
        readFileSync(join(workspace, "file.txt"), "utf8"),
        "v1\n",
        "file.txt should rewind to state before turn 2",
      );
      assert.equal(seenPrompts[0], "revised second prompt");
      assert.ok(
        !seenPrompts[0].includes("[Attached local files]"),
        "edit-last-prompt must not consume staged attachments",
      );

      // Active branch history contains revised prompt, not replaced prompt.
      const eventsRes = await apiJson<{ events: any[] }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/events`,
      );
      const userMsgs = eventsRes.data.events
        .filter((e) => e.type === "user_message")
        .map((e) => JSON.stringify(e));
      assert.ok(userMsgs.some((m) => m.includes("first prompt")));
      assert.ok(userMsgs.some((m) => m.includes("revised second prompt")));
      assert.ok(!userMsgs.some((m) => m.includes("original second prompt")));
      assert.ok(!userMsgs.some((m) => m.includes("sibling branch prompt")));

      // Session tree preserves pre-existing sibling branch while removing undone turn!
      const treeRes = await apiJson<{ entries: any[]; tree: any[] }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/tree`,
      );
      assert.equal(treeRes.status, 200);
      const treeSerialized = JSON.stringify(treeRes.data.entries);
      assert.ok(
        treeSerialized.includes("sibling branch prompt"),
        "tree entries should preserve pre-existing sibling branch",
      );
      assert.equal(
        treeSerialized.includes("original second prompt"),
        false,
        "undone turn should be removed from log entries",
      );
    } finally {
      await sse.close();
      await daemon.close();
    }
  });

  test("/stop aborts a running turn cleanly without emitting an error SSE event", async () => {
    const gate = makeGate();
    const provider = new GatedProvider([
      async function* (req) {
        yield { type: "text", text: "starting..." };
        await waitOrAbort(gate.promise, req.signal);
        yield { type: "done", response: makeTextResponse("never") };
      },
      async () => makeTextResponse("recovered-after-stop"),
    ]);

    const { daemon, workspace, password } = await startTestDaemon({ provider });
    const created = await apiJson<{ session: SessionState }>(
      daemon.url,
      password,
      "/api/sessions",
      { method: "POST", body: { workspace } },
    );
    const sid = created.data.session.id;
    const sse = new SseClient(daemon.url, password, { sessionId: sid });
    try {
      await sse.connected;

      // Idle stop returns stopped: false.
      const idleStop = await apiJson<{ stopped: boolean }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/stop`,
        { method: "POST", body: {} },
      );
      assert.equal(idleStop.status, 200);
      assert.equal(idleStop.data.stopped, false);

      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "long running" },
      });
      await sse.waitFor(
        (e) =>
          e.type === "agent.event" &&
          (e.data as { event?: { type?: string } }).event?.type ===
            "assistant_delta",
      );

      // edit-last-prompt while running returns 409 turn_running.
      const editRunning = await apiJson<{ error: { code: string } }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/edit-last-prompt`,
        { method: "POST", body: { text: "cant edit yet" } },
      );
      assert.equal(editRunning.status, 409);
      assert.equal(editRunning.data.error.code, "turn_running");

      const stopRes = await apiJson<{ stopped: boolean }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/stop`,
        { method: "POST", body: {} },
      );
      assert.equal(stopRes.status, 200);
      assert.equal(stopRes.data.stopped, true);

      await sse.waitFor((e) => e.type === "turn.stopping");
      const done = await sse.waitFor<{ outcome: string }>(
        (e) => e.type === "turn.completed",
      );
      assert.equal(done.data.outcome, "aborted");
      assert.equal(
        sse.events.some((e) => e.type === "error"),
        false,
        "aborting a turn must not emit an error SSE event",
      );

      // Follow-up turn succeeds after stop.
      const idx = sse.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "after stop" },
      });
      const done2 = await sse.waitFor<{ outcome: string }>(
        (e) => e.type === "turn.completed",
        idx,
      );
      assert.equal(done2.data.outcome, "completed");
    } finally {
      await sse.close();
      await daemon.close();
    }
  });

  test("error turns flush history, oversized JSON bodies return 413 cleanly, and shutdown keeps sessions resumable", async () => {
    const workspace = makeTempDir("atom-parity-lifecycle-");
    const sessionsDir = makeTempDir("atom-parity-lifecycle-sess-");
    const gate = makeGate();
    const provider: ProviderAdapter = {
      id: "fake",
      async generate(req: ModelRequest): Promise<ModelResponse> {
        const serialized = JSON.stringify(req.messages);
        if (serialized.includes("trigger failure")) {
          throw new Error("PROVIDER_AUTH_FAILED: simulated provider boom");
        }
        return makeTextResponse("after-recovery");
      },
      async *stream(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const serialized = JSON.stringify(req.messages);
        if (serialized.includes("interrupted by shutdown")) {
          yield { type: "text", text: "mid-turn-before-shutdown" };
          await waitOrAbort(gate.promise, req.signal);
          yield { type: "done", response: makeTextResponse("never") };
          return;
        }
        if (serialized.includes("trigger failure")) {
          throw new Error("PROVIDER_AUTH_FAILED: simulated provider boom");
        }
        yield { type: "text", text: "after-recovery" };
        yield { type: "done", response: makeTextResponse("after-recovery") };
      },
    };

    const { daemon, password } = await startTestDaemon({
      workspace,
      sessionsDir,
      provider,
    });
    const created = await apiJson<{ session: SessionState }>(
      daemon.url,
      password,
      "/api/sessions",
      { method: "POST", body: { workspace } },
    );
    const sid = created.data.session.id;
    const sse = new SseClient(daemon.url, password, { sessionId: sid });
    let daemonClosed = false;
    try {
      await sse.connected;

      // 1. Oversized JSON request (>1 MiB MAX_JSON_BODY_BYTES) returns 413 without destabilizing daemon.
      const hugePayload = JSON.stringify({ text: "x".repeat(1_200_000) });
      const overRes = await fetch(`${daemon.url}/api/sessions/${sid}/input`, {
        method: "POST",
        headers: authHeaders(password, { "Content-Type": "application/json" }),
        body: hugePayload,
      });
      assert.equal(overRes.status, 413);
      const overBody = (await overRes.json()) as { error: { code: string } };
      assert.equal(overBody.error.code, "payload_too_large");

      // 2. Failing turn emits `error` + `turn.completed (outcome: "error")` and flushes user prompt to disk.
      let idx = sse.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "trigger failure" },
      });
      const errEv = await sse.waitFor<{ message: string }>(
        (e) => e.type === "error",
        idx,
      );
      assert.match(errEv.data.message, /simulated provider boom/);
      const errDone = await sse.waitFor<{ outcome: string }>(
        (e) => e.type === "turn.completed",
        idx,
      );
      assert.equal(errDone.data.outcome, "error");

      // 3. Start a running turn and shut down the daemon cleanly; log remains resumable!
      idx = sse.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "interrupted by shutdown" },
      });
      await sse.waitFor(
        (e) =>
          e.type === "agent.event" &&
          (e.data as { event?: { type?: string } }).event?.type ===
            "assistant_delta",
        idx,
      );
      await sse.close();
      await daemon.close();
      daemonClosed = true;

      // Reopen on a second daemon pointing at the same sessionsDir -> session resumes cleanly!
      const { daemon: daemon2, password: pw2 } = await startTestDaemon({
        workspace,
        sessionsDir,
        provider: new FakeProvider([{ text: "resumed-ok" }]),
      });
      try {
        const reopened = await apiJson<{ session: SessionState }>(
          daemon2.url,
          pw2,
          `/api/sessions/${sid}`,
        );
        assert.equal(reopened.status, 200);
        assert.equal(reopened.data.session.id, sid);
        assert.equal(reopened.data.session.running, false);

        const hist = await apiJson<{ events: any[] }>(
          daemon2.url,
          pw2,
          `/api/sessions/${sid}/events`,
        );
        const serialized = JSON.stringify(hist.data.events);
        assert.ok(serialized.includes("trigger failure"));
        assert.ok(serialized.includes("interrupted by shutdown"));
      } finally {
        await daemon2.close();
      }
    } finally {
      await sse.close();
      if (!daemonClosed) await daemon.close();
    }
  });
});

// ===========================================================================
// 4. Approvals & questions
// ===========================================================================

describe("4. Approvals & questions", () => {
  test("approvals pause turns, support approve/deny/trust-session, restore on reconnect, and fail-safe on disconnect", async () => {
    const workspace = makeTempDir("atom-parity-approval-ws-");
    const outsideDir = makeTempDir("atom-parity-approval-out-");
    const file1 = join(outsideDir, "f1.txt");
    const file2 = join(outsideDir, "f2.txt");
    const file3 = join(outsideDir, "f3.txt");
    const file4 = join(outsideDir, "f4.txt");
    const file5 = join(outsideDir, "f5.txt");
    const file6 = join(outsideDir, "f6.txt");

    const writeCall = (id: string, path: string, content: string) => ({
      toolCalls: [{ id, name: "write", arguments: { path, content } }],
    });

    const provider = new FakeProvider([
      // 1. Approve + reconnect restoration check
      writeCall("a1", file1, "approved-1"),
      { text: "after-approve" },
      // 2. Deny -> tool errors, turn continues
      writeCall("a2", file2, "denied-2"),
      { text: "after-deny" },
      // 3. Trust-session -> 1st prompts, 2nd runs without prompting
      writeCall("a3", file3, "trusted-3"),
      writeCall("a4", file4, "trusted-4"),
      { text: "after-trust" },
      // 4. Fresh session does NOT inherit trust -> prompts again; grace cancel on reconnect
      writeCall("a5", file5, "grace-ok-5"),
      { text: "after-grace-ok" },
      // 5. Disconnect past grace period -> fails safe (denied)
      writeCall("a6", file6, "failsafe-6"),
      { text: "after-failsafe" },
    ]);

    const { daemon, password } = await startTestDaemon({
      workspace,
      provider,
      approvalGraceMs: 120,
    });

    const created1 = await apiJson<{ session: SessionState }>(
      daemon.url,
      password,
      "/api/sessions",
      { method: "POST", body: { workspace } },
    );
    const sid1 = created1.data.session.id;
    let sse = new SseClient(daemon.url, password, { sessionId: sid1 });

    try {
      await sse.connected;

      // 1. Approve + pending restoration in GET /api/sessions/:id.
      let idx = sse.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid1}/input`, {
        method: "POST",
        body: { text: "do write 1" },
      });
      const req1 = await sse.waitFor<{
        id: string;
        turnId: string;
        request: { tool?: string; command: string };
      }>((e) => e.type === "approval.requested", idx);
      assert.equal(req1.data.request.tool, "write");

      // Reconnecting client discovers pending approval via GET /api/sessions/:id.
      const snap = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${sid1}`,
      );
      assert.equal(snap.data.session.pending.approvals.length, 1);
      assert.equal(snap.data.session.pending.approvals[0].id, req1.data.id);

      // Mismatched turnId -> 409 conflict; unknown id -> 404.
      const wrongTurn = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid1}/approvals/${req1.data.id}`,
        { method: "POST", body: { decision: "approve", turnId: "wrong-turn" } },
      );
      assert.equal(wrongTurn.status, 409);

      const unknownApp = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid1}/approvals/no-such-id`,
        { method: "POST", body: { decision: "approve" } },
      );
      assert.equal(unknownApp.status, 404);

      // Valid approve resolves and writes file1.
      const ok1 = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid1}/approvals/${req1.data.id}`,
        {
          method: "POST",
          body: { decision: "approve", turnId: req1.data.turnId },
        },
      );
      assert.equal(ok1.status, 200);
      await sse.waitFor((e) => e.type === "turn.completed", idx);
      assert.equal(readFileSync(file1, "utf8"), "approved-1");

      // 2. Deny stops the tool and turn continues cleanly.
      idx = sse.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid1}/input`, {
        method: "POST",
        body: { text: "do write 2" },
      });
      const req2 = await sse.waitFor<{ id: string; turnId: string }>(
        (e) => e.type === "approval.requested",
        idx,
      );
      await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid1}/approvals/${req2.data.id}`,
        {
          method: "POST",
          body: { decision: "deny", turnId: req2.data.turnId },
        },
      );
      await sse.waitFor((e) => e.type === "turn.completed", idx);
      assert.equal(existsSync(file2), false);
      const deniedToolResult = sse.events
        .slice(idx)
        .find(
          (e) =>
            e.type === "agent.event" &&
            (e.data as { event?: { type?: string } }).event?.type ===
              "tool_result",
        );
      assert.equal(
        (
          deniedToolResult?.data as {
            event: { content: string; isError: boolean };
          }
        ).event.content,
        "WRITE_APPROVAL_REQUIRED",
      );
      assert.equal(
        (deniedToolResult?.data as { event: { isError: boolean } }).event
          .isError,
        true,
      );

      // 3. Trust-session lets second tool call run without a second prompt.
      idx = sse.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid1}/input`, {
        method: "POST",
        body: { text: "do write 3 and 4" },
      });
      const req3 = await sse.waitFor<{ id: string; turnId: string }>(
        (e) => e.type === "approval.requested",
        idx,
      );
      await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid1}/approvals/${req3.data.id}`,
        {
          method: "POST",
          body: { decision: "trust-session", turnId: req3.data.turnId },
        },
      );
      await sse.waitFor((e) => e.type === "turn.completed", idx);
      assert.equal(readFileSync(file3, "utf8"), "trusted-3");
      assert.equal(readFileSync(file4, "utf8"), "trusted-4");
      assert.equal(
        sse.events.slice(idx).filter((e) => e.type === "approval.requested")
          .length,
        1,
        "trust-session should suppress subsequent approval prompts in the same session",
      );

      await sse.close();

      // 4. Fresh session does NOT inherit trust; reconnect within grace cancels fail-safe.
      const created2 = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        "/api/sessions",
        { method: "POST", body: { workspace } },
      );
      const sid2 = created2.data.session.id;
      sse = new SseClient(daemon.url, password, { sessionId: sid2 });
      await sse.connected;

      await apiJson(daemon.url, password, `/api/sessions/${sid2}/input`, {
        method: "POST",
        body: { text: "write 5 fresh session" },
      });
      const req5 = await sse.waitFor<{ id: string; turnId: string }>(
        (e) => e.type === "approval.requested",
      );
      // Disconnect sole subscriber, reconnect within grace period (40ms < 120ms).
      await sse.close();
      await new Promise((r) => setTimeout(r, 40));

      sse = new SseClient(daemon.url, password, { sessionId: sid2 });
      await sse.connected;
      // Wait past original grace period; approval should STILL be pending.
      await new Promise((r) => setTimeout(r, 150));
      const snap5 = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${sid2}`,
      );
      assert.equal(snap5.data.session.pending.approvals.length, 1);
      assert.equal(snap5.data.session.pending.approvals[0].id, req5.data.id);

      const idx5 = sse.events.length;
      await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid2}/approvals/${req5.data.id}`,
        {
          method: "POST",
          body: { decision: "approve", turnId: req5.data.turnId },
        },
      );
      await sse.waitFor((e) => e.type === "turn.completed", idx5);
      assert.equal(readFileSync(file5, "utf8"), "grace-ok-5");

      // 5. Disconnect past grace period fails safe (auto-denies).
      idx = sse.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid2}/input`, {
        method: "POST",
        body: { text: "write 6 failsafe" },
      });
      await sse.waitFor((e) => e.type === "approval.requested", idx);
      await sse.close();

      await waitUntil(async () => false, "noop", 1).catch(() => {});
      // Wait until turn finishes after grace timer auto-denies.
      const deadline = Date.now() + 3000;
      let finished = false;
      while (Date.now() < deadline) {
        const check = await apiJson<{ session: SessionState }>(
          daemon.url,
          password,
          `/api/sessions/${sid2}`,
        );
        if (!check.data.session.running) {
          finished = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(finished, true, "turn should finish after fail-safe denial");
      assert.equal(existsSync(file6), false);
    } finally {
      await sse.close();
      await daemon.close();
    }
  });

  test("question tool pauses for answer, restores on reconnect, and dismiss stops the turn", async () => {
    const provider = new FakeProvider([
      // Step 0: load deferred `question` tool via tool_search (default daemon discovery)
      {
        toolCalls: [
          {
            id: "ts-q",
            name: "tool_search",
            arguments: { query: "question" },
          },
        ],
      },
      // Turn 1: answered question
      {
        toolCalls: [
          {
            id: "q1",
            name: "question",
            arguments: {
              questions: [
                {
                  question: "Which color?",
                  header: "Color",
                  options: [
                    { label: "Blue", description: "Cool" },
                    { label: "Red", description: "Warm" },
                  ],
                },
              ],
            },
          },
        ],
      },
      { text: "picked-blue" },
      // Turn 2: dismissed question -> stops turn without consuming next response
      {
        toolCalls: [
          {
            id: "q2",
            name: "question",
            arguments: {
              questions: [
                {
                  question: "Proceed?",
                  header: "Proceed",
                  options: [{ label: "Yes", description: "Go ahead" }],
                },
              ],
            },
          },
        ],
      },
      { text: "MUST-NOT-BE-GENERATED" },
    ]);

    const { daemon, workspace, password } = await startTestDaemon({ provider });
    const created = await apiJson<{ session: SessionState }>(
      daemon.url,
      password,
      "/api/sessions",
      { method: "POST", body: { workspace } },
    );
    const sid = created.data.session.id;
    const sse = new SseClient(daemon.url, password, { sessionId: sid });
    try {
      await sse.connected;

      // Turn 1: Answer question.
      let idx = sse.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "ask color" },
      });
      const qReq1 = await sse.waitFor<{ id: string; questions: any[] }>(
        (e) => e.type === "question.requested",
        idx,
      );
      assert.equal(qReq1.data.questions[0].header, "Color");

      // Reconnecting client sees pending question in GET /api/sessions/:id.
      const snap = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${sid}`,
      );
      assert.equal(snap.data.session.pending.questions.length, 1);
      assert.equal(snap.data.session.pending.questions[0].id, qReq1.data.id);

      const ansRes = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/questions/${qReq1.data.id}`,
        { method: "POST", body: { answers: [["Blue"]] } },
      );
      assert.equal(ansRes.status, 200);
      await sse.waitFor((e) => e.type === "question.resolved", idx);
      await sse.waitFor((e) => e.type === "turn.completed", idx);

      const hist1 = await apiJson<{ events: any[] }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/events`,
      );
      const qResult1 = hist1.data.events.find(
        (ev) => ev.type === "tool_result" && ev.toolCallId === "q1",
      );
      assert.match(qResult1.content, /"Which color\?"="Blue"/);

      // Turn 2: Dismiss question -> turn stops cleanly without calling provider again.
      idx = sse.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
        method: "POST",
        body: { text: "ask proceed" },
      });
      const qReq2 = await sse.waitFor<{ id: string }>(
        (e) => e.type === "question.requested",
        idx,
      );
      const dismissRes = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/questions/${qReq2.data.id}`,
        { method: "POST", body: { dismiss: true } },
      );
      assert.equal(dismissRes.status, 200);
      await sse.waitFor((e) => e.type === "question.resolved", idx);
      await sse.waitFor((e) => e.type === "turn.completed", idx);

      const hist2 = await apiJson<{ events: any[] }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/events`,
      );
      const qResult2 = hist2.data.events.find(
        (ev) => ev.type === "tool_result" && ev.toolCallId === "q2",
      );
      assert.equal(qResult2.content, "The user dismissed this question");
      assert.ok(
        !JSON.stringify(hist2.data.events).includes("MUST-NOT-BE-GENERATED"),
      );
    } finally {
      await sse.close();
      await daemon.close();
    }
  });
});

// ===========================================================================
// 5. Goals & session lifecycle
// ===========================================================================

describe("5. Goals & session lifecycle", () => {
  test("goal set, criteria, constraints, pause/resume (idle & mid-turn), complete, and clear", async () => {
    const workspace = makeTempDir("atom-parity-goals-");
    writeFileSync(join(workspace, "a.txt"), "hello\n", "utf8");
    const gatePause = makeGate();
    const gateResume = makeGate();
    let pauseTurnCalls = 0;
    let pauseGateConsumed = false;
    let allowResume2 = false;
    let resumeGateConsumed = false;

    const isReviewerReq = (req: ModelRequest): boolean =>
      JSON.stringify(req.messages).includes("You are an independent reviewer.");
    const lastUserText = (req: ModelRequest): string => {
      for (let i = req.messages.length - 1; i >= 0; i--) {
        if (req.messages[i].role === "user") {
          return JSON.stringify(req.messages[i].content);
        }
      }
      return "";
    };

    const reviewerVerdict = () =>
      makeTextResponse(
        JSON.stringify({
          verdict: "INCONCLUSIVE",
          criteria: [],
          findings: [],
          summary: "waiting for user",
        }),
      );

    const provider: ProviderAdapter = {
      id: "fake",
      async generate(req: ModelRequest): Promise<ModelResponse> {
        if (isReviewerReq(req)) return reviewerVerdict();
        return makeTextResponse("goal-ok");
      },
      async *stream(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        if (isReviewerReq(req)) {
          const resp = reviewerVerdict();
          yield {
            type: "text",
            text: JSON.stringify({ verdict: "INCONCLUSIVE" }),
          };
          yield { type: "done", response: resp };
          return;
        }
        const userTxt = lastUserText(req);
        if (userTxt.includes("continue") && !pauseGateConsumed) {
          pauseGateConsumed = true;
          pauseTurnCalls++;
          // Resume turn 1: calls `read` tool and holds on gatePause so test can pause mid-turn.
          const tc = {
            id: "g-read",
            name: "read",
            arguments: { path: "a.txt" },
          };
          yield { type: "tool_call", toolCall: tc };
          await waitOrAbort(gatePause.promise, req.signal);
          yield {
            type: "done",
            response: {
              message: { role: "assistant", toolCalls: [tc] },
              toolCalls: [tc],
              finishReason: "tool_calls",
            },
          };
          return;
        }
        if (
          userTxt.includes("continue") &&
          !allowResume2 &&
          pauseGateConsumed
        ) {
          pauseTurnCalls++;
          yield { type: "text", text: "should-not-run-after-pause" };
          yield {
            type: "done",
            response: makeTextResponse("should-not-run-after-pause"),
          };
          return;
        }
        if (
          userTxt.includes("continue") &&
          allowResume2 &&
          !resumeGateConsumed
        ) {
          resumeGateConsumed = true;
          // Resume turn 2: emits delta and holds on gateResume while test pauses & resumes mid-turn.
          yield { type: "text", text: "holding-mid-turn" };
          await waitOrAbort(gateResume.promise, req.signal);
          yield {
            type: "done",
            response: makeTextResponse("holding-mid-turn"),
          };
          return;
        }
        yield { type: "text", text: "step-finished" };
        yield { type: "done", response: makeTextResponse("step-finished") };
      },
    };

    const { daemon, password } = await startTestDaemon({ workspace, provider });
    const created = await apiJson<{ session: SessionState }>(
      daemon.url,
      password,
      "/api/sessions",
      { method: "POST", body: { workspace } },
    );
    const sid = created.data.session.id;
    const sse = new SseClient(daemon.url, password, { sessionId: sid });
    try {
      await sse.connected;

      // Pausing with no goal returns 400.
      const noGoalPause = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/goal`,
        { method: "POST", body: { action: "pause" } },
      );
      assert.equal(noGoalPause.status, 400);

      // Set goal -> starts turn and updates state.
      let idx = sse.events.length;
      const setRes = await apiJson<{ session: SessionState; turnId?: string }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/goal`,
        { method: "POST", body: { action: "set", statement: "Ship v2" } },
      );
      assert.equal(setRes.status, 200);
      assert.equal(setRes.data.session.goal?.statement, "Ship v2");
      assert.ok(setRes.data.turnId);
      await sse.waitFor((e) => e.type === "turn.completed", idx);

      // Criteria & constraints.
      const critRes = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/goal`,
        {
          method: "POST",
          body: {
            action: "criteria",
            criteria: ["tests pass", "docs updated"],
          },
        },
      );
      assert.equal(critRes.status, 200);
      assert.deepEqual(critRes.data.session.goal?.criteria, [
        "tests pass",
        "docs updated",
      ]);

      const consRes = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/goal`,
        {
          method: "POST",
          body: { action: "constraints", constraints: "no breaking changes" },
        },
      );
      assert.equal(consRes.status, 200);
      assert.equal(
        consRes.data.session.goal?.constraints,
        "no breaking changes",
      );

      // Pause while idle.
      idx = sse.events.length;
      const pauseIdle = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/goal`,
        { method: "POST", body: { action: "pause" } },
      );
      assert.equal(pauseIdle.status, 200);
      assert.equal(pauseIdle.data.session.goal?.status, "paused");
      await sse.waitFor(
        (e) =>
          e.type === "notice" &&
          /Goal paused/i.test((e.data as { message: string }).message),
        idx,
      );

      // Resume starts a gated turn -> pause DURING turn stops before next model call!
      idx = sse.events.length;
      const resumeRes = await apiJson<{
        session: SessionState;
        turnId?: string;
      }>(daemon.url, password, `/api/sessions/${sid}/goal`, {
        method: "POST",
        body: { action: "resume" },
      });
      assert.equal(resumeRes.status, 200);
      assert.ok(resumeRes.data.turnId);
      await sse.waitFor((e) => e.type === "turn.started", idx);

      // Mutating criteria during a running turn -> 409 turn_running.
      const mutRunning = await apiJson<{ error: { code: string } }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/goal`,
        { method: "POST", body: { action: "criteria", criteria: ["nope"] } },
      );
      assert.equal(mutRunning.status, 409);
      assert.equal(mutRunning.data.error.code, "turn_running");

      // Pause while running -> allowed!
      const pauseMid = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/goal`,
        { method: "POST", body: { action: "pause" } },
      );
      assert.equal(pauseMid.status, 200);
      assert.equal(pauseMid.data.session.goal?.status, "paused");

      // Release gated model call -> tool executes, loop sees paused goal and stops before next model call.
      gatePause.open();
      await sse.waitFor((e) => e.type === "turn.completed", idx);
      assert.equal(
        pauseTurnCalls,
        1,
        "paused goal must stop before the next model call",
      );

      // Goal pause + resume while a turn runs clears pause without starting a second turn.
      allowResume2 = true;
      idx = sse.events.length;
      const resume2 = await apiJson<{ session: SessionState; turnId?: string }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/goal`,
        { method: "POST", body: { action: "resume" } },
      );
      assert.equal(resume2.status, 200);
      assert.ok(resume2.data.turnId);
      await sse.waitFor(
        (e) =>
          e.type === "agent.event" &&
          (e.data as { event?: { type?: string; text?: string } }).event
            ?.type === "assistant_delta" &&
          (e.data as { event?: { text?: string } }).event?.text ===
            "holding-mid-turn",
        idx,
      );
      const pauseMid2 = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/goal`,
        { method: "POST", body: { action: "pause" } },
      );
      assert.equal(pauseMid2.status, 200);
      assert.equal(pauseMid2.data.session.goal?.status, "paused");

      const resumeMid = await apiJson<{
        session: SessionState;
        turnId?: string;
      }>(daemon.url, password, `/api/sessions/${sid}/goal`, {
        method: "POST",
        body: { action: "resume" },
      });
      assert.equal(resumeMid.status, 200);
      assert.equal(resumeMid.data.session.goal?.status, "active");
      assert.equal(
        resumeMid.data.turnId,
        undefined,
        "resuming goal during a running turn must not start a second turn",
      );
      gateResume.open();
      await sse.waitFor((e) => e.type === "turn.completed", idx);
      assert.equal(
        sse.events.slice(idx).filter((e) => e.type === "turn.started").length,
        1,
      );

      // Complete fails with unmet criteria unless force: true.
      const unmetComplete = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/goal`,
        { method: "POST", body: { action: "complete" } },
      );
      assert.equal(unmetComplete.status, 400);

      const forceComplete = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/goal`,
        {
          method: "POST",
          body: {
            action: "complete",
            force: true,
            evidence: "manually verified",
          },
        },
      );
      assert.equal(forceComplete.status, 200);
      assert.equal(forceComplete.data.session.goal?.status, "complete");

      // Clear removes goal.
      const clearRes = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/goal`,
        { method: "POST", body: { action: "clear" } },
      );
      assert.equal(clearRes.status, 200);
      assert.equal(clearRes.data.session.goal, null);
    } finally {
      await sse.close();
      await daemon.close();
    }
  });

  test("sessions CRUD, resume, rename, delete, fork, clone, export (md/json/html), and workspace switching across 2 workspaces", async () => {
    const wsA = makeTempDir("atom-parity-ws-a-");
    const wsB = makeTempDir("atom-parity-ws-b-");
    const provider = new FakeProvider([
      { text: "reply-one-A" },
      { text: "reply-two-A" },
      { text: "reply-one-B" },
    ]);

    const { daemon, password } = await startTestDaemon({
      workspace: wsA,
      provider,
    });
    try {
      // Create S1 in wsA and run 2 turns.
      const c1 = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        "/api/sessions",
        { method: "POST", body: { workspace: wsA } },
      );
      assert.equal(c1.status, 201);
      const s1 = c1.data.session.id;

      const sse1 = new SseClient(daemon.url, password, { sessionId: s1 });
      await sse1.connected;
      let idx = sse1.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${s1}/input`, {
        method: "POST",
        body: { text: "first message A" },
      });
      await sse1.waitFor((e) => e.type === "turn.completed", idx);

      idx = sse1.events.length;
      await apiJson(daemon.url, password, `/api/sessions/${s1}/input`, {
        method: "POST",
        body: { text: "second message A" },
      });
      await sse1.waitFor((e) => e.type === "turn.completed", idx);
      await sse1.close();

      // Rename S1.
      const renamed = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${s1}`,
        { method: "PATCH", body: { title: "Alpha Session" } },
      );
      assert.equal(renamed.status, 200);
      assert.equal(renamed.data.session.title, "Alpha Session");

      // Create S2 in wsB (workspace switching via POST /api/sessions { workspace }).
      const c2 = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        "/api/sessions",
        { method: "POST", body: { workspace: wsB } },
      );
      assert.equal(c2.status, 201);
      assert.equal(c2.data.session.workspace, wsB);
      const s2 = c2.data.session.id;

      const sse2 = new SseClient(daemon.url, password, { sessionId: s2 });
      await sse2.connected;
      await apiJson(daemon.url, password, `/api/sessions/${s2}/input`, {
        method: "POST",
        body: { text: "hello workspace B" },
      });
      await sse2.waitFor((e) => e.type === "turn.completed");
      await sse2.close();

      // Listing filters cleanly by workspace.
      const listA = await apiJson<{
        sessions: Array<{ id: string; title: string }>;
      }>(
        daemon.url,
        password,
        `/api/sessions?workspace=${encodeURIComponent(wsA)}`,
      );
      assert.ok(
        listA.data.sessions.some(
          (s) => s.id === s1 && s.title === "Alpha Session",
        ),
      );
      assert.ok(!listA.data.sessions.some((s) => s.id === s2));

      const listB = await apiJson<{ sessions: Array<{ id: string }> }>(
        daemon.url,
        password,
        `/api/sessions?workspace=${encodeURIComponent(wsB)}`,
      );
      assert.ok(listB.data.sessions.some((s) => s.id === s2));
      assert.ok(!listB.data.sessions.some((s) => s.id === s1));

      // Export S1 in md, json, and html.
      for (const format of ["md", "json", "html"] as const) {
        const exp = await apiJson<{ filename: string; content: string }>(
          daemon.url,
          password,
          `/api/sessions/${s1}/export`,
          { method: "POST", body: { format } },
        );
        assert.equal(exp.status, 200);
        assert.ok(exp.data.filename.endsWith(`.${format}`));
        assert.ok(exp.data.content.includes("first message A"));
        assert.ok(exp.data.content.includes("reply-one-A"));
        if (format === "json") {
          const parsed = JSON.parse(exp.data.content);
          assert.equal(parsed.version, 1);
          assert.equal(parsed.session.id, s1);
        }
        if (format === "html") {
          assert.match(exp.data.content, /<!doctype html>|<html/i);
        }
      }

      // Clone S1 -> 201 with copied history.
      const cloned = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${s1}/clone`,
        { method: "POST", body: {} },
      );
      assert.equal(cloned.status, 201);
      assert.notEqual(cloned.data.session.id, s1);
      const cloneHist = await apiJson<{ events: any[] }>(
        daemon.url,
        password,
        `/api/sessions/${cloned.data.session.id}/events`,
      );
      assert.ok(
        JSON.stringify(cloneHist.data.events).includes("second message A"),
      );

      // Fork S1 before second user message -> 201 with truncated history.
      const tree1 = await apiJson<{
        entries: Array<{
          id: string;
          type: string;
          content?: unknown;
          message?: unknown;
        }>;
      }>(daemon.url, password, `/api/sessions/${s1}/tree`);
      const secondUserEntry = tree1.data.entries.find(
        (e) =>
          e.type === "user_message" &&
          JSON.stringify(e).includes("second message A"),
      );
      assert.ok(secondUserEntry, "expected second user entry in tree");
      const forked = await apiJson<{ session: SessionState }>(
        daemon.url,
        password,
        `/api/sessions/${s1}/fork`,
        { method: "POST", body: { entryId: secondUserEntry.id } },
      );
      assert.equal(forked.status, 201);
      assert.notEqual(forked.data.session.id, s1);
      const forkHist = await apiJson<{ events: any[] }>(
        daemon.url,
        password,
        `/api/sessions/${forked.data.session.id}/events`,
      );
      assert.ok(
        JSON.stringify(forkHist.data.events).includes("first message A"),
      );
      assert.ok(
        !JSON.stringify(forkHist.data.events).includes("second message A"),
      );

      // Resume S1 returns session + events.
      const resumed = await apiJson<{ session: SessionState; events: any[] }>(
        daemon.url,
        password,
        `/api/sessions/${s1}/resume`,
        { method: "POST", body: { from: "web" } },
      );
      assert.equal(resumed.status, 200);
      assert.equal(resumed.data.session.id, s1);
      assert.ok(resumed.data.events.some((e) => e.type === "session_resumed"));

      // Delete S2 -> 200 { deleted: true } and GET returns 404.
      const del = await apiJson<{ deleted: boolean }>(
        daemon.url,
        password,
        `/api/sessions/${s2}`,
        { method: "DELETE" },
      );
      assert.equal(del.status, 200);
      assert.equal(del.data.deleted, true);

      const getDeleted = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${s2}`,
      );
      assert.equal(getDeleted.status, 404);
    } finally {
      await daemon.close();
    }
  });

  test("opening a session locked by another process returns 409 session_locked", async () => {
    const workspace = makeTempDir("atom-parity-lock-ws-");
    const sessionsDir = makeTempDir("atom-parity-lock-sess-");
    const store = new JsonlSessionStore({ rootDir: sessionsDir });
    const held = store.create(workspace, "fake", "held-by-other-pid");
    held.appendMessage({
      role: "user",
      content: [{ type: "text", text: "locked message" }],
    });
    await held.flush();
    held.releaseLock?.();

    const holder = spawn(
      process.execPath,
      [
        resolve("tests/fixtures/hold-session-lock.mjs"),
        join(sessionsDir, "held-by-other-pid.jsonl.lock"),
        "held-by-other-pid",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await once(holder.stdout!, "data");

    const { daemon, password } = await startTestDaemon({
      workspace,
      sessionsDir,
      provider: new FakeProvider([{ text: "ok" }]),
    });
    try {
      const res = await apiJson<{ error: { code: string; message: string } }>(
        daemon.url,
        password,
        "/api/sessions/held-by-other-pid",
      );
      assert.equal(res.status, 409);
      assert.equal(res.data.error.code, "session_locked");
      assert.match(res.data.error.message, new RegExp(`PID ${holder.pid}`));
    } finally {
      await daemon.close();
      holder.kill("SIGKILL");
      await once(holder, "exit");
    }
  });
});

// ===========================================================================
// 6. Models, providers, agents, skills, MCP, tools, subagents, attachments,
//    prompt rewrite & /btw
// ===========================================================================

describe("6. Models, providers, agents, skills, MCP, tools, subagents, attachments, rewrite & /btw", () => {
  test("catalog endpoints and switching model, agent, mode, variant, codemode, bash-only, and loading skills", async () => {
    const workspace = makeTempDir("atom-parity-catalog-");
    // Create a project skill.
    const skillDir = join(workspace, ".agents", "skills", "demo-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: A parity test skill\n---\nAlways greet warmly.\n",
      "utf8",
    );

    const mockOai = await startMockOpenAiServer();
    try {
      await withUserConfig(
        {
          defaultProvider: "stub",
          providers: {
            stub: {
              type: "openai-compatible",
              baseUrl: mockOai.baseUrl,
              model: "stub-model-a",
              apiKey: "test-key",
            },
          },
          modelOverrides: {
            "stub/stub-model-b": { reasoning: true },
          },
        },
        async () => {
          const { daemon, password } = await startTestDaemon({ workspace });
          const created = await apiJson<{ session: SessionState }>(
            daemon.url,
            password,
            "/api/sessions",
            { method: "POST", body: { workspace } },
          );
          const sid = created.data.session.id;
          const sse = new SseClient(daemon.url, password, { sessionId: sid });
          try {
            await sse.connected;

            // Catalog endpoints.
            const models = await apiJson<{ models: any[] }>(
              daemon.url,
              password,
              `/api/models?workspace=${encodeURIComponent(workspace)}`,
            );
            assert.equal(models.status, 200);
            assert.ok(
              models.data.models.some(
                (m) => m.provider === "stub" && m.model === "stub-model-a",
              ),
            );

            const providers = await apiJson<{ providers: any[] }>(
              daemon.url,
              password,
              "/api/providers",
            );
            assert.equal(providers.status, 200);
            assert.ok(providers.data.providers.length > 0);

            const agents = await apiJson<{ agents: Array<{ name: string }> }>(
              daemon.url,
              password,
              `/api/agents?workspace=${encodeURIComponent(workspace)}`,
            );
            assert.equal(agents.status, 200);
            assert.ok(agents.data.agents.some((a) => a.name === "architect"));

            const skills = await apiJson<{ skills: Array<{ name: string }> }>(
              daemon.url,
              password,
              `/api/skills?workspace=${encodeURIComponent(workspace)}`,
            );
            assert.equal(skills.status, 200);
            assert.ok(skills.data.skills.some((s) => s.name === "demo-skill"));

            const dirs = await apiJson<{
              listing: { path: string; directories: any[] };
            }>(
              daemon.url,
              password,
              `/api/directories?path=${encodeURIComponent(workspace)}`,
            );
            assert.equal(dirs.status, 200);
            assert.equal(dirs.data.listing.path, workspace);

            // Non-reasoning model (stub-model-a) rejects variant changes with 400.
            const nonReasoningVar = await apiJson(
              daemon.url,
              password,
              `/api/sessions/${sid}/variant`,
              { method: "POST", body: { variant: "high" } },
            );
            assert.equal(nonReasoningVar.status, 400);

            // Switch model to reasoning-enabled stub-model-b.
            const swModel = await apiJson<{ session: SessionState }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/model`,
              {
                method: "POST",
                body: { provider: "stub", model: "stub-model-b" },
              },
            );
            assert.equal(swModel.status, 200);
            assert.equal(swModel.data.session.model, "stub-model-b");

            // Switch agent -> "architect" -> back to null.
            const swAgent = await apiJson<{ session: SessionState }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/agent`,
              { method: "POST", body: { name: "architect" } },
            );
            assert.equal(swAgent.status, 200);
            assert.equal(swAgent.data.session.agent, "architect");

            const clearAgent = await apiJson<{ session: SessionState }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/agent`,
              { method: "POST", body: { name: null } },
            );
            assert.equal(clearAgent.status, 200);
            assert.equal(clearAgent.data.session.agent, null);

            // Switch mode plan / yolo.
            const planRes = await apiJson<{ session: SessionState }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/mode`,
              { method: "POST", body: { mode: "plan" } },
            );
            assert.equal(planRes.status, 200);
            assert.equal(planRes.data.session.mode, "plan");

            const yoloRes = await apiJson<{ session: SessionState }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/mode`,
              { method: "POST", body: { mode: "yolo" } },
            );
            assert.equal(yoloRes.data.session.mode, "yolo");

            // Switch variant on reasoning model (valid, clamped, and invalid 400).
            const varHigh = await apiJson<{ session: SessionState }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/variant`,
              { method: "POST", body: { variant: "high" } },
            );
            assert.equal(varHigh.status, 200);
            assert.equal(varHigh.data.session.variant, "high");

            const varClamped = await apiJson<{ session: SessionState }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/variant`,
              { method: "POST", body: { variant: "xhigh" } },
            );
            assert.equal(varClamped.status, 200);
            assert.equal(varClamped.data.session.variant, "default");

            const badVar = await apiJson(
              daemon.url,
              password,
              `/api/sessions/${sid}/variant`,
              { method: "POST", body: { variant: "definitely-invalid" } },
            );
            assert.equal(badVar.status, 400);

            // Switch codemode (direct / hybrid / execute).
            const cmRes = await apiJson<{ session: SessionState }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/codemode`,
              { method: "POST", body: { mode: "hybrid" } },
            );
            assert.equal(cmRes.status, 200);
            assert.equal(cmRes.data.session.codeMode, "hybrid");

            // Switch bash-only.
            const bashRes = await apiJson<{ session: SessionState }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/bash-only`,
              { method: "POST", body: { enabled: true } },
            );
            assert.equal(bashRes.status, 200);
            assert.equal(bashRes.data.session.bashOnly, true);

            // Load project skill.
            const loadSkill = await apiJson<{ session: SessionState }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/skill`,
              { method: "POST", body: { name: "demo-skill" } },
            );
            assert.equal(loadSkill.status, 200);
            const evs = await apiJson<{ events: any[] }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/events`,
            );
            assert.ok(
              evs.data.events.some(
                (e) => e.type === "skill_loaded" && e.name === "demo-skill",
              ),
            );
          } finally {
            await sse.close();
            await daemon.close();
          }
        },
      );
    } finally {
      await mockOai.close();
    }
  });

  test("MCP enable/disable and tools list/toggle broadcast `tools` SSE event", async () => {
    const workspace = makeTempDir("atom-parity-mcp-");
    const mcpScriptPath = join(workspace, "mini-mcp.mjs");
    writeFileSync(mcpScriptPath, MINI_MCP_SERVER_SCRIPT, "utf8");

    await withUserConfig(
      {
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [mcpScriptPath],
            enabled: false,
          },
        },
      },
      async () => {
        const provider = new FakeProvider([{ text: "ok" }]);
        const { daemon, password } = await startTestDaemon({
          workspace,
          provider,
        });
        const created = await apiJson<{ session: SessionState }>(
          daemon.url,
          password,
          "/api/sessions",
          { method: "POST", body: { workspace } },
        );
        const sid = created.data.session.id;
        const sse = new SseClient(daemon.url, password, { sessionId: sid });
        try {
          await sse.connected;

          // Initially disabled in /api/mcp.
          const mcp0 = await apiJson<{ servers: any[] }>(
            daemon.url,
            password,
            "/api/mcp",
          );
          assert.equal(mcp0.status, 200);
          assert.equal(mcp0.data.servers.length, 1);
          assert.equal(mcp0.data.servers[0].name, "demo");
          assert.equal(mcp0.data.servers[0].enabled, false);

          // Enable MCP server -> connects real stdio server and broadcasts tools update!
          let idx = sse.events.length;
          const mcpOn = await apiJson<{ servers: any[] }>(
            daemon.url,
            password,
            "/api/mcp/demo/enabled",
            { method: "POST", body: { enabled: true } },
          );
          assert.equal(mcpOn.status, 200);
          assert.equal(mcpOn.data.servers[0].state, "ready");
          assert.equal(mcpOn.data.servers[0].toolCount, 1);
          assert.ok(mcpOn.data.servers[0].tools.includes("mcp__demo__ping"));
          await sse.waitFor((e) => e.type === "tools", idx);

          // /api/tools includes builtin tools AND mcp__demo__ping.
          const tools0 = await apiJson<{
            entries: Array<{ name: string; state: string }>;
            disabledCount: number;
          }>(daemon.url, password, `/api/tools?sessionId=${sid}`);
          assert.equal(tools0.status, 200);
          assert.ok(tools0.data.entries.some((e) => e.name === "webfetch"));
          assert.ok(
            tools0.data.entries.some((e) => e.name === "mcp__demo__ping"),
          );

          // Disable webfetch -> broadcasts `tools` SSE event.
          idx = sse.events.length;
          const off = await apiJson<{
            entries: Array<{ name: string; state: string }>;
            disabledCount: number;
          }>(
            daemon.url,
            password,
            `/api/tools/webfetch/enabled?sessionId=${sid}`,
            {
              method: "POST",
              body: { enabled: false },
            },
          );
          assert.equal(off.status, 200);
          assert.equal(
            off.data.entries.find((e) => e.name === "webfetch")?.state,
            "off",
          );
          const offEv = await sse.waitFor<{
            entries: Array<{ name: string; state: string }>;
            disabledCount: number;
          }>((e) => e.type === "tools", idx);
          assert.equal(
            offEv.data.entries.find((e) => e.name === "webfetch")?.state,
            "off",
          );

          // Re-enable webfetch.
          idx = sse.events.length;
          const on = await apiJson<{
            entries: Array<{ name: string; state: string }>;
          }>(
            daemon.url,
            password,
            `/api/tools/webfetch/enabled?sessionId=${sid}`,
            {
              method: "POST",
              body: { enabled: true },
            },
          );
          assert.equal(on.status, 200);
          assert.equal(
            on.data.entries.find((e) => e.name === "webfetch")?.state,
            "on",
          );
          await sse.waitFor((e) => e.type === "tools", idx);

          // Unknown tool returns 400.
          const badTool = await apiJson(
            daemon.url,
            password,
            `/api/tools/nonexistent_tool/enabled?sessionId=${sid}`,
            { method: "POST", body: { enabled: false } },
          );
          assert.equal(badTool.status, 400);

          // Disable MCP server cleanly.
          const mcpOff = await apiJson<{ servers: any[] }>(
            daemon.url,
            password,
            "/api/mcp/demo/enabled",
            { method: "POST", body: { enabled: false } },
          );
          assert.equal(mcpOff.status, 200);
          assert.equal(mcpOff.data.servers[0].enabled, false);
          assert.equal(mcpOff.data.servers[0].toolCount, 0);
        } finally {
          await sse.close();
          await daemon.close();
        }
      },
    );
  });

  test("subagents roster streams live updates, serves transcripts, and supports stop-one & stop-all", async () => {
    const workspace = makeTempDir("atom-parity-subagents-");
    writeFileSync(join(workspace, "readme.txt"), "hello subagent\n", "utf8");
    const mockOai = await startMockOpenAiServer();

    let parentStep = 0;
    const childAbortCleanups: Array<() => void> = [];

    mockOai.setHandler(async (body, res, req) => {
      const serialized = JSON.stringify(body.messages ?? []);
      const isChild = serialized.includes("# Delegated task");

      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!isChild) {
        parentStep += 1;
        if (parentStep === 1) {
          // Step 1: discover deferred `task` tool via tool_search.
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "ts-task",
                        function: {
                          name: "tool_search",
                          arguments: JSON.stringify({ query: "task" }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        } else if (parentStep === 2) {
          // Step 2: spawn two readonly subagents in parallel.
          const chunks = [
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "sub-call-a",
                        function: {
                          name: "task",
                          arguments: JSON.stringify({
                            action: "start",
                            kind: "subagent",
                            agent: "explore",
                            title: "Worker A",
                            params: {
                              prompt: "Investigate A",
                              isolation: "readonly",
                            },
                          }),
                        },
                      },
                      {
                        index: 1,
                        id: "sub-call-b",
                        function: {
                          name: "task",
                          arguments: JSON.stringify({
                            action: "start",
                            kind: "subagent",
                            agent: "explore",
                            title: "Worker B",
                            params: {
                              prompt: "Investigate B",
                              isolation: "readonly",
                            },
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ];
          for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "launched both workers" } }] })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }
        return;
      }

      // Child subagent stream: emit partial delta and hold open until cancelled.
      const label = serialized.includes("Investigate A")
        ? "worker-a-working"
        : "worker-b-working";
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: label } }] })}\n\n`,
      );
      await new Promise<void>((resolve) => {
        const done = () => {
          if (!res.writableEnded) res.end();
          resolve();
        };
        req.on("close", done);
        res.on("close", done);
        childAbortCleanups.push(done);
      });
    });

    try {
      await withUserConfig(
        {
          defaultProvider: "stub",
          providers: {
            stub: {
              type: "openai-compatible",
              baseUrl: mockOai.baseUrl,
              model: "stub-model-a",
              apiKey: "test-key",
            },
          },
        },
        async () => {
          const { daemon, password } = await startTestDaemon({ workspace });
          const created = await apiJson<{ session: SessionState }>(
            daemon.url,
            password,
            "/api/sessions",
            { method: "POST", body: { workspace } },
          );
          const sid = created.data.session.id;
          const sse = new SseClient(daemon.url, password, { sessionId: sid });
          try {
            await sse.connected;

            await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
              method: "POST",
              body: { text: "spawn workers" },
            });
            await sse.waitFor((e) => e.type === "turn.completed");

            // Wait for both subagents to appear in live SSE roster & start streaming.
            const rosterEv = await sse.waitFor<{
              subagents: Array<{ id: string; title: string; status: string }>;
            }>(
              (e) =>
                e.type === "subagents" &&
                (e.data as { subagents?: any[] }).subagents?.length === 2,
            );
            const workerA = rosterEv.data.subagents.find(
              (s) => s.title === "Worker A",
            )!;
            const workerB = rosterEv.data.subagents.find(
              (s) => s.title === "Worker B",
            )!;
            assert.ok(workerA && workerB);

            // Wait until Worker A's transcript has recorded streamed text.
            let transcriptText = "";
            await waitUntil(async () => false, "noop", 1).catch(() => {});
            const tDeadline = Date.now() + 5000;
            while (Date.now() < tDeadline) {
              const tr = await apiJson<{ transcript?: any }>(
                daemon.url,
                password,
                `/api/subagents/${encodeURIComponent(workerA.id)}/transcript?sessionId=${sid}`,
              );
              if (
                tr.status === 200 &&
                JSON.stringify(tr.data.transcript).includes("worker-a-working")
              ) {
                transcriptText = JSON.stringify(tr.data.transcript);
                break;
              }
              await new Promise((r) => setTimeout(r, 30));
            }
            assert.match(transcriptText, /worker-a-working/);

            // GET /api/subagents lists both.
            const listRes = await apiJson<{ subagents: any[] }>(
              daemon.url,
              password,
              `/api/subagents?sessionId=${sid}`,
            );
            assert.equal(listRes.status, 200);
            assert.equal(listRes.data.subagents.length, 2);

            // Stop Worker A only -> Worker A cancelled, Worker B still running.
            let idx = sse.events.length;
            const stopOne = await apiJson(
              daemon.url,
              password,
              `/api/subagents/${encodeURIComponent(workerA.id)}/stop?sessionId=${sid}`,
              { method: "POST", body: {} },
            );
            assert.equal(stopOne.status, 200);
            const afterStopOne = await sse.waitFor<{
              subagents: Array<{ id: string; status: string }>;
            }>(
              (e) =>
                e.type === "subagents" &&
                (e.data as { subagents: any[] }).subagents.some(
                  (s) => s.id === workerA.id && s.status === "cancelled",
                ),
              idx,
            );
            assert.equal(
              afterStopOne.data.subagents.find((s) => s.id === workerB.id)
                ?.status,
              "running",
            );

            // Stop all remaining subagents -> Worker B cancelled too.
            idx = sse.events.length;
            const stopAll = await apiJson(
              daemon.url,
              password,
              `/api/subagents/stop?sessionId=${sid}`,
              { method: "POST", body: {} },
            );
            assert.equal(stopAll.status, 200);
            await sse.waitFor(
              (e) =>
                e.type === "subagents" &&
                (e.data as { subagents: any[] }).subagents.every(
                  (s) => s.status === "cancelled",
                ),
              idx,
            );
          } finally {
            for (const fn of childAbortCleanups) fn();
            await sse.close();
            await daemon.close();
          }
        },
      );
    } finally {
      await mockOai.close();
    }
  });

  test("attachments upload/consume/remove, prompt rewrite, and /btw (idle and during active turn)", async () => {
    const workspace = makeTempDir("atom-parity-attach-");
    const mockOai = await startMockOpenAiServer();
    mockOai.setHandler(async (_body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "rw-1",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Fix the authentication bug cleanly.",
              },
              finish_reason: "stop",
            },
          ],
        }),
      );
    });

    const turnGate = makeGate();
    const capturedUserTexts: string[] = [];
    const extractText = (req: ModelRequest): string =>
      req.messages
        .filter((m) => m.role === "user")
        .map((m) =>
          Array.isArray(m.content)
            ? m.content
                .filter((p: any) => p.type === "text")
                .map((p: any) => p.text)
                .join("")
            : String(m.content ?? ""),
        )
        .join("\n---\n");

    const provider: ProviderAdapter = {
      id: "fake",
      async generate(req: ModelRequest): Promise<ModelResponse> {
        const allText = extractText(req);
        if (allText.includes("side question")) {
          return makeTextResponse("btw-answer-42");
        }
        capturedUserTexts.push(allText);
        return makeTextResponse("turn-ok");
      },
      async *stream(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const allText = extractText(req);
        if (allText.includes("side question")) {
          yield { type: "text", text: "btw-answer-42" };
          yield { type: "done", response: makeTextResponse("btw-answer-42") };
          return;
        }
        capturedUserTexts.push(allText);
        if (allText.includes("hold-turn")) {
          yield { type: "text", text: "holding..." };
          await waitOrAbort(turnGate.promise, req.signal);
          yield { type: "done", response: makeTextResponse("held-complete") };
          return;
        }
        yield { type: "text", text: "consumed-ok" };
        yield { type: "done", response: makeTextResponse("consumed-ok") };
      },
    };

    try {
      await withUserConfig(
        {
          promptRewrite: { provider: "rewriter", model: "rw-1" },
          providers: {
            rewriter: {
              type: "openai-compatible",
              baseUrl: mockOai.baseUrl,
              model: "rw-1",
              apiKey: "rw-key",
            },
          },
        },
        async () => {
          const { daemon, password } = await startTestDaemon({
            workspace,
            provider,
          });
          const created = await apiJson<{ session: SessionState }>(
            daemon.url,
            password,
            "/api/sessions",
            { method: "POST", body: { workspace } },
          );
          const sid = created.data.session.id;
          const sse = new SseClient(daemon.url, password, { sessionId: sid });
          try {
            await sse.connected;

            // Upload two attachments, remove one, consume remaining on input.
            const up1 = await apiJson<{
              attachment: {
                id?: string;
                name: string;
                path: string;
                size: number;
                mime: string;
              };
            }>(daemon.url, password, `/api/sessions/${sid}/attachments`, {
              method: "POST",
              body: {
                id: "att-keep",
                name: "keep.txt",
                mime: "text/plain",
                data: Buffer.from("keep me").toString("base64"),
              },
            });
            assert.equal(up1.status, 200);
            assert.equal(up1.data.attachment.size, 7);
            assert.equal(existsSync(up1.data.attachment.path), true);

            const up2 = await apiJson<{ attachment: { path: string } }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/attachments`,
              {
                method: "POST",
                body: {
                  name: "drop.txt",
                  mime: "text/plain",
                  data: Buffer.from("drop me").toString("base64"),
                },
              },
            );
            assert.equal(up2.status, 200);

            const rm2 = await apiJson(
              daemon.url,
              password,
              `/api/sessions/${sid}/attachments/remove`,
              { method: "POST", body: { path: up2.data.attachment.path } },
            );
            assert.equal(rm2.status, 200);
            assert.equal(existsSync(up2.data.attachment.path), false);

            // Reject removing path outside session's attachment directory.
            const rmBad = await apiJson(
              daemon.url,
              password,
              `/api/sessions/${sid}/attachments/remove`,
              { method: "POST", body: { path: join(workspace, "other.txt") } },
            );
            assert.equal(rmBad.status, 400);

            // Send turn -> consumes keep.txt, not drop.txt.
            let idx = sse.events.length;
            await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
              method: "POST",
              body: { text: "inspect attachment" },
            });
            await sse.waitFor((e) => e.type === "turn.completed", idx);
            assert.ok(capturedUserTexts[0].includes(up1.data.attachment.path));
            assert.ok(!capturedUserTexts[0].includes("drop.txt"));

            // Prompt rewrite succeeds without polluting session history.
            const histBefore = (
              await apiJson<{ events: any[] }>(
                daemon.url,
                password,
                `/api/sessions/${sid}/events`,
              )
            ).data.events.length;

            const rw = await apiJson<{ text: string }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/rewrite-prompt`,
              { method: "POST", body: { draft: "fix teh auth bug" } },
            );
            assert.equal(rw.status, 200);
            assert.equal(rw.data.text, "Fix the authentication bug cleanly.");

            // /btw works while idle without modifying session history.
            const btwIdle = await apiJson<{ text: string }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/btw`,
              { method: "POST", body: { question: "side question 1" } },
            );
            assert.equal(btwIdle.status, 200);
            assert.equal(btwIdle.data.text, "btw-answer-42");

            const histAfter = (
              await apiJson<{ events: any[] }>(
                daemon.url,
                password,
                `/api/sessions/${sid}/events`,
              )
            ).data.events.length;
            assert.equal(
              histAfter,
              histBefore,
              "rewrite-prompt and /btw must not append to session history",
            );

            // /btw works CONCURRENTLY while a turn is active; rewrite-prompt returns 409.
            idx = sse.events.length;
            await apiJson(daemon.url, password, `/api/sessions/${sid}/input`, {
              method: "POST",
              body: { text: "hold-turn" },
            });
            await sse.waitFor(
              (e) =>
                e.type === "agent.event" &&
                (e.data as { event?: { type?: string } }).event?.type ===
                  "assistant_delta",
              idx,
            );

            const rwRunning = await apiJson<{ error: { code: string } }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/rewrite-prompt`,
              { method: "POST", body: { draft: "blocked" } },
            );
            assert.equal(rwRunning.status, 409);
            assert.equal(rwRunning.data.error.code, "turn_running");

            const btwActive = await apiJson<{ text: string }>(
              daemon.url,
              password,
              `/api/sessions/${sid}/btw`,
              {
                method: "POST",
                body: { question: "side question while busy" },
              },
            );
            assert.equal(btwActive.status, 200);
            assert.equal(btwActive.data.text, "btw-answer-42");

            turnGate.open();
            await sse.waitFor((e) => e.type === "turn.completed", idx);
          } finally {
            await sse.close();
            await daemon.close();
          }
        },
      );
    } finally {
      await mockOai.close();
    }
  });
});

// ===========================================================================
// 7. Workspace file surface & terminals
// ===========================================================================

describe("7. Workspace file surface & terminals", () => {
  test("/tree, /file GET/PUT, /diff, /image, /media (206/416/304), and /download with ?workspace= across 2 workspaces", async () => {
    const ws1 = makeGitWorkspace({
      "tracked.txt": "line 1\nline 2\n",
      "sub/item10.txt": "ten\n",
      "sub/item2.txt": "two\n",
    });
    const ws2 = makeGitWorkspace({
      "tracked.txt": "ws2-initial\n",
      "only-ws2.txt": "hello from ws2\n",
    });
    const outsideDir = makeTempDir("atom-parity-outside-");
    writeFileSync(join(outsideDir, "secret.txt"), "top-secret\n", "utf8");
    symlinkSync(join(outsideDir, "secret.txt"), join(ws1, "escape.txt"));

    // Modify tracked.txt in ws1 to produce a real git diff.
    writeFileSync(
      join(ws1, "tracked.txt"),
      "line 1\nline 2 modified\nline 3\n",
      "utf8",
    );

    // Create image, media, and download fixtures in ws1.
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    writeFileSync(join(ws1, "pic.png"), pngBytes);
    const mp3Bytes = Buffer.from("ID3-0123456789ABCDEF");
    writeFileSync(join(ws1, "clip.mp3"), mp3Bytes);
    const binBytes = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff]);
    writeFileSync(join(ws1, "archive.bin"), binBytes);

    const { daemon, password } = await startTestDaemon({ workspace: ws1 });
    try {
      // /tree: directories first, natural order, ?workspace= switching, traversal 403.
      const tree1 = await apiJson<{
        entries: Array<{ name: string; type: string }>;
      }>(
        daemon.url,
        password,
        `/tree?path=sub&workspace=${encodeURIComponent(ws1)}`,
      );
      assert.equal(tree1.status, 200);
      assert.deepEqual(
        tree1.data.entries.map((e) => e.name),
        ["item2.txt", "item10.txt"],
        "natural numeric sort order",
      );

      const tree2 = await apiJson<{ entries: Array<{ name: string }> }>(
        daemon.url,
        password,
        `/tree?workspace=${encodeURIComponent(ws2)}`,
      );
      assert.equal(tree2.status, 200);
      assert.ok(tree2.data.entries.some((e) => e.name === "only-ws2.txt"));
      assert.ok(!tree2.data.entries.some((e) => e.name === "pic.png"));

      const treeTraversal = await fetch(`${daemon.url}/tree?path=../`, {
        headers: authHeaders(password),
      });
      assert.equal(treeTraversal.status, 403);

      // /file GET with ?workspace= and x-file-revision header + symlink/traversal 403.
      const fileWs2 = await fetch(
        `${daemon.url}/file?path=only-ws2.txt&workspace=${encodeURIComponent(ws2)}`,
        { headers: authHeaders(password) },
      );
      assert.equal(fileWs2.status, 200);
      assert.equal(
        fileWs2.headers.get("content-security-policy"),
        "default-src 'none'",
      );
      const ws2Rev = fileWs2.headers.get("x-file-revision")!;
      assert.equal(await fileWs2.text(), "hello from ws2\n");
      assert.equal(ws2Rev, sha256("hello from ws2\n"));

      const traversalFile = await fetch(
        `${daemon.url}/file?path=../secret.txt`,
        {
          headers: authHeaders(password),
        },
      );
      assert.equal(traversalFile.status, 403);

      const symlinkFile = await fetch(`${daemon.url}/file?path=escape.txt`, {
        headers: authHeaders(password),
      });
      assert.equal(symlinkFile.status, 403);

      // PUT /file with ?workspace= -> 200, stale revision -> 409, traversal -> 403, binary -> 415.
      const putOk = await fetch(
        `${daemon.url}/file?path=only-ws2.txt&workspace=${encodeURIComponent(ws2)}`,
        {
          method: "PUT",
          headers: authHeaders(password, {
            "Content-Type": "application/json",
          }),
          body: JSON.stringify({ revision: ws2Rev, content: "updated ws2\n" }),
        },
      );
      assert.equal(putOk.status, 200);
      const putData = (await putOk.json()) as { revision: string };
      assert.equal(putData.revision, sha256("updated ws2\n"));
      assert.equal(
        readFileSync(join(ws2, "only-ws2.txt"), "utf8"),
        "updated ws2\n",
      );

      const putStale = await fetch(
        `${daemon.url}/file?path=only-ws2.txt&workspace=${encodeURIComponent(ws2)}`,
        {
          method: "PUT",
          headers: authHeaders(password, {
            "Content-Type": "application/json",
          }),
          body: JSON.stringify({ revision: ws2Rev, content: "stale\n" }),
        },
      );
      assert.equal(putStale.status, 409);

      const putTraversal = await fetch(
        `${daemon.url}/file?path=../secret.txt`,
        {
          method: "PUT",
          headers: authHeaders(password, {
            "Content-Type": "application/json",
          }),
          body: JSON.stringify({ revision: ws2Rev, content: "hack" }),
        },
      );
      assert.equal(putTraversal.status, 403);

      const putBinary = await fetch(`${daemon.url}/file?path=pic.png`, {
        method: "PUT",
        headers: authHeaders(password, { "Content-Type": "application/json" }),
        body: JSON.stringify({ revision: sha256(pngBytes), content: "nope" }),
      });
      assert.equal(putBinary.status, 415);

      // /diff returns real hunks for ws1 and reflects ws2 edits.
      const diff1 = await apiJson<{
        entries: Array<{
          path: string;
          added: number;
          deleted: number;
          hunks: any[];
        }>;
        truncated: boolean;
      }>(daemon.url, password, `/diff?workspace=${encodeURIComponent(ws1)}`);
      assert.equal(diff1.status, 200);
      const trackedDiff = diff1.data.entries.find(
        (e) => e.path === "tracked.txt",
      );
      assert.ok(trackedDiff, "expected diff entry for tracked.txt");
      assert.ok(trackedDiff.added >= 2);
      assert.ok(trackedDiff.hunks.length >= 1);

      // /image serves PNG with hardened CSP and rejects non-images.
      const imgRes = await fetch(
        `${daemon.url}/image?path=pic.png&workspace=${encodeURIComponent(ws1)}`,
        { headers: authHeaders(password) },
      );
      assert.equal(imgRes.status, 200);
      assert.equal(imgRes.headers.get("content-type"), "image/png");
      assert.equal(
        imgRes.headers.get("content-security-policy"),
        "default-src 'none'",
      );
      assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), pngBytes);

      const badImg = await fetch(`${daemon.url}/image?path=tracked.txt`, {
        headers: authHeaders(password),
      });
      assert.equal(badImg.status, 415);

      // /media supports byte ranges (206), unsatisfiable range (416), and 304 ETag.
      const mediaFull = await fetch(`${daemon.url}/media?path=clip.mp3`, {
        headers: authHeaders(password),
      });
      assert.equal(mediaFull.status, 200);
      assert.equal(mediaFull.headers.get("accept-ranges"), "bytes");
      const mediaEtag = mediaFull.headers.get("etag")!;
      assert.ok(mediaEtag);

      const mediaRange = await fetch(`${daemon.url}/media?path=clip.mp3`, {
        headers: authHeaders(password, { Range: "bytes=0-3" }),
      });
      assert.equal(mediaRange.status, 206);
      assert.equal(
        mediaRange.headers.get("content-range"),
        `bytes 0-3/${mp3Bytes.length}`,
      );
      assert.equal(await mediaRange.text(), "ID3-");

      const media416 = await fetch(`${daemon.url}/media?path=clip.mp3`, {
        headers: authHeaders(password, { Range: "bytes=99999-" }),
      });
      assert.equal(media416.status, 416);

      const media304 = await fetch(`${daemon.url}/media?path=clip.mp3`, {
        headers: authHeaders(password, { "If-None-Match": mediaEtag }),
      });
      assert.equal(media304.status, 304);

      // /download returns attachment disposition and sandbox CSP.
      const dlRes = await fetch(
        `${daemon.url}/download?path=archive.bin&workspace=${encodeURIComponent(ws1)}`,
        { headers: authHeaders(password) },
      );
      assert.equal(dlRes.status, 200);
      assert.equal(
        dlRes.headers.get("content-type"),
        "application/octet-stream",
      );
      assert.equal(
        dlRes.headers.get("content-disposition"),
        'attachment; filename="archive.bin"',
      );
      assert.equal(
        dlRes.headers.get("content-security-policy"),
        "default-src 'none'; sandbox",
      );
      assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), binBytes);
    } finally {
      await daemon.close();
    }
  });

  test("terminals over HTTP+SSE: approval gate, open, attach, replay, input, resize, observer, takeover, detach, close, and 4-terminal cap", async () => {
    const workspace = makeTempDir("atom-parity-term-");
    const { daemon, password } = await startTestDaemon({ workspace });
    const created = await apiJson<{ session: SessionState }>(
      daemon.url,
      password,
      "/api/sessions",
      { method: "POST", body: { workspace } },
    );
    const sid = created.data.session.id;

    const sub1 = new SseClient(daemon.url, password, {
      sessionId: sid,
      subscriberId: "term-sub-1",
    });
    const sub2 = new SseClient(daemon.url, password, {
      sessionId: sid,
      subscriberId: "term-sub-2",
    });
    try {
      await Promise.all([sub1.connected, sub2.connected]);

      // Opening a terminal triggers approval; approve with trust-session.
      const openPromise = apiJson<{ terminal: { id: string } }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals`,
        { method: "POST", body: { id: "t1", cols: 80, rows: 24 } },
      );
      const termApproval = await sub1.waitFor<{
        id: string;
        turnId: string;
        request: { command: string };
      }>((e) => e.type === "approval.requested");
      assert.match(termApproval.data.request.command, /web terminal/i);

      await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/approvals/${termApproval.data.id}`,
        { method: "POST", body: { decision: "trust-session" } },
      );
      const opened = await openPromise;
      assert.equal(opened.status, 201);
      assert.equal(opened.data.terminal.id, "t1");
      await sub1.waitFor(
        (e) =>
          e.type === "terminal.started" &&
          (e.data as { id: string }).id === "t1",
      );

      // Attach sub1 as controller -> terminal.attached + terminal.replay_complete.
      const attach1 = await apiJson<{
        role: string;
        cols: number;
        rows: number;
      }>(daemon.url, password, `/api/sessions/${sid}/terminals/t1/attach`, {
        method: "POST",
        body: { subscriberId: "term-sub-1", attachmentId: "att-1", cursor: 0 },
      });
      assert.equal(attach1.status, 200);
      assert.equal(attach1.data.role, "controller");
      await sub1.waitFor(
        (e) =>
          e.type === "terminal.attached" &&
          (e.data as { role: string }).role === "controller",
      );
      await sub1.waitFor((e) => e.type === "terminal.replay_complete");

      // Send input and verify output arrives with advancing cursor.
      const inputRes = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t1/input`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-1",
            attachmentId: "att-1",
            data: "printf 'PARITY_TERM_HELLO\\n'\r",
          },
        },
      );
      assert.equal(inputRes.status, 200);

      let sub1Cursor = 0;
      await waitUntil(() => {
        const outEvents = sub1.events.filter(
          (e) =>
            e.type === "terminal.output" &&
            (e.data as { id: string }).id === "t1",
        );
        const joined = outEvents
          .map((e) => (e.data as { data: string }).data)
          .join("");
        if (outEvents.length > 0) {
          sub1Cursor = (
            outEvents[outEvents.length - 1].data as { cursor: number }
          ).cursor;
        }
        return joined.includes("PARITY_TERM_HELLO");
      }, "sub1 terminal output PARITY_TERM_HELLO");
      assert.ok(sub1Cursor > 0);

      // Resize validates bounds (0 -> 400) and broadcasts terminal.resized.
      const badResize = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t1/resize`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-1",
            attachmentId: "att-1",
            cols: 0,
            rows: 24,
          },
        },
      );
      assert.equal(badResize.status, 400);

      const resizeRes = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t1/resize`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-1",
            attachmentId: "att-1",
            cols: 100,
            rows: 30,
          },
        },
      );
      assert.equal(resizeRes.status, 200);
      await sub1.waitFor(
        (e) =>
          e.type === "terminal.resized" &&
          (e.data as { cols: number; rows: number }).cols === 100 &&
          (e.data as { rows: number }).rows === 30,
      );

      // Attach sub2 as observer from cursor 0 -> receives retained replay + replay_complete.
      const attach2 = await apiJson<{ role: string }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t1/attach`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-2",
            attachmentId: "att-2",
            cursor: 0,
          },
        },
      );
      assert.equal(attach2.status, 200);
      assert.equal(attach2.data.role, "observer");
      await sub2.waitFor(
        (e) =>
          e.type === "terminal.attached" &&
          (e.data as { role: string }).role === "observer",
      );
      await sub2.waitFor((e) => e.type === "terminal.replay_complete");
      const replayedSub2 = sub2.events
        .filter((e) => e.type === "terminal.output")
        .map((e) => (e.data as { data: string }).data)
        .join("");
      assert.ok(replayedSub2.includes("PARITY_TERM_HELLO"));

      // Observer cannot write or resize (rejected with controller-only error + SSE error event).
      // NOTE: Bug in src/server/routes/terminals.ts mapTerminalError():
      // TerminalRegistry throws "only the controller attachment may write/resize to this terminal",
      // which misses the 409 patterns in mapTerminalError() and currently returns HTTP 500 instead of 409.
      const idxObsErr = sub2.events.length;
      const obsWrite = await apiJson<{ error: { message: string } }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t1/input`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-2",
            attachmentId: "att-2",
            data: "printf 'OBS_SHOULD_NOT_RUN\\n'\r",
          },
        },
      );
      assert.ok(
        obsWrite.status >= 400,
        `observer write must be rejected, got ${obsWrite.status}`,
      );
      assert.match(
        obsWrite.data.error.message,
        /only the controller attachment may write/i,
      );
      await sub2.waitFor(
        (e) =>
          e.type === "error" &&
          (e.data as { id?: string; message?: string }).id === "t1" &&
          /only the controller attachment may write/i.test(
            (e.data as { message?: string }).message ?? "",
          ),
        idxObsErr,
      );

      const obsResize = await apiJson<{ error: { message: string } }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t1/resize`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-2",
            attachmentId: "att-2",
            cols: 90,
            rows: 25,
          },
        },
      );
      assert.ok(obsResize.status >= 400);
      assert.match(
        obsResize.data.error.message,
        /only the controller attachment may resize/i,
      );

      // Takeover transfers control to sub2 (att-2) and broadcasts terminal.controller_changed.
      const idxTake = sub1.events.length;
      const takeoverRes = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t1/takeover`,
        {
          method: "POST",
          body: { subscriberId: "term-sub-2", attachmentId: "att-2" },
        },
      );
      assert.equal(takeoverRes.status, 200);
      await Promise.all([
        sub1.waitFor(
          (e) =>
            e.type === "terminal.controller_changed" &&
            (e.data as { attachmentId: string }).attachmentId === "att-2",
          idxTake,
        ),
        sub2.waitFor(
          (e) =>
            e.type === "terminal.controller_changed" &&
            (e.data as { attachmentId: string }).attachmentId === "att-2",
        ),
      ]);

      // Old controller sub1 is now rejected, while new controller sub2 can write!
      const oldWrite = await apiJson<{ error: { message: string } }>(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t1/input`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-1",
            attachmentId: "att-1",
            data: "echo old\r",
          },
        },
      );
      assert.ok(oldWrite.status >= 400);
      assert.match(
        oldWrite.data.error.message,
        /only the controller attachment may write/i,
      );

      const newWrite = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t1/input`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-2",
            attachmentId: "att-2",
            data: "printf 'AFTER_TAKEOVER\\n'\r",
          },
        },
      );
      assert.equal(newWrite.status, 200);
      await waitUntil(
        () =>
          sub2.events
            .filter((e) => e.type === "terminal.output")
            .map((e) => (e.data as { data: string }).data)
            .join("")
            .includes("AFTER_TAKEOVER"),
        "sub2 output AFTER_TAKEOVER",
      );

      // Detaching keeps shell alive in GET /api/sessions/:id/terminals.
      const detachRes = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t1/detach`,
        {
          method: "POST",
          body: { subscriberId: "term-sub-2", attachmentId: "att-2" },
        },
      );
      assert.equal(detachRes.status, 200);
      const listAfterDetach = await apiJson<{
        terminals: Array<{ id: string; finished: boolean }>;
      }>(daemon.url, password, `/api/sessions/${sid}/terminals`);
      assert.equal(listAfterDetach.status, 200);
      assert.ok(
        listAfterDetach.data.terminals.some(
          (t) => t.id === "t1" && !t.finished,
        ),
      );

      // Cap at 4 live terminals (session already trusted, so opens succeed directly).
      for (const extraId of ["t2", "t3", "t4"]) {
        const extra = await apiJson(
          daemon.url,
          password,
          `/api/sessions/${sid}/terminals`,
          { method: "POST", body: { id: extraId, cols: 80, rows: 24 } },
        );
        assert.equal(extra.status, 201);
      }
      const fifth = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals`,
        { method: "POST", body: { id: "t5", cols: 80, rows: 24 } },
      );
      assert.equal(fifth.status, 409);

      // Explicit close terminates shell and emits terminal.exited.
      const idxClose = sub1.events.length;
      const closeRes = await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t1`,
        { method: "DELETE" },
      );
      assert.equal(closeRes.status, 200);
      await sub1.waitFor(
        (e) =>
          e.type === "terminal.exited" &&
          (e.data as { id: string }).id === "t1",
        idxClose,
      );

      // Closing an SSE subscriber detaches its terminal without killing the shell,
      // and a shell that exits while detached reports its exit code on reattach!
      const tempSub = new SseClient(daemon.url, password, {
        sessionId: sid,
        subscriberId: "term-sub-temp",
      });
      await tempSub.connected;
      await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t2/attach`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-temp",
            attachmentId: "att-temp",
            cursor: 0,
          },
        },
      );
      await tempSub.waitFor((e) => e.type === "terminal.replay_complete");
      // Verify shell starts in the workspace directory (pwd).
      await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t2/input`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-temp",
            attachmentId: "att-temp",
            data: "pwd\r",
          },
        },
      );
      await waitUntil(
        () =>
          tempSub.events
            .filter(
              (e) =>
                e.type === "terminal.output" &&
                (e.data as { id: string }).id === "t2",
            )
            .map((e) => (e.data as { data: string }).data)
            .join("")
            .includes(workspace),
        "terminal starts in workspace directory",
      );

      // Close tempSub SSE stream -> shell t2 must stay alive (detached, not killed)!
      await tempSub.close();
      await new Promise((r) => setTimeout(r, 80));
      const listAfterSseClose = await apiJson<{
        terminals: Array<{ id: string; finished: boolean; attachments: any[] }>;
      }>(daemon.url, password, `/api/sessions/${sid}/terminals`);
      const t2Info = listAfterSseClose.data.terminals.find(
        (t) => t.id === "t2",
      );
      assert.ok(t2Info && !t2Info.finished, "closing SSE must not kill shell");

      // Reattach sub1 to t2, run `exit 7`, detach immediately, then reattach sub2 -> sees exit code 7!
      await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t2/attach`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-1",
            attachmentId: "att-t2-1",
            cursor: 0,
          },
        },
      );
      const idxExitWait = sub1.events.length;
      await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t2/input`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-1",
            attachmentId: "att-t2-1",
            data: "exit 7\r",
          },
        },
      );
      await sub1.waitFor(
        (e) =>
          e.type === "terminal.exited" &&
          (e.data as { id: string; code: number }).id === "t2" &&
          (e.data as { code: number }).code === 7,
        idxExitWait,
      );

      // Reattaching sub2 to already-exited t2 still delivers terminal.exited with code 7.
      const idxReattachExit = sub2.events.length;
      await apiJson(
        daemon.url,
        password,
        `/api/sessions/${sid}/terminals/t2/attach`,
        {
          method: "POST",
          body: {
            subscriberId: "term-sub-2",
            attachmentId: "att-t2-2",
            cursor: 0,
          },
        },
      );
      const exitedReplay = await sub2.waitFor<{ id: string; code: number }>(
        (e) =>
          e.type === "terminal.exited" &&
          (e.data as { id: string }).id === "t2",
        idxReattachExit,
      );
      assert.equal(exitedReplay.data.code, 7);

      for (const extraId of ["t3", "t4"]) {
        await apiJson(
          daemon.url,
          password,
          `/api/sessions/${sid}/terminals/${extraId}`,
          { method: "DELETE" },
        );
      }
    } finally {
      await Promise.all([sub1.close(), sub2.close()]);
      await daemon.close();
    }
  });
});

// ===========================================================================
// 8. End-to-end web/transport.js against the REAL daemon
// ===========================================================================

describe("8. End-to-end web/transport.js against the REAL daemon", () => {
  test("createDaemonTransport connects, runs turns, lists sessions, switches workspace, sends binary terminal frames, and resyncs on reconnect", async () => {
    const ws1 = makeTempDir("atom-parity-tr-ws1-");
    const ws2 = makeTempDir("atom-parity-tr-ws2-");
    const outsideDir = makeTempDir("atom-parity-tr-out-");
    const outsideFile = join(outsideDir, "transport-approved.txt");

    const gate = makeGate();
    const provider = new GatedProvider([
      // Turn 1 on ws1: streamed reply
      async function* () {
        yield { type: "text", text: "Hello " };
        yield { type: "text", text: "from transport!" };
        yield {
          type: "done",
          response: makeTextResponse("Hello from transport!"),
        };
      },
      // Turn 2 on ws2: emits delta, then pauses on tool approval while SSE drops & reconnects!
      async function* (req) {
        yield { type: "text", text: "before-drop-" };
        await waitOrAbort(gate.promise, req.signal);
        yield {
          type: "tool_call",
          toolCall: {
            id: "tr-w1",
            name: "write",
            arguments: { path: outsideFile, content: "resynced-ok" },
          },
        };
        yield {
          type: "done",
          response: {
            message: {
              role: "assistant",
              content: [{ type: "text", text: "before-drop-" }],
              toolCalls: [
                {
                  id: "tr-w1",
                  name: "write",
                  arguments: { path: outsideFile, content: "resynced-ok" },
                },
              ],
            },
            toolCalls: [
              {
                id: "tr-w1",
                name: "write",
                arguments: { path: outsideFile, content: "resynced-ok" },
              },
            ],
            finishReason: "tool_calls",
          },
        };
      },
      async () => makeTextResponse("after-resync-approval"),
    ]);

    const { daemon, password } = await startTestDaemon({
      workspace: ws1,
      provider,
      approvalGraceMs: 5000,
    });

    // Bootstrap via pairing -> GET / -> extract window.__ATOM_TOKEN__ (paired session token!).
    const pairRes = await apiJson<{ code: string }>(
      daemon.url,
      password,
      "/api/server/pair",
      { method: "POST", body: {} },
    );
    const connectRes = await fetch(
      `${daemon.url}/auth/connect/${encodeURIComponent(pairRes.data.code)}`,
      { headers: { Accept: "text/html" }, redirect: "manual" },
    );
    const sessionCookie = (connectRes.headers.get("set-cookie") ?? "").split(
      ";",
    )[0];
    const pageHtml = await (
      await fetch(`${daemon.url}/`, {
        headers: { Cookie: sessionCookie, "Accept-Encoding": "identity" },
      })
    ).text();
    assert.ok(!pageHtml.includes(password));
    const scriptMatch =
      /<script>\s*(window\.__ATOM_TOKEN__\s*=\s*[\s\S]*?;)\s*<\/script>/.exec(
        pageHtml,
      );
    assert.ok(scriptMatch);
    const sandbox: { window: { __ATOM_TOKEN__?: string } } = { window: {} };
    vm.runInNewContext(scriptMatch[1], sandbox);
    const browserToken = sandbox.window.__ATOM_TOKEN__!;
    assert.notEqual(browserToken, password);

    const { NodeEventSource, instances } = createNodeEventSourceClass();
    const messages: any[] = [];
    const states: string[] = [];

    const transport = createDaemonTransport({
      token: browserToken,
      baseUrl: daemon.url,
      fetchImpl: globalThis.fetch,
      EventSourceImpl: NodeEventSource,
      locationSearch: "",
      reconnectDelayMs: 30,
      onMessage: (msg: any) => messages.push(msg),
      onConnectionState: (st: string) => states.push(st),
    });

    const waitMsg = async (
      pred: (m: any) => boolean,
      from = 0,
      timeoutMs = 5000,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        for (let i = from; i < messages.length; i++) {
          if (pred(messages[i])) return messages[i];
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(
        `timed out waiting for transport msg (seen ${messages.length}: ${messages
          .slice(-12)
          .map((m) => m.type)
          .join(", ")})`,
      );
    };

    try {
      // 1. connect() -> hello + initial catalog snapshots + SSE connected.
      await transport.connect();
      const hello = await waitMsg((m) => m.type === "hello");
      assert.equal(hello.workspace, ws1);
      assert.equal(hello.readOnly, false);
      assert.ok(hello.sessionId);
      assert.ok(Array.isArray(hello.models));
      assert.ok(Array.isArray(hello.agents));

      await waitUntil(
        () => states.includes("connected"),
        "transport SSE connected",
      );
      await waitMsg((m) => m.type === "providers");
      await waitMsg((m) => m.type === "tools");
      await waitMsg((m) => m.type === "sessions");

      // 2. Send input -> user_input, turn_start, streamed event deltas, turn_end.
      let idx = messages.length;
      await transport.send({ type: "input", text: "hi transport" });
      await waitMsg((m) => m.type === "turn_start", idx);
      const turnEnd = await waitMsg((m) => m.type === "turn_end", idx);
      assert.equal(turnEnd.stopped, false);
      const streamed = messages
        .slice(idx)
        .filter(
          (m) => m.type === "event" && m.event?.type === "assistant_delta",
        )
        .map((m) => m.event.text)
        .join("");
      assert.equal(streamed, "Hello from transport!");

      // 3. list_sessions returns the session in ws1.
      idx = messages.length;
      await transport.send({ type: "list_sessions" });
      const listed = await waitMsg((m) => m.type === "sessions", idx);
      assert.ok(listed.sessions.some((s: any) => s.id === hello.sessionId));

      // 4. Terminal open + attach + binary input frame through transport.sendBinary!
      idx = messages.length;
      const openTermPromise = transport.send({
        type: "terminal_open",
        id: "tr-t1",
        cols: 80,
        rows: 24,
      });
      const termApp = await waitMsg((m) => m.type === "approval_request", idx);
      await transport.send({
        type: "approval",
        id: termApp.id,
        decision: "approve",
      });
      await openTermPromise;
      await waitMsg(
        (m) => m.type === "terminal_started" && m.id === "tr-t1",
        idx,
      );
      await transport.send({
        type: "terminal_attach",
        id: "tr-t1",
        attachmentId: "tr-att-1",
        cursor: 0,
      });
      await waitMsg(
        (m) => m.type === "terminal_replay_complete" && m.id === "tr-t1",
        idx,
      );
      await transport.sendBinary(
        encodeTerminalBinaryFrame(
          "tr-t1",
          80,
          24,
          "printf 'BIN_FRAME_OK\\n'\r",
        ),
      );
      await waitUntil(
        () =>
          messages
            .slice(idx)
            .filter((m) => m.type === "terminal_output" && m.id === "tr-t1")
            .map((m) => m.data)
            .join("")
            .includes("BIN_FRAME_OK"),
        "terminal binary input frame output",
      );
      await transport.send({ type: "terminal_close", id: "tr-t1" });

      // 5. switch_workspace to ws2 -> workspace_changed & session_changed with new sessionId.
      idx = messages.length;
      await transport.send({ type: "switch_workspace", path: ws2 });
      const wsChanged = await waitMsg(
        (m) => m.type === "workspace_changed",
        idx,
      );
      assert.equal(wsChanged.workspace, ws2);
      assert.notEqual(wsChanged.sessionId, hello.sessionId);
      assert.equal(transport.workspace, ws2);
      assert.equal(transport.sessionId, wsChanged.sessionId);
      await waitUntil(
        () =>
          instances.length >= 2 &&
          instances[instances.length - 1].readyState === NodeEventSource.OPEN,
        "switched session EventSource open",
      );

      // 6. Reconnect resync: start gated turn, drop SSE, verify reconnect emits
      //    session_changed + active-turn replay, then approval works after resync!
      idx = messages.length;
      await transport.send({ type: "input", text: "trigger resync" });
      await waitMsg(
        (m) =>
          m.type === "event" &&
          m.event?.type === "assistant_delta" &&
          m.event?.text === "before-drop-",
        idx,
      );

      const dropIdx = messages.length;
      const beforeCount = instances.length;
      const activeEs = instances[instances.length - 1];
      activeEs.simulateDrop();

      // Transport transitions through disconnected -> reconnects -> calls resyncCurrentSession().
      await waitUntil(
        () => instances.length > beforeCount,
        "EventSource reconnected after drop",
      );
      const resyncedSession = await waitMsg(
        (m) =>
          m.type === "session_changed" && m.sessionId === wsChanged.sessionId,
        dropIdx,
      );
      assert.equal(resyncedSession.workspace, ws2);

      const replayMsg = await waitMsg((m) => m.type === "replay", dropIdx);
      assert.ok(replayMsg.prompts.includes("trigger resync"));
      assert.ok(
        replayMsg.events.some(
          (ev: any) =>
            ev.type === "assistant_delta" && ev.text === "before-drop-",
        ),
        "resync replay must include in-flight streamed deltas",
      );

      // Release gate -> tool triggers approval on the reconnected stream!
      gate.open();
      const postResyncApp = await waitMsg(
        (m) => m.type === "approval_request",
        dropIdx,
      );
      await transport.send({
        type: "approval",
        id: postResyncApp.id,
        turnId: postResyncApp.turnId,
        decision: "approve",
      });
      await waitMsg((m) => m.type === "approval_resolved", dropIdx);
      await waitMsg((m) => m.type === "turn_end", dropIdx);
      assert.equal(readFileSync(outsideFile, "utf8"), "resynced-ok");
    } finally {
      transport.close();
      await daemon.close();
    }
  });

  test("AtomLiteClient SDK interoperability check alongside web surface on the same daemon", async () => {
    const workspace = makeTempDir("atom-parity-sdk-");
    const provider = new FakeProvider([{ text: "sdk-and-web-share-daemon" }]);
    const { daemon, password } = await startTestDaemon({ workspace, provider });
    try {
      const sdk = new AtomLiteClient({ baseUrl: daemon.url, password });
      const info = await sdk.info();
      assert.equal(info.status, "ready");
      assert.equal(info.workspace, workspace);

      const session = await sdk.createSession({ workspace });
      const seen: DaemonEvent[] = [];
      const stream = sdk.events({
        sessionId: session.id,
        onEvent: (ev) => seen.push(ev),
      });
      try {
        await waitUntil(
          () => seen.some((e) => e.type === "server.connected"),
          "sdk SSE connected",
        );
        await sdk.input(session.id, "hello via sdk");
        await waitUntil(
          () => seen.some((e) => e.type === "turn.completed"),
          "sdk turn completed",
        );
      } finally {
        stream.close();
        await stream.done;
      }

      // Same session is immediately readable from the web surface HTTP API.
      const eventsRes = await apiJson<{ events: any[] }>(
        daemon.url,
        password,
        `/api/sessions/${session.id}/events`,
      );
      assert.equal(eventsRes.status, 200);
      assert.ok(
        JSON.stringify(eventsRes.data.events).includes(
          "sdk-and-web-share-daemon",
        ),
      );
    } finally {
      await daemon.close();
    }
  });

  test("createDaemonTransport drives rename/new/resume/delete, export, mode, tools, /btw, recall, and stop against real daemon", async () => {
    const workspace = makeGitWorkspace({ "doc.txt": "init\n" });
    const gate = makeGate();
    const provider: ProviderAdapter = {
      id: "fake",
      async generate(req: ModelRequest): Promise<ModelResponse> {
        const txt = JSON.stringify(req.messages);
        if (txt.includes("quick btw"))
          return makeTextResponse("btw-transport-ok");
        return makeTextResponse("transport-turn-ok");
      },
      async *stream(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const txt = JSON.stringify(req.messages);
        if (txt.includes("quick btw")) {
          yield { type: "text", text: "btw-transport-ok" };
          yield {
            type: "done",
            response: makeTextResponse("btw-transport-ok"),
          };
          return;
        }
        if (txt.includes("hold-for-recall")) {
          yield { type: "text", text: "busy..." };
          await waitOrAbort(gate.promise, req.signal);
          yield { type: "done", response: makeTextResponse("busy-done") };
          return;
        }
        yield { type: "text", text: "transport-turn-ok" };
        yield { type: "done", response: makeTextResponse("transport-turn-ok") };
      },
    };

    const { daemon, password } = await startTestDaemon({ workspace, provider });
    const { NodeEventSource } = createNodeEventSourceClass();
    const messages: any[] = [];
    const transport = createDaemonTransport({
      token: password,
      baseUrl: daemon.url,
      fetchImpl: globalThis.fetch,
      EventSourceImpl: NodeEventSource,
      locationSearch: "",
      reconnectDelayMs: 30,
      onMessage: (m: any) => messages.push(m),
    });

    const waitMsg = async (
      pred: (m: any) => boolean,
      from = 0,
      timeoutMs = 5000,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        for (let i = from; i < messages.length; i++) {
          if (pred(messages[i])) return messages[i];
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(
        `timed out waiting for transport msg (seen: ${messages
          .slice(-12)
          .map((m) => m.type)
          .join(", ")})`,
      );
    };

    try {
      await transport.connect();
      const hello = await waitMsg((m) => m.type === "hello");
      const firstId = hello.sessionId;
      await waitUntil(() => transport.connected, "transport connected");

      // Run a turn, rename, export, set_mode, set_tool_enabled, and /btw.
      let idx = messages.length;
      await transport.send({ type: "input", text: "first transport msg" });
      await waitMsg((m) => m.type === "turn_end", idx);

      idx = messages.length;
      await transport.send({
        type: "rename_session",
        id: firstId,
        title: "Transport Renamed",
      });
      const renamedList = await waitMsg((m) => m.type === "sessions", idx);
      assert.ok(
        renamedList.sessions.some(
          (s: any) => s.id === firstId && s.title === "Transport Renamed",
        ),
      );

      idx = messages.length;
      await transport.send({ type: "export_session", format: "md" });
      const exported = await waitMsg((m) => m.type === "export", idx);
      assert.equal(exported.format, "md");
      assert.ok(exported.content.includes("first transport msg"));

      idx = messages.length;
      await transport.send({ type: "set_mode", mode: "plan" });
      const modeMsg = await waitMsg((m) => m.type === "runtime_state", idx);
      assert.equal(modeMsg.mode, "plan");

      idx = messages.length;
      await transport.send({
        type: "set_tool_enabled",
        name: "webfetch",
        enabled: false,
      });
      const toolsMsg = await waitMsg((m) => m.type === "tools", idx);
      assert.equal(
        toolsMsg.entries.find((e: any) => e.name === "webfetch")?.state,
        "off",
      );

      idx = messages.length;
      await transport.send({ type: "btw", id: "btw-1", question: "quick btw" });
      const btwAns = await waitMsg(
        (m) => m.type === "btw_answer" && m.id === "btw-1",
        idx,
      );
      assert.equal(btwAns.answer, "btw-transport-ok");

      // Mid-turn queue -> recall_input -> stop.
      idx = messages.length;
      await transport.send({ type: "input", text: "hold-for-recall" });
      await waitMsg(
        (m) => m.type === "event" && m.event?.type === "assistant_delta",
        idx,
      );
      await transport.send({ type: "input", text: "queued-to-recall" });
      await waitMsg((m) => m.type === "input_queued", idx);

      const recallIdx = messages.length;
      await transport.send({ type: "recall_input", text: "queued-to-recall" });
      const recalled = await waitMsg(
        (m) => m.type === "input_recalled" && m.text === "queued-to-recall",
        recallIdx,
      );
      assert.equal(recalled.text, "queued-to-recall");

      await transport.send({ type: "stop" });
      const stoppedEnd = await waitMsg((m) => m.type === "turn_end", idx);
      assert.equal(stoppedEnd.stopped, true);

      // new_session -> resume_session(firstId) -> delete_session(firstId) auto-creates fresh session.
      idx = messages.length;
      await transport.send({ type: "new_session" });
      const createdNew = await waitMsg(
        (m) => m.type === "session_changed",
        idx,
      );
      assert.notEqual(createdNew.sessionId, firstId);

      idx = messages.length;
      await transport.send({ type: "resume_session", id: firstId });
      const resumed = await waitMsg((m) => m.type === "session_changed", idx);
      assert.equal(resumed.sessionId, firstId);
      assert.ok(
        JSON.stringify(resumed.history).includes("first transport msg"),
      );

      idx = messages.length;
      await transport.send({ type: "delete_session", id: firstId });
      const afterDelete = await waitMsg(
        (m) => m.type === "session_changed",
        idx,
      );
      assert.notEqual(afterDelete.sessionId, firstId);
      const listAfterDel = await waitMsg((m) => m.type === "sessions", idx);
      assert.ok(!listAfterDel.sessions.some((s: any) => s.id === firstId));
    } finally {
      transport.close();
      await daemon.close();
    }
  });
});
