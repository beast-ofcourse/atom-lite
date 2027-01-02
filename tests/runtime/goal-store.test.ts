// Contract: the durable goal store keeps user-owned fields isolated, transitions
// status explicitly, and its completion gate names unmet criteria.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GoalStore,
  checkGoalCompletion,
  formatGoalHistory,
  formatGoalStatus,
  parseGoalCommand,
} from "../../dist/runtime/goal.js";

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

test("completion gate names criteria with no evidence", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.setCriteria(["tests pass", "docs updated"]);
  const check = checkGoalCompletion(store.get()!, "");
  assert.equal(check.complete, false);
  assert.deepEqual(check.unmet, ["tests pass", "docs updated"]);
});

test("explicit evidence satisfies remaining criteria", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.setCriteria(["tests pass", "docs updated"]);
  const check = checkGoalCompletion(store.get()!, "docs updated in README");
  assert.equal(check.complete, false);
  assert.deepEqual(check.unmet, ["tests pass"]);
  const full = checkGoalCompletion(store.get()!, "tests pass and docs updated");
  assert.equal(full.complete, true);
});

test("a goal with no criteria needs no evidence", () => {
  const store = new GoalStore();
  store.set("Say hello");
  const check = checkGoalCompletion(store.get()!, "");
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

test("setCriteria and setConstraints rearm stale review state and bump revision", () => {
  const store = new GoalStore();
  const initial = store.set("Ship it");
  store.recordReview({
    state: "exhausted",
    attempts: 2,
    fingerprint: "abc123",
  });
  const afterCriteria = store.setCriteria(["tests pass"]);
  assert.ok(afterCriteria.revision > initial.revision);
  assert.equal(afterCriteria.phase, "active");
  assert.equal(afterCriteria.review?.state, "armed");
  assert.equal(afterCriteria.review?.attempts, 0);
  assert.equal(afterCriteria.review?.fingerprint, undefined);

  store.recordReview({ attempts: 1, fingerprint: "def456" });
  const afterConstraints = store.setConstraints("no new dependencies");
  assert.ok(afterConstraints.revision > afterCriteria.revision);
  assert.equal(afterConstraints.review?.state, "armed");
  assert.equal(afterConstraints.review?.attempts, 0);
  assert.equal(afterConstraints.review?.fingerprint, undefined);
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

test("prompt rendering separates static contract from dynamic verification status", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.setCriteria(["tests pass [cmd: npm test]"]);
  store.requestCompletion("evidence");
  const staticPrompt = store.renderForPrompt()!;
  assert.match(staticPrompt, /Ship it/);
  assert.match(staticPrompt, /\[c1\] tests pass \(check: `npm test`\)/);
  assert.match(staticPrompt, /request completion with per-criterion evidence/);

  const dynamicPrompt = store.renderDynamicStatusForPrompt()!;
  assert.match(dynamicPrompt, /pending verification/);

  store.recordReview({ state: "exhausted", attempts: 2 });
  const needsAttentionPrompt = store.renderForPrompt()!;
  assert.match(needsAttentionPrompt, /needs user attention/);
});

test("criteria or constraints before statement create a draft goal that is not armed", () => {
  const store = new GoalStore();
  const draft = store.setCriteria(["tests pass [cmd: npm test]", "docs ok"]);
  assert.equal(draft.phase, "draft");
  assert.equal(store.isArmed(), false);
  assert.equal(draft.items.length, 2);
  assert.deepEqual(draft.items[0]?.check, {
    kind: "command",
    command: "npm test",
  });
  assert.equal(store.start().ok, false);

  const activated = store.set("Ship login fix");
  assert.equal(activated.phase, "active");
  assert.equal(store.isArmed(), true);
  assert.equal(activated.items.length, 2);
  assert.equal(activated.items[0]?.check?.command, "npm test");
});

test("completing a goal archives it on next set without leaking old criteria", () => {
  const store = new GoalStore();
  store.set("First task", {
    criteria: ["c1 done"],
    constraints: "no deps",
  });
  store.complete({ provenance: "deterministic", summary: "all checks green" });
  const second = store.set("Second task");
  assert.equal(second.statement, "Second task");
  assert.deepEqual(second.criteria, []);
  assert.equal(second.constraints, undefined);
  assert.equal(store.getHistory().length, 1);
  assert.equal(store.getHistory()[0]?.statement, "First task");
  assert.equal(store.getHistory()[0]?.provenance, "deterministic");
  assert.match(formatGoalHistory(store.getHistory()), /First task/);
});

test("recoverInterruptedReview heals orphaned verifying phase and running criteria", () => {
  const store = new GoalStore();
  store.set("Ship it", { criteria: ["typecheck [cmd: npm run typecheck]"] });
  store.updateCriterionStatus("c1", { status: "running" });
  store.recordReview({ state: "verifying", attempts: 1 });
  assert.equal(store.phase, "verifying");

  const reloaded = GoalStore.fromJSON(
    JSON.parse(JSON.stringify(store.toJSON())),
  );
  assert.equal(reloaded.recoverInterruptedReview(), true);
  assert.equal(reloaded.phase, "active");
  assert.equal(reloaded.get()?.review?.state, "armed");
  assert.equal(reloaded.get()?.items[0]?.status, "pending");
  assert.ok(reloaded.get()?.review?.interruptedAt);
});

test("pause during verifying cancels verifying state and bumps revision", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.recordReview({ state: "verifying", attempts: 0 });
  const revBefore = store.revision;
  const paused = store.pause()!;
  assert.equal(paused.phase, "paused");
  assert.equal(paused.status, "paused");
  assert.equal(paused.review?.state, "armed");
  assert.ok(paused.revision > revBefore);
});

test("checkGoalCompletion supports structured criteriaEvidence, passed criteria, and skipCommandChecks", () => {
  const store = new GoalStore();
  store.set("Ship it", {
    criteria: ["tests pass [cmd: npm test]", "API documented"],
  });
  // Command check skipped when running review gate; semantic criterion supplied by ID.
  const res = checkGoalCompletion(store.get()!, undefined, {
    criteriaEvidence: { c2: "Updated docs/api.md with examples" },
    skipCommandChecks: true,
  });
  assert.equal(res.complete, true);
  assert.deepEqual(res.unmet, []);

  // Without skipCommandChecks, pending command criterion is unmet until passed or evidenced.
  const strictRes = checkGoalCompletion(store.get()!, undefined, {
    criteriaEvidence: { c2: "Updated docs/api.md" },
  });
  assert.equal(strictRes.complete, false);
  assert.deepEqual(strictRes.unmet, ["tests pass"]);

  store.updateCriterionStatus("c1", {
    status: "passed",
    source: "deterministic",
  });
  const afterPass = checkGoalCompletion(store.get()!, undefined, {
    criteriaEvidence: { c2: "Updated docs/api.md" },
  });
  assert.equal(afterPass.complete, true);
});

test("parseGoalCommand supports direct /goal <statement>, flags, and collision-free verbs", () => {
  assert.deepEqual(parseGoalCommand(""), { kind: "status" });
  assert.deepEqual(parseGoalCommand("status"), { kind: "status" });
  assert.deepEqual(parseGoalCommand("pause"), { kind: "pause" });
  assert.deepEqual(parseGoalCommand("resume"), { kind: "resume" });
  assert.deepEqual(parseGoalCommand("verify"), { kind: "verify" });
  assert.deepEqual(parseGoalCommand("start"), { kind: "start" });
  assert.deepEqual(parseGoalCommand("clear"), { kind: "clear" });
  assert.deepEqual(parseGoalCommand("history"), { kind: "history" });
  assert.deepEqual(parseGoalCommand("new"), { kind: "compose" });
  assert.deepEqual(parseGoalCommand("edit"), { kind: "compose" });

  // Collision-free: trailing words turn a control verb into a goal statement.
  assert.deepEqual(parseGoalCommand("pause the background poller"), {
    kind: "set",
    statement: "pause the background poller",
  });

  // Direct statement with inline flags, no `set` needed.
  assert.deepEqual(
    parseGoalCommand(
      'Ship login fix --criteria "docs updated; no regressions" --check "npm test" --constraints "no new deps" --draft',
    ),
    {
      kind: "set",
      statement: "Ship login fix",
      criteria: [
        { text: "docs updated" },
        { text: "no regressions" },
        { text: "npm test", check: { kind: "command", command: "npm test" } },
      ],
      constraints: "no new deps",
      draft: true,
    },
  );

  // Backward-compatible `set` alias still works.
  assert.deepEqual(parseGoalCommand("set Ship login fix"), {
    kind: "set",
    statement: "Ship login fix",
  });

  // Criteria parsing keeps commas intact and parses inline [cmd: ...].
  assert.deepEqual(
    parseGoalCommand("criteria handles a, b, c; tests pass [cmd: npm test]"),
    {
      kind: "criteria",
      criteria: [
        { text: "handles a, b, c" },
        { text: "tests pass", check: { kind: "command", command: "npm test" } },
      ],
    },
  );

  // Empty constraints clears them.
  assert.deepEqual(parseGoalCommand("constraints"), {
    kind: "constraints",
    constraints: "",
  });

  // add-criterion / rm-criterion
  assert.deepEqual(
    parseGoalCommand(
      'add-criterion typecheck clean --check "npm run typecheck"',
    ),
    {
      kind: "add_criterion",
      criterion: {
        text: "typecheck clean",
        check: { kind: "command", command: "npm run typecheck" },
      },
    },
  );
  assert.deepEqual(parseGoalCommand("rm-criterion c2"), {
    kind: "remove_criterion",
    id: "c2",
  });

  const store = new GoalStore();
  store.set("Ship it", { criteria: ["tests pass [cmd: npm test]"] });
  assert.match(
    formatGoalStatus(store.get()),
    /\[ \] \(c1\) tests pass \[cmd: npm test\]/,
  );
});
