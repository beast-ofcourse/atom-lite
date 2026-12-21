// Contract: the durable goal store keeps user-owned fields isolated, transitions
// status explicitly, and its completion gate names unmet criteria.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalStore, checkGoalCompletion } from "../../dist/runtime/goal.js";

test("goal store keeps statement, criteria, status, and constraints", () => {
  const store = new GoalStore();
  store.set("Ship the feature");
  store.setCriteria(["tests pass", "docs updated"]);
  store.setConstraints("no new dependencies");
  const goal = store.get();
  assert.equal(goal?.statement, "Ship the feature");
  assert.deepEqual(goal?.criteria, ["tests pass", "docs updated"]);
  assert.equal(goal?.status, "active");
  assert.equal(goal?.constraints, "no new dependencies");
});

test("mutating returned state does not corrupt the store", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.setCriteria(["tests pass"]);
  const goal = store.get()!;
  goal.statement = "changed";
  goal.criteria.push("added");
  assert.equal(store.get()?.statement, "Ship it");
  assert.deepEqual(store.get()?.criteria, ["tests pass"]);
});

test("pause, resume, complete, and clear are distinct transitions", () => {
  const store = new GoalStore();
  assert.equal(store.pause(), null);
  store.set("Ship it");
  assert.equal(store.pause()?.status, "paused");
  assert.equal(store.resume()?.status, "active");
  assert.equal(store.complete()?.status, "complete");
  store.clear();
  assert.equal(store.get(), null);
});

test("criteria from multiline text are split and deduplicated", () => {
  const store = new GoalStore();
  store.setCriteria(["tests pass\n docs updated", "tests pass"]);
  assert.deepEqual(store.get()?.criteria, ["tests pass", "docs updated"]);
});

test("goal survives a serialize and restore round trip", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.setCriteria(["tests pass"]);
  store.pause();
  const restored = GoalStore.fromJSON(
    JSON.parse(JSON.stringify(store.toJSON())),
  );
  assert.equal(restored.get()?.statement, "Ship it");
  assert.deepEqual(restored.get()?.criteria, ["tests pass"]);
  assert.equal(restored.status, "paused");
});

test("completion gate names criteria with no todo or evidence", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.setCriteria(["tests pass", "docs updated"]);
  const check = checkGoalCompletion(store.get()!, [], "");
  assert.equal(check.complete, false);
  assert.deepEqual(check.unmet, ["tests pass", "docs updated"]);
});

test("completed todos satisfy criteria", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.setCriteria(["tests pass"]);
  const check = checkGoalCompletion(store.get()!, [
    {
      id: "T1",
      content: "run the test suite",
      status: "completed",
      verification: "tests pass",
    },
  ]);
  assert.equal(check.complete, true);
  assert.deepEqual(check.unmet, []);
});

test("a loosely related todo does not satisfy a criterion", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.setCriteria(["tests pass"]);
  const check = checkGoalCompletion(store.get()!, [
    {
      id: "T1",
      content: "investigate why tests pass intermittently",
      status: "completed",
    },
  ]);
  assert.equal(check.complete, false);
  assert.deepEqual(check.unmet, ["tests pass"]);
});

test("explicit evidence satisfies remaining criteria", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.setCriteria(["tests pass", "docs updated"]);
  const check = checkGoalCompletion(store.get()!, [], "docs updated in README");
  assert.equal(check.complete, false);
  assert.deepEqual(check.unmet, ["tests pass"]);
  const full = checkGoalCompletion(
    store.get()!,
    [],
    "tests pass and docs updated",
  );
  assert.equal(full.complete, true);
});

test("a goal with no criteria needs no evidence", () => {
  const store = new GoalStore();
  store.set("Say hello");
  const check = checkGoalCompletion(store.get()!, [], "");
  assert.equal(check.complete, true);
});

test("legacy goal payload without review loads with review undefined", () => {
  const restored = GoalStore.fromJSON({
    statement: "Ship it",
    criteria: ["tests pass"],
    status: "active",
  });
  const goal = restored.get()!;
  assert.equal(goal.review, undefined);
  assert.equal("review" in goal, false);
});

test("review state round-trips through serialization", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.setCriteria(["tests pass"]);
  store.recordReview({
    state: "verifying",
    attempts: 1,
    fingerprint: "abc123",
    lastVerdict: "NOT-YET",
    lastSummary: "almost there",
  });
  const restored = GoalStore.fromJSON(
    JSON.parse(JSON.stringify(store.toJSON())),
  );
  assert.deepEqual(restored.get()?.review, store.get()?.review);
});

test("invalid review fields normalize on load", () => {
  const restored = GoalStore.fromJSON({
    statement: "Ship it",
    criteria: [],
    status: "active",
    review: {
      state: "bogus",
      attempts: 2.9,
      fingerprint: "  abc123  ",
      lastVerdict: "MAYBE",
      lastSummary: "  summary  ",
      pendingEvidence: "   ",
      updatedAt: " 2026-01-01T00:00:00.000Z ",
    },
  });
  assert.deepEqual(restored.get()?.review, {
    state: "armed",
    attempts: 2,
    fingerprint: "abc123",
    lastSummary: "summary",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

  const negative = GoalStore.fromJSON({
    statement: "Ship it",
    criteria: [],
    status: "active",
    review: { state: "exhausted", attempts: -3 },
  });
  assert.equal(negative.get()?.review?.attempts, 0);
  assert.equal(negative.get()?.review?.state, "exhausted");

  const nonObject = GoalStore.fromJSON({
    statement: "Ship it",
    criteria: [],
    status: "active",
    review: "armed",
  });
  assert.equal(nonObject.get()?.review, undefined);
});

test("set resets review to a fresh armed episode", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.recordReview({
    state: "exhausted",
    attempts: 2,
    fingerprint: "abc123",
    lastVerdict: "INCONCLUSIVE",
  });
  store.set("Ship something else");
  assert.deepEqual(store.get()?.review, { state: "armed", attempts: 0 });
});

test("recordReview merges patches and stamps updatedAt", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.recordReview({ state: "verifying", attempts: 1 });
  const updated = store.recordReview({ lastVerdict: "NOT-YET" });
  assert.equal(updated.review?.state, "verifying");
  assert.equal(updated.review?.attempts, 1);
  assert.equal(updated.review?.lastVerdict, "NOT-YET");
  assert.equal(typeof updated.review?.updatedAt, "string");
  assert.notEqual(updated.review?.updatedAt, "");
});

test("setCriteria and setConstraints preserve review", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.recordReview({ attempts: 2, fingerprint: "abc123" });
  store.setCriteria(["tests pass"]);
  assert.equal(store.get()?.review?.attempts, 2);
  assert.equal(store.get()?.review?.fingerprint, "abc123");
  store.setConstraints("no new dependencies");
  assert.equal(store.get()?.review?.attempts, 2);
});

test("complete stamps review provenance and clears pending evidence", () => {
  const reviewed = new GoalStore();
  reviewed.set("Ship it");
  reviewed.requestCompletion("tests pass evidence");
  const reviewedGoal = reviewed.complete()!;
  assert.equal(reviewedGoal.status, "complete");
  assert.equal(reviewedGoal.review?.state, "passed");
  assert.equal(reviewedGoal.review?.pendingEvidence, undefined);
  assert.equal(typeof reviewedGoal.review?.updatedAt, "string");

  const userStore = new GoalStore();
  userStore.set("Ship it");
  userStore.requestCompletion("evidence");
  const userGoal = userStore.complete({ provenance: "user-completed" })!;
  assert.equal(userGoal.review?.state, "user-completed");
  assert.equal(userGoal.review?.pendingEvidence, undefined);

  const forcedStore = new GoalStore();
  forcedStore.set("Ship it");
  forcedStore.requestCompletion("evidence");
  const forcedGoal = forcedStore.complete({ provenance: "forced" })!;
  assert.equal(forcedGoal.review?.state, "forced");
  assert.equal(forcedGoal.review?.pendingEvidence, undefined);
});

test("requestCompletion sets pending evidence without changing review state", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.recordReview({ state: "verifying", attempts: 1 });
  const goal = store.requestCompletion("  tests   pass  ");
  assert.equal(goal.review?.pendingEvidence, "tests pass");
  assert.equal(goal.review?.state, "verifying");
  assert.equal(goal.review?.attempts, 1);
  assert.equal(typeof goal.review?.updatedAt, "string");
});

test("rearmReview resets the episode and drops stale fields", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.recordReview({
    state: "exhausted",
    attempts: 2,
    fingerprint: "abc123",
    lastVerdict: "INCONCLUSIVE",
    lastSummary: "no verdict",
    pendingEvidence: "evidence",
  });
  const goal = store.rearmReview();
  assert.equal(goal.review?.state, "armed");
  assert.equal(goal.review?.attempts, 0);
  assert.equal(goal.review?.fingerprint, undefined);
  assert.equal(goal.review?.lastVerdict, undefined);
  assert.equal(goal.review?.lastSummary, undefined);
  assert.equal(goal.review?.pendingEvidence, undefined);
  assert.equal(typeof goal.review?.updatedAt, "string");
});

test("resume rearms an exhausted review", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.recordReview({
    state: "exhausted",
    attempts: 2,
    fingerprint: "abc123",
    lastVerdict: "NOT-YET",
    lastSummary: "not yet",
    pendingEvidence: "evidence",
  });
  const goal = store.resume()!;
  assert.equal(goal.status, "active");
  assert.equal(goal.review?.state, "armed");
  assert.equal(goal.review?.attempts, 0);
  assert.equal(goal.review?.fingerprint, undefined);
  assert.equal(goal.review?.lastVerdict, undefined);
  assert.equal(goal.review?.lastSummary, undefined);
  assert.equal(goal.review?.pendingEvidence, undefined);
  assert.equal(typeof goal.review?.updatedAt, "string");
});

test("resume on a paused and exhausted goal both activates and rearms", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.recordReview({
    state: "exhausted",
    attempts: 2,
    lastVerdict: "NOT-YET",
  });
  store.pause();
  assert.equal(store.status, "paused");
  const goal = store.resume()!;
  assert.equal(goal.status, "active");
  assert.equal(goal.review?.state, "armed");
  assert.equal(goal.review?.attempts, 0);
  assert.equal(goal.review?.lastVerdict, undefined);
});

test("get deep-copies review", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.recordReview({ attempts: 1, fingerprint: "abc123" });
  const goal = store.get()!;
  goal.review!.state = "exhausted";
  goal.review!.attempts = 99;
  goal.review!.fingerprint = "changed";
  assert.equal(store.get()?.review?.state, "armed");
  assert.equal(store.get()?.review?.attempts, 1);
  assert.equal(store.get()?.review?.fingerprint, "abc123");
});

test("prompt rendering announces pending and exhausted review", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.requestCompletion("evidence");
  let prompt = store.renderForPrompt()!;
  assert.match(prompt, /pending independent review/);
  assert.match(prompt, /request completion with evidence/);

  store.recordReview({ state: "exhausted", attempts: 2 });
  prompt = store.renderForPrompt()!;
  assert.match(prompt, /Independent goal review is exhausted/);
});
