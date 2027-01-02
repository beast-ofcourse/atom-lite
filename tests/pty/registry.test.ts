import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import {
  TerminalRegistry,
  type TerminalRegistryEvent,
} from "../../dist/pty/registry.js";
import type { EventFeedLike } from "../../dist/server/interfaces.js";
import { LocalTerminalBackend } from "../../dist/server/terminals.js";
import {
  TERMINAL_INPUT_MAX_BYTES,
  TERMINAL_MAX_SESSIONS,
  TERMINAL_OUTPUT_MAX_CHARS,
  TERMINAL_REPLAY_MAX_CHARS,
} from "../../dist/service/protocol.js";
import type {
  TerminalProcess,
  TerminalProcessOptions,
} from "../../dist/web/terminal-process.js";

interface FakeProcessController {
  readonly shell: string;
  readonly options: TerminalProcessOptions;
  readonly writes: string[];
  readonly resizes: Array<{ cols: number; rows: number }>;
  killed: boolean;
  emitData(data: string): void;
  emitExit(code: number): void;
  process: TerminalProcess;
}

function createFakeTerminalFactory(options?: {
  autoExitOnKill?: boolean;
  nextPid?: number;
}) {
  let pidCounter = options?.nextPid ?? 10_000;
  const created: FakeProcessController[] = [];

  const openTerminal = async (
    shell: string,
    procOptions: TerminalProcessOptions,
  ): Promise<TerminalProcess> => {
    const pid = pidCounter++;
    const dataListeners = new Set<(data: string) => void>();
    const exitListeners = new Set<(code: number) => void>();
    const writes: string[] = [];
    const resizes: Array<{ cols: number; rows: number }> = [];
    let exited = false;

    const controller: FakeProcessController = {
      shell,
      options: procOptions,
      writes,
      resizes,
      killed: false,
      emitData(data: string) {
        for (const fn of [...dataListeners]) fn(data);
      },
      emitExit(code: number) {
        if (exited) return;
        exited = true;
        for (const fn of [...exitListeners]) fn(code);
      },
      process: {
        pid,
        onData(listener) {
          dataListeners.add(listener);
        },
        onExit(listener) {
          exitListeners.add(listener);
        },
        write(data) {
          writes.push(data);
        },
        resize(cols, rows) {
          resizes.push({ cols, rows });
        },
        kill() {
          controller.killed = true;
          if (options?.autoExitOnKill !== false) {
            controller.emitExit(-1);
          }
        },
      },
    };
    created.push(controller);
    return controller.process;
  };

  return { openTerminal, created };
}

interface RecordedEvent {
  delivery: "publish" | "subscriber";
  subscriberId?: string;
  type: string;
  data: any;
  sessionId?: string;
}

function createFakeEventFeed() {
  const events: RecordedEvent[] = [];
  const closeListeners = new Set<(subId: string) => void>();
  let seq = 1;

  const feed: EventFeedLike = {
    attach() {
      return `sub-${seq++}`;
    },
    publish(type, data, sessionId) {
      events.push({ delivery: "publish", type, data, sessionId });
      return {
        id: String(seq++),
        type,
        sessionId,
        data,
        timestamp: new Date().toISOString(),
      };
    },
    sendToSubscriber(subscriberId, type, data, sessionId) {
      events.push({
        delivery: "subscriber",
        subscriberId,
        type,
        data,
        sessionId,
      });
      return true;
    },
    subscriberCount() {
      return 0;
    },
    onSubscriberClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    closeAll() {},
  };

  const closeSubscriber = (subId: string): void => {
    for (const listener of [...closeListeners]) {
      listener(subId);
    }
  };

  return { feed, events, closeSubscriber };
}

describe("TerminalRegistry (ADR 0027 invariants)", () => {
  const registries: TerminalRegistry[] = [];

  afterEach(() => {
    while (registries.length > 0) {
      registries.pop()?.disposeAll();
    }
  });

  test("enforces default dimensions, clamping, duplicate IDs, and live session cap (4)", async () => {
    const factory = createFakeTerminalFactory();
    const registry = new TerminalRegistry({
      openTerminal: factory.openTerminal,
    });
    registries.push(registry);

    const t1 = await registry.create({
      id: "t1",
      sessionId: "s1",
      cwd: "/tmp",
    });
    assert.equal(t1.cols, 80);
    assert.equal(t1.rows, 24);
    assert.equal(t1.finished, false);
    assert.equal(t1.capped, false);
    assert.equal(t1.outputChars, 0);
    assert.equal(t1.controllerId, null);

    // Clamping bounds: cols 20..500, rows 5..200.
    const t2 = await registry.create({
      id: "t2",
      sessionId: "s1",
      cwd: "/tmp",
      cols: 5,
      rows: 1,
    });
    assert.equal(t2.cols, 20);
    assert.equal(t2.rows, 5);

    const t3 = await registry.create({
      id: "t3",
      sessionId: "s2",
      cwd: "/tmp",
      cols: 999,
      rows: 500,
    });
    assert.equal(t3.cols, 500);
    assert.equal(t3.rows, 200);

    await registry.create({ id: "t4", sessionId: "s2", cwd: "/tmp" });
    assert.equal(registry.liveCount(), TERMINAL_MAX_SESSIONS);
    assert.equal(registry.liveCount("s1"), 2);
    assert.equal(registry.liveCount("s2"), 2);
    assert.equal(registry.list("s1").length, 2);

    // Duplicate ID error
    await assert.rejects(
      () => registry.create({ id: "t1", sessionId: "s1", cwd: "/tmp" }),
      { message: "terminal session already exists" },
    );

    // 5th live terminal exceeds cap of 4
    await assert.rejects(
      () => registry.create({ id: "t5", sessionId: "s1", cwd: "/tmp" }),
      { message: "at most four terminal sessions may run at once" },
    );

    // Terminating one frees a slot
    registry.terminate("t1");
    assert.equal(registry.liveCount(), 3);
    assert.equal(registry.get("t1")?.finished, true);

    const t5 = await registry.create({
      id: "t5",
      sessionId: "s1",
      cwd: "/tmp",
    });
    assert.equal(t5.id, "t5");
    assert.equal(registry.liveCount(), 4);

    // Terminate by session kills only that session's terminals
    registry.terminateSession("s2");
    assert.equal(registry.liveCount("s2"), 0);
    assert.equal(registry.liveCount("s1"), 2);
  });

  test("enforces 60k output cap and 32k ANSI-safe replay cap with monotonic cursors", async () => {
    const factory = createFakeTerminalFactory();
    const registry = new TerminalRegistry({
      openTerminal: factory.openTerminal,
    });
    registries.push(registry);

    const emitted: TerminalRegistryEvent[] = [];
    registry.onEvent((event) => emitted.push(event));

    await registry.create({ id: "cap", sessionId: "s1", cwd: "/tmp" });
    const fake = factory.created[0]!;

    // Emit 45,005 chars with an ANSI CSI sequence split across chunks.
    fake.emitData("A".repeat(10_000));
    fake.emitData("\x1b[3");
    fake.emitData("1m" + "B".repeat(35_000));

    const midInfo = registry.get("cap")!;
    assert.equal(midInfo.outputChars, 45_005);
    assert.equal(midInfo.capped, false);

    const attachedMid = registry.attach("cap", "att-mid", 0);
    assert.equal(attachedMid.result.replayFrom, 3);
    assert.equal(attachedMid.result.capped, false);
    const midReplay = attachedMid.replayFrames.map((f) => f.data).join("");
    assert.ok(
      midReplay.length <= TERMINAL_REPLAY_MAX_CHARS,
      `replay exceeded 32k: ${midReplay.length}`,
    );
    assert.ok(
      !midReplay.startsWith("1m"),
      `replay cut inside ANSI sequence: ${JSON.stringify(midReplay.slice(0, 20))}`,
    );
    assert.ok(midReplay.endsWith("B".repeat(1000)));

    // Reattach with cursor 2 gets only frame cursor > 2
    const deltaAttach = registry.attach("cap", "att-delta", 2);
    assert.ok(deltaAttach.replayFrames.every((f) => f.cursor > 2));
    assert.equal(deltaAttach.result.replayFrom, 3);

    // Emit another 20,000 chars -> pushes total past 60,000 output cap
    fake.emitData("C".repeat(20_000));
    const afterCap = registry.get("cap")!;
    assert.equal(afterCap.outputChars, TERMINAL_OUTPUT_MAX_CHARS);
    assert.equal(afterCap.capped, true);

    const outputsBeforeExtra = emitted.filter(
      (e) => e.type === "output",
    ).length;
    fake.emitData("DROPPED_AFTER_CAP");
    const outputsAfterExtra = emitted.filter((e) => e.type === "output").length;
    assert.equal(outputsAfterExtra, outputsBeforeExtra);

    const snap = registry.snapshot("cap");
    assert.equal(snap.cursor, 4);
    const snapText = snap.retained.map((f) => f.data).join("");
    assert.ok(snapText.length <= TERMINAL_REPLAY_MAX_CHARS);
    assert.ok(!snapText.includes("DROPPED_AFTER_CAP"));
    assert.equal(snap.terminal.capped, true);
    assert.equal(snap.terminal.outputChars, TERMINAL_OUTPUT_MAX_CHARS);
  });

  test("enforces controller/observer roles, reattach role preservation, takeover, and detach promotion", async () => {
    const factory = createFakeTerminalFactory();
    const registry = new TerminalRegistry({
      openTerminal: factory.openTerminal,
    });
    registries.push(registry);

    const events: TerminalRegistryEvent[] = [];
    registry.onEvent((event) => events.push(event));

    await registry.create({ id: "own", sessionId: "s1", cwd: "/tmp" });
    const fake = factory.created[0]!;

    // First attachment becomes controller, second becomes observer
    const a1 = registry.attach("own", "a1", 0, "sub-1");
    assert.equal(a1.result.role, "controller");
    const a2 = registry.attach("own", "a2", 0, "sub-2");
    assert.equal(a2.result.role, "observer");

    // Reattaching same attachmentId preserves role
    assert.equal(
      registry.attach("own", "a1", 0, "sub-1").result.role,
      "controller",
    );
    assert.equal(
      registry.attach("own", "a2", 0, "sub-2").result.role,
      "observer",
    );

    // Observer cannot write or resize
    assert.throws(
      () => registry.write("own", "a2", "nope", undefined, undefined, "sub-2"),
      { message: "only the controller attachment may write to this terminal" },
    );
    assert.throws(() => registry.resize("own", "a2", 100, 30, "sub-2"), {
      message: "only the controller attachment may resize this terminal",
    });
    // Wrong subscriber using controller attachmentId is also rejected
    assert.throws(
      () => registry.write("own", "a1", "spoof", undefined, undefined, "sub-2"),
      { message: "only the controller attachment may write to this terminal" },
    );

    // Controller can write & resize
    registry.write("own", "a1", "ok", 80, 24, "sub-1");
    assert.deepEqual(fake.writes, ["ok"]);

    registry.resize("own", "a1", 120, 40, "sub-1");
    assert.deepEqual(fake.resizes, [{ cols: 120, rows: 40 }]);
    assert.equal(registry.get("own")?.cols, 120);
    assert.equal(registry.get("own")?.rows, 40);

    // Takeover on unknown attachment fails with exact error
    assert.throws(() => registry.takeover("own", "missing"), {
      message: "attachment not found",
    });

    // Takeover revokes a1 and promotes a2
    registry.takeover("own", "a2", "sub-2");
    assert.equal(registry.get("own")?.controllerId, "a2");
    assert.ok(
      events.some(
        (e) =>
          e.type === "controller_changed" &&
          e.id === "own" &&
          e.attachmentId === "a2",
      ),
    );

    // Old controller a1 can no longer write or resize
    assert.throws(() => registry.write("own", "a1", "stale"), {
      message: "only the controller attachment may write to this terminal",
    });
    assert.throws(() => registry.resize("own", "a1", 90, 30), {
      message: "only the controller attachment may resize this terminal",
    });

    // New controller a2 CAN write
    registry.write("own", "a2", "taken", 120, 40, "sub-2");
    assert.deepEqual(fake.writes, ["ok", "taken"]);

    // Detaching a2 promotes a1 back to controller and emits controller_changed
    registry.detach("own", "a2");
    assert.equal(registry.get("own")?.controllerId, "a1");
    assert.equal(
      events.filter((e) => e.type === "controller_changed").at(-1)
        ?.attachmentId,
      "a1",
    );

    // Detaching subscriber sub-1 detaches a1 without killing the shell
    registry.detachSubscriber("sub-1");
    assert.equal(registry.get("own")?.controllerId, null);
    assert.equal(registry.get("own")?.attachments.length, 0);
    assert.equal(registry.get("own")?.finished, false);
    assert.equal(fake.killed, false);
    assert.equal(
      events.filter((e) => e.type === "controller_changed").at(-1)
        ?.attachmentId,
      null,
    );
  });

  test("enforces 64 KiB input limit, canonical terminal size, and unknown terminal errors", async () => {
    const factory = createFakeTerminalFactory();
    const registry = new TerminalRegistry({
      openTerminal: factory.openTerminal,
    });
    registries.push(registry);

    await registry.create({
      id: "io",
      sessionId: "s1",
      cwd: "/tmp",
      cols: 100,
      rows: 30,
    });
    registry.attach("io", "c1", 0);

    // Canonical size mismatch rejected
    assert.throws(() => registry.write("io", "c1", "x", 80, 24), {
      message: "input size does not match the canonical terminal size",
    });
    assert.throws(() => registry.write("io", "c1", "x", 100, 24), {
      message: "input size does not match the canonical terminal size",
    });

    // Exact 64 KiB allowed, 64 KiB + 1 byte rejected
    registry.write("io", "c1", "a".repeat(TERMINAL_INPUT_MAX_BYTES), 100, 30);
    assert.throws(
      () =>
        registry.write(
          "io",
          "c1",
          "a".repeat(TERMINAL_INPUT_MAX_BYTES + 1),
          100,
          30,
        ),
      { message: "terminal input exceeds 64 KiB" },
    );

    // Unknown terminal errors
    assert.throws(() => registry.snapshot("nope"), {
      message: "unknown terminal session",
    });
    assert.throws(() => registry.attach("nope", "a1", 0), {
      message: "unknown terminal session",
    });
    assert.throws(() => registry.detach("nope", "a1"), {
      message: "unknown terminal session",
    });
    assert.throws(() => registry.takeover("nope", "a1"), {
      message: "unknown terminal session",
    });
    assert.throws(() => registry.write("nope", "a1", "hi"), {
      message: "unknown terminal session",
    });
    assert.throws(() => registry.resize("nope", "a1", 80, 24), {
      message: "unknown terminal session",
    });
    assert.throws(() => registry.terminate("nope"), {
      message: "unknown terminal session",
    });

    // Finished terminal reports exit on reattach and rejects writes
    const fake = factory.created[0]!;
    fake.emitData("bye\n");
    fake.emitExit(7);
    const late = registry.attach("io", "late", 0);
    assert.equal(late.result.role, "observer");
    assert.equal(late.result.finished, true);
    assert.equal(late.result.exitCode, 7);
    assert.equal(late.replayFrames.map((f) => f.data).join(""), "bye\n");
    assert.throws(() => registry.write("io", "late", "x"), {
      message: "unknown terminal session",
    });
  });

  test("LocalTerminalBackend scopes replay/live output to subscribers and detaches on subscriber close", async () => {
    const factory = createFakeTerminalFactory();
    const { feed, events, closeSubscriber } = createFakeEventFeed();
    const backend = new LocalTerminalBackend({
      events: feed,
      openTerminal: factory.openTerminal,
    });
    try {
      assert.equal(backend.persistent, false);
      await backend.create({ id: "loc1", sessionId: "sess-a", cwd: "/tmp" });
      const fake = factory.created[0]!;

      assert.ok(
        events.some(
          (e) =>
            e.delivery === "publish" &&
            e.type === "terminal.started" &&
            e.data.id === "loc1" &&
            e.sessionId === "sess-a",
        ),
      );

      fake.emitData("BEFORE");
      // Before any subscriber attaches, no terminal.output should be published or sent.
      assert.equal(
        events.filter((e) => e.type === "terminal.output").length,
        0,
      );

      // Attach sub-1 -> replay delivered ONLY to sub-1 via sendToSubscriber
      const res1 = await backend.attach("loc1", {
        subscriberId: "sub-1",
        attachmentId: "att-1",
        cursor: 0,
      });
      assert.equal(res1.role, "controller");

      const replayEvents = events.filter((e) => e.subscriberId === "sub-1");
      assert.deepEqual(
        replayEvents.map((e) => e.type),
        ["terminal.attached", "terminal.output", "terminal.replay_complete"],
      );
      assert.equal(
        events.some(
          (e) =>
            e.delivery === "publish" &&
            (e.type === "terminal.attached" ||
              e.type === "terminal.output" ||
              e.type === "terminal.replay_complete"),
        ),
        false,
      );

      // Live output reaches sub-1 only (and not an unattached sub-2), and never via publish
      const beforeLive = events.length;
      fake.emitData("LIVE");
      const liveEvents = events.slice(beforeLive);
      assert.equal(liveEvents.length, 1);
      assert.equal(liveEvents[0]!.delivery, "subscriber");
      assert.equal(liveEvents[0]!.subscriberId, "sub-1");
      assert.equal(liveEvents[0]!.type, "terminal.output");
      assert.equal(liveEvents[0]!.data.data, "LIVE");

      // Closing sub-1 detaches without killing the shell and broadcasts controller_changed(null)
      closeSubscriber("sub-1");
      assert.equal(fake.killed, false);
      assert.equal(backend.liveCount("sess-a"), 1);
      assert.ok(
        events.some(
          (e) =>
            e.delivery === "publish" &&
            e.type === "terminal.controller_changed" &&
            e.data.attachmentId === null,
        ),
      );

      // Further live output is not sent to closed sub-1
      const afterClose = events.length;
      fake.emitData("SILENT");
      assert.equal(
        events.slice(afterClose).filter((e) => e.type === "terminal.output")
          .length,
        0,
      );
    } finally {
      await backend.close();
    }
  });
});
