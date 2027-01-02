import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  EVENT_HEARTBEAT_MS,
  EVENT_QUEUE_CAPACITY,
} from "../service/protocol.js";
import type { EventFeedLike } from "./interfaces.js";
import type { DaemonEvent } from "./protocol.js";

export interface EventFeedOptions {
  heartbeatMs?: number;
  queueCapacity?: number;
}

interface Subscriber {
  readonly subscriberId: string;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly sessionId?: string;
  readonly types?: Set<string>;
  readonly queue: string[];
  queueHead: number;
  draining: boolean;
  closed: boolean;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  readonly onDrain: () => void;
  readonly onClose: () => void;
  readonly onReqClose: () => void;
}

const HEARTBEAT_FRAME = ": heartbeat\n\n";

function buildEvent<T>(
  type: string,
  data: T,
  sessionId?: string,
): DaemonEvent<T> {
  return {
    id: randomUUID(),
    type,
    ...(sessionId !== undefined ? { sessionId } : {}),
    data,
    timestamp: new Date().toISOString(),
  };
}

function encodeFrame(event: DaemonEvent<unknown>): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/**
 * Multiplexed Server-Sent Events (SSE) broadcaster with per-subscriber
 * session/type filtering, heartbeat keep-alives, and bounded backpressure
 * queues that evict stalled subscribers without slowing healthy ones.
 */
export class EventFeed implements EventFeedLike {
  private readonly heartbeatMs: number;
  private readonly queueCapacity: number;
  private readonly subscribers = new Set<Subscriber>();
  private readonly closeListeners = new Set<(subscriberId: string) => void>();

  constructor(options: EventFeedOptions = {}) {
    this.heartbeatMs = options.heartbeatMs ?? EVENT_HEARTBEAT_MS;
    this.queueCapacity = options.queueCapacity ?? EVENT_QUEUE_CAPACITY;
  }

  attach(
    req: IncomingMessage,
    res: ServerResponse,
    options: {
      sessionId?: string;
      types?: string[];
      subscriberId?: string;
    } = {},
  ): string {
    const subscriberId =
      options.subscriberId && options.subscriberId.trim().length > 0
        ? options.subscriberId.trim()
        : randomUUID();
    const types =
      options.types && options.types.length > 0
        ? new Set(options.types)
        : undefined;

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
      connection: "keep-alive",
    });
    res.flushHeaders?.();

    const sub: Subscriber = {
      subscriberId,
      req,
      res,
      sessionId: options.sessionId,
      types,
      queue: [],
      queueHead: 0,
      draining: false,
      closed: false,
      onDrain: () => this.handleDrain(sub),
      onClose: () => this.cleanup(sub, false),
      onReqClose: () => {
        // Node >=16 emits `close` on IncomingMessage when the request body
        // finishes reading, while the response socket stays open for SSE.
        if (
          req.complete &&
          !req.aborted &&
          req.socket &&
          !req.socket.destroyed &&
          !res.destroyed &&
          !res.writableEnded
        ) {
          return;
        }
        this.cleanup(sub, false);
      },
    };

    if (res.destroyed || res.writableEnded || req.socket?.destroyed) {
      return subscriberId;
    }

    // Disable Nagle coalescing so low-latency SSE deltas and tool_diff frames
    // flush immediately over loopback and LAN connections.
    res.socket?.setNoDelay(true);

    this.subscribers.add(sub);
    res.on("drain", sub.onDrain);
    res.on("close", sub.onClose);
    res.on("error", sub.onClose);
    res.on("finish", sub.onClose);
    req.on("close", sub.onReqClose);
    req.on("aborted", sub.onClose);
    req.on("error", sub.onClose);

    // Send initial connection event immediately (never counted against queueCapacity).
    const connectedEvent = buildEvent("server.connected", { subscriberId });
    try {
      const ok = res.write(encodeFrame(connectedEvent));
      if (!ok) {
        sub.draining = true;
      }
    } catch {
      this.cleanup(sub, true);
      return subscriberId;
    }

    if (!sub.closed && this.heartbeatMs > 0) {
      const timer = setInterval(() => {
        if (sub.closed) return;
        if (sub.res.destroyed || sub.res.writableEnded) {
          this.cleanup(sub, false);
          return;
        }
        // Skip heartbeats while real frames are already draining to avoid noisy bloat.
        if (sub.draining || this.queuedCount(sub) > 0) return;
        try {
          const ok = sub.res.write(HEARTBEAT_FRAME);
          if (!ok) {
            sub.draining = true;
          }
        } catch {
          this.cleanup(sub, true);
        }
      }, this.heartbeatMs);
      timer.unref();
      sub.heartbeatTimer = timer;
    }

    return subscriberId;
  }

  publish<T>(type: string, data: T, sessionId?: string): DaemonEvent<T> {
    const event = buildEvent(type, data, sessionId);
    if (this.subscribers.size === 0) return event;
    const frame = encodeFrame(event);
    for (const sub of [...this.subscribers]) {
      if (sub.closed) continue;
      if (
        sub.sessionId !== undefined &&
        sessionId !== undefined &&
        sub.sessionId !== sessionId
      ) {
        continue;
      }
      if (sub.types !== undefined && !sub.types.has(type)) {
        continue;
      }
      this.enqueue(sub, frame);
    }
    return event;
  }

  sendToSubscriber<T>(
    subscriberId: string,
    type: string,
    data: T,
    sessionId?: string,
  ): boolean {
    if (!subscriberId || this.subscribers.size === 0) return false;
    const event = buildEvent(type, data, sessionId);
    const frame = encodeFrame(event);
    let delivered = false;
    for (const sub of [...this.subscribers]) {
      if (sub.closed || sub.subscriberId !== subscriberId) continue;
      if (this.enqueue(sub, frame)) {
        delivered = true;
      }
    }
    return delivered;
  }

  subscriberCount(sessionId?: string): number {
    if (sessionId === undefined) {
      return this.subscribers.size;
    }
    let count = 0;
    for (const sub of this.subscribers) {
      if (sub.sessionId === undefined || sub.sessionId === sessionId) {
        count += 1;
      }
    }
    return count;
  }

  onSubscriberClose(listener: (subscriberId: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  closeAll(): void {
    for (const sub of [...this.subscribers]) {
      this.cleanup(sub, false, true);
    }
  }

  private queuedCount(sub: Subscriber): number {
    return sub.queue.length - sub.queueHead;
  }

  private enqueue(sub: Subscriber, frame: string): boolean {
    if (sub.closed || sub.res.destroyed || sub.res.writableEnded) {
      this.cleanup(sub, false);
      return false;
    }

    if (!sub.draining && this.queuedCount(sub) === 0) {
      try {
        const ok = sub.res.write(frame);
        if (!ok) {
          sub.draining = true;
        }
        return true;
      } catch {
        this.cleanup(sub, true);
        return false;
      }
    }

    if (this.queuedCount(sub) >= this.queueCapacity) {
      this.cleanup(sub, true);
      return false;
    }

    sub.queue.push(frame);
    return true;
  }

  private handleDrain(sub: Subscriber): void {
    if (sub.closed) return;
    sub.draining = false;

    while (!sub.closed && sub.queueHead < sub.queue.length) {
      const frame = sub.queue[sub.queueHead]!;
      sub.queueHead += 1;
      if (sub.queueHead > 64 && sub.queueHead * 2 >= sub.queue.length) {
        sub.queue.splice(0, sub.queueHead);
        sub.queueHead = 0;
      }
      try {
        const ok = sub.res.write(frame);
        if (!ok) {
          sub.draining = true;
          return;
        }
      } catch {
        this.cleanup(sub, true);
        return;
      }
    }

    if (sub.queueHead >= sub.queue.length) {
      sub.queue.length = 0;
      sub.queueHead = 0;
    }
  }

  private hasLiveConnection(subscriberId: string): boolean {
    for (const sub of this.subscribers) {
      if (sub.subscriberId === subscriberId) return true;
    }
    return false;
  }

  private cleanup(
    sub: Subscriber,
    destroyRes: boolean,
    endCleanly = false,
  ): void {
    if (sub.closed) return;
    sub.closed = true;
    this.subscribers.delete(sub);

    if (sub.heartbeatTimer) {
      clearInterval(sub.heartbeatTimer);
      sub.heartbeatTimer = undefined;
    }

    sub.queue.length = 0;
    sub.queueHead = 0;

    sub.res.off("drain", sub.onDrain);
    sub.res.off("close", sub.onClose);
    sub.res.off("error", sub.onClose);
    sub.res.off("finish", sub.onClose);
    sub.req.off("close", sub.onReqClose);
    sub.req.off("aborted", sub.onClose);
    sub.req.off("error", sub.onClose);

    if (destroyRes) {
      try {
        if (typeof sub.res.destroy === "function" && !sub.res.destroyed) {
          sub.res.destroy();
        } else if (!sub.res.writableEnded) {
          sub.res.end();
        }
      } catch {
        // Ignore teardown errors on already-broken sockets.
      }
    } else if (endCleanly) {
      try {
        if (!sub.res.destroyed && !sub.res.writableEnded) {
          sub.res.end();
        }
      } catch {
        // Ignore teardown errors during shutdown.
      }
    }

    if (!this.hasLiveConnection(sub.subscriberId)) {
      for (const listener of [...this.closeListeners]) {
        try {
          listener(sub.subscriberId);
        } catch {
          // Isolate subscriber close listener failures.
        }
      }
    }
  }
}
