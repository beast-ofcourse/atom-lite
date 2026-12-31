// Shared harness, fake providers, and tools for the web protocol tests.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { execFileSync } from "node:child_process";
import { WebSocket } from "ws";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { checkApproval } from "../../dist/runtime/approvals.js";
import {
  InMemorySession,
  JsonlSessionStore,
  type Session,
} from "../../dist/sessions/store.js";
import { startWebServer } from "../../dist/web/server.js";
import type { WebModel } from "../../dist/web/protocol.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import type {
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "../../dist/types.js";

const tempWorkspaces: string[] = [];
let tempCleanupRegistered = false;

/** Creates a temp workspace that is removed when the test process exits. */
export function tempWorkspace(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (!tempCleanupRegistered) {
    tempCleanupRegistered = true;
    process.on("exit", () => {
      for (const workspace of tempWorkspaces) {
        rmSync(workspace, { recursive: true, force: true });
      }
    });
  }
  tempWorkspaces.push(dir);
  return dir;
}

export interface WebRuntime {
  runtime: AgentRuntime;
  session: Session;
  approvals: any;
  workspace: string;
}

export interface BuildOptions {
  provider?: ProviderAdapter;
  tools?: any[];
  workspace?: string;
  session?: Session;
  questions?: any;
}

export function buildRuntime(
  responses: any[] = [],
  options: BuildOptions = {},
): WebRuntime {
  const workspace = options.workspace ?? tempWorkspace("web-ws-");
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
    provider: options.provider ?? new FakeProvider(responses),
    workspace,
    tools: options.tools ?? [],
    mode: "yolo",
    approvals,
    questions: options.questions,
  });
  const session =
    options.session ?? new InMemorySession("s1", workspace, "fake");
  return { runtime, session, approvals, workspace };
}

export async function start(
  built: WebRuntime,
  extras: {
    store?: JsonlSessionStore;
    theme?: "light" | "dark";
    themeName?: string;
    approvalGraceMs?: number;
    maxClients?: number;
    maxMessageBytes?: number;
    maxReplayBytes?: number;
    models?: WebModel[];
    switchModel?: (provider: string, model: string) => any;
    agent?: string | null;
    agents?: (workspace: string) => any[];
    switchAgent?: (name: string, workspace: string) => any;
    mode?: "plan" | "yolo";
    variant?: string;
    effort?: string;
    setMode?: (mode: "plan" | "yolo") => void;
    setVariant?: (variant: string) => void;
    setEffort?: (effort: string) => void;
    defaultVariant?: (provider: string, model: string) => string | undefined;
    refreshModels?: () => Promise<any[]>;
    providers?: () => any[];
    connectProvider?: (id: string, apiKey: string | undefined) => any;
    rewritePrompt?: (draft: string) => Promise<string>;
    skills?: () => any[];
    mcpStatus?: () => any[];
    setMcpEnabled?: (name: string, enabled: boolean) => any;
    toolsStatus?: () => any;
    setToolEnabled?: (name: string, enabled: boolean) => any;
    questions?: any;
    pickDirectory?: () => Promise<string | null>;
    allowedHost?: string;
    subagents?: Parameters<typeof startWebServer>[0]["subagents"];
    transcripts?: Parameters<typeof startWebServer>[0]["transcripts"];
  } = {},
) {
  return startWebServer({
    runtime: built.runtime,
    session: built.session,
    approvals: built.approvals,
    providerName: "fake",
    model: "fake-model",
    store: extras.store,
    workspace: built.workspace,
    theme: extras.theme,
    themeName: extras.themeName,
    models: extras.models,
    switchModel: extras.switchModel,
    agent: extras.agent,
    agents: extras.agents,
    switchAgent: extras.switchAgent,
    mode: extras.mode,
    variant: extras.variant,
    effort: extras.effort,
    setMode: extras.setMode,
    setVariant: extras.setVariant,
    setEffort: extras.setEffort,
    defaultVariant: extras.defaultVariant,
    refreshModels: extras.refreshModels,
    providers: extras.providers,
    connectProvider: extras.connectProvider,
    rewritePrompt: extras.rewritePrompt,
    skills: extras.skills,
    mcpStatus: extras.mcpStatus,
    setMcpEnabled: extras.setMcpEnabled,
    toolsStatus: extras.toolsStatus,
    setToolEnabled: extras.setToolEnabled,
    questions: extras.questions,
    pickDirectory: extras.pickDirectory,
    approvalGraceMs: extras.approvalGraceMs,
    maxClients: extras.maxClients,
    maxMessageBytes: extras.maxMessageBytes,
    maxReplayBytes: extras.maxReplayBytes,
    allowedHost: extras.allowedHost,
    subagents: extras.subagents,
    transcripts: extras.transcripts,
    port: 0,
    openBrowser: false,
  });
}

/** A client that buffers every message from the moment it connects. */
export class Client {
  readonly ws: WebSocket;
  readonly messages: any[] = [];
  private waiters: Array<{
    matches: (message: any) => boolean;
    resolve: (m: any) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("error", () => {});
    this.ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      this.messages.push(msg);
      for (const waiter of [...this.waiters]) {
        if (waiter.matches(msg)) {
          clearTimeout(waiter.timer);
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.resolve(msg);
        }
      }
    });
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await once(this.ws, "open");
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message));
  }

  sendBinary(frame: Uint8Array): void {
    this.ws.send(frame);
  }

  /** Resolve with the first matching message (past or future). */
  waitFor(type: string, timeoutMs = 5000): Promise<any> {
    const existing = this.messages.find((m) => m.type === type);
    if (existing) return Promise.resolve(existing);
    return this.waitForMatching((m) => m.type === type, timeoutMs);
  }

  /** Resolve with the next message of this type, ignoring earlier ones. */
  waitForNext(type: string, timeoutMs = 5000): Promise<any> {
    return this.waitForMatching((m) => m.type === type, timeoutMs);
  }

  /** Resolve with the first message matching an arbitrary predicate. */
  waitForMatching(
    matches: (message: any) => boolean,
    timeoutMs = 5000,
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer);
        reject(new Error("timed out waiting for a matching message"));
      }, timeoutMs);
      this.waiters.push({ matches, resolve, reject, timer });
    });
  }

  /** Resolve with a message received after the given buffer index. */
  waitForMatchingFrom(
    index: number,
    matches: (message: any) => boolean,
    timeoutMs = 5000,
  ): Promise<any> {
    const existing = this.messages.slice(index).find(matches);
    if (existing) return Promise.resolve(existing);
    return this.waitForMatching(matches, timeoutMs);
  }

  close(): void {
    this.ws.close();
  }
}

/** Status code of a raw GET with exactly the given headers. */
export function rawStatus(
  port: number,
  headers: Record<string, string>,
  path = "/",
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, headers },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

export async function waitUntil(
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

/** Assistant text a client has received so far. */
export function assistantTextOf(client: Client): string {
  return client.messages
    .filter((m) => m.type === "event" && m.event.type === "assistant_text")
    .map((m) => m.event.text)
    .join("");
}

/** Wait for one runtime event of a given type. */
export function waitForEvent(client: Client, type: string, timeoutMs = 5000) {
  return client.waitForMatching(
    (m) => m.type === "event" && m.event?.type === type,
    timeoutMs,
  );
}

/** History events a transcript renders; bookkeeping events are ignored. */
export function historyMessages(events: any[] = []): any[] {
  return events.filter((event) =>
    ["user_message", "assistant_message", "tool_result"].includes(event.type),
  );
}

/** A provider that emits real deltas, so the stream is exercised end to end. */
export class StreamingProvider implements ProviderAdapter {
  readonly id = "stream";
  readonly model = "stream-model";

  async generate(_request: ModelRequest): Promise<ModelResponse> {
    return {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "hello" }],
      },
      toolCalls: [],
      finishReason: "stop",
    };
  }

  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { type: "text", text: "hel" };
    yield { type: "text", text: "lo" };
    yield {
      type: "done",
      response: {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "hello" }],
        },
        toolCalls: [],
        finishReason: "stop",
      },
    };
  }
}

/** A provider that fails before producing a response. */
export class FailingProvider implements ProviderAdapter {
  readonly id = "fail";
  readonly model = "fail-model";

  async generate(_request: ModelRequest): Promise<ModelResponse> {
    throw new Error("PROVIDER_AUTH_FAILED: provider exploded");
  }
}

/** A provider that bursts output, then holds the turn open. */
export class BurstProvider implements ProviderAdapter {
  readonly id = "burst";
  readonly model = "burst-model";
  private openGate!: () => void;
  private gate = new Promise<void>((resolve) => {
    this.openGate = resolve;
  });

  open(): void {
    this.openGate();
  }

  async generate(_request: ModelRequest): Promise<ModelResponse> {
    throw new Error("unused");
  }

  async *stream(): AsyncIterable<ModelStreamEvent> {
    const text = "x".repeat(100);
    for (let i = 0; i < 50; i++) {
      yield { type: "text", text };
    }
    await this.gate;
    yield {
      type: "done",
      response: {
        message: {
          role: "assistant",
          content: [{ type: "text", text: text.repeat(50) }],
        },
        toolCalls: [],
        finishReason: "stop",
      },
    };
  }
}

/**
 * A provider whose first request blocks until the test opens the gate, so the
 * test can send input while the turn is genuinely running.
 */
export class GatedProvider implements ProviderAdapter {
  readonly id = "gated";
  readonly model = "gated-model";
  readonly requests: ModelRequest[] = [];
  private openGate!: () => void;
  private gate = new Promise<void>((resolve) => {
    this.openGate = resolve;
  });

  open(): void {
    this.openGate();
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    if (this.requests.length === 1) await this.gate;
    return {
      message: {
        role: "assistant",
        content: [{ type: "text", text: `reply ${this.requests.length}` }],
      },
      toolCalls: [],
      finishReason: "stop",
    };
  }
}

/** A streaming provider whose thinking is folded into the final message. */
export class ThinkingProvider implements ProviderAdapter {
  readonly id = "thinking";
  readonly model = "thinking-model";

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "answer" }],
      },
      toolCalls: [],
      finishReason: "stop",
    };
  }

  async *stream(): AsyncGenerator<ModelStreamEvent> {
    yield { type: "thinking", text: "Weigh the options." };
    yield { type: "text", text: "answer" };
    yield {
      type: "done",
      response: {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "answer" }],
        },
        toolCalls: [],
        finishReason: "stop",
      },
    };
  }
}

/**
 * A provider whose first request blocks until the turn is aborted. The signal
 * rejection uses the browser/fetch abort wording rather than USER_CANCELLED,
 * so the server must key the stopped state off the signal itself.
 */
export class AbortableProvider implements ProviderAdapter {
  readonly id = "abortable";
  readonly model = "abortable-model";
  started = false;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.started = true;
    return await new Promise<ModelResponse>((_, reject) => {
      const signal = request.signal;
      if (!signal) return;
      if (signal.aborted) {
        reject(new Error("This operation was aborted"));
        return;
      }
      signal.addEventListener(
        "abort",
        () => reject(new Error("This operation was aborted")),
        { once: true },
      );
    });
  }
}

/**
 * A session whose first flush blocks until released, so a test can deliver
 * input exactly in the window between a turn finishing and `turn_end`.
 */
export class SlowFlushSession implements Session {
  readonly inner: Session;
  flushCount = 0;
  private openFlush!: () => void;
  private firstFlush = new Promise<void>((resolve) => {
    this.openFlush = resolve;
  });

  constructor(inner: Session) {
    this.inner = inner;
  }

  get id(): string {
    return this.inner.id;
  }

  get workspace(): string {
    return this.inner.workspace;
  }

  get provider(): string {
    return this.inner.provider;
  }

  get messages(): Session["messages"] {
    return this.inner.messages;
  }

  set messages(messages: Session["messages"]) {
    this.inner.messages = messages;
  }

  get events() {
    return this.inner.events;
  }

  appendMessage(message: Parameters<Session["appendMessage"]>[0]): void {
    this.inner.appendMessage(message);
  }

  appendEvent(event: unknown): void {
    this.inner.appendEvent?.(event);
  }

  async flush(): Promise<void> {
    this.flushCount++;
    if (this.flushCount === 1) await this.firstFlush;
    await this.inner.flush?.();
  }

  release(): void {
    this.openFlush();
  }
}

/** A tool that asks approval, emits output, then blocks until released. */
export function gatedTool() {
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  return {
    open: () => openGate(),
    tool: {
      definition: {
        name: "slow",
        description: "ask, stream, then wait",
        parameters: { type: "object", properties: {} },
      },
      annotations: { readOnlyHint: false },
      async execute(call: any, ctx: any) {
        const decision = await checkApproval(ctx.approvals, {
          command: "slow work",
          cwd: ctx.workspace,
          timeoutMs: 0,
          sandboxed: false,
          tool: "slow",
        });
        if (!decision.allowed) {
          return {
            toolCallId: call.id,
            name: "slow",
            content: "SLOW_DENIED",
            isError: true,
          };
        }
        ctx.onToolOutput?.(call, "stdout", "chunk\n");
        await gate;
        return {
          toolCallId: call.id,
          name: "slow",
          content: "finished",
        };
      },
    },
  };
}

/** A mutating tool that asks the runtime's approval context before running. */
export function mutatingTool(log: string[]) {
  return {
    definition: {
      name: "mutate",
      description: "pretend to mutate the workspace",
      parameters: { type: "object", properties: {} },
    },
    annotations: { readOnlyHint: false },
    async execute(call: any, ctx: any) {
      const decision = await checkApproval(ctx.approvals, {
        command: "mutate the workspace",
        cwd: ctx.workspace,
        timeoutMs: 0,
        sandboxed: false,
        tool: "mutate",
      });
      log.push(decision.allowed ? "allowed" : "denied");
      return {
        toolCallId: call.id,
        name: "mutate",
        content: decision.allowed ? "mutated" : "MUTATION_DENIED",
        isError: !decision.allowed,
      };
    },
  };
}

export function echoTool() {
  return {
    definition: {
      name: "echo",
      description: "echo text",
      parameters: { type: "object", properties: { text: { type: "string" } } },
    },
    annotations: { readOnlyHint: true },
    async execute(call: any, ctx: any) {
      ctx.onToolOutput?.(call, "stdout", "first chunk\n");
      ctx.onToolOutput?.(call, "stdout", "second chunk\n");
      return {
        toolCallId: call.id,
        name: "echo",
        content: "echoed",
      };
    },
  };
}

export function userTexts(session: Session): string[] {
  return session.messages
    .filter((m) => m.role === "user")
    .map((m) =>
      m.content
        .filter((p: any) => p.type === "text")
        .map((p: any) => p.text)
        .join(""),
    );
}

export function fileWriterTool(workspace: string) {
  return {
    definition: {
      name: "writefile",
      description: "write file.txt",
      parameters: { type: "object", properties: {} },
    },
    annotations: { readOnlyHint: false },
    async execute(call: any) {
      writeFileSync(join(workspace, "file.txt"), "edited\n");
      return { toolCallId: call.id, name: "writefile", content: "wrote" };
    },
  };
}

export function gitWorkspace(): string {
  const dir = tempWorkspace("web-edit-ws-");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "file.txt"), "original\n");
  return dir;
}

export async function putFile(
  server: Awaited<ReturnType<typeof start>>,
  path: string,
  body: { revision: string; content: string },
  headers: Record<string, string> = {},
): Promise<Response> {
  const endpoint = new URL("/file", server.url);
  endpoint.searchParams.set("token", server.token);
  endpoint.searchParams.set("path", path);
  return fetch(endpoint, {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

export async function openTerminal(
  client: Client,
  id: string,
  cols = 80,
  rows = 24,
  attachmentId = `${id}-controller`,
): Promise<void> {
  client.send({ type: "terminal_open", id, cols, rows });
  const request = await client.waitForNext("approval_request");
  client.send({ type: "approval", id: request.id, decision: "approve" });
  const started = await client.waitForMatchingFrom(
    0,
    (message) => message.type === "terminal_started" && message.id === id,
  );
  assert.equal(started.id, id);
  client.send({ type: "terminal_attach", id, attachmentId, cursor: 0 });
  const attached = await client.waitForMatchingFrom(
    0,
    (message) => message.type === "terminal_attached" && message.id === id,
  );
  assert.equal(attached.role, "controller");
  assert.equal(attached.cols, cols);
  assert.equal(attached.rows, rows);
  await client.waitForMatchingFrom(
    0,
    (message) =>
      message.type === "terminal_replay_complete" && message.id === id,
  );
}

export async function attachTerminal(
  client: Client,
  id: string,
  attachmentId: string,
  cursor = 0,
  role: "controller" | "observer" = "observer",
): Promise<any> {
  const before = client.messages.length;
  client.send({ type: "terminal_attach", id, attachmentId, cursor });
  const attached = await client.waitForMatchingFrom(
    before,
    (message) => message.type === "terminal_attached" && message.id === id,
  );
  assert.equal(attached.role, role);
  await client.waitForMatchingFrom(
    before,
    (message) =>
      message.type === "terminal_replay_complete" && message.id === id,
  );
  return attached;
}

export function binaryFrame(
  cols: number,
  rows: number,
  id: string,
  payload: string | Buffer,
): Buffer {
  const bytes =
    typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const shellId = Buffer.from(id, "utf8");
  const frame = Buffer.alloc(7 + shellId.length + bytes.length);
  frame[0] = 1;
  frame.writeUInt16BE(cols, 1);
  frame.writeUInt16BE(rows, 3);
  frame.writeUInt16BE(shellId.length, 5);
  shellId.copy(frame, 7);
  bytes.copy(frame, 7 + shellId.length);
  return frame;
}

export function terminalOutput(
  client: Client,
  id: string,
  text: string | RegExp,
) {
  const output = () =>
    client.messages
      .filter(
        (message) => message.type === "terminal_output" && message.id === id,
      )
      .map((message) => message.data)
      .join("");
  const matches = () =>
    typeof text === "string" ? output().includes(text) : text.test(output());
  if (matches()) return Promise.resolve();
  return client.waitForMatching(
    (message) =>
      message.type === "terminal_output" && message.id === id && matches(),
  );
}

export function terminalExit(client: Client, id: string) {
  const existing = client.messages.find(
    (message) => message.type === "terminal_exited" && message.id === id,
  );
  if (existing) return Promise.resolve(existing);
  return client.waitForMatching(
    (message) => message.type === "terminal_exited" && message.id === id,
  );
}

export const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

export async function startLongShell(
  client: Client,
  workspace: string,
  id: string,
): Promise<number> {
  const pidPath = join(workspace, `${id}.pid`);
  client.send({ type: "terminal_open", id });
  const request = await client.waitForNext("approval_request");
  client.send({ type: "approval", id: request.id, decision: "approve" });
  await client.waitForMatchingFrom(
    0,
    (m) => m.type === "terminal_started" && m.id === id,
  );
  client.send({
    type: "terminal_attach",
    id,
    attachmentId: `${id}-controller`,
    cursor: 0,
  });
  await client.waitForMatchingFrom(
    0,
    (m) => m.type === "terminal_attached" && m.id === id,
  );
  client.send({
    type: "terminal_input",
    id,
    data: `echo $$ > ${pidPath}; printf 'READY_%s\\n' "$$"; read answer\r`,
  });
  await terminalOutput(client, id, /READY_\d+/);
  return Number(readFileSync(pidPath, "utf8").trim());
}

export async function expectError(
  client: Client,
  send: () => void,
  pattern: RegExp,
): Promise<void> {
  const before = client.messages.length;
  send();
  const error = await client.waitForMatchingFrom(
    before,
    (message) => message.type === "error",
  );
  assert.match(error.message, pattern);
}
