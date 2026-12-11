import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Message,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "../../dist/types.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { readTool, todoTool } from "../../dist/tools/index.js";
import { TodoStore } from "../../dist/runtime/todos.js";

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "loop-recovery-"));
  writeFileSync(join(dir, "a.txt"), "hello\n");
  return dir;
}

function session(dir: string, id = "s1"): InMemorySession {
  return new InMemorySession(id, dir);
}

function streamError(): Error {
  return new Error("PROVIDER_CONNECTION_FAILED");
}

class ThrowAfterChunksProvider implements ProviderAdapter {
  readonly id = "throw-after-chunks";
  calls = 0;
  private index = 0;
  private responses: Array<{ text?: string }>;
  private throwAfterChunks: number;
  private chunkSize: number;

  constructor(
    responses: Array<{ text?: string }>,
    throwAfterChunks: number,
    chunkSize = 8,
  ) {
    this.responses = responses;
    this.throwAfterChunks = throwAfterChunks;
    this.chunkSize = chunkSize;
  }

  async generate(): Promise<ModelResponse> {
    throw new Error("generate not supported");
  }

  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.calls += 1;
    const call = this.calls;
    const response = this.responses[this.index++] ?? { text: "" };
    const shouldThrow = call === 1;
    const text = response.text ?? "";
    const chunkSize = Math.max(1, this.chunkSize);
    let emitted = 0;

    for (let i = 0; i < text.length; i += chunkSize) {
      if (shouldThrow && emitted >= this.throwAfterChunks) throw streamError();
      yield { type: "text", text: text.slice(i, i + chunkSize) };
      emitted++;
    }
    if (shouldThrow && emitted >= this.throwAfterChunks) throw streamError();

    yield {
      type: "done",
      response: {
        message: {
          role: "assistant",
          content: text ? [{ type: "text", text }] : undefined,
        },
        toolCalls: [],
        finishReason: "stop",
      },
    };
  }
}

function userText(message: Message): string {
  if (message.role !== "user") return "";
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

function assistantText(message: Message): string {
  if (message.role !== "assistant") return "";
  return (message.content ?? [])
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

async function withTimeout<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test("intermittent empty responses do not consume tool progress budgets", async () => {
  const dir = workspace();
  const provider = new FakeProvider([
    { text: "" },
    { toolCalls: [{ id: "c1", name: "read", arguments: { path: "a.txt" } }] },
    { text: "" },
    { toolCalls: [{ id: "c2", name: "read", arguments: { path: "a.txt" } }] },
    { text: "" },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool],
  });
  const result = await runtime.runAgentTurn(
    "go",
    session(dir),
    new AbortController().signal,
  );
  assert.equal(result, "done");
});

test("finishReason error retries once then throws PROVIDER_RESPONSE_ERROR", async () => {
  let calls = 0;
  const provider: ProviderAdapter = {
    id: "always-error",
    async generate(): Promise<ModelResponse> {
      calls++;
      return {
        message: { role: "assistant", content: [] },
        toolCalls: [],
        finishReason: "error",
      };
    },
  };
  const runtime = new AgentRuntime({ provider, tools: [] });
  await assert.rejects(
    runtime.runAgentTurn(
      "go",
      session(workspace()),
      new AbortController().signal,
    ),
    /PROVIDER_RESPONSE_ERROR/,
  );
  assert.equal(calls, 2);
});

test("mid-stream provider drop retries before tokens", async () => {
  const provider = new ThrowAfterChunksProvider(
    [{ text: "unused" }, { text: "done" }],
    0,
    4,
  );
  const runtime = new AgentRuntime({ provider, tools: [] });
  const result = await runtime.runAgentTurn(
    "go",
    session(workspace()),
    new AbortController().signal,
  );
  assert.equal(result, "done");
});

test("mid-stream provider drop preserves partial output and continues", async () => {
  const provider = new ThrowAfterChunksProvider(
    [{ text: "partial-half" }, { text: "continued" }],
    1,
    8,
  );
  const runtime = new AgentRuntime({ provider, tools: [] });
  const s = session(workspace());
  const result = await runtime.runAgentTurn(
    "go",
    s,
    new AbortController().signal,
  );

  assert.equal(result, "continued");
  assert.ok(s.messages.some((m) => assistantText(m).includes("partial")));
  assert.ok(
    s.messages.some((m) => userText(m).toLowerCase().includes("interrupted")),
  );
});

test("session budget stops after pending tool results are recorded", async () => {
  const dir = workspace();
  const provider = new FakeProvider([
    {
      toolCalls: [{ id: "c1", name: "read", arguments: { path: "a.txt" } }],
      usage: { input: 60, output: 5 },
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool],
    maxTokensPerSession: 50,
  });
  const s = session(dir);
  const result = await runtime.runAgentTurn(
    "go",
    s,
    new AbortController().signal,
  );

  assert.equal(result, "TOKEN_BUDGET_REACHED");
  assert.ok(
    s.messages.some(
      (m) => m.role === "tool" && m.name === "read" && m.toolCallId === "c1",
    ),
  );
});

test("resumed history gets synthetic results for dangling tool calls", async () => {
  const dir = workspace();
  const provider = new FakeProvider([{ text: "done" }]);
  const runtime = new AgentRuntime({ provider, workspace: dir, tools: [] });
  const s = session(dir);
  s.messages.push(
    { role: "user", content: [{ type: "text", text: "old" }] },
    {
      role: "assistant",
      content: [{ type: "text", text: "checking" }],
      toolCalls: [{ id: "x1", name: "read", arguments: { path: "a.txt" } }],
    },
  );

  await runtime.runAgentTurn("go", s, new AbortController().signal);

  const assistantIndex = s.messages.findIndex(
    (m) => m.role === "assistant" && m.toolCalls?.some((c) => c.id === "x1"),
  );
  assert.ok(assistantIndex >= 0);
  const synthetic = s.messages[assistantIndex + 1];
  assert.ok(synthetic);
  assert.equal(synthetic.role, "tool");
  if (synthetic.role !== "tool") return;
  assert.equal(synthetic.toolCallId, "x1");
  assert.equal(synthetic.name, "read");
  assert.equal(synthetic.isError, true);
  assert.match(synthetic.content, /INTERRUPTED/);
});

test("todo completion gate does not require todoTouchedThisTurn", async () => {
  const dir = workspace();
  const todoStore = new TodoStore([
    { content: "open task", status: "pending" },
  ]);
  const provider = new FakeProvider([
    { text: "one" },
    { text: "two" },
    { text: "three" },
    { text: "four" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [todoTool],
    todoStore,
  });
  const result = await runtime.runAgentTurn(
    "go",
    session(dir),
    new AbortController().signal,
  );

  assert.equal(result, "four");
  assert.equal(provider.calls, 4);
});

test("extension continue requests are capped", async () => {
  let calls = 0;
  const provider: ProviderAdapter = {
    id: "always-continue",
    async generate(): Promise<ModelResponse> {
      calls++;
      return {
        message: { role: "assistant", content: [{ type: "text", text: "x" }] },
        toolCalls: [],
        finishReason: "stop",
      };
    },
  };
  const runtime = new AgentRuntime({
    provider,
    tools: [],
    extensionDispatch: (event) => {
      if (event === "turn_end" || event === "agent_before_settle") {
        return [{ continue: true }];
      }
      return [];
    },
  });
  const result = await withTimeout(
    runtime.runAgentTurn(
      "go",
      session(workspace()),
      new AbortController().signal,
    ),
    5000,
  );

  assert.equal(result, "x");
  assert.ok(calls <= 13, `calls=${calls}`);
});

test("identical consecutive tool batches are blocked and repeated blocks stop", async () => {
  const dir = workspace();
  let calls = 0;
  const provider: ProviderAdapter = {
    id: "repeat",
    async generate(): Promise<ModelResponse> {
      calls++;
      return {
        message: { role: "assistant", content: [] },
        toolCalls: [
          { id: `c${calls}`, name: "read", arguments: { path: "a.txt" } },
        ],
        finishReason: "tool_calls",
      };
    },
  };
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool],
  });
  const s = session(dir);
  const result = await withTimeout(
    runtime.runAgentTurn("go", s, new AbortController().signal),
    5000,
  );

  assert.equal(typeof result, "string");
  assert.ok(calls <= 10, `calls=${calls}`);
  assert.ok(
    s.messages.some(
      (m) =>
        m.role === "tool" &&
        m.isError === true &&
        m.content.includes("REPEATED_TOOL_CALL"),
    ),
  );
});
