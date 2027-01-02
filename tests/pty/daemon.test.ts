import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  connectOrSpawnPtyDaemon,
  PtyDaemonClient,
  readPtyRegistration,
  type PtyAttachStreamEvent,
} from "../../dist/pty/client.js";
import { FrameDecoder, writeFrame } from "../../dist/pty/codec.js";
import { runPtyDaemon, type PtyDaemonHandle } from "../../dist/pty/daemon.js";
import type { EventFeedLike } from "../../dist/server/interfaces.js";
import { DaemonTerminalBackend } from "../../dist/server/terminals.js";
import { PTY_PROTOCOL_VERSION } from "../../dist/service/protocol.js";
import type {
  TerminalProcess,
  TerminalProcessOptions,
} from "../../dist/web/terminal-process.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface RecordedFeedEvent {
  delivery: "publish" | "subscriber";
  subscriberId?: string;
  type: string;
  data: any;
  sessionId?: string;
}

function createFakeEventFeed() {
  const events: RecordedFeedEvent[] = [];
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

function createMockOpenTerminal() {
  const instances: Array<{
    writes: string[];
    resizes: Array<{ cols: number; rows: number }>;
    emitData: (data: string) => void;
    emitExit: (code: number) => void;
    killed: boolean;
  }> = [];
  let pidCounter = 50_000;

  const openTerminal = async (
    _shell: string,
    _opts: TerminalProcessOptions,
  ): Promise<TerminalProcess> => {
    const pid = pidCounter++;
    const dataListeners = new Set<(d: string) => void>();
    const exitListeners = new Set<(c: number) => void>();
    const item = {
      writes: [] as string[],
      resizes: [] as Array<{ cols: number; rows: number }>,
      killed: false,
      emitData(data: string) {
        for (const fn of [...dataListeners]) fn(data);
      },
      emitExit(code: number) {
        for (const fn of [...exitListeners]) fn(code);
      },
    };
    instances.push(item);
    return {
      pid,
      onData(fn) {
        dataListeners.add(fn);
      },
      onExit(fn) {
        exitListeners.add(fn);
      },
      write(data) {
        item.writes.push(data);
      },
      resize(cols, rows) {
        item.resizes.push({ cols, rows });
      },
      kill() {
        item.killed = true;
        item.emitExit(-1);
      },
    };
  };

  return { openTerminal, instances };
}

describe("PTY daemon, handoff, client, and DaemonTerminalBackend", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "PI_CODING_AGENT_DIR",
    "ATOM_LITE_TELEMETRY",
  ] as const;

  let suiteRoot = "";
  let caseCounter = 0;
  const daemonsToClose: PtyDaemonHandle[] = [];
  const clientsToClose: PtyDaemonClient[] = [];
  const pidsToKill: number[] = [];

  before(() => {
    for (const key of envKeys) savedEnv[key] = process.env[key];
    suiteRoot = mkdtempSync(join(tmpdir(), "atom-pty-daemon-suite-"));
    process.env.HOME = join(suiteRoot, "home");
    process.env.XDG_CONFIG_HOME = join(suiteRoot, "config");
    process.env.XDG_STATE_HOME = join(suiteRoot, "state");
    process.env.PI_CODING_AGENT_DIR = join(suiteRoot, "pi-agent");
    process.env.ATOM_LITE_TELEMETRY = "0";
  });

  afterEach(async () => {
    while (clientsToClose.length > 0) {
      clientsToClose.pop()?.closeOwnerConnection();
    }
    while (daemonsToClose.length > 0) {
      const handle = daemonsToClose.pop()!;
      await handle.close().catch(() => {});
    }
    while (pidsToKill.length > 0) {
      const pid = pidsToKill.pop()!;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  });

  after(() => {
    for (const key of envKeys) {
      const val = savedEnv[key];
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    if (suiteRoot) {
      rmSync(suiteRoot, { recursive: true, force: true });
    }
  });

  function nextStateDir(): string {
    const dir = join(suiteRoot, `case-${++caseCounter}`);
    return dir;
  }

  test("rejects missing or invalid auth tokens and closes socket", async () => {
    const stateDir = nextStateDir();
    const daemon = await runPtyDaemon({ stateDir, ownerClaimMs: 5_000 });
    daemonsToClose.push(daemon);

    // Registration exists with strict Unix permissions (0600 file, 0700 dir).
    const reg = readPtyRegistration(daemon.registrationPath);
    assert.ok(reg);
    assert.equal(reg.instanceId, daemon.instanceId);
    assert.equal(reg.protocol, PTY_PROTOCOL_VERSION);
    if (process.platform !== "win32") {
      assert.equal(statSync(daemon.registrationPath).mode & 0o777, 0o600);
    }

    // Wrong token
    const badResult = await new Promise<{ response: any; closed: boolean }>(
      (resolve, reject) => {
        const socket = createConnection(daemon.socketPath);
        const decoder = new FrameDecoder();
        let response: any = null;
        socket.once("error", reject);
        socket.on("data", (chunk: Buffer) => {
          const frames = decoder.push(chunk);
          if (frames.length > 0) response = frames[0];
        });
        socket.on("close", () => resolve({ response, closed: true }));
        socket.once("connect", () => {
          void writeFrame(socket, {
            token: "wrong-secret-token",
            request: { op: "ping" },
          });
        });
      },
    );
    assert.deepEqual(badResult.response, {
      type: "error",
      code: "unauthorized",
      message: "unauthorized",
    });
    assert.equal(badResult.closed, true);

    // Missing token
    const missingTokenResult = await new Promise<{ response: any }>(
      (resolve, reject) => {
        const socket = createConnection(daemon.socketPath);
        const decoder = new FrameDecoder();
        let response: any = null;
        socket.once("error", reject);
        socket.on("data", (chunk: Buffer) => {
          const frames = decoder.push(chunk);
          if (frames.length > 0) response = frames[0];
        });
        socket.on("close", () => resolve({ response }));
        socket.once("connect", () => {
          void writeFrame(socket, { request: { op: "ping" } });
        });
      },
    );
    assert.equal(missingTokenResult.response.code, "unauthorized");
    assert.equal(missingTokenResult.response.message, "unauthorized");

    // Valid token ping succeeds
    const client = new PtyDaemonClient(daemon.registration);
    const pong = await client.ping();
    assert.equal(pong.instanceId, daemon.instanceId);
    assert.equal(pong.protocol, PTY_PROTOCOL_VERSION);
  });

  test("shuts down automatically when unclaimed within ownerClaimMs", async () => {
    const stateDir = nextStateDir();
    const daemon = await runPtyDaemon({ stateDir, ownerClaimMs: 120 });
    daemonsToClose.push(daemon);

    assert.equal(existsSync(daemon.registrationPath), true);
    await daemon.closed;
    assert.equal(existsSync(daemon.registrationPath), false);
  });

  test("owner disconnect without handoff kills real child shell and shuts down daemon", async () => {
    const stateDir = nextStateDir();
    const daemon = await runPtyDaemon({ stateDir, ownerClaimMs: 5_000 });
    daemonsToClose.push(daemon);

    const owner = new PtyDaemonClient(daemon.registration);
    clientsToClose.push(owner);
    await owner.own();

    const term = await owner.create({
      id: "kill-on-drop",
      sessionId: "s1",
      cwd: suiteRoot,
      cols: 80,
      rows: 24,
    });
    assert.ok(term.pid && term.pid > 0);
    pidsToKill.push(term.pid);
    assert.equal(isPidAlive(term.pid), true);

    // Drop owner connection WITHOUT calling prepare_handoff
    owner.closeOwnerConnection();

    await daemon.closed;
    await waitUntil(
      () => !isPidAlive(term.pid!),
      "child shell process to terminate on owner disconnect",
    );
    assert.equal(existsSync(daemon.registrationPath), false);
  });

  test("prepare_handoff + successor own keeps real shell alive, ticket is single-use, repeated prepare_handoff returns same ticket", async () => {
    const stateDir = nextStateDir();
    const daemon = await runPtyDaemon({
      stateDir,
      ownerClaimMs: 5_000,
      handoffTtlMs: 10_000,
    });
    daemonsToClose.push(daemon);

    const owner1 = new PtyDaemonClient(daemon.registration);
    clientsToClose.push(owner1);
    await owner1.own();

    const term = await owner1.create({
      id: "survive-1",
      sessionId: "s1",
      cwd: suiteRoot,
      cols: 80,
      rows: 24,
    });
    assert.ok(term.pid && term.pid > 0);
    pidsToKill.push(term.pid);

    const seenBefore: PtyAttachStreamEvent[] = [];
    const stream1 = await owner1.attach("survive-1", "att-1", 0, (ev) =>
      seenBefore.push(ev),
    );
    await owner1.write("survive-1", "printf 'BEFORE_HANDOFF\\n'\r");
    await waitUntil(
      () =>
        seenBefore.some(
          (ev) => ev.type === "output" && ev.data.includes("BEFORE_HANDOFF"),
        ),
      "output before handoff",
    );
    stream1.close();

    // Repeated prepare_handoff returns the exact same ticket & expiresAt.
    const handoffA = await owner1.prepareHandoff();
    const handoffB = await owner1.prepareHandoff();
    assert.equal(handoffA.ticket, handoffB.ticket);
    assert.equal(handoffA.expiresAt, handoffB.expiresAt);
    assert.equal(handoffA.instanceId, daemon.instanceId);

    // Owner 1 disconnects while handoff is active -> shell & daemon stay alive!
    owner1.closeOwnerConnection();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(isPidAlive(term.pid), true);

    // Successor claims ownership with ticket.
    const owner2 = new PtyDaemonClient(daemon.registration);
    clientsToClose.push(owner2);
    await owner2.own({
      instanceId: handoffA.instanceId,
      ticket: handoffA.ticket,
    });
    assert.equal(isPidAlive(term.pid), true);

    // Ticket is single-use: second claim with same ticket fails!
    const owner3 = new PtyDaemonClient(daemon.registration);
    clientsToClose.push(owner3);
    await assert.rejects(
      () =>
        owner3.own({
          instanceId: handoffA.instanceId,
          ticket: handoffA.ticket,
        }),
      /invalid or expired handoff ticket/,
    );

    // Reattach via successor receives retained BEFORE_HANDOFF and live AFTER_HANDOFF.
    const seenAfter: PtyAttachStreamEvent[] = [];
    const stream2 = await owner2.attach("survive-1", "att-2", 0, (ev) =>
      seenAfter.push(ev),
    );
    assert.equal(stream2.result.role, "controller");
    const replayText = stream2.replayFrames.map((f) => f.data).join("");
    assert.ok(replayText.includes("BEFORE_HANDOFF"));

    await owner2.write("survive-1", "printf 'AFTER_HANDOFF\\n'\r");
    await waitUntil(
      () =>
        seenAfter.some(
          (ev) => ev.type === "output" && ev.data.includes("AFTER_HANDOFF"),
        ),
      "output after handoff",
    );
    stream2.close();

    // Clean shutdown kills the surviving shell.
    await owner2.shutdown();
    await daemon.closed;
    await waitUntil(() => !isPidAlive(term.pid!), "shell killed on shutdown");
  });

  test("superseded owner is rejected while fresh authenticated connection can still shutdown", async () => {
    const stateDir = nextStateDir();
    const mock = createMockOpenTerminal();
    const daemon = await runPtyDaemon({
      stateDir,
      ownerClaimMs: 5_000,
      handoffTtlMs: 10_000,
      openTerminal: mock.openTerminal,
    });
    daemonsToClose.push(daemon);

    const owner1 = new PtyDaemonClient(daemon.registration);
    const owner2 = new PtyDaemonClient(daemon.registration);
    const fresh = new PtyDaemonClient(daemon.registration);
    clientsToClose.push(owner1, owner2, fresh);

    await owner1.own();
    await owner1.create({ id: "t1", sessionId: "s1", cwd: suiteRoot });

    const handoff = await owner1.prepareHandoff();

    // Successor claims BEFORE owner1 disconnects -> owner1 becomes superseded.
    await owner2.own({
      instanceId: handoff.instanceId,
      ticket: handoff.ticket,
    });

    // Superseded owner's prepare_handoff and shutdown are both rejected.
    await assert.rejects(() => owner1.prepareHandoff(), {
      message: "owner superseded",
    });
    await assert.rejects(() => owner1.shutdown(), {
      message: "owner superseded",
    });

    // Closing the superseded owner socket is ignored; daemon and terminal stay alive!
    owner1.closeOwnerConnection();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const list = await owner2.list();
    assert.equal(list.length, 1);
    assert.equal(list[0]!.finished, false);

    // Even during a new handoff window, a fresh authenticated connection can shutdown!
    await owner2.prepareHandoff();
    owner2.closeOwnerConnection();
    await new Promise((resolve) => setTimeout(resolve, 40));

    await fresh.shutdown();
    await daemon.closed;
    assert.equal(mock.instances[0]!.killed, true);
  });

  test("handoff expiry shuts down unowned daemon, but keeps daemon alive if owner is still connected", async () => {
    // Case A: owner disconnects during handoff -> expiry shuts down daemon
    const stateDirA = nextStateDir();
    const daemonA = await runPtyDaemon({
      stateDir: stateDirA,
      ownerClaimMs: 5_000,
      handoffTtlMs: 120,
      openTerminal: createMockOpenTerminal().openTerminal,
    });
    daemonsToClose.push(daemonA);

    const ownerA = new PtyDaemonClient(daemonA.registration);
    clientsToClose.push(ownerA);
    await ownerA.own();
    await ownerA.prepareHandoff();
    ownerA.closeOwnerConnection();
    await daemonA.closed;
    assert.equal(existsSync(daemonA.registrationPath), false);

    // Case B: owner stays connected -> expiry cancels handoff and keeps daemon running
    const stateDirB = nextStateDir();
    const daemonB = await runPtyDaemon({
      stateDir: stateDirB,
      ownerClaimMs: 5_000,
      handoffTtlMs: 100,
      openTerminal: createMockOpenTerminal().openTerminal,
    });
    daemonsToClose.push(daemonB);

    const ownerB = new PtyDaemonClient(daemonB.registration);
    const otherB = new PtyDaemonClient(daemonB.registration);
    clientsToClose.push(ownerB, otherB);
    await ownerB.own();
    const firstHandoff = await ownerB.prepareHandoff();

    await new Promise((resolve) => setTimeout(resolve, 180));
    // Daemon is still alive
    const pong = await ownerB.ping();
    assert.equal(pong.instanceId, daemonB.instanceId);

    // Expired ticket is rejected
    await assert.rejects(
      () =>
        otherB.own({
          instanceId: firstHandoff.instanceId,
          ticket: firstHandoff.ticket,
        }),
      /invalid or expired handoff ticket/,
    );

    // Fresh prepareHandoff generates a new ticket
    const secondHandoff = await ownerB.prepareHandoff();
    assert.notEqual(secondHandoff.ticket, firstHandoff.ticket);
  });

  test("treats protocol mismatch as a failed claim in readPtyRegistration and connectOrSpawnPtyDaemon", async () => {
    const stateDir = nextStateDir();
    const daemon = await runPtyDaemon({
      stateDir,
      ownerClaimMs: 5_000,
      protocolVersion: PTY_PROTOCOL_VERSION + 99,
      openTerminal: createMockOpenTerminal().openTerminal,
    });
    daemonsToClose.push(daemon);

    // readPtyRegistration rejects mismatched protocol
    assert.equal(readPtyRegistration(daemon.registrationPath), null);

    // Handoff claim against mismatched protocol fails and returns null (with allowSpawn: false)
    const claimed = await connectOrSpawnPtyDaemon({
      registrationPath: daemon.registrationPath,
      handoff: {
        instanceId: daemon.instanceId,
        ticket: "any-ticket",
        expiresAt: Date.now() + 60_000,
      },
      allowSpawn: false,
    });
    assert.equal(claimed, null);

    // Spawning a daemon with a mismatched protocol also returns null
    const spawnStateDir = nextStateDir();
    const spawnRegPath = join(spawnStateDir, "pty", "service.json");
    const daemonModuleUrl = pathToFileURL(
      join(process.cwd(), "dist", "pty", "daemon.js"),
    ).href;
    const mismatchScript = `
      import { runPtyDaemon } from ${JSON.stringify(daemonModuleUrl)};
      const d = await runPtyDaemon({
        stateDir: ${JSON.stringify(spawnStateDir)},
        ownerClaimMs: 400,
        protocolVersion: ${PTY_PROTOCOL_VERSION + 5},
      });
      await d.closed;
    `;
    const spawned = await connectOrSpawnPtyDaemon({
      registrationPath: spawnRegPath,
      command: [process.execPath, "--input-type=module", "-e", mismatchScript],
      timeoutMs: 2_000,
    });
    assert.equal(spawned, null);
  });

  test("connectOrSpawnPtyDaemon spawns a detached daemon and hands off across clients", async () => {
    const stateDir = nextStateDir();
    const regPath = join(stateDir, "pty", "service.json");
    const daemonModuleUrl = pathToFileURL(
      join(process.cwd(), "dist", "pty", "daemon.js"),
    ).href;
    const script = `
      import { runPtyDaemon } from ${JSON.stringify(daemonModuleUrl)};
      const d = await runPtyDaemon({
        stateDir: ${JSON.stringify(stateDir)},
        ownerClaimMs: 5000,
        handoffTtlMs: 10000,
      });
      await d.closed;
    `;

    const client1 = await connectOrSpawnPtyDaemon({
      registrationPath: regPath,
      command: [process.execPath, "--input-type=module", "-e", script],
      timeoutMs: 5_000,
    });
    assert.ok(client1, "expected spawned pty daemon client");
    clientsToClose.push(client1);
    pidsToKill.push(client1.registration.pid);

    const created = await client1.create({
      id: "detached-1",
      sessionId: "s-det",
      cwd: suiteRoot,
    });
    assert.ok(created.pid);
    pidsToKill.push(created.pid);

    const handoff = await client1.prepareHandoff();
    client1.closeOwnerConnection();

    const client2 = await connectOrSpawnPtyDaemon({
      registrationPath: regPath,
      handoff,
      allowSpawn: false,
      timeoutMs: 3_000,
    });
    assert.ok(client2, "expected handoff claim to succeed");
    clientsToClose.push(client2);

    const found = await client2.get("detached-1");
    assert.ok(found);
    assert.equal(found.finished, false);
    assert.equal(isPidAlive(created.pid), true);

    await client2.shutdown();
    await waitUntil(
      () => !isPidAlive(client2.registration.pid),
      "detached pty daemon process to exit after shutdown",
    );
  });

  test("DaemonTerminalBackend forwards streams cleanly, preserves daemon on handoff, and falls back to LocalTerminalBackend on unexpected disconnect", async () => {
    const stateDir = nextStateDir();
    const daemonMock = createMockOpenTerminal();
    const localMock = createMockOpenTerminal();
    const daemon = await runPtyDaemon({
      stateDir,
      ownerClaimMs: 5_000,
      handoffTtlMs: 10_000,
      openTerminal: daemonMock.openTerminal,
    });
    daemonsToClose.push(daemon);

    const client = new PtyDaemonClient(daemon.registration);
    clientsToClose.push(client);
    await client.own();

    const { feed, events, closeSubscriber } = createFakeEventFeed();
    let fallbackCount = 0;
    const backend = new DaemonTerminalBackend({
      events: feed,
      client,
      openTerminal: localMock.openTerminal,
      onFallback: () => {
        fallbackCount += 1;
      },
    });

    assert.equal(backend.persistent, true);

    await backend.create({ id: "d1", sessionId: "sess-1", cwd: suiteRoot });
    assert.equal(backend.liveCount("sess-1"), 1);

    // Attach two subscribers (controller + observer)
    const a1 = await backend.attach("d1", {
      subscriberId: "sub-1",
      attachmentId: "att-1",
      cursor: 0,
    });
    const a2 = await backend.attach("d1", {
      subscriberId: "sub-2",
      attachmentId: "att-2",
      cursor: 0,
    });
    assert.equal(a1.role, "controller");
    assert.equal(a2.role, "observer");

    // Observer write/resize rejected
    await assert.rejects(
      () =>
        backend.write("d1", {
          subscriberId: "sub-2",
          attachmentId: "att-2",
          data: "nope",
        }),
      { message: "only the controller attachment may write to this terminal" },
    );
    await assert.rejects(
      () =>
        backend.resize("d1", {
          subscriberId: "sub-2",
          attachmentId: "att-2",
          cols: 100,
          rows: 30,
        }),
      { message: "only the controller attachment may resize this terminal" },
    );

    // Controller resize broadcasts terminal.resized ONCE (deduplicated across 2 streams)
    const beforeResize = events.length;
    await backend.resize("d1", {
      subscriberId: "sub-1",
      attachmentId: "att-1",
      cols: 110,
      rows: 35,
    });
    await waitUntil(
      () =>
        events
          .slice(beforeResize)
          .some((e) => e.type === "terminal.resized" && e.data.cols === 110),
      "terminal.resized event",
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    const resizeEvents = events
      .slice(beforeResize)
      .filter((e) => e.type === "terminal.resized");
    assert.equal(resizeEvents.length, 1);
    assert.equal(resizeEvents[0]!.delivery, "publish");

    // Live output reaches BOTH sub-1 and sub-2 via sendToSubscriber (never publish)
    const beforeOutput = events.length;
    daemonMock.instances[0]!.emitData("HELLO_DAEMON");
    await waitUntil(
      () =>
        events
          .slice(beforeOutput)
          .filter(
            (e) =>
              e.delivery === "subscriber" &&
              e.type === "terminal.output" &&
              e.data.data === "HELLO_DAEMON",
          ).length === 2,
      "both subscribers to receive daemon output",
    );
    assert.equal(
      events
        .slice(beforeOutput)
        .some((e) => e.delivery === "publish" && e.type === "terminal.output"),
      false,
    );

    // Closing sub-1 detaches att-1 and promotes att-2 without killing d1
    const beforePromo = events.length;
    closeSubscriber("sub-1");
    await waitUntil(
      () =>
        events
          .slice(beforePromo)
          .some(
            (e) =>
              e.delivery === "publish" &&
              e.type === "terminal.controller_changed" &&
              e.data.attachmentId === "att-2",
          ),
      "att-2 promotion on sub-1 close",
    );
    assert.equal(daemonMock.instances[0]!.killed, false);

    // prepareHandoff() + close() keeps daemon alive!
    const handoff = await backend.prepareHandoff();
    assert.ok(handoff);
    await backend.close();
    assert.equal(fallbackCount, 0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const pingStillAlive = await new PtyDaemonClient(
      daemon.registration,
    ).ping();
    assert.equal(pingStillAlive.instanceId, daemon.instanceId);

    // Now test unexpected daemon drop -> automatic fallback to LocalTerminalBackend!
    const client2 = new PtyDaemonClient(daemon.registration);
    clientsToClose.push(client2);
    await client2.own({
      instanceId: handoff.instanceId,
      ticket: handoff.ticket,
    });

    const fallbackFeed = createFakeEventFeed();
    let fellBack = false;
    const backend2 = new DaemonTerminalBackend({
      events: fallbackFeed.feed,
      client: client2,
      openTerminal: localMock.openTerminal,
      onFallback: () => {
        fellBack = true;
      },
    });
    assert.equal(backend2.persistent, true);

    // Unexpectedly terminate the PTY daemon while backend2 is active
    await daemon.close();

    await waitUntil(() => fellBack, "DaemonTerminalBackend fallback callback");
    assert.equal(backend2.persistent, false);

    // New operations transparently use internal LocalTerminalBackend!
    const localTerm = await backend2.create({
      id: "fallback-1",
      sessionId: "sess-fb",
      cwd: suiteRoot,
    });
    assert.equal(localTerm.id, "fallback-1");
    assert.equal(backend2.liveCount("sess-fb"), 1);

    const fbAttach = await backend2.attach("fallback-1", {
      subscriberId: "sub-fb",
      attachmentId: "att-fb",
      cursor: 0,
    });
    assert.equal(fbAttach.role, "controller");
    await backend2.write("fallback-1", {
      subscriberId: "sub-fb",
      attachmentId: "att-fb",
      data: "local-input",
    });
    assert.deepEqual(localMock.instances[0]!.writes, ["local-input"]);

    localMock.instances[0]!.emitData("LOCAL_OUT");
    assert.ok(
      fallbackFeed.events.some(
        (e) =>
          e.delivery === "subscriber" &&
          e.subscriberId === "sub-fb" &&
          e.type === "terminal.output" &&
          e.data.data === "LOCAL_OUT",
      ),
    );

    assert.equal(await backend2.prepareHandoff(), null);
    await backend2.close();
  });

  test("streams natural shell exit code and replays finished state on late attach", async () => {
    const stateDir = nextStateDir();
    const daemon = await runPtyDaemon({ stateDir, ownerClaimMs: 5_000 });
    daemonsToClose.push(daemon);

    const owner = new PtyDaemonClient(daemon.registration);
    clientsToClose.push(owner);
    await owner.own();

    const term = await owner.create({
      id: "exit-code-7",
      sessionId: "s-exit",
      cwd: suiteRoot,
      cols: 80,
      rows: 24,
    });
    if (term.pid) pidsToKill.push(term.pid);

    const liveEvents: PtyAttachStreamEvent[] = [];
    const stream = await owner.attach("exit-code-7", "att-live", 0, (ev) =>
      liveEvents.push(ev),
    );
    await owner.write("exit-code-7", "printf 'EXITING\\n'; exit 7\r");

    await waitUntil(
      () => liveEvents.some((ev) => ev.type === "exited"),
      "natural shell exit event",
    );
    const exitEvent = liveEvents.find((ev) => ev.type === "exited");
    assert.ok(exitEvent && exitEvent.type === "exited");
    assert.equal(exitEvent.code, 7);
    stream.close();

    // Late attach reports finished=true, exitCode=7, role=observer, and emits exited
    const lateEvents: PtyAttachStreamEvent[] = [];
    const late = await owner.attach("exit-code-7", "att-late", 0, (ev) =>
      lateEvents.push(ev),
    );
    assert.equal(late.result.role, "observer");
    assert.equal(late.result.finished, true);
    assert.equal(late.result.exitCode, 7);
    assert.ok(
      late.replayFrames
        .map((f) => f.data)
        .join("")
        .includes("EXITING"),
    );
    await waitUntil(
      () => lateEvents.some((ev) => ev.type === "exited" && ev.code === 7),
      "late attach exited event",
    );
    late.close();
  });

  test("DaemonTerminalBackend handles takeover and clears controller when last subscriber disconnects", async () => {
    const stateDir = nextStateDir();
    const daemonMock = createMockOpenTerminal();
    const daemon = await runPtyDaemon({
      stateDir,
      ownerClaimMs: 5_000,
      openTerminal: daemonMock.openTerminal,
    });
    daemonsToClose.push(daemon);

    const client = new PtyDaemonClient(daemon.registration);
    clientsToClose.push(client);
    await client.own();

    const { feed, events, closeSubscriber } = createFakeEventFeed();
    const backend = new DaemonTerminalBackend({
      events: feed,
      client,
      openTerminal: daemonMock.openTerminal,
    });

    try {
      await backend.create({ id: "tk1", sessionId: "s-tk", cwd: suiteRoot });
      await backend.attach("tk1", {
        subscriberId: "sub-a",
        attachmentId: "att-a",
        cursor: 0,
      });
      await backend.attach("tk1", {
        subscriberId: "sub-b",
        attachmentId: "att-b",
        cursor: 0,
      });

      const beforeTakeover = events.length;
      await backend.takeover("tk1", {
        subscriberId: "sub-b",
        attachmentId: "att-b",
      });
      await waitUntil(
        () =>
          events
            .slice(beforeTakeover)
            .some(
              (e) =>
                e.delivery === "publish" &&
                e.type === "terminal.controller_changed" &&
                e.data.attachmentId === "att-b",
            ),
        "controller_changed after takeover",
      );

      // Old controller att-a is now rejected; new controller att-b succeeds
      await assert.rejects(
        () =>
          backend.write("tk1", {
            subscriberId: "sub-a",
            attachmentId: "att-a",
            data: "stale",
          }),
        {
          message: "only the controller attachment may write to this terminal",
        },
      );
      await backend.write("tk1", {
        subscriberId: "sub-b",
        attachmentId: "att-b",
        data: "active",
      });
      assert.deepEqual(daemonMock.instances[0]!.writes, ["active"]);

      // Close sub-a (observer) then sub-b (last remaining controller)
      closeSubscriber("sub-a");
      await new Promise((resolve) => setTimeout(resolve, 40));

      const beforeLastClose = events.length;
      closeSubscriber("sub-b");
      await waitUntil(
        () =>
          events
            .slice(beforeLastClose)
            .some(
              (e) =>
                e.delivery === "publish" &&
                e.type === "terminal.controller_changed" &&
                e.data.attachmentId === null,
            ),
        "controller_changed(null) when last subscriber closes",
      );
      assert.equal(daemonMock.instances[0]!.killed, false);
    } finally {
      await backend.close();
    }
  });
});
