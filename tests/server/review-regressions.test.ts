// Focused regression test suite pinning security, concurrency, PTY, LSP, and
// browser-transport bugs discovered during reviews and E2E testing.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
} from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Isolate environment BEFORE dynamically importing daemon/config modules.
const isolatedRoot = realpathSync(
  mkdtempSync(join(tmpdir(), "atom-review-regressions-")),
);
const isolatedHome = join(isolatedRoot, "home");
const isolatedConfig = join(isolatedRoot, "config");
const isolatedState = join(isolatedRoot, "state");
const isolatedPi = join(isolatedRoot, "pi");
const defaultWorkspace = join(isolatedRoot, "workspace");

for (const dir of [
  isolatedHome,
  isolatedConfig,
  isolatedState,
  isolatedPi,
  defaultWorkspace,
]) {
  mkdirSync(dir, { recursive: true });
}

process.env.HOME = isolatedHome;
process.env.XDG_CONFIG_HOME = isolatedConfig;
process.env.XDG_STATE_HOME = isolatedState;
process.env.PI_CODING_AGENT_DIR = isolatedPi;
process.env.ATOM_LITE_TELEMETRY = "0";

const { AgentRuntime } = await import("../../dist/agent/loop.js");
const { DefaultAgentRegistry } = await import("../../dist/agents/registry.js");
const { AtomLiteClient } = await import("../../dist/client/client.js");
const { RemoteRuntime, RemoteSession } =
  await import("../../dist/client/remote-session.js");
const { defaultUserConfigPath, userStateDir } =
  await import("../../dist/config/paths.js");
const { ConfigSchema } = await import("../../dist/config/schema.js");
const { ExtensionLoader } = await import("../../dist/extensions/loader.js");
const {
  definition: lspDefinition,
  initLsp,
  lspEnabled,
  shutdownLsp,
} = await import("../../dist/lsp/index.js");
const { McpManager } = await import("../../dist/mcp/manager.js");
const { FakeProvider } = await import("../../dist/providers/fake.js");
const { defaultPtyRegistrationPath } = await import("../../dist/pty/daemon.js");
const { BackgroundTaskManager } =
  await import("../../dist/runtime/background-tasks.js");
const { SubagentTranscriptService } =
  await import("../../dist/runtime/subagent-transcript.js");
const { UndoManager } = await import("../../dist/runtime/undo.js");
const { startDaemon } = await import("../../dist/server/daemon.js");
const { DaemonHttpError } = await import("../../dist/server/interfaces.js");
const { SessionManager } = await import("../../dist/server/session-manager.js");
const { WorkspaceManager } = await import("../../dist/server/workspace.js");
const { createContenderPool } =
  await import("../../dist/service/contenders.js");
const { MAX_CONTENDERS } = await import("../../dist/service/protocol.js");
const { JsonlSessionStore } = await import("../../dist/sessions/store.js");
const { DefaultSkillRegistry } = await import("../../dist/skills/registry.js");
const { ToolControl } = await import("../../dist/tools/tool-control.js");
const { ToolDisabledState } = await import("../../dist/tools/user-disabled.js");
const { createDaemonTransport } = await import("../../web/transport.js");

import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { ApprovalContext } from "../../dist/runtime/approvals.js";
import type { QuestionContext } from "../../dist/runtime/questions.js";
import type {
  CreateSessionRuntimeFn,
  EventFeedLike,
  SessionRuntimeBundle,
  TerminalBackendLike,
  WorkspaceContextLike,
  WorkspaceManagerLike,
} from "../../dist/server/interfaces.js";
import type { DaemonEvent, WebModel } from "../../dist/server/protocol.js";
import type {
  ContenderExit,
  ServiceContender,
} from "../../dist/service/contenders.js";
import type { ModelRequest, ModelResponse } from "../../dist/types.js";

// ---------------------------------------------------------------------------
// Shared isolation, HTTP/SSE, and cleanup helpers
// ---------------------------------------------------------------------------

const tempDirs: string[] = [isolatedRoot];
const trackedPtyStateDirs = new Set<string>([userStateDir()]);

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function bestEffortKillRegisteredPty(resolvedStateDir: string): void {
  try {
    const regPath = defaultPtyRegistrationPath(resolvedStateDir);
    if (!existsSync(regPath)) return;
    const reg = JSON.parse(readFileSync(regPath, "utf8")) as { pid?: number };
    if (typeof reg.pid === "number" && reg.pid > 0 && isPidAlive(reg.pid)) {
      process.kill(reg.pid, "SIGTERM");
    }
  } catch {
    // Already exited or registration cleaned up.
  }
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

function jsonReq(
  port: number,
  password: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any; text: string }> {
  const payload =
    body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : undefined;
  return new Promise((resolvePromise, rejectPromise) => {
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
            // Non-JSON response body.
          }
          resolvePromise({ status: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on("error", rejectPromise);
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
            const dataLine = frame
              .split("\n")
              .find((line) => line.startsWith("data: "));
            if (!dataLine) continue;
            const parsed = JSON.parse(dataLine.slice(6)) as DaemonEvent;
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
                    if (predicate(events[i])) {
                      return Promise.resolve(events[i]);
                    }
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

async function createApprovedTerminal(
  port: number,
  password: string,
  sessionId: string,
  sse: SseClient,
  body: { id: string; cols?: number; rows?: number },
  decision: "approve" | "trust-session" = "trust-session",
): Promise<{ status: number; json: any; text: string }> {
  const fromIdx = sse.events.length;
  const reqPromise = jsonReq(
    port,
    password,
    "POST",
    `/api/sessions/${encodeURIComponent(sessionId)}/terminals`,
    body,
  );
  const approvalEv = await sse.waitFor(
    (ev) => ev.type === "approval.requested",
    fromIdx,
  );
  const approvalId = (approvalEv.data as { id: string }).id;
  const approvalRes = await jsonReq(
    port,
    password,
    "POST",
    `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
    { decision },
  );
  assert.equal(approvalRes.status, 200);
  return await reqPromise;
}

class GatedProvider implements ProviderAdapter {
  readonly id = "fake";
  readonly requests: ModelRequest[] = [];
  private readonly gates: Array<{
    entered: Promise<void>;
    resolveEntered: () => void;
    release: (response: ModelResponse | Error) => void;
    promise: Promise<ModelResponse>;
  }> = [];
  private callIndex = 0;

  addGate(): {
    entered: Promise<void>;
    finish: (text: string) => void;
    fail: (error: Error) => void;
  } {
    let resolveEntered!: () => void;
    const entered = new Promise<void>((r) => {
      resolveEntered = r;
    });
    let release!: (response: ModelResponse | Error) => void;
    const promise = new Promise<ModelResponse>((res, rej) => {
      release = (val) => {
        if (val instanceof Error) rej(val);
        else res(val);
      };
    });
    this.gates.push({ entered, resolveEntered, release, promise });
    return {
      entered,
      finish: (text: string) =>
        release({
          message: { role: "assistant", content: [{ type: "text", text }] },
          toolCalls: [],
          finishReason: "stop",
          usage: { input: 10, output: 5 },
        }),
      fail: (error: Error) => release(error),
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const gate = this.gates[this.callIndex++];
    if (!gate) {
      return {
        message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
        toolCalls: [],
        finishReason: "stop",
      };
    }
    gate.resolveEntered();
    return new Promise<ModelResponse>((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        rejectPromise(err);
      };
      if (request.signal?.aborted) {
        onAbort();
        return;
      }
      request.signal?.addEventListener("abort", onAbort, { once: true });
      gate.promise.then(
        (res) => {
          request.signal?.removeEventListener("abort", onAbort);
          resolvePromise(res);
        },
        (err) => {
          request.signal?.removeEventListener("abort", onAbort);
          rejectPromise(err);
        },
      );
    });
  }
}

// Minimal test doubles for direct SessionManager unit test (Regression #1).
class StubEventFeed implements EventFeedLike {
  readonly events: DaemonEvent[] = [];
  private seq = 0;

  attach(): string {
    return `sub-${++this.seq}`;
  }
  addSubscriber(): string {
    return `sub-${++this.seq}`;
  }
  removeSubscriber(): void {}
  publish<T>(type: string, data: T, sessionId?: string): DaemonEvent<T> {
    const ev: DaemonEvent<T> = {
      id: String(++this.seq),
      type,
      ...(sessionId !== undefined ? { sessionId } : {}),
      data,
      timestamp: new Date().toISOString(),
    };
    this.events.push(ev);
    return ev;
  }
  sendToSubscriber(): boolean {
    return true;
  }
  subscriberCount(): number {
    return 0;
  }
  onSubscriberClose(): () => void {
    return () => {};
  }
  closeAll(): void {}
}

class StubTerminalBackend implements TerminalBackendLike {
  readonly persistent = false;
  liveCount(): number {
    return 0;
  }
  async terminateSession(): Promise<void> {}
  async create(): Promise<any> {
    throw new Error("not implemented");
  }
  async list(): Promise<any[]> {
    return [];
  }
  async get(): Promise<any> {
    return undefined;
  }
  async write(): Promise<void> {}
  async resize(): Promise<void> {}
  async attach(): Promise<any> {
    throw new Error("not implemented");
  }
  async detach(): Promise<void> {}
  async takeover(): Promise<void> {}
  async terminate(): Promise<void> {}
  async detachSubscriber(): Promise<void> {}
  async close(): Promise<void> {}
}

class StubWorkspaceManager implements WorkspaceManagerLike {
  private readonly contexts = new Map<string, WorkspaceContextLike>();

  get(root: string): WorkspaceContextLike {
    const resolved = existsSync(root)
      ? realpathSync(resolve(root))
      : resolve(root);
    let ctx = this.contexts.get(resolved);
    if (!ctx) {
      const config = ConfigSchema.parse({
        defaultProvider: "fake",
        providers: {
          fake: { type: "fake", model: "fake-model" },
        },
      });
      const agentRegistry = new DefaultAgentRegistry(resolved, {
        projectTrusted: false,
      });
      ctx = {
        root: resolved,
        loadConfig: () => ({ config, warnings: [] }),
        warnings: () => [],
        agents: () => agentRegistry,
        skills: () => new DefaultSkillRegistry(resolved).list(),
        skillRegistry: () => new DefaultSkillRegistry(resolved),
        promptTemplates: () => [],
        trusted: () => false,
        ensureLsp: () => {},
        invalidateCaches: () => {},
      };
      this.contexts.set(resolved, ctx);
    }
    return ctx;
  }

  invalidate(root?: string): void {
    if (root) this.contexts.delete(resolve(root));
    else this.contexts.clear();
  }

  allRoots(): string[] {
    return [...this.contexts.keys()];
  }
}

function buildMinimalRuntimeBundle(workspace: string): SessionRuntimeBundle {
  const provider = new FakeProvider([{ text: "hello" }]);
  let trusted = false;
  const approvals: ApprovalContext = {
    mode: "trusted",
    isTrusted: () => trusted,
    trustSession: () => {
      trusted = true;
    },
    resetTrust: () => {
      trusted = false;
    },
    nonInteractive: false,
  };
  const questions: QuestionContext = { nonInteractive: false };
  const backgroundTasks = new BackgroundTaskManager();
  const subagentTranscripts = new SubagentTranscriptService({
    statusOf: (id) => backgroundTasks.get(id)?.status,
  });
  const undoManager = new UndoManager();
  const disabledTools = new ToolDisabledState();
  const runtime = new AgentRuntime({
    provider,
    model: "fake-model",
    workspace,
    tools: [],
    approvals,
    questions,
    backgroundTasks,
    mode: "yolo",
    variant: "default",
    allowWarming: false,
    retry: { maxRetries: 0 },
    getDisabledTools: () => disabledTools.list(),
  });
  const extensionLoader = new ExtensionLoader({ cwd: workspace });
  const config = ConfigSchema.parse({
    defaultProvider: "fake",
    providers: { fake: { type: "fake", model: "fake-model" } },
  });
  const modelList: WebModel[] = [
    {
      provider: "fake",
      model: "fake-model",
      variants: ["default"],
    },
  ];
  const toolControl = new ToolControl({
    state: disabledTools,
    inventory: () => ({ entries: [], noTools: true }),
    onChange: () => {},
  });

  return {
    runtime,
    config,
    warnings: [],
    providerName: "fake",
    model: "fake-model",
    variant: "default",
    mode: "yolo",
    agent: null,
    approvals,
    questions,
    backgroundTasks,
    subagentTranscripts,
    undoManager,
    extensionLoader,
    disabledTools,
    toolControl,
    currentTools: () => [],
    toolsSnapshot: () => ({ entries: [], disabledCount: 0, noTools: true }),
    models: () => modelList,
    refreshModels: async () => modelList,
    switchModel: async (providerName, modelId) => ({
      provider: providerName,
      model: modelId,
      variant: "default",
      models: modelList,
    }),
    setAgent: async (name) => ({ agent: name, agents: [] }),
    setWorkspace: () => {},
    refreshTools: () => {},
    dispose: async () => {
      backgroundTasks.cancelAll();
      runtime.dispose();
    },
  };
}

after(async () => {
  await shutdownLsp().catch(() => {});
  for (const stateDir of trackedPtyStateDirs) {
    bestEffortKillRegisteredPty(stateDir);
  }
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
});

// ---------------------------------------------------------------------------
// 1. Concurrent session-cap serialization (SessionManager.reserveCapacitySlot)
// ---------------------------------------------------------------------------

describe("1. Concurrent session-cap serialization (SessionManager.reserveCapacitySlot)", () => {
  test("admits at most maxOpenSessions under concurrent create() and rejects the contender with 409 conflict", async () => {
    const ws = makeTempDir("atom-reg1-ws-");
    const store = new JsonlSessionStore({
      rootDir: makeTempDir("atom-reg1-s-"),
    });
    const mcp = new McpManager({ servers: {}, workspace: () => ws });

    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>((r) => {
      enteredFirst = r;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    let createRuntimeCalls = 0;
    const createRuntime: CreateSessionRuntimeFn = async (opts) => {
      createRuntimeCalls += 1;
      if (createRuntimeCalls === 1) {
        enteredFirst();
        await firstGate;
      }
      return buildMinimalRuntimeBundle(opts.session.workspace);
    };

    const manager = new SessionManager({
      store,
      workspaceManager: new StubWorkspaceManager(),
      eventFeed: new StubEventFeed(),
      terminalBackend: new StubTerminalBackend(),
      mcpManager: mcp,
      createRuntime,
      defaultWorkspace: ws,
      maxOpenSessions: 1,
      sessionIdleSweepMs: 0,
    });

    try {
      const p1 = manager.create({ workspace: ws });
      const p2 = manager.create({ workspace: ws });

      await firstEntered;

      // Second concurrent create must fail immediately with 409 while slot 1 is reserved.
      await assert.rejects(
        () => p2,
        (err: unknown) => {
          assert.ok(err instanceof DaemonHttpError);
          assert.equal(err.status, 409);
          assert.equal(err.code, "conflict");
          assert.match(err.message, /too many open sessions/i);
          return true;
        },
      );

      releaseFirst();
      const firstResult = await p1;
      assert.equal(firstResult.created, true);
      assert.equal(createRuntimeCalls, 1);
      assert.equal(manager.allOpen().length, 1);
    } finally {
      releaseFirst();
      await manager.disposeAll("shutdown").catch(() => {});
      await mcp.close().catch(() => {});
    }
  });

  test("restores the reserved slot when an in-flight create() fails so a subsequent create() succeeds", async () => {
    const ws = makeTempDir("atom-reg1b-ws-");
    const store = new JsonlSessionStore({
      rootDir: makeTempDir("atom-reg1b-s-"),
    });
    const mcp = new McpManager({ servers: {}, workspace: () => ws });

    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>((r) => {
      enteredFirst = r;
    });
    let failFirst!: (err: Error) => void;
    const firstGate = new Promise<void>((_res, rej) => {
      failFirst = rej;
    });

    let callCount = 0;
    const createRuntime: CreateSessionRuntimeFn = async (opts) => {
      callCount += 1;
      if (callCount === 1) {
        enteredFirst();
        await firstGate;
      }
      return buildMinimalRuntimeBundle(opts.session.workspace);
    };

    const manager = new SessionManager({
      store,
      workspaceManager: new StubWorkspaceManager(),
      eventFeed: new StubEventFeed(),
      terminalBackend: new StubTerminalBackend(),
      mcpManager: mcp,
      createRuntime,
      defaultWorkspace: ws,
      maxOpenSessions: 1,
      sessionIdleSweepMs: 0,
    });

    try {
      const p1 = manager.create({ workspace: ws });
      await firstEntered;

      // While p1 holds the sole reserved slot, a concurrent create gets 409.
      await assert.rejects(
        () => manager.create({ workspace: ws }),
        (err: unknown) =>
          err instanceof DaemonHttpError &&
          err.status === 409 &&
          err.code === "conflict" &&
          /too many open sessions/i.test(err.message),
      );

      // Fail the pending create and verify the reserved slot is released cleanly.
      failFirst(new Error("simulated runtime init failure"));
      await assert.rejects(() => p1, /simulated runtime init failure/);
      assert.equal(manager.allOpen().length, 0);

      // Subsequent create must now succeed using the restored slot.
      const recovered = await manager.create({ workspace: ws });
      assert.equal(recovered.created, true);
      assert.equal(manager.allOpen().length, 1);
      assert.equal(callCount, 2);
    } finally {
      await manager.disposeAll("shutdown").catch(() => {});
      await mcp.close().catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Queued remote turn correlation, pre-input abort & MAX_QUEUED_TURNS cap
// ---------------------------------------------------------------------------

describe("2. Queued remote turn correlation, pre-input abort, and MAX_QUEUED_TURNS cap", () => {
  test("correlates queued turnId across clients, honors pre-aborted AbortSignal, and enforces MAX_QUEUED_TURNS = 64", async () => {
    const ws = makeTempDir("atom-reg2-ws-");
    const sessionsDir = makeTempDir("atom-reg2-sessions-");
    const password = "reg2-secret";
    const provider = new GatedProvider();

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: ws,
      sessionsDir,
      resumeTurns: false,
      providerOverride: provider,
    });

    let streamA:
      ReturnType<InstanceType<typeof AtomLiteClient>["events"]> | undefined;
    let streamB:
      ReturnType<InstanceType<typeof AtomLiteClient>["events"]> | undefined;

    try {
      const clientA = new AtomLiteClient({ baseUrl: daemon.url, password });
      const clientB = new AtomLiteClient({ baseUrl: daemon.url, password });

      const sessionState = await clientA.createSession({
        workspace: ws,
        noTools: true,
      });

      const remoteSessionA = new RemoteSession(clientA, sessionState);
      const runtimeA = new RemoteRuntime(clientA, remoteSessionA);
      const remoteSessionB = new RemoteSession(clientB, sessionState);
      const runtimeB = new RemoteRuntime(clientB, remoteSessionB);

      let openA!: () => void;
      const openAPromise = new Promise<void>((r) => {
        openA = r;
      });
      streamA = clientA.events({
        sessionId: sessionState.id,
        onOpen: () => openA(),
        onEvent: (ev) => runtimeA.handleDaemonEvent(ev),
      });

      let openB!: () => void;
      const openBPromise = new Promise<void>((r) => {
        openB = r;
      });
      streamB = clientB.events({
        sessionId: sessionState.id,
        onOpen: () => openB(),
        onEvent: (ev) => runtimeB.handleDaemonEvent(ev),
      });

      await Promise.all([openAPromise, openBPromise]);

      // Spy on clientA.input & clientB.input to inspect server responses and call counts.
      const origInputA = clientA.input.bind(clientA);
      let acceptedA: { queued: boolean; turnId?: string } | undefined;
      let resolveInputAPosted!: () => void;
      const inputAPosted = new Promise<void>((r) => {
        resolveInputAPosted = r;
      });
      clientA.input = async (id, text, opts) => {
        const res = await origInputA(id, text, opts);
        acceptedA = res;
        resolveInputAPosted();
        return res;
      };

      const origInputB = clientB.input.bind(clientB);
      let inputBCalls = 0;
      let acceptedB: { queued: boolean; turnId?: string } | undefined;
      let resolveInputBPosted!: () => void;
      const inputBPosted = new Promise<void>((r) => {
        resolveInputBPosted = r;
      });
      clientB.input = async (id, text, opts) => {
        inputBCalls += 1;
        const res = await origInputB(id, text, opts);
        acceptedB = res;
        resolveInputBPosted();
        return res;
      };

      // Turn 1 (Client A) held on Gate 1; Turn 2 (Client B) queued while Turn 1 runs.
      const gate1 = provider.addGate();
      const gate2 = provider.addGate();

      const turn1Promise = runtimeA.runAgentTurn("first");
      await Promise.all([gate1.entered, inputAPosted]);
      assert.ok(acceptedA && acceptedA.queued === false && acceptedA.turnId);

      let turn2Settled = false;
      const turn2Promise = runtimeB.runAgentTurn("second").then((res) => {
        turn2Settled = true;
        return res;
      });

      await inputBPosted;
      assert.ok(acceptedB, "Client B /input must resolve");
      assert.equal(acceptedB.queued, true);
      assert.equal(typeof acceptedB.turnId, "string");
      assert.ok(acceptedB.turnId && acceptedB.turnId.length > 0);
      assert.notEqual(acceptedB.turnId, acceptedA.turnId);

      // Finish Turn 1 -> Client A resolves with Turn 1's result,
      // while Client B MUST remain pending until Turn 2 completes!
      gate1.finish("TURN_1_EXACT_RESULT");
      const result1 = await turn1Promise;
      assert.equal(result1, "TURN_1_EXACT_RESULT");

      // Wait until Turn 2 has actually entered the provider (confirming Turn 1's
      // turn.completed event has been broadcast and Turn 2 is now running).
      await gate2.entered;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        turn2Settled,
        false,
        "Client B runAgentTurn must NOT resolve with Client A's Turn 1 result",
      );

      // Now finish Turn 2 -> Client B resolves with Turn 2's exact result.
      gate2.finish("TURN_2_EXACT_RESULT");
      const result2 = await turn2Promise;
      assert.equal(result2, "TURN_2_EXACT_RESULT");

      // Pre-aborted AbortSignal must throw USER_CANCELLED immediately before posting /input.
      const callsBeforeAbort = inputBCalls;
      const providerCallsBeforeAbort = provider.requests.length;
      const aborted = new AbortController();
      aborted.abort();
      await assert.rejects(
        () => runtimeB.runAgentTurn("never-sent", undefined, aborted.signal),
        (err: unknown) =>
          err instanceof Error && err.message === "USER_CANCELLED",
      );
      assert.equal(
        inputBCalls,
        callsBeforeAbort,
        "pre-aborted runAgentTurn must not call client.input (/input)",
      );
      assert.equal(provider.requests.length, providerCallsBeforeAbort);

      // SessionHost queued-turn capacity cap (MAX_QUEUED_TURNS = 64):
      // Start an active gated turn, enqueue 64 turns (all 200), then 65th must fail with 409 conflict.
      const gate3 = provider.addGate();
      const startActive = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionState.id}/input`,
        { text: "hold-active-turn" },
      );
      assert.equal(startActive.status, 200);
      assert.equal(startActive.json.queued, false);
      await gate3.entered;

      for (let i = 1; i <= 64; i++) {
        const queuedRes = await jsonReq(
          daemon.port,
          password,
          "POST",
          `/api/sessions/${sessionState.id}/input`,
          { text: `queued-input-${i}` },
        );
        assert.equal(
          queuedRes.status,
          200,
          `queued input #${i} should be accepted (got ${queuedRes.status}: ${queuedRes.text})`,
        );
        assert.equal(queuedRes.json.queued, true);
        assert.equal(typeof queuedRes.json.turnId, "string");
      }

      const overflowRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionState.id}/input`,
        { text: "queued-input-65" },
      );
      assert.equal(overflowRes.status, 409);
      assert.equal(overflowRes.json?.error?.code, "conflict");
      assert.match(
        String(overflowRes.json?.error?.message ?? ""),
        /too many queued inputs/i,
      );

      // Stop active turn to clear the 64 queued inputs cleanly before teardown.
      const stopRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionState.id}/stop`,
        {},
      );
      assert.equal(stopRes.status, 200);
    } finally {
      streamA?.close();
      streamB?.close();
      await Promise.allSettled([streamA?.done, streamB?.done]);
      await daemon.close().catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 3. No duplicate model_switched event on POST /api/sessions/:id/model
// ---------------------------------------------------------------------------

describe("3. No duplicate model_switched event on POST /api/sessions/:id/model", () => {
  test("records exactly one model_switched event per HTTP model switch", async () => {
    const ws = makeTempDir("atom-reg3-ws-");
    const sessionsDir = makeTempDir("atom-reg3-sessions-");
    const password = "reg3-secret";

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: ws,
      sessionsDir,
      resumeTurns: false,
      providerOverride: new FakeProvider([]),
    });

    try {
      const created = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        { workspace: ws, noTools: true },
      );
      assert.equal(created.status, 201);
      const sessionId = created.json.session.id as string;

      const switch1 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${encodeURIComponent(sessionId)}/model`,
        { provider: "fake", model: "claude-opus-4" },
      );
      assert.equal(switch1.status, 200);
      assert.equal(switch1.json.session.provider, "fake");
      assert.equal(switch1.json.session.model, "claude-opus-4");

      const eventsAfter1 = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      assert.equal(eventsAfter1.status, 200);
      const switched1 = (eventsAfter1.json.events as Array<any>).filter(
        (ev) => ev.type === "model_switched",
      );
      assert.equal(
        switched1.length,
        1,
        `expected exactly 1 model_switched event, got ${switched1.length}: ${JSON.stringify(switched1)}`,
      );
      assert.equal(switched1[0].provider, "fake");
      assert.equal(switched1[0].model, "claude-opus-4");

      // A second distinct switch must add exactly one more model_switched event.
      const switch2 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${encodeURIComponent(sessionId)}/model`,
        { provider: "fake", model: "gpt-5" },
      );
      assert.equal(switch2.status, 200);

      const eventsAfter2 = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${encodeURIComponent(sessionId)}/events`,
      );
      assert.equal(eventsAfter2.status, 200);
      const switched2 = (eventsAfter2.json.events as Array<any>).filter(
        (ev) => ev.type === "model_switched",
      );
      assert.equal(switched2.length, 2);
      assert.deepEqual(
        switched2.map((ev) => ev.model),
        ["claude-opus-4", "gpt-5"],
      );
    } finally {
      await daemon.close().catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Per-workspace LSP config isolation (src/lsp/index.ts + WorkspaceManager)
// ---------------------------------------------------------------------------

describe("4. Per-workspace LSP config isolation (src/lsp/index.ts + WorkspaceManager)", () => {
  test("opening workspace B with enabled:false or different server disabled flags does not overwrite workspace A's LSP settings", async () => {
    const scriptsDir = makeTempDir("atom-reg4-lsp-script-");
    const wsA = makeTempDir("atom-reg4-ws-a-");
    const wsB = makeTempDir("atom-reg4-ws-b-");
    const wsC = makeTempDir("atom-reg4-ws-c-");

    const fileA = join(wsA, "index.fakelsp");
    const fileB = join(wsB, "index.fakelsp");
    const fileC = join(wsC, "index.fakelsp");
    writeFileSync(fileA, "const a = 1;\n", "utf8");
    writeFileSync(fileB, "const b = 2;\n", "utf8");
    writeFileSync(fileC, "const c = 3;\n", "utf8");

    // Minimal self-contained JSON-RPC LSP stub that tags definition responses with argv[2].
    const fakeLspScript = join(scriptsDir, "fake-lsp.mjs");
    writeFileSync(
      fakeLspScript,
      `
const tag = process.argv[2] || "unknown";
let buf = Buffer.alloc(0);

function send(msg) {
  const json = JSON.stringify(msg);
  const header = "Content-Length: " + Buffer.byteLength(json, "utf8") + "\\r\\n\\r\\n";
  process.stdout.write(header + json, "utf8");
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep === -1) return;
    const header = buf.slice(0, sep).toString("utf8");
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) {
      buf = buf.slice(sep + 4);
      continue;
    }
    const len = Number(m[1]);
    const start = sep + 4;
    if (buf.length < start + len) return;
    const body = buf.slice(start, start + len).toString("utf8");
    buf = buf.slice(start + len);
    const msg = JSON.parse(body);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { definitionProvider: true } } });
    } else if (msg.method === "textDocument/definition") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          uri: "file:///fake-lsp/" + tag,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        },
      });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});

process.stdin.on("end", () => process.exit(0));
`,
      "utf8",
    );

    const disabledBase = ConfigSchema.parse({
      lsp: { enabled: false, servers: {} },
    });
    const configA = ConfigSchema.parse({
      lsp: {
        enabled: true,
        servers: {
          fakePrimary: {
            command: process.execPath,
            args: [fakeLspScript, "workspace-A"],
            extensions: [".fakelsp"],
            rootMarkers: [],
          },
        },
      },
    });
    const configBDisabled = ConfigSchema.parse({
      lsp: {
        enabled: false,
        servers: {},
      },
    });
    const configCOverride = ConfigSchema.parse({
      lsp: {
        enabled: true,
        servers: {
          fakePrimary: {
            command: process.execPath,
            args: [fakeLspScript, "workspace-C-should-stay-disabled"],
            extensions: [".fakelsp"],
            rootMarkers: [],
            disabled: true,
          },
          fakeAlt: {
            command: process.execPath,
            args: [fakeLspScript, "workspace-C-alt"],
            extensions: [".fakelsp"],
            rootMarkers: [],
          },
        },
      },
    });

    const workspaces = new WorkspaceManager();

    try {
      // Reset module LSP state cleanly first.
      await shutdownLsp();
      initLsp(disabledBase, defaultWorkspace);

      // Register A (enabled + custom server), then B (enabled: false), then C
      // (fakePrimary disabled + fakeAlt enabled) BEFORE querying any workspace so
      // nothing is served from an already-spawned client cache.
      workspaces.get(wsA).ensureLsp(configA);
      workspaces.get(wsB).ensureLsp(configBDisabled);
      workspaces.get(wsC).ensureLsp(configCOverride);

      // Opening B with enabled:false must NOT globally turn off LSP for A.
      assert.equal(lspEnabled(), true);

      // Workspace A still uses its own fakePrimary ("workspace-A") server.
      const defA = (await lspDefinition(fileA, 1, 1)) as {
        uri?: string;
      } | null;
      assert.ok(defA, "Workspace A must retain its configured LSP server");
      assert.equal(defA.uri, "file:///fake-lsp/workspace-A");

      // Workspace B respects its own enabled:false configuration.
      const defB = await lspDefinition(fileB, 1, 1);
      assert.equal(
        defB,
        null,
        "Workspace B must stay disabled without affecting Workspace A",
      );

      // Workspace C respects fakePrimary.disabled=true and routes to fakeAlt.
      const defC = (await lspDefinition(fileC, 1, 1)) as {
        uri?: string;
      } | null;
      assert.ok(defC, "Workspace C must use its own enabled server");
      assert.equal(defC.uri, "file:///fake-lsp/workspace-C-alt");
    } finally {
      await shutdownLsp().catch(() => {});
      initLsp(disabledBase, defaultWorkspace);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Contender pool fast failure on rememberedFailure (src/service/contenders.ts)
// ---------------------------------------------------------------------------

describe("5. Contender pool fast failure on rememberedFailure (src/service/contenders.ts)", () => {
  test("stops recruiting immediately after non-zero contender exit even when liveCount() < MAX_CONTENDERS", () => {
    const pool = createContenderPool({
      spawnDelayMs: 500,
      maxSpawnDelayMs: 4000,
    });

    const now = 1_000_000;
    assert.equal(pool.shouldRecruit(false, now), true);

    let exit1: ContenderExit | undefined;
    const contender1: ServiceContender = {
      pid: 41001,
      get exit() {
        return exit1;
      },
      get exited() {
        return exit1 !== undefined;
      },
      stderr: () =>
        "Error: listen EADDRINUSE: address already in use 127.0.0.1:7317",
    };

    pool.add(contender1, now);
    assert.equal(pool.liveCount(), 1);
    assert.ok(pool.liveCount() < MAX_CONTENDERS);
    // Before failure, recruiting another contender after spawnDelayMs is allowed.
    assert.equal(pool.shouldRecruit(false, now + 600), true);

    // Contender 1 exits non-zero (e.g., port conflict) -> sets rememberedFailure.
    exit1 = { code: 1, signal: null };
    pool.reap();

    assert.equal(pool.liveCount(), 0);
    assert.ok(pool.liveCount() < MAX_CONTENDERS);
    const failure = pool.failureError();
    assert.ok(failure instanceof Error);
    assert.match(failure.message, /exited with code 1/i);
    assert.match(failure.message, /EADDRINUSE/);

    // Must refuse further recruitment even far past maxSpawnDelayMs and even after recruitNow().
    assert.equal(pool.shouldRecruit(false, now + 10_000), false);
    assert.equal(pool.shouldRecruit(true, now + 10_000), false);
    pool.recruitNow();
    assert.equal(pool.shouldRecruit(false, now + 20_000), false);
  });

  test("clean exit (code 0) still backs off and recruits without setting rememberedFailure", () => {
    const pool = createContenderPool({
      spawnDelayMs: 500,
      maxSpawnDelayMs: 4000,
    });
    const now = 2_000_000;

    let exit0: ContenderExit | undefined;
    const contender: ServiceContender = {
      pid: 41002,
      get exit() {
        return exit0;
      },
      get exited() {
        return exit0 !== undefined;
      },
      stderr: () => "",
    };

    pool.add(contender, now);
    exit0 = { code: 0, signal: null };
    pool.reap();

    assert.equal(pool.failureError(), undefined);
    assert.equal(pool.currentDelay(), 1000);
    assert.equal(pool.shouldRecruit(false, now + 999), false);
    assert.equal(pool.shouldRecruit(false, now + 1000), true);
  });
});

// ---------------------------------------------------------------------------
// 6. HTTP-before-PTY bind order (src/server/daemon.ts)
// ---------------------------------------------------------------------------

describe("6. HTTP-before-PTY bind order (src/server/daemon.ts)", () => {
  test("rejects immediately with EADDRINUSE on port conflict without creating pty/service.json or spawning pty-daemon", async () => {
    const ws = makeTempDir("atom-reg6-ws-");
    const sessionsDir = makeTempDir("atom-reg6-sessions-");
    const stateRoot = makeTempDir("atom-reg6-state-");
    const markerFile = join(stateRoot, "pty-spawned.marker");

    // Hold a local TCP port with a plain HTTP server.
    const blocker: Server = createHttpServer((_req, res) => {
      res.writeHead(200);
      res.end("held");
    });
    await new Promise<void>((res, rej) => {
      blocker.once("error", rej);
      blocker.listen(0, "127.0.0.1", () => res());
    });
    const addr = blocker.address();
    assert.ok(addr && typeof addr !== "string");
    const heldPort = addr.port;

    const prevState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = stateRoot;
    const resolvedStateDir = userStateDir();
    trackedPtyStateDirs.add(resolvedStateDir);
    const ptyRegPath = defaultPtyRegistrationPath(resolvedStateDir);

    try {
      const startedAt = Date.now();
      await assert.rejects(
        () =>
          startDaemon({
            mode: "service",
            hostname: "127.0.0.1",
            port: heldPort,
            password: "reg6-secret",
            workspace: ws,
            sessionsDir,
            ptyDaemon: true,
            resumeTurns: false,
            providerOverride: new FakeProvider([]),
          }),
        (err: unknown) => {
          assert.equal((err as NodeJS.ErrnoException)?.code, "EADDRINUSE");
          return true;
        },
      );
      const elapsedMs = Date.now() - startedAt;
      assert.ok(
        elapsedMs < 3000,
        `expected immediate EADDRINUSE rejection, took ${elapsedMs}ms`,
      );
      assert.equal(
        existsSync(ptyRegPath),
        false,
        `must NOT create ${ptyRegPath} on HTTP bind failure`,
      );
      assert.equal(
        existsSync(join(resolvedStateDir, "pty")),
        false,
        "must NOT create <state>/pty directory on HTTP bind failure",
      );

      // Double-check with a sentinel ptyCommand that would touch markerFile if ever spawned.
      await assert.rejects(
        () =>
          startDaemon({
            mode: "service",
            hostname: "127.0.0.1",
            port: heldPort,
            password: "reg6-secret",
            workspace: ws,
            sessionsDir,
            ptyDaemon: true,
            ptyCommand: [
              process.execPath,
              "-e",
              `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "spawned")`,
            ],
            resumeTurns: false,
            providerOverride: new FakeProvider([]),
          }),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === "EADDRINUSE",
      );
      assert.equal(
        existsSync(markerFile),
        false,
        "must NEVER invoke pty-daemon spawn when HTTP bind fails with EADDRINUSE",
      );
      assert.equal(existsSync(ptyRegPath), false);
    } finally {
      bestEffortKillRegisteredPty(resolvedStateDir);
      process.env.XDG_STATE_HOME = prevState;
      await new Promise<void>((res) => {
        blocker.close(() => res());
        blocker.closeAllConnections?.();
      });
    }
  });
});

// ---------------------------------------------------------------------------
// 7. Untitled fresh session with persistent terminal survives daemon restart
//    + defaultProvider: "none" (fake) reopens cleanly
// ---------------------------------------------------------------------------

describe("7. Untitled fresh session with persistent terminal survives daemon restart under defaultProvider:none", () => {
  test("survives pty handoff across daemon restart with no title, no turns, and defaultProvider: none", async () => {
    const ws = makeTempDir("atom-reg7-ws-");
    const sessionsDir = makeTempDir("atom-reg7-sessions-");
    const configRoot = makeTempDir("atom-reg7-config-");
    const stateRoot = makeTempDir("atom-reg7-state-");
    const homeRoot = makeTempDir("atom-reg7-home-");
    const password = "reg7-secret";

    const prevHome = process.env.HOME;
    const prevConfig = process.env.XDG_CONFIG_HOME;
    const prevState = process.env.XDG_STATE_HOME;
    process.env.HOME = homeRoot;
    process.env.XDG_CONFIG_HOME = configRoot;
    process.env.XDG_STATE_HOME = stateRoot;

    const resolvedStateDir = userStateDir();
    trackedPtyStateDirs.add(resolvedStateDir);

    // Configure { defaultProvider: "none", providers: {} } with NO providerOverride.
    const cfgPath = defaultUserConfigPath();
    mkdirSync(dirname(cfgPath), { recursive: true });
    writeFileSync(
      cfgPath,
      JSON.stringify({ defaultProvider: "none", providers: {} }, null, 2) +
        "\n",
      "utf8",
    );

    let daemon1: Awaited<ReturnType<typeof startDaemon>> | undefined;
    let daemon2: Awaited<ReturnType<typeof startDaemon>> | undefined;
    let sse1: SseClient | undefined;
    let shellPid = 0;

    try {
      daemon1 = await startDaemon({
        mode: "service",
        ptyDaemon: true,
        resumeTurns: false,
        port: 0,
        password,
        workspace: ws,
        sessionsDir,
      });

      const info1 = await jsonReq(daemon1.port, password, "GET", "/api/info");
      assert.equal(info1.status, 200);
      assert.equal(info1.json.capabilities.persistentTerminals, true);

      // Create brand-new UNTITLED session with NO title and NO turns!
      const created = await jsonReq(
        daemon1.port,
        password,
        "POST",
        "/api/sessions",
        { workspace: ws },
      );
      assert.equal(created.status, 201);
      const sessionId = created.json.session.id as string;
      assert.equal(created.json.session.provider, "fake");

      sse1 = await connectSse(
        daemon1.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );

      // Open a terminal (without ever naming the session or running a turn).
      const createdTerm = await createApprovedTerminal(
        daemon1.port,
        password,
        sessionId,
        sse1,
        { id: "untitled-survive", cols: 80, rows: 24 },
        "trust-session",
      );
      assert.equal(createdTerm.status, 201);
      assert.equal(createdTerm.json.terminal.id, "untitled-survive");
      shellPid = createdTerm.json.terminal.pid as number;
      assert.ok(typeof shellPid === "number" && shellPid > 0);

      // Prepare PTY handoff and close daemon 1 while keeping PTY daemon alive.
      const handoffRes = await jsonReq(
        daemon1.port,
        password,
        "POST",
        "/api/server/pty/handoff",
        {},
      );
      assert.equal(handoffRes.status, 200);
      const handoff = handoffRes.json.handoff;
      assert.ok(handoff && typeof handoff.ticket === "string");

      sse1.close();
      sse1 = undefined;
      await daemon1.close({ keepPtyDaemon: true });
      daemon1 = undefined;

      assert.equal(
        isPidAlive(shellPid),
        true,
        `shell PID ${shellPid} must survive daemon 1 restart`,
      );

      // Start daemon 2 with ptyHandoff (still under defaultProvider:"none", no providerOverride).
      daemon2 = await startDaemon({
        mode: "service",
        ptyDaemon: true,
        ptyHandoff: handoff,
        resumeTurns: false,
        port: 0,
        password,
        workspace: ws,
        sessionsDir,
      });

      const listRes = await jsonReq(
        daemon2.port,
        password,
        "GET",
        `/api/sessions/${encodeURIComponent(sessionId)}/terminals`,
      );
      assert.equal(
        listRes.status,
        200,
        `expected 200 reopening untitled defaultProvider:none session after handoff, got ${listRes.status}: ${listRes.text}`,
      );
      const surviving = (listRes.json.terminals as Array<any>).find(
        (t) => t.id === "untitled-survive",
      );
      assert.ok(surviving, "surviving terminal must be listed on daemon 2");
      assert.equal(surviving.pid, shellPid);
      assert.equal(surviving.finished, false);

      // Also verify GET /api/sessions/:id reopens cleanly as fake provider.
      const sessionRes = await jsonReq(
        daemon2.port,
        password,
        "GET",
        `/api/sessions/${encodeURIComponent(sessionId)}`,
      );
      assert.equal(sessionRes.status, 200);
      assert.equal(sessionRes.json.session.id, sessionId);
      assert.equal(sessionRes.json.session.provider, "fake");

      // Also verify a persisted session whose log records provider:"fake" reopens
      // cleanly with 200 (never 400 "Unknown provider: fake") under defaultProvider:"none".
      const store7 = new JsonlSessionStore({ rootDir: sessionsDir });
      const fakePersisted = store7.createSession({
        workspace: ws,
        provider: "fake",
      });
      fakePersisted.appendDurableEvent?.({
        type: "terminal_opened",
        shell: "/bin/sh",
        timestamp: new Date().toISOString(),
      });
      await fakePersisted.flush?.();
      fakePersisted.releaseLock?.();

      const fakeReopen = await jsonReq(
        daemon2.port,
        password,
        "GET",
        `/api/sessions/${encodeURIComponent(fakePersisted.id)}/terminals`,
      );
      assert.equal(
        fakeReopen.status,
        200,
        `expected 200 reopening provider:"fake" session, got ${fakeReopen.status}: ${fakeReopen.text}`,
      );
      assert.deepEqual(fakeReopen.json.terminals, []);

      // Shut down daemon 2 (and PTY daemon) and confirm shell exits cleanly.
      await daemon2.close();
      daemon2 = undefined;
      await waitUntil(
        () => !isPidAlive(shellPid),
        `shell PID ${shellPid} to exit after daemon 2 shutdown`,
      );
    } finally {
      sse1?.close();
      await daemon1?.close().catch(() => {});
      await daemon2?.close().catch(() => {});
      bestEffortKillRegisteredPty(resolvedStateDir);
      process.env.HOME = prevHome;
      process.env.XDG_CONFIG_HOME = prevConfig;
      process.env.XDG_STATE_HOME = prevState;
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Terminal error HTTP status mapping (src/server/routes/terminals.ts)
// ---------------------------------------------------------------------------

describe("8. Terminal error HTTP status mapping (src/server/routes/terminals.ts)", () => {
  test("maps observer input/resize to 409 conflict and mismatched canonical size to 400 invalid_request", async () => {
    const ws = makeTempDir("atom-reg8-ws-");
    const sessionsDir = makeTempDir("atom-reg8-sessions-");
    const password = "reg8-secret";

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: ws,
      sessionsDir,
      resumeTurns: false,
      providerOverride: new FakeProvider([]),
    });

    let ctrlSse: SseClient | undefined;
    let obsSse: SseClient | undefined;

    try {
      const created = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        { workspace: ws, noTools: true },
      );
      assert.equal(created.status, 201);
      const sessionId = created.json.session.id as string;

      ctrlSse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );
      obsSse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );

      const term = await createApprovedTerminal(
        daemon.port,
        password,
        sessionId,
        ctrlSse,
        { id: "t-map", cols: 80, rows: 24 },
        "trust-session",
      );
      assert.equal(term.status, 201);

      const attCtrl = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-map/attach`,
        {
          subscriberId: ctrlSse.subscriberId,
          attachmentId: "ctrl-1",
          cursor: 0,
        },
      );
      assert.equal(attCtrl.status, 200);
      assert.equal(attCtrl.json.role, "controller");
      await ctrlSse.waitFor((ev) => ev.type === "terminal.replay_complete");

      const attObs = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-map/attach`,
        { subscriberId: obsSse.subscriberId, attachmentId: "obs-1", cursor: 0 },
      );
      assert.equal(attObs.status, 200);
      assert.equal(attObs.json.role, "observer");
      await obsSse.waitFor((ev) => ev.type === "terminal.replay_complete");

      // Observer POST .../input -> 409 conflict (never 500)
      const obsInput = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-map/input`,
        {
          subscriberId: obsSse.subscriberId,
          attachmentId: "obs-1",
          data: "echo blocked\n",
          cols: 80,
          rows: 24,
        },
      );
      assert.equal(obsInput.status, 409);
      assert.equal(obsInput.json?.error?.code, "conflict");

      // Observer POST .../resize -> 409 conflict (never 500)
      const obsResize = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-map/resize`,
        {
          subscriberId: obsSse.subscriberId,
          attachmentId: "obs-1",
          cols: 100,
          rows: 30,
        },
      );
      assert.equal(obsResize.status, 409);
      assert.equal(obsResize.json?.error?.code, "conflict");

      // Controller POST .../input with mismatched cols/rows -> 400 invalid_request (never 500)
      const badBoth = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-map/input`,
        {
          subscriberId: ctrlSse.subscriberId,
          attachmentId: "ctrl-1",
          data: "echo mismatch\n",
          cols: 120,
          rows: 40,
        },
      );
      assert.equal(badBoth.status, 400);
      assert.equal(badBoth.json?.error?.code, "invalid_request");

      const badCols = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-map/input`,
        {
          subscriberId: ctrlSse.subscriberId,
          attachmentId: "ctrl-1",
          data: "echo mismatch-cols\n",
          cols: 81,
          rows: 24,
        },
      );
      assert.equal(badCols.status, 400);
      assert.equal(badCols.json?.error?.code, "invalid_request");

      const badRows = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/terminals/t-map/input`,
        {
          subscriberId: ctrlSse.subscriberId,
          attachmentId: "ctrl-1",
          data: "echo mismatch-rows\n",
          cols: 80,
          rows: 25,
        },
      );
      assert.equal(badRows.status, 400);
      assert.equal(badRows.json?.error?.code, "invalid_request");
    } finally {
      ctrlSse?.close();
      obsSse?.close();
      await daemon.close().catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 9. web/transport.js peer-tab session.updated sync & recall deduplication
// ---------------------------------------------------------------------------

describe("9. web/transport.js peer-tab session.updated sync & recall deduplication", () => {
  class FakeEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    static instances: FakeEventSource[] = [];

    url: string;
    readyState: number;
    closed: boolean;
    listeners: Map<string, Set<(ev: any) => void>>;

    constructor(url: string) {
      this.url = url;
      this.readyState = FakeEventSource.OPEN;
      this.closed = false;
      this.listeners = new Map();
      FakeEventSource.instances.push(this);
    }

    addEventListener(type: string, fn: (ev: any) => void): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }

    removeEventListener(type: string, fn: (ev: any) => void): void {
      this.listeners.get(type)?.delete(fn);
    }

    dispatch(type: string, payload?: unknown): void {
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

    close(): void {
      this.closed = true;
      this.readyState = FakeEventSource.CLOSED;
    }
  }

  function jsonResp(body: unknown, status = 200, statusText = "OK") {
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

  function createTransportFixture(
    recallHandler?: (es: FakeEventSource) => Promise<any>,
  ) {
    FakeEventSource.instances = [];
    const messages: any[] = [];
    const initialSession = {
      id: "sess-sync",
      workspace: "/work/demo",
      title: "Sync Demo",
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
      context: { used: 100, window: 200000 },
      pending: { approvals: [], questions: [], extensionUi: [] },
    };

    const fetchImpl = async (url: string, init: any = {}) => {
      const method = (init.method || "GET").toUpperCase();
      const pathname = new URL(url, "http://127.0.0.1:7317").pathname;
      const key = `${method} ${pathname}`;
      switch (key) {
        case "GET /api/info":
          return jsonResp({
            version: "1.1.7",
            protocol: 1,
            pid: 1,
            status: "ready",
            urls: ["http://127.0.0.1:7317"],
            workspace: "/work/demo",
            capabilities: { persistentTerminals: true, nativePicker: true },
            paths: { state: "/s", config: "/c", sessions: "/ss" },
          });
        case "POST /api/sessions":
          return jsonResp({ session: initialSession }, 201);
        case "GET /api/sessions/sess-sync/events":
          return jsonResp({ events: [] });
        case "GET /api/models":
          return jsonResp({ models: [] });
        case "GET /api/providers":
          return jsonResp({ providers: [] });
        case "GET /api/agents":
          return jsonResp({ agents: [] });
        case "GET /api/skills":
          return jsonResp({ skills: [] });
        case "GET /api/mcp":
          return jsonResp({ servers: [] });
        case "GET /api/tools":
          return jsonResp({ entries: [], disabledCount: 0, noTools: false });
        case "GET /api/subagents":
          return jsonResp({ subagents: [] });
        case "GET /api/sessions":
          return jsonResp({ sessions: [] });
        case "POST /api/sessions/sess-sync/recall": {
          const es = FakeEventSource.instances.at(-1)!;
          if (recallHandler) return await recallHandler(es);
          return jsonResp({ text: "recalled" });
        }
        default:
          return jsonResp({ error: { code: "not_found", message: key } }, 404);
      }
    };

    const transport = createDaemonTransport({
      token: "tok-reg9",
      baseUrl: "http://127.0.0.1:7317",
      fetchImpl,
      EventSourceImpl: FakeEventSource,
      locationSearch: "",
      onMessage: (msg: any) => messages.push(msg),
    });

    return { transport, messages, initialSession };
  }

  test("emits model_changed, agent_changed, and runtime_state when SSE delivers session.updated with changed fields", async () => {
    const { transport, messages, initialSession } = createTransportFixture();
    try {
      await transport.connect();
      const es = FakeEventSource.instances.at(-1);
      assert.ok(es, "EventSource must be opened");
      es.dispatch("server.connected", {
        type: "server.connected",
        data: { subscriberId: "sub-1" },
      });

      messages.length = 0;

      const updatedSession = {
        ...initialSession,
        provider: "openai",
        model: "gpt-5",
        agent: "architect",
        mode: "plan",
        variant: "high",
      };
      es.dispatch("session.updated", {
        id: "10",
        type: "session.updated",
        sessionId: "sess-sync",
        data: { session: updatedSession },
        timestamp: new Date().toISOString(),
      });

      assert.deepEqual(messages, [
        {
          type: "model_changed",
          provider: "openai",
          model: "gpt-5",
          variant: "high",
        },
        {
          type: "agent_changed",
          agent: "architect",
        },
        {
          type: "runtime_state",
          mode: "plan",
          variant: "high",
          effort: "high",
        },
      ]);

      // Identical session.updated (no changes) and other-session updates must not emit duplicates.
      messages.length = 0;
      es.dispatch("session.updated", {
        id: "11",
        type: "session.updated",
        sessionId: "sess-sync",
        data: { session: { ...updatedSession } },
        timestamp: new Date().toISOString(),
      });
      es.dispatch("session.updated", {
        id: "12",
        type: "session.updated",
        sessionId: "other-session",
        data: {
          session: {
            ...updatedSession,
            id: "other-session",
            model: "other-model",
            agent: "other-agent",
            mode: "yolo",
            variant: "low",
          },
        },
        timestamp: new Date().toISOString(),
      });
      assert.deepEqual(messages, []);
    } finally {
      transport.close();
    }
  });

  test("deduplicates input_recalled across HTTP response and SSE input.recalled while preserving peer-tab recalls", async () => {
    let mode: "sse-during-post" | "sse-after-post" | "fail-404" =
      "sse-during-post";

    const { transport, messages } = createTransportFixture(async (es) => {
      if (mode === "sse-during-post") {
        // Real daemon order: broadcasts input.recalled on SSE before completing HTTP 200.
        es.dispatch("input.recalled", {
          id: "20",
          type: "input.recalled",
          sessionId: "sess-sync",
          data: { sessionId: "sess-sync", text: "first queued prompt" },
          timestamp: new Date().toISOString(),
        });
        return jsonResp({ text: "first queued prompt" });
      }
      if (mode === "sse-after-post") {
        return jsonResp({ text: "second queued prompt" });
      }
      return jsonResp(
        { error: { code: "not_found", message: "nothing queued" } },
        404,
      );
    });

    try {
      await transport.connect();
      const es = FakeEventSource.instances.at(-1)!;
      es.dispatch("server.connected", {
        type: "server.connected",
        data: { subscriberId: "sub-recall" },
      });

      // Case A: SSE arrives during POST /recall -> emitted EXACTLY ONCE.
      messages.length = 0;
      mode = "sse-during-post";
      await transport.send({ type: "recall_input" });
      const recalledA = messages.filter((m) => m.type === "input_recalled");
      assert.equal(recalledA.length, 1);
      assert.equal(recalledA[0].text, "first queued prompt");

      // Case B: SSE arrives after POST /recall resolves -> still emitted EXACTLY ONCE.
      messages.length = 0;
      mode = "sse-after-post";
      await transport.send({ type: "recall_input" });
      es.dispatch("input.recalled", {
        id: "21",
        type: "input.recalled",
        sessionId: "sess-sync",
        data: { sessionId: "sess-sync", text: "second queued prompt" },
        timestamp: new Date().toISOString(),
      });
      const recalledB = messages.filter((m) => m.type === "input_recalled");
      assert.equal(recalledB.length, 1);
      assert.equal(recalledB[0].text, "second queued prompt");

      // Case C: Subsequent peer-tab SSE input.recalled (no local send) IS delivered.
      messages.length = 0;
      es.dispatch("input.recalled", {
        id: "22",
        type: "input.recalled",
        sessionId: "sess-sync",
        data: { sessionId: "sess-sync", text: "peer recalled prompt" },
        timestamp: new Date().toISOString(),
      });
      const recalledPeer = messages.filter((m) => m.type === "input_recalled");
      assert.equal(recalledPeer.length, 1);
      assert.equal(recalledPeer[0].text, "peer recalled prompt");

      // Case D: 404 recall failure also deduplicates SSE input.recall_failed.
      messages.length = 0;
      mode = "fail-404";
      await transport.send({ type: "recall_input", text: "missing" });
      es.dispatch("input.recall_failed", {
        id: "23",
        type: "input.recall_failed",
        sessionId: "sess-sync",
        data: { sessionId: "sess-sync", text: "missing" },
        timestamp: new Date().toISOString(),
      });
      const recallFailed = messages.filter(
        (m) => m.type === "input_recall_failed",
      );
      assert.equal(recallFailed.length, 1);
      assert.equal(recallFailed[0].text, "missing");
    } finally {
      transport.close();
    }
  });
});

describe("10. TuiDaemonBridge serializes simultaneous UI prompts in FIFO order", () => {
  test("two concurrent approvals present sequentially without stomping the first modal", async () => {
    const { connectTuiToDaemon } =
      await import("../../dist/client/tui-bridge.js");
    const answeredOrder: string[] = [];
    const mountedOrder: string[] = [];
    const releaseApproval = new Map<string, (d: "approve" | "deny") => void>();

    // Fake daemon with two simultaneous pending approvals returned via GET /api/sessions/:id.
    const sseClients = new Set<import("node:http").ServerResponse>();
    const sessionState = {
      id: "sess-fifo",
      workspace: defaultWorkspace,
      title: "FIFO test",
      provider: "fake",
      model: "fake-model",
      variant: "default",
      mode: "yolo",
      agent: null,
      codeMode: "hybrid",
      bashOnly: false,
      approvals: { mode: "ask", trusted: false },
      trusted: true,
      running: true,
      turnId: "turn-1",
      goal: null,
      pending: {
        approvals: [
          {
            id: "appr-1",
            turnId: "turn-1",
            request: {
              command: "echo first",
              cwd: defaultWorkspace,
              timeoutMs: 0,
              sandboxed: false,
              tool: "bash",
            },
          },
          {
            id: "appr-2",
            turnId: "turn-1",
            request: {
              command: "echo second",
              cwd: defaultWorkspace,
              timeoutMs: 0,
              sandboxed: false,
              tool: "bash",
            },
          },
        ],
        questions: [],
        extensionUi: [],
      },
    };

    const server = createHttpServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/event") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: "1",
            type: "server.connected",
            data: { subscriberId: "sub-fifo" },
            timestamp: new Date().toISOString(),
          })}\n\n`,
        );
        for (const [
          idx,
          approval,
        ] of sessionState.pending.approvals.entries()) {
          res.write(
            `data: ${JSON.stringify({
              id: String(idx + 2),
              type: "approval.requested",
              sessionId: "sess-fifo",
              data: {
                sessionId: "sess-fifo",
                id: approval.id,
                turnId: approval.turnId,
                request: approval.request,
              },
              timestamp: new Date().toISOString(),
            })}\n\n`,
          );
        }
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/sessions") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ session: sessionState }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/sessions/sess-fifo") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ session: sessionState }));
        return;
      }
      if (
        req.method === "GET" &&
        url.pathname === "/api/sessions/sess-fifo/events"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ events: [] }));
        return;
      }
      const apprMatch = /^\/api\/sessions\/sess-fifo\/approvals\/([^/]+)$/.exec(
        url.pathname,
      );
      if (req.method === "POST" && apprMatch) {
        answeredOrder.push(apprMatch[1]!);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({}));
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = (server.address() as { port: number }).port;
    const client = new AtomLiteClient({
      baseUrl: `http://127.0.0.1:${port}`,
    });

    const bridge = await connectTuiToDaemon({
      client,
      workspace: defaultWorkspace,
      onApprovalRequest: (req) => {
        mountedOrder.push(req.id);
        return new Promise<"approve" | "deny">((resolve) => {
          releaseApproval.set(req.id, resolve);
        });
      },
    });

    try {
      await waitUntil(
        () => mountedOrder.length >= 1,
        "first approval mounted",
        2000,
      );
      // Only the FIRST approval may be mounted while unanswered.
      await new Promise((r) => setTimeout(r, 40));
      assert.deepEqual(mountedOrder, ["appr-1"]);
      assert.deepEqual(answeredOrder, []);

      // Answer first approval; second approval should now mount.
      releaseApproval.get("appr-1")!("approve");
      await waitUntil(
        () => mountedOrder.length === 2,
        "second approval mounted after first settles",
        2000,
      );
      assert.deepEqual(mountedOrder, ["appr-1", "appr-2"]);
      assert.deepEqual(answeredOrder, ["appr-1"]);

      releaseApproval.get("appr-2")!("deny");
      await waitUntil(
        () => answeredOrder.length === 2,
        "second approval submitted",
        2000,
      );
      assert.deepEqual(answeredOrder, ["appr-1", "appr-2"]);
    } finally {
      await bridge.dispose();
      for (const c of sseClients) c.end();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
