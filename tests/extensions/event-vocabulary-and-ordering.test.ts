// Contract tests for ticket 06 (event vocabulary and ordering).
//
// Seams under test:
//   - ExtensionLoader.loadAll()/lifecycleEvents(): lifecycle event order and
//     sibling broadcast. Catches load/activate inversion and lost broadcasts;
//     misses TUI-level dispatch ordering.
//   - AgentRuntime with FakeProvider and TurnRecorder.extensionDispatch: the
//     typed turn vocabulary and awaited handler completion. Catches missing
//     events and fire-and-forget dispatch in the agent loop.
//   - ExtensionLoader.dispatchEvent(): host-owned events reach subscribers and
//     awaited handlers settle before dispatch resolves. Catches a dropped event
//     or a reintroduced fire-and-forget path without inspecting source text.
//
// Each test names the failure it pins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ExtensionLoader } from "../../dist/extensions/loader.js";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { TurnRecorder } from "../../dist/agent/turn-recorder.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { bashTool } from "../../dist/tools/index.js";
import type { Tool } from "../../dist/tools/types.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "atom-lite-events-"));
}

const emitTool: Tool = {
  definition: {
    name: "emit",
    description: "emit output",
    parameters: { type: "object", properties: {} },
  },
  async execute(call, ctx) {
    ctx.onToolOutput?.(call, "stdout", "chunk");
    return { toolCallId: call.id, name: call.name, content: "ok" };
  },
};

test("a fake turn emits every typed turn event", async () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, "a.txt"), "hi\n");
    const provider = new FakeProvider([
      {
        toolCalls: [
          { id: "c1", name: "bash", arguments: { command: "echo hi" } },
        ],
      },
      { text: "done" },
    ]);
    const seen = new Set<string>();
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [bashTool],
      mode: "yolo",
      extensionDispatch: async (event) => {
        seen.add(event);
        return [];
      },
    });
    const session = new InMemorySession("s1", dir);
    await runtime.runAgentTurn("go", session, new AbortController().signal);

    for (const name of [
      "turn_start",
      "context_build",
      "before_provider_request",
      "after_provider_response",
      "message_start",
      "message_end",
      "tool_call",
      "tool_execution_start",
      "tool_execution_update",
      "tool_execution_end",
      "tool_result",
      "turn_end",
      "agent_before_settle",
      "agent_settled",
    ]) {
      assert.ok(seen.has(name), `turn did not emit ${name}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("message_start handler settles before the assistant message is recorded", async () => {
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const appended: unknown[] = [];
  const recorder = new TurnRecorder({
    session: { appendMessage: (message) => appended.push(message) },
    extensionDispatch: async (event) => {
      if (event === "message_start") {
        started();
        await gate;
      }
      return [];
    },
  });

  const pending = recorder.recordAssistant(
    {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "hi" }],
      } as any,
    },
    "hi",
  );
  await startedPromise;
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.equal(
    settled,
    false,
    "recordAssistant advanced while message_start handler was pending",
  );

  release();
  await pending;
  assert.equal(appended.length, 1);
});

test("tool_execution_update handler settles before the turn advances", async () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, "a.txt"), "hi\n");
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = new FakeProvider([
      {
        toolCalls: [
          { id: "c1", name: "bash", arguments: { command: "echo hi" } },
        ],
      },
      { text: "done" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [bashTool],
      mode: "yolo",
      extensionDispatch: async (event) => {
        if (event === "tool_execution_update") {
          started();
          await gate;
        }
        return [];
      },
    });
    const session = new InMemorySession("s1", dir);
    const pending = runtime.runAgentTurn(
      "go",
      session,
      new AbortController().signal,
    );

    await startedPromise;
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.equal(
      settled,
      false,
      "turn advanced while tool_execution_update handler was pending",
    );

    release();
    assert.equal(await pending, "done");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a slow tool_execution_update handler does not delay the next provider request but settles before the turn", async () => {
  const dir = tempDir();
  try {
    const requestSentAt: number[] = [];
    let updatePending = false;
    let updateFinishedAt = 0;
    let secondRequestWhileUpdatePending = false;
    const provider = new FakeProvider([], {
      respond() {
        requestSentAt.push(Date.now());
        if (requestSentAt.length === 1) {
          return {
            toolCalls: [{ id: "c1", name: "emit", arguments: {} }],
          };
        }
        if (requestSentAt.length === 2) {
          secondRequestWhileUpdatePending = updatePending;
        }
        return { text: "done" };
      },
    });
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [emitTool],
      mode: "yolo",
      extensionDispatch: async (event) => {
        if (event === "tool_execution_update") {
          updatePending = true;
          await new Promise<void>((resolve) => setTimeout(resolve, 200));
          updatePending = false;
          updateFinishedAt = Date.now();
        }
        return [];
      },
    });

    const result = await runtime.runAgentTurn(
      "go",
      new InMemorySession("s1", dir),
      new AbortController().signal,
    );

    assert.equal(result, "done");
    assert.equal(secondRequestWhileUpdatePending, true);
    assert.ok(updateFinishedAt > 0, "slow update handler never ran");
    assert.ok(
      requestSentAt[1]! < updateFinishedAt,
      `second request waited for update handler: request=${requestSentAt[1]} updateFinished=${updateFinishedAt}`,
    );
    assert.equal(updatePending, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slow tool_result handlers run concurrently; per-result patches apply and recorded order stays in tool-call order", async () => {
  const dir = tempDir();
  try {
    const provider = new FakeProvider([
      {
        toolCalls: [
          { id: "c1", name: "emit", arguments: {} },
          { id: "c2", name: "emit", arguments: {} },
        ],
      },
      { text: "done" },
    ]);
    let c1Finished = false;
    let c2StartedBeforeC1Finished = false;
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [emitTool],
      mode: "yolo",
      extensionDispatch: async (event, payload) => {
        if (event !== "tool_result") return [];
        const id = payload.toolCallId as string;
        if (id === "c1") {
          await new Promise<void>((resolve) => setTimeout(resolve, 200));
          c1Finished = true;
        } else if (id === "c2") {
          c2StartedBeforeC1Finished = !c1Finished;
        }
        payload.content = `patched:${id}`;
        payload.details = { id };
        payload.structuredContent = { id };
        payload.isError = false;
        payload.usage = { id };
        return [];
      },
    });
    const session = new InMemorySession("s1", dir);

    const result = await runtime.runAgentTurn(
      "go",
      session,
      new AbortController().signal,
    );

    assert.equal(result, "done");
    assert.equal(c2StartedBeforeC1Finished, true);
    const toolMessages = session.messages.filter(
      (message) => message.role === "tool",
    );
    assert.deepEqual(
      toolMessages.map((message) => message.toolCallId),
      ["c1", "c2"],
    );
    assert.deepEqual(
      toolMessages.map((message) => message.content),
      ["patched:c1", "patched:c2"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("blocked results merge with concurrent exec results in tool-call order; terminate still returns", async () => {
  const dir = tempDir();
  try {
    const provider = new FakeProvider([
      {
        toolCalls: [
          { id: "c1", name: "emit", arguments: {} },
          { id: "c2", name: "emit", arguments: {} },
          { id: "c3", name: "emit", arguments: {} },
        ],
      },
      { text: "unused" },
    ]);
    let agentSettled = false;
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [emitTool],
      mode: "yolo",
      extensionDispatch: async (event, payload) => {
        if (event === "agent_settled") {
          agentSettled = true;
          return [];
        }
        if (event === "tool_call") {
          if (payload.toolCallId === "c1") return [{ block: true }];
          if (payload.toolCallId === "c3") return [{ terminate: true }];
          return [];
        }
        if (event === "tool_result") {
          payload.content = `patched:${payload.toolCallId}`;
        }
        return [];
      },
    });
    const session = new InMemorySession("s1", dir);

    const result = await runtime.runAgentTurn(
      "go",
      session,
      new AbortController().signal,
    );

    assert.equal(typeof result, "string");
    assert.equal(agentSettled, true);
    assert.equal(provider.calls, 1);
    const toolMessages = session.messages.filter(
      (message) => message.role === "tool",
    );
    assert.deepEqual(
      toolMessages.map((message) => message.toolCallId),
      ["c1", "c2", "c3"],
    );
    assert.equal(toolMessages[0]?.role, "tool");
    if (toolMessages[0]?.role === "tool") {
      assert.equal(toolMessages[0].content, "blocked by extension");
      assert.equal(toolMessages[0].isError, true);
    }
    assert.deepEqual(
      toolMessages
        .filter((message) => message.role === "tool")
        .slice(1)
        .map((message) => message.content),
      ["patched:c2", "patched:c3"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cancelled turns reject promptly without waiting for pending tool_execution_update dispatches", async () => {
  const dir = tempDir();
  try {
    let updateStarted!: () => void;
    const updateStartedPromise = new Promise<void>((resolve) => {
      updateStarted = resolve;
    });
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    const provider = new FakeProvider([
      { toolCalls: [{ id: "c1", name: "emit", arguments: {} }] },
      { text: "unused" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [emitTool],
      mode: "yolo",
      extensionDispatch: async (event) => {
        if (event === "tool_execution_update") {
          updateStarted();
          await updateGate;
        }
        return [];
      },
    });
    const controller = new AbortController();
    const pending = runtime.runAgentTurn(
      "go",
      new InMemorySession("s1", dir),
      controller.signal,
    );

    await updateStartedPromise;
    controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await assert.rejects(
        Promise.race([
          pending,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error("cancelled turn waited for update")),
              500,
            );
          }),
        ]),
        /USER_CANCELLED/,
      );
    } finally {
      if (timer) clearTimeout(timer);
      releaseUpdate();
      await pending.catch(() => {});
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extension_load is delivered before extension_activate, once per recipient", async () => {
  const dir = tempDir();
  const logA = join(dir, "a.log");
  const logB = join(dir, "b.log");
  try {
    const handler = (log: string) =>
      [
        'import { appendFileSync } from "node:fs";',
        `const log = ${JSON.stringify(log)};`,
        "export default (api) => {",
        '  api.on("extension_load", (event) => appendFileSync(log, `${event.extensionId}:load\\n`));',
        '  api.on("extension_activate", (event) => appendFileSync(log, `${event.extensionId}:activate\\n`));',
        "};",
        "",
      ].join("\n");
    writeFileSync(join(dir, "a.js"), handler(logA));
    writeFileSync(join(dir, "b.js"), handler(logB));

    const ordered: string[] = [];
    const loader = new ExtensionLoader({
      userDir: dir,
      agentDir: join(dir, "agent"),
      onLifecycleEvent: (event) => {
        if (
          event.type === "extension_load" ||
          event.type === "extension_activate"
        ) {
          ordered.push(`${event.extensionId}:${event.type}`);
        }
      },
    });
    await loader.loadAll();

    assert.deepEqual(ordered, [
      "a:extension_load",
      "a:extension_activate",
      "b:extension_load",
      "b:extension_activate",
    ]);
    const lines = (path: string) =>
      readFileSync(path, "utf8").trim().split("\n");
    assert.deepEqual(lines(logA), [
      "a:load",
      "a:activate",
      "b:load",
      "b:activate",
    ]);
    assert.deepEqual(lines(logB), [
      "a:load",
      "a:activate",
      "b:load",
      "b:activate",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sibling extension receives extension_error exactly once after commit", async () => {
  const dir = tempDir();
  const log = join(dir, "errors.log");
  try {
    writeFileSync(
      join(dir, "a-boom.js"),
      'export default () => { throw new Error("activation exploded"); };\n',
    );
    writeFileSync(
      join(dir, "b-watch.js"),
      [
        'import { appendFileSync } from "node:fs";',
        `const log = ${JSON.stringify(log)};`,
        "export default (api) => {",
        '  api.on("extension_error", (event) => appendFileSync(log, `${event.error ?? ""}\\n`));',
        "};",
        "",
      ].join("\n"),
    );

    const loader = new ExtensionLoader({
      userDir: dir,
      agentDir: join(dir, "agent"),
    });
    await loader.loadAll();

    assert.equal(loader.list().find((e) => e.id === "a-boom")?.status, "error");
    assert.equal(loader.loadedExtensions().length, 1);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
      "activation exploded",
    ]);
    const errors = loader
      .lifecycleEvents()
      .filter((event) => event.type === "extension_error");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].extensionId, "a-boom");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every host-owned event reaches a subscribed handler through dispatch", async () => {
  // Behavioural contract for ticket 06: the host events the agent loop does
  // not emit must still reach subscribers through the real dispatch seam.
  const dir = tempDir();
  const log = join(dir, "host-events.log");
  const hostEvents = [
    "session_start",
    "session_shutdown",
    "config_change",
    "session_end",
  ];
  try {
    writeFileSync(
      join(dir, "watcher.js"),
      [
        'import { appendFileSync } from "node:fs";',
        `const log = ${JSON.stringify(log)};`,
        "export default (api) => {",
        `  for (const type of ${JSON.stringify(hostEvents)}) {`,
        "    api.on(type, (event) => appendFileSync(log, `${event.type}\\n`));",
        "  }",
        "};",
        "",
      ].join("\n"),
    );
    const loader = new ExtensionLoader({
      userDir: dir,
      agentDir: join(dir, "agent"),
    });
    await loader.loadAll();
    for (const type of hostEvents.slice(0, 3) as any[]) {
      await loader.dispatchEvent(type, { type });
    }
    await loader.notifySessionEnd();

    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), hostEvents);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a slow config_change handler settles before dispatch resolves", async () => {
  // Behavioural replacement for the fire-and-forget source scan: a pending
  // handler must hold the dispatch open, not leak into a later turn.
  const dir = tempDir();
  const marker = join(dir, "settled");
  try {
    writeFileSync(
      join(dir, "slow.js"),
      [
        'import { writeFileSync } from "node:fs";',
        `const marker = ${JSON.stringify(marker)};`,
        "export default (api) => {",
        "  api.on('config_change', async () => {",
        "    await new Promise((resolve) => setTimeout(resolve, 15));",
        '    writeFileSync(marker, "done");',
        "  });",
        "};",
        "",
      ].join("\n"),
    );
    const loader = new ExtensionLoader({
      userDir: dir,
      agentDir: join(dir, "agent"),
    });
    await loader.loadAll();

    await loader.dispatchEvent("config_change", { type: "config_change" });
    assert.equal(
      readFileSync(marker, "utf8"),
      "done",
      "dispatch resolved before the handler settled",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
