// Regression for M1: concurrent `execute` runs shared one mutable run slot, so
// inner calls could read another run's atomContext/parentCallId and images
// could land in the wrong run's ToolResult.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";
import type { Tool, ToolContext } from "../../dist/tools/types.js";

type Channel<T> = {
  push(value: T): void;
  take(): Promise<T>;
};

function channel<T>(): Channel<T> {
  const items: T[] = [];
  const waiters: Array<(value: T) => void> = [];
  return {
    push(value) {
      const waiter = waiters.shift();
      if (waiter) waiter(value);
      else items.push(value);
    },
    take() {
      const item = items.shift();
      if (item !== undefined) return Promise.resolve(item);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

type Arrival = {
  id: string;
  value: string;
  context: ToolContext;
  release: () => void;
};

function gatedTool(arrivals: Channel<Arrival>): Tool {
  return {
    definition: {
      name: "gated",
      description: "Controlled async inner tool",
      parameters: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
      },
    },
    async execute(call, ctx) {
      const value = String((call.arguments as { value?: unknown }).value ?? "");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      arrivals.push({ id: call.id, value, context: ctx, release });
      await gate;
      return {
        toolCallId: call.id,
        name: "gated",
        content: value,
        images: [{ data: `image-${value}`, mime: "image/png" }],
      };
    },
  };
}

const scriptA =
  'const a1 = await tools.gated({ value: "A1" }); const a2 = await tools.gated({ value: "A2" }); return [a1, a2];';
const scriptB =
  'const b1 = await tools.gated({ value: "B1" }); const b2 = await tools.gated({ value: "B2" }); return [b1, b2];';

function jobFor(btm: BackgroundTaskManager, code: string) {
  const job = btm
    .list()
    .find(
      (task) =>
        task.type === "codemode" && task.recovery?.params?.code === code,
    );
  assert.ok(job, `code mode job for ${code}`);
  return job;
}

test("two concurrent execute runs keep their own context, inner ids, and images", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-concurrent-"));
  const arrivals = channel<Arrival>();
  const btm = new BackgroundTaskManager();
  const provider = new FakeProvider([
    {
      toolCalls: [
        { id: "outer-a", name: "execute", arguments: { code: scriptA } },
        { id: "outer-b", name: "execute", arguments: { code: scriptB } },
      ],
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [gatedTool(arrivals)],
    backgroundTasks: btm,
  });
  const session = new InMemorySession("s1", dir);
  const controller = new AbortController();
  const turn = runtime.runAgentTurn("go", session, controller.signal);
  const seen: Arrival[] = [];
  const take = async () => {
    const arrival = await arrivals.take();
    seen.push(arrival);
    return arrival;
  };

  try {
    const first = await take();
    const second = await take();
    const a1 = first.value === "A1" ? first : second;
    const b1 = first.value === "B1" ? first : second;
    assert.equal(a1.value, "A1", "both runs reached their first inner call");
    assert.equal(b1.value, "B1");
    assert.match(a1.id, /^outer-a::inner::/);
    assert.match(b1.id, /^outer-b::inner::/);
    assert.notEqual(
      a1.context.codeModeImages,
      b1.context.codeModeImages,
      "one image sink per run",
    );
    assert.notEqual(a1.context.signal, b1.context.signal, "one signal per run");

    // Run A resumes while run B is still inside its first call.
    a1.release();
    const a2 = await take();
    assert.equal(a2.value, "A2");
    assert.match(a2.id, /^outer-a::inner::/, "inner id namespaced under run A");
    assert.equal(
      a2.context.signal,
      a1.context.signal,
      "run A keeps its signal",
    );
    assert.equal(
      a2.context.codeModeImages,
      a1.context.codeModeImages,
      "run A keeps its image sink",
    );

    // Let run A finish completely before run B continues: A's cleanup must not
    // clear B's context.
    const aJob = jobFor(btm, scriptA);
    a2.release();
    await btm.wait(aJob.id, 2000);

    b1.release();
    const b2 = await take();
    assert.equal(b2.value, "B2");
    assert.match(
      b2.id,
      /^outer-b::inner::/,
      "inner id still namespaced under run B",
    );
    assert.equal(
      b2.context.signal,
      b1.context.signal,
      "run B keeps its signal",
    );
    assert.equal(
      b2.context.codeModeImages,
      b1.context.codeModeImages,
      "run B keeps its image sink",
    );
    b2.release();
    await turn;
  } finally {
    for (const arrival of seen) arrival.release();
    controller.abort();
    await turn.catch(() => {});
  }

  const toolMessages = session.messages.filter((m) => m.role === "tool");
  const messageFor = (id: string) =>
    toolMessages.find((m) => m.role === "tool" && m.toolCallId === id)!;
  assert.deepEqual(
    messageFor("outer-a").images?.map((image) => image.data),
    ["image-A1", "image-A2"],
    "run A delivers only its own images",
  );
  assert.deepEqual(
    messageFor("outer-b").images?.map((image) => image.data),
    ["image-B1", "image-B2"],
    "run B delivers only its own images",
  );
});

test("a background run finishing does not clear a foreground run's context", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-concurrent-bg-"));
  const arrivals = channel<Arrival>();
  const btm = new BackgroundTaskManager();
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "outer-a",
          name: "execute",
          arguments: { code: scriptA, background: true },
        },
      ],
    },
    {
      toolCalls: [
        { id: "outer-b", name: "execute", arguments: { code: scriptB } },
      ],
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [gatedTool(arrivals)],
    backgroundTasks: btm,
  });
  const session = new InMemorySession("s1", dir);
  const controller = new AbortController();
  const turn = runtime.runAgentTurn("go", session, controller.signal);
  const seen: Arrival[] = [];
  const take = async () => {
    const arrival = await arrivals.take();
    seen.push(arrival);
    return arrival;
  };

  try {
    const first = await take();
    const second = await take();
    const a1 = first.value === "A1" ? first : second;
    const b1 = first.value === "B1" ? first : second;
    assert.equal(a1.value, "A1", "background run started");
    assert.equal(
      b1.value,
      "B1",
      "foreground run started while background runs",
    );

    a1.release();
    const a2 = await take();
    assert.equal(a2.value, "A2");
    assert.match(
      a2.id,
      /^outer-a::inner::/,
      "background run keeps its own ids",
    );
    assert.equal(a2.context.signal, a1.context.signal);
    assert.equal(a2.context.codeModeImages, a1.context.codeModeImages);

    const aJob = jobFor(btm, scriptA);
    a2.release();
    await btm.wait(aJob.id, 2000);

    b1.release();
    const b2 = await take();
    assert.equal(b2.value, "B2");
    assert.match(
      b2.id,
      /^outer-b::inner::/,
      "foreground run is intact after the background run finished",
    );
    assert.equal(b2.context.signal, b1.context.signal);
    assert.equal(b2.context.codeModeImages, b1.context.codeModeImages);
    b2.release();
    await turn;
  } finally {
    for (const arrival of seen) arrival.release();
    controller.abort();
    await turn.catch(() => {});
  }

  const foreground = session.messages.find(
    (m) => m.role === "tool" && m.toolCallId === "outer-b",
  );
  assert.ok(foreground && foreground.role === "tool");
  assert.deepEqual(
    foreground.images?.map((image) => image.data),
    ["image-B1", "image-B2"],
  );
});
