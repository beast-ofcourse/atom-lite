// Ticket 02: exposure semantics, selection, Code Mode filtering, session loaded set.
// Pins the exposure table across direct/hybrid/execute, script callability,
// branch-local/forked loaded state, direct-call enforcement, and bookkeeping.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider, type FakeResponse } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { hasCloneablePath } from "../../dist/sessions/tree.js";
import {
  hiddenTools,
  selectProviderTools,
} from "../../dist/codemode/selection.js";
import type { Tool, ToolCall, ToolResult } from "../../dist/tools/types.js";
import type { Message, ModelRequest } from "../../dist/types.js";

type TestTool = Tool & { runs: number };

function makeTool(
  name: string,
  exposure?: Tool["exposure"],
  body = `ran:${name}`,
): TestTool {
  const tool: TestTool = {
    definition: {
      name,
      description: `${name} description`,
      parameters: { type: "object", properties: {} },
    },
    runs: 0,
    ...(exposure ? { exposure } : {}),
    async execute(call: ToolCall): Promise<ToolResult> {
      tool.runs += 1;
      return { toolCallId: call.id, name, content: body };
    },
  };
  return tool;
}

interface Captured {
  tools: string[];
  system: string;
}

function capturingProvider(
  captured: Captured[],
  responses: FakeResponse[] = [{ text: "done" }],
): FakeProvider {
  return new FakeProvider(responses, {
    respond: (request: ModelRequest) => {
      captured.push({
        tools: (request.tools ?? []).map((tool) => tool.name),
        system: String(request.messages?.[0]?.content ?? ""),
      });
      return undefined;
    },
  });
}

function names(tools: readonly { definition: { name: string } }[]): string[] {
  return tools.map((tool) => tool.definition.name);
}

const selectionTools = [
  makeTool("execute"),
  makeTool("edit", "direct"),
  makeTool("goal", "direct"),
  makeTool("read", "direct"),
  makeTool("model_only", "model-only"),
  makeTool("deferred_tool", "deferred"),
  makeTool("codemode_tool", "codemode"),
  makeTool("hidden_tool", "hidden"),
];

test("direct selection declares direct and model-only, defers deferred/codemode until loaded, never hidden", () => {
  const loaded = new Set(["deferred_tool", "codemode_tool", "hidden_tool"]);
  assert.deepEqual(names(selectProviderTools(selectionTools, "direct")), [
    "execute",
    "edit",
    "goal",
    "read",
    "model_only",
  ]);
  assert.deepEqual(
    names(selectProviderTools(selectionTools, "direct", loaded)),
    [
      "execute",
      "edit",
      "goal",
      "read",
      "model_only",
      "deferred_tool",
      "codemode_tool",
    ],
  );
  assert.deepEqual(names(hiddenTools(selectionTools, "direct", loaded)), []);
});

test("hybrid selection keeps allowlisted direct tools, declares model-only, catalogs the rest until loaded", () => {
  const loaded = new Set(["deferred_tool", "codemode_tool", "hidden_tool"]);
  assert.deepEqual(names(selectProviderTools(selectionTools, "hybrid")), [
    "execute",
    "edit",
    "goal",
    "model_only",
  ]);
  assert.deepEqual(names(hiddenTools(selectionTools, "hybrid")), [
    "read",
    "deferred_tool",
    "codemode_tool",
  ]);
  assert.deepEqual(
    names(selectProviderTools(selectionTools, "hybrid", loaded)),
    ["execute", "edit", "goal", "model_only", "deferred_tool", "codemode_tool"],
  );
  assert.deepEqual(names(hiddenTools(selectionTools, "hybrid", loaded)), [
    "read",
  ]);
});

test("execute selection keeps only CODE_MODE_DIRECT_TOOLS plus model-only and loaded tools", () => {
  const loaded = new Set(["deferred_tool", "codemode_tool", "hidden_tool"]);
  assert.deepEqual(names(selectProviderTools(selectionTools, "execute")), [
    "execute",
    "goal",
    "model_only",
  ]);
  assert.deepEqual(names(hiddenTools(selectionTools, "execute")), [
    "edit",
    "read",
    "deferred_tool",
    "codemode_tool",
  ]);
  assert.deepEqual(
    names(selectProviderTools(selectionTools, "execute", loaded)),
    ["execute", "goal", "model_only", "deferred_tool", "codemode_tool"],
  );
  assert.deepEqual(names(hiddenTools(selectionTools, "execute", loaded)), [
    "edit",
    "read",
  ]);
});

test("direct mode: deferred/codemode appear only after activation and hidden never", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exposure-direct-"));
  try {
    const captured: Captured[] = [];
    const tools = [
      makeTool("direct_tool"),
      makeTool("model_only", "model-only"),
      makeTool("deferred_tool", "deferred"),
      makeTool("codemode_tool", "codemode"),
      makeTool("hidden_tool", "hidden"),
    ];
    const provider = capturingProvider(captured, [
      { text: "one" },
      { text: "two" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools,
      codeMode: { mode: "direct" },
    });
    const session = new InMemorySession("direct-session", workspace);
    const signal = new AbortController().signal;

    await runtime.runAgentTurn("one", session, signal);
    assert.ok(captured[0]!.tools.includes("direct_tool"));
    assert.ok(captured[0]!.tools.includes("model_only"));
    assert.ok(captured[0]!.tools.includes("execute"));
    for (const absent of ["deferred_tool", "codemode_tool", "hidden_tool"]) {
      assert.ok(!captured[0]!.tools.includes(absent), absent);
    }

    assert.deepEqual(
      runtime.activateTools(["deferred_tool", "codemode_tool", "hidden_tool"]),
      ["deferred_tool", "codemode_tool"],
    );

    await runtime.runAgentTurn("two", session, signal);
    assert.ok(captured[1]!.tools.includes("deferred_tool"));
    assert.ok(captured[1]!.tools.includes("codemode_tool"));
    assert.ok(!captured[1]!.tools.includes("hidden_tool"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("hybrid mode: allowlisted direct and model-only declared; deferred/codemode catalogued until loaded", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exposure-hybrid-"));
  try {
    const captured: Captured[] = [];
    const tools = [
      makeTool("edit", "direct"),
      makeTool("read", "direct"),
      makeTool("model_only", "model-only"),
      makeTool("deferred_tool", "deferred"),
      makeTool("codemode_tool", "codemode"),
      makeTool("hidden_tool", "hidden"),
    ];
    const provider = capturingProvider(captured, [
      { text: "one" },
      { text: "two" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools,
      codeMode: { mode: "hybrid" },
    });
    const session = new InMemorySession("hybrid-session", workspace);
    const signal = new AbortController().signal;

    await runtime.runAgentTurn("one", session, signal);
    assert.ok(captured[0]!.tools.includes("edit"));
    assert.ok(captured[0]!.tools.includes("model_only"));
    assert.ok(captured[0]!.tools.includes("execute"));
    for (const absent of [
      "read",
      "deferred_tool",
      "codemode_tool",
      "hidden_tool",
    ]) {
      assert.ok(!captured[0]!.tools.includes(absent), absent);
    }
    const firstSystem = captured[0]!.system;
    assert.ok(
      firstSystem.includes("Hybrid Code Mode is active"),
      firstSystem.slice(0, 2000),
    );
    assert.ok(firstSystem.includes("tools.read"), firstSystem.slice(0, 2000));
    assert.ok(
      firstSystem.includes("tools.deferred_tool"),
      firstSystem.slice(0, 2000),
    );
    assert.ok(
      firstSystem.includes("tools.codemode_tool"),
      firstSystem.slice(0, 2000),
    );
    for (const notCatalogued of [
      "tools.edit",
      "tools.model_only",
      "tools.hidden_tool",
    ]) {
      assert.ok(!firstSystem.includes(notCatalogued), notCatalogued);
    }

    runtime.activateTools(["deferred_tool", "codemode_tool"]);
    await runtime.runAgentTurn("two", session, signal);
    assert.ok(captured[1]!.tools.includes("deferred_tool"));
    assert.ok(captured[1]!.tools.includes("codemode_tool"));
    const secondSystem = captured[1]!.system;
    assert.ok(secondSystem.includes("tools.read"), secondSystem.slice(0, 2000));
    assert.ok(!secondSystem.includes("tools.deferred_tool"));
    assert.ok(!secondSystem.includes("tools.codemode_tool"));
    assert.ok(!secondSystem.includes("tools.model_only"));
    assert.ok(!secondSystem.includes("tools.hidden_tool"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("execute mode: allowlisted direct and model-only declared; deferred/codemode catalogued until loaded", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exposure-execute-"));
  try {
    const captured: Captured[] = [];
    const tools = [
      makeTool("edit", "direct"),
      makeTool("read", "direct"),
      makeTool("goal", "direct"),
      makeTool("model_only", "model-only"),
      makeTool("deferred_tool", "deferred"),
      makeTool("codemode_tool", "codemode"),
      makeTool("hidden_tool", "hidden"),
    ];
    const provider = capturingProvider(captured, [
      { text: "one" },
      { text: "two" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools,
      codeMode: { mode: "execute" },
    });
    const session = new InMemorySession("execute-session", workspace);
    const signal = new AbortController().signal;

    await runtime.runAgentTurn("one", session, signal);
    assert.ok(captured[0]!.tools.includes("goal"));
    assert.ok(captured[0]!.tools.includes("model_only"));
    assert.ok(captured[0]!.tools.includes("execute"));
    for (const absent of [
      "edit",
      "read",
      "deferred_tool",
      "codemode_tool",
      "hidden_tool",
    ]) {
      assert.ok(!captured[0]!.tools.includes(absent), absent);
    }
    const firstSystem = captured[0]!.system;
    assert.ok(
      firstSystem.includes("Catalog-first Code Mode is active"),
      firstSystem.slice(0, 2000),
    );
    for (const catalogued of [
      "tools.edit",
      "tools.read",
      "tools.deferred_tool",
      "tools.codemode_tool",
    ]) {
      assert.ok(
        firstSystem.includes(catalogued),
        `${catalogued} in ${firstSystem.slice(0, 2000)}`,
      );
    }
    for (const notCatalogued of [
      "tools.goal",
      "tools.model_only",
      "tools.hidden_tool",
    ]) {
      assert.ok(!firstSystem.includes(notCatalogued), notCatalogued);
    }

    runtime.activateTools(["deferred_tool", "codemode_tool"]);
    await runtime.runAgentTurn("two", session, signal);
    assert.ok(captured[1]!.tools.includes("deferred_tool"));
    assert.ok(captured[1]!.tools.includes("codemode_tool"));
    const secondSystem = captured[1]!.system;
    assert.ok(secondSystem.includes("tools.edit"));
    assert.ok(secondSystem.includes("tools.read"));
    assert.ok(!secondSystem.includes("tools.deferred_tool"));
    assert.ok(!secondSystem.includes("tools.codemode_tool"));
    assert.ok(!secondSystem.includes("tools.model_only"));
    assert.ok(!secondSystem.includes("tools.hidden_tool"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("scripts call direct, deferred, and codemode tools before loading; model-only and hidden are UnknownTool", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exposure-scripts-"));
  try {
    const directTool = makeTool("direct_tool", "direct");
    const deferredTool = makeTool("deferred_tool", "deferred");
    const codemodeTool = makeTool("codemode_tool", "codemode");
    const toolSearch = makeTool("tool_search", "model-only");
    const hiddenTool = makeTool("hidden_tool", "hidden");
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "e1",
            name: "execute",
            arguments: {
              code: "const a = await tools.direct_tool({}); const b = await tools.deferred_tool({}); const c = await tools.codemode_tool({}); return [a, b, c];",
            },
          },
        ],
      },
      { text: "done" },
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
      {
        toolCalls: [
          {
            id: "e3",
            name: "execute",
            arguments: { code: "return await tools.hidden_tool({});" },
          },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [directTool, deferredTool, codemodeTool, toolSearch, hiddenTool],
      codeMode: { mode: "execute" },
      backgroundTasks: null,
    });
    const executeTool = runtime
      .getTools()
      .find((tool) => tool.definition.name === "execute")!;
    assert.match(
      executeTool.definition.description,
      /Available tools: direct_tool, deferred_tool, codemode_tool\.$/,
    );
    assert.ok(!executeTool.definition.description.includes("tool_search"));
    assert.ok(!executeTool.definition.description.includes("hidden_tool"));

    const session = new InMemorySession("scripts", workspace);
    const signal = new AbortController().signal;
    await runtime.runAgentTurn("callable", session, signal);
    await runtime.runAgentTurn("model only", session, signal);
    await runtime.runAgentTurn("hidden", session, signal);

    const results = session.messages.filter(
      (message) => message.role === "tool" && message.name === "execute",
    );
    assert.equal(results.length, 3);
    assert.notEqual(results[0]!.isError, true, results[0]!.content);
    assert.match(results[0]!.content, /ran:direct_tool/);
    assert.match(results[0]!.content, /ran:deferred_tool/);
    assert.match(results[0]!.content, /ran:codemode_tool/);

    assert.equal(results[1]!.isError, true);
    assert.match(results[1]!.content, /Unknown tool/);
    assert.match(results[1]!.content, /tool_search/);
    assert.equal(toolSearch.runs, 0);

    assert.equal(results[2]!.isError, true);
    assert.match(results[2]!.content, /Unknown tool/);
    assert.match(results[2]!.content, /hidden_tool/);
    assert.equal(hiddenTool.runs, 0);
    assert.equal(directTool.runs, 1);
    assert.equal(deferredTool.runs, 1);
    assert.equal(codemodeTool.runs, 1);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("activateTools appends one tree-fields tool_loaded event, no message, no duplicate on reactivation", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exposure-session-"));
  try {
    const captured: Captured[] = [];
    const directTool = makeTool("direct_tool");
    const modelOnly = makeTool("model_only", "model-only");
    const deferredTool = makeTool("deferred_tool", "deferred");
    const codemodeTool = makeTool("codemode_tool", "codemode");
    const hiddenTool = makeTool("hidden_tool", "hidden");
    const provider = capturingProvider(captured, [{ text: "done" }]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [directTool, modelOnly, deferredTool, codemodeTool, hiddenTool],
      codeMode: { mode: "direct" },
    });
    const session = new InMemorySession("session-events", workspace);
    const signal = new AbortController().signal;
    await runtime.runAgentTurn("hello", session, signal);

    const messagesBefore = session.messages.length;
    const entriesBefore = session.getEntries().length;
    const parentId = session.getLeafId();

    const added = runtime.activateTools([
      "deferred_tool",
      "hidden_tool",
      "model_only",
      "direct_tool",
      "missing_tool",
      "codemode_tool",
    ]);
    assert.deepEqual(added, ["deferred_tool", "codemode_tool"]);
    assert.equal(session.messages.length, messagesBefore);

    const entries = session.getEntries();
    assert.equal(entries.length, entriesBefore + 1);
    const loadedEvents = entries.filter(
      (entry) => entry.type === "tool_loaded",
    );
    assert.equal(loadedEvents.length, 1);
    const event = loadedEvents[0]!;
    assert.equal(event.sessionId, "session-events");
    assert.equal(typeof event.seq, "number");
    assert.equal(typeof event.id, "string");
    assert.ok((event.id as string).length > 0);
    assert.equal(event.parentId, parentId);
    assert.deepEqual(event.names, ["deferred_tool", "codemode_tool"]);

    const providerToolNames = runtime
      .providerTools()
      .map((tool) => tool.definition.name);
    assert.ok(providerToolNames.includes("deferred_tool"));
    assert.ok(providerToolNames.includes("codemode_tool"));
    assert.ok(!providerToolNames.includes("hidden_tool"));
    assert.deepEqual([...runtime.getLoadedTools()].sort(), [
      "codemode_tool",
      "deferred_tool",
    ]);

    assert.deepEqual(
      runtime.activateTools(["deferred_tool", "codemode_tool"]),
      [],
    );
    assert.equal(
      session.getEntries().filter((entry) => entry.type === "tool_loaded")
        .length,
      1,
    );
    assert.equal(session.messages.length, messagesBefore);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("tool_loaded is bookkeeping and does not make a fresh session cloneable", () => {
  const session = new InMemorySession("bookkeeping", ".");
  session.appendEvent({ type: "tool_loaded", names: ["deferred_tool"] });
  assert.equal(session.messages.length, 0);
  assert.equal(
    hasCloneablePath(session.getEntries(), session.getLeafId()),
    false,
  );
});

test("loaded tools follow the active branch on /tree navigation", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exposure-branch-"));
  try {
    const captured: Captured[] = [];
    const deferredTool = makeTool("deferred_tool", "deferred");
    const provider = capturingProvider(captured, [
      { text: "on branch" },
      { text: "before activation" },
      { text: "back on branch" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [deferredTool],
      codeMode: { mode: "direct" },
    });
    const session = new InMemorySession("branch-session", workspace);
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "root" }],
    });
    const rootId = session.getLeafId()!;
    session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "root answer" }],
    });
    const loadedEntry = session.appendEvent({
      type: "tool_loaded",
      names: ["deferred_tool"],
    });
    const branchLeafId = loadedEntry.id as string;
    const signal = new AbortController().signal;

    // runAgentTurn restores tool_loaded events from the active path at turn start.
    await runtime.runAgentTurn("continue on branch", session, signal);
    assert.ok(
      captured[0]!.tools.includes("deferred_tool"),
      captured[0]!.tools.join(","),
    );

    // Navigating to an ancestor before the activation drops the loaded tool.
    session.setLeafId(rootId);
    runtime.restoreSessionState(session);
    assert.equal(runtime.getLoadedTools().has("deferred_tool"), false);
    await runtime.runAgentTurn("continue before activation", session, signal);
    assert.ok(
      !captured[1]!.tools.includes("deferred_tool"),
      captured[1]!.tools.join(","),
    );

    // Navigating back to the activation branch restores it.
    session.setLeafId(branchLeafId);
    runtime.restoreSessionState(session);
    assert.equal(runtime.getLoadedTools().has("deferred_tool"), true);
    await runtime.runAgentTurn("continue back on branch", session, signal);
    assert.ok(
      captured[2]!.tools.includes("deferred_tool"),
      captured[2]!.tools.join(","),
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("forks inherit tool_loaded events only when the activation is on the copied path", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exposure-fork-"));
  try {
    const deferredTool = makeTool("deferred_tool", "deferred");
    const session = new InMemorySession("fork-source", workspace);
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "before activation" }],
    });
    const beforeActivation = session.getLeafId()!;
    session.appendEvent({
      type: "tool_loaded",
      names: ["deferred_tool"],
    });
    session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "after activation" }],
    });
    const afterActivation = session.getLeafId()!;

    const forkAfter = session.forkBefore(afterActivation);
    const forkBefore = session.forkBefore(beforeActivation);
    assert.ok(
      forkAfter.getEntries().some((entry) => entry.type === "tool_loaded"),
    );
    assert.ok(
      !forkBefore.getEntries().some((entry) => entry.type === "tool_loaded"),
    );

    const capturedAfter: Captured[] = [];
    const runtimeAfter = new AgentRuntime({
      provider: capturingProvider(capturedAfter, [{ text: "done" }]),
      workspace,
      tools: [deferredTool],
      codeMode: { mode: "direct" },
    });
    await runtimeAfter.runAgentTurn(
      "fork after",
      forkAfter,
      new AbortController().signal,
    );
    assert.ok(
      capturedAfter[0]!.tools.includes("deferred_tool"),
      capturedAfter[0]!.tools.join(","),
    );

    const capturedBefore: Captured[] = [];
    const runtimeBefore = new AgentRuntime({
      provider: capturingProvider(capturedBefore, [{ text: "done" }]),
      workspace,
      tools: [deferredTool],
      codeMode: { mode: "direct" },
    });
    await runtimeBefore.runAgentTurn(
      "fork before",
      forkBefore,
      new AbortController().signal,
    );
    assert.ok(
      !capturedBefore[0]!.tools.includes("deferred_tool"),
      capturedBefore[0]!.tools.join(","),
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("generate applies the active branch loaded set when selecting tools", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exposure-generate-"));
  try {
    const captured: Captured[] = [];
    const directTool = makeTool("direct_tool", "direct");
    const deferredTool = makeTool("deferred_tool", "deferred");
    const runtime = new AgentRuntime({
      provider: capturingProvider(captured, [{ text: "answer" }]),
      workspace,
      tools: [directTool, deferredTool],
      codeMode: { mode: "direct" },
    });
    const session = new InMemorySession("generate-session", workspace);
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "root" }],
    });
    session.appendEvent({
      type: "tool_loaded",
      names: ["deferred_tool"],
    });
    runtime.restoreSessionState(session);
    await runtime.generate("question", session, new AbortController().signal, {
      tools: runtime.getTools(),
    });
    assert.ok(captured[0]!.tools.includes("direct_tool"));
    assert.ok(captured[0]!.tools.includes("deferred_tool"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("direct calls reject hidden and unloaded deferred/codemode tools; loaded ones run", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exposure-calls-"));
  try {
    const directTool = makeTool("direct_tool", "direct");
    const modelOnly = makeTool("model_only", "model-only");
    const deferredTool = makeTool("deferred_tool", "deferred");
    const codemodeTool = makeTool("codemode_tool", "codemode");
    const hiddenTool = makeTool("hidden_tool", "hidden");
    const provider = new FakeProvider([
      {
        toolCalls: [
          { id: "c-hidden", name: "hidden_tool", arguments: {} },
          { id: "c-deferred", name: "deferred_tool", arguments: {} },
          { id: "c-codemode", name: "codemode_tool", arguments: {} },
          { id: "c-model", name: "model_only", arguments: {} },
          { id: "c-direct", name: "direct_tool", arguments: {} },
        ],
      },
      { text: "done1" },
      {
        toolCalls: [
          { id: "c-deferred-2", name: "deferred_tool", arguments: {} },
          { id: "c-codemode-2", name: "codemode_tool", arguments: {} },
        ],
      },
      { text: "done2" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace,
      tools: [directTool, modelOnly, deferredTool, codemodeTool, hiddenTool],
      codeMode: { mode: "direct" },
    });
    const session = new InMemorySession("calls", workspace);
    const signal = new AbortController().signal;
    await runtime.runAgentTurn("first", session, signal);

    const resultById = () =>
      new Map(
        session.messages
          .filter(
            (message): message is Extract<Message, { role: "tool" }> =>
              message.role === "tool",
          )
          .map((message) => [message.toolCallId, message]),
      );
    const first = resultById();
    for (const [id, name] of [
      ["c-hidden", "hidden_tool"],
      ["c-deferred", "deferred_tool"],
      ["c-codemode", "codemode_tool"],
    ] as const) {
      assert.equal(first.get(id)?.isError, true, `${name} must be rejected`);
      assert.match(
        first.get(id)?.content ?? "",
        new RegExp(`TOOL_NOT_FOUND: ${name}`),
      );
    }
    assert.notEqual(first.get("c-model")?.isError, true);
    assert.match(first.get("c-model")?.content ?? "", /ran:model_only/);
    assert.notEqual(first.get("c-direct")?.isError, true);
    assert.match(first.get("c-direct")?.content ?? "", /ran:direct_tool/);
    assert.equal(hiddenTool.runs, 0);
    assert.equal(deferredTool.runs, 0);
    assert.equal(codemodeTool.runs, 0);
    assert.equal(modelOnly.runs, 1);
    assert.equal(directTool.runs, 1);

    assert.deepEqual(
      runtime.activateTools(["deferred_tool", "codemode_tool"]),
      ["deferred_tool", "codemode_tool"],
    );
    await runtime.runAgentTurn("second", session, signal);
    const second = resultById();
    assert.notEqual(second.get("c-deferred-2")?.isError, true);
    assert.match(
      second.get("c-deferred-2")?.content ?? "",
      /ran:deferred_tool/,
    );
    assert.notEqual(second.get("c-codemode-2")?.isError, true);
    assert.match(
      second.get("c-codemode-2")?.content ?? "",
      /ran:codemode_tool/,
    );
    assert.equal(deferredTool.runs, 1);
    assert.equal(codemodeTool.runs, 1);
    assert.equal(hiddenTool.runs, 0);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
