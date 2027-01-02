// Reason: spec — verify SSE EventFeed headers, server.connected handshake,
// heartbeats, session/type filtering, targeted subscriber delivery, close
// callbacks, and slow-subscriber backpressure eviction without impacting peers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { EventFeed } from "../../dist/server/event-feed.js";
import { applyCorsHeaders } from "../../dist/server/http-utils.js";

interface FakeSsePeer {
  req: IncomingMessage;
  res: ServerResponse;
  written: string[];
  headers: Record<string, unknown>;
  destroyed: boolean;
  ended: boolean;
  setBackpressure: (stalled: boolean) => void;
  drain: () => void;
  disconnect: () => void;
}

function createFakeSsePeer(): FakeSsePeer {
  const reqEmitter = new EventEmitter();
  const resEmitter = new EventEmitter();
  const written: string[] = [];
  let headers: Record<string, unknown> = {};
  let stalled = false;
  let destroyed = false;
  let ended = false;

  const req = Object.assign(reqEmitter, {
    destroyed: false,
    complete: false,
    aborted: false,
  }) as unknown as IncomingMessage;

  const res = Object.assign(resEmitter, {
    get destroyed() {
      return destroyed;
    },
    get writableEnded() {
      return ended;
    },
    writeHead(_status: number, hdrs?: Record<string, unknown>) {
      headers = { ...headers, ...(hdrs ?? {}) };
      return res;
    },
    flushHeaders() {},
    write(chunk: string) {
      if (destroyed || ended) throw new Error("write after end");
      written.push(String(chunk));
      return !stalled;
    },
    end() {
      if (ended) return res;
      ended = true;
      resEmitter.emit("finish");
      resEmitter.emit("close");
      return res;
    },
    destroy() {
      if (destroyed) return res;
      destroyed = true;
      resEmitter.emit("close");
      return res;
    },
  }) as unknown as ServerResponse;

  return {
    req,
    res,
    written,
    get headers() {
      return headers;
    },
    get destroyed() {
      return destroyed;
    },
    get ended() {
      return ended;
    },
    setBackpressure(next: boolean) {
      stalled = next;
    },
    drain() {
      stalled = false;
      resEmitter.emit("drain");
    },
    disconnect() {
      resEmitter.emit("close");
    },
  };
}

function parseFrames(
  raw: string,
): Array<{ raw: string; data?: Record<string, unknown> }> {
  return raw
    .split("\n\n")
    .filter((block) => block.length > 0)
    .map((block) => {
      if (block.startsWith("data: ")) {
        return { raw: block, data: JSON.parse(block.slice(6)) };
      }
      return { raw: block };
    });
}

test("EventFeed streams real HTTP SSE handshake, heartbeats, filtered events, and closes cleanly", async () => {
  const feed = new EventFeed({ heartbeatMs: 25, queueCapacity: 16 });
  const closedIds: string[] = [];
  const offClose = feed.onSubscriberClose((id) => closedIds.push(id));

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // Exercise Node >=16 req.resume() before attach: must not prematurely close SSE!
    req.resume();
    applyCorsHeaders(res, "http://localhost:5173");
    const sessionId = url.searchParams.get("sessionId") ?? undefined;
    const typesParam = url.searchParams.get("types");
    const types = typesParam
      ? typesParam.split(",").filter(Boolean)
      : undefined;
    const subscriberId = url.searchParams.get("subscriberId") ?? undefined;
    feed.attach(req, res, { sessionId, types, subscriberId });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const ac = new AbortController();
    const response = await fetch(
      `http://127.0.0.1:${port}/api/events?sessionId=s1&types=agent.event,notice&subscriberId=sub-1`,
      { signal: ac.signal },
    );

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(
      response.headers.get("cache-control"),
      "no-cache, no-transform",
    );
    assert.equal(response.headers.get("x-accel-buffering"), "no");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(
      response.headers.get("access-control-allow-origin"),
      "http://localhost:5173",
    );

    assert.equal(feed.subscriberCount(), 1);
    assert.equal(feed.subscriberCount("s1"), 1);
    assert.equal(feed.subscriberCount("s2"), 0);

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const readUntil = async (
      predicate: (text: string) => boolean,
      timeoutMs = 2000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(buffer)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`timed out waiting for SSE data; got:\n${buffer}`);
        }
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("read timeout")), remaining),
          ),
        ]);
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    };

    // Wait for initial server.connected frame.
    await readUntil((t) => t.includes('"server.connected"'));

    // Publish matching, non-matching session, non-matching type, global, and targeted events.
    const globalEv = feed.publish("notice", { message: "hello-global" });
    assert.equal("sessionId" in globalEv, false);

    feed.publish("agent.event", { step: 1 }, "s1");
    feed.publish("agent.event", { step: 2 }, "s2"); // filtered out by sessionId
    feed.publish("turn.started", { turnId: "t1" }, "s1"); // filtered out by types

    // sendToSubscriber bypasses types filter for targeted terminal replay.
    assert.equal(
      feed.sendToSubscriber("sub-1", "terminal.output", { data: "ok" }, "s1"),
      true,
    );
    assert.equal(
      feed.sendToSubscriber("missing-sub", "terminal.output", { data: "no" }),
      false,
    );

    // Wait for targeted event + at least one heartbeat frame.
    await readUntil(
      (t) => t.includes('"terminal.output"') && t.includes(": heartbeat\n\n"),
    );

    const frames = parseFrames(buffer);
    const dataEvents = frames
      .map((f) => f.data)
      .filter((d): d is Record<string, unknown> => d !== undefined);
    const typesSeen = dataEvents.map((e) => e.type);

    assert.deepEqual(typesSeen, [
      "server.connected",
      "notice",
      "agent.event",
      "terminal.output",
    ]);
    assert.deepEqual(dataEvents[0]!.data, { subscriberId: "sub-1" });
    assert.equal("sessionId" in dataEvents[1]!, false);
    assert.equal(dataEvents[2]!.sessionId, "s1");

    // Disconnect client and wait for close callback.
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const offWait = feed.onSubscriberClose((id) => {
      if (id === "sub-1") resolveClosed();
    });
    try {
      ac.abort();
      await reader.cancel().catch(() => {});
      await closedPromise;
    } finally {
      offWait();
    }

    assert.equal(feed.subscriberCount(), 0);
    assert.deepEqual(closedIds, ["sub-1"]);

    // Unsubscribing prevents further notifications.
    offClose();
  } finally {
    feed.closeAll();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("EventFeed counts subscribers ignoring types filter and drains queued backpressure", () => {
  const feed = new EventFeed({ heartbeatMs: 0, queueCapacity: 3 });
  const peer = createFakeSsePeer();
  const globalPeer = createFakeSsePeer();

  const id1 = feed.attach(peer.req, peer.res, {
    sessionId: "s1",
    types: ["terminal.output"],
  });
  const id2 = feed.attach(globalPeer.req, globalPeer.res, {});

  assert.match(id1, /^[0-9a-f-]{36}$/i);
  assert.notEqual(id1, id2);
  assert.equal(feed.subscriberCount(), 2);
  assert.equal(feed.subscriberCount("s1"), 2);
  assert.equal(feed.subscriberCount("s2"), 1);

  // Induce backpressure on peer: first write returns false, next 3 queue cleanly.
  peer.setBackpressure(true);
  feed.publish("terminal.output", { seq: 1 }, "s1");
  feed.publish("terminal.output", { seq: 2 }, "s1");
  feed.publish("terminal.output", { seq: 3 }, "s1");
  feed.publish("terminal.output", { seq: 4 }, "s1");

  // Still alive because queue holds 3 frames (seq 2, 3, 4) === queueCapacity.
  assert.equal(peer.destroyed, false);
  assert.equal(feed.subscriberCount("s1"), 2);
  // Only connected + seq 1 written so far.
  assert.equal(peer.written.length, 2);

  // Draining flushes all 3 queued frames in exact FIFO order.
  peer.drain();
  assert.equal(peer.written.length, 5);
  const seqs = peer.written
    .slice(1)
    .map((f) => (JSON.parse(f.slice(6)).data as { seq: number }).seq);
  assert.deepEqual(seqs, [1, 2, 3, 4]);

  feed.closeAll();
  assert.equal(peer.ended, true);
  assert.equal(globalPeer.ended, true);
  assert.equal(feed.subscriberCount(), 0);
});

test("EventFeed evicts slow subscriber on queue overflow without affecting healthy peers", () => {
  const feed = new EventFeed({ heartbeatMs: 0, queueCapacity: 2 });
  const slow = createFakeSsePeer();
  const fast = createFakeSsePeer();
  const closed: string[] = [];
  feed.onSubscriberClose((id) => closed.push(id));

  feed.attach(slow.req, slow.res, { subscriberId: "slow-sub" });
  feed.attach(fast.req, fast.res, { subscriberId: "fast-sub" });

  // First frame triggers backpressure (draining=true, queue size=0).
  slow.setBackpressure(true);
  feed.publish("notice", { n: 1 });
  // Next two frames fill queue to capacity (2).
  feed.publish("notice", { n: 2 });
  feed.publish("notice", { n: 3 });
  assert.equal(slow.destroyed, false);
  assert.equal(feed.subscriberCount(), 2);

  // Fourth frame overflows queueCapacity -> slow subscriber is evicted immediately.
  feed.publish("notice", { n: 4 });
  assert.equal(slow.destroyed, true);
  assert.equal(feed.subscriberCount(), 1);
  assert.deepEqual(closed, ["slow-sub"]);

  // Healthy peer received all 4 events plus a 5th published after eviction.
  feed.publish("notice", { n: 5 });
  assert.equal(fast.destroyed, false);
  const fastSeqs = fast.written
    .slice(1)
    .map((f) => (JSON.parse(f.slice(6)).data as { n: number }).n);
  assert.deepEqual(fastSeqs, [1, 2, 3, 4, 5]);

  feed.closeAll();
  assert.deepEqual(closed, ["slow-sub", "fast-sub"]);
});
