import type { PtyAttachStreamHandle, PtyDaemonClient } from "../pty/client.js";
import type { TerminalAttachResult, TerminalInfo } from "../pty/protocol.js";
import { TerminalRegistry } from "../pty/registry.js";
import type { PtyHandoffDescriptor } from "../service/protocol.js";
import type { openTerminalProcess } from "../web/terminal-process.js";
import type {
  EventFeedLike,
  TerminalBackendLike,
  TerminalCreateInput,
} from "./interfaces.js";

export interface LocalTerminalBackendOptions {
  events: EventFeedLike;
  openTerminal?: typeof openTerminalProcess;
  registry?: TerminalRegistry;
}

export interface DaemonTerminalBackendOptions {
  events: EventFeedLike;
  client: PtyDaemonClient;
  openTerminal?: typeof openTerminalProcess;
  onFallback?: () => void;
}

interface ActiveDaemonAttachment {
  terminalId: string;
  sessionId: string;
  attachmentId: string;
  subscriberId: string;
  stream: PtyAttachStreamHandle | null;
  replayComplete: boolean;
  alreadyFinishedAtAttach: boolean;
  detached: boolean;
}

interface KnownDaemonTerminal {
  sessionId: string;
  finished: boolean;
}

function attachmentKey(terminalId: string, attachmentId: string): string {
  return `${terminalId}\0${attachmentId}`;
}

function subscriberTerminalKey(
  subscriberId: string,
  terminalId: string,
): string {
  return `${subscriberId}\0${terminalId}`;
}

function isTransportError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (
    code === "ENOENT" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ERR_STREAM_DESTROYED"
  ) {
    return true;
  }
  const message = err instanceof Error ? err.message : "";
  return (
    message.includes("owner connection closed") ||
    message.includes("closed socket before responding") ||
    message.includes("socket is not writable")
  );
}

/**
 * In-process terminal backend backed directly by `TerminalRegistry`.
 * `persistent` is always `false`.
 */
export class LocalTerminalBackend implements TerminalBackendLike {
  readonly persistent = false;
  readonly registry: TerminalRegistry;
  private readonly events: EventFeedLike;
  private readonly unsubscribeRegistry: () => void;
  private readonly unsubscribeSubscriberClose: () => void;
  private closed = false;

  constructor(options: LocalTerminalBackendOptions) {
    this.events = options.events;
    this.registry =
      options.registry ??
      new TerminalRegistry({ openTerminal: options.openTerminal });

    this.unsubscribeRegistry = this.registry.onEvent((event) => {
      switch (event.type) {
        case "started":
          this.events.publish(
            "terminal.started",
            { sessionId: event.sessionId, id: event.id },
            event.sessionId,
          );
          break;
        case "output": {
          const subscribers = this.registry.attachedSubscriberIds(event.id);
          for (const subId of subscribers) {
            this.events.sendToSubscriber(
              subId,
              "terminal.output",
              {
                sessionId: event.sessionId,
                id: event.id,
                data: event.data,
                cursor: event.cursor,
              },
              event.sessionId,
            );
          }
          break;
        }
        case "resized":
          this.events.publish(
            "terminal.resized",
            {
              sessionId: event.sessionId,
              id: event.id,
              cols: event.cols,
              rows: event.rows,
            },
            event.sessionId,
          );
          break;
        case "controller_changed":
          this.events.publish(
            "terminal.controller_changed",
            {
              sessionId: event.sessionId,
              id: event.id,
              attachmentId: event.attachmentId,
            },
            event.sessionId,
          );
          break;
        case "exited":
          this.events.publish(
            "terminal.exited",
            {
              sessionId: event.sessionId,
              id: event.id,
              code: event.code,
            },
            event.sessionId,
          );
          break;
      }
    });

    this.unsubscribeSubscriberClose = this.events.onSubscriberClose((subId) => {
      void this.detachSubscriber(subId);
    });
  }

  async create(input: TerminalCreateInput): Promise<TerminalInfo> {
    return await this.registry.create({
      id: input.id,
      sessionId: input.sessionId,
      cwd: input.cwd,
      cols: input.cols,
      rows: input.rows,
      env: input.env,
    });
  }

  async list(sessionId?: string): Promise<TerminalInfo[]> {
    return this.registry.list(sessionId);
  }

  async get(id: string): Promise<TerminalInfo | undefined> {
    return this.registry.get(id);
  }

  async write(
    id: string,
    input: {
      subscriberId: string;
      attachmentId: string;
      data: string;
      cols?: number;
      rows?: number;
    },
  ): Promise<void> {
    this.registry.write(
      id,
      input.attachmentId,
      input.data,
      input.cols,
      input.rows,
      input.subscriberId,
    );
  }

  async resize(
    id: string,
    input: {
      subscriberId: string;
      attachmentId: string;
      cols: number;
      rows: number;
    },
  ): Promise<void> {
    this.registry.resize(
      id,
      input.attachmentId,
      input.cols,
      input.rows,
      input.subscriberId,
    );
  }

  async attach(
    id: string,
    input: {
      subscriberId: string;
      attachmentId: string;
      cursor: number;
    },
  ): Promise<TerminalAttachResult> {
    const { result, replayFrames, terminal } = this.registry.attach(
      id,
      input.attachmentId,
      input.cursor,
      input.subscriberId,
    );
    const sessionId = terminal.sessionId ?? "";

    this.events.sendToSubscriber(
      input.subscriberId,
      "terminal.attached",
      {
        sessionId,
        id,
        role: result.role,
        cols: result.cols,
        rows: result.rows,
        replayFrom: result.replayFrom,
        capped: result.capped,
      },
      sessionId,
    );

    for (const frame of replayFrames) {
      this.events.sendToSubscriber(
        input.subscriberId,
        "terminal.output",
        {
          sessionId,
          id,
          data: frame.data,
          cursor: frame.cursor,
        },
        sessionId,
      );
    }

    this.events.sendToSubscriber(
      input.subscriberId,
      "terminal.replay_complete",
      { sessionId, id },
      sessionId,
    );

    if (result.finished) {
      this.events.sendToSubscriber(
        input.subscriberId,
        "terminal.exited",
        {
          sessionId,
          id,
          code: result.exitCode ?? null,
        },
        sessionId,
      );
    }

    return result;
  }

  async detach(
    id: string,
    input: { subscriberId: string; attachmentId: string },
  ): Promise<void> {
    this.registry.detach(id, input.attachmentId, input.subscriberId);
  }

  async takeover(
    id: string,
    input: { subscriberId: string; attachmentId: string },
  ): Promise<void> {
    this.registry.takeover(id, input.attachmentId, input.subscriberId);
  }

  async terminate(id: string): Promise<void> {
    this.registry.terminate(id);
  }

  async detachSubscriber(subscriberId: string): Promise<void> {
    this.registry.detachSubscriber(subscriberId);
  }

  async terminateSession(sessionId: string): Promise<void> {
    this.registry.terminateSession(sessionId);
  }

  liveCount(sessionId?: string): number {
    return this.registry.liveCount(sessionId);
  }

  async prepareHandoff(): Promise<PtyHandoffDescriptor | null> {
    return null;
  }

  async shutdownDaemon(): Promise<void> {}

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeRegistry();
    this.unsubscribeSubscriberClose();
    this.registry.disposeAll();
    await this.registry.waitForProcessExits(1000);
  }
}

/**
 * Persistent terminal backend backed by `PtyDaemonClient`, with automatic
 * fallback to an internal `LocalTerminalBackend` if the PTY daemon owner
 * connection drops unexpectedly.
 */
export class DaemonTerminalBackend implements TerminalBackendLike {
  private readonly events: EventFeedLike;
  private readonly client: PtyDaemonClient;
  private readonly openTerminal?: typeof openTerminalProcess;
  private readonly onFallback?: () => void;

  private readonly attachments = new Map<string, ActiveDaemonAttachment>();
  private readonly attachmentsByTerminal = new Map<
    string,
    Set<ActiveDaemonAttachment>
  >();
  private readonly attachmentsBySubscriber = new Map<
    string,
    Set<ActiveDaemonAttachment>
  >();
  private readonly lastLiveCursor = new Map<string, number>();
  private readonly knownTerminals = new Map<string, KnownDaemonTerminal>();
  private readonly exitedTerminals = new Set<string>();

  private unsubscribeOwnerDisconnect: (() => void) | null = null;
  private unsubscribeSubscriberClose: (() => void) | null = null;

  private fallback: LocalTerminalBackend | null = null;
  private handoffPrepared = false;
  private closing = false;
  private closed = false;

  constructor(options: DaemonTerminalBackendOptions) {
    this.events = options.events;
    this.client = options.client;
    this.openTerminal = options.openTerminal;
    this.onFallback = options.onFallback;

    this.unsubscribeOwnerDisconnect = this.client.onOwnerDisconnect(() => {
      if (this.closing || this.fallback !== null) return;
      this.activateFallback();
    });

    this.unsubscribeSubscriberClose = this.events.onSubscriberClose((subId) => {
      void this.detachSubscriber(subId);
    });

    // Best-effort hydration so `liveCount()` reflects surviving terminals
    // inherited across a PTY daemon handoff.
    void this.syncKnownTerminals();
  }

  get persistent(): boolean {
    return this.fallback === null && !this.closed;
  }

  async create(input: TerminalCreateInput): Promise<TerminalInfo> {
    if (this.fallback) return await this.fallback.create(input);
    try {
      const terminal = await this.client.create(input);
      this.knownTerminals.set(terminal.id, {
        sessionId: terminal.sessionId ?? input.sessionId,
        finished: terminal.finished,
      });
      this.exitedTerminals.delete(terminal.id);
      this.events.publish(
        "terminal.started",
        { sessionId: input.sessionId, id: terminal.id },
        input.sessionId,
      );
      return terminal;
    } catch (err) {
      if (this.tryFallbackOnError(err)) {
        return await this.fallback!.create(input);
      }
      throw err;
    }
  }

  async list(sessionId?: string): Promise<TerminalInfo[]> {
    if (this.fallback) return await this.fallback.list(sessionId);
    try {
      const terminals = await this.client.list(sessionId);
      this.recordKnownTerminals(terminals, sessionId);
      return terminals;
    } catch (err) {
      if (this.tryFallbackOnError(err)) {
        return await this.fallback!.list(sessionId);
      }
      throw err;
    }
  }

  async get(id: string): Promise<TerminalInfo | undefined> {
    if (this.fallback) return await this.fallback.get(id);
    try {
      const terminal = await this.client.get(id);
      if (terminal) {
        this.knownTerminals.set(terminal.id, {
          sessionId: terminal.sessionId ?? "",
          finished: terminal.finished,
        });
      }
      return terminal;
    } catch (err) {
      if (this.tryFallbackOnError(err)) {
        return await this.fallback!.get(id);
      }
      throw err;
    }
  }

  async write(
    id: string,
    input: {
      subscriberId: string;
      attachmentId: string;
      data: string;
      cols?: number;
      rows?: number;
    },
  ): Promise<void> {
    if (this.fallback) return await this.fallback.write(id, input);
    try {
      const info = await this.client.get(id);
      if (!info || info.finished) {
        throw new Error("unknown terminal session");
      }
      const entry = this.attachments.get(attachmentKey(id, input.attachmentId));
      if (
        info.controllerId !== input.attachmentId ||
        !entry ||
        entry.subscriberId !== input.subscriberId
      ) {
        throw new Error(
          "only the controller attachment may write to this terminal",
        );
      }
      await this.client.write(id, input.data, input.cols, input.rows);
    } catch (err) {
      if (this.tryFallbackOnError(err)) {
        return await this.fallback!.write(id, input);
      }
      throw err;
    }
  }

  async resize(
    id: string,
    input: {
      subscriberId: string;
      attachmentId: string;
      cols: number;
      rows: number;
    },
  ): Promise<void> {
    if (this.fallback) return await this.fallback.resize(id, input);
    try {
      const info = await this.client.get(id);
      if (!info || info.finished) {
        throw new Error("unknown terminal session");
      }
      const entry = this.attachments.get(attachmentKey(id, input.attachmentId));
      if (
        info.controllerId !== input.attachmentId ||
        !entry ||
        entry.subscriberId !== input.subscriberId
      ) {
        throw new Error(
          "only the controller attachment may resize this terminal",
        );
      }
      await this.client.resize(id, input.cols, input.rows);
    } catch (err) {
      if (this.tryFallbackOnError(err)) {
        return await this.fallback!.resize(id, input);
      }
      throw err;
    }
  }

  async attach(
    id: string,
    input: {
      subscriberId: string;
      attachmentId: string;
      cursor: number;
    },
  ): Promise<TerminalAttachResult> {
    if (this.fallback) return await this.fallback.attach(id, input);

    const key = attachmentKey(id, input.attachmentId);
    const previous = this.attachments.get(key);
    const entry: ActiveDaemonAttachment = {
      terminalId: id,
      sessionId: this.knownTerminals.get(id)?.sessionId ?? "",
      attachmentId: input.attachmentId,
      subscriberId: input.subscriberId,
      stream: null,
      replayComplete: false,
      alreadyFinishedAtAttach: false,
      detached: false,
    };

    try {
      const stream = await this.client.attach(
        id,
        input.attachmentId,
        input.cursor,
        (event) => {
          if (this.fallback !== null || this.closing || entry.detached) return;

          switch (event.type) {
            case "attached": {
              entry.sessionId =
                event.terminal.sessionId ?? entry.sessionId ?? "";
              entry.alreadyFinishedAtAttach = event.terminal.finished;
              this.knownTerminals.set(id, {
                sessionId: entry.sessionId,
                finished: event.terminal.finished,
              });
              this.registerAttachmentEntry(entry);
              if (previous && previous !== entry) {
                this.unregisterAttachmentEntry(previous);
                previous.stream?.close();
              }
              this.events.sendToSubscriber(
                entry.subscriberId,
                "terminal.attached",
                {
                  sessionId: entry.sessionId,
                  id,
                  role: event.role,
                  cols: event.cols,
                  rows: event.rows,
                  replayFrom: event.replayFrom,
                  capped: event.capped,
                },
                entry.sessionId,
              );
              break;
            }

            case "output": {
              const cursorKey = subscriberTerminalKey(entry.subscriberId, id);
              if (!entry.replayComplete) {
                const prevCursor = this.lastLiveCursor.get(cursorKey) ?? 0;
                if (event.cursor > prevCursor) {
                  this.lastLiveCursor.set(cursorKey, event.cursor);
                }
                this.events.sendToSubscriber(
                  entry.subscriberId,
                  "terminal.output",
                  {
                    sessionId: entry.sessionId,
                    id,
                    data: event.data,
                    cursor: event.cursor,
                  },
                  entry.sessionId,
                );
              } else {
                const prevCursor = this.lastLiveCursor.get(cursorKey) ?? 0;
                if (event.cursor > prevCursor) {
                  this.lastLiveCursor.set(cursorKey, event.cursor);
                  this.events.sendToSubscriber(
                    entry.subscriberId,
                    "terminal.output",
                    {
                      sessionId: entry.sessionId,
                      id,
                      data: event.data,
                      cursor: event.cursor,
                    },
                    entry.sessionId,
                  );
                }
              }
              break;
            }

            case "replay_complete": {
              entry.replayComplete = true;
              this.events.sendToSubscriber(
                entry.subscriberId,
                "terminal.replay_complete",
                { sessionId: entry.sessionId, id },
                entry.sessionId,
              );
              break;
            }

            case "resized": {
              if (this.isPrimaryStream(id, entry)) {
                this.events.publish(
                  "terminal.resized",
                  {
                    sessionId: entry.sessionId,
                    id,
                    cols: event.cols,
                    rows: event.rows,
                  },
                  entry.sessionId,
                );
              }
              break;
            }

            case "controller_changed": {
              if (this.isPrimaryStream(id, entry)) {
                this.events.publish(
                  "terminal.controller_changed",
                  {
                    sessionId: entry.sessionId,
                    id,
                    attachmentId: event.attachmentId,
                  },
                  entry.sessionId,
                );
              }
              break;
            }

            case "exited": {
              const known = this.knownTerminals.get(id);
              if (known) known.finished = true;
              else {
                this.knownTerminals.set(id, {
                  sessionId: entry.sessionId,
                  finished: true,
                });
              }

              if (entry.alreadyFinishedAtAttach) {
                this.exitedTerminals.add(id);
                this.events.sendToSubscriber(
                  entry.subscriberId,
                  "terminal.exited",
                  { sessionId: entry.sessionId, id, code: event.code },
                  entry.sessionId,
                );
              } else if (!this.exitedTerminals.has(id)) {
                this.exitedTerminals.add(id);
                this.events.publish(
                  "terminal.exited",
                  { sessionId: entry.sessionId, id, code: event.code },
                  entry.sessionId,
                );
              }
              break;
            }
          }
        },
      );

      entry.stream = stream;
      void stream.closed.then(() => {
        this.unregisterAttachmentEntry(entry);
      });
      return stream.result;
    } catch (err) {
      if (this.tryFallbackOnError(err)) {
        return await this.fallback!.attach(id, input);
      }
      throw err;
    }
  }

  async detach(
    id: string,
    input: { subscriberId: string; attachmentId: string },
  ): Promise<void> {
    if (this.fallback) return await this.fallback.detach(id, input);
    try {
      const info = await this.client.get(id);
      if (!info) {
        throw new Error("unknown terminal session");
      }
      const key = attachmentKey(id, input.attachmentId);
      const entry = this.attachments.get(key);
      if (entry && entry.subscriberId !== input.subscriberId) {
        return;
      }
      if (entry) {
        this.unregisterAttachmentEntry(entry);
        entry.stream?.close();
      }
      const hadRemainingStreams =
        (this.attachmentsByTerminal.get(id)?.size ?? 0) > 0;
      await this.client.detach(id, input.attachmentId);
      if (!hadRemainingStreams && info.controllerId === input.attachmentId) {
        const updated = await this.client.get(id).catch(() => undefined);
        const nextController = updated ? updated.controllerId : null;
        if (nextController !== info.controllerId) {
          const sessionId = info.sessionId ?? "";
          this.events.publish(
            "terminal.controller_changed",
            { sessionId, id, attachmentId: nextController },
            sessionId,
          );
        }
      }
    } catch (err) {
      if (this.tryFallbackOnError(err)) {
        return await this.fallback!.detach(id, input);
      }
      throw err;
    }
  }

  async takeover(
    id: string,
    input: { subscriberId: string; attachmentId: string },
  ): Promise<void> {
    if (this.fallback) return await this.fallback.takeover(id, input);
    try {
      const entry = this.attachments.get(attachmentKey(id, input.attachmentId));
      if (!entry || entry.subscriberId !== input.subscriberId) {
        const info = await this.client.get(id);
        if (!info || info.finished) {
          throw new Error("unknown terminal session");
        }
        throw new Error("attachment not found");
      }
      await this.client.takeover(id, input.attachmentId);
    } catch (err) {
      if (this.tryFallbackOnError(err)) {
        return await this.fallback!.takeover(id, input);
      }
      throw err;
    }
  }

  async terminate(id: string): Promise<void> {
    if (this.fallback) return await this.fallback.terminate(id);
    try {
      const hadStreams = (this.attachmentsByTerminal.get(id)?.size ?? 0) > 0;
      const known = this.knownTerminals.get(id);
      await this.client.terminate(id);
      if (known) known.finished = true;
      if (!hadStreams && !this.exitedTerminals.has(id)) {
        this.exitedTerminals.add(id);
        const sessionId = known?.sessionId ?? "";
        this.events.publish(
          "terminal.exited",
          { sessionId, id, code: null },
          sessionId,
        );
      }
    } catch (err) {
      if (this.tryFallbackOnError(err)) {
        return await this.fallback!.terminate(id);
      }
      throw err;
    }
  }

  async detachSubscriber(subscriberId: string): Promise<void> {
    if (this.fallback)
      return await this.fallback.detachSubscriber(subscriberId);
    const set = this.attachmentsBySubscriber.get(subscriberId);
    if (!set || set.size === 0) return;
    const entries = [...set];
    for (const entry of entries) {
      this.unregisterAttachmentEntry(entry);
      this.lastLiveCursor.delete(
        subscriberTerminalKey(subscriberId, entry.terminalId),
      );
      const hadRemainingStreams =
        (this.attachmentsByTerminal.get(entry.terminalId)?.size ?? 0) > 0;
      try {
        const before = hadRemainingStreams
          ? undefined
          : await this.client.get(entry.terminalId).catch(() => undefined);
        entry.stream?.close();
        await this.client.detach(entry.terminalId, entry.attachmentId);
        if (
          !hadRemainingStreams &&
          before &&
          before.controllerId === entry.attachmentId
        ) {
          const after = await this.client
            .get(entry.terminalId)
            .catch(() => undefined);
          const nextController = after ? after.controllerId : null;
          if (nextController !== before.controllerId) {
            const sessionId = before.sessionId ?? entry.sessionId;
            this.events.publish(
              "terminal.controller_changed",
              {
                sessionId,
                id: entry.terminalId,
                attachmentId: nextController,
              },
              sessionId,
            );
          }
        }
      } catch {
        entry.stream?.close();
        // Ignore if daemon already dropped or terminal exited.
      }
    }
  }

  async terminateSession(sessionId: string): Promise<void> {
    if (this.fallback) return await this.fallback.terminateSession(sessionId);
    try {
      const terminals = await this.client.list(sessionId);
      for (const terminal of terminals) {
        if (!terminal.finished) {
          await this.terminate(terminal.id).catch(() => {});
        }
      }
    } catch (err) {
      if (this.tryFallbackOnError(err)) {
        return await this.fallback!.terminateSession(sessionId);
      }
      throw err;
    }
  }

  liveCount(sessionId?: string): number {
    if (this.fallback) return this.fallback.liveCount(sessionId);
    let count = 0;
    for (const entry of this.knownTerminals.values()) {
      if (entry.finished) continue;
      if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
      count += 1;
    }
    return count;
  }

  async prepareHandoff(): Promise<PtyHandoffDescriptor | null> {
    if (this.fallback || this.closing || this.closed) return null;
    try {
      const descriptor = await this.client.prepareHandoff();
      this.handoffPrepared = true;
      return descriptor;
    } catch (err) {
      if (this.tryFallbackOnError(err)) {
        return null;
      }
      throw err;
    }
  }

  async shutdownDaemon(): Promise<void> {
    if (this.fallback) return;
    this.closing = true;
    this.closeAllStreams();
    try {
      await this.client.shutdown();
    } finally {
      this.client.closeOwnerConnection();
    }
  }

  async close(options?: { keepDaemon?: boolean }): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;

    this.unsubscribeOwnerDisconnect?.();
    this.unsubscribeOwnerDisconnect = null;
    this.unsubscribeSubscriberClose?.();
    this.unsubscribeSubscriberClose = null;

    if (this.fallback) {
      await this.fallback.close();
      return;
    }

    this.closeAllStreams();

    if (options?.keepDaemon || this.handoffPrepared) {
      this.client.closeOwnerConnection();
      return;
    }

    try {
      await this.client.shutdown();
    } catch {
      // Daemon may already have exited.
    } finally {
      this.client.closeOwnerConnection();
    }
  }

  private async syncKnownTerminals(): Promise<void> {
    if (this.fallback || this.closing || this.closed) return;
    try {
      const terminals = await this.client.list();
      this.recordKnownTerminals(terminals);
    } catch {
      // Best effort; fallback handles actual disconnects.
    }
  }

  private recordKnownTerminals(
    terminals: TerminalInfo[],
    scopedSessionId?: string,
  ): void {
    const present = new Set<string>();
    for (const terminal of terminals) {
      present.add(terminal.id);
      this.knownTerminals.set(terminal.id, {
        sessionId: terminal.sessionId ?? scopedSessionId ?? "",
        finished: terminal.finished,
      });
    }
    for (const [id, info] of [...this.knownTerminals.entries()]) {
      if (scopedSessionId !== undefined && info.sessionId !== scopedSessionId) {
        continue;
      }
      if (!present.has(id)) {
        this.knownTerminals.delete(id);
      }
    }
  }

  private registerAttachmentEntry(entry: ActiveDaemonAttachment): void {
    this.attachments.set(
      attachmentKey(entry.terminalId, entry.attachmentId),
      entry,
    );
    let termSet = this.attachmentsByTerminal.get(entry.terminalId);
    if (!termSet) {
      termSet = new Set();
      this.attachmentsByTerminal.set(entry.terminalId, termSet);
    }
    termSet.add(entry);

    let subSet = this.attachmentsBySubscriber.get(entry.subscriberId);
    if (!subSet) {
      subSet = new Set();
      this.attachmentsBySubscriber.set(entry.subscriberId, subSet);
    }
    subSet.add(entry);
  }

  private unregisterAttachmentEntry(entry: ActiveDaemonAttachment): void {
    entry.detached = true;
    const key = attachmentKey(entry.terminalId, entry.attachmentId);
    if (this.attachments.get(key) === entry) {
      this.attachments.delete(key);
    }
    const termSet = this.attachmentsByTerminal.get(entry.terminalId);
    if (termSet) {
      termSet.delete(entry);
      if (termSet.size === 0)
        this.attachmentsByTerminal.delete(entry.terminalId);
    }
    const subSet = this.attachmentsBySubscriber.get(entry.subscriberId);
    if (subSet) {
      subSet.delete(entry);
      if (subSet.size === 0) {
        this.attachmentsBySubscriber.delete(entry.subscriberId);
      }
    }
  }

  private isPrimaryStream(
    terminalId: string,
    entry: ActiveDaemonAttachment,
  ): boolean {
    const set = this.attachmentsByTerminal.get(terminalId);
    if (!set || set.size === 0) return false;
    return set.values().next().value === entry;
  }

  private closeAllStreams(): void {
    for (const entry of [...this.attachments.values()]) {
      entry.stream?.close();
    }
    this.attachments.clear();
    this.attachmentsByTerminal.clear();
    this.attachmentsBySubscriber.clear();
    this.lastLiveCursor.clear();
  }

  private tryFallbackOnError(err: unknown): boolean {
    if (this.closing || this.closed) return false;
    if (this.fallback !== null) return true;
    if (!isTransportError(err)) return false;
    this.activateFallback();
    return true;
  }

  private activateFallback(): void {
    if (this.fallback !== null) return;

    this.unsubscribeOwnerDisconnect?.();
    this.unsubscribeOwnerDisconnect = null;
    this.unsubscribeSubscriberClose?.();
    this.unsubscribeSubscriberClose = null;

    this.closeAllStreams();

    // Notify sessions that any previously live daemon-hosted terminals are gone.
    for (const [id, info] of this.knownTerminals.entries()) {
      if (!info.finished && !this.exitedTerminals.has(id)) {
        this.exitedTerminals.add(id);
        this.events.publish(
          "terminal.exited",
          { sessionId: info.sessionId, id, code: null },
          info.sessionId,
        );
      }
    }
    this.knownTerminals.clear();
    this.exitedTerminals.clear();

    this.fallback = new LocalTerminalBackend({
      events: this.events,
      openTerminal: this.openTerminal,
    });

    try {
      this.onFallback?.();
    } catch {
      // Isolate callback errors.
    }
  }
}
