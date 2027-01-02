import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  ToolCatalog,
  type ExtensionDispatchFn,
  type ToolCatalogOptions,
} from "../../dist/agent/tool-catalog.js";
import { LockManager } from "../../dist/runtime/locks.js";
import { bashOnlyBlockMessage } from "../../dist/runtime/modes.js";
import { toolDisabledMessage } from "../../dist/tools/user-disabled.js";
import type { AgentEvent, SessionEventLike } from "../../dist/agent/types.js";
import type { AtomEvent } from "../../dist/extensions/types.js";
import type { ToolVia } from "../../dist/telemetry/events.js";
import type {
  Tool,
  ToolCall,
  ToolContext,
  ToolResult,
} from "../../dist/tools/types.js";

type TestTool = Tool & {
  runs: number;
  seenArgs: Array<Record<string, unknown>>;
};

function makeTool(
  name: string,
  options: {
    description?: string;
    parameters?: Record<string, unknown>;
    exposure?: Tool["exposure"];
    mcpServer?: Tool["mcpServer"];
    annotations?: Record<string, unknown>;
    execute?: (call: ToolCall, ctx: ToolContext) => Promise<ToolResult>;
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
    ...(options.annotations ? { annotations: options.annotations } : {}),
    runs: 0,
    seenArgs: [],
    async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
      tool.runs += 1;
      tool.seenArgs.push({ ...call.arguments });
      if (options.execute) return options.execute(call, ctx);
      return {
        toolCallId: call.id,
        name: call.name,
        content: `ran:${call.name}`,
      };
    },
  };
  return tool;
}

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspace: process.cwd(),
    signal: new AbortController().signal,
    ...overrides,
  };
}

function createCatalog(overrides: Partial<ToolCatalogOptions> = {}): {
  catalog: ToolCatalog;
  events: AgentEvent[];
  overheads: number[];
  suffixes: Array<string | null>;
  telemetry: Array<{
    name: string;
    isError: boolean | undefined;
    durationMs: number;
    via: ToolVia;
  }>;
  appendedEvents: Array<Record<string, unknown>>;
} {
  const events: AgentEvent[] = [];
  const overheads: number[] = [];
  const suffixes: Array<string | null> = [];
  const telemetry: Array<{
    name: string;
    isError: boolean | undefined;
    durationMs: number;
    via: ToolVia;
  }> = [];
  const appendedEvents: Array<Record<string, unknown>> = [];

  const catalog = new ToolCatalog({
    tools: [],
    codeMode: { enabled: false },
    hasQuestions: () => false,
    lockManager: new LockManager(),
    bashConcurrency: "parallel",
    emitEvent: (event) => {
      events.push(event);
    },
    onToolTokenOverheadChanged: (tokens) => {
      overheads.push(tokens);
    },
    onPromptSuffixChanged: (suffix) => {
      suffixes.push(suffix);
    },
    onToolRunTelemetry: (name, isError, durationMs, via) => {
      telemetry.push({ name, isError, durationMs, via });
    },
    getCurrentSession: () => ({
      appendEvent: (partial) => {
        appendedEvents.push(partial);
      },
    }),
    ...overrides,
  });

  return { catalog, events, overheads, suffixes, telemetry, appendedEvents };
}

describe("ToolCatalog: providerTools memoization and invalidation", () => {
  test("memoizes repeated calls and invalidates on setTools, setDisabledTools, setBashOnly, activateTools, and hasQuestions", () => {
    let questionsAvailable = false;
    const read = makeTool("read");
    const bash = makeTool("bash");
    const question = makeTool("question");
    const deferred = makeTool("deferred_tool", { exposure: "deferred" });
    const hidden = makeTool("hidden_tool", { exposure: "hidden" });

    const { catalog, overheads } = createCatalog({
      tools: [read, bash, question, deferred, hidden],
      codeMode: { enabled: true, mode: "direct" },
      hasQuestions: () => questionsAvailable,
    });

    const first = catalog.providerTools();
    const second = catalog.providerTools();
    assert.strictEqual(
      first,
      second,
      "providerTools() returns cached array reference when nothing changed",
    );
    assert.deepEqual(
      first.map((t) => t.definition.name),
      ["read", "bash", "execute"],
    );
    const v0 = catalog.getToolsetVersion();
    assert.ok(v0 > 0);
    assert.ok(catalog.getToolDefinitionTokens() > 0);
    assert.equal(overheads.length, 1);

    // 1. Invalidate via hasQuestions flip
    questionsAvailable = true;
    const afterQuestions = catalog.providerTools();
    assert.notStrictEqual(afterQuestions, first);
    assert.deepEqual(
      afterQuestions.map((t) => t.definition.name),
      ["read", "bash", "question", "execute"],
    );
    assert.strictEqual(
      catalog.providerTools(),
      afterQuestions,
      "cache hits again after hasQuestions stabilizes",
    );

    // 2. Invalidate via activateTools
    const activated = catalog.activateTools([
      "deferred_tool",
      "read",
      "hidden_tool",
    ]);
    assert.deepEqual(activated, ["deferred_tool"]);
    assert.equal(catalog.getToolsetVersion(), v0 + 1);
    const afterActivate = catalog.providerTools();
    assert.notStrictEqual(afterActivate, afterQuestions);
    assert.ok(afterActivate.some((t) => t.definition.name === "deferred_tool"));

    // Activating already-loaded or non-loadable tools is a no-op
    const vAfterActivate = catalog.getToolsetVersion();
    assert.deepEqual(catalog.activateTools(["deferred_tool", "unknown"]), []);
    assert.equal(catalog.getToolsetVersion(), vAfterActivate);
    assert.strictEqual(catalog.providerTools(), afterActivate);

    // 3. Invalidate via setDisabledTools
    catalog.setDisabledTools(["read", "execute"]);
    const afterDisable = catalog.providerTools();
    assert.notStrictEqual(afterDisable, afterActivate);
    assert.deepEqual(
      afterDisable.map((t) => t.definition.name),
      ["bash", "question", "deferred_tool"],
    );
    assert.strictEqual(catalog.providerTools(), afterDisable);

    // 4. Invalidate via setBashOnly
    const vBeforeBashOnly = catalog.getToolsetVersion();
    catalog.setBashOnly(false); // same value -> no-op
    assert.equal(catalog.getToolsetVersion(), vBeforeBashOnly);
    assert.strictEqual(catalog.providerTools(), afterDisable);

    catalog.setBashOnly(true);
    assert.equal(catalog.getBashOnly(), true);
    assert.equal(catalog.getPendingToolChangeDetail(), "bash-only");
    assert.equal(catalog.getToolsetVersion(), vBeforeBashOnly + 1);
    const afterBashOnly = catalog.providerTools();
    assert.notStrictEqual(afterBashOnly, afterDisable);
    assert.deepEqual(
      afterBashOnly.map((t) => t.definition.name),
      ["bash"],
    );

    catalog.setBashOnly(false);
    assert.equal(catalog.getBashOnly(), false);
    const afterBashOnlyOff = catalog.providerTools();
    assert.notStrictEqual(afterBashOnlyOff, afterBashOnly);
    assert.deepEqual(
      afterBashOnlyOff.map((t) => t.definition.name),
      ["bash", "question", "deferred_tool"],
    );

    // 5. Invalidate via setTools
    const extra = makeTool("extra");
    catalog.setTools([extra]);
    const afterSetTools = catalog.providerTools();
    assert.notStrictEqual(afterSetTools, afterBashOnlyOff);
    assert.deepEqual(
      afterSetTools.map((t) => t.definition.name),
      ["extra"],
    );
  });

  test("invalidates providerTools when external getDisabledTools callback changes", () => {
    let externalDisabled: string[] = [];
    const read = makeTool("read");
    const write = makeTool("write");
    const { catalog } = createCatalog({
      tools: [read, write],
      codeMode: { enabled: false },
      getDisabledTools: () => externalDisabled,
    });

    const first = catalog.providerTools();
    assert.deepEqual(
      first.map((t) => t.definition.name),
      ["read", "write"],
    );
    assert.strictEqual(catalog.providerTools(), first);

    externalDisabled = ["write"];
    const second = catalog.providerTools();
    assert.notStrictEqual(second, first);
    assert.deepEqual(
      second.map((t) => t.definition.name),
      ["read"],
    );
    assert.strictEqual(catalog.providerTools(), second);
  });

  test("switches Code Mode surfaces and suppresses/restores catalog suffix on bashOnly", () => {
    const read = makeTool("read");
    const write = makeTool("write");
    const bash = makeTool("bash");
    const { catalog, suffixes } = createCatalog({
      tools: [read, write, bash],
      codeMode: { enabled: true, mode: "direct" },
    });

    assert.equal(catalog.codeModeSurface(), "direct");
    assert.equal(suffixes.at(-1), null);

    catalog.setCodeModeMode("hybrid");
    assert.equal(catalog.codeModeSurface(), "hybrid");
    assert.deepEqual(
      catalog
        .providerTools()
        .map((t) => t.definition.name)
        .sort(),
      ["bash", "execute", "write"],
    );
    const hybridSuffix = suffixes.at(-1);
    assert.ok(
      typeof hybridSuffix === "string" &&
        hybridSuffix.includes("Hybrid Code Mode is active"),
    );

    catalog.setBashOnly(true);
    assert.equal(suffixes.at(-1), null);
    catalog.setBashOnly(false);
    assert.equal(suffixes.at(-1), hybridSuffix);

    catalog.setCodeModeMode("execute");
    assert.equal(catalog.codeModeSurface(), "execute");
    assert.deepEqual(
      catalog.providerTools().map((t) => t.definition.name),
      ["execute"],
    );
    assert.ok(
      typeof suffixes.at(-1) === "string" &&
        suffixes.at(-1)!.includes("Catalog-first Code Mode is active"),
    );
  });
});

describe("ToolCatalog: searchAndActivateTools and restoreLoadedTools", () => {
  test("ranks matches, skips invalid provider parameter names without consuming limit, persists tool_loaded, and sets pendingToolChangeDetail", () => {
    const invalidTool = makeTool("mcp__db__query_invalid", {
      exposure: "deferred",
      description: "Query database records quickly",
      parameters: {
        type: "object",
        properties: { "bad name": { type: "string" } },
      },
    });
    const exactTool = makeTool("mcp__db__query_rows", {
      exposure: "deferred",
      description: "Query database rows by SQL",
      parameters: {
        type: "object",
        properties: { sql: { type: "string", description: "SQL query" } },
      },
    });
    const weakerTool = makeTool("mcp__db__inspect_schema", {
      exposure: "codemode",
      description: "Inspect schema tables used by query operations",
      parameters: {
        type: "object",
        properties: { table: { type: "string" } },
      },
    });
    const disabledTool = makeTool("mcp__db__query_disabled", {
      exposure: "deferred",
      description: "Query disabled",
    });
    const hiddenTool = makeTool("mcp__db__query_hidden", {
      exposure: "hidden",
      description: "Query hidden",
    });

    const { catalog, appendedEvents } = createCatalog({
      tools: [invalidTool, exactTool, weakerTool, disabledTool, hiddenTool],
      disabledTools: ["mcp__db__query_disabled"],
      codeMode: { enabled: false },
    });

    const outcome = catalog.searchAndActivateTools("query invalid", 1);
    assert.deepEqual(outcome.skipped, [
      { name: "mcp__db__query_invalid", parameter: "bad name" },
    ]);
    assert.equal(outcome.loaded.length, 1);
    assert.equal(outcome.loaded[0]!.name, "mcp__db__query_rows");
    assert.equal(catalog.getLoadedTools().has("mcp__db__query_invalid"), false);
    assert.equal(catalog.getLoadedTools().has("mcp__db__query_rows"), true);
    assert.equal(
      catalog.getLoadedTools().has("mcp__db__query_disabled"),
      false,
    );
    assert.equal(catalog.getLoadedTools().has("mcp__db__query_hidden"), false);

    assert.equal(catalog.getPendingToolChangeDetail(), "tool_search");
    catalog.clearPendingToolChangeDetail();
    assert.equal(catalog.getPendingToolChangeDetail(), undefined);
    catalog.setPendingToolChangeDetail("custom");
    assert.equal(catalog.getPendingToolChangeDetail(), "custom");

    assert.deepEqual(appendedEvents, [
      { type: "tool_loaded", names: ["mcp__db__query_rows"] },
    ]);

    // Searching again excludes already-loaded tools (only remaining candidates can match)
    const second = catalog.searchAndActivateTools("rows", 5);
    assert.deepEqual(second, { loaded: [], skipped: [] });

    // A query matching a word in the remaining candidates skips the already-loaded tool
    const third = catalog.searchAndActivateTools("query", 5);
    assert.deepEqual(
      third.loaded.map((t) => t.name),
      ["mcp__db__inspect_schema"],
    );
    assert.deepEqual(third.skipped, [
      { name: "mcp__db__query_invalid", parameter: "bad name" },
    ]);
  });

  test("falls back to exact name/key match when query has no searchable word tokens", () => {
    const symTool = makeTool("mcp__ops__+++", {
      exposure: "deferred",
      description: "Symbol-named tool",
    });
    const { catalog } = createCatalog({
      tools: [symTool],
      codeMode: { enabled: false },
    });

    const outcome = catalog.searchAndActivateTools("+++", 5);
    assert.deepEqual(outcome, {
      loaded: [{ name: "mcp__ops__+++", description: "Symbol-named tool" }],
      skipped: [],
    });
  });

  test("restoreLoadedTools rebuilds loaded set from events, ignores undefined, and avoids redundant rebuilds", () => {
    const a = makeTool("deferred_a", { exposure: "deferred" });
    const b = makeTool("deferred_b", { exposure: "codemode" });
    const { catalog } = createCatalog({
      tools: [a, b],
      codeMode: { enabled: false },
    });

    catalog.activateTools(["deferred_a"]);
    const v1 = catalog.getToolsetVersion();

    // undefined events preserve current state
    catalog.restoreLoadedTools(undefined);
    assert.deepEqual([...catalog.getLoadedTools()], ["deferred_a"]);
    assert.equal(catalog.getToolsetVersion(), v1);

    // Same loaded set in events is a no-op
    const sameEvents: SessionEventLike[] = [
      { type: "message" },
      { type: "tool_loaded", names: ["deferred_a", "", 123] },
      { type: "tool_loaded", names: "not-an-array" },
    ];
    catalog.restoreLoadedTools(sameEvents);
    assert.equal(catalog.getToolsetVersion(), v1);

    // Different set rebuilds loaded tools and providerTools
    catalog.restoreLoadedTools([
      { type: "tool_loaded", names: ["deferred_b"] },
    ]);
    assert.deepEqual([...catalog.getLoadedTools()], ["deferred_b"]);
    assert.equal(catalog.getToolsetVersion(), v1 + 1);
    assert.deepEqual(
      catalog.providerTools().map((t) => t.definition.name),
      ["deferred_b"],
    );

    // Rewinding to empty events clears loaded tools
    catalog.restoreLoadedTools([]);
    assert.deepEqual([...catalog.getLoadedTools()], []);
    assert.deepEqual(catalog.providerTools(), []);
  });
});

describe("ToolCatalog: disabled tool tracking and one-shot re-enabled hint", () => {
  test("tracks transitions accurately and clears re-enabled hint on consumeEnabledToolsHint", () => {
    const bash = makeTool("bash");
    const read = makeTool("read");
    const write = makeTool("write");
    const { catalog } = createCatalog({
      tools: [bash, read, write],
      disabledTools: ["write", "bash", "write"],
      codeMode: { enabled: false },
    });

    assert.deepEqual(catalog.getDisabledTools(), ["bash", "write"]);
    assert.equal(catalog.isToolDisabled("bash"), true);
    assert.equal(catalog.isToolDisabled("read"), false);

    // First call records initial baseline: no re-enabled hint yet
    assert.deepEqual(catalog.computeDisabledToolHints(), {
      disabledTools:
        "User-disabled tools (unavailable, do not call): bash, write.",
      enabledTools: null,
    });

    // Re-enable bash and write, then re-disable write before the next hint build
    catalog.setDisabledTools([]);
    catalog.setDisabledTools(["write"]);
    assert.deepEqual(catalog.computeDisabledToolHints(), {
      disabledTools: "User-disabled tools (unavailable, do not call): write.",
      enabledTools: "User-enabled tools (available again): bash.",
    });

    // Re-disabling bash BEFORE consuming drops bash from pending enabled tools
    catalog.setDisabledTools(["bash", "write"]);
    assert.deepEqual(catalog.computeDisabledToolHints(), {
      disabledTools:
        "User-disabled tools (unavailable, do not call): bash, write.",
      enabledTools: null,
    });

    // Re-enable both, verify one-shot hint, then consume
    catalog.setDisabledTools([]);
    assert.deepEqual(catalog.computeDisabledToolHints(), {
      disabledTools: null,
      enabledTools: "User-enabled tools (available again): bash, write.",
    });

    catalog.consumeEnabledToolsHint();
    assert.deepEqual(catalog.computeDisabledToolHints(), {
      disabledTools: null,
      enabledTools: null,
    });
  });
});

describe("ToolCatalog: dispatchToolMap and directCallToolMap", () => {
  test("returns bare toolMap when extensionDispatch is absent or hasHandler returns false for start/end", () => {
    const echo = makeTool("echo");

    const { catalog: noDispatch } = createCatalog({
      tools: [echo],
      codeMode: { enabled: false },
    });
    assert.equal(noDispatch.extensionHasHandler("tool_execution_start"), false);
    assert.equal(
      noDispatch.dispatchExtension("tool_execution_start", {}),
      undefined,
    );
    assert.strictEqual(noDispatch.dispatchToolMap(), noDispatch.getToolMap());

    const dispatched: AtomEvent[] = [];
    const probeOnlyToolCall: ExtensionDispatchFn = Object.assign(
      (event: AtomEvent) => {
        dispatched.push(event);
        return [];
      },
      {
        hasHandler: (event: AtomEvent) => event === "tool_call",
      },
    );

    const { catalog: probed } = createCatalog({
      tools: [echo],
      codeMode: { enabled: false },
      extensionDispatch: probeOnlyToolCall,
    });
    assert.equal(probed.extensionHasHandler("tool_call"), true);
    assert.equal(probed.extensionHasHandler("tool_execution_start"), false);
    assert.equal(probed.extensionHasHandler("tool_execution_end"), false);
    assert.strictEqual(
      probed.dispatchToolMap(),
      probed.getToolMap(),
      "returns bare map without wrapping when start/end have no handlers",
    );
    assert.deepEqual(dispatched, []);
  });

  test("wraps and memoizes dispatchToolMap when start/end handlers exist and converts thrown errors", async () => {
    const log: Array<{ event: AtomEvent; payload: Record<string, unknown> }> =
      [];
    const dispatch: ExtensionDispatchFn = Object.assign(
      (event: AtomEvent, payload: unknown) => {
        log.push({ event, payload: payload as Record<string, unknown> });
        return [];
      },
      {
        hasHandler: (event: AtomEvent) =>
          event === "tool_execution_start" || event === "tool_execution_end",
      },
    );

    const okTool = makeTool("ok");
    const failingTool = makeTool("fail", {
      execute: async () => {
        throw new Error("boom");
      },
    });
    const { catalog } = createCatalog({
      tools: [okTool, failingTool],
      codeMode: { enabled: false },
      extensionDispatch: dispatch,
    });

    const wrapped1 = catalog.dispatchToolMap();
    const wrapped2 = catalog.dispatchToolMap();
    assert.notStrictEqual(wrapped1, catalog.getToolMap());
    assert.strictEqual(
      wrapped1,
      wrapped2,
      "wrapped map is memoized per toolsetVersion",
    );

    const ctx = makeContext();
    const okRes = await wrapped1
      .get("ok")!
      .execute({ id: "c1", name: "ok", arguments: { a: 1 } }, ctx);
    assert.equal(okRes.content, "ran:ok");

    const errRes = await wrapped1
      .get("fail")!
      .execute({ id: "c2", name: "fail", arguments: {} }, ctx);
    assert.equal(errRes.isError, true);
    assert.equal(errRes.content, "COMMAND_FAILED: boom");

    assert.deepEqual(
      log.map((entry) => `${entry.event}:${entry.payload.toolCallId}`),
      [
        "tool_execution_start:c1",
        "tool_execution_end:c1",
        "tool_execution_start:c2",
        "tool_execution_end:c2",
      ],
    );
    assert.equal(log[3]!.payload.isError, true);

    // setTools invalidates dispatchToolMap cache
    catalog.setTools([okTool]);
    const wrapped3 = catalog.dispatchToolMap();
    assert.notStrictEqual(wrapped3, wrapped1);

    // Without a hasHandler probe, extensionDispatch conservatively wraps
    const unprobed: ExtensionDispatchFn = () => [];
    const { catalog: unprobedCatalog } = createCatalog({
      tools: [okTool],
      codeMode: { enabled: false },
      extensionDispatch: unprobed,
    });
    assert.equal(
      unprobedCatalog.extensionHasHandler("tool_execution_start"),
      true,
    );
    assert.notStrictEqual(
      unprobedCatalog.dispatchToolMap(),
      unprobedCatalog.getToolMap(),
    );
  });

  test("directCallToolMap filters hidden and unloaded loadable tools while keeping shell in bashOnly mode", () => {
    const direct = makeTool("read");
    const bash = makeTool("bash");
    const hidden = makeTool("secret", { exposure: "hidden" });
    const deferred = makeTool("lazy", { exposure: "deferred" });

    const { catalog } = createCatalog({
      tools: [direct, bash, hidden, deferred],
      codeMode: { enabled: false },
    });

    assert.deepEqual([...catalog.directCallToolMap().keys()], ["read", "bash"]);

    catalog.activateTools(["lazy"]);
    assert.deepEqual(
      [...catalog.directCallToolMap().keys()],
      ["read", "bash", "lazy"],
    );

    // Even a hidden shell tool remains reachable when bashOnly resolves it
    const hiddenBash = makeTool("bash", { exposure: "hidden" });
    catalog.setTools([direct, hiddenBash]);
    catalog.setBashOnly(true);
    assert.deepEqual([...catalog.directCallToolMap().keys()], ["read", "bash"]);
  });
});

describe("ToolCatalog: MCP server list and instructions rendering", () => {
  test("renderMcpServerList skips disabled/hidden/direct-only tools and only renders in direct surface", () => {
    const tools: Tool[] = [
      makeTool("mcp__zeta__search", {
        exposure: "deferred",
        mcpServer: { name: "zeta", description: "Zeta search service..." },
      }),
      makeTool("mcp__alpha__run", {
        exposure: "codemode",
        mcpServer: { name: "alpha" },
      }),
      makeTool("mcp__alpha__find", {
        exposure: "deferred",
        mcpServer: { name: "alpha", description: "Alpha tools." },
      }),
      makeTool("mcp__directonly__ping", {
        exposure: "direct",
        mcpServer: { name: "directonly", description: "Direct only" },
      }),
      makeTool("mcp__hiddenonly__secret", {
        exposure: "hidden",
        mcpServer: { name: "hiddenonly", description: "Hidden only" },
      }),
      makeTool("mcp__nodoc__fetch", {
        exposure: "codemode",
        mcpServer: { name: "nodoc" },
      }),
      makeTool("mcp__disabledsrv__query", {
        exposure: "deferred",
        mcpServer: { name: "disabledsrv", description: "Disabled server" },
      }),
    ];

    const { catalog } = createCatalog({
      tools,
      disabledTools: ["mcp__disabledsrv__query"],
      codeMode: { enabled: true, mode: "direct" },
    });

    assert.equal(
      catalog.renderMcpServerList(),
      [
        "MCP servers:",
        "- mcp__alpha (tool_search, codemode): Alpha tools.",
        "- mcp__nodoc (codemode): MCP server nodoc.",
        "- mcp__zeta (tool_search): Zeta search service.",
      ].join("\n"),
    );

    catalog.setCodeModeMode("hybrid");
    assert.equal(catalog.renderMcpServerList(), null);

    catalog.setCodeModeMode("execute");
    assert.equal(catalog.renderMcpServerList(), null);
  });

  test("renderMcpInstructions includes reachable servers with execute path hint and skips disabled/hidden tools", () => {
    const tools: Tool[] = [
      makeTool("mcp__docs__fetch_page", {
        exposure: "deferred",
        mcpServer: { name: "docs", instructions: "Read docs carefully." },
      }),
      makeTool("mcp__direct__ping", {
        exposure: "direct",
        mcpServer: { name: "direct", instructions: "Direct server note." },
      }),
      makeTool("mcp__hidden__secret", {
        exposure: "hidden",
        mcpServer: { name: "hidden", instructions: "Must not render." },
      }),
      makeTool("mcp__disabled__op", {
        exposure: "codemode",
        mcpServer: { name: "disabled", instructions: "Disabled note." },
      }),
    ];

    const { catalog } = createCatalog({
      tools,
      disabledTools: ["mcp__disabled__op"],
      codeMode: { enabled: false },
    });

    assert.equal(
      catalog.renderMcpInstructions(),
      [
        "<mcp_instructions>",
        '<server name="direct">',
        "<instructions>",
        "Direct server note.",
        "</instructions>",
        "</server>",
        '<server name="docs">',
        "<instructions>",
        "Read docs carefully.",
        "</instructions>",
        "Call its tools through execute at tools.mcp.docs.fetch_page.",
        "</server>",
        "</mcp_instructions>",
      ].join("\n"),
    );

    catalog.setDisabledTools([
      "mcp__disabled__op",
      "mcp__docs__fetch_page",
      "mcp__direct__ping",
    ]);
    assert.equal(catalog.renderMcpInstructions(), null);
  });
});

describe("ToolCatalog: runToolForCodeMode and Code Mode host integration", () => {
  test("blocks execution when extension returns block decision", async () => {
    const echo = makeTool("echo");
    const extLog: Array<{
      event: AtomEvent;
      payload: Record<string, unknown>;
    }> = [];
    const dispatch: ExtensionDispatchFn = (event, payload) => {
      extLog.push({ event, payload: payload as Record<string, unknown> });
      if (event === "tool_call") {
        return [{ block: "policy denied" }];
      }
      return [];
    };

    const { catalog, events } = createCatalog({
      tools: [echo],
      codeMode: { enabled: false },
      extensionDispatch: dispatch,
    });

    await assert.rejects(
      () =>
        catalog.runToolForCodeMode(
          "echo",
          { text: "secret" },
          { key: "k1" },
          makeContext(),
          "parent-1",
        ),
      /policy denied/,
    );

    // Boolean block defaults to "blocked by extension"
    const { catalog: boolBlockCatalog } = createCatalog({
      tools: [echo],
      codeMode: { enabled: false },
      extensionDispatch: (event) =>
        event === "tool_call" ? [{ block: true }] : [],
    });
    await assert.rejects(
      () =>
        boolBlockCatalog.runToolForCodeMode(
          "echo",
          {},
          { key: "k-bool" },
          makeContext(),
        ),
      /blocked by extension/,
    );

    assert.equal(echo.runs, 0, "blocked tool must not execute");
    assert.deepEqual(
      events.map((e) => e.type),
      ["tool_call", "tool_result"],
    );
    assert.equal(
      events[0]!.type === "tool_call" ? events[0]!.id : "",
      "parent-1::inner::k1",
    );
    assert.equal(
      events[1]!.type === "tool_result" ? events[1]!.isError : false,
      true,
    );
    assert.deepEqual(
      extLog.map((entry) => entry.event),
      ["tool_execution_start", "tool_call", "tool_execution_end"],
    );
  });

  test("mutates input via extension (in-place and returned decision.input), rewrites tool_result, and preserves original model args on start event", async () => {
    const echo = makeTool("echo", {
      parameters: {
        type: "object",
        properties: {
          text: { type: "string" },
          count: { type: "integer" },
        },
      },
      execute: async (call) => ({
        toolCallId: call.id,
        name: call.name,
        content: JSON.stringify(call.arguments),
      }),
    });

    const dispatch: ExtensionDispatchFn = (event, payload) => {
      const record = payload as Record<string, unknown>;
      if (event === "tool_call") {
        // Test both in-place payload.input rewrite and returned { input }
        const input = record.input as Record<string, unknown>;
        record.input = { ...input, text: "in-place" };
        if (input.mode === "return") {
          return [{ input: { text: "returned", count: "42" } }];
        }
      }
      if (event === "tool_result") {
        record.content = JSON.stringify({
          wrapped: JSON.parse(String(record.content)),
        });
      }
      return [];
    };

    const { catalog, events, telemetry } = createCatalog({
      tools: [echo],
      codeMode: { enabled: false },
      extensionDispatch: dispatch,
    });

    const res1 = await catalog.runToolForCodeMode(
      "echo",
      { text: "orig", count: "7" },
      { key: "k1" },
      makeContext(),
    );
    assert.deepEqual(res1, { wrapped: { text: "in-place", count: 7 } });
    // Original model arguments preserved on tool_call UI event
    assert.deepEqual(events[0]!.type === "tool_call" ? events[0]!.args : null, {
      text: "orig",
      count: "7",
    });

    const res2 = await catalog.runToolForCodeMode(
      "echo",
      { text: "orig", mode: "return" },
      { key: "k2" },
      makeContext(),
    );
    assert.deepEqual(res2, { wrapped: { text: "returned", count: 42 } });
    assert.equal(telemetry.length, 2);
    assert.equal(telemetry[0]!.via, "codemode");
  });

  test("resolves tool aliases and prepends Code Mode repair note", async () => {
    const shell = makeTool("shell", {
      execute: async (call) => ({
        toolCallId: call.id,
        name: call.name,
        content: `ran:${String(call.arguments.command ?? "")}`,
      }),
    });

    const { catalog } = createCatalog({
      tools: [shell],
      codeMode: { enabled: false },
    });

    const output = await catalog.runToolForCodeMode(
      "bash",
      { command: "pwd" },
      { key: "alias-1" },
      makeContext(),
    );
    assert.equal(typeof output, "string");
    assert.match(
      String(output),
      /<tool-repair>There is no "bash" tool, so this ran inside execute as tools\.shell\(input\)\. Call it there next time\.<\/tool-repair>\nran:pwd/,
    );
    assert.equal(shell.runs, 1);

    await assert.rejects(
      () =>
        catalog.runToolForCodeMode(
          "nonexistent",
          {},
          { key: "missing" },
          makeContext(),
        ),
      /TOOL_NOT_FOUND: nonexistent/,
    );
  });

  test("blocks disabled tools and disabled aliases before execution", async () => {
    const shell = makeTool("shell");
    const read = makeTool("read");
    const { catalog, events } = createCatalog({
      tools: [shell, read],
      disabledTools: ["read", "bash"],
      codeMode: { enabled: false },
    });

    await assert.rejects(
      () =>
        catalog.runToolForCodeMode("read", {}, { key: "d1" }, makeContext()),
      new RegExp(
        toolDisabledMessage("read").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      ),
    );
    // "Bash" shares alias target "shell" with disabled "bash"
    await assert.rejects(
      () =>
        catalog.runToolForCodeMode("Bash", {}, { key: "d2" }, makeContext()),
      new RegExp(
        toolDisabledMessage("bash").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      ),
    );

    // Disabling the alias target ("shell") also blocks calling via alias ("bash")
    catalog.setDisabledTools(["shell"]);
    await assert.rejects(
      () =>
        catalog.runToolForCodeMode("bash", {}, { key: "d3" }, makeContext()),
      new RegExp(
        toolDisabledMessage("shell").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      ),
    );

    assert.equal(shell.runs, 0);
    assert.equal(read.runs, 0);
    assert.equal(events.length, 0);
  });

  test("enforces bashOnly gate on inner calls even when atomContext.bashOnly is unset", async () => {
    const read = makeTool("read");
    const bash = makeTool("bash", {
      execute: async (call) => ({
        toolCallId: call.id,
        name: call.name,
        content: JSON.stringify({ ok: true }),
      }),
    });

    const { catalog } = createCatalog({
      tools: [read, bash],
      codeMode: { enabled: false },
    });

    catalog.setBashOnly(true);
    await assert.rejects(
      () =>
        catalog.runToolForCodeMode("read", {}, { key: "b1" }, makeContext()),
      new RegExp(
        bashOnlyBlockMessage("read").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      ),
    );
    assert.equal(read.runs, 0);

    const bashResult = await catalog.runToolForCodeMode(
      "bash",
      { command: "echo hi" },
      { key: "b2" },
      makeContext(),
    );
    assert.deepEqual(bashResult, { ok: true });
    assert.equal(bash.runs, 1);
  });

  test("works end-to-end as createCodeModeTool host through the generated execute tool", async () => {
    const echo = makeTool("echo", {
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
      },
      execute: async (call) => ({
        toolCallId: call.id,
        name: call.name,
        structuredContent: { echoed: call.arguments.text },
        content: String(call.arguments.text ?? ""),
      }),
    });

    const { catalog } = createCatalog({
      tools: [echo],
      codeMode: { enabled: true, mode: "direct" },
    });

    const executeTool = catalog.getToolMap().get("execute");
    assert.ok(
      executeTool,
      "execute tool should be created when codeMode is enabled",
    );

    const ctx = makeContext();
    assert.equal(catalog.getCodeModeContext(), null);
    catalog.setCodeModeContext(ctx);
    assert.strictEqual(catalog.getCodeModeContext(), ctx);

    const result = await executeTool.execute(
      {
        id: "exec-1",
        name: "execute",
        arguments: { code: 'return await tools.echo({ text: "hello" });' },
      },
      ctx,
    );
    assert.notEqual(result.isError, true);
    assert.deepEqual(JSON.parse(result.content), { echoed: "hello" });
    assert.equal(echo.runs, 1);

    catalog.setCodeModeContext(null);
    assert.equal(catalog.getCodeModeContext(), null);
  });

  test("forwards images to atomContext.codeModeImages and returns plain string when content is not JSON", async () => {
    const imgTool = makeTool("screenshot", {
      execute: async (call) => ({
        toolCallId: call.id,
        name: call.name,
        content: "plain text output",
        images: [{ type: "image", mimeType: "image/png", data: "Zm9v" }],
      }),
    });
    const { catalog } = createCatalog({
      tools: [imgTool],
      codeMode: { enabled: false },
    });

    const collected: NonNullable<ToolContext["codeModeImages"]> = [];
    const output = await catalog.runToolForCodeMode(
      "screenshot",
      {},
      { key: "img-1" },
      makeContext({ codeModeImages: collected }),
    );
    assert.equal(output, "plain text output");
    assert.deepEqual(collected, [
      { type: "image", mimeType: "image/png", data: "Zm9v" },
    ]);
  });
});
