// Contract: loop memoization (provider tool selection, tool token overhead,
// instruction baseline sync, dangling repair) and the extension dispatch
// fast path must not change observable turn behavior. Real extension
// handlers keep patch/block semantics and start/end ordering; setTools and
// persona changes are reflected immediately; a tool error with no dispatch
// configured surfaces exactly as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { ExtensionLoader } from "../../dist/extensions/loader.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { ContextManager } from "../../dist/context/manager.js";
import type { Tool } from "../../dist/tools/types.js";
import type { Message } from "../../dist/types.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function echoTool(seen: unknown[]): Tool {
  return {
    definition: {
      name: "echo",
      description: "echo back the text argument",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
      },
    },
    async execute(call: any) {
      seen.push({ ...call.arguments });
      if (call.arguments?.text === "boom") throw new Error("kaboom");
      return {
        toolCallId: call.id,
        name: call.name,
        content: `echo:${call.arguments?.text ?? ""}`,
      };
    },
  } as Tool;
}

function simpleTool(name: string, extra: Record<string, unknown> = {}): Tool {
  return {
    definition: {
      name,
      description: "",
      parameters: { type: "object", properties: {} },
      ...extra,
    },
    async execute(call: any) {
      return { toolCallId: call.id, name: call.name, content: "ok" };
    },
  } as Tool;
}

test("real extension handler keeps patch, block, and start/end behavior", async () => {
  const dir = tempDir("atom-lite-loop-dispatch-");
  try {
    const log = join(dir, "events.log");
    writeFileSync(
      join(dir, "guard.js"),
      [
        'import { appendFileSync } from "node:fs";',
        `const log = ${JSON.stringify(log)};`,
        "const record = (line) => appendFileSync(log, line + '\\n');",
        "export default (api) => {",
        "  api.on('tool_call', (payload) => {",
        "    record(`tool_call:${payload.toolCallId}:${payload.input?.text}`);",
        "    if (payload.input?.block) return { block: 'no entry' };",
        "    if (payload.name === 'echo')",
        "      return { input: { ...payload.input, text: 'patched' } };",
        "  });",
        "  api.on('tool_execution_start', (payload) =>",
        "    record(`start:${payload.toolCallId}:${payload.args?.text}`));",
        "  api.on('tool_execution_end', (payload) =>",
        "    record(`end:${payload.toolCallId}:${payload.result?.content}`));",
        "  api.on('tool_result', (payload) => {",
        "    record(`result:${payload.toolCallId}`);",
        "    payload.content = `${payload.content}|ext`;",
        "  });",
        "};",
        "",
      ].join("\n"),
    );
    writeFileSync(log, "");
    const loader = new ExtensionLoader({
      userDir: dir,
      agentDir: join(dir, "agent"),
    });
    await loader.loadAll();

    const dispatch: any = (event: string, payload: unknown) =>
      loader.dispatchEvent(event as any, payload);
    if (typeof (loader as any).hasEventHandler === "function") {
      dispatch.hasHandler = (event: string) =>
        loader.hasEventHandler(event as any);
    }

    const seen: unknown[] = [];
    const provider = new FakeProvider([
      {
        toolCalls: [
          { id: "c1", name: "echo", arguments: { text: "original" } },
        ],
      },
      { text: "patched done" },
      {
        toolCalls: [
          { id: "c2", name: "echo", arguments: { text: "x", block: true } },
        ],
      },
      { text: "blocked done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [echoTool(seen)],
      codeMode: { enabled: false },
      extensionDispatch: dispatch,
    });
    const session = new InMemorySession("s1", dir);
    const signal = new AbortController().signal;

    assert.equal(
      await runtime.runAgentTurn("patch it", session, signal),
      "patched done",
    );
    assert.deepEqual(seen, [{ text: "patched" }], "patched input reaches tool");
    const firstResult = session.messages.find(
      (m: any) => m.role === "tool" && m.toolCallId === "c1",
    ) as any;
    assert.equal(firstResult.content, "echo:patched|ext");
    assert.ok(
      readFileSync(log, "utf8").includes("end:c1:echo:patched"),
      "execution_end saw the executed result",
    );

    assert.equal(
      await runtime.runAgentTurn("block it", session, signal),
      "blocked done",
    );
    assert.deepEqual(
      seen,
      [{ text: "patched" }],
      "blocked tool must not execute",
    );
    const blockedResult = session.messages.find(
      (m: any) => m.role === "tool" && m.toolCallId === "c2",
    ) as any;
    assert.equal(blockedResult.content, "blocked by extension");
    assert.equal(blockedResult.isError, true);

    const lines = readFileSync(log, "utf8").trim().split("\n");
    const at = (prefix: string) => lines.findIndex((l) => l.startsWith(prefix));
    assert.ok(
      at("tool_call:c1") >= 0 &&
        at("tool_call:c1") < at("start:c1") &&
        at("start:c1") < at("end:c1") &&
        at("end:c1") < at("result:c1"),
      `unexpected event order:\n${lines.join("\n")}`,
    );
    assert.ok(
      at("start:c2") >= 0 && at("end:c2") >= 0,
      "blocked call still brackets",
    );
    assert.ok(
      lines.some((l) => l === "end:c2:blocked by extension"),
      `blocked end payload:\n${lines.join("\n")}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("production-shaped dispatch skips execution wrapping without handlers, wraps with them", async () => {
  const dir = tempDir("atom-lite-loop-probe-");
  try {
    async function runTurn(source: string) {
      writeFileSync(join(dir, "ext.js"), source);
      const loader = new ExtensionLoader({
        userDir: dir,
        agentDir: join(dir, "agent"),
      });
      await loader.loadAll();
      const dispatched: string[] = [];
      // Shaped exactly as the CLI wires it: delegate to the loader and carry
      // its handler probe.
      const dispatch = Object.assign(
        (event: string, payload: unknown) => {
          dispatched.push(event);
          return loader.dispatchEvent(event as never, payload);
        },
        {
          hasHandler: (event: string) => loader.hasEventHandler(event as never),
        },
      );
      const seen: unknown[] = [];
      const provider = new FakeProvider([
        { toolCalls: [{ id: "c1", name: "echo", arguments: { text: "hi" } }] },
        { text: "done" },
      ]);
      const runtime = new AgentRuntime({
        provider,
        workspace: dir,
        tools: [echoTool(seen)],
        codeMode: { enabled: false },
        extensionDispatch: dispatch as never,
      });
      const session = new InMemorySession("s1", dir);
      assert.equal(
        await runtime.runAgentTurn("go", session, new AbortController().signal),
        "done",
      );
      assert.deepEqual(seen, [{ text: "hi" }], "tool runs either way");
      return dispatched;
    }

    const skipped = await runTurn(
      "export default (api) => { api.on('tool_call', () => {}); };\n",
    );
    assert.ok(skipped.includes("tool_call"), "tool_call still dispatched");
    assert.equal(
      skipped.filter((e) => e.startsWith("tool_execution")).length,
      0,
      "no start/end dispatch when no handler is registered",
    );

    const wrapped = await runTurn(
      [
        "export default (api) => {",
        "  api.on('tool_execution_start', () => {});",
        "  api.on('tool_execution_end', () => {});",
        "};",
        "",
      ].join("\n"),
    );
    assert.ok(
      wrapped.indexOf("tool_execution_start") >= 0 &&
        wrapped.indexOf("tool_execution_start") <
          wrapped.indexOf("tool_execution_end"),
      `start/end wrap the execution: ${wrapped.join(",")}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no dispatch configured: tool error surfaces as COMMAND_FAILED result", async () => {
  const dir = tempDir("atom-lite-loop-nodispatch-");
  try {
    const seen: unknown[] = [];
    const provider = new FakeProvider([
      { toolCalls: [{ id: "c1", name: "echo", arguments: { text: "boom" } }] },
      { toolCalls: [{ id: "c2", name: "echo", arguments: { text: "fine" } }] },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [echoTool(seen)],
      codeMode: { enabled: false },
    });
    const session = new InMemorySession("s1", dir);
    assert.equal(
      await runtime.runAgentTurn("go", session, new AbortController().signal),
      "done",
    );
    const results = session.messages.filter(
      (m: any) => m.role === "tool",
    ) as any[];
    assert.equal(results[0].content, "COMMAND_FAILED: kaboom");
    assert.equal(results[0].isError, true);
    assert.equal(results[1].content, "echo:fine");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("provider tool selection reflects setTools and persona immediately", async () => {
  const dir = tempDir("atom-lite-loop-tools-");
  try {
    const provider = new FakeProvider([{ text: "done" }]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [simpleTool("alpha")],
      codeMode: { enabled: false },
    });
    const names = () =>
      runtime.providerTools().map((t: any) => t.definition.name);
    assert.deepEqual(names(), ["alpha"]);

    runtime.setPersona({ name: "Scout", body: "Be terse." } as any);
    assert.deepEqual(names(), ["alpha"], "persona change keeps tool list");

    runtime.setTools([
      simpleTool("beta"),
      { ...simpleTool("hidden-one"), exposure: "hidden" } as Tool,
    ]);
    assert.deepEqual(names(), ["beta"], "setTools invalidates selection");

    runtime.setTools([]);
    assert.deepEqual(names(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setCodeModeMode switches the provider tool surface live", async () => {
  const dir = tempDir("atom-lite-loop-codemode-");
  try {
    const runtime = new AgentRuntime({
      provider: new FakeProvider([{ text: "done" }]),
      workspace: dir,
      tools: [simpleTool("read"), simpleTool("write"), simpleTool("bash")],
      codeMode: { enabled: true, mode: "direct" },
    });
    const names = () =>
      runtime.providerTools().map((t: any) => t.definition.name);
    assert.deepEqual(names(), ["read", "write", "bash", "execute"]);
    assert.equal(runtime.codeModeSurface(), "direct");

    runtime.setCodeModeMode("hybrid");
    assert.equal(runtime.codeModeSurface(), "hybrid");
    assert.deepEqual(
      [...names()].sort(),
      ["bash", "execute", "write"],
      "hybrid keeps mutations direct and catalogs bulk reads",
    );

    runtime.setCodeModeMode("execute");
    assert.deepEqual(names(), ["execute"]);

    runtime.setCodeModeMode("direct");
    assert.deepEqual(names(), ["read", "write", "bash", "execute"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("turn timing tool overhead follows setTools, not a stale memo", async () => {
  const dir = tempDir("atom-lite-loop-timing-");
  try {
    const timings: any[] = [];
    const small = simpleTool("small");
    const big = simpleTool("big", { description: "x".repeat(400) });
    const provider = new FakeProvider([{ text: "one" }, { text: "two" }]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [small],
      codeMode: { enabled: false },
      onEvent: (e: any) => {
        if (e?.type === "turn_timing") timings.push(e.timing);
      },
    });
    const session = new InMemorySession("s1", dir);
    const signal = new AbortController().signal;
    await runtime.runAgentTurn("go", session, signal);
    runtime.setTools([big]);
    await runtime.runAgentTurn("go", session, signal);

    assert.equal(timings.length, 2);
    const overhead = (tool: Tool) =>
      Math.ceil(JSON.stringify(tool.definition).length / 4);
    assert.equal(
      timings[1].fixedPromptTokens - timings[0].fixedPromptTokens,
      overhead(big) - overhead(small),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dangling tool calls are still repaired with synthetic results", async () => {
  const dir = tempDir("atom-lite-loop-dangling-");
  try {
    const provider = new FakeProvider([{ text: "done" }]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [echoTool([])],
      codeMode: { enabled: false },
    });
    const session = new InMemorySession("s1", dir);
    session.messages.push({
      role: "assistant",
      content: [{ type: "text", text: "calling" }],
      toolCalls: [{ id: "lost-1", name: "echo", arguments: { text: "hi" } }],
    } as Message);
    assert.equal(
      await runtime.runAgentTurn(
        "continue",
        session,
        new AbortController().signal,
      ),
      "done",
    );
    const idx = session.messages.findIndex(
      (m: any) => m.role === "tool" && m.toolCallId === "lost-1",
    );
    assert.ok(idx > 0, "synthetic result inserted after the assistant call");
    assert.match(String((session.messages[idx] as any).content), /INTERRUPTED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("instruction change made by a tool mid-turn is picked up next iteration", async () => {
  const dir = tempDir("atom-lite-loop-instructions-");
  try {
    writeFileSync(join(dir, "AGENTS.md"), "rule v1");
    const requests: string[] = [];
    let calls = 0;
    const provider: any = {
      id: "test",
      async generate(request: any) {
        requests.push(JSON.stringify(request.messages ?? []));
        calls += 1;
        if (calls === 1) {
          return {
            message: {
              role: "assistant",
              content: undefined,
              toolCalls: [{ id: "w1", name: "rewrite", arguments: {} }],
            },
            toolCalls: [{ id: "w1", name: "rewrite", arguments: {} }],
            finishReason: "tool_calls",
          };
        }
        return {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
          },
          toolCalls: [],
          finishReason: "stop",
        };
      },
    };
    const contextManager = new ContextManager({
      systemPrompt: "system",
      maxInputTokens: null,
      reserveOutputTokens: 100,
      compactAtPercent: 85,
      maxProjectInstructionBytes: 30000,
      provider,
      model: "test",
      userInstructionsPath: join(dir, "missing-user-AGENTS.md"),
    });
    const rewrite: Tool = {
      definition: {
        name: "rewrite",
        description: "rewrite the rules file",
        parameters: { type: "object", properties: {} },
      },
      async execute(call: any) {
        writeFileSync(join(dir, "AGENTS.md"), "rule version two");
        return { toolCallId: call.id, name: call.name, content: "rewritten" };
      },
    } as Tool;
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [rewrite],
      codeMode: { enabled: false },
      contextManager,
    });
    const session = new InMemorySession("s1", dir);
    assert.equal(
      await runtime.runAgentTurn("go", session, new AbortController().signal),
      "done",
    );
    assert.match(requests[0], /rule v1/);
    assert.match(
      requests[1],
      /rule version two/,
      "next build includes the mid-turn instruction change",
    );
    const baselines = session.events.filter(
      (e: any) => e.type === "instruction_baseline",
    );
    assert.equal(baselines.length, 2, "one freeze plus one recorded update");
    const file = join(dir, "AGENTS.md");
    const update = (baselines[1] as any).updates[0];
    assert.deepEqual(update.values, [
      `Instructions from: ${file}\nrule version two`,
    ]);
    assert.deepEqual(update.sources, { [file]: "rule version two" });
    assert.equal(typeof update.text, "string");
    assert.match(update.text, /rule version two/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The goal tool stays advertised for the whole session so creating or
// clearing a goal cannot rewrite the leading tool declaration and invalidate
// the cached prefix; only the question tool depends on an interactive bridge.
test("provider tools keep goal advertised and gate only question on the bridge", async () => {
  const { goalTool, questionTool, readTool } =
    await import("../../dist/tools/index.js");
  const runtime = new AgentRuntime({
    provider: new FakeProvider([{ text: "done" }]),
    tools: [readTool, goalTool, questionTool],
    codeMode: { enabled: false },
  });
  const names = () => runtime.providerTools().map((t) => t.definition.name);
  assert.deepEqual(names(), ["read", "goal"]);

  runtime.setGoal("ship the feature");
  assert.deepEqual(names(), ["read", "goal"]);

  runtime.clearGoal();
  assert.deepEqual(names(), ["read", "goal"]);

  const interactive = new AgentRuntime({
    provider: new FakeProvider([{ text: "done" }]),
    tools: [readTool, goalTool, questionTool],
    codeMode: { enabled: false },
    questions: {
      ask: async () => ({ answers: [] }),
    } as never,
  });
  assert.deepEqual(
    interactive.providerTools().map((t) => t.definition.name),
    ["read", "goal", "question"],
  );
});
