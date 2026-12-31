// web protocol: goals
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeProvider } from "../../dist/providers/fake.js";
import { JsonlSessionStore } from "../../dist/sessions/store.js";
import {
  buildRuntime,
  start,
  Client,
  mutatingTool,
  tempWorkspace,
} from "./protocol-harness.ts";

test("goal mutators are live and durable over the browser protocol", async () => {
  const storeRoot = tempWorkspace("web-store-");
  const workspace = tempWorkspace("web-workspace-");
  const store = new JsonlSessionStore(storeRoot);
  const session = store.create(workspace, "fake", "goal-1");
  // A message makes the log durable, so later goal events are written too.
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "seed the session" }],
  });
  await session.flush();
  const built = buildRuntime([], { workspace, session });
  const server = await start(built, { store });
  const client = new Client(server.wsUrl);
  let second: Client | undefined;
  try {
    await client.open();
    await client.waitFor("hello");

    const expectGoal = (predicate: (goal: any) => boolean) =>
      client.waitForMatching(
        (m) =>
          m.type === "event" &&
          m.event.type === "goal_state" &&
          predicate(m.event.goal),
        3000,
      );

    let pending = expectGoal((g) => g?.statement === "Ship parity");
    const setTurnDone = client.waitForNext("turn_end");
    client.send({ type: "set_goal", statement: "Ship parity" });
    const stated = await pending;
    assert.equal(stated.event.goal.status, "active");
    // /goal set starts a turn; mutators are refused while it runs.
    await setTurnDone;

    pending = expectGoal((g) => g?.criteria?.length === 2);
    client.send({
      type: "set_goal_criteria",
      criteria: ["tests pass", "docs updated"],
    });
    const withCriteria = await pending;
    assert.deepEqual(withCriteria.event.goal.criteria, [
      "tests pass",
      "docs updated",
    ]);
    assert.equal(withCriteria.event.goal.statement, "Ship parity");

    pending = expectGoal((g) => g?.constraints === "no new deps");
    client.send({ type: "set_goal_constraints", constraints: "no new deps" });
    const withConstraints = await pending;
    assert.equal(withConstraints.event.goal.statement, "Ship parity");

    pending = expectGoal((g) => g?.status === "paused");
    client.send({ type: "goal_action", action: "pause" });
    const paused = await pending;
    assert.equal(paused.event.goal.statement, "Ship parity");

    pending = expectGoal((g) => g?.status === "active");
    const resumeTurnDone = client.waitForNext("turn_end");
    client.send({ type: "goal_action", action: "resume" });
    const afterResume = await pending;
    assert.equal(afterResume.event.goal.constraints, "no new deps");
    // Resume from pause starts a turn too; let it settle before counting.
    await resumeTurnDone;

    await session.flush();
    const durable = session.events.filter(
      (event: any) => event.type === "goal_updated",
    );
    assert.equal(durable.length, 5);
    const last = durable.at(-1) as any;
    assert.equal(last.goal.statement, "Ship parity");
    assert.deepEqual(last.goal.criteria, ["tests pass", "docs updated"]);
    assert.equal(last.goal.constraints, "no new deps");
    assert.equal(last.goal.status, "active");

    second = new Client(server.wsUrl);
    await second.open();
    const hello = await second.waitFor("hello");
    assert.ok(hello.goal, "hello carries the goal snapshot");
    assert.equal(hello.goal.statement, "Ship parity");
    assert.deepEqual(hello.goal.criteria, ["tests pass", "docs updated"]);
    assert.equal(hello.goal.constraints, "no new deps");
    assert.equal(hello.goal.status, "active");
    second.close();
    second = undefined;

    client.send({ type: "new_session" });
    const fresh = await client.waitForNext("session_changed");
    assert.equal(fresh.goal, null);

    client.send({ type: "resume_session", id: session.id });
    const restored = await client.waitForNext("session_changed");
    assert.equal(restored.sessionId, session.id);
    assert.ok(restored.goal, "session_changed carries the goal snapshot");
    assert.equal(restored.goal.statement, "Ship parity");
    assert.deepEqual(restored.goal.criteria, ["tests pass", "docs updated"]);
    assert.equal(restored.goal.constraints, "no new deps");
    assert.equal(restored.goal.status, "active");
    assert.equal(restored.goal.review?.state, "armed");
  } finally {
    second?.close();
    client.close();
    await server.close();
  }
});

test("goal mutators are refused for viewers and while a turn runs", async () => {
  const log: string[] = [];
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "g1", name: "mutate", arguments: {} }] },
      { text: "done" },
    ],
    { tools: [mutatingTool(log)] },
  );
  const server = await start(built);
  const controller = new Client(server.wsUrl);
  let viewer: Client | undefined;
  try {
    await controller.open();
    await controller.waitFor("hello");

    viewer = new Client(server.wsUrl);
    await viewer.open();
    await viewer.waitFor("hello");
    const viewerRefusal = viewer.waitFor("error");
    viewer.send({ type: "set_goal", statement: "viewer must not set" });
    const refused = await viewerRefusal;
    assert.match(refused.message, /read-only viewer/);
    assert.equal(built.runtime.getGoal(), null);

    controller.send({ type: "input", text: "mutate please" });
    const request = await controller.waitFor("approval_request");
    assert.ok(request.turnId > 0);
    const turnRefusal = controller.waitForNext("error");
    controller.send({ type: "set_goal", statement: "mid-turn must not set" });
    const duringTurn = await turnRefusal;
    assert.match(duringTurn.message, /while a turn is running/);
    assert.equal(built.runtime.getGoal(), null);

    controller.send({
      type: "approval",
      id: request.id,
      turnId: request.turnId,
      decision: "approve",
    });
    await controller.waitFor("turn_end");
  } finally {
    controller.close();
    viewer?.close();
    await server.close();
  }
});

test("goal pause during a turn stops before the next model call", async () => {
  const log: string[] = [];
  const provider = new FakeProvider([
    { toolCalls: [{ id: "g1", name: "mutate", arguments: {} }] },
    { text: "should not run" },
  ]);
  const built = buildRuntime([], { provider, tools: [mutatingTool(log)] });
  built.runtime.setGoal("Ship it", built.session);
  built.runtime.setGoalCriteria(["tests pass"], built.session);
  const server = await start(built);
  const controller = new Client(server.wsUrl);
  try {
    await controller.open();
    await controller.waitFor("hello");

    controller.send({ type: "input", text: "mutate please" });
    const request = await controller.waitFor("approval_request");

    const pauseIndex = controller.messages.length;
    controller.send({ type: "goal_action", action: "pause" });
    const paused = await controller.waitForMatchingFrom(
      pauseIndex,
      (m) =>
        m.type === "event" &&
        m.event.type === "goal_state" &&
        m.event.goal?.status === "paused",
    );
    assert.equal(paused.event.goal.status, "paused");
    const notice = await controller.waitForMatchingFrom(
      pauseIndex,
      (m) => m.type === "notice" && /Goal paused/.test(m.message),
    );
    assert.match(notice.message, /stopping after the current step/);
    assert.equal(built.runtime.getGoal()?.status, "paused");

    const refusalIndex = controller.messages.length;
    controller.send({ type: "set_goal", statement: "mid-turn must not set" });
    const refusal = await controller.waitForMatchingFrom(
      refusalIndex,
      (m) => m.type === "error",
    );
    assert.match(refusal.message, /while a turn is running/);

    controller.send({
      type: "approval",
      id: request.id,
      turnId: request.turnId,
      decision: "approve",
    });
    await controller.waitFor("turn_end");
    assert.equal(provider.calls, 1);
    assert.deepEqual(log, ["allowed"]);
    assert.equal(built.runtime.getGoal()?.status, "paused");
  } finally {
    controller.close();
    await server.close();
  }
});

test("goal resume while a turn runs clears pause without starting a second turn", async () => {
  const log: string[] = [];
  const provider = new FakeProvider([
    { toolCalls: [{ id: "g1", name: "mutate", arguments: {} }] },
    { text: "done" },
  ]);
  const built = buildRuntime([], { provider, tools: [mutatingTool(log)] });
  built.runtime.setGoal("Ship it", built.session);
  const server = await start(built);
  const controller = new Client(server.wsUrl);
  try {
    await controller.open();
    await controller.waitFor("hello");

    controller.send({ type: "input", text: "mutate please" });
    const request = await controller.waitFor("approval_request");

    const pauseIndex = controller.messages.length;
    controller.send({ type: "goal_action", action: "pause" });
    await controller.waitForMatchingFrom(
      pauseIndex,
      (m) =>
        m.type === "event" &&
        m.event.type === "goal_state" &&
        m.event.goal?.status === "paused",
    );

    const resumeIndex = controller.messages.length;
    controller.send({ type: "goal_action", action: "resume" });
    await controller.waitForMatchingFrom(
      resumeIndex,
      (m) =>
        m.type === "event" &&
        m.event.type === "goal_state" &&
        m.event.goal?.status === "active",
    );
    await controller.waitForMatchingFrom(
      resumeIndex,
      (m) => m.type === "notice" && m.message === "Goal resumed",
    );
    assert.equal(provider.calls, 1);

    controller.send({
      type: "approval",
      id: request.id,
      turnId: request.turnId,
      decision: "approve",
    });
    await controller.waitFor("turn_end");
    assert.equal(provider.calls, 2);
    assert.deepEqual(log, ["allowed"]);
    assert.equal(built.runtime.getGoal()?.status, "active");
  } finally {
    controller.close();
    await server.close();
  }
});

test("goal pause with no goal reports an error in the browser", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const controller = new Client(server.wsUrl);
  try {
    await controller.open();
    await controller.waitFor("hello");
    const errorWait = controller.waitFor("error");
    controller.send({ type: "goal_action", action: "pause" });
    const error = await errorWait;
    assert.match(error.message, /no goal set/);
    assert.equal(built.runtime.getGoal(), null);
  } finally {
    controller.close();
    await server.close();
  }
});
