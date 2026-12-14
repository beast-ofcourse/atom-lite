// Contract: at settle, an active goal is held for independent review.
// PROMISE-DONE completes and delivers; NOT-YET/INCONCLUSIVE loop findings
// back within two rounds; exhaustion delivers a not-verified warning with
// the goal still active; without a reviewer, legacy behaviour is unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { goalTool, writeTool } from "../../dist/tools/index.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { ModelRequest } from "../../dist/types.js";
import type {
  GoalReviewerSpawner,
  GoalReviewPacket,
} from "../../dist/runtime/goal-review.js";

class EventedSession {
  messages: any[] = [];
  events: any[] = [];
  appendMessage(message: any): void {
    this.messages.push(message);
  }
  appendEvent(partial: any): any {
    const ev = { timestamp: new Date().toISOString(), ...partial };
    this.events.push(ev);
    return ev;
  }
}

class RecordingProvider implements ProviderAdapter {
  readonly id = "recording";
  requests: ModelRequest[] = [];
  private index = 0;
  private responses: any[];
  constructor(responses: any[]) {
    this.responses = responses;
  }
  async generate(request: ModelRequest): Promise<any> {
    this.requests.push(request);
    const response = this.responses[this.index++] ?? { text: "done" };
    const toolCalls = response.toolCalls ?? [];
    return {
      message: {
        role: "assistant",
        content: response.text
          ? [{ type: "text", text: response.text }]
          : undefined,
        toolCalls: toolCalls.length ? toolCalls : undefined,
      },
      toolCalls,
      finishReason: toolCalls.length ? "tool_calls" : "stop",
      usage: response.usage,
    };
  }
}

function scriptedReviewer(outputs: string[]) {
  const packets: GoalReviewPacket[] = [];
  let index = 0;
  const spawner: GoalReviewerSpawner = async (packet) => {
    packets.push(packet);
    return outputs[index++] ?? outputs[outputs.length - 1] ?? "";
  };
  return { packets, spawner, calls: () => index };
}

const passJson = (summary = "looks good") =>
  JSON.stringify({
    verdict: "PROMISE-DONE",
    criteria: [
      { criterion: "tests pass", met: true, evidence: "a.txt:1" },
    ],
    findings: [],
    summary,
  });

const notYetJson = () =>
  JSON.stringify({
    verdict: "NOT-YET",
    criteria: [
      { criterion: "tests pass", met: false, evidence: "" },
    ],
    findings: [
      {
        severity: "P1",
        file: "a.txt",
        line: 1,
        issue: "tests not actually run",
        fix: "run the tests",
      },
    ],
    summary: "not yet",
  });

function setup(
  responses: any[],
  spawner?: GoalReviewerSpawner,
  tools: any[] = [],
) {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const session = new EventedSession();
  const provider = new RecordingProvider(responses);
  const events: any[] = [];
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools,
    goalReviewer: spawner,
    onEvent: (event) => events.push(event),
  });
  return { dir, session, provider, runtime, events };
}

const turn = (runtime: AgentRuntime, session: any, signal?: AbortSignal) =>
  runtime.runAgentTurn(
    "work",
    session as any,
    signal ?? new AbortController().signal,
  );

const writeCall = (path: string, content: string, id = "w1") => ({
  toolCalls: [
    { id, name: "write", arguments: { path, content } },
  ],
});

test("PROMISE-DONE completes the goal and delivers the held answer", async () => {
  const review = scriptedReviewer([passJson()]);
  const { session, runtime, events } = setup(
    [{ text: "done — tests pass" }],
    review.spawner,
  );
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);

  const result = await turn(runtime, session);

  assert.equal(review.calls(), 1);
  assert.equal(review.packets[0].statement, "Ship it");
  assert.deepEqual(review.packets[0].criteria, ["tests pass"]);
  assert.match(review.packets[0].finalClaim, /tests pass/);
  assert.match(result, /Goal review: PROMISE-DONE \(round 1\)/);
  assert.match(result, /looks good/);
  assert.equal(runtime.getGoal()?.status, "complete");
  assert.equal(runtime.getGoal()?.review?.state, "passed");
  assert.equal(runtime.getGoal()?.review?.attempts, 1);
  assert.ok(events.some((e) => e.type === "goal_review_started" && e.round === 1));
  assert.ok(
    events.some(
      (e) => e.type === "goal_review_verdict" && e.verdict === "PROMISE-DONE",
    ),
  );
  assert.ok(session.events.some((e) => e.type === "goal_review"));
});

test("NOT-YET returns findings to the agent; a fix then passes in round 2", async () => {
  const review = scriptedReviewer([notYetJson(), passJson("fixed")]);
  const { dir, session, runtime, provider } = setup(
    [
      { text: "done — tests pass" },
      writeCall("b.txt", "fixed content"),
      { text: "done now — tests pass" },
    ],
    review.spawner,
    [writeTool],
  );
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);

  const result = await turn(runtime, session);

  assert.equal(review.calls(), 2);
  assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "fixed content");
  assert.match(result, /Goal review: PROMISE-DONE \(round 2\)/);
  assert.equal(runtime.getGoal()?.status, "complete");
  // Findings reached the model as a continuation before round 2.
  const joined = provider.requests
    .map((r) => JSON.stringify(r.messages))
    .join("\n");
  assert.match(joined, /NOT-YET/);
  assert.match(joined, /tests not actually run/);
});

test("unchanged work after NOT-YET escalates without a second review", async () => {
  const review = scriptedReviewer([notYetJson()]);
  const { session, runtime } = setup(
    [{ text: "done — tests pass" }, { text: "still done — tests pass" }],
    review.spawner,
  );
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);

  const result = await turn(runtime, session);

  assert.equal(review.calls(), 1);
  assert.match(result, /Goal not verified/);
  assert.equal(runtime.getGoal()?.status, "active");
  assert.equal(runtime.getGoal()?.review?.state, "exhausted");
});

test("two failed rounds on changed work exhaust; later settles do not respawn", async () => {
  const review = scriptedReviewer([notYetJson(), notYetJson()]);
  const { session, runtime } = setup(
    [
      { text: "done — tests pass" },
      writeCall("b.txt", "v1", "w1"),
      { text: "done again — tests pass" },
      writeCall("b.txt", "v2", "w2"),
      { text: "done thrice — tests pass" },
    ],
    review.spawner,
    [writeTool],
  );
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);

  const result = await turn(runtime, session);
  assert.equal(review.calls(), 2);
  assert.match(result, /Goal not verified/);
  assert.equal(runtime.getGoal()?.review?.state, "exhausted");
  assert.equal(runtime.getGoal()?.status, "active");

  const again = await turn(runtime, session);
  assert.equal(review.calls(), 2);
  assert.doesNotMatch(again, /PROMISE-DONE/);
});

test("invalid reviewer output is inconclusive, never done", async () => {
  const review = scriptedReviewer(["no json here", passJson()]);
  const { session, runtime } = setup(
    [
      { text: "done — tests pass" },
      writeCall("b.txt", "v1"),
      { text: "done — tests pass" },
    ],
    review.spawner,
    [writeTool],
  );
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);

  const result = await turn(runtime, session);

  assert.equal(review.calls(), 2);
  assert.match(result, /PROMISE-DONE \(round 2\)/);
  assert.equal(runtime.getGoal()?.status, "complete");
});

test("unparseable reviewer output alone never completes the goal", async () => {
  const review = scriptedReviewer(["garbage", "garbage"]);
  const { session, runtime } = setup(
    [
      { text: "done — tests pass" },
      writeCall("b.txt", "v1"),
      { text: "done — tests pass" },
    ],
    review.spawner,
    [writeTool],
  );
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);

  const result = await turn(runtime, session);

  assert.equal(review.calls(), 2);
  assert.match(result, /Goal not verified/);
  assert.equal(runtime.getGoal()?.status, "active");
});

test("unmet local criteria nudge without spawning a reviewer", async () => {
  const review = scriptedReviewer([passJson()]);
  const { session, runtime } = setup([{ text: "done" }], review.spawner);
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);

  const result = await turn(runtime, session);

  assert.equal(review.calls(), 0);
  assert.match(result, /^done/);
  assert.match(result, /Goal not complete: criteria unmet \(tests pass\)/);
  assert.equal(runtime.getGoal()?.status, "active");
});

test("unchanged work after an inconclusive verdict escalates without round 2", async () => {
  const inconclusive = JSON.stringify({
    verdict: "INCONCLUSIVE",
    criteria: [],
    findings: [],
    summary: "cannot judge",
  });
  const review = scriptedReviewer([inconclusive]);
  const { session, runtime } = setup(
    [{ text: "done — tests pass" }, { text: "still done — tests pass" }],
    review.spawner,
  );
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);

  const result = await turn(runtime, session);

  assert.equal(review.calls(), 1);
  assert.match(result, /Goal not verified/);
  assert.equal(runtime.getGoal()?.review?.state, "exhausted");
  assert.equal(runtime.getGoal()?.review?.lastVerdict, "INCONCLUSIVE");
});

test("no goal and paused goal spawn no reviewer", async () => {
  const review = scriptedReviewer([passJson()]);
  const { session, runtime } = setup(
    [{ text: "done — tests pass" }],
    review.spawner,
  );
  await turn(runtime, session);
  assert.equal(review.calls(), 0);

  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);
  runtime.pauseGoal(session as any);
  const paused = await turn(runtime, session);
  assert.equal(paused, "GOAL_PAUSED");
  assert.equal(review.calls(), 0);
});

test("without a spawner the legacy behaviour is unchanged", async () => {
  const { session, runtime } = setup([{ text: "plain done" }]);
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);

  const result = await turn(runtime, session);

  assert.equal(result, "plain done");
  assert.equal(runtime.getGoal()?.status, "active");
});

test("abort during review cancels, consumes no attempt, keeps goal armed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const session = new EventedSession();
  const provider = new RecordingProvider([{ text: "done — tests pass" }]);
  const spawner: GoalReviewerSpawner = (_packet, signal) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(new Error("aborted")),
        { once: true },
      );
    });
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [],
    goalReviewer: spawner,
  });
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);

  const controller = new AbortController();
  const pending = runtime.runAgentTurn(
    "work",
    session as any,
    controller.signal,
  );
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(pending, /USER_CANCELLED/);

  const goal = runtime.getGoal();
  assert.equal(goal?.status, "active");
  assert.equal(goal?.review?.attempts, 0);
  assert.equal(goal?.review?.state, "armed");
});

test("model goal completion is a pending request approved by review", async () => {
  const review = scriptedReviewer([passJson()]);
  const { session, runtime, provider } = setup(
    [
      {
        toolCalls: [
          {
            id: "g1",
            name: "goal",
            arguments: { action: "complete", evidence: "tests pass" },
          },
        ],
      },
      { text: "done — tests pass" },
    ],
    review.spawner,
    [goalTool],
  );
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);

  const result = await turn(runtime, session);

  assert.match(JSON.stringify(provider.requests[1].messages), /pendingReview/);
  assert.equal(runtime.getGoal()?.status, "complete");
  assert.equal(runtime.getGoal()?.review?.state, "passed");
  assert.match(result, /PROMISE-DONE/);
});

test("user completeGoal records provenance; force bypasses the local gate", async () => {
  const { session, runtime } = setup([{ text: "x" }]);
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);

  const blocked = runtime.completeGoal(undefined, session as any);
  assert.equal(blocked.ok, false);
  assert.equal(runtime.getGoal()?.status, "active");

  const forced = runtime.completeGoal(undefined, session as any, {
    force: true,
  });
  assert.equal(forced.ok, true);
  assert.equal(runtime.getGoal()?.review?.state, "forced");

  const second = setup([{ text: "x" }]);
  second.runtime.setGoal("Ship it", second.session as any);
  second.runtime.setGoalCriteria(["tests pass"], second.session as any);
  const userDone = second.runtime.completeGoal(
    "tests pass",
    second.session as any,
  );
  assert.equal(userDone.ok, true);
  assert.equal(second.runtime.getGoal()?.review?.state, "user-completed");
});

test("review with no declared criteria judges the statement", async () => {
  const outputs = [
    JSON.stringify({
      verdict: "PROMISE-DONE",
      criteria: [],
      findings: [],
      summary: "statement satisfied",
    }),
  ];
  const review = scriptedReviewer(outputs);
  const { session, runtime } = setup([{ text: "done" }], review.spawner);
  runtime.setGoal("Ship it", session as any);

  const result = await turn(runtime, session);

  assert.equal(review.calls(), 1);
  assert.match(result, /PROMISE-DONE/);
  assert.equal(runtime.getGoal()?.status, "complete");
});

test("real session object works (InMemorySession compatibility)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const review = scriptedReviewer([passJson()]);
  const provider = new RecordingProvider([{ text: "done — tests pass" }]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [],
    goalReviewer: review.spawner,
  });
  const session = new InMemorySession("s1", dir, "fake");
  runtime.setGoal("Ship it", session as any);
  runtime.setGoalCriteria(["tests pass"], session as any);
  const result = await runtime.runAgentTurn(
    "work",
    session,
    new AbortController().signal,
  );
  assert.match(result, /PROMISE-DONE/);
  assert.equal(runtime.getGoal()?.status, "complete");
});
