// Contract: every /goal subcommand parses and dispatches through the command
// registry, and the completion branch uses the real criterion gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCommandRegistry,
  type CommandContext,
} from "../../dist/cli/commands.js";
import { GoalStore, checkGoalCompletion } from "../../dist/runtime/goal.js";

function harness() {
  const lines: string[] = [];
  const calls: string[] = [];
  const goalStore = new GoalStore();
  const session = { id: "s1", workspace: "/w", provider: "fake", messages: [] };
  const runtime = {
    getGoal: () => goalStore.get(),
    setGoal: (statement: string) => goalStore.set(statement),
    setGoalCriteria: (criteria: string[]) => goalStore.setCriteria(criteria),
    setGoalConstraints: (value: string) => goalStore.setConstraints(value),
    pauseGoal: () => goalStore.pause(),
    resumeGoal: () => goalStore.resume(),
    clearGoal: () => goalStore.clear(),
    completeGoal: (
      evidence?: string,
      _session?: unknown,
      opts?: { force?: boolean },
    ) => {
      const state = goalStore.get();
      if (!state) return { ok: false, unmet: [] as string[], goal: null };
      if (!opts?.force) {
        const check = checkGoalCompletion(state, evidence);
        if (!check.complete)
          return { ok: false, unmet: check.unmet, goal: state };
      }
      return {
        ok: true,
        unmet: [],
        forced: opts?.force ?? false,
        goal: goalStore.complete({
          provenance: opts?.force ? "forced" : "user-completed",
        }),
      };
    },
  };
  const ctx: CommandContext = {
    session,
    runtime,
    approvals: { mode: "ask", isTrusted: () => false },
    appendLine: (text) => lines.push(text),
    clearContent: () => {},
    newSession: () => calls.push("new-session"),
    updateStatus: () => calls.push("status"),
    runDoctor: async () => "ok",
    runMcp: () => {},
    runCompact: () => {},
    runExport: () => {},
    openModelPicker: () => {},
    openProviderPicker: () => {},
    openKeybindings: () => {},
    appendShortcuts: () => {},
    openEffortPicker: () => {},
    openThemePicker: () => {},
    openSessionsPicker: () => {},
    searchSessions: () => {},
    renameSession: () => {},
    listExtensions: () => "",
    extensionDoctor: () => "",
    reloadExtensions: async () => {},
    switchModel: () => {},
    startProviderSetup: () => {},
    setEffort: () => {},
    setTheme: () => {},
    listSkills: () => [],
    loadSkill: async () => true,
    listAgents: () => [],
    activateAgent: () => {},
    openAgentPicker: () => {},
    runTurn: async (prompt) => calls.push(`turn:${prompt}`),
    setProjectTrust: () => {},
    requestExit: () => {},
  };
  return {
    registry: createCommandRegistry(),
    ctx,
    lines,
    calls,
    goalStore,
  };
}

async function goal(args: string, h = harness()) {
  await h.registry.dispatch(`/goal ${args}`.trim(), h.ctx);
  return h;
}

test("goal command is registered in help and autocomplete", () => {
  const { registry } = harness();
  assert.ok(registry.list().some((command) => command.name === "goal"));
  assert.match(registry.helpText(), /\/goal/);
  assert.ok(registry.autocomplete().some((entry) => entry.name === "goal"));
});

test("goal set, criteria, and constraints update user-owned fields", async () => {
  const h = await goal("set Ship the feature");
  assert.match(h.lines[0], /goal set: Ship the feature/);
  assert.equal(h.goalStore.get()?.statement, "Ship the feature");

  await goal("criteria tests pass; docs updated", h);
  assert.deepEqual(h.goalStore.get()?.criteria, ["tests pass", "docs updated"]);

  await goal("constraints no new dependencies", h);
  assert.equal(h.goalStore.get()?.constraints, "no new dependencies");
});

test("bare invocation and status report statement, criteria, and status", async () => {
  const h = await goal("set Ship the feature");
  await goal("criteria tests pass", h);
  const bare = await goal("", h);
  const output = bare.lines[bare.lines.length - 1];
  assert.match(output, /Goal: Ship the feature/);
  assert.match(output, /Status: active/);
  assert.match(output, /- tests pass/);
});

test("pause, resume, and clear change runtime state", async () => {
  const h = await goal("set Ship it");
  await goal("pause", h);
  assert.equal(h.goalStore.status, "paused");
  await goal("resume", h);
  assert.equal(h.goalStore.status, "active");
  assert.ok(h.calls.includes("turn:continue"));
  await goal("clear", h);
  assert.equal(h.goalStore.get(), null);
});

test("pause reports when no goal is set or the goal is not active", async () => {
  const empty = await goal("pause");
  assert.match(empty.lines[0], /no goal set/);
  assert.equal(empty.goalStore.get(), null);

  const h = await goal("set Ship it");
  await goal("complete --force", h);
  const completed = await goal("pause", h);
  assert.match(
    completed.lines[completed.lines.length - 1],
    /goal not paused \(status: complete\)/,
  );
  assert.equal(h.goalStore.status, "complete");
});

test("resume does not start a new turn while one is active", async () => {
  const h = harness();
  h.ctx.isTurnActive = () => true;
  await goal("set Ship it", h);
  await goal("pause", h);
  await goal("resume", h);
  assert.ok(!h.calls.some((call) => call.startsWith("turn:")));
});

test("complete applies the criterion gate and names unmet criteria", async () => {
  const h = await goal("set Ship it");
  await goal("criteria tests pass; docs updated", h);
  const blocked = await goal("complete", h);
  const blockedLine = blocked.lines[blocked.lines.length - 1];
  assert.match(blockedLine, /unmet criteria/);
  assert.match(blockedLine, /tests pass/);
  assert.match(blockedLine, /docs updated/);
  assert.equal(h.goalStore.status, "active");

  const done = await goal("complete tests pass and docs updated", h);
  assert.equal(done.goalStore.status, "complete");
  assert.match(done.lines[done.lines.length - 1], /goal complete/);
});

test("goal set starts a turn when idle, but not while a turn is active", async () => {
  const idle = await goal("set Ship the feature");
  assert.ok(idle.calls.includes("turn:Ship the feature"));

  const busy = harness();
  busy.ctx.isTurnActive = () => true;
  await goal("set Ship the feature", busy);
  assert.ok(!busy.calls.some((call) => call.startsWith("turn:")));
  assert.equal(busy.goalStore.get()?.statement, "Ship the feature");
});

test("user complete records user-completed provenance; --force bypasses the gate", async () => {
  const h = await goal("set Ship it");
  await goal("criteria tests pass", h);

  const forced = await goal("complete --force", h);
  assert.equal(h.goalStore.status, "complete");
  assert.equal(h.goalStore.get()?.review?.state, "forced");
  assert.match(forced.lines[forced.lines.length - 1], /forced, not reviewed/);

  const h2 = await goal("set Ship it");
  await goal("criteria tests pass", h2);
  const done = await goal("complete tests pass", h2);
  assert.equal(h2.goalStore.get()?.review?.state, "user-completed");
  assert.match(
    done.lines[done.lines.length - 1],
    /user-completed, not reviewed/,
  );
});

test("resume rearms an exhausted review; healthy active goals are a no-op", async () => {
  const h = await goal("set Ship it");
  await goal("criteria tests pass", h);
  h.goalStore.recordReview({ state: "exhausted", attempts: 2 });

  const rearmed = await goal("resume", h);
  assert.match(rearmed.lines[rearmed.lines.length - 1], /rearmed/);
  assert.equal(h.goalStore.get()?.review?.state, "armed");
  assert.equal(h.goalStore.get()?.review?.attempts, 0);
  assert.ok(h.calls.includes("turn:continue"));

  const turnsBefore = h.calls.filter((c) => c.startsWith("turn:")).length;
  const noop = await goal("resume", h);
  assert.match(noop.lines[noop.lines.length - 1], /goal not paused/);
  assert.equal(
    h.calls.filter((c) => c.startsWith("turn:")).length,
    turnsBefore,
  );
});

test("status shows review state and the no-criteria warning", async () => {
  const h = await goal("set Ship it");
  const bare = await goal("", h);
  const bareText = bare.lines[bare.lines.length - 1];
  assert.match(bareText, /Review: armed/);
  assert.match(bareText, /no criteria declared/);

  await goal("criteria tests pass", h);
  h.goalStore.recordReview({
    state: "exhausted",
    attempts: 2,
    lastVerdict: "NOT-YET",
  });
  const status = await goal("status", h);
  const statusText = status.lines[status.lines.length - 1];
  assert.match(statusText, /Review: exhausted · NOT-YET · attempts 2/);
  assert.match(statusText, /Review exhausted/);
});

test("unknown subcommands return usage", async () => {
  const h = await goal("bogus");
  assert.match(h.lines[0], /unknown goal subcommand: bogus/);
  assert.match(h.lines[1], /usage: \/goal/);
});
