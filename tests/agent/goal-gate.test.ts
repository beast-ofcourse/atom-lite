import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GoalGateController,
  MAX_GOAL_LOCAL_NUDGES,
  MAX_GOAL_REVIEW_ROUNDS,
  formatGoalReviewFindings,
  goalReviewExhaustedText,
} from "../../dist/agent/goal-gate.js";
import { GoalStore } from "../../dist/runtime/goal.js";
import type { AgentEvent, AgentSession } from "../../dist/agent/types.js";
import type {
  GoalReviewPacket,
  GoalReviewerSpawner,
  ValidatedGoalVerdict,
} from "../../dist/runtime/goal-review.js";

class MockSession implements AgentSession {
  messages: AgentSession["messages"] = [];
  events: Array<Record<string, unknown>> = [];

  appendMessage(message: AgentSession["messages"][number]): void {
    this.messages.push(message);
  }

  appendEvent(partial: Record<string, unknown>): Record<string, unknown> {
    const ev = { timestamp: new Date().toISOString(), ...partial };
    this.events.push(ev);
    return ev;
  }
}

function makeWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "goal-gate-ws-"));
}

function passJson(summary = "verified"): string {
  return JSON.stringify({
    verdict: "PROMISE-DONE",
    criteria: [{ criterion: "tests pass", met: true, evidence: "test.ts:1" }],
    findings: [],
    summary,
  });
}

function notYetJson(summary = "missing verification"): string {
  return JSON.stringify({
    verdict: "NOT-YET",
    criteria: [{ criterion: "tests pass", met: false, evidence: "" }],
    findings: [
      {
        severity: "P1",
        file: "src/app.ts",
        line: 42,
        issue: "edge case fails",
        fix: "handle null input",
      },
    ],
    summary,
  });
}

function createController(opts?: {
  workspace?: string;
  goalStore?: GoalStore;
  goalReviewer?: GoalReviewerSpawner;
}) {
  const workspace = opts?.workspace ?? makeWorkspace();
  const events: AgentEvent[] = [];
  const controller = new GoalGateController({
    workspace,
    goalStore: opts?.goalStore,
    goalReviewer: opts?.goalReviewer,
    emitEvent: (event) => events.push(event),
  });
  return { workspace, events, controller };
}

test("exports constants and pure formatters accurately", () => {
  assert.equal(MAX_GOAL_REVIEW_ROUNDS, 2);
  assert.equal(MAX_GOAL_LOCAL_NUDGES, 3);

  assert.equal(
    goalReviewExhaustedText(2, "missing tests"),
    "\n\nGoal not verified: independent review did not pass after 2 round(s) — missing tests. The goal remains active. Run /goal resume to re-verify, /goal complete to accept as-is, or /goal clear to drop it.",
  );
  assert.equal(
    goalReviewExhaustedText(1),
    "\n\nGoal not verified: independent review did not pass after 1 round(s). The goal remains active. Run /goal resume to re-verify, /goal complete to accept as-is, or /goal clear to drop it.",
  );

  const detailed: ValidatedGoalVerdict = {
    verdict: "NOT-YET",
    reason: "criteria failed",
    summary: "overall summary",
    findings: [
      {
        severity: "P0",
        file: "a.ts",
        line: 10,
        issue: "crash",
        fix: "guard null",
      },
      { severity: "P1", file: "b.ts", issue: "leak" },
      { severity: "P2", issue: "missing docs", fix: "document API" },
    ],
    criteria: [
      { criterion: "c1", met: true, evidence: "ok" },
      { criterion: "c2", met: false, evidence: "" },
    ],
  };
  assert.equal(
    formatGoalReviewFindings(detailed),
    [
      "Reason: criteria failed",
      "[P0] a.ts:10: crash Fix: guard null",
      "[P1] b.ts: leak",
      "[P2] workspace: missing docs Fix: document API",
      "Unmet criterion: c2",
    ].join("\n"),
  );

  const summaryOnly: ValidatedGoalVerdict = {
    verdict: "INCONCLUSIVE",
    criteria: [],
    findings: [],
    summary: "unable to verify",
  };
  assert.equal(formatGoalReviewFindings(summaryOnly), "unable to verify");

  const empty: ValidatedGoalVerdict = {
    verdict: "INCONCLUSIVE",
    criteria: [],
    findings: [],
    summary: "",
  };
  assert.equal(formatGoalReviewFindings(empty), "No findings supplied.");
});

test("CRUD methods mutate store, emit goal_state events, and persist to session", () => {
  const session = new MockSession();
  const { events, controller } = createController();

  assert.equal(controller.hasReviewer(), false);
  assert.equal(controller.getGoal(), null);
  assert.equal(controller.getStatus(), null);
  assert.equal(controller.renderForPrompt(), null);
  assert.equal(controller.continuationInput(), null);

  // setGoal / setGoalCriteria / setGoalConstraints
  const g1 = controller.setGoal("Ship feature", session);
  assert.equal(g1.statement, "Ship feature");
  assert.equal(g1.status, "active");
  assert.equal(controller.getStatus(), "active");

  const g2 = controller.setGoalCriteria(
    ["tests pass", "docs updated"],
    session,
  );
  assert.deepEqual(g2.criteria, ["tests pass", "docs updated"]);

  const g3 = controller.setGoalConstraints("no new deps", session);
  assert.equal(g3.constraints, "no new deps");

  assert.match(controller.renderForPrompt() ?? "", /Ship feature/);
  assert.match(controller.renderForPrompt() ?? "", /no new deps/);
  assert.deepEqual(controller.continuationInput(), {
    statement: "Ship feature",
    criteria: ["tests pass", "docs updated"],
    nextAction: "Complete criterion [c1]: tests pass",
  });

  // pauseGoal: emits/persists only on actual transition
  const countBeforePause = events.length;
  const sessionCountBeforePause = session.events.length;
  const paused = controller.pauseGoal(session);
  assert.equal(paused?.status, "paused");
  assert.equal(events.length, countBeforePause + 1);
  assert.equal(session.events.length, sessionCountBeforePause + 1);

  // Pausing again is a no-op (no duplicate event or persist)
  const pausedAgain = controller.pauseGoal(session);
  assert.equal(pausedAgain?.status, "paused");
  assert.equal(events.length, countBeforePause + 1);
  assert.equal(session.events.length, sessionCountBeforePause + 1);

  // resumeGoal: emits/persists on transition from paused -> active
  const resumed = controller.resumeGoal(session);
  assert.equal(resumed?.status, "active");
  assert.equal(events.length, countBeforePause + 2);
  assert.equal(session.events.length, sessionCountBeforePause + 2);

  // Resuming again while active & not exhausted is a no-op
  controller.resumeGoal(session);
  assert.equal(events.length, countBeforePause + 2);
  assert.equal(session.events.length, sessionCountBeforePause + 2);

  // Resuming when review state is exhausted rearms review and commits
  controller.getStore().recordReview({
    state: "exhausted",
    attempts: 2,
    lastVerdict: "NOT-YET",
  });
  const rearmed = controller.resumeGoal(session);
  assert.equal(rearmed?.status, "active");
  assert.equal(rearmed?.review?.state, "armed");
  assert.equal(rearmed?.review?.attempts, 0);
  assert.equal(events.length, countBeforePause + 3);
  assert.equal(session.events.length, sessionCountBeforePause + 3);

  // completeGoal: blocked when criteria unmet (no event/persist)
  const beforeBlocked = events.length;
  const blocked = controller.completeGoal("only tests pass", session);
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.unmet, ["docs updated"]);
  assert.equal(blocked.goal?.status, "active");
  assert.equal(events.length, beforeBlocked);

  // completeGoal: normal completion records user-completed provenance
  const done = controller.completeGoal("tests pass and docs updated", session);
  assert.equal(done.ok, true);
  assert.deepEqual(done.unmet, []);
  assert.equal(done.goal?.status, "complete");
  assert.equal(done.goal?.review?.state, "user-completed");
  assert.equal(events.length, beforeBlocked + 1);

  // completeGoal: forced bypasses criteria and records forced provenance
  controller.setGoal("Forceable", session);
  controller.setGoalCriteria(["must verify"], session);
  const forced = controller.completeGoal(undefined, session, { force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.goal?.status, "complete");
  assert.equal(forced.goal?.review?.state, "forced");

  // clearGoal: clears and persists null
  controller.clearGoal(session);
  assert.equal(controller.getGoal(), null);
  assert.equal(controller.getStatus(), null);
  const lastStateEvent = events[events.length - 1];
  assert.deepEqual(lastStateEvent, { type: "goal_state", goal: null });
  const lastSessionEvent = session.events[session.events.length - 1];
  assert.equal(lastSessionEvent.type, "goal_updated");
  assert.equal(lastSessionEvent.goal, null);

  // completeGoal when no goal is set
  assert.deepEqual(controller.completeGoal("anything", session), {
    ok: false,
    unmet: [],
    goal: null,
  });

  // resetSessionState clears goal, persists when session given, and emits state
  controller.setGoal("Temporary", session);
  const beforeResetEvents = events.length;
  const beforeResetPersisted = session.events.length;
  controller.resetSessionState(session);
  assert.equal(controller.getGoal(), null);
  assert.equal(events.length, beforeResetEvents + 1);
  assert.equal(session.events.length, beforeResetPersisted + 1);
  assert.equal(session.events[session.events.length - 1].goal, null);

  // persist tolerates sessions without appendEvent
  controller.setGoal("No-append", {});
  assert.equal(controller.getGoal()?.statement, "No-append");
});

test("restoreFromSession vs restoreForSwitch with owned GoalStore", () => {
  const { controller } = createController();
  controller.setGoal("Initial goal");
  const initialStore = controller.getStore();

  // restoreFromSession with no goal_updated preserves existing goal
  controller.restoreFromSession({ events: [{ type: "user_message" }] });
  assert.equal(controller.getGoal()?.statement, "Initial goal");
  assert.equal(controller.getStore(), initialStore);

  // restoreFromSession with null/undefined/throwing getActivePath preserves existing goal
  controller.restoreFromSession(null);
  controller.restoreFromSession(undefined);
  controller.restoreFromSession({
    getActivePath() {
      throw new Error("boom");
    },
  });
  assert.equal(controller.getGoal()?.statement, "Initial goal");

  // restoreFromSession picks the newest goal_updated event
  controller.restoreFromSession({
    events: [
      {
        type: "goal_updated",
        goal: { statement: "Older", criteria: [], status: "active" },
      },
      {
        type: "goal_updated",
        goal: { statement: "Newer", criteria: ["c1"], status: "paused" },
      },
    ],
  });
  assert.equal(controller.getGoal()?.statement, "Newer");
  assert.equal(controller.getGoal()?.status, "paused");
  assert.notEqual(controller.getStore(), initialStore);

  // restoreFromSession works with getActivePath() projection
  controller.restoreFromSession({
    getActivePath: () => [
      {
        type: "goal_updated",
        goal: { statement: "From active path", criteria: [], status: "active" },
      },
    ],
  });
  assert.equal(controller.getGoal()?.statement, "From active path");

  // restoreForSwitch replaces with null when switched session has no goal_updated
  controller.restoreForSwitch({ events: [{ type: "session_started" }] });
  assert.equal(controller.getGoal(), null);

  // restoreForSwitch restores when goal_updated is present
  controller.restoreForSwitch({
    events: [
      {
        type: "goal_updated",
        goal: { statement: "Branch B", criteria: ["b1"], status: "active" },
      },
    ],
  });
  assert.equal(controller.getGoal()?.statement, "Branch B");

  // restoreFromSession respects explicit goal_updated with goal: null
  controller.restoreFromSession({
    events: [{ type: "goal_updated", goal: null }],
  });
  assert.equal(controller.getGoal(), null);
});

test("restoreFromSession vs restoreForSwitch with injected GoalStore preserves instance identity", () => {
  const injected = new GoalStore();
  injected.set("Injected initial");
  const { controller } = createController({ goalStore: injected });
  assert.equal(controller.getStore(), injected);

  // restoreFromSession with no goal_updated keeps existing injected state
  controller.restoreFromSession({ events: [] });
  assert.equal(controller.getStore(), injected);
  assert.equal(injected.get()?.statement, "Injected initial");

  // restoreFromSession with goal_updated mutates injected store in place
  controller.restoreFromSession({
    events: [
      {
        type: "goal_updated",
        goal: { statement: "Updated injected", criteria: [], status: "active" },
      },
    ],
  });
  assert.equal(controller.getStore(), injected);
  assert.equal(injected.get()?.statement, "Updated injected");

  // restoreForSwitch with no goal_updated clears injected store in place
  controller.restoreForSwitch({ events: [] });
  assert.equal(controller.getStore(), injected);
  assert.equal(injected.get(), null);
  assert.equal(controller.getGoal(), null);

  // restoreForSwitch with goal_updated updates injected store in place
  controller.restoreForSwitch({
    events: [
      {
        type: "goal_updated",
        goal: {
          statement: "Switched injected",
          criteria: [],
          status: "paused",
        },
      },
    ],
  });
  assert.equal(controller.getStore(), injected);
  assert.equal(injected.get()?.statement, "Switched injected");
  assert.equal(injected.status, "paused");
});

test("captureSnapshot and syncIfMutated persist and emit only when status or review changes", () => {
  const session = new MockSession();
  const { events, controller } = createController();
  controller.setGoal("Track mutations", session);
  events.length = 0;
  session.events.length = 0;

  // No mutation -> false, no events/persistence
  const snap1 = controller.captureSnapshot();
  assert.equal(controller.syncIfMutated(snap1, session), false);
  assert.equal(events.length, 0);
  assert.equal(session.events.length, 0);

  // Review mutated (e.g. by goal tool calling requestCompletion) -> true
  controller.getStore().requestCompletion("tests pass");
  assert.equal(controller.syncIfMutated(snap1, session), true);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "goal_state");
  assert.equal(session.events.length, 1);
  assert.equal(session.events[0].type, "goal_updated");

  // Status mutated (e.g. by goal tool calling complete) -> true
  const snap2 = controller.captureSnapshot();
  events.length = 0;
  session.events.length = 0;
  controller.getStore().complete();
  assert.equal(controller.syncIfMutated(snap2, session), true);
  assert.equal(events.length, 1);
  assert.equal(session.events.length, 1);
  assert.equal(controller.getStatus(), "complete");
});

test("runReviewGate delivers immediately when reviewer absent, no goal, paused, or terminal review state", async () => {
  const session = new MockSession();
  const signal = new AbortController().signal;

  // 1. No reviewer configured
  const noReviewer = createController();
  noReviewer.controller.setGoal("Ship", session);
  noReviewer.controller.setGoalCriteria(["tests pass"], session);
  const d1 = await noReviewer.controller.runReviewGate({
    session,
    finalText: "plain answer",
    signal,
    changedPaths: new Set(),
    bashCommands: [],
    budget: { localNudges: 0 },
  });
  assert.deepEqual(d1, { action: "deliver", text: "plain answer" });

  // 2. Reviewer configured, various bypass states
  let calls = 0;
  const spawner: GoalReviewerSpawner = async () => {
    calls += 1;
    return passJson();
  };
  const { controller } = createController({ goalReviewer: spawner });
  assert.equal(controller.hasReviewer(), true);

  // No goal
  assert.deepEqual(
    await controller.runReviewGate({
      session,
      finalText: "no goal",
      signal,
      changedPaths: [],
      bashCommands: [],
      budget: { localNudges: 0 },
    }),
    { action: "deliver", text: "no goal" },
  );

  // Paused goal
  controller.setGoal("Ship", session);
  controller.setGoalCriteria(["tests pass"], session);
  controller.pauseGoal(session);
  assert.deepEqual(
    await controller.runReviewGate({
      session,
      finalText: "paused",
      signal,
      changedPaths: [],
      bashCommands: [],
      budget: { localNudges: 0 },
    }),
    { action: "deliver", text: "paused" },
  );

  // Terminal review states on active goal: exhausted, passed, forced, user-completed
  controller.resumeGoal(session);
  for (const state of [
    "exhausted",
    "passed",
    "forced",
    "user-completed",
  ] as const) {
    controller.getStore().recordReview({ state, attempts: 1 });
    assert.deepEqual(
      await controller.runReviewGate({
        session,
        finalText: `state:${state}`,
        signal,
        changedPaths: [],
        bashCommands: [],
        budget: { localNudges: 0 },
      }),
      { action: "deliver", text: `state:${state}` },
    );
  }
  assert.equal(calls, 0);
});

test("runReviewGate nudges up to 3 times on unmet local criteria, then delivers unmet notice", async () => {
  let calls = 0;
  const spawner: GoalReviewerSpawner = async () => {
    calls += 1;
    return passJson();
  };
  const session = new MockSession();
  const { controller } = createController({ goalReviewer: spawner });
  controller.setGoal("Ship", session);
  controller.setGoalCriteria(["tests pass", "lint clean"], session);

  const budget = { localNudges: 0 };
  const signal = new AbortController().signal;

  for (let i = 1; i <= MAX_GOAL_LOCAL_NUDGES; i++) {
    const decision = await controller.runReviewGate({
      session,
      finalText: "done",
      signal,
      changedPaths: new Set(),
      bashCommands: [],
      budget,
    });
    assert.deepEqual(decision, { action: "continue" });
    assert.equal(budget.localNudges, i);
    // Goal feedback is persisted as a typed marker event, never polluting human session.messages.
    assert.equal(session.messages.length, 0);
    const feedbackEvents = session.events.filter(
      (e) => e.type === "goal_feedback",
    );
    assert.equal(feedbackEvents.length, i);
    const last = feedbackEvents[feedbackEvents.length - 1]!;
    assert.equal(last.kind, "nudge");
    assert.match(
      String(last.content),
      /Goal criteria are not yet met: tests pass; lint clean/,
    );
  }

  // 4th attempt delivers unmet notice without invoking reviewer
  const finalDecision = await controller.runReviewGate({
    session,
    finalText: "still done",
    signal,
    changedPaths: new Set(),
    bashCommands: [],
    budget,
  });
  assert.equal(finalDecision.action, "deliver");
  assert.equal(
    finalDecision.text,
    "still done\n\nGoal not complete: criteria unmet (tests pass; lint clean). The goal remains active.",
  );
  assert.equal(calls, 0);
  assert.equal(controller.getStatus(), "active");
});

test("runReviewGate PROMISE-DONE completes goal with reviewed provenance and emits expected events", async () => {
  const ws = makeWorkspace();
  const ws2 = makeWorkspace();
  writeFileSync(join(ws2, "feature.ts"), "export const ok = true;\n");

  const packets: GoalReviewPacket[] = [];
  let stateDuringReview: string | undefined;
  const session = new MockSession();
  const events: AgentEvent[] = [];
  const controller = new GoalGateController({
    workspace: ws,
    goalReviewer: async (packet) => {
      packets.push(packet);
      stateDuringReview = controller.getGoal()?.review?.state;
      return passJson("all checks green");
    },
    emitEvent: (event) => events.push(event),
  });

  controller.setWorkspace(ws2);
  controller.setGoal("Ship feature", session);
  controller.setGoalCriteria(["tests pass"], session);
  controller.setGoalConstraints("keep it tiny", session);
  controller.getStore().requestCompletion("tests pass");
  events.length = 0;
  session.events.length = 0;

  const decision = await controller.runReviewGate({
    session,
    finalText: "all finished",
    signal: new AbortController().signal,
    changedPaths: new Set(["feature.ts"]),
    bashCommands: ["npm test"],
    budget: { localNudges: 0 },
  });

  assert.equal(stateDuringReview, "verifying");
  assert.equal(packets.length, 1);
  assert.equal(packets[0].statement, "Ship feature");
  assert.deepEqual(packets[0].criteria, ["tests pass"]);
  assert.equal(packets[0].constraints, "keep it tiny");
  assert.equal(packets[0].finalClaim, "all finished");
  assert.match(packets[0].changeEvidence, /feature\.ts/);

  assert.deepEqual(decision, {
    action: "deliver",
    text: "all finished\n\nGoal review: PROMISE-DONE (round 1) — all checks green",
  });

  const goal = controller.getGoal();
  assert.equal(goal?.status, "complete");
  assert.equal(goal?.review?.state, "passed");
  assert.equal(goal?.review?.attempts, 1);
  assert.equal(goal?.review?.lastVerdict, "PROMISE-DONE");
  assert.equal(goal?.review?.lastSummary, "all checks green");
  assert.equal(goal?.review?.pendingEvidence, undefined);

  assert.deepEqual(
    events.map((e) => e.type),
    ["goal_state", "goal_review_started", "goal_state", "goal_review_verdict"],
  );
  assert.deepEqual(events[1], {
    type: "goal_review_started",
    round: 1,
    tier: "reviewer",
  });
  assert.deepEqual(events[3], {
    type: "goal_review_verdict",
    verdict: "PROMISE-DONE",
    round: 1,
    summary: "all checks green",
  });

  const reviewEvent = session.events.find((e) => e.type === "goal_review");
  assert.ok(reviewEvent);
  assert.equal(reviewEvent.verdict, "PROMISE-DONE");
  assert.equal(reviewEvent.round, 1);
  assert.equal(reviewEvent.summary, "all checks green");
});

test("runReviewGate NOT-YET injects findings; unchanged fingerprint escalates without re-running reviewer", async () => {
  let calls = 0;
  const spawner: GoalReviewerSpawner = async () => {
    calls += 1;
    return notYetJson("fix edge case");
  };
  const session = new MockSession();
  const { events, controller } = createController({ goalReviewer: spawner });
  controller.setGoal("Ship", session);
  controller.setGoalCriteria(["tests pass"], session);
  events.length = 0;
  session.events.length = 0;

  const signal = new AbortController().signal;
  const budget = { localNudges: 0 };

  // Round 1: NOT-YET -> continue with formatted findings
  const round1 = await controller.runReviewGate({
    session,
    finalText: "done — tests pass",
    signal,
    changedPaths: [],
    bashCommands: [],
    budget,
  });
  assert.deepEqual(round1, { action: "continue" });
  assert.equal(calls, 1);
  assert.equal(controller.getStatus(), "active");
  assert.equal(controller.getGoal()?.review?.state, "armed");
  assert.equal(controller.getGoal()?.review?.attempts, 1);
  assert.equal(controller.getGoal()?.review?.lastVerdict, "NOT-YET");

  assert.equal(session.messages.length, 0);
  const feedbackEvents = session.events.filter(
    (e) => e.type === "goal_feedback",
  );
  assert.equal(feedbackEvents.length, 1);
  const injected = String(feedbackEvents[0]!.content);
  assert.match(injected, /Independent goal review round 1 returned NOT-YET/);
  assert.match(
    injected,
    /\[P1\] src\/app\.ts:42: edge case fails Fix: handle null input/,
  );
  assert.match(injected, /Unmet criterion: tests pass/);

  const verdict1 = events.find((e) => e.type === "goal_review_verdict");
  assert.ok(verdict1 && verdict1.type === "goal_review_verdict");
  assert.equal(verdict1.exhausted, false);

  // Round 2 with unchanged workspace/paths/bashCommands -> escalates without calling reviewer
  events.length = 0;
  const round2 = await controller.runReviewGate({
    session,
    finalText: "still done — tests pass",
    signal,
    changedPaths: [],
    bashCommands: [],
    budget,
  });
  assert.equal(calls, 1);
  assert.equal(round2.action, "deliver");
  assert.equal(
    round2.text,
    "still done — tests pass" + goalReviewExhaustedText(1, "fix edge case"),
  );
  assert.equal(controller.getStatus(), "active");
  assert.equal(controller.getGoal()?.review?.state, "exhausted");

  const verdict2 = events.find((e) => e.type === "goal_review_verdict");
  assert.ok(verdict2 && verdict2.type === "goal_review_verdict");
  assert.equal(verdict2.verdict, "NOT-YET");
  assert.equal(verdict2.exhausted, true);
});

test("runReviewGate runs round 2 when bashCommands change fingerprint and exhausts after MAX_GOAL_REVIEW_ROUNDS", async () => {
  let calls = 0;
  const spawner: GoalReviewerSpawner = async () => {
    calls += 1;
    return notYetJson(`round ${calls} failed`);
  };
  const session = new MockSession();
  const { controller } = createController({ goalReviewer: spawner });
  controller.setGoal("Ship", session);
  controller.setGoalCriteria(["tests pass"], session);

  const signal = new AbortController().signal;
  const budget = { localNudges: 0 };

  const d1 = await controller.runReviewGate({
    session,
    finalText: "done — tests pass",
    signal,
    changedPaths: [],
    bashCommands: ["npm test"],
    budget,
  });
  assert.deepEqual(d1, { action: "continue" });
  assert.equal(calls, 1);
  assert.equal(
    session.events.filter((e) => e.type === "goal_feedback").length,
    1,
  );

  // Different bash command changes fingerprint -> reviewer called for round 2 and exhausts
  const d2 = await controller.runReviewGate({
    session,
    finalText: "fixed — tests pass",
    signal,
    changedPaths: [],
    bashCommands: ["npm test", "npm run lint"],
    budget,
  });
  assert.equal(calls, 2);
  assert.equal(d2.action, "deliver");
  assert.equal(
    d2.text,
    "fixed — tests pass" + goalReviewExhaustedText(2, "round 2 failed"),
  );
  assert.equal(controller.getGoal()?.review?.state, "exhausted");
  assert.equal(controller.getGoal()?.review?.attempts, 2);
  // Exhausted round does not append another feedback event
  assert.equal(
    session.events.filter((e) => e.type === "goal_feedback").length,
    1,
  );
});

test("runReviewGate escalates immediately when armed review already reached MAX_GOAL_REVIEW_ROUNDS", async () => {
  let calls = 0;
  const spawner: GoalReviewerSpawner = async () => {
    calls += 1;
    return passJson();
  };
  const session = new MockSession();
  const { controller } = createController({ goalReviewer: spawner });
  controller.setGoal("Ship", session);
  controller.setGoalCriteria(["tests pass"], session);
  controller.getStore().recordReview({
    state: "armed",
    attempts: MAX_GOAL_REVIEW_ROUNDS,
    lastSummary: "prior failure",
  });

  const decision = await controller.runReviewGate({
    session,
    finalText: "done — tests pass",
    signal: new AbortController().signal,
    changedPaths: [],
    bashCommands: [],
    budget: { localNudges: 0 },
  });

  assert.equal(calls, 0);
  assert.equal(decision.action, "deliver");
  assert.equal(
    decision.text,
    "done — tests pass" +
      goalReviewExhaustedText(MAX_GOAL_REVIEW_ROUNDS, "prior failure"),
  );
  assert.equal(controller.getGoal()?.review?.state, "exhausted");
  assert.equal(controller.getGoal()?.review?.lastVerdict, "NOT-YET");
});

test("runReviewGate abort during reviewer restores armed state without consuming attempt and throws USER_CANCELLED", async () => {
  const abortController = new AbortController();
  let calls = 0;
  const spawner: GoalReviewerSpawner = (_packet, signal) => {
    calls += 1;
    if (calls === 1) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
        abortController.abort();
      });
    }
    return Promise.resolve(passJson("passed on retry"));
  };

  const session = new MockSession();
  const { events, controller } = createController({ goalReviewer: spawner });
  controller.setGoal("Ship", session);
  controller.setGoalCriteria(["tests pass"], session);
  events.length = 0;
  session.events.length = 0;

  await assert.rejects(
    controller.runReviewGate({
      session,
      finalText: "done — tests pass",
      signal: abortController.signal,
      changedPaths: [],
      bashCommands: [],
      budget: { localNudges: 0 },
    }),
    /^Error: USER_CANCELLED$/,
  );

  const afterAbort = controller.getGoal();
  assert.equal(afterAbort?.status, "active");
  assert.equal(afterAbort?.review?.state, "armed");
  assert.equal(afterAbort?.review?.attempts, 0);
  assert.equal(
    events.filter((e) => e.type === "goal_review_verdict").length,
    0,
  );
  assert.equal(
    session.events.filter((e) => e.type === "goal_review").length,
    0,
  );

  // Retry succeeds as round 1 because no attempt was consumed
  const retry = await controller.runReviewGate({
    session,
    finalText: "done — tests pass",
    signal: new AbortController().signal,
    changedPaths: [],
    bashCommands: [],
    budget: { localNudges: 0 },
  });
  assert.deepEqual(retry, {
    action: "deliver",
    text: "done — tests pass\n\nGoal review: PROMISE-DONE (round 1) — passed on retry",
  });
  assert.equal(controller.getGoal()?.review?.attempts, 1);
});

test("runReviewGate converts throwing reviewer into INCONCLUSIVE verdict", async () => {
  let calls = 0;
  const spawner: GoalReviewerSpawner = async () => {
    calls += 1;
    if (calls === 1) throw new Error("provider offline");
    throw "raw failure string";
  };

  const session = new MockSession();
  const { events, controller } = createController({ goalReviewer: spawner });
  controller.setGoal("Ship", session);
  controller.setGoalCriteria(["tests pass"], session);
  events.length = 0;
  session.events.length = 0;

  const signal = new AbortController().signal;
  const budget = { localNudges: 0 };

  // Round 1 throw -> INCONCLUSIVE, armed, continue with reason in findings
  const r1 = await controller.runReviewGate({
    session,
    finalText: "done — tests pass",
    signal,
    changedPaths: [],
    bashCommands: ["cmd1"],
    budget,
  });
  assert.deepEqual(r1, { action: "continue" });
  assert.equal(controller.getGoal()?.review?.state, "armed");
  assert.equal(controller.getGoal()?.review?.attempts, 1);
  assert.equal(controller.getGoal()?.review?.lastVerdict, "INCONCLUSIVE");
  assert.equal(
    controller.getGoal()?.review?.lastSummary,
    "reviewer failed: provider offline",
  );
  const verdict1 = events.find((e) => e.type === "goal_review_verdict");
  assert.ok(verdict1 && verdict1.type === "goal_review_verdict");
  assert.equal(verdict1.verdict, "INCONCLUSIVE");
  assert.equal(verdict1.reason, "reviewer failed: provider offline");
  assert.equal(verdict1.exhausted, false);
  const fb1 = session.events.find((e) => e.type === "goal_feedback");
  assert.ok(fb1);
  assert.match(
    String(fb1.content),
    /Reason: reviewer failed: provider offline/,
  );

  // Round 2 non-Error throw -> INCONCLUSIVE, exhausted, delivers reason in exhausted text
  const r2 = await controller.runReviewGate({
    session,
    finalText: "done again — tests pass",
    signal,
    changedPaths: [],
    bashCommands: ["cmd1", "cmd2"],
    budget,
  });
  assert.equal(r2.action, "deliver");
  assert.equal(
    r2.text,
    "done again — tests pass" +
      goalReviewExhaustedText(2, "reviewer failed: raw failure string"),
  );
  assert.equal(controller.getStatus(), "active");
  assert.equal(controller.getGoal()?.review?.state, "exhausted");
  assert.equal(controller.getGoal()?.review?.lastVerdict, "INCONCLUSIVE");
});

test("runReviewGate passes in round 2 after file changes and omits summary dash when summary is empty", async () => {
  let calls = 0;
  const spawner: GoalReviewerSpawner = async () => {
    calls += 1;
    if (calls === 1) return notYetJson("needs fix");
    return passJson("");
  };
  const session = new MockSession();
  const { workspace, controller } = createController({ goalReviewer: spawner });
  writeFileSync(join(workspace, "app.ts"), "export const v = 1;\n");
  controller.setGoal("Ship", session);
  controller.setGoalCriteria(["tests pass"], session);

  const signal = new AbortController().signal;
  const budget = { localNudges: 0 };

  const r1 = await controller.runReviewGate({
    session,
    finalText: "done — tests pass",
    signal,
    changedPaths: ["app.ts"],
    bashCommands: [],
    budget,
  });
  assert.deepEqual(r1, { action: "continue" });

  // Modify file content so work fingerprint changes
  writeFileSync(join(workspace, "app.ts"), "export const v = 2;\n");

  const r2 = await controller.runReviewGate({
    session,
    finalText: "fixed — tests pass",
    signal,
    changedPaths: ["app.ts"],
    bashCommands: [],
    budget,
  });
  assert.equal(calls, 2);
  assert.deepEqual(r2, {
    action: "deliver",
    text: "fixed — tests pass\n\nGoal review: PROMISE-DONE (round 2)",
  });
  assert.equal(controller.getStatus(), "complete");
  assert.equal(controller.getGoal()?.review?.state, "passed");
  assert.equal(controller.getGoal()?.review?.attempts, 2);
});

test("runReviewGate treats unparseable reviewer output as INCONCLUSIVE and never completes goal", async () => {
  const session = new MockSession();
  const { controller } = createController({
    goalReviewer: async () => "not json at all",
  });
  controller.setGoal("Ship", session);
  controller.setGoalCriteria(["tests pass"], session);

  const decision = await controller.runReviewGate({
    session,
    finalText: "done — tests pass",
    signal: new AbortController().signal,
    changedPaths: [],
    bashCommands: [],
    budget: { localNudges: 0 },
  });

  assert.deepEqual(decision, { action: "continue" });
  assert.equal(controller.getStatus(), "active");
  assert.equal(controller.getGoal()?.review?.lastVerdict, "INCONCLUSIVE");
  const fbUnparseable = session.events.find((e) => e.type === "goal_feedback");
  assert.ok(fbUnparseable);
  assert.match(
    String(fbUnparseable.content),
    /reviewer output was not a verdict object/,
  );
});

test("Tier-1 deterministic checks fast-fail without LLM reviewer, then short-circuit to complete when all pass", async () => {
  let reviewerCalls = 0;
  const session = new MockSession();
  const { workspace, controller } = createController({
    goalReviewer: async () => {
      reviewerCalls += 1;
      return passJson("should not be called");
    },
  });
  const marker = join(workspace, "ready.flag");
  controller.setGoal("Ship deterministic check", session, {
    criteria: [
      {
        text: "ready flag exists",
        check: {
          kind: "command",
          command: `test -f ${JSON.stringify(marker)}`,
        },
      },
    ],
  });

  const budget = { localNudges: 0, checkFixRounds: 0 };
  const signal = new AbortController().signal;

  // Fail round: Tier-1 fails, LLM reviewer is NOT called, feedback injected.
  const r1 = await controller.runReviewGate({
    session,
    finalText: "I think it is done",
    signal,
    changedPaths: [],
    bashCommands: [],
    budget,
  });
  assert.deepEqual(r1, { action: "continue" });
  assert.equal(reviewerCalls, 0);
  assert.equal(controller.getGoal()?.items[0]?.status, "failed");
  assert.equal(
    session.events.some(
      (e) => e.type === "goal_feedback" && e.kind === "check_failed",
    ),
    true,
  );

  // Worker fixes the failure.
  writeFileSync(marker, "ok\n");
  const r2 = await controller.runReviewGate({
    session,
    finalText: "created ready.flag",
    signal,
    changedPaths: ["ready.flag"],
    bashCommands: [],
    budget,
  });
  assert.equal(
    reviewerCalls,
    0,
    "all-check goal with no constraints short-circuits",
  );
  assert.equal(r2.action, "deliver");
  assert.match(r2.text, /Goal verified: All 1 deterministic check/);
  assert.equal(controller.getGoal()?.phase, "complete");
  assert.equal(controller.getGoal()?.review?.provenance, "deterministic");
  assert.equal(controller.getGoal()?.items[0]?.status, "passed");
});

test("pause during in-flight review cancels reviewer and never overwrites paused with complete", async () => {
  const session = new MockSession();
  let resolveReviewer!: (val: string) => void;
  let markEntered!: () => void;
  const reviewerEntered = new Promise<void>((r) => {
    markEntered = r;
  });
  let sawAbort = false;
  const { controller } = createController({
    goalReviewer: async (_packet, signal) => {
      signal.addEventListener("abort", () => {
        sawAbort = true;
      });
      return new Promise<string>((resolve) => {
        resolveReviewer = resolve;
        markEntered();
      });
    },
  });
  controller.setGoal("Ship feature", session, { criteria: ["tests pass"] });
  controller.getStore().requestCompletion("", { c1: "tests pass" });

  const gatePromise = controller.runReviewGate({
    session,
    finalText: "tests pass",
    signal: new AbortController().signal,
    changedPaths: [],
    bashCommands: [],
    budget: { localNudges: 0 },
  });

  await reviewerEntered;
  controller.pauseGoal(session);
  resolveReviewer(passJson("late pass"));

  const decision = await gatePromise;
  assert.equal(sawAbort, true, "pause should abort in-flight reviewer");
  assert.deepEqual(decision, { action: "paused" });
  assert.equal(controller.getGoal()?.phase, "paused");
  assert.equal(controller.getGoal()?.status, "paused");
});

test("editing criteria during in-flight review discards stale PROMISE-DONE verdict", async () => {
  const session = new MockSession();
  let resolveReviewer!: (val: string) => void;
  let markEntered!: () => void;
  const reviewerEntered = new Promise<void>((r) => {
    markEntered = r;
  });
  const { controller } = createController({
    goalReviewer: async () =>
      new Promise<string>((resolve) => {
        resolveReviewer = resolve;
        markEntered();
      }),
  });
  controller.setGoal("Ship feature", session, { criteria: ["tests pass"] });
  controller.getStore().requestCompletion("", { c1: "tests pass" });

  const gatePromise = controller.runReviewGate({
    session,
    finalText: "tests pass",
    signal: new AbortController().signal,
    changedPaths: [],
    bashCommands: [],
    budget: { localNudges: 0 },
  });

  await reviewerEntered;
  // User adds a new criterion mid-review -> bumps revision.
  controller.addGoalCriterion("docs updated", session);
  resolveReviewer(passJson("stale pass for old criteria"));

  const decision = await gatePromise;
  assert.equal(decision.action, "deliver");
  assert.equal(controller.getGoal()?.phase, "active");
  assert.equal(controller.getGoal()?.items.length, 2);
});

test("verifyNow runs Tier-1 checks on demand without a worker turn", async () => {
  const session = new MockSession();
  const { controller } = createController();
  controller.setGoal("Check echo", session, {
    criteria: [
      { text: "echo succeeds", check: { kind: "command", command: "echo hi" } },
    ],
  });
  const res = await controller.verifyNow(session, new AbortController().signal);
  assert.equal(res.ok, true);
  assert.equal(res.verdict, "PROMISE-DONE");
  assert.equal(controller.getGoal()?.phase, "complete");
});

test("persist, emitState, and commit work directly", () => {
  const session = new MockSession();
  const { events, controller } = createController();

  controller.emitState();
  assert.deepEqual(events, [{ type: "goal_state", goal: null }]);

  controller.persist(session);
  assert.equal(session.events.length, 1);
  assert.equal(session.events[0].type, "goal_updated");
  assert.equal(session.events[0].goal, null);

  controller.getStore().set("Direct commit");
  const committed = controller.commit(session);
  assert.equal(committed?.statement, "Direct commit");
  assert.equal(events.length, 2);
  assert.equal(session.events.length, 2);
});
