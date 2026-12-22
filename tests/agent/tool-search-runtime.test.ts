// tool_search runtime: activation of deferred/codemode tools through the agent loop,
// exposure filtering, ranking, constant definition, cache diagnostics, and resume.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { ExtensionLoader } from "../../dist/extensions/loader.js";
import { resolveModelTools } from "../../dist/extensions/tool-adapter.js";
import { FakeProvider, type FakeResponse } from "../../dist/providers/fake.js";
import {
  InMemorySession,
  JsonlSessionStore,
} from "../../dist/sessions/store.js";
import {
  TOOL_SEARCH_DESCRIPTION,
  toolSearchTool,
} from "../../dist/tools/tool-search.js";
import type { Tool, ToolCall, ToolResult } from "../../dist/tools/types.js";
import type { ModelRequest } from "../../dist/types.js";
import type { UsageRecord } from "../../dist/usage/ledger.js";

type TestTool = Tool & { runs: number };

function makeTool(
  name: string,
  options: {
    exposure?: Tool["exposure"];
    description?: string;
    parameters?: Record<string, unknown>;
    mcpServer?: Tool["mcpServer"];
    body?: string;
  } = {},
): TestTool {
  const tool: TestTool = {
    definition: {
      name,
      description: options.description ?? `${name} description`,
      parameters: options.parameters ?? { type: "object", properties: {} },
    },
    ...(options.exposure ? { exposure: options.exposure } : {}),
    ...(options.mcpServer ? { mcpServer: options.mcpServer } : {}),
    runs: 0,
    async execute(call: ToolCall): Promise<ToolResult> {
      tool.runs += 1;
      return {
        toolCallId: call.id,
        name,
        content: options.body ?? `ran:${name}`,
      };
    },
  };
  return tool;
}

function capturingProvider(
  captured: string[][],
  responses: FakeResponse[],
): FakeProvider {
  return new FakeProvider(responses, {
    respond: (request: ModelRequest) => {
      captured.push((request.tools ?? []).map((tool) => tool.name));
      return undefined;
    },
  });
}

function tempWorkspace(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("direct mode: tool_search loads a deferred tool for the next call", async () => {
  const workspace = tempWorkspace("tool-search-runtime-");
  try {
    const deferred = makeTool("deferred_tool", {
      exposure: "deferred",
      description: "Read a deferred thread.\nLonger detail.",
    });
    const captured: string[][] = [];
    const provider = capturingProvider(captured, [
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "deferred" },
          },
        ],
      },
      { toolCalls: [{ id: "d1", name: "deferred_tool", arguments: {} }] },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [deferred, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    const session = new InMemorySession("tool-search-session", workspace);

    const answer = await runtime.runAgentTurn(
      "find the deferred tool",
      session,
      new AbortController().signal,
    );
    assert.equal(answer, "done");

    assert.ok(!captured[0]!.includes("deferred_tool"));
    assert.ok(captured[0]!.includes("tool_search"));
    assert.ok(captured[1]!.includes("deferred_tool"));
    assert.ok(captured[2]!.includes("deferred_tool"));

    const searchResult = session.messages.find(
      (message) => message.role === "tool" && message.toolCallId === "s1",
    );
    assert.notEqual(searchResult?.isError, true);
    assert.match(
      searchResult?.content ?? "",
      /Loaded 1 tool\(s\)\. They are available from your next call:/,
    );
    assert.match(
      searchResult?.content ?? "",
      /- deferred_tool: Read a deferred thread\./,
    );
    assert.ok(!(searchResult?.content ?? "").includes("Longer detail."));

    const loadedEvents = session
      .getEntries()
      .filter((entry) => entry.type === "tool_loaded");
    assert.equal(loadedEvents.length, 1);
    const event = loadedEvents[0]!;
    assert.deepEqual(event.names, ["deferred_tool"]);
    assert.equal(event.sessionId, "tool-search-session");
    assert.equal(typeof event.id, "string");
    assert.ok((event.id as string).length > 0);
    assert.equal(typeof event.parentId, "string");
    assert.equal(typeof event.seq, "number");
    assert.deepEqual(
      session.messages.map((message) => message.role),
      ["user", "assistant", "tool", "assistant", "tool", "assistant"],
    );
    assert.equal(deferred.runs, 1);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("hidden tools are never declared or returned by tool_search", async () => {
  const workspace = tempWorkspace("tool-search-hidden-");
  try {
    const hidden = makeTool("hidden_tool", {
      exposure: "hidden",
      description: "Secret hidden capability",
    });
    const deferred = makeTool("deferred_tool", {
      exposure: "deferred",
      description: "Secret deferred capability",
    });
    const captured: string[][] = [];
    const provider = capturingProvider(captured, [
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "secret" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "s2",
            name: "tool_search",
            arguments: { query: "hidden" },
          },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [hidden, deferred, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    const session = new InMemorySession("hidden-session", workspace);

    await runtime.runAgentTurn(
      "find tools",
      session,
      new AbortController().signal,
    );

    for (const tools of captured) {
      assert.ok(!tools.includes("hidden_tool"), tools.join(","));
    }
    const searchResults = session.messages.filter(
      (message) => message.role === "tool" && message.name === "tool_search",
    );
    assert.equal(searchResults.length, 2);
    assert.match(searchResults[0]!.content, /- deferred_tool:/);
    assert.ok(!searchResults[0]!.content.includes("hidden_tool"));
    assert.equal(searchResults[1]!.content, "No matching tools found.");
    assert.equal(runtime.getLoadedTools().has("hidden_tool"), false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("directly declared tools are excluded from tool_search results", async () => {
  const workspace = tempWorkspace("tool-search-direct-");
  try {
    const visible = makeTool("visible_widget", {
      exposure: "direct",
      description: "Visible widget for searching",
    });
    const deferred = makeTool("deferred_capability", {
      exposure: "deferred",
      description: "Deferred capability",
    });
    const captured: string[][] = [];
    const provider = capturingProvider(captured, [
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "visible_widget" },
          },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [visible, deferred, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    assert.deepEqual(runtime.searchAndActivateTools("visible_widget", 8), {
      loaded: [],
      skipped: [],
    });

    const session = new InMemorySession("direct-session", workspace);
    await runtime.runAgentTurn(
      "search visible",
      session,
      new AbortController().signal,
    );
    assert.ok(captured[0]!.includes("visible_widget"));
    const searchResult = session.messages.find(
      (message) => message.role === "tool" && message.toolCallId === "s1",
    );
    assert.equal(searchResult?.content, "No matching tools found.");
    assert.equal(runtime.getLoadedTools().size, 0);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("exact-name query ranks the exact local name first among deferred tools", () => {
  const workspace = tempWorkspace("tool-search-exact-");
  try {
    const exact = makeTool("mcp__app__thread_read", {
      exposure: "deferred",
      description: "Read one thread",
    });
    const other = makeTool("mcp__app__thread_read_all", {
      exposure: "deferred",
      description: "Read thread thread read all",
    });
    const runtime = new AgentRuntime({
      provider: new FakeProvider([{ text: "done" }]),
      workspace,
      tools: [other, exact, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    const outcome = runtime.searchAndActivateTools("thread_read", 1);
    assert.deepEqual(
      outcome.loaded.map((tool) => tool.name),
      ["mcp__app__thread_read"],
    );
    assert.equal(runtime.getLoadedTools().has("mcp__app__thread_read"), true);
    assert.equal(
      runtime.getLoadedTools().has("mcp__app__thread_read_all"),
      false,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a codemode tool activated by tool_search becomes directly callable next turn in direct mode", async () => {
  const workspace = tempWorkspace("tool-search-codemode-");
  try {
    const codemodeTool = makeTool("codemode_tool", {
      exposure: "codemode",
      description: "Run a Code Mode capability",
    });
    const captured: string[][] = [];
    const provider = capturingProvider(captured, [
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "codemode" },
          },
        ],
      },
      { toolCalls: [{ id: "c1", name: "codemode_tool", arguments: {} }] },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [codemodeTool, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    const session = new InMemorySession("codemode-session", workspace);

    await runtime.runAgentTurn(
      "load and run",
      session,
      new AbortController().signal,
    );

    assert.ok(!captured[0]!.includes("codemode_tool"));
    assert.ok(captured[1]!.includes("codemode_tool"));
    const result = session.messages.find(
      (message) => message.role === "tool" && message.toolCallId === "c1",
    );
    assert.notEqual(result?.isError, true);
    assert.match(result?.content ?? "", /ran:codemode_tool/);
    assert.equal(codemodeTool.runs, 1);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("model-only tools are absent from the Code Mode script tools object", async () => {
  const workspace = tempWorkspace("tool-search-model-only-");
  try {
    const modelOnly = makeTool("model_only_tool", {
      exposure: "model-only",
      description: "Model only capability",
    });
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "e1",
            name: "execute",
            arguments: { code: "return await tools.model_only_tool({});" },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: "e2",
            name: "execute",
            arguments: { code: "return await tools.tool_search({});" },
          },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [modelOnly, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    const executeTool = runtime
      .getTools()
      .find((tool) => tool.definition.name === "execute")!;
    assert.ok(!executeTool.definition.description.includes("model_only_tool"));
    assert.ok(!executeTool.definition.description.includes("tool_search"));

    const session = new InMemorySession("model-only-session", workspace);
    await runtime.runAgentTurn(
      "run model only",
      session,
      new AbortController().signal,
    );

    const results = session.messages.filter(
      (message) => message.role === "tool" && message.name === "execute",
    );
    assert.equal(results.length, 2);
    for (const result of results) {
      assert.equal(result.isError, true);
      assert.match(result.content, /Unknown tool/);
    }
    assert.match(results[0]!.content, /model_only_tool/);
    assert.match(results[1]!.content, /tool_search/);
    assert.equal(modelOnly.runs, 0);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("tool_search definition is constant as MCP-like deferred tools come and go", () => {
  const workspace = tempWorkspace("tool-search-constant-");
  try {
    const runtime = new AgentRuntime({
      provider: new FakeProvider([{ text: "done" }]),
      workspace,
      tools: [toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    const before = JSON.stringify(toolSearchTool.definition);

    const billingGet = makeTool("mcp__billing__invoice_get", {
      exposure: "deferred",
      description: "Get an invoice",
      mcpServer: { name: "billing", description: "Billing operations" },
    });
    const billingList = makeTool("mcp__billing__invoice_list", {
      exposure: "deferred",
      description: "List invoices",
      mcpServer: { name: "billing", description: "Billing operations" },
    });
    runtime.setTools([toolSearchTool, billingGet, billingList]);
    const afterAdd = runtime
      .getTools()
      .find((tool) => tool.definition.name === "tool_search")!.definition;
    assert.equal(JSON.stringify(afterAdd), before);
    assert.equal(afterAdd.description, TOOL_SEARCH_DESCRIPTION);
    assert.ok(!afterAdd.description.includes("mcp__billing__invoice_get"));

    runtime.setTools([toolSearchTool]);
    const afterRemove = runtime
      .getTools()
      .find((tool) => tool.definition.name === "tool_search")!.definition;
    assert.equal(JSON.stringify(afterRemove), before);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("search text includes namespace description, parameter names, and parameter descriptions", () => {
  const workspace = tempWorkspace("tool-search-text-");
  try {
    const buildRuntime = (tools: Tool[]) =>
      new AgentRuntime({
        provider: new FakeProvider([{ text: "done" }]),
        workspace,
        tools,
        codeMode: { mode: "direct" },
        backgroundTasks: null,
      });

    const billing = makeTool("mcp__billing__get_record", {
      exposure: "deferred",
      description: "Fetch a record",
      parameters: {
        type: "object",
        properties: {
          invoice_id: { type: "string", description: "Invoice identifier" },
        },
      },
      mcpServer: { name: "billing", description: "Invoices and payments" },
    });
    const other = makeTool("mcp__other__get_record", {
      exposure: "deferred",
      description: "Fetch a record",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Identifier" } },
      },
    });

    const byNamespaceDescription = buildRuntime([
      other,
      billing,
      toolSearchTool,
    ]).searchAndActivateTools("payments", 1);
    assert.deepEqual(
      byNamespaceDescription.loaded.map((tool) => tool.name),
      ["mcp__billing__get_record"],
    );

    const byParameterName = buildRuntime([
      other,
      billing,
      toolSearchTool,
    ]).searchAndActivateTools("invoice_id", 1);
    assert.deepEqual(
      byParameterName.loaded.map((tool) => tool.name),
      ["mcp__billing__get_record"],
    );

    const byParameterDescription = buildRuntime([
      other,
      billing,
      toolSearchTool,
    ]).searchAndActivateTools("invoice identifier", 1);
    assert.deepEqual(
      byParameterDescription.loaded.map((tool) => tool.name),
      ["mcp__billing__get_record"],
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a tool with an invalid provider parameter name is skipped with a warning and does not consume the limit", async () => {
  const workspace = tempWorkspace("tool-search-invalid-param-");
  try {
    const invalid = makeTool("invalid_tool", {
      exposure: "deferred",
      description: "Invalid parameters tool",
      parameters: {
        type: "object",
        properties: {
          "bad name": { type: "string", description: "Bad parameter" },
        },
      },
    });
    const valid = makeTool("valid_tool", {
      exposure: "deferred",
      description: "Valid parameters tool",
    });
    const captured: string[][] = [];
    const provider = capturingProvider(captured, [
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "invalid_tool", limit: 1 },
          },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [invalid, valid, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    const session = new InMemorySession("invalid-param-session", workspace);

    await runtime.runAgentTurn(
      "find invalid",
      session,
      new AbortController().signal,
    );

    const searchResult = session.messages.find(
      (message) => message.role === "tool" && message.toolCallId === "s1",
    );
    assert.equal(
      searchResult?.content,
      [
        "Loaded 1 tool(s). They are available from your next call:",
        "- valid_tool: Valid parameters tool",
        'Warning: skipped invalid_tool: parameter "bad name" is not a valid provider parameter name.',
      ].join("\n"),
    );
    assert.ok(captured[1]!.includes("valid_tool"));
    assert.ok(!captured[1]!.includes("invalid_tool"));
    assert.equal(runtime.getLoadedTools().has("invalid_tool"), false);
    assert.equal(runtime.getLoadedTools().has("valid_tool"), true);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("repeating the same search over the same catalog returns the same result", () => {
  const workspace = tempWorkspace("tool-search-deterministic-");
  try {
    const tools = [
      makeTool("alpha_tool", {
        exposure: "deferred",
        description: "Alpha capability",
      }),
      makeTool("beta_tool", {
        exposure: "deferred",
        description: "Beta capability",
      }),
      makeTool("gamma_tool", {
        exposure: "codemode",
        description: "Gamma capability",
      }),
      toolSearchTool,
    ];
    const first = new AgentRuntime({
      provider: new FakeProvider([{ text: "done" }]),
      workspace,
      tools,
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    }).searchAndActivateTools("capability", 2);
    const second = new AgentRuntime({
      provider: new FakeProvider([{ text: "done" }]),
      workspace,
      tools,
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    }).searchAndActivateTools("capability", 2);
    assert.deepEqual(second, first);
    assert.equal(first.loaded.length, 2);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the request after activation attributes a tools-changed cache miss to tool_search", async () => {
  const workspace = tempWorkspace("tool-search-cache-");
  try {
    const deferred = makeTool("deferred_tool", {
      exposure: "deferred",
      description: "Deferred capability",
    });
    const records: UsageRecord[] = [];
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "deferred" },
          },
        ],
        usage: { input: 0, cacheRead: 0, cacheWrite: 100, output: 5 },
      },
      {
        text: "done",
        usage: { input: 0, cacheRead: 0, cacheWrite: 100, output: 5 },
      },
    ]);
    const runtime = new AgentRuntime({
      provider,
      model: "tool-search-model",
      workspace,
      tools: [deferred, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
      usageLedger: { record: (record) => records.push(record) },
    });
    const session = new InMemorySession("cache-session", workspace);

    await runtime.runAgentTurn(
      "find and use",
      session,
      new AbortController().signal,
    );

    assert.equal(records.length, 2);
    assert.deepEqual(records[0]!.cacheMiss, { reason: "first-request" });
    assert.deepEqual(records[1]!.cacheMiss, {
      reason: "tools-changed",
      detail: "tool_search",
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("generate attributes a pending tool_search activation to tools-changed", async () => {
  const workspace = tempWorkspace("tool-search-generate-cache-");
  try {
    const deferred = makeTool("deferred_tool", {
      exposure: "deferred",
      description: "Deferred capability",
    });
    const captured: string[][] = [];
    const records: UsageRecord[] = [];
    const provider = new FakeProvider([], {
      respond: (request) => {
        captured.push((request.tools ?? []).map((tool) => tool.name));
        return {
          text: "answer",
          usage: { input: 0, cacheRead: 0, cacheWrite: 50, output: 2 },
        };
      },
    });
    const runtime = new AgentRuntime({
      provider,
      model: "tool-search-model",
      workspace,
      tools: [deferred, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
      usageLedger: { record: (record) => records.push(record) },
    });
    const session = new InMemorySession("generate-cache-session", workspace);

    await runtime.runAgentTurn("one", session, new AbortController().signal);
    assert.deepEqual(captured[0]!.includes("deferred_tool"), false);
    runtime.activateTools(["deferred_tool"]);
    await runtime.generate("two", session, new AbortController().signal, {
      tools: runtime.getTools(),
    });

    assert.ok(captured[1]!.includes("deferred_tool"));
    assert.equal(records.length, 2);
    assert.deepEqual(records[1]!.cacheMiss, {
      reason: "tools-changed",
      detail: "tool_search",
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("loaded tools survive a durable session resume without a new search", async () => {
  const root = mkdtempSync(join(tmpdir(), "tool-search-resume-"));
  const workspace = join(root, "workspace");
  const sessionsDir = join(root, "sessions");
  mkdirSync(workspace, { recursive: true });
  try {
    const store = new JsonlSessionStore(sessionsDir);
    const session = store.create({
      workspace,
      provider: "fake",
      id: "durable-tools",
    });
    const deferred = makeTool("deferred_tool", {
      exposure: "deferred",
      description: "Deferred capability",
    });
    const captured: string[][] = [];
    const provider = capturingProvider(captured, [
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "deferred" },
          },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [deferred, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });

    await runtime.runAgentTurn(
      "load it",
      session,
      new AbortController().signal,
    );
    await session.flush();
    assert.ok(!captured[0]!.includes("deferred_tool"));
    assert.ok(captured[1]!.includes("deferred_tool"));
    session.releaseLock?.();

    const resumed = store.resume("durable-tools");
    assert.ok(resumed, "durable session resumed");
    const resumedCapture: string[][] = [];
    const resumedProvider = capturingProvider(resumedCapture, [
      { text: "continued" },
    ]);
    const freshRuntime = new AgentRuntime({
      provider: resumedProvider,
      workspace,
      tools: [deferred, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    const answer = await freshRuntime.runAgentTurn(
      "continue",
      resumed,
      new AbortController().signal,
    );
    assert.equal(answer, "continued");
    assert.ok(
      resumedCapture[0]!.includes("deferred_tool"),
      resumedCapture[0]!.join(","),
    );
    resumed.releaseLock?.();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tree navigation before the tool_loaded event removes the tool from the next request", async () => {
  const workspace = tempWorkspace("tool-search-tree-");
  try {
    const deferred = makeTool("deferred_tool", {
      exposure: "deferred",
      description: "Deferred capability",
    });
    const captured: string[][] = [];
    const provider = capturingProvider(captured, [
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "deferred" },
          },
        ],
      },
      { text: "loaded" },
      { text: "before activation" },
      { text: "back on branch" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [deferred, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    const session = new InMemorySession("tree-session", workspace);

    await runtime.runAgentTurn(
      "load it",
      session,
      new AbortController().signal,
    );
    const activationLeafId = session.getLeafId()!;
    const entries = session.getEntries();
    const loadedIndex = entries.findIndex(
      (entry) => entry.type === "tool_loaded",
    );
    assert.ok(loadedIndex > 0);
    const beforeActivationId = entries[loadedIndex - 1]!.id as string;
    const requestAfterActivation = captured.length;
    assert.ok(captured[requestAfterActivation - 1]!.includes("deferred_tool"));

    session.setLeafId(beforeActivationId);
    runtime.restoreSessionState(session);
    assert.equal(runtime.getLoadedTools().has("deferred_tool"), false);
    await runtime.runAgentTurn("before", session, new AbortController().signal);
    assert.ok(!captured[requestAfterActivation]!.includes("deferred_tool"));

    session.setLeafId(activationLeafId);
    runtime.restoreSessionState(session);
    assert.equal(runtime.getLoadedTools().has("deferred_tool"), true);
    await runtime.runAgentTurn("back", session, new AbortController().signal);
    assert.ok(captured[requestAfterActivation + 1]!.includes("deferred_tool"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a stop-word-only query does not activate any tool", async () => {
  const workspace = tempWorkspace("tool-search-stopwords-");
  try {
    const deferred = makeTool("deferred_tool", {
      exposure: "deferred",
      description: "Deferred capability",
    });
    const captured: string[][] = [];
    const provider = capturingProvider(captured, [
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "the of and" },
          },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [deferred, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    const session = new InMemorySession("stopword-session", workspace);
    await runtime.runAgentTurn("go", session, new AbortController().signal);

    const searchResult = session.messages.find(
      (message) => message.role === "tool" && message.name === "tool_search",
    );
    assert.equal(searchResult?.content, "No matching tools found.");
    assert.equal(
      session.getEntries().filter((entry) => entry.type === "tool_loaded")
        .length,
      0,
    );
    assert.ok(!captured[1]!.includes("deferred_tool"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

for (const mode of ["direct", "hybrid", "execute"] as const) {
  test(`tool_search is declared and loads a deferred tool in ${mode} mode`, async () => {
    const workspace = tempWorkspace("tool-search-surface-");
    try {
      const deferred = makeTool("deferred_tool", {
        exposure: "deferred",
        description: "Deferred capability",
      });
      const captured: string[][] = [];
      const provider = capturingProvider(captured, [
        {
          toolCalls: [
            {
              id: "s1",
              name: "tool_search",
              arguments: { query: "deferred" },
            },
          ],
        },
        { text: "done" },
      ]);
      const runtime = new AgentRuntime({
        provider,
        workspace,
        tools: [deferred, toolSearchTool],
        codeMode: { mode },
        backgroundTasks: null,
      });
      const session = new InMemorySession(`surface-${mode}`, workspace);
      await runtime.runAgentTurn(
        "find it",
        session,
        new AbortController().signal,
      );
      assert.ok(captured[0]!.includes("tool_search"), captured[0]!.join(","));
      assert.ok(!captured[0]!.includes("deferred_tool"));
      assert.ok(captured[1]!.includes("deferred_tool"), captured[1]!.join(","));
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
}

test("a deferred tool marked inactive by setActiveTools is excluded from tool_search", async () => {
  const dir = tempWorkspace("tool-search-inactive-");
  try {
    writeFileSync(
      join(dir, "inactive.js"),
      [
        "export default (api) => {",
        '  api.registerTool({ name: "active_deferred", label: "a", description: "Active deferred", exposure: "deferred", execute: async () => "active" });',
        '  api.registerTool({ name: "offline_worker", label: "b", description: "Offline worker", exposure: "deferred", execute: async () => "offline" });',
        '  api.setActiveTools(["active_deferred"]);',
        "};",
        "",
      ].join("\n"),
    );
    const loader = new ExtensionLoader({
      userDir: dir,
      agentDir: join(dir, "agent"),
    });
    await loader.loadAll();
    const modelTools = resolveModelTools({
      builtInTools: [],
      loader,
      useTools: true,
    });
    const names = modelTools.map((tool) => tool.definition.name);
    assert.deepEqual(names, ["active_deferred"]);

    const captured: string[][] = [];
    const provider = capturingProvider(captured, [
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "offline_worker" },
          },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [...modelTools, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    const session = new InMemorySession("inactive-session", dir);
    await runtime.runAgentTurn(
      "find inactive",
      session,
      new AbortController().signal,
    );
    const searchResult = session.messages.find(
      (message) => message.role === "tool" && message.name === "tool_search",
    );
    assert.equal(searchResult?.content, "No matching tools found.");
    assert.ok(!runtime.getLoadedTools().has("offline_worker"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool_search cache detail survives a retryable provider error", async () => {
  const workspace = tempWorkspace("tool-search-retry-");
  try {
    const deferred = makeTool("deferred_tool", {
      exposure: "deferred",
      description: "Deferred capability",
    });
    const records: UsageRecord[] = [];
    const ledger = { record: (record: UsageRecord) => records.push(record) };
    const usage = {
      input: 10,
      output: 1,
      total: 11,
      cacheRead: 0,
    };
    class RetryProvider extends FakeProvider {
      calls = 0;
      override async generate(request: ModelRequest) {
        this.calls += 1;
        if (this.calls === 2) throw new Error("ECONNRESET");
        return super.generate(request);
      }
    }
    const provider = new RetryProvider([
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "deferred" },
          },
        ],
        usage,
      },
      { text: "done", usage },
    ]);
    const runtime = new AgentRuntime({
      provider,
      model: "retry-model",
      workspace,
      tools: [deferred, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
      usageLedger: ledger,
    });
    const session = new InMemorySession("retry-session", workspace);
    const answer = await runtime.runAgentTurn(
      "go",
      session,
      new AbortController().signal,
    );
    assert.equal(answer, "done");
    assert.equal(provider.calls, 3);
    assert.equal(records.length, 2);
    assert.deepEqual(records[1]!.cacheMiss, {
      reason: "tools-changed",
      detail: "tool_search",
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("undo truncation before tool_loaded removes the loaded tool from the next request", async () => {
  const workspace = tempWorkspace("tool-search-undo-");
  try {
    const deferred = makeTool("deferred_tool", {
      exposure: "deferred",
      description: "Deferred capability",
    });
    const captured: string[][] = [];
    const provider = capturingProvider(captured, [
      {
        toolCalls: [
          {
            id: "s1",
            name: "tool_search",
            arguments: { query: "deferred" },
          },
        ],
      },
      { text: "loaded" },
      { text: "after undo" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [deferred, toolSearchTool],
      codeMode: { mode: "direct" },
      backgroundTasks: null,
    });
    const session = new InMemorySession("undo-session", workspace);
    await runtime.runAgentTurn(
      "load it",
      session,
      new AbortController().signal,
    );
    assert.equal(runtime.getLoadedTools().has("deferred_tool"), true);
    await session.truncateToMessageCount(1);
    runtime.restoreSessionState(session);
    assert.equal(runtime.getLoadedTools().has("deferred_tool"), false);
    await runtime.runAgentTurn(
      "after undo",
      session,
      new AbortController().signal,
    );
    assert.ok(!captured[captured.length - 1]!.includes("deferred_tool"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
