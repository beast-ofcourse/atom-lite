// web protocol: sessions, models, /btw, variants, and timing
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { FakeProvider } from "../../dist/providers/fake.js";
import { JsonlSessionStore, type Session } from "../../dist/sessions/store.js";
import {
  clampVariant,
  legacyEffortVariant,
  parseClientMessage,
  type WebModel,
} from "../../dist/web/protocol.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { ModelRequest, ModelResponse } from "../../dist/types.js";
import {
  buildRuntime,
  start,
  Client,
  historyMessages,
  FailingProvider,
  GatedProvider,
  ThinkingProvider,
  echoTool,
  tempWorkspace,
} from "./protocol-harness.ts";

test("sessions are listed, created, resumed, and persisted", async () => {
  const storeRoot = tempWorkspace("web-store-");
  const workspace = tempWorkspace("web-workspace-");
  const otherWorkspace = tempWorkspace("web-other-");
  const store = new JsonlSessionStore(storeRoot);
  const session = store.create(workspace, "fake");
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "h1", name: "echo", arguments: { text: "x" } }] },
      { text: "first reply" },
      { text: "new session reply" },
    ],
    { tools: [echoTool()], workspace, session },
  );
  const server = await start(built, { store });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    const hello = await client.waitFor("hello");
    assert.equal(hello.sessionId, session.id);
    assert.deepEqual(historyMessages(hello.history), []);

    client.send({ type: "input", text: "first question" });
    await client.waitFor("turn_end");

    // Another workspace's session exists in the same store but must not be
    // listed or resumable from this workspace.
    const other = store.create(otherWorkspace, "fake");
    other.appendMessage({
      role: "user",
      content: [{ type: "text", text: "other workspace" }],
    });
    await other.flush();

    client.send({ type: "list_sessions" });
    const listing = await client.waitFor("sessions");
    assert.equal(listing.sessions.length, 1);
    const summary = listing.sessions[0];
    assert.equal(summary.id, session.id);
    assert.equal(summary.title, "first question");
    assert.equal(summary.messageCount, 4);
    assert.ok(summary.updatedAt);

    client.send({ type: "resume_session", id: other.id });
    const foreignError = await client.waitForNext("error");
    assert.equal(foreignError.message, "session belongs to another workspace");

    client.send({ type: "new_session" });
    const changed = await client.waitForNext("session_changed");
    assert.ok(changed.sessionId);
    assert.notEqual(changed.sessionId, session.id);
    assert.deepEqual(historyMessages(changed.history), []);
    const newSessionId = changed.sessionId;

    client.send({ type: "input", text: "new question" });
    await client.waitForNext("turn_end");

    client.send({ type: "resume_session", id: session.id });
    const resumed = await client.waitForNext("session_changed");
    assert.equal(resumed.sessionId, session.id);
    const historyKinds = historyMessages(resumed.history).map(
      (e: any) => e.type,
    );
    assert.deepEqual(historyKinds, [
      "user_message",
      "assistant_message",
      "tool_result",
      "assistant_message",
    ]);
    const userEvent = resumed.history.find(
      (e: any) => e.type === "user_message",
    );
    assert.equal(userEvent.message.content[0].text, "first question");
    const assistantEvent = resumed.history.find(
      (e: any) =>
        e.type === "assistant_message" &&
        Array.isArray(e.message.toolCalls) &&
        e.message.toolCalls.length > 0,
    );
    assert.equal(assistantEvent.message.toolCalls[0].name, "echo");

    // The durable log is the same one the terminal reads.
    const reloaded = store.resume(session.id)!;
    const reloadedText = reloaded.messages
      .filter((m) => m.role === "user")
      .map((m) => m.content[0].text)
      .join("\n");
    assert.match(reloadedText, /first question/);
    const newReloaded = store.resume(newSessionId)!;
    const newText = newReloaded.messages
      .filter((m) => m.role === "user")
      .map((m) => m.content[0].text)
      .join("\n");
    assert.match(newText, /new question/);
  } finally {
    client.close();
    await server.close();
  }
});

test("a session can be renamed and deleted from the browser", async () => {
  const storeRoot = tempWorkspace("web-store-");
  const workspace = tempWorkspace("web-workspace-");
  const store = new JsonlSessionStore(storeRoot);
  const session = store.create(workspace, "fake", "s1");
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "hello" }],
  });
  await session.flush();
  const built = buildRuntime([], { workspace, session });
  const server = await start(built, { store });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");

    client.send({ type: "rename_session", id: "s1", title: "Renamed chat" });
    const renamed = await client.waitForMatchingFrom(
      0,
      (m) =>
        m.type === "sessions" &&
        m.sessions.some(
          (item: any) => item.id === "s1" && item.title === "Renamed chat",
        ),
    );
    assert.ok(renamed);

    client.send({
      type: "attach_file",
      id: "delete-upload",
      name: "note.txt",
      mime: "text/plain",
      data: Buffer.from("delete me", "utf8").toString("base64"),
    });
    const attached = await client.waitFor("attachment");
    assert.equal(existsSync(attached.path), true);
    const attachmentRoot = join(workspace, ".atom-lite", "attachments", "s1");
    assert.equal(existsSync(attachmentRoot), true);

    client.send({ type: "delete_session", id: "s1" });
    const changed = await client.waitForMatchingFrom(
      0,
      (m) => m.type === "session_changed" && m.sessionId !== "s1",
    );
    assert.ok(changed.sessionId);
    await client.waitForMatchingFrom(
      0,
      (m) =>
        m.type === "sessions" &&
        !m.sessions.some((item: any) => item.id === "s1"),
    );
    assert.equal(existsSync(join(storeRoot, "s1.jsonl")), false);
    assert.equal(
      existsSync(attachmentRoot),
      false,
      "deleting a session removes its attachment directory",
    );
  } finally {
    client.close();
    await server.close();
  }
});

test("thinking is part of the durable resume history", async () => {
  const storeRoot = tempWorkspace("web-think-store-");
  const workspace = tempWorkspace("web-think-ws-");
  const store = new JsonlSessionStore(storeRoot);
  const session = store.create(workspace, "fake", "think-1");
  const built = buildRuntime([], {
    provider: new ThinkingProvider(),
    workspace,
    session,
  });
  const server = await start(built, { store });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");

    client.send({ type: "input", text: "think first" });
    await client.waitFor("turn_end");

    client.send({ type: "new_session" });
    await client.waitForMatchingFrom(
      0,
      (message) =>
        message.type === "session_changed" && message.sessionId !== "think-1",
    );

    client.send({ type: "resume_session", id: "think-1" });
    const resumed = await client.waitForMatchingFrom(
      0,
      (message) =>
        message.type === "session_changed" && message.sessionId === "think-1",
    );
    const thoughts = (resumed.history as any[])
      .filter((event) => event.type === "assistant_message")
      .map((event) => event.message?.thinking);
    assert.deepEqual(thoughts, ["Weigh the options."]);
  } finally {
    client.close();
    await server.close();
  }
});

test("model switching updates the live runtime and broadcast state", async () => {
  const built = buildRuntime([]);
  const seen: string[] = [];
  const server = await start(built, {
    models: [
      { provider: "fake", model: "fake-model", label: "Fake" },
      { provider: "other", model: "other-model", label: "Other" },
    ],
    switchModel: (provider, model) => {
      seen.push(`${provider}/${model}`);
      return {
        provider,
        model,
        models: [{ provider, model, label: "Other" }],
      };
    },
  });
  const client = new Client(server.wsUrl);
  let second: Client | undefined;
  try {
    await client.open();
    await client.waitFor("hello");

    client.send({
      type: "switch_model",
      provider: "other",
      model: "other-model",
    });
    const changed = await client.waitFor("model_changed");
    assert.equal(changed.provider, "other");
    assert.equal(changed.model, "other-model");
    assert.deepEqual(changed.models, [
      { provider: "other", model: "other-model", label: "Other" },
    ]);
    assert.deepEqual(seen, ["other/other-model"]);

    second = new Client(server.wsUrl);
    await second.open();
    const hello = await second.waitFor("hello");
    assert.equal(hello.provider, "other");
    assert.equal(hello.model, "other-model");
  } finally {
    client.close();
    second?.close();
    await server.close();
  }
});

test("variant frames validate and clamp against the selected model", () => {
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "set_variant", variant: "high" }),
    ),
    { message: { type: "set_variant", variant: "high" } },
  );
  for (const frame of [
    { type: "set_variant", variant: "" },
    { type: "set_variant", variant: 7 },
    { type: "set_variant", variant: "x".repeat(33) },
  ]) {
    const result = parseClientMessage(JSON.stringify(frame));
    assert.ok("error" in result, JSON.stringify(frame));
  }

  const reasoning: WebModel = {
    provider: "fake",
    model: "fake-model",
    contextWindow: 128000,
    reasoning: true,
    variants: ["default", "low", "high"],
  };
  assert.equal(clampVariant(reasoning, "high"), "high");
  assert.equal(clampVariant(reasoning, "xhigh"), "default");
  assert.equal(clampVariant(reasoning, "bogus"), undefined);
  assert.equal(clampVariant({ ...reasoning, variants: [] }, "high"), undefined);
  assert.equal(
    clampVariant({ provider: "fake", model: "legacy" }, "low"),
    "low",
  );
  assert.equal(
    clampVariant({ provider: "fake", model: "legacy" }, "arbitrary"),
    undefined,
  );
  assert.equal(legacyEffortVariant("off"), "none");
  assert.equal(legacyEffortVariant("low"), "low");
});

test("prompt rewrite runs through the hidden model and stays controller-only", async () => {
  const calls: string[] = [];
  const built = buildRuntime();
  const server = await start(built, {
    rewritePrompt: async (draft) => {
      calls.push(draft);
      if (draft === "fail") throw new Error("boom");
      return `${draft} rewritten`;
    },
  });
  const client = new Client(server.wsUrl);
  const viewer = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");
    await viewer.open();
    await viewer.waitFor("hello");

    client.send({ type: "rewrite_prompt", draft: "make it better" });
    const rewritten = await client.waitFor("prompt_rewritten");
    assert.equal(rewritten.draft, "make it better");
    assert.equal(rewritten.text, "make it better rewritten");
    assert.deepEqual(calls, ["make it better"]);

    client.send({ type: "rewrite_prompt", draft: "fail" });
    const failed = await client.waitForMatching(
      (message) =>
        message.type === "prompt_rewrite_failed" && message.draft === "fail",
    );
    assert.equal(failed.message, "prompt rewrite failed: boom");

    viewer.send({ type: "rewrite_prompt", draft: "nope" });
    const denied = await viewer.waitFor("error");
    assert.match(denied.message, /read-only/);
    assert.deepEqual(calls, ["make it better", "fail"]);
  } finally {
    client.close();
    viewer.close();
    await server.close();
  }
});

test("/btw answers a side question without touching session history", async () => {
  const calls: ModelRequest[] = [];
  const built = buildRuntime([], {
    tools: [echoTool()],
    provider: new FakeProvider([{ text: "side answer" }], {
      respond: (request) => {
        calls.push(request);
        return undefined;
      },
    }),
  });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  const viewer = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");
    await viewer.open();
    await viewer.waitFor("hello");
    const historyBefore = built.session.events.length;

    client.send({ type: "btw", id: "btw-1", question: "what changed?" });
    const answer = await client.waitForMatching(
      (message) => message.type === "btw_answer" && message.id === "btw-1",
    );
    assert.equal(answer.question, "what changed?");
    assert.equal(answer.answer, "side answer");
    assert.equal(built.session.events.length, historyBefore);
    assert.equal(
      calls.some((request) =>
        JSON.stringify(request.messages).includes("quick side question"),
      ),
      true,
    );
    assert.equal(calls[0].tools?.length ?? 0, 0);
    assert.equal(
      viewer.messages.some((message) => message.type === "btw_answer"),
      false,
    );
    assert.equal(
      client.messages.some((message) => message.type === "user_input"),
      false,
    );
  } finally {
    client.close();
    viewer.close();
    await server.close();
  }
});

test("/btw reports provider failures and rejects read-only viewers", async () => {
  const built = buildRuntime([], { provider: new FailingProvider() });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  const viewer = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");
    await viewer.open();
    await viewer.waitFor("hello");

    client.send({ type: "btw", id: "btw-fail", question: "why?" });
    const failed = await client.waitForMatching(
      (message) => message.type === "btw_error" && message.id === "btw-fail",
    );
    assert.match(failed.message, /^btw failed: /);

    viewer.send({ type: "btw", id: "btw-viewer", question: "why?" });
    const denied = await viewer.waitFor("error");
    assert.match(denied.message, /read-only/);
    assert.equal(built.session.events.length, 0);
  } finally {
    client.close();
    viewer.close();
    await server.close();
  }
});

test("/btw runs while a turn is active and cancel_btw aborts it", async () => {
  const gated = new GatedProvider();
  const built = buildRuntime([], { provider: gated });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");
    client.send({ type: "input", text: "main prompt" });
    await client.waitFor("turn_start");
    const eventsDuringTurn = built.session.events.length;

    client.send({ type: "btw", id: "btw-live", question: "quick?" });
    const answer = await client.waitForMatching(
      (message) => message.type === "btw_answer" && message.id === "btw-live",
    );
    assert.equal(answer.answer, "reply 2");
    assert.equal(built.session.events.length, eventsDuringTurn);
    assert.equal(
      client.messages.some((message) => message.type === "turn_end"),
      false,
    );
    gated.open();
    await client.waitFor("turn_end");
  } finally {
    client.close();
    await server.close();
  }

  let aborted = false;
  const blocking: ProviderAdapter = {
    id: "blocking",
    model: "blocking-model",
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return new Promise((_resolve, reject) => {
        request.signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("USER_CANCELLED"));
          },
          { once: true },
        );
      });
    },
  };
  const built2 = buildRuntime([], { provider: blocking });
  const server2 = await start(built2);
  const client2 = new Client(server2.wsUrl);
  try {
    await client2.open();
    await client2.waitFor("hello");
    client2.send({ type: "btw", id: "btw-cancel", question: "wait" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    client2.send({ type: "cancel_btw", id: "btw-cancel" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(aborted, true);
    assert.equal(
      client2.messages.some((message) => message.type === "btw_answer"),
      false,
    );
  } finally {
    client2.close();
    await server2.close();
  }
});

test("btw and cancel_btw frames validate at the wire boundary", () => {
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "btw", id: "req-1", question: "  why?  " }),
    ),
    { message: { type: "btw", id: "req-1", question: "why?" } },
  );
  assert.deepEqual(
    parseClientMessage(JSON.stringify({ type: "cancel_btw", id: "req-1" })),
    { message: { type: "cancel_btw", id: "req-1" } },
  );
  for (const frame of [
    { type: "btw" },
    { type: "btw", question: "why?" },
    { type: "btw", id: "", question: "why?" },
    { type: "btw", id: "x".repeat(129), question: "why?" },
    { type: "btw", id: "req-1", question: "" },
    { type: "btw", id: "req-1", question: "   " },
    { type: "btw", id: "req-1", question: 7 },
    { type: "cancel_btw" },
    { type: "cancel_btw", id: "" },
    { type: "cancel_btw", id: 7 },
  ]) {
    const result = parseClientMessage(JSON.stringify(frame));
    assert.ok("error" in result, JSON.stringify(frame));
  }
});

test("rewrite_prompt frames validate the draft at the wire boundary", () => {
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "rewrite_prompt", draft: " keep me " }),
    ),
    { message: { type: "rewrite_prompt", draft: " keep me " } },
  );
  for (const frame of [
    { type: "rewrite_prompt" },
    { type: "rewrite_prompt", draft: "" },
    { type: "rewrite_prompt", draft: "   " },
    { type: "rewrite_prompt", draft: 7 },
  ]) {
    const result = parseClientMessage(JSON.stringify(frame));
    assert.ok("error" in result, JSON.stringify(frame));
  }
});

test("variant selection is validated, guarded, and broadcast to every tab", async () => {
  const provider = new GatedProvider();
  const built = buildRuntime([], { provider });
  const applied: string[] = [];
  const models: WebModel[] = [
    {
      provider: "fake",
      model: "fake-model",
      label: "Gated",
      contextWindow: 128000,
      reasoning: true,
      variants: ["default", "low", "high"],
    },
  ];
  const server = await start(built, {
    models,
    effort: "medium",
    setVariant: (variant) => applied.push(`variant:${variant}`),
    setEffort: (effort) => applied.push(`effort:${effort}`),
  });
  const client = new Client(server.wsUrl);
  let viewer: Client | undefined;
  try {
    await client.open();
    const hello = await client.waitFor("hello");
    assert.equal(hello.models[0].contextWindow, 128000);
    assert.equal(hello.models[0].reasoning, true);
    assert.deepEqual(hello.models[0].variants, ["default", "low", "high"]);
    assert.equal(hello.variant, "default");
    assert.equal(hello.effort, "default");

    client.send({ type: "set_variant", variant: "high" });
    const high = await client.waitForMatchingFrom(
      0,
      (m) => m.type === "runtime_state" && m.variant === "high",
    );
    assert.equal(high.effort, "high");

    const before = client.messages.length;
    client.send({ type: "set_variant", variant: "xhigh" });
    const clamped = await client.waitForMatchingFrom(
      before,
      (m) => m.type === "runtime_state" && m.variant === "default",
    );
    assert.equal(clamped.effort, "default");

    const rejected = client.messages.length;
    client.send({ type: "set_variant", variant: "bogus" });
    const invalid = await client.waitForMatchingFrom(
      rejected,
      (m) => m.type === "error",
    );
    assert.match(invalid.message, /unknown variant/);
    assert.deepEqual(applied, ["variant:high", "variant:default"]);

    client.send({ type: "set_effort", effort: "low" });
    const low = await client.waitForMatchingFrom(
      0,
      (m) => m.type === "runtime_state" && m.variant === "low",
    );
    assert.equal(low.effort, "low");
    assert.deepEqual(applied, [
      "variant:high",
      "variant:default",
      "variant:low",
    ]);

    viewer = new Client(server.wsUrl);
    await viewer.open();
    const viewerHello = await viewer.waitFor("hello");
    assert.equal(viewerHello.variant, "low");
    viewer.send({ type: "set_variant", variant: "high" });
    const refused = await viewer.waitForMatchingFrom(
      0,
      (m) => m.type === "error",
    );
    assert.match(refused.message, /read-only viewer/);
    assert.deepEqual(applied, [
      "variant:high",
      "variant:default",
      "variant:low",
    ]);

    client.send({ type: "input", text: "hold" });
    await client.waitForNext("turn_start");
    const running = client.messages.length;
    client.send({ type: "set_variant", variant: "high" });
    const whileRunning = await client.waitForMatchingFrom(
      running,
      (m) => m.type === "error",
    );
    assert.match(whileRunning.message, /while a turn is running/);
    assert.deepEqual(applied, [
      "variant:high",
      "variant:default",
      "variant:low",
    ]);
    provider.open();
    await client.waitForNext("turn_end");
  } finally {
    client.close();
    viewer?.close();
    provider.open();
    await server.close();
  }
});

test("compaction events pass through to the browser without summary text", async () => {
  const built = buildRuntime([]);
  let sink: ((event: any) => void) | undefined;
  const originalSetSink = built.runtime.setEventSink.bind(built.runtime);
  built.runtime.setEventSink = (handler) => {
    sink = handler as ((event: any) => void) | undefined;
    originalSetSink(handler);
  };
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");
    assert.ok(sink, "the server installed an event sink");
    const emit = sink as (event: any) => void;

    const started = {
      type: "context_compaction_started",
      model: "m",
      strategy: "summary",
    };
    const startedWait = client.waitForMatching(
      (m) =>
        m.type === "event" && m.event.type === "context_compaction_started",
    );
    emit(started);
    const startedMessage = await startedWait;
    assert.deepEqual(startedMessage.event, started);

    const failed = {
      type: "context_compaction_failed",
      model: "m",
      strategy: "summary",
      reason: "boom",
    };
    const failedWait = client.waitForMatching(
      (m) => m.type === "event" && m.event.type === "context_compaction_failed",
    );
    emit(failed);
    const failedMessage = await failedWait;
    assert.deepEqual(failedMessage.event, failed);

    // The continuation is the success signal the browser clears the notice on.
    const continuation = { type: "compaction_continuation", text: "continue" };
    const continuationWait = client.waitForMatching(
      (m) => m.type === "event" && m.event.type === "compaction_continuation",
    );
    emit(continuation);
    const continuationMessage = await continuationWait;
    assert.deepEqual(continuationMessage.event, continuation);

    for (const message of client.messages) {
      if (message.type !== "event") continue;
      if (
        message.event.type !== "context_compaction_started" &&
        message.event.type !== "context_compaction_failed"
      ) {
        continue;
      }
      assert.ok(
        !("text" in message.event) && !("summary" in message.event),
        "compaction status events carry no summary or native payload",
      );
    }
  } finally {
    client.close();
    await server.close();
  }
});

test("turn_end reports measured duration, output tokens, and model time", async () => {
  const built = buildRuntime([], {
    provider: new FakeProvider([
      { text: "done", usage: { input: 20, output: 42 } },
    ]),
  });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    const hello = await client.waitFor("hello");
    assert.deepEqual(hello.context, {
      tokens: null,
      contextWindow: null,
      percent: null,
    });

    client.send({ type: "input", text: "go" });
    const end = await client.waitFor("turn_end");
    assert.equal(typeof end.elapsedMs, "number");
    assert.ok(end.elapsedMs >= 0);
    assert.equal(end.outputTokens, 42);
    assert.equal(typeof end.modelMs, "number");
    assert.ok(end.modelMs >= 0);

    // A client that connects after the turn gets the real occupancy, not a
    // placeholder: input 20 + output 42 tokens for the latest step.
    const second = new Client(server.wsUrl);
    await second.open();
    const after = await second.waitFor("hello");
    assert.deepEqual(after.context, {
      used: 62,
      tokens: 62,
      contextWindow: null,
      percent: null,
    });
    second.close();
  } finally {
    client.close();
    await server.close();
  }
});

test("resuming a session restores its provider, model, and variant", async () => {
  const storeRoot = tempWorkspace("web-restore-store-");
  const workspace = tempWorkspace("web-restore-ws-");
  const store = new JsonlSessionStore(storeRoot);
  const saved = store.create(workspace, "fake", "saved-1");
  saved.appendEvent?.({
    type: "variant_selected",
    provider: "other",
    model: "other-model",
    variant: "high",
  });
  saved.appendMessage({
    role: "user",
    content: [{ type: "text", text: "hi" }],
  });
  await saved.flush();

  const built = buildRuntime([], { workspace });
  const otherModels: WebModel[] = [
    {
      provider: "other",
      model: "other-model",
      variants: ["default", "low", "high"],
    },
  ];
  const applied: string[] = [];
  const server = await start(built, {
    store,
    models: [
      {
        provider: "fake",
        model: "fake-model",
        variants: ["default", "medium"],
      },
    ],
    variant: "medium",
    switchModel: () => ({
      provider: "other",
      model: "other-model",
      models: otherModels,
      variant: "default",
    }),
    setVariant: (variant) => applied.push(variant),
  });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    const hello = await client.waitFor("hello");
    assert.equal(hello.variant, "medium");

    client.send({ type: "resume_session", id: "saved-1" });
    await client.waitForMatchingFrom(
      0,
      (m) => m.type === "model_changed" && m.model === "other-model",
    );
    const restored = await client.waitForMatchingFrom(
      0,
      (m) => m.type === "runtime_state" && m.variant === "high",
    );
    assert.equal(restored.effort, "high");
    assert.deepEqual(applied, ["default", "high"]);

    const notice = await client.waitForMatchingFrom(
      0,
      (m) =>
        m.type === "notice" &&
        /session used other\/other-model/.test(m.message),
    );
    assert.match(notice.message, /Run \/model or \/provider/);
  } finally {
    client.close();
    await server.close();
  }
});

test("a failed model restore reports the error to the browser", async () => {
  const storeRoot = tempWorkspace("web-restore-error-store-");
  const workspace = tempWorkspace("web-restore-error-ws-");
  const store = new JsonlSessionStore(storeRoot);
  const saved = store.create(workspace, "fake", "saved-1");
  saved.appendEvent?.({
    type: "model_switched",
    provider: "other",
    model: "other-model",
    variant: "high",
  });
  saved.appendMessage({
    role: "user",
    content: [{ type: "text", text: "hi" }],
  });
  await saved.flush();

  const built = buildRuntime([], {
    workspace,
    session: store.create(workspace, "fake", "running-1"),
  });
  const server = await start(built, {
    store,
    models: [
      {
        provider: "fake",
        model: "fake-model",
        variants: ["default", "medium"],
      },
    ],
    variant: "medium",
    switchModel: () => {
      throw new Error("provider offline");
    },
  });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");

    client.send({ type: "resume_session", id: "saved-1" });
    const switched = await client.waitForMatchingFrom(
      0,
      (m) => m.type === "session_changed" || m.type === "error",
    );
    assert.equal(switched.type, "session_changed");
    const notice = await client.waitForMatchingFrom(
      0,
      (m) =>
        m.type === "notice" &&
        /Could not restore the session's model: provider offline/.test(
          m.message,
        ),
    );
    assert.match(notice.message, /session used other\/other-model/);
  } finally {
    client.close();
    await server.close();
  }
});

test("a new session applies the per-model default variant", async () => {
  const storeRoot = tempWorkspace("web-default-store-");
  const workspace = tempWorkspace("web-default-ws-");
  const store = new JsonlSessionStore(storeRoot);
  const built = buildRuntime([], {
    workspace,
    session: store.create(workspace, "fake", "old-1"),
  });
  const applied: string[] = [];
  const server = await start(built, {
    store,
    models: [
      {
        provider: "fake",
        model: "fake-model",
        variants: ["default", "low", "high"],
      },
    ],
    variant: "high",
    defaultVariant: () => "low",
    setVariant: (variant) => applied.push(variant),
  });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");

    client.send({ type: "new_session" });
    await client.waitForNext("session_changed");
    const state = await client.waitForMatchingFrom(
      0,
      (m) => m.type === "runtime_state" && m.variant === "low",
    );
    assert.equal(state.effort, "low");
    assert.deepEqual(applied, ["low"]);
    assert.ok(
      !client.messages.some(
        (m) => m.type === "notice" && /session used/.test(m.message),
      ),
      "a fresh Session needs no restore notice",
    );
  } finally {
    client.close();
    await server.close();
  }
});
