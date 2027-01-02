import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  InvalidTurnTransitionError,
  TurnCommandInbox,
  TurnConcurrencyError,
  TurnSingleFlightGuard,
  TurnStateMachine,
  VALID_TURN_TRANSITIONS,
  type AgentTurnPhase,
  type SteeringMessage,
  type TurnOutcome,
  type TurnPhaseTransition,
} from "../../dist/agent/state-machine.js";

const ALL_PHASES: readonly AgentTurnPhase[] = [
  "idle",
  "preparing",
  "building_context",
  "streaming_model",
  "retrying_model",
  "executing_tools",
  "verifying_stop",
  "reviewing_goal",
  "settling",
  "completed",
  "aborted",
  "failed",
];

const ACTIVE_INTERMEDIATE_PHASES: readonly AgentTurnPhase[] = [
  "preparing",
  "building_context",
  "streaming_model",
  "retrying_model",
  "executing_tools",
  "verifying_stop",
  "reviewing_goal",
];

function createClock(start = 1_000) {
  let time = start;
  return {
    now: () => time,
    advance: (ms: number) => {
      time += ms;
      return time;
    },
    set: (ms: number) => {
      time = ms;
      return time;
    },
  };
}

/** Drive a fresh FSM from idle to the requested phase along a valid path. */
function driveToPhase(
  fsm: TurnStateMachine,
  target: AgentTurnPhase,
  clock?: ReturnType<typeof createClock>,
): void {
  const step = (phase: AgentTurnPhase) => {
    clock?.advance(10);
    fsm.transition(phase);
  };
  if (target === "idle") return;
  fsm.startTurn(1, "req-1");
  if (target === "preparing") return;
  step("building_context");
  if (target === "building_context") return;
  step("streaming_model");
  if (target === "streaming_model") return;
  if (target === "retrying_model") {
    step("retrying_model");
    return;
  }
  if (target === "executing_tools") {
    step("executing_tools");
    return;
  }
  if (target === "verifying_stop") {
    step("verifying_stop");
    return;
  }
  if (target === "reviewing_goal") {
    step("verifying_stop");
    step("reviewing_goal");
    return;
  }
  if (target === "settling") {
    step("settling");
    return;
  }
  if (target === "completed") {
    step("settling");
    step("completed");
    return;
  }
  if (target === "aborted") {
    step("aborted");
    return;
  }
  if (target === "failed") {
    step("failed");
    return;
  }
}

describe("TurnStateMachine", () => {
  test("starts idle with zeroed snapshot state", () => {
    const fsm = new TurnStateMachine();
    assert.equal(fsm.phase, "idle");
    const snap = fsm.snapshot();
    assert.equal(snap.turnId, 0);
    assert.equal(snap.requestId, "");
    assert.equal(snap.phase, "idle");
    assert.equal(snap.step, 0);
    assert.equal(snap.modelCalls, 0);
    assert.equal(snap.toolCallsExecuted, 0);
    assert.equal(snap.startedAt, null);
    assert.equal(snap.phaseStartedAt, null);
    assert.deepEqual(snap.activeToolCallIds, []);
    assert.equal("outcome" in snap, false);
    assert.equal("reason" in snap, false);
    for (const phase of ALL_PHASES) {
      assert.equal(snap.phaseDurationsMs[phase], 0);
    }
  });

  test("happy path with tool execution loop, model calls, and duration accumulation", () => {
    const clock = createClock(10_000);
    const transitions: TurnPhaseTransition[] = [];
    const fsm = new TurnStateMachine({
      now: clock.now,
      onTransition: (t) => transitions.push(t),
    });

    const startSnap = fsm.startTurn(7, "req-7");
    assert.equal(startSnap.phase, "preparing");
    assert.equal(startSnap.turnId, 7);
    assert.equal(startSnap.requestId, "req-7");
    assert.equal(startSnap.startedAt, 10_000);
    assert.equal(startSnap.phaseStartedAt, 10_000);

    // Step 1: preparing -> building_context -> streaming_model -> executing_tools
    assert.equal(fsm.nextStep(), 1);
    clock.advance(25);
    fsm.transition("building_context", "step 1 context");
    clock.advance(40);
    fsm.transition("streaming_model");
    assert.equal(fsm.recordModelCall(), 1);
    clock.advance(120);
    fsm.transition("executing_tools", "2 tool calls");

    fsm.markToolStarted("call-1");
    fsm.markToolStarted("call-2");
    assert.deepEqual(fsm.snapshot().activeToolCallIds, ["call-1", "call-2"]);
    assert.equal(fsm.snapshot().toolCallsExecuted, 0);
    fsm.markToolCompleted("call-1");
    assert.deepEqual(fsm.snapshot().activeToolCallIds, ["call-2"]);
    assert.equal(fsm.snapshot().toolCallsExecuted, 1);
    fsm.markToolCompleted("call-2");
    assert.deepEqual(fsm.snapshot().activeToolCallIds, []);
    assert.equal(fsm.snapshot().toolCallsExecuted, 2);

    // Step 2: executing_tools -> building_context -> streaming_model -> verifying_stop -> settling -> completed
    assert.equal(fsm.nextStep(), 2);
    clock.advance(200);
    fsm.transition("building_context");
    clock.advance(35);
    fsm.transition("streaming_model");
    assert.equal(fsm.recordModelCall(), 2);
    clock.advance(80);
    fsm.transition("verifying_stop");
    clock.advance(15);
    fsm.transition("settling");
    clock.advance(10);
    const finalSnap = fsm.finish("completed", "done");

    assert.equal(finalSnap.phase, "completed");
    assert.equal(finalSnap.step, 2);
    assert.equal(finalSnap.modelCalls, 2);
    assert.equal(finalSnap.toolCallsExecuted, 2);
    assert.equal(finalSnap.outcome, "completed");
    assert.equal(finalSnap.reason, "done");
    assert.deepEqual(finalSnap.activeToolCallIds, []);

    assert.equal(finalSnap.phaseDurationsMs.idle, 0);
    assert.equal(finalSnap.phaseDurationsMs.preparing, 25);
    assert.equal(finalSnap.phaseDurationsMs.building_context, 40 + 35);
    assert.equal(finalSnap.phaseDurationsMs.streaming_model, 120 + 80);
    assert.equal(finalSnap.phaseDurationsMs.executing_tools, 200);
    assert.equal(finalSnap.phaseDurationsMs.verifying_stop, 15);
    assert.equal(finalSnap.phaseDurationsMs.settling, 10);

    assert.deepEqual(
      transitions.map((t) => `${t.from}->${t.to}`),
      [
        "idle->preparing",
        "preparing->building_context",
        "building_context->streaming_model",
        "streaming_model->executing_tools",
        "executing_tools->building_context",
        "building_context->streaming_model",
        "streaming_model->verifying_stop",
        "verifying_stop->settling",
        "settling->completed",
      ],
    );
    assert.equal(transitions[1]!.detail, "step 1 context");
    assert.equal(transitions[1]!.previousPhaseDurationMs, 25);
    assert.equal(transitions[8]!.previousPhaseDurationMs, 10);

    fsm.resetToIdle();
    assert.equal(fsm.phase, "idle");
    assert.equal(fsm.snapshot().phaseStartedAt, null);
  });

  test("direct answer path without tools", () => {
    const clock = createClock(500);
    const fsm = new TurnStateMachine({ now: clock.now });

    fsm.startTurn(1, "req-direct");
    fsm.nextStep();
    clock.advance(5);
    fsm.transition("building_context");
    clock.advance(10);
    fsm.transition("streaming_model");
    fsm.recordModelCall();
    clock.advance(50);
    const snap = fsm.finish("completed");

    assert.equal(snap.phase, "completed");
    assert.equal(snap.outcome, "completed");
    assert.equal(snap.modelCalls, 1);
    assert.equal(snap.toolCallsExecuted, 0);
    assert.equal(snap.phaseDurationsMs.streaming_model, 50);
    assert.equal(snap.phaseDurationsMs.settling, 0);
  });

  test("retry paths (retrying_model -> streaming_model and retrying_model -> building_context)", () => {
    const clock = createClock(2_000);
    const transitions: TurnPhaseTransition[] = [];
    const fsm = new TurnStateMachine({
      now: clock.now,
      onTransition: (t) => transitions.push(t),
    });

    fsm.startTurn(2, "req-retry");
    fsm.nextStep();
    clock.advance(10);
    fsm.transition("building_context");
    clock.advance(10);
    fsm.transition("streaming_model");
    clock.advance(30);
    fsm.transition("retrying_model", "429 rate limited");
    clock.advance(100);
    fsm.transition("streaming_model", "attempt 2");
    clock.advance(25);
    fsm.transition("retrying_model", "context overflow");
    clock.advance(50);
    fsm.transition("building_context", "compact and retry");
    clock.advance(20);
    fsm.transition("streaming_model", "attempt 3");
    clock.advance(15);
    // Also verify streaming_model -> building_context continuation path
    fsm.transition("building_context", "compaction continuation");
    clock.advance(10);
    fsm.transition("streaming_model");
    clock.advance(40);
    const snap = fsm.finish("completed");

    assert.equal(snap.phase, "completed");
    assert.equal(snap.phaseDurationsMs.retrying_model, 150);
    assert.equal(snap.phaseDurationsMs.streaming_model, 30 + 25 + 15 + 40);
    assert.deepEqual(
      transitions.map((t) => `${t.from}->${t.to}`),
      [
        "idle->preparing",
        "preparing->building_context",
        "building_context->streaming_model",
        "streaming_model->retrying_model",
        "retrying_model->streaming_model",
        "streaming_model->retrying_model",
        "retrying_model->building_context",
        "building_context->streaming_model",
        "streaming_model->building_context",
        "building_context->streaming_model",
        "streaming_model->settling",
        "settling->completed",
      ],
    );
  });

  test("goal review path (verifying_stop -> reviewing_goal -> building_context and -> settling)", () => {
    const clock = createClock(3_000);
    const transitions: TurnPhaseTransition[] = [];
    const fsm = new TurnStateMachine({
      now: clock.now,
      onTransition: (t) => transitions.push(t),
    });

    fsm.startTurn(3, "req-goal");
    fsm.nextStep();
    clock.advance(5);
    fsm.transition("building_context");
    clock.advance(10);
    fsm.transition("streaming_model");
    clock.advance(20);
    fsm.transition("verifying_stop");
    clock.advance(15);
    // Stop gate nudge back to building_context
    fsm.transition("building_context", "stop gate nudge");
    clock.advance(10);
    fsm.transition("streaming_model");
    clock.advance(20);
    fsm.transition("verifying_stop");
    clock.advance(10);
    fsm.transition("reviewing_goal", "round 1");
    clock.advance(90);
    // Goal reviewer requests another pass
    fsm.transition("building_context", "goal findings");
    clock.advance(10);
    fsm.transition("streaming_model");
    clock.advance(20);
    fsm.transition("verifying_stop");
    clock.advance(10);
    fsm.transition("reviewing_goal", "round 2");
    clock.advance(60);
    const snap = fsm.finish("goal_paused", "needs human signoff");

    assert.equal(snap.phase, "completed");
    assert.equal(snap.outcome, "goal_paused");
    assert.equal(snap.reason, "needs human signoff");
    assert.equal(snap.phaseDurationsMs.verifying_stop, 15 + 10 + 10);
    assert.equal(snap.phaseDurationsMs.reviewing_goal, 90 + 60);
    assert.equal(transitions.at(-2)?.to, "settling");
    assert.equal(transitions.at(-1)?.to, "completed");
  });

  test("abort is valid from every active phase and clears active tools", () => {
    const abortablePhases: readonly AgentTurnPhase[] = [
      ...ACTIVE_INTERMEDIATE_PHASES,
      "settling",
    ];
    for (const startPhase of abortablePhases) {
      const clock = createClock(100);
      const seen: TurnPhaseTransition[] = [];
      const fsm = new TurnStateMachine({
        now: clock.now,
        onTransition: (t) => seen.push(t),
      });
      driveToPhase(fsm, startPhase, clock);
      fsm.markToolStarted("inflight-tool");
      clock.advance(42);

      const snap = fsm.finish("aborted", `cancelled in ${startPhase}`);
      assert.equal(snap.phase, "aborted");
      assert.equal(snap.outcome, "aborted");
      assert.equal(snap.reason, `cancelled in ${startPhase}`);
      assert.deepEqual(snap.activeToolCallIds, []);
      assert.equal(snap.toolCallsExecuted, 0);
      assert.equal(seen.at(-1)?.from, startPhase);
      assert.equal(seen.at(-1)?.to, "aborted");
      assert.equal(seen.at(-1)?.previousPhaseDurationMs, 42);

      fsm.resetToIdle();
      assert.equal(fsm.phase, "idle");
    }
  });

  test("failure is valid from every active phase and clears active tools", () => {
    const failablePhases: readonly AgentTurnPhase[] = [
      ...ACTIVE_INTERMEDIATE_PHASES,
      "settling",
    ];
    for (const startPhase of failablePhases) {
      const clock = createClock(100);
      const seen: TurnPhaseTransition[] = [];
      const fsm = new TurnStateMachine({
        now: clock.now,
        onTransition: (t) => seen.push(t),
      });
      driveToPhase(fsm, startPhase, clock);
      fsm.markToolStarted("inflight-tool");
      clock.advance(17);

      const snap = fsm.finish("failed", `boom in ${startPhase}`);
      assert.equal(snap.phase, "failed");
      assert.equal(snap.outcome, "failed");
      assert.equal(snap.reason, `boom in ${startPhase}`);
      assert.deepEqual(snap.activeToolCallIds, []);
      assert.equal(seen.at(-1)?.from, startPhase);
      assert.equal(seen.at(-1)?.to, "failed");
      assert.equal(seen.at(-1)?.previousPhaseDurationMs, 17);

      fsm.resetToIdle();
      assert.equal(fsm.phase, "idle");
    }
  });

  test("finish maps all non-aborted/non-failed outcomes to completed via settling when needed", () => {
    const completedOutcomes: readonly TurnOutcome[] = [
      "completed",
      "budget_reached",
      "goal_paused",
      "loop_stopped",
      "terminated",
    ];
    for (const outcome of completedOutcomes) {
      const seen: TurnPhaseTransition[] = [];
      const fsm = new TurnStateMachine({ onTransition: (t) => seen.push(t) });
      driveToPhase(fsm, "preparing");
      const snap = fsm.finish(outcome, `reason:${outcome}`);
      assert.equal(snap.phase, "completed");
      assert.equal(snap.outcome, outcome);
      assert.equal(snap.reason, `reason:${outcome}`);
      assert.deepEqual(
        seen.map((t) => `${t.from}->${t.to}`),
        ["idle->preparing", "preparing->settling", "settling->completed"],
      );
    }
  });

  test("finish on already-terminal phase is idempotent and does not clobber earlier outcome", () => {
    const seen: TurnPhaseTransition[] = [];
    const fsm = new TurnStateMachine({ onTransition: (t) => seen.push(t) });
    driveToPhase(fsm, "streaming_model");
    const first = fsm.finish("aborted", "user pressed escape");
    const countAfterFirst = seen.length;

    const second = fsm.finish("completed", "late cleanup");
    assert.equal(seen.length, countAfterFirst);
    assert.equal(second.phase, "aborted");
    assert.equal(second.outcome, "aborted");
    assert.equal(second.reason, "user pressed escape");
    assert.deepEqual(second, first);
  });

  test("every disallowed transition across the full phase matrix throws InvalidTurnTransitionError", () => {
    for (const from of ALL_PHASES) {
      const allowed = new Set(VALID_TURN_TRANSITIONS[from]);
      for (const to of ALL_PHASES) {
        if (allowed.has(to)) continue;
        const fsm = new TurnStateMachine();
        driveToPhase(fsm, from);
        const beforeSnap = fsm.snapshot();

        assert.throws(
          () => fsm.transition(to),
          (err: unknown) => {
            assert.ok(err instanceof InvalidTurnTransitionError);
            assert.ok(err instanceof Error);
            assert.equal(err.code, "INVALID_TURN_TRANSITION");
            assert.equal(err.from, from);
            assert.equal(err.to, to);
            return true;
          },
          `expected ${from} -> ${to} to throw InvalidTurnTransitionError`,
        );

        // Failed transition must not mutate state.
        assert.deepEqual(fsm.snapshot(), beforeSnap);
      }
    }
  });

  test("startTurn rejects non-idle phases without mutating active state; resetToIdle validates phase", () => {
    const fsm = new TurnStateMachine();
    // resetToIdle while already idle is a no-op
    fsm.resetToIdle();
    assert.equal(fsm.phase, "idle");

    // finish while idle throws InvalidTurnTransitionError without mutating state
    assert.throws(
      () => fsm.finish("completed"),
      (err: unknown) =>
        err instanceof InvalidTurnTransitionError &&
        err.code === "INVALID_TURN_TRANSITION" &&
        err.from === "idle",
    );
    assert.equal(fsm.phase, "idle");

    fsm.startTurn(10, "req-10");
    fsm.nextStep();
    fsm.recordModelCall();
    fsm.transition("building_context");

    assert.throws(
      () => fsm.startTurn(11, "req-11"),
      (err: unknown) =>
        err instanceof InvalidTurnTransitionError &&
        err.from === "building_context" &&
        err.to === "preparing",
    );
    assert.equal(fsm.snapshot().turnId, 10);
    assert.equal(fsm.snapshot().requestId, "req-10");
    assert.equal(fsm.snapshot().step, 1);
    assert.equal(fsm.snapshot().modelCalls, 1);

    assert.throws(
      () => fsm.resetToIdle(),
      (err: unknown) =>
        err instanceof InvalidTurnTransitionError &&
        err.from === "building_context" &&
        err.to === "idle",
    );

    // Completing and resetting allows starting a fresh turn with reset counters
    fsm.finish("completed");
    fsm.resetToIdle();
    const turn2 = fsm.startTurn(11, "req-11");
    assert.equal(turn2.turnId, 11);
    assert.equal(turn2.requestId, "req-11");
    assert.equal(turn2.step, 0);
    assert.equal(turn2.modelCalls, 0);
    assert.equal(turn2.toolCallsExecuted, 0);
    assert.equal(turn2.phase, "preparing");
    assert.equal("outcome" in turn2, false);
    assert.equal("reason" in turn2, false);
    for (const phase of ALL_PHASES) {
      assert.equal(turn2.phaseDurationsMs[phase], 0);
    }
  });

  test("observer exceptions are isolated and do not corrupt FSM state", () => {
    const clock = createClock(500);
    let calls = 0;
    const fsm = new TurnStateMachine({
      now: clock.now,
      onTransition: () => {
        calls++;
        throw new Error("observer boom");
      },
    });

    fsm.startTurn(1, "req-err-observer");
    clock.advance(30);
    const t = fsm.transition("building_context");
    assert.equal(t.from, "preparing");
    assert.equal(t.to, "building_context");
    assert.equal(t.previousPhaseDurationMs, 30);
    assert.equal(fsm.phase, "building_context");
    assert.equal(fsm.snapshot().phaseDurationsMs.preparing, 30);

    clock.advance(20);
    const snap = fsm.finish("completed", "still completes");
    assert.equal(snap.phase, "completed");
    assert.equal(snap.outcome, "completed");
    assert.equal(snap.phaseDurationsMs.building_context, 20);
    assert.equal(calls, 4);
  });

  test("active tool tracking deduplicates starts and ignores unknown/duplicate completions", () => {
    const fsm = new TurnStateMachine();
    fsm.startTurn(1, "req-tools");
    fsm.transition("building_context");
    fsm.transition("streaming_model");
    fsm.transition("executing_tools");

    fsm.markToolStarted("t1");
    fsm.markToolStarted("t1"); // duplicate start
    fsm.markToolStarted("t2");
    assert.deepEqual(fsm.snapshot().activeToolCallIds, ["t1", "t2"]);
    assert.equal(fsm.snapshot().toolCallsExecuted, 0);

    fsm.markToolCompleted("unknown");
    assert.equal(fsm.snapshot().toolCallsExecuted, 0);

    fsm.markToolCompleted("t1");
    fsm.markToolCompleted("t1"); // duplicate completion
    assert.deepEqual(fsm.snapshot().activeToolCallIds, ["t2"]);
    assert.equal(fsm.snapshot().toolCallsExecuted, 1);

    fsm.markToolCompleted("t2");
    assert.deepEqual(fsm.snapshot().activeToolCallIds, []);
    assert.equal(fsm.snapshot().toolCallsExecuted, 2);
  });

  test("non-monotonic clock jumps clamp phase duration to zero", () => {
    const clock = createClock(1_000);
    const fsm = new TurnStateMachine({ now: clock.now });
    fsm.startTurn(1, "req-clock");
    clock.set(900); // clock moved backwards
    const t = fsm.transition("building_context");
    assert.equal(t.previousPhaseDurationMs, 0);
    assert.equal(fsm.snapshot().phaseDurationsMs.preparing, 0);
  });

  test("snapshot is defensively copied and frozen against external mutation", () => {
    const clock = createClock(100);
    const fsm = new TurnStateMachine({ now: clock.now });
    fsm.startTurn(1, "req-snap");
    fsm.markToolStarted("tool-a");
    clock.advance(50);
    fsm.transition("building_context");

    const snap1 = fsm.snapshot();
    assert.equal(Object.isFrozen(snap1), true);
    assert.equal(Object.isFrozen(snap1.activeToolCallIds), true);
    assert.equal(Object.isFrozen(snap1.phaseDurationsMs), true);

    assert.throws(() => {
      (snap1 as { phase: AgentTurnPhase }).phase = "failed";
    }, TypeError);
    assert.throws(() => {
      (snap1.activeToolCallIds as string[]).push("injected");
    }, TypeError);
    assert.throws(() => {
      (snap1.phaseDurationsMs as Record<AgentTurnPhase, number>).preparing =
        9999;
    }, TypeError);

    // Later transitions must not mutate earlier snapshots
    fsm.markToolCompleted("tool-a");
    clock.advance(75);
    fsm.transition("streaming_model");
    const snap2 = fsm.snapshot();

    assert.equal(snap1.phase, "building_context");
    assert.deepEqual(snap1.activeToolCallIds, ["tool-a"]);
    assert.equal(snap1.phaseDurationsMs.building_context, 0);
    assert.equal(snap2.phase, "streaming_model");
    assert.deepEqual(snap2.activeToolCallIds, []);
    assert.equal(snap2.phaseDurationsMs.building_context, 75);
  });
});

describe("TurnSingleFlightGuard", () => {
  test("enforces single active turn and exposes current lease defensively", () => {
    const guard = new TurnSingleFlightGuard();
    assert.equal(guard.isActive(), false);
    assert.equal(guard.current(), null);

    const release1 = guard.acquire(1, "req-1");
    assert.equal(guard.isActive(), true);
    const cur = guard.current();
    assert.deepEqual(cur, { turnId: 1, requestId: "req-1" });

    // Mutating returned object does not corrupt guard state
    cur!.turnId = 999;
    cur!.requestId = "tampered";
    assert.deepEqual(guard.current(), { turnId: 1, requestId: "req-1" });

    // Concurrent acquire throws TurnConcurrencyError
    assert.throws(
      () => guard.acquire(2, "req-2"),
      (err: unknown) => {
        assert.ok(err instanceof TurnConcurrencyError);
        assert.ok(err instanceof Error);
        assert.equal(err.code, "TURN_ALREADY_ACTIVE");
        assert.equal(err.activeTurnId, 1);
        assert.equal(err.activeRequestId, "req-1");
        return true;
      },
    );

    release1();
    assert.equal(guard.isActive(), false);
    assert.equal(guard.current(), null);
  });

  test("release is idempotent and stale release cannot release a newer lease", () => {
    const guard = new TurnSingleFlightGuard();
    const release1 = guard.acquire(1, "req-1");
    release1();
    release1(); // safe repeat
    assert.equal(guard.isActive(), false);

    const release2 = guard.acquire(2, "req-2");
    release1(); // stale release must NOT drop turn 2!
    assert.equal(guard.isActive(), true);
    assert.deepEqual(guard.current(), { turnId: 2, requestId: "req-2" });

    release2();
    assert.equal(guard.isActive(), false);
    assert.equal(guard.current(), null);
  });
});

describe("TurnCommandInbox", () => {
  test("standalone internal queue drains FIFO and notifies onSteer listeners safely", () => {
    const clock = createClock(5_000);
    const inbox = new TurnCommandInbox({ now: clock.now });
    const received: SteeringMessage[] = [];

    const unsubGood = inbox.onSteer((msg) => received.push(msg));
    inbox.onSteer(() => {
      throw new Error("bad listener");
    });
    const received2: string[] = [];
    inbox.onSteer((msg) => received2.push(msg.text));

    assert.equal(inbox.hasPendingSteering(), false);
    assert.equal(inbox.pendingCount(), 0);

    inbox.enqueueSteer("first");
    clock.advance(10);
    inbox.enqueueSteer("bg notice", "background_task");
    clock.advance(10);
    inbox.enqueueSteer("sys nudge", "system");

    assert.equal(inbox.hasPendingSteering(), true);
    assert.equal(inbox.pendingCount(), 3);
    assert.equal(received.length, 3);
    assert.deepEqual(received2, ["first", "bg notice", "sys nudge"]);

    unsubGood();
    clock.advance(10);
    inbox.enqueueSteer("after unsub");
    assert.equal(received.length, 3);
    assert.equal(received2.length, 4);

    const drained = inbox.drainSteering();
    assert.deepEqual(drained, [
      { text: "first", source: "user", enqueuedAt: 5_000 },
      { text: "bg notice", source: "background_task", enqueuedAt: 5_010 },
      { text: "sys nudge", source: "system", enqueuedAt: 5_020 },
      { text: "after unsub", source: "user", enqueuedAt: 5_030 },
    ]);
    assert.equal(inbox.hasPendingSteering(), false);
    assert.equal(inbox.pendingCount(), 0);
    assert.deepEqual(inbox.drainSteering(), []);

    inbox.enqueueSteer("to clear");
    inbox.clear();
    assert.equal(inbox.hasPendingSteering(), false);
    assert.deepEqual(inbox.drainSteering(), []);
  });

  test("attached external queue pushed directly by host drains as user and clears in place", () => {
    const clock = createClock(1_000);
    const externalQueue: string[] = [];
    const inbox = new TurnCommandInbox({ now: clock.now });
    inbox.attachExternalQueue(externalQueue);

    externalQueue.push("host msg 1", "host msg 2");
    assert.equal(inbox.hasPendingSteering(), true);
    assert.equal(inbox.pendingCount(), 2);

    const drained = inbox.drainSteering();
    assert.deepEqual(drained, [
      { text: "host msg 1", source: "user", enqueuedAt: 1_000 },
      { text: "host msg 2", source: "user", enqueuedAt: 1_000 },
    ]);
    assert.equal(externalQueue.length, 0);
    assert.equal(inbox.hasPendingSteering(), false);
  });

  test("attached external queue with enqueueSteer preserves source without double delivery", () => {
    const clock = createClock(2_000);
    const externalQueue: string[] = [];
    const inbox = new TurnCommandInbox({ now: clock.now });
    inbox.attachExternalQueue(externalQueue);

    const notified: SteeringMessage[] = [];
    inbox.onSteer((m) => notified.push(m));

    externalQueue.push("typed by user");
    clock.advance(25);
    inbox.enqueueSteer("task finished", "background_task");
    clock.advance(25);
    externalQueue.push("follow up by user");
    clock.advance(25);
    inbox.enqueueSteer("system alert", "system");

    // External array has exact 4 items — no duplicates.
    assert.deepEqual(externalQueue, [
      "typed by user",
      "task finished",
      "follow up by user",
      "system alert",
    ]);
    assert.equal(inbox.pendingCount(), 4);
    assert.equal(notified.length, 2);
    assert.equal(notified[0]!.source, "background_task");
    assert.equal(notified[1]!.source, "system");

    clock.advance(100);
    const drained = inbox.drainSteering();
    assert.deepEqual(drained, [
      { text: "typed by user", source: "user", enqueuedAt: 2_175 },
      { text: "task finished", source: "background_task", enqueuedAt: 2_025 },
      { text: "follow up by user", source: "user", enqueuedAt: 2_175 },
      { text: "system alert", source: "system", enqueuedAt: 2_075 },
    ]);
    assert.equal(externalQueue.length, 0);
    assert.deepEqual(inbox.drainSteering(), []);
  });

  test("identical text pushed by host before enqueueSteer preserves exact per-entry attribution", () => {
    const clock = createClock(3_000);
    const externalQueue: string[] = [];
    const inbox = new TurnCommandInbox({ now: clock.now, externalQueue });

    externalQueue.push("continue");
    clock.advance(50);
    inbox.enqueueSteer("continue", "background_task");
    clock.advance(50);

    const drained = inbox.drainSteering();
    assert.deepEqual(drained, [
      { text: "continue", source: "user", enqueuedAt: 3_100 },
      { text: "continue", source: "background_task", enqueuedAt: 3_050 },
    ]);
    assert.equal(externalQueue.length, 0);
  });

  test("external pop, middle splice recall, and length=0 clear discard stale metadata cleanly", () => {
    const clock = createClock(4_000);
    const externalQueue: string[] = [];
    const inbox = new TurnCommandInbox({ now: clock.now, externalQueue });

    // Case 1: pop() recalls newest item
    inbox.enqueueSteer("keep me", "background_task");
    clock.advance(10);
    inbox.enqueueSteer("recall me", "system");
    assert.equal(externalQueue.pop(), "recall me");
    assert.equal(inbox.pendingCount(), 1);
    assert.deepEqual(inbox.drainSteering(), [
      { text: "keep me", source: "background_task", enqueuedAt: 4_000 },
    ]);
    assert.equal(externalQueue.length, 0);

    // Case 2: splice() removes middle item (matches CLI recallLastQueued)
    clock.advance(10);
    inbox.enqueueSteer("first", "background_task");
    clock.advance(10);
    inbox.enqueueSteer("middle", "user");
    clock.advance(10);
    inbox.enqueueSteer("last", "system");
    externalQueue.splice(1, 1); // recall "middle"
    assert.deepEqual(inbox.drainSteering(), [
      { text: "first", source: "background_task", enqueuedAt: 4_020 },
      { text: "last", source: "system", enqueuedAt: 4_040 },
    ]);

    // Case 3: externalQueue.length = 0 wipes all entries; no ghost entries or stale metadata
    clock.advance(10);
    inbox.enqueueSteer("cleared msg", "background_task");
    externalQueue.length = 0;
    assert.equal(inbox.hasPendingSteering(), false);
    assert.equal(inbox.pendingCount(), 0);
    assert.deepEqual(inbox.drainSteering(), []);

    // Pushing same text later directly as host must drain as "user", not stale "background_task"
    clock.advance(10);
    externalQueue.push("cleared msg");
    assert.deepEqual(inbox.drainSteering(), [
      { text: "cleared msg", source: "user", enqueuedAt: 4_060 },
    ]);

    // Case 4: duplicate text where newest is popped keeps earlier entry's metadata
    clock.advance(10);
    inbox.enqueueSteer("dup", "background_task");
    clock.advance(10);
    inbox.enqueueSteer("dup", "system");
    externalQueue.pop();
    assert.deepEqual(inbox.drainSteering(), [
      { text: "dup", source: "background_task", enqueuedAt: 4_070 },
    ]);

    // Case 5: inbox.clear() empties attached external queue in place
    inbox.enqueueSteer("a", "system");
    externalQueue.push("b");
    inbox.clear();
    assert.equal(externalQueue.length, 0);
    assert.equal(inbox.pendingCount(), 0);
  });

  test("attaching external queue migrates pre-buffered internal messages and re-attach is idempotent", () => {
    const clock = createClock(6_000);
    const inbox = new TurnCommandInbox({ now: clock.now });
    inbox.enqueueSteer("buffered", "system");

    const externalQueue = ["pre-existing"];
    inbox.attachExternalQueue(externalQueue);
    // Re-attaching same reference preserves metadata
    inbox.attachExternalQueue(externalQueue);

    assert.deepEqual(externalQueue, ["pre-existing", "buffered"]);
    clock.advance(50);
    assert.deepEqual(inbox.drainSteering(), [
      { text: "pre-existing", source: "user", enqueuedAt: 6_050 },
      { text: "buffered", source: "system", enqueuedAt: 6_000 },
    ]);
    assert.equal(externalQueue.length, 0);

    // Detaching returns to internal queue without touching old external queue
    inbox.attachExternalQueue(undefined);
    inbox.enqueueSteer("internal again", "background_task");
    assert.equal(externalQueue.length, 0);
    assert.deepEqual(inbox.drainSteering(), [
      { text: "internal again", source: "background_task", enqueuedAt: 6_050 },
    ]);
  });

  test("listener can drain synchronously inside onSteer without losing or duplicating messages", () => {
    const clock = createClock(7_000);
    const externalQueue: string[] = [];
    const inbox = new TurnCommandInbox({ now: clock.now, externalQueue });
    const drainedInside: SteeringMessage[][] = [];

    inbox.onSteer(() => {
      drainedInside.push(inbox.drainSteering());
    });

    inbox.enqueueSteer("instant", "background_task");
    assert.deepEqual(drainedInside, [
      [{ text: "instant", source: "background_task", enqueuedAt: 7_000 }],
    ]);
    assert.equal(externalQueue.length, 0);
    assert.deepEqual(inbox.drainSteering(), []);
  });
});
