import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  AgentEventBus,
  AsyncEventChannel,
  DEFAULT_DELTA_EVENT_TYPES,
  isDeltaAgentEvent,
} from "../../dist/agent/event-bus.js";
import type {
  AgentEventEnvelope,
  AgentEventEnvelopeListener,
  AgentEventListener,
} from "../../dist/agent/event-bus.js";
import type { AgentEvent } from "../../dist/agent/types.js";

describe("DEFAULT_DELTA_EVENT_TYPES and isDeltaAgentEvent", () => {
  test("identifies default delta event types and excludes structural events", () => {
    assert.deepEqual([...DEFAULT_DELTA_EVENT_TYPES].sort(), [
      "assistant_delta",
      "thinking_delta",
      "tool_diff",
      "tool_output",
    ]);

    assert.equal(
      isDeltaAgentEvent({ type: "assistant_delta", text: "a" }),
      true,
    );
    assert.equal(
      isDeltaAgentEvent({ type: "thinking_delta", text: "b" }),
      true,
    );
    assert.equal(
      isDeltaAgentEvent({
        type: "tool_output",
        toolCallId: "1",
        name: "bash",
        stream: "stdout",
        text: "hi",
      }),
      true,
    );
    assert.equal(
      isDeltaAgentEvent({
        type: "tool_diff",
        toolCallId: "1",
        name: "edit",
        lines: ["+x"],
      }),
      true,
    );

    assert.equal(isDeltaAgentEvent({ type: "final", text: "done" }), false);
    assert.equal(
      isDeltaAgentEvent({ type: "assistant_text", text: "hello" }),
      false,
    );
    assert.equal(
      isDeltaAgentEvent({ type: "tool_call", id: "1", name: "read", args: {} }),
      false,
    );
    assert.equal(
      isDeltaAgentEvent({
        type: "tool_result",
        toolCallId: "1",
        name: "read",
        content: "ok",
      }),
      false,
    );
    assert.equal(isDeltaAgentEvent({ type: "error", message: "boom" }), false);
  });
});

describe("AgentEventBus", () => {
  test("primary sink replacement does not disturb subscribe/on/once/envelope listeners", () => {
    const primaryA: AgentEvent[] = [];
    const primaryB: AgentEvent[] = [];
    const wildcards: AgentEvent[] = [];
    const typed: string[] = [];
    const envelopes: AgentEventEnvelope[] = [];

    const sinkA: AgentEventListener = (ev) => primaryA.push(ev);
    const sinkB: AgentEventListener = (ev) => primaryB.push(ev);

    const bus = new AgentEventBus({ primarySink: sinkA });
    assert.equal(bus.getPrimarySink(), sinkA);
    assert.equal(bus.hasListeners(), true);
    assert.equal(bus.listenerCount(), 1);

    bus.subscribe((ev) => wildcards.push(ev));
    bus.on("assistant_delta", (ev) => typed.push(ev.text));
    bus.subscribeEnvelopes((env) => envelopes.push(env));
    assert.equal(bus.listenerCount(), 4);

    bus.emit({ type: "assistant_delta", text: "first" });
    assert.equal(primaryA.length, 1);
    assert.equal(primaryB.length, 0);
    assert.equal(wildcards.length, 1);
    assert.deepEqual(typed, ["first"]);
    assert.equal(envelopes.length, 1);

    // Replace primary sink; all other listeners stay intact.
    bus.setPrimarySink(sinkB);
    assert.equal(bus.getPrimarySink(), sinkB);
    assert.equal(bus.listenerCount(), 4);

    bus.emit({ type: "assistant_delta", text: "second" });
    assert.equal(primaryA.length, 1);
    assert.equal(primaryB.length, 1);
    assert.equal(wildcards.length, 2);
    assert.deepEqual(typed, ["first", "second"]);
    assert.equal(envelopes.length, 2);

    // Clear primary sink only.
    bus.setPrimarySink(undefined);
    assert.equal(bus.getPrimarySink(), undefined);
    assert.equal(bus.listenerCount(), 3);

    bus.emit({ type: "assistant_delta", text: "third" });
    assert.equal(primaryA.length, 1);
    assert.equal(primaryB.length, 1);
    assert.equal(wildcards.length, 3);
    assert.deepEqual(typed, ["first", "second", "third"]);
    assert.equal(envelopes.length, 3);
  });

  test("multi-subscriber fan-out, unsubscribe idempotency, and mutation during emit", () => {
    const bus = new AgentEventBus();
    const order: string[] = [];

    let unsubSelf: () => void = () => {};
    let unsubVictim: () => void = () => {};
    let lateSubscriberCalls = 0;

    unsubSelf = bus.subscribe((ev) => {
      order.push(`self:${ev.type}`);
      // Unsubscribe self AND another listener, plus add a new listener mid-emit.
      unsubSelf();
      unsubSelf(); // idempotent repeat
      unsubVictim();
      bus.subscribe(() => {
        lateSubscriberCalls++;
      });
    });

    unsubVictim = bus.subscribe((ev) => {
      order.push(`victim:${ev.type}`);
    });

    const unsubSurvivor = bus.subscribe((ev) => {
      order.push(`survivor:${ev.type}`);
    });

    // Registering the same function reference twice keeps independent subscriptions.
    let sharedCalls = 0;
    const sharedFn = () => {
      sharedCalls++;
    };
    const unsubShared1 = bus.subscribe(sharedFn);
    const unsubShared2 = bus.subscribe(sharedFn);
    assert.equal(bus.listenerCount(), 5);

    bus.emit({ type: "final", text: "one" });

    assert.deepEqual(order, ["self:final", "survivor:final"]);
    assert.equal(lateSubscriberCalls, 0);
    assert.equal(sharedCalls, 2);
    // self and victim removed (-2), late added (+1) => 4 remaining.
    assert.equal(bus.listenerCount(), 4);

    // Calling unsubShared1 twice only removes the first registration.
    unsubShared1();
    unsubShared1();
    assert.equal(bus.listenerCount(), 3);

    bus.emit({ type: "final", text: "two" });
    assert.deepEqual(order, ["self:final", "survivor:final", "survivor:final"]);
    assert.equal(lateSubscriberCalls, 1);
    assert.equal(sharedCalls, 3);

    unsubSurvivor();
    unsubShared2();
    assert.equal(bus.listenerCount(), 1); // only late subscriber left
  });

  test("typed on() and once() dispatch narrowly and once() fires only once", () => {
    const bus = new AgentEventBus();
    const deltas: string[] = [];
    const firstFinal: string[] = [];
    let cancelledOnceCalled = false;
    let reentrantOnceCount = 0;

    const unsubDelta = bus.on("assistant_delta", (ev) => {
      deltas.push(ev.text);
    });
    const unsubOnce = bus.once("final", (ev) => {
      firstFinal.push(ev.text);
    });
    const unsubCancelled = bus.once("final", () => {
      cancelledOnceCalled = true;
    });
    // Cancel before matching event arrives.
    unsubCancelled();
    unsubCancelled();

    // Re-entrant emit inside a once() callback must not fire the same once() again.
    bus.once("skill_loaded", (ev) => {
      reentrantOnceCount++;
      bus.emit({ type: "skill_loaded", name: `${ev.name}-nested` });
    });

    bus.emit({ type: "assistant_delta", text: "a" });
    bus.emit({ type: "thinking_delta", text: "ignored" });
    bus.emit({ type: "final", text: "first" });
    bus.emit({ type: "final", text: "second" });
    bus.emit({ type: "skill_loaded", name: "plan" });

    // Unsubscribing after once() already fired is a safe no-op.
    unsubOnce();

    assert.deepEqual(deltas, ["a"]);
    assert.deepEqual(firstFinal, ["first"]);
    assert.equal(cancelledOnceCalled, false);
    assert.equal(reentrantOnceCount, 1);

    unsubDelta();
    assert.equal(bus.hasListeners(), false);
    assert.equal(bus.listenerCount(), 0);
  });

  test("fault isolation across primary sink, subscribers, typed listeners, envelope listeners, and throwing onListenerError", () => {
    const reported: Array<{ error: unknown; event: AgentEvent }> = [];
    const received: string[] = [];

    const bus = new AgentEventBus({
      primarySink: () => {
        received.push("primary-before-throw");
        throw new Error("primary failed");
      },
      onListenerError: (error, event) => {
        reported.push({ error, event });
      },
    });

    bus.subscribe(() => {
      received.push("wildcard-1-throw");
      throw new Error("wildcard failed");
    });
    bus.subscribe(() => {
      received.push("wildcard-2-ok");
    });
    bus.once("final", () => {
      received.push("once-throw");
      throw new Error("once failed");
    });
    bus.on("final", () => {
      received.push("on-ok");
    });
    bus.subscribeEnvelopes(() => {
      received.push("envelope-1-throw");
      throw new Error("envelope failed");
    });
    bus.subscribeEnvelopes(() => {
      received.push("envelope-2-ok");
    });

    const ev: AgentEvent = { type: "final", text: "hello" };
    assert.doesNotThrow(() => bus.emit(ev));

    assert.deepEqual(received, [
      "primary-before-throw",
      "wildcard-1-throw",
      "wildcard-2-ok",
      "once-throw",
      "on-ok",
      "envelope-1-throw",
      "envelope-2-ok",
    ]);
    assert.equal(reported.length, 4);
    assert.deepEqual(
      reported.map((r) => (r.error as Error).message),
      ["primary failed", "wildcard failed", "once failed", "envelope failed"],
    );
    for (const entry of reported) {
      assert.equal(entry.event, ev);
    }

    // Throwing once() listener must still have unsubscribed before throwing.
    received.length = 0;
    bus.emit({ type: "final", text: "second" });
    assert.equal(received.includes("once-throw"), false);

    // Even if onListenerError itself throws, emit() must NEVER throw.
    const hostileBus = new AgentEventBus({
      primarySink: () => {
        throw new Error("sink exploded");
      },
      onListenerError: () => {
        throw new Error("error handler exploded");
      },
    });
    let survived = false;
    hostileBus.subscribe(() => {
      survived = true;
    });
    assert.doesNotThrow(() => hostileBus.emit({ type: "final", text: "ok" }));
    assert.equal(survived, true);
  });

  test("envelope monotonic seq, turnId, timestamp, bounded ring buffer maxHistory, clearHistory, and clear", () => {
    let clock = 1000;
    const bus = new AgentEventBus({
      maxHistory: 3,
      now: () => {
        clock += 10;
        return clock;
      },
    });

    assert.equal(bus.getActiveTurnId(), 0);
    assert.deepEqual(bus.recentEvents(), []);

    const seenEnvelopes: AgentEventEnvelope[] = [];
    const envListener: AgentEventEnvelopeListener = (env) => {
      seenEnvelopes.push(env);
    };
    const unsubEnv = bus.subscribeEnvelopes(envListener);

    bus.setActiveTurnId(1);
    assert.equal(bus.getActiveTurnId(), 1);
    bus.emit({ type: "assistant_delta", text: "1" });
    bus.emit({ type: "assistant_delta", text: "2" });

    bus.setActiveTurnId(2);
    bus.emit({ type: "assistant_delta", text: "3" });
    bus.emit({ type: "assistant_delta", text: "4" });
    bus.emit({ type: "final", text: "5" });

    assert.equal(seenEnvelopes.length, 5);
    assert.deepEqual(
      seenEnvelopes.map((e) => ({
        seq: e.seq,
        turnId: e.turnId,
        timestamp: e.timestamp,
        type: e.event.type,
      })),
      [
        { seq: 1, turnId: 1, timestamp: 1010, type: "assistant_delta" },
        { seq: 2, turnId: 1, timestamp: 1020, type: "assistant_delta" },
        { seq: 3, turnId: 2, timestamp: 1030, type: "assistant_delta" },
        { seq: 4, turnId: 2, timestamp: 1040, type: "assistant_delta" },
        { seq: 5, turnId: 2, timestamp: 1050, type: "final" },
      ],
    );

    // Bounded ring buffer keeps only latest 3 in chronological order.
    const recent = bus.recentEvents();
    assert.equal(recent.length, 3);
    assert.deepEqual(
      recent.map((e) => e.seq),
      [3, 4, 5],
    );
    assert.deepEqual(
      recent.map((e) => ("text" in e.event ? e.event.text : "")),
      ["3", "4", "5"],
    );

    // clearHistory empties history while preserving monotonic seq and listeners.
    bus.clearHistory();
    assert.deepEqual(bus.recentEvents(), []);
    bus.emit({ type: "final", text: "6" });
    assert.deepEqual(
      bus.recentEvents().map((e) => e.seq),
      [6],
    );

    // clear() clears all listeners, primary sink, and history; stale unsubs are safe.
    bus.setPrimarySink(() => {});
    const staleUnsub = bus.subscribe(() => {});
    bus.clear();
    assert.equal(bus.getPrimarySink(), undefined);
    assert.equal(bus.hasListeners(), false);
    assert.equal(bus.listenerCount(), 0);
    assert.deepEqual(bus.recentEvents(), []);

    // Calling stale unsubscribes after clear() must not underflow listenerCount.
    staleUnsub();
    unsubEnv();
    assert.equal(bus.listenerCount(), 0);
  });

  test("maxHistory=1 ring buffer overwrites cleanly and maxHistory=0 skips clock/envelope allocation", () => {
    const singleBus = new AgentEventBus({ maxHistory: 1, now: () => 42 });
    singleBus.emit({ type: "assistant_delta", text: "first" });
    singleBus.emit({ type: "final", text: "second" });
    const recent = singleBus.recentEvents();
    assert.equal(recent.length, 1);
    assert.equal(recent[0]?.seq, 2);
    assert.deepEqual(recent[0]?.event, { type: "final", text: "second" });

    let nowCalls = 0;
    const fastBus = new AgentEventBus({
      maxHistory: 0,
      now: () => {
        nowCalls++;
        return 123;
      },
    });

    // Completely idle fast path.
    fastBus.emit({ type: "assistant_delta", text: "a" });
    assert.equal(nowCalls, 0);
    assert.deepEqual(fastBus.recentEvents(), []);

    // Typed listener for a different event type still short-circuits without calling now().
    fastBus.on("final", () => {});
    fastBus.emit({ type: "assistant_delta", text: "b" });
    assert.equal(nowCalls, 0);

    // Wildcard / primarySink with maxHistory=0 and no envelope listeners also avoids now().
    let sawEvent = false;
    fastBus.subscribe(() => {
      sawEvent = true;
    });
    fastBus.emit({ type: "assistant_delta", text: "c" });
    assert.equal(sawEvent, true);
    assert.equal(nowCalls, 0);
  });
});

describe("AsyncEventChannel", () => {
  test("fast consumer awaits pushes directly without buffering or dropping", async () => {
    let closeCalls = 0;
    const channel = new AsyncEventChannel<AgentEvent>({
      maxBufferedDeltas: 1,
      isDelta: isDeltaAgentEvent,
      onClose: () => {
        closeCalls++;
      },
    });

    const received: AgentEvent[] = [];
    const consumer = (async () => {
      for await (const item of channel) {
        received.push(item);
      }
    })();

    const events: AgentEvent[] = [
      { type: "assistant_delta", text: "h" },
      { type: "assistant_delta", text: "e" },
      { type: "assistant_delta", text: "l" },
      { type: "assistant_delta", text: "l" },
      { type: "assistant_delta", text: "o" },
      { type: "final", text: "hello" },
    ];

    for (const ev of events) {
      await Promise.resolve();
      channel.push(ev);
    }
    await Promise.resolve();
    channel.complete();

    await consumer;

    assert.deepEqual(received, events);
    assert.equal(channel.droppedCount, 0);
    assert.equal(channel.closed, true);
    assert.equal(closeCalls, 1);
  });

  test("slow consumer drains buffered pushes in order after complete()", async () => {
    let closeCalls = 0;
    const channel = new AsyncEventChannel<number>({
      onClose: () => {
        closeCalls++;
      },
    });

    channel.push(1);
    channel.push(2);
    channel.push(3);
    channel.complete();
    // Pushes after complete() are ignored.
    channel.push(4);

    assert.equal(channel.closed, true);
    assert.equal(closeCalls, 1);

    const out: number[] = [];
    for await (const item of channel) {
      out.push(item);
    }
    assert.deepEqual(out, [1, 2, 3]);
    assert.equal(closeCalls, 1);
  });

  test("early break triggers onClose once, clears buffer, and ignores future pushes", async () => {
    let closeCalls = 0;
    const channel = new AsyncEventChannel<number>({
      onClose: () => {
        closeCalls++;
      },
    });

    channel.push(10);
    channel.push(20);
    channel.push(30);

    const seen: number[] = [];
    for await (const item of channel) {
      seen.push(item);
      if (item === 20) {
        break;
      }
    }

    assert.deepEqual(seen, [10, 20]);
    assert.equal(channel.closed, true);
    assert.equal(closeCalls, 1);

    // Further pushes and closes are idempotent no-ops.
    channel.push(40);
    channel.close();
    channel.complete();
    assert.equal(closeCalls, 1);

    // Subsequent iteration yields nothing.
    const rest: number[] = [];
    for await (const item of channel) {
      rest.push(item);
    }
    assert.deepEqual(rest, []);
  });

  test("iterator.return() and iterator.throw() invoke onClose once", async () => {
    let closeCallsA = 0;
    const chA = new AsyncEventChannel<string>({
      onClose: () => {
        closeCallsA++;
      },
    });
    const itA = chA[Symbol.asyncIterator]();
    const pendingNext = itA.next();
    const ret = await itA.return?.("done-val");
    assert.deepEqual(ret, { value: "done-val", done: true });
    assert.deepEqual(await pendingNext, { value: undefined, done: true });
    assert.equal(chA.closed, true);
    assert.equal(closeCallsA, 1);

    let closeCallsB = 0;
    const chB = new AsyncEventChannel<string>({
      onClose: () => {
        closeCallsB++;
      },
    });
    const itB = chB[Symbol.asyncIterator]();
    const boom = new Error("consumer threw");
    await assert.rejects(() => itB.throw!(boom), boom);
    assert.equal(chB.closed, true);
    assert.equal(closeCallsB, 1);
  });

  test("fail() delivers error after draining buffered items, immediately when waiting, and causes no unhandled rejection when unawaited", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      // 1. No consumer ever awaits -> must NOT emit unhandledRejection.
      let unawaitedCloseCalls = 0;
      const unawaited = new AsyncEventChannel<string>({
        onClose: () => {
          unawaitedCloseCalls++;
        },
      });
      unawaited.fail(new Error("nobody listening"));
      assert.equal(unawaited.closed, true);
      assert.equal(unawaitedCloseCalls, 1);

      // 2. Buffered items are drained BEFORE error is thrown.
      const buffered = new AsyncEventChannel<string>();
      buffered.push("first");
      buffered.push("second");
      const drainErr = new Error("stream broke");
      buffered.fail(drainErr);

      const collected: string[] = [];
      await assert.rejects(async () => {
        for await (const item of buffered) {
          collected.push(item);
        }
      }, drainErr);
      assert.deepEqual(collected, ["first", "second"]);

      // Further next() after error delivery completes cleanly.
      const afterErr = await buffered[Symbol.asyncIterator]().next();
      assert.deepEqual(afterErr, { value: undefined, done: true });

      // 3. Waiting consumer receives rejection immediately.
      const waiting = new AsyncEventChannel<string>();
      const waitErr = new Error("immediate failure");
      const pending = waiting[Symbol.asyncIterator]().next();
      waiting.fail(waitErr);
      await assert.rejects(() => pending, waitErr);

      // 4. Falsy error value (undefined) still rejects properly.
      const falsyChannel = new AsyncEventChannel<string>();
      falsyChannel.fail(undefined);
      let caught = false;
      let caughtValue: unknown = "sentinel";
      try {
        await falsyChannel[Symbol.asyncIterator]().next();
      } catch (err) {
        caught = true;
        caughtValue = err;
      }
      assert.equal(caught, true);
      assert.equal(caughtValue, undefined);

      // Give microtasks/event loop a turn to confirm zero unhandled rejections.
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("delta backpressure drops oldest deltas while preserving interleaved structural events", async () => {
    const channel = new AsyncEventChannel<AgentEvent>({
      maxBufferedDeltas: 2,
      isDelta: isDeltaAgentEvent,
    });

    channel.push({ type: "tool_call", id: "c1", name: "bash", args: {} });
    channel.push({ type: "assistant_delta", text: "d1" });
    channel.push({ type: "thinking_delta", text: "d2" });
    channel.push({
      type: "tool_result",
      toolCallId: "c1",
      name: "bash",
      content: "ok",
    });
    // Buffer has 2 deltas (d1, d2). Pushing d3 drops d1.
    channel.push({ type: "assistant_delta", text: "d3" });
    // Pushing d4 drops d2.
    channel.push({
      type: "tool_output",
      toolCallId: "c1",
      name: "bash",
      stream: "stdout",
      text: "d4",
    });
    channel.push({ type: "final", text: "done" });
    channel.complete();

    assert.equal(channel.droppedCount, 2);

    const out: AgentEvent[] = [];
    for await (const ev of channel) {
      out.push(ev);
    }

    assert.deepEqual(out, [
      { type: "tool_call", id: "c1", name: "bash", args: {} },
      { type: "tool_result", toolCallId: "c1", name: "bash", content: "ok" },
      { type: "assistant_delta", text: "d3" },
      {
        type: "tool_output",
        toolCallId: "c1",
        name: "bash",
        stream: "stdout",
        text: "d4",
      },
      { type: "final", text: "done" },
    ]);
  });

  test("delta backpressure handles maxBufferedDeltas=1 edge positions and disabled maxBufferedDeltas=0", async () => {
    // Drop when oldest delta is at head, sole element, middle, and tail.
    const ch1 = new AsyncEventChannel<AgentEvent>({
      maxBufferedDeltas: 1,
      isDelta: isDeltaAgentEvent,
    });
    ch1.push({ type: "assistant_delta", text: "sole-head" });
    ch1.push({ type: "assistant_delta", text: "head-before-struct" });
    ch1.push({ type: "assistant_text", text: "S1" });
    ch1.push({ type: "assistant_delta", text: "tail-after-S1" });
    ch1.push({ type: "assistant_text", text: "S2" });
    ch1.push({ type: "assistant_delta", text: "latest" });
    ch1.complete();

    assert.equal(ch1.droppedCount, 3);
    const out1: AgentEvent[] = [];
    for await (const ev of ch1) {
      out1.push(ev);
    }
    assert.deepEqual(out1, [
      { type: "assistant_text", text: "S1" },
      { type: "assistant_text", text: "S2" },
      { type: "assistant_delta", text: "latest" },
    ]);

    // maxBufferedDeltas: 0 disables delta dropping.
    const chUnlimited = new AsyncEventChannel<AgentEvent>({
      maxBufferedDeltas: 0,
      isDelta: isDeltaAgentEvent,
    });
    for (let i = 0; i < 10; i++) {
      chUnlimited.push({ type: "assistant_delta", text: String(i) });
    }
    chUnlimited.complete();
    assert.equal(chUnlimited.droppedCount, 0);
    const outUnlimited: AgentEvent[] = [];
    for await (const ev of chUnlimited) {
      outUnlimited.push(ev);
    }
    assert.equal(outUnlimited.length, 10);

    // Draining deltas frees capacity so subsequent pushes do not drop prematurely.
    const chCycle = new AsyncEventChannel<AgentEvent>({
      maxBufferedDeltas: 2,
      isDelta: isDeltaAgentEvent,
    });
    const it = chCycle[Symbol.asyncIterator]();
    chCycle.push({ type: "assistant_delta", text: "1" });
    chCycle.push({ type: "assistant_delta", text: "2" });
    const first = await it.next();
    assert.deepEqual(first, {
      value: { type: "assistant_delta", text: "1" },
      done: false,
    });
    chCycle.push({ type: "assistant_delta", text: "3" });
    assert.equal(chCycle.droppedCount, 0);
    chCycle.complete();
    assert.deepEqual(await it.next(), {
      value: { type: "assistant_delta", text: "2" },
      done: false,
    });
    assert.deepEqual(await it.next(), {
      value: { type: "assistant_delta", text: "3" },
      done: false,
    });
    assert.deepEqual(await it.next(), { value: undefined, done: true });
  });

  test("AbortSignal terminates cleanly in complete mode and rejects in throw mode", async () => {
    // 1. Default abortMode: "complete" wakes waiting consumer cleanly.
    const ac1 = new AbortController();
    let closeCount1 = 0;
    const ch1 = new AsyncEventChannel<string>({
      signal: ac1.signal,
      onClose: () => {
        closeCount1++;
      },
    });
    const received1: string[] = [];
    const loop1 = (async () => {
      for await (const item of ch1) {
        received1.push(item);
      }
    })();

    ch1.push("a");
    await Promise.resolve();
    ac1.abort();
    await loop1;

    assert.deepEqual(received1, ["a"]);
    assert.equal(ch1.closed, true);
    assert.equal(closeCount1, 1);

    // 2. abortMode: "throw" rejects with custom signal.reason.
    const ac2 = new AbortController();
    const customReason = new Error("user cancelled");
    let closeCount2 = 0;
    const ch2 = new AsyncEventChannel<string>({
      signal: ac2.signal,
      abortMode: "throw",
      onClose: () => {
        closeCount2++;
      },
    });
    const pending2 = ch2[Symbol.asyncIterator]().next();
    ac2.abort(customReason);
    await assert.rejects(() => pending2, customReason);
    assert.equal(ch2.closed, true);
    assert.equal(closeCount2, 1);

    // 3. Already-aborted signal before construction closes immediately.
    const ac3 = new AbortController();
    ac3.abort(new Error("pre-aborted"));
    let closeCount3 = 0;
    const ch3 = new AsyncEventChannel<string>({
      signal: ac3.signal,
      abortMode: "complete",
      onClose: () => {
        closeCount3++;
      },
    });
    assert.equal(ch3.closed, true);
    assert.equal(closeCount3, 1);
    const items3: string[] = [];
    for await (const item of ch3) {
      items3.push(item);
    }
    assert.deepEqual(items3, []);

    const ac4 = new AbortController();
    const preErr = new Error("pre-aborted-throw");
    ac4.abort(preErr);
    const ch4 = new AsyncEventChannel<string>({
      signal: ac4.signal,
      abortMode: "throw",
    });
    assert.equal(ch4.closed, true);
    await assert.rejects(async () => {
      for await (const _item of ch4) {
        // unreachable
      }
    }, preErr);

    // 4. Signal aborted after complete() does not disturb buffered items or re-run onClose.
    const ac5 = new AbortController();
    let closeCount5 = 0;
    const ch5 = new AsyncEventChannel<string>({
      signal: ac5.signal,
      abortMode: "throw",
      onClose: () => {
        closeCount5++;
      },
    });
    ch5.push("buffered");
    ch5.complete();
    ac5.abort(new Error("late abort"));
    const items5: string[] = [];
    for await (const item of ch5) {
      items5.push(item);
    }
    assert.deepEqual(items5, ["buffered"]);
    assert.equal(closeCount5, 1);
  });
});

describe("AgentEventBus.createStream", () => {
  test("streams bus events with default delta backpressure and auto-unsubscribes on break/abort/complete", async () => {
    const bus = new AgentEventBus();

    // 1. Early break unsubscribes automatically.
    const stream1 = bus.createStream({ maxBufferedDeltas: 2 });
    assert.equal(bus.listenerCount(), 1);

    bus.emit({ type: "assistant_delta", text: "d1" });
    bus.emit({ type: "assistant_delta", text: "d2" });
    bus.emit({ type: "assistant_delta", text: "d3" }); // drops d1
    bus.emit({ type: "final", text: "done" });

    assert.equal(stream1.droppedCount, 1);

    const seen1: AgentEvent[] = [];
    for await (const ev of stream1) {
      seen1.push(ev);
      if (seen1.length === 2) {
        break;
      }
    }
    assert.deepEqual(seen1, [
      { type: "assistant_delta", text: "d2" },
      { type: "assistant_delta", text: "d3" },
    ]);
    assert.equal(stream1.closed, true);
    assert.equal(bus.listenerCount(), 0);

    // 2. AbortSignal aborts stream and unsubscribes automatically.
    const ac = new AbortController();
    const stream2 = bus.createStream({ signal: ac.signal });
    assert.equal(bus.listenerCount(), 1);

    const seen2: AgentEvent[] = [];
    const reader = (async () => {
      for await (const ev of stream2) {
        seen2.push(ev);
      }
    })();

    bus.emit({ type: "assistant_delta", text: "live" });
    await Promise.resolve();
    ac.abort();
    await reader;

    assert.deepEqual(seen2, [{ type: "assistant_delta", text: "live" }]);
    assert.equal(bus.listenerCount(), 0);

    // 3. Pre-aborted signal does not leak a bus subscription.
    const preAborted = new AbortController();
    preAborted.abort();
    const stream3 = bus.createStream({ signal: preAborted.signal });
    assert.equal(stream3.closed, true);
    assert.equal(bus.listenerCount(), 0);

    // 4. complete() unsubscribes from bus while preserving already-buffered events.
    const stream4 = bus.createStream({ isDelta: undefined });
    assert.equal(bus.listenerCount(), 1);
    bus.emit({ type: "assistant_delta", text: "kept" });
    stream4.complete();
    assert.equal(bus.listenerCount(), 0);
    bus.emit({ type: "assistant_delta", text: "after-complete" });
    const seen4: AgentEvent[] = [];
    for await (const ev of stream4) {
      seen4.push(ev);
    }
    assert.deepEqual(seen4, [{ type: "assistant_delta", text: "kept" }]);
  });

  test("supports custom generic event unions with strict typed on()/once() and clear() during emit", () => {
    type CustomEvent =
      { type: "tick"; n: number } | { type: "done"; reason: string };

    const bus = new AgentEventBus<CustomEvent>({ maxHistory: 2, now: () => 5 });
    const ticks: number[] = [];
    const reasons: string[] = [];
    let afterClearCalled = false;

    bus.on("tick", (ev) => {
      ticks.push(ev.n);
      if (ev.n === 2) {
        bus.clear();
      }
    });
    bus.on("tick", () => {
      if (ticks.length === 2) {
        afterClearCalled = true;
      }
    });
    bus.once("done", (ev) => {
      reasons.push(ev.reason);
    });

    bus.emit({ type: "tick", n: 1 });
    bus.emit({ type: "done", reason: "ok" });
    bus.emit({ type: "tick", n: 2 });

    assert.deepEqual(ticks, [1, 2]);
    assert.deepEqual(reasons, ["ok"]);
    assert.equal(afterClearCalled, false);
    assert.equal(bus.listenerCount(), 0);
    assert.deepEqual(bus.recentEvents(), []);
  });
});
