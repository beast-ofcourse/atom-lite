import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import {
  PTY_PROTOCOL_VERSION,
  type PtyHandoffDescriptor,
  type PtyRegistration,
} from "../service/protocol.js";
import { FrameDecoder, writeFrame } from "./codec.js";
import { defaultPtyRegistrationPath } from "./daemon.js";
import type {
  PtyAuthEnvelope,
  PtyRequest,
  PtyResponse,
  TerminalAttachResult,
  TerminalInfo,
  TerminalRetainedFrame,
  TerminalSnapshot,
} from "./protocol.js";

const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_SPAWN_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 25;

export class PtyRpcError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "PtyRpcError";
  }
}

export type PtyAttachStreamEvent =
  | Extract<PtyResponse, { type: "attached" }>
  | Extract<PtyResponse, { type: "output" }>
  | Extract<PtyResponse, { type: "replay_complete" }>
  | Extract<PtyResponse, { type: "resized" }>
  | Extract<PtyResponse, { type: "controller_changed" }>
  | Extract<PtyResponse, { type: "exited" }>;

export interface PtyAttachStreamHandle {
  readonly result: TerminalAttachResult;
  readonly terminal: TerminalInfo;
  readonly replayFrames: TerminalRetainedFrame[];
  readonly closed: Promise<void>;
  onEvent(listener: (event: PtyAttachStreamEvent) => void): () => void;
  close(): void;
}

export interface PtyDaemonClientOptions {
  rpcTimeoutMs?: number;
}

export interface ConnectOrSpawnPtyDaemonOptions {
  stateDir?: string;
  registrationPath?: string;
  handoff?: PtyHandoffDescriptor | null;
  command?: string[];
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  pollIntervalMs?: number;
  rpcTimeoutMs?: number;
  allowSpawn?: boolean;
}

interface PendingOwnerRequest {
  resolve: (response: PtyResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readRawRegistration(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Read and validate `<state>/pty/service.json`.
 * Returns `null` if the file is missing, malformed, or its `protocol` does not
 * match `PTY_PROTOCOL_VERSION`.
 */
export function readPtyRegistration(
  path: string = defaultPtyRegistrationPath(),
): PtyRegistration | null {
  const raw = readRawRegistration(path);
  if (!raw) return null;
  if (raw.protocol !== PTY_PROTOCOL_VERSION) return null;
  if (typeof raw.instanceId !== "string" || !raw.instanceId) return null;
  if (
    typeof raw.pid !== "number" ||
    !Number.isInteger(raw.pid) ||
    raw.pid <= 0
  ) {
    return null;
  }
  if (typeof raw.socket !== "string" || !raw.socket) return null;
  if (typeof raw.token !== "string" || !raw.token) return null;
  if (
    !Array.isArray(raw.features) ||
    !raw.features.every((entry) => typeof entry === "string")
  ) {
    return null;
  }
  return {
    instanceId: raw.instanceId,
    pid: raw.pid,
    protocol: raw.protocol,
    socket: raw.socket,
    token: raw.token,
    features: [...raw.features],
  };
}

function defaultPtyDaemonCommand(): string[] {
  const cliEntry = fileURLToPath(new URL("../cli/main.js", import.meta.url));
  return [process.execPath, cliEntry, "pty-daemon"];
}

function isTransientConnectError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED" || code === "EAGAIN";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class PtyDaemonClient {
  readonly registration: PtyRegistration;
  private readonly rpcTimeoutMs: number;
  private ownerSocket: Socket | null = null;
  private ownerEstablished = false;
  private ownerDecoder: FrameDecoder | null = null;
  private ownerPending: PendingOwnerRequest[] = [];
  private readonly ownerDisconnectListeners = new Set<() => void>();

  constructor(
    registration: PtyRegistration,
    options: PtyDaemonClientOptions = {},
  ) {
    this.registration = registration;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  }

  get isOwnerConnected(): boolean {
    return Boolean(
      this.ownerSocket &&
      !this.ownerSocket.destroyed &&
      this.ownerSocket.writable &&
      this.ownerEstablished,
    );
  }

  onOwnerDisconnect(listener: () => void): () => void {
    this.ownerDisconnectListeners.add(listener);
    return () => {
      this.ownerDisconnectListeners.delete(listener);
    };
  }

  closeOwnerConnection(): void {
    const socket = this.ownerSocket;
    if (!socket) return;
    this.ownerSocket = null;
    this.ownerDecoder = null;
    try {
      socket.destroy();
    } catch {
      // Already closed.
    }
  }

  async ping(): Promise<{
    instanceId: string;
    pid: number;
    protocol: number;
    features: string[];
  }> {
    const response = await this.requestOnce({ op: "ping" });
    if (response.type !== "pong") {
      throw new PtyRpcError(`unexpected response to ping: ${response.type}`);
    }
    return {
      instanceId: response.instanceId,
      pid: response.pid,
      protocol: response.protocol,
      features: response.features,
    };
  }

  async own(
    options: { instanceId?: string; ticket?: string } = {},
  ): Promise<void> {
    if (this.ownerSocket) {
      this.closeOwnerConnection();
    }

    const instanceId = options.instanceId ?? this.registration.instanceId;
    const socket = await this.connectSocket();
    const decoder = new FrameDecoder();
    this.ownerSocket = socket;
    this.ownerDecoder = decoder;
    this.ownerEstablished = false;
    this.ownerPending = [];

    const failPending = (err: Error): void => {
      const waiters = this.ownerPending.splice(0);
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
    };

    socket.on("data", (chunk: Buffer) => {
      let frames: unknown[];
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        failPending(err instanceof Error ? err : new Error(String(err)));
        socket.destroy();
        return;
      }
      for (const raw of frames) {
        const response = raw as PtyResponse;
        const waiter = this.ownerPending.shift();
        if (!waiter) continue;
        clearTimeout(waiter.timer);
        if (response.type === "error") {
          waiter.reject(new PtyRpcError(response.message, response.code));
        } else {
          waiter.resolve(response);
        }
      }
    });

    socket.on("error", (err) => {
      failPending(err);
    });

    socket.on("close", () => {
      if (this.ownerSocket === socket) {
        this.ownerSocket = null;
        this.ownerDecoder = null;
      }
      const wasEstablished = this.ownerEstablished;
      this.ownerEstablished = false;
      failPending(new Error("pty daemon owner connection closed"));
      if (wasEstablished) {
        for (const listener of [...this.ownerDisconnectListeners]) {
          try {
            listener();
          } catch {
            // Isolate listener errors.
          }
        }
      }
    });

    try {
      const response = await this.requestOnOwnerSocket(socket, {
        op: "own",
        instanceId,
        ...(options.ticket !== undefined ? { ticket: options.ticket } : {}),
      });
      if (response.type !== "owned") {
        throw new PtyRpcError(`unexpected response to own: ${response.type}`);
      }
      this.ownerEstablished = true;
    } catch (err) {
      if (this.ownerSocket === socket) {
        this.ownerSocket = null;
        this.ownerDecoder = null;
      }
      socket.destroy();
      throw err;
    }
  }

  async prepareHandoff(): Promise<PtyHandoffDescriptor> {
    const response =
      this.ownerSocket &&
      !this.ownerSocket.destroyed &&
      this.ownerSocket.writable
        ? await this.requestOnOwnerSocket(this.ownerSocket, {
            op: "prepare_handoff",
          })
        : await this.requestOnce({ op: "prepare_handoff" });
    if (response.type !== "handoff") {
      throw new PtyRpcError(
        `unexpected response to prepare_handoff: ${response.type}`,
      );
    }
    return {
      instanceId: this.registration.instanceId,
      ticket: response.ticket,
      expiresAt: response.expiresAt,
    };
  }

  async create(input: {
    id: string;
    sessionId: string;
    cwd: string;
    cols?: number;
    rows?: number;
    env?: Record<string, string>;
  }): Promise<TerminalInfo> {
    const response = await this.requestOnce({
      op: "create",
      id: input.id,
      sessionId: input.sessionId,
      cwd: input.cwd,
      cols: input.cols ?? 80,
      rows: input.rows ?? 24,
      ...(input.env !== undefined ? { env: input.env } : {}),
    });
    if (response.type !== "created") {
      throw new PtyRpcError(`unexpected response to create: ${response.type}`);
    }
    return response.terminal;
  }

  async list(sessionId?: string): Promise<TerminalInfo[]> {
    const response = await this.requestOnce({
      op: "list",
      ...(sessionId !== undefined ? { sessionId } : {}),
    });
    if (response.type !== "terminals") {
      throw new PtyRpcError(`unexpected response to list: ${response.type}`);
    }
    return response.terminals;
  }

  async get(id: string): Promise<TerminalInfo | undefined> {
    try {
      const response = await this.requestOnce({ op: "get", id });
      if (response.type !== "terminal") {
        throw new PtyRpcError(`unexpected response to get: ${response.type}`);
      }
      return response.terminal;
    } catch (err) {
      if (
        err instanceof PtyRpcError &&
        (err.code === "not_found" || err.message === "unknown terminal session")
      ) {
        return undefined;
      }
      throw err;
    }
  }

  async snapshot(id: string): Promise<TerminalSnapshot> {
    const response = await this.requestOnce({ op: "snapshot", id });
    if (response.type !== "snapshot") {
      throw new PtyRpcError(
        `unexpected response to snapshot: ${response.type}`,
      );
    }
    return {
      terminal: response.terminal,
      retained: response.retained,
      cursor: response.cursor,
    };
  }

  async write(
    id: string,
    data: string,
    cols?: number,
    rows?: number,
  ): Promise<void> {
    const response = await this.requestOnce({
      op: "write",
      id,
      data,
      ...(cols !== undefined ? { cols } : {}),
      ...(rows !== undefined ? { rows } : {}),
    });
    if (response.type !== "ok") {
      throw new PtyRpcError(`unexpected response to write: ${response.type}`);
    }
  }

  async resize(id: string, cols: number, rows: number): Promise<void> {
    const response = await this.requestOnce({
      op: "resize",
      id,
      cols,
      rows,
    });
    if (response.type !== "ok") {
      throw new PtyRpcError(`unexpected response to resize: ${response.type}`);
    }
  }

  async terminate(id: string): Promise<void> {
    const response = await this.requestOnce({ op: "terminate", id });
    if (response.type !== "ok") {
      throw new PtyRpcError(
        `unexpected response to terminate: ${response.type}`,
      );
    }
  }

  async detach(id: string, attachmentId: string): Promise<void> {
    const response = await this.requestOnce({
      op: "detach",
      id,
      attachmentId,
    });
    if (response.type !== "ok") {
      throw new PtyRpcError(`unexpected response to detach: ${response.type}`);
    }
  }

  async takeover(id: string, attachmentId: string): Promise<void> {
    const response = await this.requestOnce({
      op: "takeover",
      id,
      attachmentId,
    });
    if (response.type !== "ok") {
      throw new PtyRpcError(
        `unexpected response to takeover: ${response.type}`,
      );
    }
  }

  async shutdown(): Promise<void> {
    const response =
      this.ownerSocket &&
      !this.ownerSocket.destroyed &&
      this.ownerSocket.writable
        ? await this.requestOnOwnerSocket(this.ownerSocket, { op: "shutdown" })
        : await this.requestOnce({ op: "shutdown" });
    if (response.type !== "ok") {
      throw new PtyRpcError(
        `unexpected response to shutdown: ${response.type}`,
      );
    }
  }

  async attach(
    id: string,
    attachmentId: string,
    cursor: number,
    initialListener?: (event: PtyAttachStreamEvent) => void,
  ): Promise<PtyAttachStreamHandle> {
    const socket = await this.connectSocket();
    const decoder = new FrameDecoder();
    const listeners = new Set<(event: PtyAttachStreamEvent) => void>();
    if (initialListener) listeners.add(initialListener);

    let resolveClosed = (): void => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const replayFrames: TerminalRetainedFrame[] = [];
    const bufferedLive: PtyAttachStreamEvent[] = [];
    let attachedFrame: Extract<PtyResponse, { type: "attached" }> | null = null;
    let settled = false;

    const dispatch = (event: PtyAttachStreamEvent): void => {
      if (listeners.size === 0) {
        if (settled) bufferedLive.push(event);
        return;
      }
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // Isolate subscriber errors.
        }
      }
    };

    return await new Promise<PtyAttachStreamHandle>(
      (resolveAttach, rejectAttach) => {
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          socket.destroy();
          rejectAttach(new Error("pty daemon attach timed out"));
        }, this.rpcTimeoutMs);

        const failInitial = (err: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          rejectAttach(err);
        };

        socket.on("data", (chunk: Buffer) => {
          let frames: unknown[];
          try {
            frames = decoder.push(chunk);
          } catch (err) {
            failInitial(err instanceof Error ? err : new Error(String(err)));
            socket.destroy();
            return;
          }
          for (const raw of frames) {
            const response = raw as PtyResponse;
            if (response.type === "error") {
              failInitial(new PtyRpcError(response.message, response.code));
              socket.destroy();
              return;
            }
            if (response.type === "attached") {
              attachedFrame = response;
              dispatch(response);
              continue;
            }
            if (response.type === "output" && !settled) {
              replayFrames.push({
                data: response.data,
                cursor: response.cursor,
              });
              dispatch(response);
              continue;
            }
            if (response.type === "replay_complete" && !settled) {
              dispatch(response);
              if (!attachedFrame) {
                failInitial(
                  new Error("pty daemon sent replay_complete before attached"),
                );
                return;
              }
              const result: TerminalAttachResult = {
                role: attachedFrame.role,
                cols: attachedFrame.cols,
                rows: attachedFrame.rows,
                replayFrom: attachedFrame.replayFrom,
                capped: attachedFrame.capped,
                ...(attachedFrame.terminal.finished
                  ? {
                      finished: true,
                      exitCode: attachedFrame.terminal.exitCode,
                    }
                  : {}),
              };
              const terminal = attachedFrame.terminal;
              settled = true;
              clearTimeout(timer);
              resolveAttach({
                result,
                terminal,
                replayFrames,
                closed,
                onEvent(listener) {
                  listeners.add(listener);
                  if (bufferedLive.length > 0) {
                    const queued = bufferedLive.splice(0);
                    for (const event of queued) {
                      try {
                        listener(event);
                      } catch {
                        // Isolate subscriber errors.
                      }
                    }
                  }
                  return () => {
                    listeners.delete(listener);
                  };
                },
                close() {
                  if (!socket.destroyed) {
                    socket.destroy();
                  }
                },
              });
              continue;
            }
            if (
              response.type === "output" ||
              response.type === "replay_complete" ||
              response.type === "resized" ||
              response.type === "controller_changed" ||
              response.type === "exited"
            ) {
              dispatch(response);
            }
          }
        });

        socket.on("error", (err) => {
          failInitial(err);
        });

        socket.on("close", () => {
          failInitial(
            new Error("pty daemon attach socket closed before replay_complete"),
          );
          resolveClosed();
        });

        const envelope: PtyAuthEnvelope = {
          token: this.registration.token,
          request: { op: "attach", id, attachmentId, cursor },
        };
        void writeFrame(socket, envelope).catch((err) => {
          failInitial(err instanceof Error ? err : new Error(String(err)));
        });
      },
    );
  }

  private connectSocket(): Promise<Socket> {
    return new Promise<Socket>((resolveSocket, rejectSocket) => {
      const socket = createConnection(this.registration.socket);
      const onError = (err: Error): void => {
        socket.off("connect", onConnect);
        rejectSocket(err);
      };
      const onConnect = (): void => {
        socket.off("error", onError);
        resolveSocket(socket);
      };
      socket.once("error", onError);
      socket.once("connect", onConnect);
    });
  }

  private async requestOnOwnerSocket(
    socket: Socket,
    request: PtyRequest,
  ): Promise<PtyResponse> {
    const envelope: PtyAuthEnvelope = {
      token: this.registration.token,
      request,
    };
    return await new Promise<PtyResponse>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        const idx = this.ownerPending.indexOf(waiter);
        if (idx >= 0) this.ownerPending.splice(idx, 1);
        rejectReq(new Error(`pty daemon request timed out: ${request.op}`));
      }, this.rpcTimeoutMs);
      const waiter: PendingOwnerRequest = {
        resolve: resolveReq,
        reject: rejectReq,
        timer,
      };
      this.ownerPending.push(waiter);
      void writeFrame(socket, envelope).catch((err) => {
        const idx = this.ownerPending.indexOf(waiter);
        if (idx >= 0) this.ownerPending.splice(idx, 1);
        clearTimeout(timer);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private async requestOnce(request: PtyRequest): Promise<PtyResponse> {
    const socket = await this.connectSocket();
    const decoder = new FrameDecoder();
    const envelope: PtyAuthEnvelope = {
      token: this.registration.token,
      request,
    };

    return await new Promise<PtyResponse>((resolveReq, rejectReq) => {
      let done = false;
      const finish = (err: Error | null, response?: PtyResponse): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) rejectReq(err);
        else resolveReq(response!);
      };

      const timer = setTimeout(() => {
        finish(new Error(`pty daemon request timed out: ${request.op}`));
      }, this.rpcTimeoutMs);

      socket.on("data", (chunk: Buffer) => {
        let frames: unknown[];
        try {
          frames = decoder.push(chunk);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        if (frames.length === 0) return;
        const response = frames[0] as PtyResponse;
        if (response.type === "error") {
          finish(new PtyRpcError(response.message, response.code));
        } else {
          finish(null, response);
        }
      });

      socket.on("error", (err) => {
        finish(err);
      });

      socket.on("close", () => {
        finish(
          new Error(
            `pty daemon closed socket before responding to ${request.op}`,
          ),
        );
      });

      void writeFrame(socket, envelope).catch((err) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }
}

/**
 * Claim an existing PTY daemon via an active handoff ticket, or spawn a fresh
 * detached `pty-daemon` process and claim ownership. Returns `null` if neither
 * succeeds within `timeoutMs` so the caller can fall back to in-process
 * terminals.
 */
export async function connectOrSpawnPtyDaemon(
  options: ConnectOrSpawnPtyDaemonOptions = {},
): Promise<PtyDaemonClient | null> {
  const registrationPath =
    options.registrationPath ?? defaultPtyRegistrationPath(options.stateDir);
  const timeoutMs = options.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const rpcTimeoutMs =
    options.rpcTimeoutMs ?? Math.max(timeoutMs, DEFAULT_RPC_TIMEOUT_MS);

  // 1. Try handoff claim if an unexpired handoff descriptor was supplied.
  const handoff = options.handoff;
  if (handoff && handoff.expiresAt > Date.now()) {
    const reg = readPtyRegistration(registrationPath);
    if (reg && reg.instanceId === handoff.instanceId) {
      const client = new PtyDaemonClient(reg, {
        rpcTimeoutMs: Math.max(rpcTimeoutMs, 10_000),
      });
      try {
        await client.own({
          instanceId: handoff.instanceId,
          ticket: handoff.ticket,
        });
        return client;
      } catch {
        client.closeOwnerConnection();
      }
    }
  }

  if (options.allowSpawn === false) {
    return null;
  }

  // 2. Spawn a detached `pty-daemon` process and wait for its new registration.
  const previousRaw = readRawRegistration(registrationPath);
  const previousInstanceId =
    typeof previousRaw?.instanceId === "string"
      ? previousRaw.instanceId
      : undefined;

  const command =
    options.command && options.command.length > 0
      ? options.command
      : defaultPtyDaemonCommand();
  const spawnEnv: NodeJS.ProcessEnv = { ...process.env };
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (value === undefined) delete spawnEnv[key];
      else spawnEnv[key] = value;
    }
  }

  let childExited = false;
  let childFailed = false;
  try {
    const child = spawn(command[0]!, command.slice(1), {
      detached: true,
      stdio: "ignore",
      env: spawnEnv,
    });
    child.once("error", () => {
      childFailed = true;
    });
    child.once("exit", () => {
      childExited = true;
    });
    child.unref();
  } catch {
    return null;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = readRawRegistration(registrationPath);
    if (
      raw &&
      typeof raw.instanceId === "string" &&
      raw.instanceId !== previousInstanceId
    ) {
      const reg = readPtyRegistration(registrationPath);
      if (!reg) {
        // Fresh registration has an incompatible protocol version or invalid shape.
        return null;
      }
      const client = new PtyDaemonClient(reg, { rpcTimeoutMs });
      try {
        await client.own({ instanceId: reg.instanceId });
        return client;
      } catch (err) {
        client.closeOwnerConnection();
        if (!isTransientConnectError(err)) {
          return null;
        }
      }
    }
    if (childFailed || childExited) {
      // One final check in case the process wrote registration just before exiting?
      // A healthy pty-daemon stays alive, so an exit means it failed.
      return null;
    }
    await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
  }

  return null;
}
