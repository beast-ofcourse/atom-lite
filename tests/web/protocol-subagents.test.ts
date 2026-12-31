// web protocol: subagents
import { test } from "node:test";
import assert from "node:assert/strict";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";
import { subagentViews } from "../../dist/runtime/subagent-view.js";
import { SubagentTranscriptService } from "../../dist/runtime/subagent-transcript.js";
import { parseClientMessage } from "../../dist/web/protocol.js";
import { buildRuntime, start, Client } from "./protocol-harness.ts";

test("subagent protocol parses list, stop-one, and stop-all messages", () => {
  assert.deepEqual(parseClientMessage('{"type":"list_subagents"}'), {
    message: { type: "list_subagents" },
  });
  assert.deepEqual(parseClientMessage('{"type":"stop_subagent","id":"bg-1"}'), {
    message: { type: "stop_subagent", id: "bg-1" },
  });
  assert.deepEqual(parseClientMessage('{"type":"stop_subagents"}'), {
    message: { type: "stop_subagents" },
  });
  assert.equal("error" in parseClientMessage('{"type":"stop_subagent"}'), true);
  assert.equal(
    "error" in parseClientMessage('{"type":"stop_subagent","id":""}'),
    true,
  );
});

test("web subagent roster streams live updates and controller-gated stops", async () => {
  const mgr = new BackgroundTaskManager();
  const never = () => new Promise<string>(() => {});
  const a = mgr.startJob({ kind: "subagent", title: "Worker A", run: never });
  const subagents = {
    list: () => subagentViews(mgr.list()),
    cancel: (id: string) => mgr.cancel(id),
    cancelSubagents: () => mgr.cancelSubagents(),
    subscribe: (listener: (views: ReturnType<typeof subagentViews>) => void) =>
      mgr.subscribe(listener),
  };
  const built = buildRuntime([{ text: "parent alive" }]);
  const server = await start(built, { subagents });
  const controller = new Client(server.wsUrl);
  try {
    await controller.open();
    const initial = await controller.waitFor("subagents");
    assert.deepEqual(
      initial.subagents.map((v: any) => v.id),
      [a.id],
    );
    assert.equal(initial.subagents[0].title, "Worker A");
    assert.equal(initial.subagents[0].status, "running");
    assert.equal("output" in initial.subagents[0], false);

    const b = mgr.startJob({ kind: "subagent", title: "Worker B", run: never });
    const live = await controller.waitForMatchingFrom(
      0,
      (m) => m.type === "subagents" && m.subagents.length === 2,
    );
    assert.deepEqual(
      live.subagents.map((v: any) => v.id),
      [a.id, b.id],
    );

    const turn = built.runtime.runAgentTurn(
      "parent turn",
      built.session,
      new AbortController().signal,
    );
    controller.send({ type: "stop_subagent", id: a.id });
    const stoppedOne = await controller.waitForMatchingFrom(
      0,
      (m) =>
        m.type === "subagents" &&
        m.subagents.some((v: any) => v.id === a.id && v.status === "cancelled"),
    );
    assert.equal(
      stoppedOne.subagents.find((v: any) => v.id === b.id).status,
      "running",
    );
    assert.equal(mgr.get(a.id)?.status, "cancelled");
    assert.equal(mgr.get(b.id)?.status, "running");

    const viewer = new Client(server.wsUrl);
    await viewer.open();
    await viewer.waitFor("subagents");
    viewer.send({ type: "stop_subagents" });
    const denied = await viewer.waitForNext("error");
    assert.match(denied.message, /read-only viewer/i);
    assert.equal(mgr.get(b.id)?.status, "running");

    controller.send({ type: "stop_subagents" });
    const stoppedAll = await controller.waitForMatchingFrom(
      0,
      (m) =>
        m.type === "subagents" &&
        m.subagents.every((v: any) => v.status === "cancelled"),
    );
    assert.equal(stoppedAll.subagents.length, 2);
    assert.equal(await turn, "parent alive");

    viewer.close();
  } finally {
    controller.close();
    await server.close();
  }
});

test("web subagent roster switches with the active session", async () => {
  const first = new BackgroundTaskManager();
  const second = new BackgroundTaskManager();
  const never = () => new Promise<string>(() => {});
  first.startJob({ kind: "subagent", title: "Old session", run: never });

  let active = first;
  const listeners = new Set<() => void>();
  second.subscribe(() => {
    for (const listener of listeners) listener();
  });
  const subagents = {
    list: () => subagentViews(active.list()),
    cancel: (id: string) => active.cancel(id),
    cancelSubagents: () => active.cancelSubagents(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setSession: () => {
      active = second;
      for (const listener of listeners) listener();
    },
  };
  const built = buildRuntime([{ text: "parent alive" }]);
  const server = await start(built, { subagents });
  const controller = new Client(server.wsUrl);
  try {
    await controller.open();
    const initial = await controller.waitFor("subagents");
    assert.deepEqual(
      initial.subagents.map((v: any) => v.title),
      ["Old session"],
    );

    const sinceSwitch = controller.messages.length;
    controller.send({ type: "new_session" });
    await controller.waitFor("session_changed");
    const switched = await controller.waitForMatchingFrom(
      sinceSwitch,
      (m) => m.type === "subagents" && m.subagents.length === 0,
    );
    assert.deepEqual(switched.subagents, []);

    const sinceStart = controller.messages.length;
    const fresh = second.startJob({
      kind: "subagent",
      title: "New session",
      run: never,
    });
    const live = await controller.waitForMatchingFrom(
      sinceStart,
      (m) => m.type === "subagents" && m.subagents.length === 1,
    );
    assert.deepEqual(
      live.subagents.map((v: any) => v.id),
      [fresh.id],
    );
    assert.equal(live.subagents[0].title, "New session");
    first.cancelSubagents();
    second.cancelSubagents();
  } finally {
    controller.close();
    await server.close();
  }
});

test("subagent transcript protocol parses requests and rejects malformed ids", () => {
  assert.deepEqual(
    parseClientMessage('{"type":"list_subagent_transcript","taskId":"bg-1"}'),
    { message: { type: "list_subagent_transcript", taskId: "bg-1" } },
  );
  assert.equal(
    "error" in parseClientMessage('{"type":"list_subagent_transcript"}'),
    true,
  );
  assert.equal(
    "error" in
      parseClientMessage('{"type":"list_subagent_transcript","taskId":""}'),
    true,
  );
});

test("web streams subagent transcripts, snapshots, and live child events", async () => {
  const mgr = new BackgroundTaskManager();
  const never = () => new Promise<string>(() => {});
  const a = mgr.startJob({ kind: "subagent", title: "Worker A", run: never });
  const transcripts = new SubagentTranscriptService();
  transcripts.ensurePrompt(a.id, "Investigate A", "child-a");
  transcripts.record(
    a.id,
    { type: "assistant_delta", text: "working on it" },
    "child-a",
  );
  const subagents = {
    list: () => subagentViews(mgr.list()),
    cancel: (id: string) => mgr.cancel(id),
    cancelSubagents: () => mgr.cancelSubagents(),
    subscribe: (listener: (views: ReturnType<typeof subagentViews>) => void) =>
      mgr.subscribe(listener),
  };
  const built = buildRuntime([{ text: "parent alive" }]);
  const server = await start(built, {
    subagents,
    transcripts: {
      get: (taskId, childSessionId) => transcripts.get(taskId, childSessionId),
      subscribeEvents: (listener) => transcripts.subscribeEvents(listener),
    },
  });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("subagents");
    const snapshot = await client.waitFor("subagents_transcript");
    assert.equal(snapshot.taskId, a.id);
    assert.equal(snapshot.transcript.childSessionId, "child-a");
    assert.deepEqual(
      snapshot.transcript.entries.map((entry: any) => entry.kind),
      ["user", "assistant"],
    );
    assert.equal(snapshot.transcript.entries[1].text, "working on it");

    transcripts.record(
      a.id,
      {
        type: "tool_call",
        id: "t1",
        name: "bash",
        args: { command: "echo hi" },
      },
      "child-a",
    );
    const liveEvent = await client.waitForMatching(
      (m) => m.type === "event" && m.event.type === "subagent_event",
    );
    assert.equal(liveEvent.event.taskId, a.id);
    assert.equal(liveEvent.event.childSessionId, "child-a");
    assert.equal(liveEvent.event.event.type, "tool_call");
    assert.equal(liveEvent.event.event.name, "bash");

    client.send({ type: "list_subagent_transcript", taskId: a.id });
    const fetched = await client.waitForMatching(
      (m) =>
        m.type === "subagents_transcript" && m.transcript.entries.length === 3,
    );
    assert.equal(fetched.transcript.entries[2].toolCallId, "t1");

    client.send({ type: "list_subagent_transcript", taskId: "" });
    const error = await client.waitFor("error");
    assert.match(error.message, /taskId/);

    assert.equal(
      client.messages.some(
        (m) => m.type === "subagents_transcript" && m.transcript.truncated,
      ),
      false,
    );
  } finally {
    client.close();
    await server.close();
  }
});
