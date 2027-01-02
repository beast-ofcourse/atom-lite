import { after, test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const isolatedHome = makeTempDir("atom-w4-home-");
const isolatedConfig = join(isolatedHome, ".config");
const isolatedState = join(isolatedHome, ".state");
const isolatedCache = join(isolatedHome, ".cache");
const isolatedAgentDir = join(isolatedHome, ".pi-agent");

process.env.HOME = isolatedHome;
process.env.XDG_CONFIG_HOME = isolatedConfig;
process.env.XDG_STATE_HOME = isolatedState;
process.env.XDG_CACHE_HOME = isolatedCache;
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
process.env.ATOM_LITE_TELEMETRY = "0";

const { WorkspaceManager, resolveWorkspaceRoot } =
  await import("../../dist/server/workspace.js");
const { createSessionRuntime } =
  await import("../../dist/server/session-runtime.js");
const { DaemonHttpError } = await import("../../dist/server/interfaces.js");
const { trustProject, untrustProject } =
  await import("../../dist/extensions/trust.js");
const { writeUserConfig, readUserConfig } =
  await import("../../dist/config/write.js");
const { definition, lspEnabled, shutdownLsp } =
  await import("../../dist/lsp/index.js");
const { FakeProvider } = await import("../../dist/providers/fake.js");
const { InMemorySession, JsonlSessionStore } =
  await import("../../dist/sessions/store.js");
const { McpManager } = await import("../../dist/mcp/manager.js");

import type { Message, ModelRequest } from "../../dist/types.js";

after(async () => {
  await shutdownLsp().catch(() => {});
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
});

function writeSkill(root: string, name: string, description: string): void {
  const dir = join(root, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`,
    "utf8",
  );
}

function writeAgent(root: string, name: string, description: string): void {
  const dir = join(root, ".atom-lite", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${name}.md`),
    [
      "---",
      `name: ${name}`,
      `description: ${description}`,
      "mode: primary",
      "---",
      `You are ${name}.`,
    ].join("\n"),
    "utf8",
  );
}

function writePromptTemplate(
  root: string,
  name: string,
  description: string,
  body: string,
): void {
  const dir = join(root, ".atom-lite", "prompts");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${name}.md`),
    `---\ndescription: ${description}\n---\n${body}\n`,
    "utf8",
  );
}

function writeProjectConfig(
  root: string,
  config: Record<string, unknown>,
): void {
  const dir = join(root, ".atom-lite");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify(config, null, 2),
    "utf8",
  );
}

test("WorkspaceManager isolates config, warnings, trust, agents, skills, templates, and symlinks across workspaces", () => {
  const wsA = makeTempDir("atom-w4-ws-a-");
  const wsB = makeTempDir("atom-w4-ws-b-");
  const linkParent = makeTempDir("atom-w4-link-");
  const wsALink = join(linkParent, "link-a");
  symlinkSync(wsA, wsALink);

  writeProjectConfig(wsA, {
    instructions: ["DOCS_A.md"],
    // User-owned key inside project config triggers a warning for wsA only.
    defaultProvider: "forbidden-project-override",
  });
  writeProjectConfig(wsB, {
    instructions: ["DOCS_B.md"],
  });

  writeSkill(wsA, "alpha-skill", "Alpha workspace skill");
  writeSkill(wsB, "beta-skill", "Beta workspace skill");
  writeAgent(wsA, "alpha-agent", "Alpha project agent");
  writeAgent(wsB, "beta-agent", "Beta project agent");
  writePromptTemplate(wsA, "alpha-tmpl", "Alpha template", "Run alpha check");
  writePromptTemplate(wsB, "beta-tmpl", "Beta template", "Run beta check");

  const manager = new WorkspaceManager();
  const ctxA = manager.get(wsA);
  const ctxALink = manager.get(wsALink);
  const ctxB = manager.get(wsB);

  assert.equal(ctxA, ctxALink, "symlink should resolve to same cached context");
  assert.equal(ctxA.root, realpathSync(wsA));
  assert.equal(ctxB.root, realpathSync(wsB));
  assert.deepEqual(
    manager.allRoots().sort(),
    [realpathSync(wsA), realpathSync(wsB)].sort(),
  );

  const loadedA = ctxA.loadConfig();
  const loadedB = ctxB.loadConfig();
  assert.ok(loadedA.config.instructions.includes("DOCS_A.md"));
  assert.ok(!loadedA.config.instructions.includes("DOCS_B.md"));
  assert.ok(loadedB.config.instructions.includes("DOCS_B.md"));
  assert.ok(!loadedB.config.instructions.includes("DOCS_A.md"));
  assert.ok(
    loadedA.warnings.some((w) => w.includes("defaultProvider")),
    `expected warning for wsA, got: ${JSON.stringify(loadedA.warnings)}`,
  );
  assert.deepEqual(ctxA.warnings(), loadedA.warnings);
  assert.equal(loadedB.warnings.length, 0);
  assert.equal(ctxB.warnings().length, 0);

  // Skills are isolated per workspace and invalidate automatically via signature.
  assert.ok(ctxA.skills().some((s) => s.name === "alpha-skill"));
  assert.ok(!ctxA.skills().some((s) => s.name === "beta-skill"));
  assert.ok(ctxB.skills().some((s) => s.name === "beta-skill"));
  assert.ok(!ctxB.skills().some((s) => s.name === "alpha-skill"));

  const firstSkillRegA = ctxA.skillRegistry();
  assert.equal(
    ctxA.skillRegistry(),
    firstSkillRegA,
    "unchanged skills return cached registry",
  );
  writeSkill(wsA, "alpha-skill-2", "Added later");
  assert.ok(
    ctxA.skills().some((s) => s.name === "alpha-skill-2"),
    "new SKILL.md invalidates skill cache via skillCacheSignature",
  );

  // Project agents and templates are gated on trust per workspace.
  assert.equal(ctxA.trusted(), false);
  assert.equal(ctxB.trusted(), false);
  assert.equal(ctxA.agents().get("alpha-agent"), undefined);
  assert.ok(
    ctxA
      .agents()
      .untrusted()
      .some((a) => a.name === "alpha-agent"),
  );
  assert.ok(!ctxA.promptTemplates().some((t) => t.name === "alpha-tmpl"));

  // Trust wsA via symlink path to verify canonical matching as well.
  trustProject(wsALink);
  try {
    assert.equal(ctxA.trusted(), true);
    assert.equal(ctxB.trusted(), false);
    assert.equal(ctxA.agents().get("alpha-agent")?.name, "alpha-agent");
    assert.equal(ctxA.agents().get("beta-agent"), undefined);
    assert.equal(ctxB.agents().get("beta-agent"), undefined);
    assert.ok(ctxA.promptTemplates().some((t) => t.name === "alpha-tmpl"));
    assert.ok(!ctxB.promptTemplates().some((t) => t.name === "beta-tmpl"));
  } finally {
    untrustProject(wsALink);
  }

  // Targeted invalidation clears only wsA cached warnings.
  manager.invalidate(wsA);
  assert.deepEqual(ctxA.warnings(), []);
  // Reloading wsB keeps working independently.
  manager.invalidate();
  assert.ok(ctxB.skills().some((s) => s.name === "beta-skill"));
});

test("WorkspaceManager registers separate LSP roots across workspaces without resetting each other", async () => {
  const wsA = makeTempDir("atom-w4-lsp-a-");
  const wsB = makeTempDir("atom-w4-lsp-b-");
  const mockDir = makeTempDir("atom-w4-lsp-server-");
  const logFile = join(mockDir, "roots.log");
  const serverScript = join(mockDir, "mock-lsp.mjs");

  writeFileSync(
    serverScript,
    `
import { appendFileSync } from "node:fs";
let buf = Buffer.alloc(0);
let initializedRoot = "";

function send(msg) {
  const body = JSON.stringify(msg);
  process.stdout.write("Content-Length: " + Buffer.byteLength(body, "utf8") + "\\r\\n\\r\\n" + body);
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx === -1) return;
    const header = buf.slice(0, idx).toString("utf8");
    const match = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!match) return;
    const len = Number(match[1]);
    const end = idx + 4 + len;
    if (buf.length < end) return;
    const msg = JSON.parse(buf.slice(idx + 4, end).toString("utf8"));
    buf = buf.slice(end);
    if (msg.method === "initialize") {
      initializedRoot = msg.params?.rootUri ?? "";
      appendFileSync(${JSON.stringify(logFile)}, initializedRoot + "\\n");
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { definitionProvider: true } } });
    } else if (msg.method === "textDocument/definition") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: [{ uri: initializedRoot, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } }],
      });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`,
    "utf8",
  );

  writeFileSync(join(wsA, "marker.root"), "a", "utf8");
  writeFileSync(join(wsA, "fileA.w4lsp"), "const a = 1;\n", "utf8");
  writeFileSync(join(wsB, "marker.root"), "b", "utf8");
  writeFileSync(join(wsB, "fileB.w4lsp"), "const b = 2;\n", "utf8");

  const previousConfig = readUserConfig();
  writeUserConfig({
    ...previousConfig,
    lsp: {
      enabled: true,
      servers: {
        w4mock: {
          command: process.execPath,
          args: [serverScript],
          extensions: [".w4lsp"],
          rootMarkers: ["marker.root"],
        },
      },
    },
  });

  try {
    const manager = new WorkspaceManager();
    const ctxA = manager.get(wsA);
    const { config: cfgA } = ctxA.loadConfig();
    ctxA.ensureLsp(cfgA);

    const ctxB = manager.get(wsB);
    const { config: cfgB } = ctxB.loadConfig();
    ctxB.ensureLsp(cfgB);

    assert.equal(lspEnabled(), true);

    const defA = (await definition(join(wsA, "fileA.w4lsp"), 0, 0)) as Array<{
      uri: string;
    }>;
    const defB = (await definition(join(wsB, "fileB.w4lsp"), 0, 0)) as Array<{
      uri: string;
    }>;

    assert.ok(Array.isArray(defA) && defA.length === 1);
    assert.ok(Array.isArray(defB) && defB.length === 1);
    assert.ok(
      defA[0].uri.endsWith(encodeURI(realpathSync(wsA))),
      `expected wsA root uri, got ${defA[0].uri}`,
    );
    assert.ok(
      defB[0].uri.endsWith(encodeURI(realpathSync(wsB))),
      `expected wsB root uri, got ${defB[0].uri}`,
    );
    assert.notEqual(defA[0].uri, defB[0].uri);

    const logged = readFileSync(logFile, "utf8").trim().split("\n");
    assert.equal(
      logged.length,
      2,
      `expected 2 separate LSP server initializations, got ${logged.length}`,
    );
  } finally {
    await shutdownLsp();
    writeUserConfig({
      ...previousConfig,
      lsp: { enabled: false, servers: {} },
    });
  }
});

test("createSessionRuntime wires AgentRuntime, extension lifecycle/UI callbacks, appendSystemPrompt, and mode", async () => {
  const ws = makeTempDir("atom-w4-rt-");
  const extDir = makeTempDir("atom-w4-ext-");
  const extLog = join(extDir, "events.log");
  const extFile = join(extDir, "lifecycle-ext.mjs");

  writeFileSync(
    extFile,
    `
import { appendFileSync } from "node:fs";
const log = ${JSON.stringify(extLog)};
export default (api) => {
  api.registerTool({
    name: "ext_ping",
    label: "Ext Ping",
    description: "Returns pong",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: [{ type: "text", text: "pong" }] };
    },
  });
  api.on("session_start", async (ev, ctx) => {
    appendFileSync(log, "session_start:" + (ev?.reason ?? "") + "\\n");
    ctx.ui.notify("extension ready", "info");
    const chosen = await ctx.ui.select("Choose option", ["first", "second"]);
    appendFileSync(log, "selected:" + String(chosen) + "\\n");
  });
  api.on("session_end", () => {
    appendFileSync(log, "session_end\\n");
  });
};
`,
    "utf8",
  );

  const requests: ModelRequest[] = [];
  const fakeProvider = new FakeProvider([], {
    respond: (req) => {
      requests.push(req);
      return { text: "hello back" };
    },
  });

  const notices: Array<{ message: string; type?: string }> = [];
  const uiRequests: Array<{ kind: string; title: string; options?: string[] }> =
    [];
  const endedMessages: Message[] = [];

  const manager = new WorkspaceManager();
  const wsCtx = manager.get(ws);
  const store = new JsonlSessionStore(join(makeTempDir("atom-w4-sess-")));
  const session = new InMemorySession("sess-ext-1", wsCtx.root, "fake");
  const mcpManager = new McpManager({ servers: {} });

  const bundle = await createSessionRuntime({
    session,
    workspaceContext: wsCtx,
    store,
    mcpManager,
    providerOverride: fakeProvider,
    mode: "plan",
    appendSystemPrompt: "UNIQUE_APPEND_SYSTEM_PROMPT_MARKER",
    extensions: { paths: [extFile] },
    onExtensionNotice: (message, type) => {
      notices.push({ message, type });
    },
    onExtensionUiRequest: async (req) => {
      uiRequests.push({
        kind: req.kind,
        title: req.title,
        options: req.options,
      });
      return { value: "second" };
    },
    onExtensionMessageEnd: (message) => {
      endedMessages.push(message);
    },
  });

  try {
    assert.equal(bundle.mode, "plan");
    assert.equal(bundle.runtime.getMode(), "plan");
    assert.equal(bundle.providerName, "fake");
    assert.deepEqual(notices, [{ message: "extension ready", type: "info" }]);
    assert.deepEqual(uiRequests, [
      { kind: "select", title: "Choose option", options: ["first", "second"] },
    ]);

    const extLinesBeforeDispose = readFileSync(extLog, "utf8")
      .trim()
      .split("\n");
    assert.deepEqual(extLinesBeforeDispose, [
      "session_start:startup",
      "selected:second",
    ]);

    // Extension tool is visible in both currentTools and toolsSnapshot.
    assert.ok(
      bundle.currentTools().some((t) => t.definition.name === "ext_ping"),
    );
    assert.ok(
      bundle
        .toolsSnapshot()
        .entries.some((e) => e.name === "ext_ping" && e.state === "on"),
    );

    // Run a real turn and verify appended system prompt and onExtensionMessageEnd.
    const reply = await bundle.runtime.runAgentTurn(
      "ping",
      session,
      new AbortController().signal,
    );
    assert.equal(reply, "hello back");
    assert.equal(requests.length, 1);
    const systemText = requests[0].messages
      .filter((m) => m.role === "system")
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join("\n");
    assert.ok(
      systemText.includes("UNIQUE_APPEND_SYSTEM_PROMPT_MARKER"),
      "system prompt should include appendSystemPrompt content",
    );
    assert.equal(endedMessages.length, 1);
    assert.equal(endedMessages[0].role, "assistant");

    // Start a pending background job to verify dispose() cancels it cleanly.
    let jobCancelled = false;
    bundle.backgroundTasks.startJob({
      kind: "codemode",
      title: "long-running-test-job",
      run: () => new Promise<string>(() => {}),
      cancel: () => {
        jobCancelled = true;
      },
    });
    await bundle.dispose();
    // Second dispose must be idempotent.
    await bundle.dispose();
    assert.equal(
      jobCancelled,
      true,
      "dispose() must cancel active background tasks",
    );
  } finally {
    await bundle.dispose();
  }

  const extLinesAfterDispose = readFileSync(extLog, "utf8").trim().split("\n");
  assert.deepEqual(extLinesAfterDispose, [
    "session_start:startup",
    "selected:second",
    "session_end",
  ]);
});

test("createSessionRuntime respects noTools, tools allowlist, toolsSnapshot, and toolControl", async () => {
  const ws = makeTempDir("atom-w4-tools-");
  const manager = new WorkspaceManager();
  const wsCtx = manager.get(ws);
  const store = new JsonlSessionStore(join(makeTempDir("atom-w4-sess-tools-")));
  const mcpManager = new McpManager({ servers: {} });

  // 1. noTools: true suppresses every tool source.
  const noToolsBundle = await createSessionRuntime({
    session: new InMemorySession("sess-notools", wsCtx.root, "fake"),
    workspaceContext: wsCtx,
    store,
    mcpManager,
    providerOverride: new FakeProvider([{ text: "ok" }]),
    noTools: true,
  });
  try {
    assert.deepEqual(noToolsBundle.currentTools(), []);
    const snap = noToolsBundle.toolsSnapshot();
    assert.equal(snap.noTools, true);
    assert.deepEqual(snap.entries, []);
    assert.equal(snap.disabledCount, 0);
  } finally {
    await noToolsBundle.dispose();
  }

  // 2. tools allowlist restricts model-visible tools and marks others locked.
  const allowBundle = await createSessionRuntime({
    session: new InMemorySession("sess-allow", wsCtx.root, "fake"),
    workspaceContext: wsCtx,
    store,
    mcpManager,
    providerOverride: new FakeProvider([{ text: "ok" }]),
    tools: ["read", "glob"],
  });
  try {
    const names = allowBundle
      .currentTools()
      .map((t) => t.definition.name)
      .sort();
    assert.deepEqual(names, ["glob", "read"]);

    const snap = allowBundle.toolsSnapshot();
    assert.equal(snap.noTools, false);
    const readEntry = snap.entries.find((e) => e.name === "read");
    const globEntry = snap.entries.find((e) => e.name === "glob");
    const bashEntry = snap.entries.find((e) => e.name === "bash");
    assert.equal(readEntry?.state, "on");
    assert.equal(globEntry?.state, "on");
    assert.equal(bashEntry?.state, "locked");
  } finally {
    await allowBundle.dispose();
  }

  // 3. ToolControl disabling updates toolsSnapshot and runtime tools live.
  const defaultBundle = await createSessionRuntime({
    session: new InMemorySession("sess-default-tools", wsCtx.root, "fake"),
    workspaceContext: wsCtx,
    store,
    mcpManager,
    providerOverride: new FakeProvider([{ text: "ok" }]),
  });
  try {
    assert.ok(
      defaultBundle.currentTools().some((t) => t.definition.name === "glob"),
    );
    const res = defaultBundle.toolControl.setEnabled("glob", false);
    assert.equal(res.ok, true);
    assert.equal(defaultBundle.toolsSnapshot().disabledCount, 1);
    assert.ok(
      !defaultBundle.currentTools().some((t) => t.definition.name === "glob"),
    );
    assert.ok(
      !defaultBundle.runtime
        .getTools()
        .some((t) => t.definition.name === "glob"),
    );
  } finally {
    await defaultBundle.dispose();
  }
});

test("createSessionRuntime supports variant clamping, switchModel, setAgent, and setWorkspace", async () => {
  const wsA = makeTempDir("atom-w4-switch-a-");
  const wsB = makeTempDir("atom-w4-switch-b-");
  writeAgent(wsA, "ws-only-agent", "Agent only in workspace A");
  trustProject(wsA);

  const manager = new WorkspaceManager();
  const ctxA = manager.get(wsA);
  const store = new JsonlSessionStore(
    join(makeTempDir("atom-w4-sess-switch-")),
  );
  const mcpManager = new McpManager({ servers: {} });

  // Reasoning model ("o3") keeps valid variant "high"; bogus variant clamps to "default".
  const reasoningBundle = await createSessionRuntime({
    session: new InMemorySession("sess-o3", ctxA.root, "fake"),
    workspaceContext: ctxA,
    store,
    mcpManager,
    providerOverride: new FakeProvider([{ text: "ok" }]),
    model: "o3",
    variant: "high",
  });
  try {
    assert.equal(reasoningBundle.model, "o3");
    assert.equal(reasoningBundle.variant, "high");
    assert.equal(reasoningBundle.runtime.getVariant(), "high");
  } finally {
    await reasoningBundle.dispose();
  }

  const clampedBundle = await createSessionRuntime({
    session: new InMemorySession("sess-clamp", ctxA.root, "fake"),
    workspaceContext: ctxA,
    store,
    mcpManager,
    providerOverride: new FakeProvider([{ text: "ok" }]),
    model: "o3",
    variant: "totally-invalid-variant",
  });
  try {
    assert.equal(clampedBundle.variant, "default");
  } finally {
    await clampedBundle.dispose();
  }

  // Test switchModel, setAgent, setWorkspace on one live bundle.
  const session = new InMemorySession("sess-mutate", ctxA.root, "fake");
  const bundle = await createSessionRuntime({
    session,
    workspaceContext: ctxA,
    store,
    mcpManager,
    providerOverride: new FakeProvider([{ text: "ok" }]),
    model: "fake-plain",
    variant: "high", // clamped to "default" because fake-plain has no variants
  });

  try {
    assert.equal(bundle.variant, "default");
    assert.ok(bundle.models().length > 0);

    // Switch model within override provider.
    const switchedOverride = await bundle.switchModel("fake", "o3");
    assert.equal(switchedOverride.provider, "fake");
    assert.equal(switchedOverride.model, "o3");
    assert.equal(bundle.providerName, "fake");
    assert.equal(bundle.model, "o3");
    assert.ok(
      session.events.some(
        (ev) =>
          ev.type === "model_switched" &&
          ev.provider === "fake" &&
          ev.model === "o3",
      ),
    );

    // Switch to keyless preset provider ("kilo").
    const switchedKilo = await bundle.switchModel("kilo", "kilo-auto/free");
    assert.equal(switchedKilo.provider, "kilo");
    assert.equal(switchedKilo.model, "kilo-auto/free");
    assert.equal(bundle.providerName, "kilo");
    assert.equal(bundle.model, "kilo-auto/free");

    // Switching to an unknown provider throws DaemonHttpError(400) without mutating live state.
    await assert.rejects(
      () => bundle.switchModel("nonexistent-provider-xyz", "model-x"),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.status === 400 &&
        err.code === "invalid_request",
    );
    assert.equal(bundle.providerName, "kilo");

    // setAgent: bundled primary agent, trusted project agent, clear, and error cases.
    const archRes = await bundle.setAgent("architect");
    assert.equal(archRes.agent, "architect");
    assert.equal(bundle.agent, "architect");
    assert.ok(archRes.agents.some((a) => a.name === "architect"));

    const projRes = await bundle.setAgent("ws-only-agent");
    assert.equal(projRes.agent, "ws-only-agent");
    assert.equal(bundle.agent, "ws-only-agent");

    await assert.rejects(
      () => bundle.setAgent("explore"),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.status === 400 &&
        err.code === "invalid_request",
    );
    await assert.rejects(
      () => bundle.setAgent("does-not-exist"),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.status === 400 &&
        err.code === "invalid_request",
    );

    // refreshTools and refreshModels work cleanly on the bundle.
    bundle.refreshTools();
    const refreshedModels = await bundle.refreshModels();
    assert.ok(Array.isArray(refreshedModels) && refreshedModels.length > 0);

    // setWorkspace updates session.workspace, resets approval trust, and clears workspace-local persona.
    bundle.approvals.trustSession();
    assert.equal(bundle.approvals.isTrusted(), true);

    bundle.setWorkspace(wsB);
    assert.equal(session.workspace, resolveWorkspaceRoot(wsB));
    assert.equal(bundle.approvals.isTrusted(), false);
    assert.equal(
      bundle.agent,
      null,
      "workspace-specific agent should clear when switching to workspace without it",
    );

    // Clearing agent explicitly with null stays null.
    const cleared = await bundle.setAgent(null);
    assert.equal(cleared.agent, null);
  } finally {
    await bundle.dispose();
    untrustProject(wsA);
  }
});

test("createSessionRuntime throws DaemonHttpError(400) when provider is unknown or missing API key", async () => {
  const ws = makeTempDir("atom-w4-err-");
  const manager = new WorkspaceManager();
  const wsCtx = manager.get(ws);
  const store = new JsonlSessionStore(join(makeTempDir("atom-w4-sess-err-")));
  const mcpManager = new McpManager({ servers: {} });

  const prevOpenAiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    await assert.rejects(
      () =>
        createSessionRuntime({
          session: new InMemorySession("sess-nokey", wsCtx.root, "openai"),
          workspaceContext: wsCtx,
          store,
          mcpManager,
          provider: "openai",
        }),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.status === 400 &&
        err.code === "invalid_request" &&
        err.action === "connect_provider",
    );

    await assert.rejects(
      () =>
        createSessionRuntime({
          session: new InMemorySession("sess-unknown", wsCtx.root, "bogus"),
          workspaceContext: wsCtx,
          store,
          mcpManager,
          provider: "totally-unknown-provider",
        }),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.status === 400 &&
        err.code === "invalid_request",
    );
  } finally {
    if (prevOpenAiKey !== undefined) process.env.OPENAI_API_KEY = prevOpenAiKey;
  }
});
