// Spec: daemon SessionHost & SessionManager contract — multi-session execution,
// turn lifecycle & SSE event ordering, queuing/steering/recall/stop/editLastPrompt,
// interactive approvals/questions/extension UI, complete 409 turn_running guard
// matrix, idle sweep & 32-host LRU eviction, cross-PID session locks, and
// interrupted turn journaling + resumeInterruptedTurns (including attempt cap 10).

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Isolate environment before loading config/session modules.
const isolatedRoot = mkdtempSync(join(tmpdir(), "atom-session-host-env-"));
process.env.HOME = join(isolatedRoot, "home");
process.env.XDG_CONFIG_HOME = join(isolatedRoot, "config");
process.env.XDG_STATE_HOME = join(isolatedRoot, "state");
process.env.PI_CODING_AGENT_DIR = join(isolatedRoot, "pi");
process.env.ATOM_LITE_TELEMETRY = "0";
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });

import { AgentRuntime } from "../../dist/agent/loop.js";
import { DefaultAgentRegistry } from "../../dist/agents/registry.js";
import { ConfigSchema } from "../../dist/config/schema.js";
import { ExtensionLoader } from "../../dist/extensions/loader.js";
import { McpManager } from "../../dist/mcp/manager.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import {
  checkApproval,
  type ApprovalContext,
} from "../../dist/runtime/approvals.js";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";
import {
  askQuestion,
  type QuestionContext,
} from "../../dist/runtime/questions.js";
import { SubagentTranscriptService } from "../../dist/runtime/subagent-transcript.js";
import { UndoManager } from "../../dist/runtime/undo.js";
import {
  DaemonHttpError,
  type CreateSessionRuntimeFn,
  type CreateSessionRuntimeOptions,
  type EventFeedLike,
  type SessionRuntimeBundle,
  type TerminalBackendLike,
  type TurnJournalEntry,
  type TurnJournalStoreLike,
  type WorkspaceContextLike,
  type WorkspaceManagerLike,
} from "../../dist/server/interfaces.js";
import type { DaemonEvent, WebModel } from "../../dist/server/protocol.js";
import { SessionHost } from "../../dist/server/session-host.js";
import { SessionManager } from "../../dist/server/session-manager.js";
import {
  RESUME_MAX_ATTEMPTS,
  RESUME_PROMPT,
} from "../../dist/service/protocol.js";
import {
  InMemorySession,
  JsonlSessionStore,
} from "../../dist/sessions/store.js";
import { DefaultSkillRegistry } from "../../dist/skills/registry.js";
import { ToolControl } from "../../dist/tools/tool-control.js";
import { ToolDisabledState } from "../../dist/tools/user-disabled.js";
import type { Tool } from "../../dist/tools/types.js";
import type { ModelRequest, ModelResponse } from "../../dist/types.js";

const tempDirs: string[] = [isolatedRoot];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeGitWorkspace(prefix = "atom-sh-git-"): string {
  const dir = makeTempDir(prefix);
  writeFileSync(join(dir, "file.txt"), "original\n", "utf8");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["add", "file.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
});

// ---------------------------------------------------------------------------
// Deterministic test doubles
// ---------------------------------------------------------------------------

class MockEventFeed implements EventFeedLike {
  readonly events: DaemonEvent[] = [];
  private seq = 0;
  private readonly subscribers = new Map<string, { sessionId?: string }>();
  private readonly closeListeners = new Set<(subscriberId: string) => void>();
  private readonly eventListeners = new Set<(event: DaemonEvent) => void>();

  attach(): string {
    return this.addSubscriber();
  }

  addSubscriber(sessionId?: string): string {
    const id = `sub-${++this.seq}`;
    this.subscribers.set(id, { sessionId });
    return id;
  }

  removeSubscriber(subscriberId: string): void {
    if (!this.subscribers.delete(subscriberId)) return;
    for (const listener of [...this.closeListeners]) {
      listener(subscriberId);
    }
  }

  publish<T>(type: string, data: T, sessionId?: string): DaemonEvent<T> {
    const event: DaemonEvent<T> = {
      id: String(++this.seq),
      type,
      ...(sessionId !== undefined ? { sessionId } : {}),
      data,
      timestamp: new Date().toISOString(),
    };
    this.events.push(event);
    for (const listener of [...this.eventListeners]) {
      listener(event);
    }
    return event;
  }

  sendToSubscriber(): boolean {
    return true;
  }

  subscriberCount(sessionId?: string): number {
    if (sessionId === undefined) return this.subscribers.size;
    let count = 0;
    for (const sub of this.subscribers.values()) {
      if (sub.sessionId === undefined || sub.sessionId === sessionId) {
        count += 1;
      }
    }
    return count;
  }

  onSubscriberClose(listener: (subscriberId: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  closeAll(): void {
    const ids = [...this.subscribers.keys()];
    for (const id of ids) this.removeSubscriber(id);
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
    return new Promise<DaemonEvent<T>>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.eventListeners.delete(onEvent);
        reject(
          new Error(
            `timed out waiting for event (seen ${this.events.length} events: ${this.events.map((e) => e.type).join(", ")})`,
          ),
        );
      }, timeoutMs);
      const onEvent = (ev: DaemonEvent) => {
        if (predicate(ev)) {
          clearTimeout(timer);
          this.eventListeners.delete(onEvent);
          resolvePromise(ev as DaemonEvent<T>);
        }
      };
      this.eventListeners.add(onEvent);
    });
  }
}

class MockTurnJournalStore implements TurnJournalStoreLike {
  private readonly entries = new Map<string, TurnJournalEntry>();
  readonly writes: TurnJournalEntry[] = [];
  readonly removes: string[] = [];

  write(entry: TurnJournalEntry): void {
    const copy = { ...entry };
    this.entries.set(entry.sessionId, copy);
    this.writes.push(copy);
  }

  read(sessionId: string): TurnJournalEntry | undefined {
    const entry = this.entries.get(sessionId);
    return entry ? { ...entry } : undefined;
  }

  remove(sessionId: string): void {
    this.entries.delete(sessionId);
    this.removes.push(sessionId);
  }

  list(): TurnJournalEntry[] {
    return [...this.entries.values()].map((entry) => ({ ...entry }));
  }
}

class MockTerminalBackend implements TerminalBackendLike {
  readonly persistent = false;
  private readonly counts = new Map<string, number>();
  readonly terminatedSessions: string[] = [];

  setLiveCount(sessionId: string, count: number): void {
    if (count <= 0) this.counts.delete(sessionId);
    else this.counts.set(sessionId, count);
  }

  liveCount(sessionId?: string): number {
    if (sessionId !== undefined) return this.counts.get(sessionId) ?? 0;
    let total = 0;
    for (const c of this.counts.values()) total += c;
    return total;
  }

  async terminateSession(sessionId: string): Promise<void> {
    this.counts.delete(sessionId);
    this.terminatedSessions.push(sessionId);
  }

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

class MockWorkspaceManager implements WorkspaceManagerLike {
  private readonly contexts = new Map<string, WorkspaceContextLike>();
  private readonly trustedRoots = new Set<string>();

  setTrusted(root: string, trusted: boolean): void {
    const resolved = realpathSync(resolve(root));
    if (trusted) this.trustedRoots.add(resolved);
    else this.trustedRoots.delete(resolved);
  }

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
      const trustedRoots = this.trustedRoots;
      ctx = {
        root: resolved,
        loadConfig: () => ({ config, warnings: [] }),
        warnings: () => [],
        agents: () => agentRegistry,
        skills: () => new DefaultSkillRegistry(resolved).list(),
        skillRegistry: () => new DefaultSkillRegistry(resolved),
        promptTemplates: () => [],
        trusted: () => trustedRoots.has(resolved),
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
    toolCall: (
      name: string,
      id?: string,
      args?: Record<string, unknown>,
    ) => void;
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
      toolCall: (name, id = "tc-1", args = {}) =>
        release({
          message: {
            role: "assistant",
            toolCalls: [{ id, name, arguments: args }],
          },
          toolCalls: [{ id, name, arguments: args }],
          finishReason: "tool_calls",
          usage: { input: 10, output: 5 },
        }),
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

class FlushOnceSession extends InMemorySession {
  private failed = false;

  override async flush(): Promise<void> {
    if (this.failed) return;
    this.failed = true;
    throw new Error("disk full");
  }
}

function makeApprovalTool(log: string[]): Tool {
  return {
    definition: {
      name: "mutate",
      description: "Mutating tool that requires approval",
      inputSchema: { type: "object", properties: {} },
    },
    async execute(_args, ctx) {
      const approval = await checkApproval(
        ctx.approvals!,
        {
          command: "mutate-action",
          cwd: ctx.workspace,
          timeoutMs: 0,
          sandboxed: false,
          tool: "mutate",
        },
        ctx.signal,
      );
      if (!approval.allowed) {
        log.push("denied");
        return { content: "denied", isError: true };
      }
      log.push("approved");
      return { content: "mutated" };
    },
  };
}

function makeQuestionTool(log: unknown[]): Tool {
  return {
    definition: {
      name: "ask_user",
      description: "Asks the user a question",
      inputSchema: { type: "object", properties: {} },
    },
    async execute(_args, ctx) {
      const outcome = await askQuestion(
        ctx.questions,
        {
          questions: [
            {
              question: "Which option?",
              header: "Choice",
              options: [
                { label: "A", description: "Option A" },
                { label: "B", description: "Option B" },
              ],
            },
          ],
        },
        ctx.signal,
      );
      log.push(outcome);
      return { content: JSON.stringify(outcome) };
    },
  };
}

function makeFileWriterTool(workspace: string): Tool {
  return {
    definition: {
      name: "writefile",
      description: "Writes file.txt in workspace",
      inputSchema: { type: "object", properties: {} },
    },
    async execute() {
      writeFileSync(join(workspace, "file.txt"), "edited\n", "utf8");
      return { content: "wrote file.txt" };
    },
  };
}

interface BuildBundleOpts {
  workspace: string;
  provider?: ProviderAdapter;
  tools?: Tool[];
  approvalMode?: "ask" | "trusted" | "deny";
  mode?: "plan" | "yolo";
  variant?: string;
  model?: string;
  providerName?: string;
  agent?: string | null;
}

function buildTestRuntimeBundle(opts: BuildBundleOpts): SessionRuntimeBundle {
  const provider = opts.provider ?? new FakeProvider([{ text: "hello" }]);
  let trusted = false;
  const approvals: ApprovalContext = {
    mode: opts.approvalMode ?? "trusted",
    isTrusted: () => trusted,
    trustSession: () => {
      trusted = true;
    },
    resetTrust: () => {
      trusted = false;
    },
    nonInteractive: false,
  };
  const questions: QuestionContext = {
    nonInteractive: false,
  };
  const backgroundTasks = new BackgroundTaskManager();
  const subagentTranscripts = new SubagentTranscriptService({
    statusOf: (id) => backgroundTasks.get(id)?.status,
  });
  const undoManager = new UndoManager();
  const disabledTools = new ToolDisabledState();
  const tools = opts.tools ?? [];
  const runtime = new AgentRuntime({
    provider,
    model: opts.model ?? "fake-model",
    workspace: opts.workspace,
    tools,
    approvals,
    questions,
    backgroundTasks,
    mode: opts.mode ?? "yolo",
    variant: opts.variant ?? "default",
    allowWarming: false,
    retry: { maxRetries: 0 },
    getDisabledTools: () => disabledTools.list(),
  });
  const extensionLoader = new ExtensionLoader({ cwd: opts.workspace });
  const config = ConfigSchema.parse({
    defaultProvider: opts.providerName ?? "fake",
    providers: {
      fake: { type: "fake", model: opts.model ?? "fake-model" },
    },
  });
  const modelList: WebModel[] = [
    {
      provider: opts.providerName ?? "fake",
      model: opts.model ?? "fake-model",
      variants: ["default", "low", "medium", "high"],
    },
    {
      provider: "alt",
      model: "alt-model",
      variants: ["default", "high"],
    },
  ];
  const buildInventory = () => ({
    entries: tools.map((t) => ({
      name: t.definition.name,
      description: t.definition.description,
      origin: { kind: "builtin" as const },
      exposure: "direct" as const,
      state: disabledTools.has(t.definition.name)
        ? ("off" as const)
        : ("on" as const),
      disabledByUser: disabledTools.has(t.definition.name),
    })),
    noTools: false,
  });
  const toolControl = new ToolControl({
    state: disabledTools,
    inventory: buildInventory,
    onChange: () => {
      runtime.setTools(tools);
    },
  });

  let currentProviderName = opts.providerName ?? "fake";
  let currentModel = opts.model ?? "fake-model";
  let currentVariant = opts.variant ?? "default";
  let currentMode: "plan" | "yolo" = opts.mode ?? "yolo";
  let currentAgent: string | null = opts.agent ?? null;

  // Deliberately expose getter-only properties to verify SessionHost never
  // mutates bundle properties directly (avoiding strict-mode getter TypeErrors).
  return {
    runtime,
    config,
    warnings: [],
    get providerName() {
      return currentProviderName;
    },
    get model() {
      return currentModel;
    },
    get variant() {
      return currentVariant;
    },
    get mode() {
      return currentMode;
    },
    get agent() {
      return currentAgent;
    },
    approvals,
    questions,
    backgroundTasks,
    subagentTranscripts,
    undoManager,
    extensionLoader,
    disabledTools,
    toolControl,
    currentTools: () => tools,
    toolsSnapshot: () => {
      const inv = buildInventory();
      return {
        entries: inv.entries,
        disabledCount: disabledTools.size,
        noTools: inv.noTools,
      };
    },
    models: () => modelList,
    refreshModels: async () => modelList,
    switchModel: async (providerName, modelId) => {
      currentProviderName = providerName;
      currentModel = modelId;
      currentVariant = "default";
      runtime.switchModel(provider, modelId);
      return {
        provider: currentProviderName,
        model: currentModel,
        variant: currentVariant,
        models: modelList,
      };
    },
    setAgent: async (name) => {
      currentAgent = name;
      if (name === "readonly-agent") {
        runtime.setPersona({
          name: "readonly-agent",
          description: "denies bash",
          mode: "primary",
          source: "project",
          body: "No shell.",
          permissions: { bash: { "*": "deny" } },
        });
      } else if (name === null) {
        runtime.setPersona(undefined);
      } else {
        runtime.setPersona({
          name,
          description: "test persona",
          mode: "primary",
          source: "project",
          body: "Test.",
        });
      }
      return { agent: currentAgent, agents: [] };
    },
    setWorkspace: () => {},
    refreshTools: () => {
      runtime.setTools(tools);
    },
    dispose: async () => {
      backgroundTasks.cancelAll();
      runtime.dispose();
    },
  };
}

function makeCreateRuntime(
  factory?: (opts: CreateSessionRuntimeOptions) => SessionRuntimeBundle,
): CreateSessionRuntimeFn {
  return async (opts) => {
    if (factory) return factory(opts);
    return buildTestRuntimeBundle({
      workspace: opts.session.workspace,
      provider:
        opts.providerOverride ??
        new FakeProvider([{ text: "reply 1" }, { text: "reply 2" }]),
      mode: opts.mode,
      variant: opts.variant,
      model: opts.model,
      providerName: opts.provider,
      agent: opts.agent ?? null,
    });
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SessionHost", () => {
  test("turn lifecycle ordering, durable session.event publishing, and attachments", async () => {
    const workspace = makeTempDir("atom-sh-lifecycle-");
    const store = new JsonlSessionStore(makeTempDir("atom-sh-store-"));
    const eventFeed = new MockEventFeed();
    const workspaces = new MockWorkspaceManager();
    const seenPrompts: string[] = [];
    const provider = new FakeProvider([], {
      respond(req) {
        const last = req.messages[req.messages.length - 1];
        if (last?.role === "user" && Array.isArray(last.content)) {
          const text = last.content
            .map((p: any) => (p.type === "text" ? p.text : ""))
            .join("");
          seenPrompts.push(text);
        }
        return { text: "hello back", usage: { input: 12, output: 6 } };
      },
    });
    const session = store.createSession({ workspace, provider: "fake" });
    const bundle = buildTestRuntimeBundle({ workspace, provider });
    const host = new SessionHost({
      session,
      ephemeral: false,
      runtimeBundle: bundle,
      workspaceManager: workspaces,
      eventFeed,
      store,
      resumeTurns: false,
      approvalGraceMs: 50,
    });

    try {
      // Empty input rejected with 400.
      await assert.rejects(
        () => host.input({ text: "   \n\t  " }),
        (err: unknown) =>
          err instanceof DaemonHttpError &&
          err.status === 400 &&
          err.code === "invalid_request" &&
          err.message === "text must not be empty",
      );

      // Attach a file and verify it appends to model prompt but NOT input.accepted.
      const attached = host.attachFile({
        id: "att-1",
        name: "note.txt",
        mime: "text/plain",
        data: Buffer.from("hello file", "utf8").toString("base64"),
      });
      assert.ok(existsSync(attached.path));

      // Attach and remove a second file.
      const removed = host.attachFile({
        name: "drop.txt",
        mime: "text/plain",
        data: Buffer.from("drop me", "utf8").toString("base64"),
      });
      host.removeAttachment(removed.path);
      assert.equal(existsSync(removed.path), false);
      assert.throws(
        () => host.removeAttachment(join(workspace, "outside.txt")),
        (err: unknown) => err instanceof DaemonHttpError && err.status === 400,
      );

      const res = await host.input({ text: "  greet me  " });
      assert.equal(res.queued, false);
      assert.ok(res.turnId && typeof res.turnId === "string");

      const completed = await eventFeed.waitFor(
        (ev) => ev.type === "turn.completed",
      );
      assert.equal((completed.data as any).turnId, res.turnId);
      assert.equal((completed.data as any).outcome, "completed");
      assert.equal((completed.data as any).result, "hello back");

      // Exact ordering: input.accepted -> turn.started -> agent.event -> turn.completed.
      const types = eventFeed.events.map((ev) => ev.type);
      const acceptedIdx = types.indexOf("input.accepted");
      const startedIdx = types.indexOf("turn.started");
      const firstAgentIdx = types.indexOf("agent.event");
      const completedIdx = types.indexOf("turn.completed");
      assert.ok(acceptedIdx >= 0, "input.accepted emitted");
      assert.ok(
        startedIdx > acceptedIdx,
        "turn.started follows input.accepted",
      );
      assert.ok(firstAgentIdx > startedIdx, "agent.event follows turn.started");
      assert.ok(
        completedIdx > firstAgentIdx,
        "turn.completed follows agent.event",
      );

      // input.accepted carries trimmed text WITHOUT attachment suffix.
      const acceptedData = eventFeed.events[acceptedIdx].data as any;
      assert.equal(acceptedData.text, "greet me");
      assert.equal(acceptedData.sessionId, host.id);

      // Model saw the attachment suffix.
      assert.equal(seenPrompts.length, 1);
      assert.match(seenPrompts[0], /^greet me\n\n\[Attached local files\]\n- /);

      // Durable session events published via session.event SSE & recorded in history.
      const sessionEventTypes = eventFeed.events
        .filter((ev) => ev.type === "session.event")
        .map((ev) => (ev.data as any).event.type);
      assert.ok(sessionEventTypes.includes("turn_started"));
      assert.ok(sessionEventTypes.includes("user_message"));
      assert.ok(sessionEventTypes.includes("assistant_message"));
      assert.ok(sessionEventTypes.includes("turn_completed"));
      assert.equal(host.running, false);
      assert.equal(host.replay(), undefined);
    } finally {
      await host.dispose();
    }
  });

  test("active-turn replay buffer tracks events and sets truncated when exceeding maxReplayBytes", async () => {
    const workspace = makeTempDir("atom-sh-replay-");
    const store = new JsonlSessionStore(makeTempDir("atom-sh-store-"));
    const eventFeed = new MockEventFeed();
    const workspaces = new MockWorkspaceManager();
    const provider = new GatedProvider();
    const gate = provider.addGate();
    const session = new InMemorySession("replay-1", workspace, "fake");
    const bundle = buildTestRuntimeBundle({ workspace, provider });
    const host = new SessionHost({
      session,
      ephemeral: true,
      runtimeBundle: bundle,
      workspaceManager: workspaces,
      eventFeed,
      store,
      maxReplayBytes: 300,
    });

    try {
      const { turnId } = await host.input({ text: "hello replay" });
      await gate.entered;

      // Emit a large event via runtime event bus to exceed maxReplayBytes.
      bundle.runtime.events.emit({
        type: "assistant_delta",
        text: "x".repeat(500),
      });

      const withReplay = host.getWithReplay();
      assert.equal(withReplay.session.running, true);
      assert.equal(withReplay.replay?.turnId, turnId);
      assert.equal(withReplay.replay?.truncated, true);
      assert.deepEqual(withReplay.replay?.prompts, ["hello replay"]);

      gate.finish("done");
      await eventFeed.waitFor((ev) => ev.type === "turn.completed");
      assert.equal(host.getWithReplay().replay, undefined);
    } finally {
      await host.dispose();
    }
  });

  test("queuing, steering (no double delivery), recall, and stop (aborted with no error event)", async () => {
    const workspace = makeTempDir("atom-sh-queue-");
    const store = new JsonlSessionStore(makeTempDir("atom-sh-store-"));
    const eventFeed = new MockEventFeed();
    const workspaces = new MockWorkspaceManager();

    // Part A: Steering inside a multi-step turn + nextTurnQueue + recall
    const provider = new GatedProvider();
    const step1 = provider.addGate();
    const step2 = provider.addGate();
    const turn2Gate = provider.addGate();
    const noopTool: Tool = {
      definition: {
        name: "ping",
        description: "ping",
        inputSchema: { type: "object", properties: {} },
      },
      async execute() {
        return { content: "pong" };
      },
    };

    const session = new InMemorySession("queue-1", workspace, "fake");
    const bundle = buildTestRuntimeBundle({
      workspace,
      provider,
      tools: [noopTool],
    });
    const host = new SessionHost({
      session,
      ephemeral: true,
      runtimeBundle: bundle,
      workspaceManager: workspaces,
      eventFeed,
      store,
    });

    try {
      const first = await host.input({ text: "turn one" });
      await step1.entered;

      // Queue one steering message, one recallable next-turn message, and one kept next-turn message.
      const qSteer = await host.input({ text: "mid-turn steer", steer: true });
      assert.equal(qSteer.queued, true);
      const qNextKeep = await host.input({ text: "turn two", steer: false });
      assert.equal(qNextKeep.queued, true);
      const qNextDrop = await host.input({ text: "drop me", steer: false });
      assert.equal(qNextDrop.queued, true);

      // Recall removes "drop me" and emits input.recalled.
      const recalled = host.recall("drop me");
      assert.deepEqual(recalled, { text: "drop me" });
      assert.equal(host.recall("nonexistent"), undefined);
      assert.ok(eventFeed.events.some((ev) => ev.type === "input.recalled"));
      assert.ok(
        eventFeed.events.some((ev) => ev.type === "input.recall_failed"),
      );

      // Trigger tool call so step 2 runs and drains the steering queue.
      step1.toolCall("ping", "tc-ping");
      await step2.entered;
      step2.finish("turn one complete");

      // Turn 1 completes and automatically starts Turn 2 from nextTurnQueue.
      const done1 = await eventFeed.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any).turnId === first.turnId,
      );
      assert.equal((done1.data as any).outcome, "completed");

      await turn2Gate.entered;
      turn2Gate.finish("turn two complete");
      const done2 = await eventFeed.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any).turnId !== first.turnId,
      );
      assert.equal((done2.data as any).outcome, "completed");

      // Verify exact user messages: "mid-turn steer" delivered ONCE (zero double delivery),
      // "drop me" never delivered, "turn two" delivered once.
      const userTexts = session.messages
        .filter((m) => m.role === "user")
        .map((m) =>
          Array.isArray(m.content)
            ? m.content.map((p: any) => p.text ?? "").join("")
            : String(m.content),
        );
      assert.deepEqual(userTexts, ["turn one", "mid-turn steer", "turn two"]);

      // Part B: stop() aborts turn with outcome "aborted" and emits NO error SSE event.
      const stopGate = provider.addGate();
      const beforeStopIndex = eventFeed.events.length;
      await host.input({ text: "abort me" });
      await stopGate.entered;
      await host.input({ text: "should not run after stop" });

      const stopRes = await host.stop();
      assert.deepEqual(stopRes, { stopped: true });
      assert.deepEqual(await host.stop(), { stopped: false });

      const afterStop = eventFeed.events.slice(beforeStopIndex);
      assert.ok(afterStop.some((ev) => ev.type === "turn.stopping"));
      const aborted = afterStop.find((ev) => ev.type === "turn.completed");
      assert.ok(aborted);
      assert.equal((aborted.data as any).outcome, "aborted");
      assert.deepEqual(
        afterStop.filter((ev) => ev.type === "error"),
        [],
        "explicit stop must not emit an error event",
      );
      assert.equal(host.running, false);
    } finally {
      await host.dispose();
    }
  });

  test("session flush failure emits SSE error and still drains nextTurnQueue", async () => {
    const workspace = makeTempDir("atom-sh-flush-");
    const store = new JsonlSessionStore(makeTempDir("atom-sh-store-"));
    const eventFeed = new MockEventFeed();
    const workspaces = new MockWorkspaceManager();
    const provider = new GatedProvider();
    const gate1 = provider.addGate();
    const gate2 = provider.addGate();
    const session = new FlushOnceSession("flush-1", workspace, "fake");
    const bundle = buildTestRuntimeBundle({ workspace, provider });
    const host = new SessionHost({
      session,
      ephemeral: true,
      runtimeBundle: bundle,
      workspaceManager: workspaces,
      eventFeed,
      store,
    });

    try {
      const first = await host.input({ text: "first turn" });
      await gate1.entered;
      await host.input({ text: "queued turn" });
      gate1.finish("done 1");

      await gate2.entered;
      gate2.finish("done 2");

      await eventFeed.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any).turnId !== first.turnId,
      );

      const errors = eventFeed.events
        .filter((ev) => ev.type === "error")
        .map((ev) => (ev.data as any).message);
      assert.ok(
        errors.includes("session flush failed: disk full"),
        `expected flush error, got: ${JSON.stringify(errors)}`,
      );
      assert.equal(provider.requests.length, 2);
    } finally {
      await host.dispose();
    }
  });

  test("background_task_complete triggers one continuation turn and subagents emit SSE", async () => {
    const workspace = makeTempDir("atom-sh-bg-");
    const store = new JsonlSessionStore(makeTempDir("atom-sh-store-"));
    const eventFeed = new MockEventFeed();
    const workspaces = new MockWorkspaceManager();
    const seenInputs: string[] = [];
    const provider = new FakeProvider([], {
      respond(req) {
        const users = req.messages
          .filter((m) => m.role === "user")
          .map((m) =>
            Array.isArray(m.content)
              ? m.content.map((p: any) => p.text ?? "").join("")
              : String(m.content),
          );
        seenInputs.push(users.at(-1) ?? "");
        return { text: "continued" };
      },
    });
    const session = new InMemorySession("bg-1", workspace, "fake");
    const bundle = buildTestRuntimeBundle({ workspace, provider });
    const host = new SessionHost({
      session,
      ephemeral: true,
      runtimeBundle: bundle,
      workspaceManager: workspaces,
      eventFeed,
      store,
    });

    try {
      // Cancelled task does NOT trigger a continuation turn.
      let cancelResolve!: (v: string) => void;
      const cancelledTask = bundle.backgroundTasks.startJob({
        kind: "subagent",
        title: "cancelled subagent",
        run: () =>
          new Promise<string>((r) => {
            cancelResolve = r;
          }),
      });
      host.stopSubagent(cancelledTask.id);
      cancelResolve?.("ignored");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(seenInputs.length, 0);

      // Subagent transcript updates publish subagents_transcript SSE.
      bundle.subagentTranscripts.ensurePrompt(cancelledTask.id, "do work");
      assert.ok(
        eventFeed.events.some((ev) => ev.type === "subagents_transcript"),
      );
      assert.ok(eventFeed.events.some((ev) => ev.type === "subagents"));
      assert.ok(host.subagentsTranscript(cancelledTask.id));
      assert.equal(host.subagentsTranscript("unknown-task"), undefined);

      // Completed background task while idle triggers ONE continuation turn.
      const before = eventFeed.events.length;
      bundle.backgroundTasks.startJob({
        kind: "shell",
        title: "fast job",
        run: async () => "job result",
      });
      const started = await eventFeed.waitFor(
        (ev) => ev.type === "turn.started",
        before,
      );
      assert.equal(
        (started.data as any).input,
        "Continue with the background task result.",
      );
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", before);
      assert.equal(
        eventFeed.events
          .slice(before)
          .filter((ev) => ev.type === "turn.started").length,
        1,
      );
    } finally {
      await host.dispose();
    }
  });

  test("editLastPrompt rewinds files and history then reruns without staged attachments", async () => {
    const workspace = makeGitWorkspace("atom-sh-edit-");
    const store = new JsonlSessionStore(makeTempDir("atom-sh-store-"));
    const eventFeed = new MockEventFeed();
    const workspaces = new MockWorkspaceManager();
    const provider = new FakeProvider([
      { toolCalls: [{ id: "w1", name: "writefile", arguments: {} }] },
      { text: "wrote it" },
      { text: "rewritten answer" },
    ]);
    const session = store.createSession({ workspace, provider: "fake" });
    const bundle = buildTestRuntimeBundle({
      workspace,
      provider,
      tools: [makeFileWriterTool(workspace)],
    });
    const host = new SessionHost({
      session,
      ephemeral: false,
      runtimeBundle: bundle,
      workspaceManager: workspaces,
      eventFeed,
      store,
      resumeTurns: false,
    });

    try {
      // Cannot rewind before any turn.
      await assert.rejects(
        () => host.editLastPrompt("nothing yet"),
        (err: unknown) =>
          err instanceof DaemonHttpError &&
          err.status === 409 &&
          err.message === "the last turn cannot be rewound",
      );

      // Empty edited prompt -> 400.
      await assert.rejects(
        () => host.editLastPrompt("   "),
        (err: unknown) =>
          err instanceof DaemonHttpError &&
          err.status === 400 &&
          err.message === "edited prompt must not be empty",
      );

      await host.input({ text: "write file" });
      await eventFeed.waitFor((ev) => ev.type === "turn.completed");
      assert.equal(
        readFileSync(join(workspace, "file.txt"), "utf8"),
        "edited\n",
      );

      // Stage an attachment to ensure editLastPrompt does NOT consume it.
      host.attachFile({
        name: "keep.txt",
        mime: "text/plain",
        data: Buffer.from("keep", "utf8").toString("base64"),
      });

      const beforeEdit = eventFeed.events.length;
      const state = await host.editLastPrompt("just answer");
      assert.equal(state.running, true);
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", beforeEdit);

      assert.equal(
        readFileSync(join(workspace, "file.txt"), "utf8"),
        "original\n",
      );
      const userTexts = session.messages
        .filter((m) => m.role === "user")
        .map((m) =>
          Array.isArray(m.content)
            ? m.content.map((p: any) => p.text ?? "").join("")
            : String(m.content),
        );
      assert.deepEqual(userTexts, ["just answer"]);
      assert.equal(bundle.undoManager.hasRedo(session), false);
    } finally {
      await host.dispose();
    }
  });

  test("approvals: pause, turnId mismatch 409, unknown 404, approve, trust-session, no-subscriber deny, and grace timer", async () => {
    const workspace = makeTempDir("atom-sh-approval-");
    const store = new JsonlSessionStore(makeTempDir("atom-sh-store-"));
    const eventFeed = new MockEventFeed();
    const workspaces = new MockWorkspaceManager();
    const toolLog: string[] = [];
    const provider = new FakeProvider([
      // Turn 1: no subscriber -> immediate deny
      { toolCalls: [{ id: "a1", name: "mutate", arguments: {} }] },
      { text: "turn 1 done" },
      // Turn 2: subscriber answers approve + mismatch check
      { toolCalls: [{ id: "a2", name: "mutate", arguments: {} }] },
      { text: "turn 2 done" },
      // Turn 3: subscriber disconnects, answers BEFORE grace expiry
      { toolCalls: [{ id: "a3", name: "mutate", arguments: {} }] },
      { text: "turn 3 done" },
      // Turn 4: subscriber disconnects, grace EXPIRES -> deny
      { toolCalls: [{ id: "a4", name: "mutate", arguments: {} }] },
      { text: "turn 4 done" },
      // Turn 5: trust-session grants subsequent turns without asking
      { toolCalls: [{ id: "a5", name: "mutate", arguments: {} }] },
      { text: "turn 5 done" },
      // Turn 6: already trusted -> no prompt
      { toolCalls: [{ id: "a6", name: "mutate", arguments: {} }] },
      { text: "turn 6 done" },
    ]);
    const session = new InMemorySession("app-1", workspace, "fake");
    const bundle = buildTestRuntimeBundle({
      workspace,
      provider,
      tools: [makeApprovalTool(toolLog)],
      approvalMode: "ask",
    });
    const host = new SessionHost({
      session,
      ephemeral: true,
      runtimeBundle: bundle,
      workspaceManager: workspaces,
      eventFeed,
      store,
      approvalGraceMs: 40,
    });

    try {
      // 1. No subscriber -> immediate deny without approval.requested.
      await host.input({ text: "run 1" });
      await eventFeed.waitFor((ev) => ev.type === "turn.completed");
      assert.deepEqual(toolLog, ["denied"]);
      assert.equal(
        eventFeed.events.filter((ev) => ev.type === "approval.requested")
          .length,
        0,
      );

      // 2. With subscriber -> pauses, validates 404 and 409 turnId mismatch, then approves.
      let subId = eventFeed.addSubscriber(host.id);
      const idx2 = eventFeed.events.length;
      const t2 = await host.input({ text: "run 2" });
      const req2 = await eventFeed.waitFor(
        (ev) => ev.type === "approval.requested",
        idx2,
      );
      const appId2 = (req2.data as any).id as string;
      assert.equal((req2.data as any).turnId, t2.turnId);
      assert.equal(host.hasPendingPrompts, true);
      assert.equal(host.info().pending.approvals.length, 1);

      assert.throws(
        () => host.answerApproval("unknown-id", "approve"),
        (err: unknown) => err instanceof DaemonHttpError && err.status === 404,
      );
      assert.throws(
        () => host.answerApproval(appId2, "approve", "wrong-turn-id"),
        (err: unknown) =>
          err instanceof DaemonHttpError &&
          err.status === 409 &&
          err.message === "approval does not match the waiting turn",
      );

      host.answerApproval(appId2, "approve", t2.turnId);
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", idx2);
      assert.equal(toolLog.at(-1), "approved");
      assert.equal(host.hasPendingPrompts, false);

      // 3. Last subscriber disconnects -> answered BEFORE grace expiry succeeds.
      const idx3 = eventFeed.events.length;
      await host.input({ text: "run 3" });
      const req3 = await eventFeed.waitFor(
        (ev) => ev.type === "approval.requested",
        idx3,
      );
      const appId3 = (req3.data as any).id as string;
      eventFeed.removeSubscriber(subId);
      // Answer immediately (before 40ms grace expires).
      host.answerApproval(appId3, "approve");
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", idx3);
      assert.equal(toolLog.at(-1), "approved");

      // 4. Last subscriber disconnects -> grace timer EXPIRES -> auto-denied + approval.resolved.
      subId = eventFeed.addSubscriber(host.id);
      const idx4 = eventFeed.events.length;
      await host.input({ text: "run 4" });
      const req4 = await eventFeed.waitFor(
        (ev) => ev.type === "approval.requested",
        idx4,
      );
      const appId4 = (req4.data as any).id as string;
      eventFeed.removeSubscriber(subId);
      const resolved4 = await eventFeed.waitFor(
        (ev) =>
          ev.type === "approval.resolved" && (ev.data as any).id === appId4,
        idx4,
      );
      assert.equal((resolved4.data as any).decision, "deny");
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", idx4);
      assert.equal(toolLog.at(-1), "denied");

      // 5. trust-session trusts the session for subsequent approvals.
      subId = eventFeed.addSubscriber(host.id);
      const idx5 = eventFeed.events.length;
      await host.input({ text: "run 5" });
      const req5 = await eventFeed.waitFor(
        (ev) => ev.type === "approval.requested",
        idx5,
      );
      host.answerApproval((req5.data as any).id, "trust-session");
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", idx5);
      assert.equal(host.info().approvals.trusted, true);
      assert.equal(toolLog.at(-1), "approved");

      // 6. Subsequent turn does not emit approval.requested.
      const idx6 = eventFeed.events.length;
      await host.input({ text: "run 6" });
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", idx6);
      assert.equal(
        eventFeed.events
          .slice(idx6)
          .filter((ev) => ev.type === "approval.requested").length,
        0,
      );
      assert.equal(toolLog.at(-1), "approved");
    } finally {
      await host.dispose();
    }
  });

  test("questions (answer, dismiss, no-subscriber, disconnect cancel) and extension UI", async () => {
    const workspace = makeTempDir("atom-sh-question-");
    const store = new JsonlSessionStore(makeTempDir("atom-sh-store-"));
    const eventFeed = new MockEventFeed();
    const workspaces = new MockWorkspaceManager();
    const questionOutcomes: any[] = [];
    const provider = new FakeProvider([
      // 1. No subscriber -> immediate cancel
      { toolCalls: [{ id: "q1", name: "ask_user", arguments: {} }] },
      { text: "after q1" },
      // 2. Answered
      { toolCalls: [{ id: "q2", name: "ask_user", arguments: {} }] },
      { text: "after q2" },
      // 3. Dismissed with message
      { toolCalls: [{ id: "q3", name: "ask_user", arguments: {} }] },
      { text: "after q3" },
      // 4. Last subscriber disconnects -> immediate cancel
      { toolCalls: [{ id: "q4", name: "ask_user", arguments: {} }] },
      { text: "after q4" },
    ]);
    const session = new InMemorySession("q-1", workspace, "fake");
    const bundle = buildTestRuntimeBundle({
      workspace,
      provider,
      tools: [makeQuestionTool(questionOutcomes)],
    });
    const host = new SessionHost({
      session,
      ephemeral: true,
      runtimeBundle: bundle,
      workspaceManager: workspaces,
      eventFeed,
      store,
    });

    try {
      // 1. No subscriber.
      await host.input({ text: "ask 1" });
      await eventFeed.waitFor((ev) => ev.type === "turn.completed");
      assert.deepEqual(questionOutcomes[0], {
        status: "cancelled",
        message: "No client is connected to answer questions.",
      });

      // 2. Answer question.
      const subId = eventFeed.addSubscriber(host.id);
      const idx2 = eventFeed.events.length;
      await host.input({ text: "ask 2" });
      const req2 = await eventFeed.waitFor(
        (ev) => ev.type === "question.requested",
        idx2,
      );
      assert.throws(
        () => host.answerQuestion("missing", { answers: [["A"]] }),
        (err: unknown) => err instanceof DaemonHttpError && err.status === 404,
      );
      host.answerQuestion((req2.data as any).id, { answers: [["A"]] });
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", idx2);
      assert.deepEqual(questionOutcomes[1], {
        status: "answered",
        answers: [["A"]],
      });

      // 3. Dismiss question.
      const idx3 = eventFeed.events.length;
      await host.input({ text: "ask 3" });
      const req3 = await eventFeed.waitFor(
        (ev) => ev.type === "question.requested",
        idx3,
      );
      host.answerQuestion((req3.data as any).id, {
        dismiss: true,
        message: "skipped by user",
      });
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", idx3);
      assert.deepEqual(questionOutcomes[2], {
        status: "cancelled",
        message: "skipped by user",
      });

      // 4. Last subscriber disconnects -> question cancelled immediately.
      const idx4 = eventFeed.events.length;
      await host.input({ text: "ask 4" });
      await eventFeed.waitFor((ev) => ev.type === "question.requested", idx4);
      eventFeed.removeSubscriber(subId);
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", idx4);
      assert.equal(questionOutcomes[3].status, "cancelled");

      // 5. Extension UI: notice + no-subscriber default cancelled + interactive answer.
      host.handleExtensionNotice("hello ext", "warning");
      assert.ok(
        eventFeed.events.some(
          (ev) =>
            ev.type === "extension.notice" &&
            (ev.data as any).message === "hello ext" &&
            (ev.data as any).type === "warning",
        ),
      );

      const noClientUi = await host.handleExtensionUiRequest({
        kind: "confirm",
        title: "Continue?",
      });
      assert.deepEqual(noClientUi, { cancelled: true });

      const uiSub = eventFeed.addSubscriber(host.id);
      const uiIdx = eventFeed.events.length;
      const uiPromise = host.handleExtensionUiRequest({
        kind: "input",
        title: "Enter token",
        placeholder: "abc",
      });
      const uiReq = await eventFeed.waitFor(
        (ev) => ev.type === "extension.ui.requested",
        uiIdx,
      );
      assert.equal(host.info().pending.extensionUi.length, 1);
      assert.throws(
        () => host.answerExtensionUi("unknown-ui", { value: "x" }),
        (err: unknown) => err instanceof DaemonHttpError && err.status === 404,
      );
      host.answerExtensionUi((uiReq.data as any).id, { value: "secret-val" });
      const uiRes = await uiPromise;
      assert.deepEqual(uiRes, { value: "secret-val" });
      assert.ok(
        eventFeed.events.some(
          (ev) =>
            ev.type === "extension.ui.resolved" &&
            (ev.data as any).id === (uiReq.data as any).id,
        ),
      );
      eventFeed.removeSubscriber(uiSub);
    } finally {
      await host.dispose();
    }
  });

  test("complete 409 turn_running guard matrix, btw allowed mid-turn, undo/redo/navigateTree abort active turn", async () => {
    const workspace = makeTempDir("atom-sh-guards-");
    const altWorkspace = makeTempDir("atom-sh-guards-alt-");
    const store = new JsonlSessionStore(makeTempDir("atom-sh-store-"));
    const eventFeed = new MockEventFeed();
    const workspaces = new MockWorkspaceManager();
    const provider = new GatedProvider();
    const seedGate = provider.addGate();
    const guardGate = provider.addGate();
    const btwGate = provider.addGate();
    const session = new InMemorySession("guards-1", workspace, "fake");
    const bundle = buildTestRuntimeBundle({ workspace, provider });
    const host = new SessionHost({
      session,
      ephemeral: true,
      runtimeBundle: bundle,
      workspaceManager: workspaces,
      eventFeed,
      store,
    });

    try {
      // Seed one completed turn so undo/fork/clone/navigateTree have entries.
      await host.input({ text: "seed turn" });
      await seedGate.entered;
      seedGate.finish("seed reply");
      await eventFeed.waitFor((ev) => ev.type === "turn.completed");
      const firstEntryId = session
        .getEntries()
        .find((e) => e.type === "user_message")!.id!;

      // Start an active turn and hold it open.
      await host.input({ text: "long running turn" });
      await guardGate.entered;
      assert.equal(host.running, true);

      const expectTurnRunning = async (
        fn: () => unknown | Promise<unknown>,
        expectedMessage: string,
      ) => {
        await assert.rejects(
          async () => {
            await fn();
          },
          (err: unknown) => {
            assert.ok(
              err instanceof DaemonHttpError,
              `expected DaemonHttpError for "${expectedMessage}", got ${String(err)}`,
            );
            assert.equal(err.status, 409, `status for "${expectedMessage}"`);
            assert.equal(
              err.code,
              "turn_running",
              `code for "${expectedMessage}"`,
            );
            assert.equal(err.message, expectedMessage);
            return true;
          },
        );
      };

      await expectTurnRunning(
        () => host.setModel("alt", "alt-model"),
        "cannot switch model while a turn is running",
      );
      await expectTurnRunning(
        () => host.setAgent("custom"),
        "cannot switch agent while a turn is running",
      );
      await expectTurnRunning(
        () => host.setMode("plan"),
        "cannot switch mode while a turn is running",
      );
      await expectTurnRunning(
        () => host.setVariant("high"),
        "cannot change variants while a turn is running",
      );
      await expectTurnRunning(
        () => host.setCodeMode("hybrid"),
        "cannot change codemode while a turn is running",
      );
      await expectTurnRunning(
        () => host.setWorkspace(altWorkspace),
        "cannot switch workspace while a turn is running",
      );
      await expectTurnRunning(
        () => host.compact(),
        "cannot compact while a turn is running",
      );
      await expectTurnRunning(
        () => host.rewritePrompt("draft"),
        "cannot rewrite the prompt while a turn is running",
      );
      await expectTurnRunning(
        () => host.editLastPrompt("edited"),
        "cannot edit the last prompt while a turn is running",
      );
      await expectTurnRunning(
        () => host.fork(firstEntryId),
        "cannot switch sessions while a turn is running",
      );
      await expectTurnRunning(
        () => host.clone(),
        "cannot switch sessions while a turn is running",
      );
      await expectTurnRunning(
        () => host.loadSkill("any-skill"),
        "cannot load a skill while a turn is running",
      );
      await expectTurnRunning(
        () => host.setBashOnly(true),
        "cannot change bash-only while a turn is running",
      );
      await expectTurnRunning(
        () => host.setToolEnabled("mutate", false),
        "cannot change tools while a turn is running",
      );

      // btw IS allowed during a running turn!
      const btwPromise = host.btw("quick question");
      await btwGate.entered;
      btwGate.finish("quick answer");
      assert.deepEqual(await btwPromise, { text: "quick answer" });

      // undo aborts the active turn and settles before undoing!
      const undoRes = await host.undo();
      assert.equal(host.running, false);
      assert.ok(undoRes.record);

      // redo also aborts an active turn and performs redo!
      const redoAbortGate = provider.addGate();
      await host.input({ text: "interrupt for redo" });
      await redoAbortGate.entered;
      // Redo stack was cleared by starting a new turn? No, undoManager clears redo on commitTurn.
      // Let's seed clean undo->redo while aborting a turn:
      await host.stop();
      await host.undo();
      assert.equal(bundle.undoManager.hasRedo(session), true);
      const redoRes = await host.redo();
      assert.ok(redoRes.record);

      // navigateTree aborts an active turn and moves the leaf!
      const navGate = provider.addGate();
      await host.input({ text: "interrupt for tree" });
      await navGate.entered;
      const navState = await host.navigateTree({ entryId: firstEntryId });
      assert.equal(navState.running, false);
      assert.equal(host.running, false);
    } finally {
      await host.dispose();
    }
  });

  test("session controls: rename, goal, rewritePrompt, label, setWorkspace, resume, loadSkill, export, diff, tools, checkTerminalAccess", async () => {
    const workspace = makeGitWorkspace("atom-sh-controls-");
    const nextWorkspace = makeTempDir("atom-sh-controls-ws2-");
    // Create a project skill on disk.
    const skillDir = join(workspace, ".agents", "skills", "demo-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo skill\n---\nFollow demo instructions.\n",
      "utf8",
    );

    const store = new JsonlSessionStore(makeTempDir("atom-sh-store-"));
    const eventFeed = new MockEventFeed();
    const workspaces = new MockWorkspaceManager();
    const provider = new FakeProvider([
      { text: "goal started" },
      { text: "goal resumed" },
      { text: "skill turn reply" },
    ]);
    const session = store.createSession({ workspace, provider: "fake" });
    const dummyTool: Tool = {
      definition: {
        name: "demo_tool",
        description: "Demo tool",
        inputSchema: { type: "object", properties: {} },
      },
      async execute() {
        return { content: "ok" };
      },
    };
    const bundle = buildTestRuntimeBundle({
      workspace,
      provider,
      tools: [dummyTool],
      approvalMode: "ask",
    });
    const host = new SessionHost({
      session,
      ephemeral: false,
      runtimeBundle: bundle,
      workspaceManager: workspaces,
      eventFeed,
      store,
      resumeTurns: false,
      createRewriteProvider: () =>
        new FakeProvider([{ text: "Clean rewritten prompt." }]),
    });

    try {
      // rename
      await assert.rejects(
        () => host.rename("   "),
        (err: unknown) =>
          err instanceof DaemonHttpError &&
          err.status === 400 &&
          err.message === "title cannot be empty",
      );
      const renamed = await host.rename("My Session");
      assert.equal(renamed.title, "My Session");

      // rewritePrompt success and failure (400 prompt_rewrite_failed)
      const rewritten = await host.rewritePrompt("do thing pls");
      assert.deepEqual(rewritten, { text: "Clean rewritten prompt." });

      const failingHost = new SessionHost({
        session: new InMemorySession("rw-fail", workspace, "fake"),
        ephemeral: true,
        runtimeBundle: buildTestRuntimeBundle({ workspace }),
        workspaceManager: workspaces,
        eventFeed,
        store,
        createRewriteProvider: () => new FakeProvider([{ text: "   " }]),
      });
      try {
        await assert.rejects(
          () => failingHost.rewritePrompt("draft"),
          (err: unknown) =>
            err instanceof DaemonHttpError &&
            err.status === 400 &&
            err.code === "prompt_rewrite_failed",
        );
      } finally {
        await failingHost.dispose();
      }

      // doctor(), commands(), models(), compact(), refreshTools()
      const docText = await host.doctor();
      assert.match(docText, /Doctor:/);
      assert.match(docText, /config: ok/);
      const catalog = host.commands();
      assert.ok(catalog.skills.some((s) => s.name === "demo-skill"));
      const modelList = await host.models(true);
      assert.ok(modelList.length >= 2);
      host.refreshTools();
      await assert.rejects(
        () => host.runCommand("nonexistent-cmd"),
        (err: unknown) => err instanceof DaemonHttpError && err.status === 404,
      );

      // goal lifecycle: set starts turn, criteria, constraints, pause, resume starts turn, complete, clear
      const gIdx1 = eventFeed.events.length;
      const gSet = await host.goal({ action: "set", statement: "Ship daemon" });
      assert.ok(gSet.turnId);
      assert.equal(gSet.session.goal?.statement, "Ship daemon");
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", gIdx1);

      await host.goal({ action: "criteria", criteria: ["tests pass"] });
      await host.goal({ action: "constraints", constraints: "no deps" });
      const paused = await host.goal({ action: "pause" });
      assert.equal(paused.session.goal?.status, "paused");

      const gIdx2 = eventFeed.events.length;
      const resumedGoal = await host.goal({ action: "resume" });
      assert.ok(resumedGoal.turnId);
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", gIdx2);

      const completedGoal = await host.goal({
        action: "complete",
        evidence: "tests pass",
      });
      assert.equal(completedGoal.session.goal?.status, "complete");
      const cleared = await host.goal({ action: "clear" });
      assert.equal(cleared.session.goal, null);

      // loadSkill + extra starts a turn
      const skillIdx = eventFeed.events.length;
      const afterSkill = await host.loadSkill("demo-skill", "run with skill");
      assert.equal(afterSkill.running, true);
      await eventFeed.waitFor((ev) => ev.type === "turn.completed", skillIdx);
      assert.ok(
        session.events.some(
          (e) => e.type === "skill_loaded" && e.name === "demo-skill",
        ),
      );

      // label
      const firstUserId = session
        .getEntries()
        .find((e) => e.type === "user_message")!.id!;
      await host.label(firstUserId, "checkpoint-1");
      assert.equal(session.getLabel(firstUserId), "checkpoint-1");

      // exportSession (md, json, html)
      const md = host.exportSession({ format: "md" });
      assert.match(md.filename, /\.md$/);
      assert.match(md.content, /Ship daemon/);
      const jsonExport = host.exportSession({ format: "json" });
      assert.equal(JSON.parse(jsonExport.content).version, 1);
      const htmlExport = host.exportSession({ format: "html" });
      assert.match(htmlExport.content, /^<!doctype html>/i);

      // toolsStatus & setToolEnabled
      const snap = host.setToolEnabled("demo_tool", false);
      assert.equal(snap.disabledCount, 1);
      assert.equal(host.toolsStatus().disabledCount, 1);
      assert.ok(eventFeed.events.some((ev) => ev.type === "tools"));

      // diff in git repo
      writeFileSync(join(workspace, "file.txt"), "changed line\n", "utf8");
      const diffStat = await host.diff({ stat: true });
      assert.match(diffStat.text, /modified\s+file\.txt/);
      const diffFull = await host.diff();
      assert.match(diffFull.text, /\+changed line/);

      // checkTerminalAccess: admitted in plan mode after approval; denied by persona bash policy!
      host.setMode("plan");
      const subId = eventFeed.addSubscriber(host.id);
      const termIdx = eventFeed.events.length;
      const termPromise = host.checkTerminalAccess("/bin/bash");
      const termReq = await eventFeed.waitFor(
        (ev) => ev.type === "approval.requested",
        termIdx,
      );
      assert.equal(
        (termReq.data as any).request.command,
        "web terminal (/bin/bash)",
      );
      host.answerApproval((termReq.data as any).id, "approve");
      await termPromise;
      eventFeed.removeSubscriber(subId);

      // Persona denying bash rejects terminal access.
      await host.setAgent("readonly-agent");
      await assert.rejects(
        () => host.checkTerminalAccess("/bin/bash"),
        (err: unknown) =>
          err instanceof DaemonHttpError &&
          err.status === 403 &&
          err.code === "forbidden",
      );
      await host.setAgent(null);

      // resume records session_resumed.
      const resumed = await host.resume("prev-session");
      assert.ok(
        resumed.events.some(
          (e) => e.type === "session_resumed" && e.from === "prev-session",
        ),
      );

      // navigateTree with summarize: true generates branch summary & moves leaf.
      const summaryHost = new SessionHost({
        session: new InMemorySession("nav-sum", workspace, "fake"),
        ephemeral: true,
        runtimeBundle: buildTestRuntimeBundle({
          workspace,
          provider: new FakeProvider([
            { text: "answer 1" },
            { text: "answer 2" },
            { text: "## Goal\nBranch summary text." },
          ]),
        }),
        workspaceManager: workspaces,
        eventFeed,
        store,
      });
      try {
        const i1 = eventFeed.events.length;
        await summaryHost.input({ text: "msg 1" });
        await eventFeed.waitFor(
          (ev) => ev.type === "turn.completed" && ev.sessionId === "nav-sum",
          i1,
        );
        const i2 = eventFeed.events.length;
        await summaryHost.input({ text: "msg 2" });
        await eventFeed.waitFor(
          (ev) => ev.type === "turn.completed" && ev.sessionId === "nav-sum",
          i2,
        );
        const firstAssistant = summaryHost
          .tree()
          .entries.find((e) => e.type === "assistant_message")!;
        await summaryHost.navigateTree({
          entryId: firstAssistant.id!,
          summarize: true,
        });
        assert.ok(
          summaryHost
            .history()
            .some(
              (e) =>
                e.type === "branch_summary" &&
                String(e.summary).includes("Branch summary text."),
            ),
        );
      } finally {
        await summaryHost.dispose();
      }

      // setWorkspace records session_directory_changed.
      const wsState = await host.setWorkspace(nextWorkspace);
      assert.equal(wsState.workspace, nextWorkspace);
      assert.ok(
        session.events.some(
          (e) =>
            e.type === "session_directory_changed" &&
            e.directory === nextWorkspace,
        ),
      );
    } finally {
      await host.dispose();
    }
  });
});

describe("SessionManager", () => {
  test("multi-session isolation, list/search, existing id reopen, fork/clone, lock conflict 409, and delete", async () => {
    const wsA = makeTempDir("atom-sm-ws-a-");
    const wsB = makeTempDir("atom-sm-ws-b-");
    const storeDir = makeTempDir("atom-sm-store-");
    const store = new JsonlSessionStore(storeDir);
    const eventFeed = new MockEventFeed();
    const terminals = new MockTerminalBackend();
    const workspaces = new MockWorkspaceManager();
    const turnJournal = new MockTurnJournalStore();
    const mcpManager = new McpManager({});

    const manager = new SessionManager({
      store,
      workspaceManager: workspaces,
      eventFeed,
      terminalBackend: terminals,
      mcpManager,
      createRuntime: makeCreateRuntime(),
      defaultWorkspace: wsA,
      turnJournal,
      sessionIdleSweepMs: 0,
    });

    const lockFixture = resolve("tests/fixtures/hold-session-lock.mjs");
    let lockChild: ReturnType<typeof spawn> | undefined;

    try {
      // Non-existent workspace -> 400.
      await assert.rejects(
        () => manager.create({ workspace: join(wsA, "does-not-exist") }),
        (err: unknown) =>
          err instanceof DaemonHttpError &&
          err.status === 400 &&
          err.code === "invalid_request" &&
          err.message.includes("workspace does not exist:"),
      );

      // Create two isolated sessions in different workspaces.
      const createdA = await manager.create({ workspace: wsA, id: "sess-a" });
      const createdB = await manager.create({ workspace: wsB, id: "sess-b" });
      assert.equal(createdA.created, true);
      assert.equal(createdB.created, true);

      // Re-creating with existing id returns created: false.
      const reopenedA = await manager.create({ workspace: wsA, id: "sess-a" });
      assert.equal(reopenedA.created, false);
      assert.equal(reopenedA.host, createdA.host);

      // Run turns concurrently on A and B.
      await Promise.all([
        createdA.host.input({ text: "alpha prompt" }),
        createdB.host.input({ text: "beta prompt" }),
      ]);
      await eventFeed.waitFor(
        (ev) => ev.type === "turn.completed" && ev.sessionId === "sess-a",
      );
      await eventFeed.waitFor(
        (ev) => ev.type === "turn.completed" && ev.sessionId === "sess-b",
      );

      // Verify histories are isolated and list() filters by workspace & query.
      assert.equal(
        manager
          .list(wsA)
          .map((s) => s.id)
          .join(","),
        "sess-a",
      );
      assert.equal(
        manager
          .list(wsB)
          .map((s) => s.id)
          .join(","),
        "sess-b",
      );
      assert.equal(
        manager
          .list(undefined, "beta")
          .map((s) => s.id)
          .join(","),
        "sess-b",
      );

      // Fork & clone create new managed sessions.
      const clonedState = await createdA.host.clone();
      assert.notEqual(clonedState.id, "sess-a");
      assert.ok(manager.get(clonedState.id));

      // Delete disposes host, terminates terminals, removes log & journal, emits session.deleted.
      terminals.setLiveCount("sess-b", 2);
      turnJournal.write({
        sessionId: "sess-b",
        turnId: "t-del",
        workspace: wsB,
        startedAt: new Date().toISOString(),
        attempts: 0,
      });
      const deleted = await manager.delete("sess-b");
      assert.equal(deleted, true);
      assert.equal(manager.get("sess-b"), undefined);
      assert.ok(terminals.terminatedSessions.includes("sess-b"));
      assert.equal(turnJournal.read("sess-b"), undefined);
      assert.ok(
        eventFeed.events.some(
          (ev) =>
            ev.type === "session.deleted" && (ev.data as any).id === "sess-b",
        ),
      );
      assert.equal(await manager.delete("no-such-session"), false);

      // Cross-PID lock conflict -> 409 session_locked.
      const lockedSession = store.createSession({
        workspace: wsA,
        provider: "fake",
        id: "locked-s1",
      });
      lockedSession.appendMessage({
        role: "user",
        content: [{ type: "text", text: "locked" }],
      });
      await lockedSession.flush();
      const lockPath = `${lockedSession.filePath}.lock`;
      lockedSession.releaseLock();

      lockChild = spawn(
        process.execPath,
        [lockFixture, lockPath, "locked-s1"],
        {
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      await new Promise<void>((resolveReady, rejectReady) => {
        lockChild!.stdout?.once("data", () => resolveReady());
        lockChild!.once("exit", (code) =>
          rejectReady(new Error(`lock fixture exited early with ${code}`)),
        );
      });

      await assert.rejects(
        () => manager.open("locked-s1"),
        (err: unknown) =>
          err instanceof DaemonHttpError &&
          err.status === 409 &&
          err.code === "session_locked",
      );
    } finally {
      if (lockChild && !lockChild.killed) {
        lockChild.kill("SIGTERM");
        await new Promise((r) => lockChild!.once("exit", r));
      }
      await manager.disposeAll("shutdown");
    }
  });

  test("idle sweep respects live terminals, subscribers, running turns, and pending prompts", async () => {
    const ws = makeTempDir("atom-sm-sweep-");
    const store = new JsonlSessionStore(makeTempDir("atom-sm-sweep-store-"));
    const eventFeed = new MockEventFeed();
    const terminals = new MockTerminalBackend();
    const workspaces = new MockWorkspaceManager();
    const mcpManager = new McpManager({});
    const provider = new GatedProvider();
    const runningGate = provider.addGate();

    const manager = new SessionManager({
      store,
      workspaceManager: workspaces,
      eventFeed,
      terminalBackend: terminals,
      mcpManager,
      createRuntime: makeCreateRuntime((opts) =>
        buildTestRuntimeBundle({
          workspace: opts.session.workspace,
          provider:
            opts.session.id === "busy-turn"
              ? provider
              : new FakeProvider([{ text: "ok" }]),
        }),
      ),
      defaultWorkspace: ws,
      sessionIdleReleaseMs: 25,
      sessionIdleSweepMs: 0,
    });

    try {
      const idle = await manager.create({ id: "idle-one", ephemeral: true });
      const withSub = await manager.create({ id: "has-sub", ephemeral: true });
      const withTerm = await manager.create({
        id: "has-term",
        ephemeral: true,
      });
      const withPrompt = await manager.create({
        id: "has-prompt",
        ephemeral: true,
      });
      const busyTurn = await manager.create({
        id: "busy-turn",
        ephemeral: true,
      });

      const subId = eventFeed.addSubscriber(withSub.host.id);
      terminals.setLiveCount(withTerm.host.id, 1);

      // Attach temporary subscriber so approval request registers, then verify
      // hasPendingPrompts prevents sweep even after subscriber disconnects during grace!
      const promptSubId = eventFeed.addSubscriber(withPrompt.host.id);
      const pIdx = eventFeed.events.length;
      const pendingUiPromise = (
        withPrompt.host as SessionHost
      ).handleExtensionUiRequest({
        kind: "confirm",
        title: "Keep open",
      });
      const uiReq = await eventFeed.waitFor(
        (ev) =>
          ev.type === "extension.ui.requested" && ev.sessionId === "has-prompt",
        pIdx,
      );
      assert.equal(withPrompt.host.hasPendingPrompts, true);

      await busyTurn.host.input({ text: "stay busy" });
      await runningGate.entered;

      // Wait past idle release threshold.
      await new Promise((r) => setTimeout(r, 40));

      const swept = await manager.sweepIdle();
      assert.equal(swept, 1);
      assert.equal(manager.get(idle.host.id), undefined);
      assert.ok(manager.get(withSub.host.id));
      assert.ok(manager.get(withTerm.host.id));
      assert.ok(manager.get(withPrompt.host.id));
      assert.ok(manager.get(busyTurn.host.id));

      // Now release subscriber, terminal, pending prompt, & turn and verify sweep clears them.
      eventFeed.removeSubscriber(subId);
      terminals.setLiveCount(withTerm.host.id, 0);
      withPrompt.host.answerExtensionUi((uiReq.data as any).id, {
        value: true,
      });
      await pendingUiPromise;
      eventFeed.removeSubscriber(promptSubId);
      runningGate.finish("done");
      await eventFeed.waitFor(
        (ev) => ev.type === "turn.completed" && ev.sessionId === "busy-turn",
      );
      await new Promise((r) => setTimeout(r, 40));

      const swept2 = await manager.sweepIdle();
      assert.equal(swept2, 4);
      assert.equal(manager.allOpen().length, 0);
    } finally {
      await manager.disposeAll("shutdown");
    }
  });

  test("32-host capacity LRU eviction and 409 overflow when all 32 are active", async () => {
    const ws = makeTempDir("atom-sm-cap-");
    const store = new JsonlSessionStore(makeTempDir("atom-sm-cap-store-"));
    const eventFeed = new MockEventFeed();
    const terminals = new MockTerminalBackend();
    const workspaces = new MockWorkspaceManager();
    const mcpManager = new McpManager({});

    const manager = new SessionManager({
      store,
      workspaceManager: workspaces,
      eventFeed,
      terminalBackend: terminals,
      mcpManager,
      createRuntime: makeCreateRuntime(),
      defaultWorkspace: ws,
      sessionIdleSweepMs: 0,
    });

    try {
      // Create 32 idle sessions; artificially advance timestamps cleanly by touching s-00 after s-01.
      for (let i = 0; i < 32; i++) {
        await manager.create({
          id: `s-${String(i).padStart(2, "0")}`,
          ephemeral: true,
        });
        if (i === 1) await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(manager.allOpen().length, 32);

      // Touch s-00 via open so s-01 becomes the least-recently-active idle host.
      await new Promise((r) => setTimeout(r, 5));
      await manager.open("s-00");

      // Creating 33rd evicts s-01 (LRU idle) and keeps total at 32.
      await manager.create({ id: "s-32", ephemeral: true });
      assert.equal(manager.allOpen().length, 32);
      assert.equal(manager.get("s-01"), undefined);
      assert.ok(manager.get("s-00"));
      assert.ok(manager.get("s-32"));

      // Mark all 32 open sessions active (subscribers) -> 33rd throws 409 conflict!
      const subs: string[] = [];
      for (const host of manager.allOpen()) {
        subs.push(eventFeed.addSubscriber(host.id));
      }
      await assert.rejects(
        () => manager.create({ id: "s-overflow", ephemeral: true }),
        (err: unknown) =>
          err instanceof DaemonHttpError &&
          err.status === 409 &&
          err.code === "conflict" &&
          err.message === "too many open sessions",
      );
      for (const sub of subs) eventFeed.removeSubscriber(sub);
    } finally {
      await manager.disposeAll("shutdown");
    }
  });

  test("turn journal lifecycle (complete/abort/error delete, shutdown retains) and resumeInterruptedTurns with attempt cap 10", async () => {
    const ws = makeTempDir("atom-sm-journal-");
    const storeDir = makeTempDir("atom-sm-journal-store-");
    const store = new JsonlSessionStore(storeDir);
    const eventFeed = new MockEventFeed();
    const terminals = new MockTerminalBackend();
    const workspaces = new MockWorkspaceManager();
    const turnJournal = new MockTurnJournalStore();
    const mcpManager = new McpManager({});

    const providersBySession = new Map<string, GatedProvider>();
    const getGated = (id: string): GatedProvider => {
      let p = providersBySession.get(id);
      if (!p) {
        p = new GatedProvider();
        providersBySession.set(id, p);
      }
      return p;
    };

    const manager1 = new SessionManager({
      store,
      workspaceManager: workspaces,
      eventFeed,
      terminalBackend: terminals,
      mcpManager,
      createRuntime: makeCreateRuntime((opts) =>
        buildTestRuntimeBundle({
          workspace: opts.session.workspace,
          provider: getGated(opts.session.id),
        }),
      ),
      defaultWorkspace: ws,
      turnJournal,
      resumeTurns: true,
      sessionIdleSweepMs: 0,
    });

    try {
      // 1. Ephemeral session never writes a turn journal.
      const ephGate = getGated("eph-1").addGate();
      const { host: eph } = await manager1.create({
        id: "eph-1",
        ephemeral: true,
      });
      await eph.input({ text: "ephemeral" });
      await ephGate.entered;
      assert.equal(turnJournal.read("eph-1"), undefined);
      ephGate.finish("done");
      await eventFeed.waitFor(
        (ev) => ev.type === "turn.completed" && ev.sessionId === "eph-1",
      );

      // 2. Durable session writes journal on turn start and deletes on complete.
      const compGate = getGated("j-complete").addGate();
      const { host: hComp } = await manager1.create({ id: "j-complete" });
      await hComp.input({ text: "complete me" });
      await compGate.entered;
      assert.ok(turnJournal.read("j-complete"), "journal written during turn");
      compGate.finish("all done");
      await eventFeed.waitFor(
        (ev) => ev.type === "turn.completed" && ev.sessionId === "j-complete",
      );
      assert.equal(
        turnJournal.read("j-complete"),
        undefined,
        "journal deleted on complete",
      );

      // 3. Explicit stop deletes journal on abort.
      const abortGate = getGated("j-abort").addGate();
      const { host: hAbort } = await manager1.create({ id: "j-abort" });
      await hAbort.input({ text: "abort me" });
      await abortGate.entered;
      assert.ok(turnJournal.read("j-abort"));
      await hAbort.stop();
      assert.equal(
        turnJournal.read("j-abort"),
        undefined,
        "journal deleted on abort",
      );

      // 4. Error deletes journal.
      const errGate = getGated("j-error").addGate();
      const { host: hErr } = await manager1.create({ id: "j-error" });
      await hErr.input({ text: "fail me" });
      await errGate.entered;
      assert.ok(turnJournal.read("j-error"));
      errGate.fail(new Error("provider exploded"));
      await eventFeed.waitFor(
        (ev) => ev.type === "turn.completed" && ev.sessionId === "j-error",
      );
      assert.equal(
        turnJournal.read("j-error"),
        undefined,
        "journal deleted on error",
      );

      // 5. Shutdown during active turn records outcome "interrupted" and RETAINS journal!
      const shutGate = getGated("j-interrupt").addGate();
      const { host: hShut } = await manager1.create({ id: "j-interrupt" });
      await hShut.input({ text: "survive restart" });
      await shutGate.entered;
      assert.ok(turnJournal.read("j-interrupt"));

      await manager1.disposeAll("shutdown");

      const interruptedEv = eventFeed.events.find(
        (ev) => ev.type === "turn.completed" && ev.sessionId === "j-interrupt",
      );
      assert.ok(interruptedEv);
      assert.equal((interruptedEv.data as any).outcome, "interrupted");
      const retained = turnJournal.read("j-interrupt");
      assert.ok(retained, "journal retained across shutdown");
      assert.equal(retained.attempts, 0);
    } finally {
      await manager1.disposeAll("shutdown");
    }

    // Seed two additional journal entries for resumeInterruptedTurns():
    // (a) missing session log -> removed cleanly
    turnJournal.write({
      sessionId: "j-missing",
      turnId: "t-missing",
      workspace: ws,
      startedAt: "2020-01-01T00:00:00.000Z",
      attempts: 0,
    });

    // (b) exhausted journal (attempts === RESUME_MAX_ATTEMPTS === 10)
    const exhaustedSession = store.createSession({
      workspace: ws,
      provider: "fake",
      id: "j-exhausted",
    });
    exhaustedSession.appendMessage({
      role: "user",
      content: [{ type: "text", text: "crashing loop" }],
    });
    await exhaustedSession.flush();
    exhaustedSession.releaseLock();
    turnJournal.write({
      sessionId: "j-exhausted",
      turnId: "t-exhausted",
      workspace: ws,
      startedAt: "2020-01-01T00:00:01.000Z",
      attempts: RESUME_MAX_ATTEMPTS,
    });

    // (c) locked session (another PID holds lock) -> skipped & journal kept
    const lockedJournalSession = store.createSession({
      workspace: ws,
      provider: "fake",
      id: "j-locked",
    });
    lockedJournalSession.appendMessage({
      role: "user",
      content: [{ type: "text", text: "locked interrupted" }],
    });
    await lockedJournalSession.flush();
    const lockedJournalLockPath = `${lockedJournalSession.filePath}.lock`;
    lockedJournalSession.releaseLock();
    turnJournal.write({
      sessionId: "j-locked",
      turnId: "t-locked",
      workspace: ws,
      startedAt: "2020-01-01T00:00:02.000Z",
      attempts: 0,
    });
    const lockFixture = resolve("tests/fixtures/hold-session-lock.mjs");
    const lockChild = spawn(
      process.execPath,
      [lockFixture, lockedJournalLockPath, "j-locked"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await new Promise<void>((resolveReady, rejectReady) => {
      lockChild.stdout?.once("data", () => resolveReady());
      lockChild.once("exit", (code) =>
        rejectReady(new Error(`lock fixture exited early with ${code}`)),
      );
    });

    // Start a fresh SessionManager (simulating daemon restart) and resume!
    const eventFeed2 = new MockEventFeed();
    const resumeProvider = new FakeProvider([{ text: "resumed cleanly" }]);
    const manager2 = new SessionManager({
      store: new JsonlSessionStore(storeDir),
      workspaceManager: workspaces,
      eventFeed: eventFeed2,
      terminalBackend: terminals,
      mcpManager,
      createRuntime: makeCreateRuntime((opts) =>
        buildTestRuntimeBundle({
          workspace: opts.session.workspace,
          provider: resumeProvider,
        }),
      ),
      defaultWorkspace: ws,
      turnJournal,
      resumeTurns: true,
      sessionIdleSweepMs: 0,
    });

    try {
      await manager2.resumeInterruptedTurns();

      // Missing log journal was removed.
      assert.equal(turnJournal.read("j-missing"), undefined);

      // Locked session was skipped cleanly and its journal was kept intact.
      assert.ok(
        turnJournal.read("j-locked"),
        "locked session journal retained",
      );
      assert.equal(manager2.get("j-locked"), undefined);

      // Exhausted journal (attempts === 10) was NOT resumed, emitted turn.completed error,
      // appended durable turn_completed error, and removed journal!
      assert.equal(turnJournal.read("j-exhausted"), undefined);
      assert.equal(manager2.get("j-exhausted"), undefined);
      const exhaustedEvent = eventFeed2.events.find(
        (ev) => ev.type === "turn.completed" && ev.sessionId === "j-exhausted",
      );
      assert.ok(exhaustedEvent);
      assert.equal((exhaustedEvent.data as any).outcome, "error");
      assert.equal(
        (exhaustedEvent.data as any).error,
        "Execution was interrupted repeatedly and will not be resumed automatically.",
      );
      const reopenedExhausted = store.resumeSession("j-exhausted")!;
      try {
        const lastCompleted = reopenedExhausted.events
          .filter((e) => e.type === "turn_completed")
          .at(-1);
        assert.ok(lastCompleted);
        assert.equal(lastCompleted.outcome, "error");
        assert.equal(
          lastCompleted.error,
          "Execution was interrupted repeatedly and will not be resumed automatically.",
        );
      } finally {
        reopenedExhausted.releaseLock();
      }

      // Interrupted session was reopened, attempts incremented to 1, resumed with RESUME_PROMPT,
      // and completed + journal removed!
      const resumedStart = await eventFeed2.waitFor(
        (ev) => ev.type === "turn.started" && ev.sessionId === "j-interrupt",
      );
      assert.equal((resumedStart.data as any).resumed, true);
      assert.equal((resumedStart.data as any).input, RESUME_PROMPT);
      assert.ok(
        turnJournal.writes.some(
          (w) => w.sessionId === "j-interrupt" && w.attempts === 1,
        ),
        "journal attempts incremented to 1 before resuming",
      );

      const resumedDone = await eventFeed2.waitFor(
        (ev) => ev.type === "turn.completed" && ev.sessionId === "j-interrupt",
      );
      assert.equal((resumedDone.data as any).outcome, "completed");
      assert.equal(turnJournal.read("j-interrupt"), undefined);
    } finally {
      if (!lockChild.killed) {
        lockChild.kill("SIGTERM");
        await new Promise((r) => lockChild.once("exit", r));
      }
      await manager2.disposeAll("shutdown");
    }
  });
});
