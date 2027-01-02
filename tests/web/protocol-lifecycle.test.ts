// web protocol: lifecycle, limits, and approvals
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { once } from "node:events";
import { JsonlSessionStore } from "../../dist/sessions/store.js";
import {
  buildRuntime,
  start,
  Client,
  waitUntil,
  assistantTextOf,
  waitForEvent,
  FailingProvider,
  BurstProvider,
  AbortableProvider,
  mutatingTool,
  tempWorkspace,
} from "./protocol-harness.ts";

test("the controller stops a running turn", async () => {
  const provider = new AbortableProvider();
  const built = buildRuntime([], { provider });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");

    client.send({ type: "input", text: "long running turn" });
    await client.waitFor("turn_start");
    await waitUntil(() => provider.started, "the provider request");

    client.send({ type: "stop" });
    const stopping = await client.waitFor("turn_stopping");
    assert.equal(stopping.type, "turn_stopping");

    const end = await client.waitFor("turn_end");
    assert.equal(end.stopped, true);
    assert.ok(
      !client.messages.some((message) => message.type === "error"),
      "a cancelled turn is not reported as an error",
    );
  } finally {
    client.close();
    await server.close();
  }
});

test("turn_end flushes the session on the error path", async () => {
  const storeRoot = tempWorkspace("web-store-");
  const workspace = tempWorkspace("web-workspace-");
  const store = new JsonlSessionStore(storeRoot);
  const session = store.create(workspace, "fake");
  const built = buildRuntime([], {
    provider: new FailingProvider(),
    workspace,
    session,
  });
  const server = await start(built, { store });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "this will fail" });
    await client.waitFor("turn_end");

    const reloaded = store.resume(session.id)!;
    const text = reloaded.messages
      .filter((m) => m.role === "user")
      .map((m) => m.content[0].text)
      .join("\n");
    assert.match(text, /this will fail/);
  } finally {
    client.close();
    await server.close();
  }
});

test("the stylesheet keeps hidden elements hidden", async () => {
  const built = buildRuntime([{ text: "hi" }]);
  const server = await start(built);
  try {
    const css = await (
      await fetch(
        `http://127.0.0.1:${server.port}/styles.css?token=${server.token}`,
      )
    ).text();
    assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none/, "[hidden] wins");
  } finally {
    await server.close();
  }
});

test("oversized client messages are rejected without destabilising", async () => {
  const built = buildRuntime([{ text: "still here" }]);
  const server = await start(built, { maxMessageBytes: 1024 });
  const noisy = new Client(server.wsUrl);
  let healthy: Client | undefined;
  try {
    await noisy.open();
    const closed = once(noisy.ws, "close");
    noisy.send({ type: "input", text: "x".repeat(4096) });
    const [code] = (await closed) as [number];
    assert.equal(code, 1009);
    noisy.close();

    healthy = new Client(server.wsUrl);
    await healthy.open();
    const hello = await healthy.waitFor("hello");
    if (hello.readOnly) await healthy.waitFor("control");
    healthy.send({ type: "input", text: "ping" });
    await healthy.waitFor("turn_end");
    assert.equal(assistantTextOf(healthy), "still here");
  } finally {
    noisy.close();
    healthy?.close();
    await server.close();
  }
});

test("simultaneous connections are bounded", async () => {
  const built = buildRuntime([{ text: "hi" }]);
  const server = await start(built, { maxClients: 2 });
  const a = new Client(server.wsUrl);
  const b = new Client(server.wsUrl);
  const c = new Client(server.wsUrl);
  let d: Client | undefined;
  try {
    await a.open();
    await a.waitFor("hello");
    await b.open();
    await b.waitFor("hello");

    const closed = once(c.ws, "close");
    await c.open();
    const [code] = (await closed) as [number];
    assert.equal(code, 1013);

    b.close();
    await once(b.ws, "close");
    d = new Client(server.wsUrl);
    await d.open();
    const hello = await d.waitFor("hello");
    assert.equal(hello.sessionId, built.session.id);
  } finally {
    a.close();
    b.close();
    c.close();
    d?.close();
    await server.close();
  }
});

test("shutdown cancels a running turn and the log stays resumable", async () => {
  const workspace = tempWorkspace("web-ws-");
  const store = new JsonlSessionStore(tempWorkspace("web-store-"));
  const session = store.create(workspace, "fake");
  const waitingTool = {
    definition: {
      name: "wait",
      description: "wait for cancellation",
      parameters: { type: "object", properties: {} },
    },
    annotations: { readOnlyHint: true },
    execute(call: any, ctx: any) {
      return new Promise((resolve) => {
        ctx.signal.addEventListener(
          "abort",
          () =>
            resolve({
              toolCallId: call.id,
              name: "wait",
              content: "cancelled",
              isError: true,
            }),
          { once: true },
        );
      });
    },
  };
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "w1", name: "wait", arguments: {} }] },
      { text: "after cancel" },
    ],
    { tools: [waitingTool], workspace, session },
  );
  const server = await start(built, { store });
  const client = new Client(server.wsUrl);
  await client.open();
  client.send({ type: "input", text: "wait please" });
  await waitForEvent(client, "tool_call");

  await server.close();
  client.close();

  const resumed = store.resume(session.id);
  assert.ok(resumed, "lock released and log resumable");
  const userMessage = resumed.messages.find((m) => m.role === "user");
  assert.equal(userMessage?.content[0].text, "wait please");
  const toolResult = resumed.messages.find((m) => m.role === "tool");
  assert.ok(toolResult, "the cancelled tool result was flushed");
  resumed.releaseLock();
});

test("the active-turn replay buffer is bounded", async () => {
  const provider = new BurstProvider();
  const built = buildRuntime([], { provider });
  const server = await start(built, { maxReplayBytes: 1024 });
  const a = new Client(server.wsUrl);
  let b: Client | undefined;
  try {
    await a.open();
    a.send({ type: "input", text: "burst" });
    await waitForEvent(a, "assistant_delta");

    b = new Client(server.wsUrl);
    await b.open();
    const replay = await b.waitFor("replay");
    assert.equal(replay.truncated, true);
    assert.ok(replay.events.length < 50, `buffered ${replay.events.length}`);

    provider.open();
    await a.waitFor("turn_end");
  } finally {
    a.close();
    b?.close();
    await server.close();
  }
});

test("an approval request blocks the turn until approved", async () => {
  const log: string[] = [];
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "a1", name: "mutate", arguments: {} }] },
      { text: "done" },
    ],
    { tools: [mutatingTool(log)] },
  );
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "mutate please" });

    const request = await client.waitFor("approval_request");
    assert.equal(request.request.command, "mutate the workspace");
    assert.equal(request.request.tool, "mutate");
    assert.equal(request.request.cwd, built.workspace);
    assert.ok(request.id);
    assert.ok(request.turnId > 0);
    assert.ok(
      !client.messages.some((m) => m.type === "turn_end"),
      "the turn is still blocked while the approval is pending",
    );

    client.send({
      type: "approval",
      id: request.id,
      turnId: request.turnId,
      decision: "approve",
    });
    await client.waitFor("turn_end");

    assert.deepEqual(log, ["allowed"]);
    const result = client.messages.find(
      (m) => m.type === "event" && m.event.type === "tool_result",
    );
    assert.equal(result.event.content, "mutated");
    assert.ok(!result.event.isError);
  } finally {
    client.close();
    await server.close();
  }
});

test("deny stops the tool and the turn continues", async () => {
  const log: string[] = [];
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "a1", name: "mutate", arguments: {} }] },
      { text: "continuing after denial" },
    ],
    { tools: [mutatingTool(log)] },
  );
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "mutate please" });
    const request = await client.waitFor("approval_request");
    client.send({
      type: "approval",
      id: request.id,
      turnId: request.turnId,
      decision: "deny",
    });
    await client.waitFor("turn_end");

    assert.deepEqual(log, ["denied"]);
    const result = client.messages.find(
      (m) => m.type === "event" && m.event.type === "tool_result",
    );
    assert.equal(result.event.content, "MUTATION_DENIED");
    assert.equal(result.event.isError, true);
    assert.match(assistantTextOf(client), /continuing after denial/);
  } finally {
    client.close();
    await server.close();
  }
});

test("trust-for-session lets later matching requests through", async () => {
  const log: string[] = [];
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "a1", name: "mutate", arguments: {} }] },
      { toolCalls: [{ id: "a2", name: "mutate", arguments: {} }] },
      { text: "done" },
      { toolCalls: [{ id: "a3", name: "mutate", arguments: {} }] },
      { text: "after reset" },
    ],
    { tools: [mutatingTool(log)] },
  );
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "mutate twice" });
    const request = await client.waitFor("approval_request");
    client.send({
      type: "approval",
      id: request.id,
      turnId: request.turnId,
      decision: "trust-session",
    });
    await client.waitFor("turn_end");

    assert.deepEqual(log, ["allowed", "allowed"]);
    assert.equal(
      client.messages.filter((m) => m.type === "approval_request").length,
      1,
    );

    // Trust belongs to the conversation, matching the terminal: a fresh
    // session asks again instead of inheriting blanket approval.
    client.send({ type: "new_session" });
    await client.waitForNext("session_changed");
    client.send({ type: "input", text: "mutate after reset" });
    const promptedAgain = await client.waitForNext("approval_request");
    assert.equal(promptedAgain.request.tool, "mutate");
    client.send({
      type: "approval",
      id: promptedAgain.id,
      turnId: promptedAgain.turnId,
      decision: "deny",
    });
    await client.waitForNext("turn_end");
    assert.deepEqual(log, ["allowed", "allowed", "denied"]);
  } finally {
    client.close();
    await server.close();
  }
});

test("a pending approval fails safe when the only client disconnects", async () => {
  const log: string[] = [];
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "a1", name: "mutate", arguments: {} }] },
      { text: "done" },
    ],
    { tools: [mutatingTool(log)] },
  );
  const server = await start(built, { approvalGraceMs: 50 });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "mutate please" });
    await client.waitFor("approval_request");
    client.close();

    await waitUntil(
      () => built.session.messages.some((m) => m.role === "tool"),
      "the denied tool result",
    );
    assert.deepEqual(log, ["denied"]);
    const toolMessage = built.session.messages.find((m) => m.role === "tool");
    assert.equal(toolMessage.content, "MUTATION_DENIED");
    assert.equal(toolMessage.isError, true);
  } finally {
    client.close();
    await server.close();
  }
});

test("reconnecting within the approval grace period cancels the fail-safe timer", async () => {
  const log: string[] = [];
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "a1", name: "mutate", arguments: {} }] },
      { text: "done" },
    ],
    { tools: [mutatingTool(log)] },
  );
  const server = await start(built, { approvalGraceMs: 150 });
  const first = new Client(server.wsUrl);
  let second: Client | undefined;
  try {
    await first.open();
    first.send({ type: "input", text: "mutate please" });
    const firstRequest = await first.waitFor("approval_request");
    first.close();
    await new Promise((resolve) => setTimeout(resolve, 60));

    second = new Client(server.wsUrl);
    await second.open();
    const again = await second.waitFor("approval_request");
    assert.equal(again.id, firstRequest.id);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(log, [], "the old timer did not deny the approval");
    assert.ok(
      !second.messages.some((m) => m.type === "error"),
      "no denial error was broadcast",
    );

    second.send({
      type: "approval",
      id: again.id,
      turnId: again.turnId,
      decision: "approve",
    });
    await second.waitFor("turn_end");
    assert.deepEqual(log, ["allowed"]);
  } finally {
    first.close();
    second?.close();
    await server.close();
  }
});

test("trust-for-session is reset when resuming another session", async () => {
  const log: string[] = [];
  const storeRoot = tempWorkspace("web-trust-store-");
  const workspace = tempWorkspace("web-trust-workspace-");
  const store = new JsonlSessionStore(storeRoot);
  const sessionA = store.create(workspace, "fake");
  const sessionB = store.create(workspace, "fake");
  sessionB.appendMessage({
    role: "user",
    content: [{ type: "text", text: "earlier" }],
  });
  await sessionB.flush();
  sessionB.releaseLock?.();
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "a1", name: "mutate", arguments: {} }] },
      { text: "done A" },
      { toolCalls: [{ id: "b1", name: "mutate", arguments: {} }] },
      { text: "done B" },
    ],
    { tools: [mutatingTool(log)], workspace, session: sessionA },
  );
  const server = await start(built, { store });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "mutate in A" });
    const requestA = await client.waitFor("approval_request");
    client.send({
      type: "approval",
      id: requestA.id,
      turnId: requestA.turnId,
      decision: "trust-session",
    });
    await client.waitFor("turn_end");
    assert.deepEqual(log, ["allowed"]);

    client.send({ type: "resume_session", id: sessionB.id });
    await client.waitForMatching((m) => m.type === "session_changed");
    client.send({ type: "input", text: "mutate in B" });
    const requestB = await client.waitForNext("approval_request");
    assert.equal(requestB.request.tool, "mutate");
    client.send({
      type: "approval",
      id: requestB.id,
      turnId: requestB.turnId,
      decision: "deny",
    });
    await client.waitForMatching((m) => m.type === "turn_end");
    assert.deepEqual(log, ["allowed", "denied"]);
  } finally {
    client.close();
    await server.close();
  }
});
