import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { userStateDir } from "../config/paths.js";
import {
  PTY_HANDOFF_TTL_MS,
  PTY_OWNER_CLAIM_MS,
  PTY_PROTOCOL_VERSION,
  type PtyRegistration,
} from "../service/protocol.js";
import type { openTerminalProcess } from "../web/terminal-process.js";
import { encodeFrame, FrameDecoder, writeFrame } from "./codec.js";
import type { PtyAuthEnvelope, PtyRequest, PtyResponse } from "./protocol.js";
import { TerminalRegistry } from "./registry.js";

export interface PtyDaemonOptions {
  stateDir?: string;
  socketPath?: string;
  registrationPath?: string;
  ownerClaimMs?: number;
  handoffTtlMs?: number;
  openTerminal?: typeof openTerminalProcess;
  instanceId?: string;
  token?: string;
  features?: string[];
  protocolVersion?: number;
  onShutdown?: () => void;
}

export interface PtyDaemonHandle {
  readonly instanceId: string;
  readonly pid: number;
  readonly protocol: number;
  readonly socketPath: string;
  readonly registrationPath: string;
  readonly token: string;
  readonly registration: PtyRegistration;
  readonly registry: TerminalRegistry;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

interface AttachStreamEntry {
  streamId: number;
  terminalId: string;
  attachmentId: string;
  socket: Socket;
}

interface ConnectionState {
  socket: Socket;
  decoder: FrameDecoder;
  superseded: boolean;
  closed: boolean;
  queue: Promise<void>;
  stream?: AttachStreamEntry;
}

interface ActiveHandoff {
  ticket: string;
  expiresAt: number;
}

/** Default path for the PTY daemon's registration file (`<state>/pty/service.json`). */
export function defaultPtyRegistrationPath(stateDir?: string): string {
  const base = resolve(stateDir ?? userStateDir());
  return join(base, "pty", "service.json");
}

/** Default IPC socket/pipe path derived deterministically from `stateDir`. */
export function defaultPtySocketPath(stateDir?: string): string {
  const base = resolve(stateDir ?? userStateDir());
  const hash12 = createHash("sha256").update(base).digest("hex").slice(0, 12);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\atom-lite-pty-${hash12}`;
  }
  return join(tmpdir(), "atom-lite-pty", `${hash12}.sock`);
}

function tokensMatch(expected: string, actual: unknown): boolean {
  if (typeof actual !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function safeChmod(target: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(target, mode);
  } catch {
    // Ignore permission errors on shared directories or already-removed paths.
  }
}

function writeRegistrationAtomically(
  registrationPath: string,
  registration: PtyRegistration,
): void {
  const dir = dirname(registrationPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  safeChmod(dir, 0o700);
  const tmp = `${registrationPath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const content = JSON.stringify(registration, null, 2) + "\n";
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    safeChmod(tmp, 0o600);
    renameSync(tmp, registrationPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup error.
    }
    throw err;
  }
}

function registrationBelongsTo(
  registrationPath: string,
  instanceId: string,
): boolean {
  try {
    const raw = JSON.parse(readFileSync(registrationPath, "utf8")) as unknown;
    return isRecord(raw) && raw.instanceId === instanceId;
  } catch {
    return false;
  }
}

function writeFrameSyncBestEffort(socket: Socket, response: PtyResponse): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(encodeFrame(response));
  } catch {
    // Socket closed or frame invalid; connection cleanup handles disconnect.
  }
}

async function sendResponse(
  socket: Socket,
  response: PtyResponse,
): Promise<void> {
  if (socket.destroyed || !socket.writable) return;
  try {
    await writeFrame(socket, response);
  } catch {
    // Peer disconnected before response flushed.
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Start the persistent PTY daemon server, bind its IPC socket, and publish
 * `<state>/pty/service.json`.
 */
export async function runPtyDaemon(
  options: PtyDaemonOptions = {},
): Promise<PtyDaemonHandle> {
  const stateDir = resolve(options.stateDir ?? userStateDir());
  const socketPath = options.socketPath ?? defaultPtySocketPath(stateDir);
  const registrationPath =
    options.registrationPath ?? defaultPtyRegistrationPath(stateDir);
  const ownerClaimMs = options.ownerClaimMs ?? PTY_OWNER_CLAIM_MS;
  const handoffTtlMs = options.handoffTtlMs ?? PTY_HANDOFF_TTL_MS;
  const instanceId = options.instanceId ?? randomUUID();
  const token = options.token ?? randomBytes(32).toString("base64url");
  const protocolVersion = options.protocolVersion ?? PTY_PROTOCOL_VERSION;
  const features = options.features ? [...options.features] : [];

  const registry = new TerminalRegistry({
    openTerminal: options.openTerminal,
  });

  const connections = new Set<ConnectionState>();
  const streamsByTerminal = new Map<string, Set<AttachStreamEntry>>();
  const activeStreamByKey = new Map<string, AttachStreamEntry>();
  let nextStreamId = 1;

  let currentOwner: ConnectionState | null = null;
  let hasEverBeenOwned = false;
  let activeHandoff: ActiveHandoff | null = null;
  let ownerClaimTimer: NodeJS.Timeout | null = null;
  let handoffTimer: NodeJS.Timeout | null = null;
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;

  let resolveClosed = (): void => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const broadcastToStreams = (
    terminalId: string,
    response: PtyResponse,
  ): void => {
    const streams = streamsByTerminal.get(terminalId);
    if (!streams || streams.size === 0) return;
    for (const entry of [...streams]) {
      writeFrameSyncBestEffort(entry.socket, response);
    }
  };

  const unsubscribeRegistry = registry.onEvent((event) => {
    switch (event.type) {
      case "output":
        broadcastToStreams(event.id, {
          type: "output",
          id: event.id,
          data: event.data,
          cursor: event.cursor,
        });
        break;
      case "resized":
        broadcastToStreams(event.id, {
          type: "resized",
          id: event.id,
          cols: event.cols,
          rows: event.rows,
        });
        break;
      case "controller_changed":
        broadcastToStreams(event.id, {
          type: "controller_changed",
          id: event.id,
          attachmentId: event.attachmentId,
        });
        break;
      case "exited":
        broadcastToStreams(event.id, {
          type: "exited",
          id: event.id,
          code: event.code,
        });
        break;
      case "started":
        break;
    }
  });

  const removeStream = (entry: AttachStreamEntry): void => {
    const set = streamsByTerminal.get(entry.terminalId);
    if (set) {
      set.delete(entry);
      if (set.size === 0) streamsByTerminal.delete(entry.terminalId);
    }
    const key = `${entry.terminalId}\0${entry.attachmentId}`;
    if (activeStreamByKey.get(key) === entry) {
      activeStreamByKey.delete(key);
      registry.detachIfPresent(entry.terminalId, entry.attachmentId);
    }
  };

  let server!: Server;

  const shutdownDaemon = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      if (ownerClaimTimer) {
        clearTimeout(ownerClaimTimer);
        ownerClaimTimer = null;
      }
      if (handoffTimer) {
        clearTimeout(handoffTimer);
        handoffTimer = null;
      }
      activeHandoff = null;
      currentOwner = null;

      unsubscribeRegistry();
      registry.disposeAll();
      await registry.waitForProcessExits(1000);

      for (const conn of [...connections]) {
        conn.closed = true;
        try {
          conn.socket.end();
        } catch {
          // Ignore close error.
        }
      }
      // Give sockets a brief turn to flush FIN, then force-destroy stragglers so
      // `server.close()` resolves promptly.
      const destroyTimer = setTimeout(() => {
        for (const conn of [...connections]) {
          if (!conn.socket.destroyed) {
            conn.socket.destroy();
          }
        }
      }, 25);
      destroyTimer.unref();

      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      clearTimeout(destroyTimer);
      for (const conn of [...connections]) {
        if (!conn.socket.destroyed) {
          conn.socket.destroy();
        }
      }
      connections.clear();
      streamsByTerminal.clear();
      activeStreamByKey.clear();

      const stillOwned = registrationBelongsTo(registrationPath, instanceId);
      if (stillOwned) {
        try {
          unlinkSync(registrationPath);
        } catch {
          // Already removed.
        }
        if (process.platform !== "win32") {
          try {
            unlinkSync(socketPath);
          } catch {
            // Already removed.
          }
        }
      }

      try {
        options.onShutdown?.();
      } catch {
        // Ignore shutdown hook errors.
      }
      resolveClosed();
    })();
    return shutdownPromise;
  };

  const handleRequest = async (
    conn: ConnectionState,
    request: PtyRequest,
  ): Promise<void> => {
    switch (request.op) {
      case "ping": {
        await sendResponse(conn.socket, {
          type: "pong",
          instanceId,
          pid: process.pid,
          protocol: protocolVersion,
          features: [...features],
        });
        return;
      }

      case "own": {
        if (
          typeof request.instanceId !== "string" ||
          request.instanceId !== instanceId
        ) {
          await sendResponse(conn.socket, {
            type: "error",
            code: "instance_mismatch",
            message: "instance id mismatch",
          });
          return;
        }
        if (shuttingDown) {
          await sendResponse(conn.socket, {
            type: "error",
            code: "shutting_down",
            message: "daemon is shutting down",
          });
          return;
        }
        if (!hasEverBeenOwned && currentOwner === null) {
          if (ownerClaimTimer) {
            clearTimeout(ownerClaimTimer);
            ownerClaimTimer = null;
          }
          hasEverBeenOwned = true;
          currentOwner = conn;
          conn.superseded = false;
          await sendResponse(conn.socket, { type: "owned" });
          return;
        }
        const now = Date.now();
        if (
          activeHandoff === null ||
          now > activeHandoff.expiresAt ||
          !tokensMatch(activeHandoff.ticket, request.ticket)
        ) {
          await sendResponse(conn.socket, {
            type: "error",
            code: "invalid_ticket",
            message: "invalid or expired handoff ticket",
          });
          return;
        }
        activeHandoff = null;
        if (handoffTimer) {
          clearTimeout(handoffTimer);
          handoffTimer = null;
        }
        if (currentOwner !== null && currentOwner !== conn) {
          currentOwner.superseded = true;
        }
        currentOwner = conn;
        conn.superseded = false;
        await sendResponse(conn.socket, { type: "owned" });
        return;
      }

      case "prepare_handoff": {
        if (conn.superseded) {
          await sendResponse(conn.socket, {
            type: "error",
            code: "owner_superseded",
            message: "owner superseded",
          });
          return;
        }
        if (shuttingDown) {
          await sendResponse(conn.socket, {
            type: "error",
            code: "shutting_down",
            message: "daemon is shutting down",
          });
          return;
        }
        const now = Date.now();
        if (activeHandoff !== null && now < activeHandoff.expiresAt) {
          await sendResponse(conn.socket, {
            type: "handoff",
            ticket: activeHandoff.ticket,
            expiresAt: activeHandoff.expiresAt,
          });
          return;
        }
        if (handoffTimer) {
          clearTimeout(handoffTimer);
          handoffTimer = null;
        }
        const ticket = randomBytes(24).toString("base64url");
        const expiresAt = now + handoffTtlMs;
        activeHandoff = { ticket, expiresAt };
        handoffTimer = setTimeout(() => {
          handoffTimer = null;
          activeHandoff = null;
          if (currentOwner === null && !shuttingDown) {
            void shutdownDaemon();
          }
        }, handoffTtlMs);
        await sendResponse(conn.socket, {
          type: "handoff",
          ticket,
          expiresAt,
        });
        return;
      }

      case "shutdown": {
        if (conn.superseded) {
          await sendResponse(conn.socket, {
            type: "error",
            code: "owner_superseded",
            message: "owner superseded",
          });
          return;
        }
        shuttingDown = true;
        if (ownerClaimTimer) {
          clearTimeout(ownerClaimTimer);
          ownerClaimTimer = null;
        }
        if (handoffTimer) {
          clearTimeout(handoffTimer);
          handoffTimer = null;
        }
        activeHandoff = null;
        registry.disposeAll();
        await sendResponse(conn.socket, { type: "ok" });
        void shutdownDaemon();
        return;
      }

      case "create": {
        const terminal = await registry.create({
          id: request.id,
          sessionId: request.sessionId,
          cwd: request.cwd,
          cols: request.cols,
          rows: request.rows,
          env: request.env,
        });
        await sendResponse(conn.socket, { type: "created", terminal });
        return;
      }

      case "list": {
        const terminals = registry.list(request.sessionId);
        await sendResponse(conn.socket, { type: "terminals", terminals });
        return;
      }

      case "get": {
        const terminal = registry.get(request.id);
        if (!terminal) {
          await sendResponse(conn.socket, {
            type: "error",
            code: "not_found",
            message: "unknown terminal session",
          });
          return;
        }
        await sendResponse(conn.socket, { type: "terminal", terminal });
        return;
      }

      case "snapshot": {
        const snap = registry.snapshot(request.id);
        await sendResponse(conn.socket, {
          type: "snapshot",
          terminal: snap.terminal,
          retained: snap.retained,
          cursor: snap.cursor,
        });
        return;
      }

      case "write": {
        const optionalAttachment = (request as { attachmentId?: string })
          .attachmentId;
        registry.write(
          request.id,
          optionalAttachment,
          request.data,
          request.cols,
          request.rows,
        );
        await sendResponse(conn.socket, { type: "ok" });
        return;
      }

      case "resize": {
        const optionalAttachment = (request as { attachmentId?: string })
          .attachmentId;
        registry.resize(
          request.id,
          optionalAttachment,
          request.cols,
          request.rows,
        );
        await sendResponse(conn.socket, { type: "ok" });
        return;
      }

      case "terminate": {
        registry.terminate(request.id);
        await sendResponse(conn.socket, { type: "ok" });
        return;
      }

      case "detach": {
        registry.detach(request.id, request.attachmentId);
        await sendResponse(conn.socket, { type: "ok" });
        return;
      }

      case "takeover": {
        registry.takeover(request.id, request.attachmentId);
        await sendResponse(conn.socket, { type: "ok" });
        return;
      }

      case "attach": {
        // Perform attach + queue replay frames + register live stream
        // synchronously within one JS turn so live output can never interleave
        // before `replay_complete`.
        const { result, replayFrames, terminal } = registry.attach(
          request.id,
          request.attachmentId,
          request.cursor,
        );
        writeFrameSyncBestEffort(conn.socket, {
          type: "attached",
          terminal,
          role: result.role,
          cols: result.cols,
          rows: result.rows,
          replayFrom: result.replayFrom,
          capped: result.capped,
        });
        for (const frame of replayFrames) {
          writeFrameSyncBestEffort(conn.socket, {
            type: "output",
            id: request.id,
            data: frame.data,
            cursor: frame.cursor,
          });
        }
        writeFrameSyncBestEffort(conn.socket, {
          type: "replay_complete",
          id: request.id,
        });
        if (terminal.finished) {
          writeFrameSyncBestEffort(conn.socket, {
            type: "exited",
            id: request.id,
            code: terminal.exitCode,
          });
        }

        if (conn.stream) {
          removeStream(conn.stream);
        }
        const entry: AttachStreamEntry = {
          streamId: nextStreamId++,
          terminalId: request.id,
          attachmentId: request.attachmentId,
          socket: conn.socket,
        };
        conn.stream = entry;
        let set = streamsByTerminal.get(request.id);
        if (!set) {
          set = new Set();
          streamsByTerminal.set(request.id, set);
        }
        set.add(entry);
        activeStreamByKey.set(`${request.id}\0${request.attachmentId}`, entry);
        return;
      }

      default: {
        await sendResponse(conn.socket, {
          type: "error",
          code: "invalid_request",
          message: "unknown operation",
        });
      }
    }
  };

  const handleFrame = async (
    conn: ConnectionState,
    raw: unknown,
  ): Promise<void> => {
    if (conn.closed) return;
    if (!isRecord(raw) || !tokensMatch(token, raw.token)) {
      conn.closed = true;
      await sendResponse(conn.socket, {
        type: "error",
        code: "unauthorized",
        message: "unauthorized",
      });
      try {
        conn.socket.end();
      } catch {
        conn.socket.destroy();
      }
      return;
    }

    const envelope = raw as unknown as PtyAuthEnvelope;
    if (
      !isRecord(envelope.request) ||
      typeof envelope.request.op !== "string"
    ) {
      await sendResponse(conn.socket, {
        type: "error",
        code: "invalid_request",
        message: "invalid request",
      });
      return;
    }

    try {
      await handleRequest(conn, envelope.request);
    } catch (err) {
      await sendResponse(conn.socket, {
        type: "error",
        message: errorMessage(err),
      });
    }
  };

  if (process.platform !== "win32") {
    const socketDir = dirname(socketPath);
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    safeChmod(socketDir, 0o700);
    rmSync(socketPath, { force: true });
  }

  server = createServer((socket) => {
    const conn: ConnectionState = {
      socket,
      decoder: new FrameDecoder(),
      superseded: false,
      closed: false,
      queue: Promise.resolve(),
    };
    connections.add(conn);

    socket.on("error", () => {
      // Handled via close.
    });

    socket.on("data", (chunk: Buffer) => {
      if (conn.closed) return;
      let frames: unknown[];
      try {
        frames = conn.decoder.push(chunk);
      } catch (err) {
        conn.closed = true;
        writeFrameSyncBestEffort(socket, {
          type: "error",
          code: "invalid_frame",
          message: errorMessage(err),
        });
        socket.end();
        return;
      }
      for (const frame of frames) {
        conn.queue = conn.queue.then(() => handleFrame(conn, frame));
      }
    });

    socket.on("close", () => {
      conn.closed = true;
      connections.delete(conn);
      if (conn.stream) {
        const stream = conn.stream;
        conn.stream = undefined;
        removeStream(stream);
      }
      if (conn.superseded) {
        // Old owner disconnect after takeover is ignored.
        return;
      }
      if (conn === currentOwner) {
        currentOwner = null;
        const now = Date.now();
        if (activeHandoff !== null && now <= activeHandoff.expiresAt) {
          // Keep terminals alive until successor claims or handoff expires.
          return;
        }
        if (!shuttingDown) {
          void shutdownDaemon();
        }
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(socketPath, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  if (process.platform !== "win32") {
    safeChmod(socketPath, 0o600);
  }

  const registration: PtyRegistration = {
    instanceId,
    pid: process.pid,
    protocol: protocolVersion,
    socket: socketPath,
    token,
    features: [...features],
  };

  try {
    writeRegistrationAtomically(registrationPath, registration);
  } catch (err) {
    await shutdownDaemon();
    throw err;
  }

  ownerClaimTimer = setTimeout(() => {
    ownerClaimTimer = null;
    if (!hasEverBeenOwned && currentOwner === null && !shuttingDown) {
      void shutdownDaemon();
    }
  }, ownerClaimMs);

  return {
    instanceId,
    pid: process.pid,
    protocol: protocolVersion,
    socketPath,
    registrationPath,
    token,
    registration,
    registry,
    closed,
    close: shutdownDaemon,
  };
}
