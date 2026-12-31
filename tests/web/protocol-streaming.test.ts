// web protocol: streaming, replay, reconnect, and queued input
import { test } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import {
  InMemorySession,
  JsonlSessionStore,
} from "../../dist/sessions/store.js";
import {
  buildRuntime,
  start,
  Client,
  waitUntil,
  assistantTextOf,
  waitForEvent,
  historyMessages,
  StreamingProvider,
  GatedProvider,
  SlowFlushSession,
  gatedTool,
  echoTool,
  userTexts,
  tempWorkspace,
} from "./protocol-harness.ts";

test("a streamed reply arrives as ordered deltas before turn_end", async () => {
  const built = buildRuntime([], { provider: new StreamingProvider() });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    const hello = await client.waitFor("hello");
    assert.equal(hello.sessionId, built.session.id);
    assert.equal(hello.model, "fake-model");
    assert.equal(hello.readOnly, false);
    assert.equal(typeof hello.nativePicker, "boolean");

    client.send({ type: "input", text: "ping" });
    await client.waitFor("turn_end");

    const deltas = client.messages
      .filter((m) => m.type === "event" && m.event.type === "assistant_delta")
      .map((m) => m.event.text);
    assert.deepEqual(deltas, ["hel", "lo"]);

    const turnEndIndex = client.messages.findIndex(
      (m) => m.type === "turn_end",
    );
    let lastDeltaIndex = -1;
    client.messages.forEach((m, index) => {
      if (m.type === "event" && m.event.type === "assistant_delta") {
        lastDeltaIndex = index;
      }
    });
    assert.ok(lastDeltaIndex >= 0 && lastDeltaIndex < turnEndIndex);

    const prompts = client.messages
      .filter((m) => m.type === "user_input")
      .map((m) => m.text);
    assert.deepEqual(prompts, ["ping"]);
  } finally {
    client.close();
    await server.close();
  }
});

test("a tool call reaches the browser as card events in order", async () => {
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "t1", name: "echo", arguments: { text: "hi" } }] },
      { text: "all done" },
    ],
    { tools: [echoTool()] },
  );
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "run the echo tool" });
    await client.waitFor("turn_end");

    const kinds = client.messages
      .filter((m) => m.type === "event")
      .map((m) => m.event.type)
      .filter((t) => t.startsWith("tool_"));
    assert.deepEqual(kinds, [
      "tool_call",
      "tool_output",
      "tool_output",
      "tool_result",
    ]);

    const call = client.messages.find(
      (m) => m.type === "event" && m.event.type === "tool_call",
    );
    assert.equal(call.event.id, "t1");
    assert.equal(call.event.name, "echo");
    assert.deepEqual(call.event.args, { text: "hi" });

    const output = client.messages
      .filter((m) => m.type === "event" && m.event.type === "tool_output")
      .map((m) => m.event.text)
      .join("");
    assert.equal(output, "first chunk\nsecond chunk\n");

    const result = client.messages.find(
      (m) => m.type === "event" && m.event.type === "tool_result",
    );
    assert.equal(result.event.toolCallId, "t1");
    assert.match(result.event.content, /echoed/);
  } finally {
    client.close();
    await server.close();
  }
});

test("a reconnecting client replays the active turn exactly once", async () => {
  const slow = gatedTool();
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "r1", name: "slow", arguments: {} }] },
      { text: "done" },
    ],
    { tools: [slow.tool] },
  );
  const server = await start(built);
  const a = new Client(server.wsUrl);
  let b: Client | undefined;
  let c: Client | undefined;
  try {
    await a.open();
    a.send({ type: "input", text: "start" });
    const approval = await a.waitFor("approval_request");
    a.send({
      type: "approval",
      id: approval.id,
      turnId: approval.turnId,
      decision: "approve",
    });
    await waitForEvent(a, "tool_output");
    a.close();

    b = new Client(server.wsUrl);
    await b.open();
    const hello = await b.waitFor("hello");
    assert.deepEqual(historyMessages(hello.history), []);

    const replay = await b.waitFor("replay");
    assert.ok(replay.turnId > 0);
    assert.deepEqual(replay.prompts, ["start"]);
    assert.deepEqual(
      replay.events
        .filter((e: any) => e.type.startsWith("tool_"))
        .map((e: any) => e.type),
      ["tool_call", "tool_output"],
    );
    assert.deepEqual(
      replay.events
        .filter((e: any) => e.type === "tool_output")
        .map((e: any) => e.text),
      ["chunk\n"],
    );

    // The approval was answered before the drop; nothing prompts again.
    b.send({ type: "list_sessions" });
    await b.waitFor("sessions");
    assert.ok(!b.messages.some((m) => m.type === "approval_request"));

    slow.open();
    await b.waitFor("turn_end");

    const replayedKinds = replay.events
      .filter((e: any) => e.type.startsWith("tool_"))
      .map((e: any) => e.type);
    const liveKinds = b.messages
      .filter((m) => m.type === "event")
      .map((m) => m.event)
      .filter((e: any) => e.type.startsWith("tool_"))
      .map((e: any) => e.type);
    assert.deepEqual(
      [...replayedKinds, ...liveKinds],
      ["tool_call", "tool_output", "tool_result"],
      "each tool event arrives once",
    );
    assert.equal(assistantTextOf(b), "done");

    // turn_end releases the buffer; a late joiner renders the turn from the
    // session history and receives no replay.
    c = new Client(server.wsUrl);
    await c.open();
    const lateHello = await c.waitFor("hello");
    assert.deepEqual(
      historyMessages(lateHello.history).map((e: any) => e.type),
      ["user_message", "assistant_message", "tool_result", "assistant_message"],
    );
    c.send({ type: "list_sessions" });
    await c.waitFor("sessions");
    assert.ok(!c.messages.some((m) => m.type === "replay"));
  } finally {
    slow.open();
    a.close();
    b?.close();
    c?.close();
    await server.close();
  }
});

test("the browser refuses a session held by another process", async () => {
  const storeRoot = tempWorkspace("web-store-");
  const workspace = tempWorkspace("web-workspace-");
  const store = new JsonlSessionStore({ rootDir: storeRoot, lockReclaimMs: 5 });
  const held = store.create(workspace, "fake", "held");
  held.appendMessage({
    role: "user",
    content: [{ type: "text", text: "held elsewhere" }],
  });
  await held.flush();
  held.releaseLock();

  const holder = spawn(
    process.execPath,
    [
      resolve("tests/fixtures/hold-session-lock.mjs"),
      join(storeRoot, "held.jsonl.lock"),
      "held",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  await once(holder.stdout!, "data");
  try {
    const built = buildRuntime([], {
      workspace,
      session: store.create(workspace, "fake", "server"),
    });
    const server = await start(built, { store });
    const client = new Client(server.wsUrl);
    try {
      await client.open();
      const hello = await client.waitFor("hello");
      client.send({ type: "resume_session", id: "held" });
      const error = await client.waitForNext("error");
      assert.match(error.message, new RegExp(`PID ${holder.pid}`));
      assert.notEqual(hello.sessionId, "held");
    } finally {
      client.close();
      await server.close();
    }
  } finally {
    holder.kill("SIGKILL");
    await once(holder, "exit");
  }
});

test("a pending approval returns to the reconnecting client", async () => {
  const slow = gatedTool();
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "p1", name: "slow", arguments: {} }] },
      { text: "done" },
    ],
    { tools: [slow.tool] },
  );
  const server = await start(built, { approvalGraceMs: 5_000 });
  const a = new Client(server.wsUrl);
  let b: Client | undefined;
  try {
    await a.open();
    a.send({ type: "input", text: "start" });
    const first = await a.waitFor("approval_request");
    a.close();

    b = new Client(server.wsUrl);
    await b.open();
    const again = await b.waitFor("approval_request");
    assert.equal(again.id, first.id, "the same pending prompt returns");

    b.send({
      type: "approval",
      id: again.id,
      turnId: again.turnId,
      decision: "approve",
    });
    await waitForEvent(b, "tool_output");
    slow.open();
    await b.waitFor("turn_end");

    const result = b.messages.find(
      (m) => m.type === "event" && m.event.type === "tool_result",
    );
    assert.equal(result.event.content, "finished");
    assert.ok(!result.event.isError);
  } finally {
    slow.open();
    a.close();
    b?.close();
    await server.close();
  }
});

test("input during the closing flush is not stranded", async () => {
  const provider = new GatedProvider();
  provider.open();
  const workspace = tempWorkspace("web-ws-");
  const session = new SlowFlushSession(
    new InMemorySession("slow", workspace, "gated"),
  );
  const built = buildRuntime([], { provider, session, workspace });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "first" });
    await waitUntil(() => session.flushCount === 1, "the closing flush");

    client.send({ type: "input", text: "during flush" });
    await waitUntil(
      () => client.messages.some((m) => m.type === "input_queued"),
      "the queued input",
    );
    session.release();
    await client.waitFor("turn_end");

    assert.equal(provider.requests.length, 2);
    const userTexts = provider.requests[1].messages
      .filter((m) => m.role === "user")
      .map((m) =>
        Array.isArray(m.content)
          ? m.content.map((p: any) => p.text ?? "").join("")
          : String(m.content ?? ""),
      );
    assert.deepEqual(userTexts, ["first", "during flush"]);
    assert.equal(
      client.messages.filter((m) => m.type === "turn_end").length,
      1,
    );
  } finally {
    client.close();
    await server.close();
  }
});

test("two tabs share events and only the controller may drive", async () => {
  const built = buildRuntime([
    { text: "from controller" },
    { text: "from new controller" },
  ]);
  const server = await start(built);
  const a = new Client(server.wsUrl);
  const b = new Client(server.wsUrl);
  try {
    await a.open();
    const helloA = await a.waitFor("hello");
    assert.equal(helloA.readOnly, false);

    await b.open();
    const helloB = await b.waitFor("hello");
    assert.equal(helloB.readOnly, true);

    a.send({ type: "input", text: "hello" });
    await a.waitFor("turn_end");
    // turn_end is ordered after the reply on the same socket, so once the
    // viewer sees it, its transcript text is complete.
    await b.waitFor("turn_end");
    assert.equal(assistantTextOf(a), "from controller");
    assert.equal(assistantTextOf(b), "from controller");
    for (const client of [a, b]) {
      const prompts = client.messages
        .filter((m) => m.type === "user_input")
        .map((m) => m.text);
      assert.deepEqual(prompts, ["hello"], "both tabs see the prompt");
    }

    b.send({ type: "input", text: "sneaky" });
    const refused = await b.waitForNext("error");
    assert.match(refused.message, /read-only viewer/);

    a.close();
    const control = await b.waitForNext("control");
    assert.equal(control.readOnly, false);

    b.send({ type: "input", text: "now allowed" });
    await b.waitForNext("turn_end");
    const replies = b.messages
      .filter((m) => m.type === "event" && m.event.type === "assistant_text")
      .map((m) => m.event.text);
    assert.deepEqual(replies, ["from controller", "from new controller"]);
  } finally {
    a.close();
    b.close();
    await server.close();
  }
});

test("mid-turn input is queued and delivered in order", async () => {
  const provider = new GatedProvider();
  const built = buildRuntime([], { provider });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "first" });
    await client.waitFor("turn_start");
    await waitUntil(
      () => provider.requests.length === 1,
      "the first model request",
    );

    client.send({ type: "input", text: "queued one" });
    const q1 = await client.waitForNext("input_queued");
    assert.equal(q1.text, "queued one");
    client.send({ type: "input", text: "queued two" });
    const q2 = await client.waitForNext("input_queued");
    assert.equal(q2.text, "queued two");

    provider.open();
    await client.waitFor("turn_end");

    assert.equal(provider.requests.length, 2);
    const userTexts = provider.requests[1].messages
      .filter((m) => m.role === "user")
      .map((m) =>
        Array.isArray(m.content)
          ? m.content.map((p: any) => p.text ?? "").join("")
          : String(m.content ?? ""),
      );
    assert.deepEqual(userTexts, ["first", "queued one", "queued two"]);

    const replies = client.messages
      .filter((m) => m.type === "event" && m.event.type === "assistant_text")
      .map((m) => m.event.text);
    assert.deepEqual(replies, ["reply 1", "reply 2"]);
    const prompts = client.messages
      .filter((m) => m.type === "user_input")
      .map((m) => m.text);
    assert.deepEqual(prompts, ["first", "queued one", "queued two"]);
    assert.equal(
      client.messages.filter((m) => m.type === "turn_end").length,
      1,
      "one turn_end covers the queued work",
    );
  } finally {
    client.close();
    await server.close();
  }
});

test("undelivered queued input can be recalled for editing", async () => {
  const provider = new GatedProvider();
  const built = buildRuntime([], { provider });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "first" });
    await client.waitFor("turn_start");
    await waitUntil(
      () => provider.requests.length === 1,
      "the first model request",
    );

    client.send({ type: "input", text: "keep me", steer: true });
    const q1 = await client.waitForNext("input_queued");
    assert.equal(q1.steer, true);
    client.send({ type: "input", text: "recall me" });
    await client.waitForNext("input_queued");

    client.send({ type: "recall_input", text: "recall me" });
    const recalled = await client.waitForNext("input_recalled");
    assert.equal(recalled.text, "recall me");

    client.send({ type: "recall_input" });
    const newest = await client.waitForNext("input_recalled");
    assert.equal(newest.text, "keep me");

    provider.open();
    await client.waitFor("turn_end");
    assert.equal(provider.requests.length, 1, "recalled text never delivered");
  } finally {
    client.close();
    await server.close();
  }
});

test("recall of already delivered input fails", async () => {
  const provider = new GatedProvider();
  const built = buildRuntime([], { provider });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "first" });
    await client.waitFor("turn_start");
    await waitUntil(
      () => provider.requests.length === 1,
      "the first model request",
    );

    client.send({ type: "input", text: "late one" });
    await client.waitForNext("input_queued");
    provider.open();
    await client.waitFor("turn_end");

    client.send({ type: "recall_input", text: "late one" });
    const failed = await client.waitForNext("input_recall_failed");
    assert.equal(failed.text, "late one");
  } finally {
    client.close();
    await server.close();
  }
});
