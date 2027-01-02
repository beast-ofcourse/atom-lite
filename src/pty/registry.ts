import {
  TERMINAL_INPUT_MAX_BYTES,
  TERMINAL_MAX_SESSIONS,
  TERMINAL_OUTPUT_MAX_CHARS,
  TERMINAL_REPLAY_MAX_CHARS,
} from "../service/protocol.js";
import {
  openTerminalProcess,
  type TerminalProcess,
} from "../web/terminal-process.js";
import { TerminalReplayBuffer } from "../web/terminal-replay.js";
import type {
  TerminalAttachmentInfo,
  TerminalAttachResult,
  TerminalInfo,
  TerminalRetainedFrame,
  TerminalRole,
  TerminalSnapshot,
} from "./protocol.js";

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;

export interface TerminalRegistryOptions {
  openTerminal?: typeof openTerminalProcess;
  maxSessions?: number;
  maxOutputChars?: number;
  maxReplayChars?: number;
  maxInputBytes?: number;
  defaultShell?: string;
}

export interface CreateTerminalParams {
  id: string;
  sessionId: string;
  cwd: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
  shell?: string;
}

export interface AttachTerminalOutcome {
  result: TerminalAttachResult;
  replayFrames: TerminalRetainedFrame[];
  terminal: TerminalInfo;
}

export type TerminalRegistryEvent =
  | {
      type: "started";
      sessionId: string;
      id: string;
      terminal: TerminalInfo;
    }
  | {
      type: "output";
      sessionId: string;
      id: string;
      data: string;
      cursor: number;
      capped: boolean;
    }
  | {
      type: "resized";
      sessionId: string;
      id: string;
      cols: number;
      rows: number;
    }
  | {
      type: "controller_changed";
      sessionId: string;
      id: string;
      attachmentId: string | null;
    }
  | {
      type: "exited";
      sessionId: string;
      id: string;
      code: number | null;
    };

interface AttachmentRecord {
  id: string;
  subscriberId?: string;
  role: TerminalRole;
}

interface TerminalRecord {
  id: string;
  sessionId: string;
  process: TerminalProcess;
  pid?: number;
  cols: number;
  rows: number;
  finished: boolean;
  exitCode: number | null;
  capped: boolean;
  outputChars: number;
  cursor: number;
  replay: TerminalReplayBuffer;
  frames: TerminalRetainedFrame[];
  attachments: Map<string, AttachmentRecord>;
  controllerId: string | null;
  processExited: Promise<void>;
  resolveProcessExit: () => void;
  processHasExited: boolean;
}

function clampCols(cols?: number): number {
  if (typeof cols !== "number" || !Number.isFinite(cols)) return DEFAULT_COLS;
  return Math.min(MAX_COLS, Math.max(MIN_COLS, Math.trunc(cols)));
}

function clampRows(rows?: number): number {
  if (typeof rows !== "number" || !Number.isFinite(rows)) return DEFAULT_ROWS;
  return Math.min(MAX_ROWS, Math.max(MIN_ROWS, Math.trunc(rows)));
}

function defaultShellPath(): string {
  return process.platform === "win32"
    ? (process.env.COMSPEC ?? "cmd.exe")
    : (process.env.SHELL ?? "/bin/sh");
}

function toTerminalInfo(record: TerminalRecord): TerminalInfo {
  const attachments: TerminalAttachmentInfo[] = [];
  for (const att of record.attachments.values()) {
    attachments.push({
      id: att.id,
      ...(att.subscriberId !== undefined
        ? { subscriberId: att.subscriberId }
        : {}),
      role: att.role,
    });
  }
  return {
    id: record.id,
    sessionId: record.sessionId,
    ...(record.pid !== undefined ? { pid: record.pid } : {}),
    cols: record.cols,
    rows: record.rows,
    finished: record.finished,
    exitCode: record.exitCode,
    capped: record.capped,
    outputChars: record.outputChars,
    controllerId: record.controllerId,
    attachments,
  };
}

function discardProcess(child: TerminalProcess): void {
  try {
    child.kill();
  } catch {
    // Already terminated.
  }
}

export class TerminalRegistry {
  private readonly terminals = new Map<string, TerminalRecord>();
  private readonly pendingIds = new Set<string>();
  private readonly pendingOpens = new Set<Promise<TerminalProcess>>();
  private readonly listeners = new Set<
    (event: TerminalRegistryEvent) => void
  >();
  private readonly openTerminal: typeof openTerminalProcess;
  private readonly maxSessions: number;
  private readonly maxOutputChars: number;
  private readonly maxReplayChars: number;
  private readonly maxInputBytes: number;
  private readonly defaultShell?: string;
  private disposeGeneration = 0;

  constructor(options: TerminalRegistryOptions = {}) {
    this.openTerminal = options.openTerminal ?? openTerminalProcess;
    this.maxSessions = options.maxSessions ?? TERMINAL_MAX_SESSIONS;
    this.maxOutputChars = options.maxOutputChars ?? TERMINAL_OUTPUT_MAX_CHARS;
    this.maxReplayChars = options.maxReplayChars ?? TERMINAL_REPLAY_MAX_CHARS;
    this.maxInputBytes = options.maxInputBytes ?? TERMINAL_INPUT_MAX_BYTES;
    this.defaultShell = options.defaultShell;
  }

  onEvent(listener: (event: TerminalRegistryEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: TerminalRegistryEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  async create(params: CreateTerminalParams): Promise<TerminalInfo> {
    const { id, sessionId, cwd } = params;
    if (this.terminals.has(id) || this.pendingIds.has(id)) {
      throw new Error("terminal session already exists");
    }
    if (this.liveCount() + this.pendingIds.size >= this.maxSessions) {
      throw new Error("at most four terminal sessions may run at once");
    }

    const cols = clampCols(params.cols);
    const rows = clampRows(params.rows);
    const shell = params.shell ?? this.defaultShell ?? defaultShellPath();
    const env: NodeJS.ProcessEnv = params.env
      ? { ...process.env, ...params.env }
      : { ...process.env };

    const generation = this.disposeGeneration;
    this.pendingIds.add(id);
    const opening = this.openTerminal(shell, { cwd, cols, rows, env });
    this.pendingOpens.add(opening);

    let child: TerminalProcess;
    try {
      child = await opening;
    } finally {
      this.pendingIds.delete(id);
      this.pendingOpens.delete(opening);
    }

    if (this.disposeGeneration !== generation) {
      discardProcess(child);
      throw new Error("terminal registry disposed");
    }
    if (this.terminals.has(id)) {
      discardProcess(child);
      throw new Error("terminal session already exists");
    }
    if (this.liveCount() >= this.maxSessions) {
      discardProcess(child);
      throw new Error("at most four terminal sessions may run at once");
    }

    let resolveProcessExit = (): void => {};
    const processExited = new Promise<void>((resolve) => {
      resolveProcessExit = resolve;
    });

    const record: TerminalRecord = {
      id,
      sessionId,
      process: child,
      pid: child.pid,
      cols,
      rows,
      finished: false,
      exitCode: null,
      capped: false,
      outputChars: 0,
      cursor: 0,
      replay: new TerminalReplayBuffer(this.maxReplayChars),
      frames: [],
      attachments: new Map(),
      controllerId: null,
      processExited,
      resolveProcessExit,
      processHasExited: false,
    };

    this.terminals.set(id, record);

    child.onData((data) => {
      if (record.finished || !data) return;
      if (record.outputChars >= this.maxOutputChars) {
        record.capped = true;
        return;
      }
      const remaining = this.maxOutputChars - record.outputChars;
      const truncated = data.length > remaining;
      const text = truncated ? data.slice(0, remaining) : data;
      if (truncated) {
        record.capped = true;
      }
      if (!text) return;

      record.outputChars += text.length;
      const cursor = ++record.cursor;

      const prevLen = record.replay.length;
      record.replay.append(text);
      const newLen = record.replay.length;
      let trimmedChars = prevLen + text.length - newLen;

      record.frames.push({ data: text, cursor });
      while (trimmedChars > 0 && record.frames.length > 0) {
        const head = record.frames[0]!;
        if (head.data.length <= trimmedChars) {
          trimmedChars -= head.data.length;
          record.frames.shift();
        } else {
          record.frames[0] = {
            data: head.data.slice(trimmedChars),
            cursor: head.cursor,
          };
          trimmedChars = 0;
        }
      }

      this.emit({
        type: "output",
        sessionId: record.sessionId,
        id: record.id,
        data: text,
        cursor,
        capped: record.capped,
      });
    });

    child.onExit((exitCode) => {
      const code = typeof exitCode === "number" ? exitCode : -1;
      record.processHasExited = true;
      record.resolveProcessExit();
      this.finishTerminal(record, code);
    });

    const info = toTerminalInfo(record);
    this.emit({
      type: "started",
      sessionId: record.sessionId,
      id: record.id,
      terminal: info,
    });
    return info;
  }

  list(sessionId?: string): TerminalInfo[] {
    const out: TerminalInfo[] = [];
    for (const record of this.terminals.values()) {
      if (sessionId !== undefined && record.sessionId !== sessionId) continue;
      out.push(toTerminalInfo(record));
    }
    return out;
  }

  get(id: string): TerminalInfo | undefined {
    const record = this.terminals.get(id);
    return record ? toTerminalInfo(record) : undefined;
  }

  snapshot(id: string): TerminalSnapshot {
    const record = this.terminals.get(id);
    if (!record) {
      throw new Error("unknown terminal session");
    }
    return {
      terminal: toTerminalInfo(record),
      retained: record.frames.map((frame) => ({
        data: frame.data,
        cursor: frame.cursor,
      })),
      cursor: record.cursor,
    };
  }

  attach(
    id: string,
    attachmentId: string,
    cursor: number,
    subscriberId?: string,
  ): AttachTerminalOutcome {
    const record = this.terminals.get(id);
    if (!record) {
      throw new Error("unknown terminal session");
    }

    const existing = record.attachments.get(attachmentId);
    let role: TerminalRole;
    if (record.finished) {
      role = "observer";
    } else if (existing) {
      role = existing.role;
      if (subscriberId !== undefined) {
        existing.subscriberId = subscriberId;
      }
    } else {
      if (record.controllerId === null) {
        role = "controller";
        record.controllerId = attachmentId;
      } else {
        role = "observer";
      }
      record.attachments.set(attachmentId, {
        id: attachmentId,
        ...(subscriberId !== undefined ? { subscriberId } : {}),
        role,
      });
    }

    const fromCursor = Number.isFinite(cursor) && cursor >= 0 ? cursor : 0;
    const replayFrames: TerminalRetainedFrame[] = [];
    for (const frame of record.frames) {
      if (frame.cursor > fromCursor) {
        replayFrames.push({ data: frame.data, cursor: frame.cursor });
      }
    }

    const result: TerminalAttachResult = {
      role,
      cols: record.cols,
      rows: record.rows,
      replayFrom: record.cursor,
      capped: record.capped,
      ...(record.finished ? { finished: true, exitCode: record.exitCode } : {}),
    };

    return {
      result,
      replayFrames,
      terminal: toTerminalInfo(record),
    };
  }

  detach(id: string, attachmentId: string, subscriberId?: string): void {
    const record = this.terminals.get(id);
    if (!record) {
      throw new Error("unknown terminal session");
    }
    this.detachFromRecord(record, attachmentId, subscriberId);
  }

  /** Detach without throwing if the terminal was already evicted or removed. */
  detachIfPresent(id: string, attachmentId: string): void {
    const record = this.terminals.get(id);
    if (!record) return;
    this.detachFromRecord(record, attachmentId);
  }

  detachSubscriber(subscriberId: string): void {
    for (const record of this.terminals.values()) {
      let removedAny = false;
      let controllerRemoved = false;
      for (const [attId, att] of [...record.attachments.entries()]) {
        if (att.subscriberId !== subscriberId) continue;
        record.attachments.delete(attId);
        removedAny = true;
        if (record.controllerId === attId) {
          controllerRemoved = true;
        }
      }
      if (!removedAny || !controllerRemoved) continue;
      this.promoteNextController(record);
    }
  }

  takeover(id: string, attachmentId: string, subscriberId?: string): void {
    const record = this.terminals.get(id);
    if (!record || record.finished) {
      throw new Error("unknown terminal session");
    }
    const target = record.attachments.get(attachmentId);
    if (
      !target ||
      (subscriberId !== undefined &&
        target.subscriberId !== undefined &&
        target.subscriberId !== subscriberId)
    ) {
      throw new Error("attachment not found");
    }
    if (record.controllerId === attachmentId) {
      return;
    }
    if (record.controllerId !== null) {
      const previous = record.attachments.get(record.controllerId);
      if (previous) {
        previous.role = "observer";
      }
    }
    target.role = "controller";
    record.controllerId = attachmentId;
    this.emit({
      type: "controller_changed",
      sessionId: record.sessionId,
      id: record.id,
      attachmentId,
    });
  }

  write(
    id: string,
    attachmentId: string | undefined,
    data: string,
    cols?: number,
    rows?: number,
    subscriberId?: string,
  ): void {
    const record = this.terminals.get(id);
    if (!record || record.finished) {
      throw new Error("unknown terminal session");
    }
    if (attachmentId !== undefined) {
      const att = record.attachments.get(attachmentId);
      if (
        record.controllerId !== attachmentId ||
        !att ||
        (subscriberId !== undefined &&
          att.subscriberId !== undefined &&
          att.subscriberId !== subscriberId)
      ) {
        throw new Error(
          "only the controller attachment may write to this terminal",
        );
      }
    }
    if (Buffer.byteLength(data, "utf8") > this.maxInputBytes) {
      throw new Error("terminal input exceeds 64 KiB");
    }
    if (
      (cols !== undefined && cols !== record.cols) ||
      (rows !== undefined && rows !== record.rows)
    ) {
      throw new Error("input size does not match the canonical terminal size");
    }
    record.process.write(data);
  }

  resize(
    id: string,
    attachmentId: string | undefined,
    cols: number,
    rows: number,
    subscriberId?: string,
  ): { cols: number; rows: number } {
    const record = this.terminals.get(id);
    if (!record || record.finished) {
      throw new Error("unknown terminal session");
    }
    if (attachmentId !== undefined) {
      const att = record.attachments.get(attachmentId);
      if (
        record.controllerId !== attachmentId ||
        !att ||
        (subscriberId !== undefined &&
          att.subscriberId !== undefined &&
          att.subscriberId !== subscriberId)
      ) {
        throw new Error(
          "only the controller attachment may resize this terminal",
        );
      }
    }
    const nextCols = clampCols(cols);
    const nextRows = clampRows(rows);
    record.process.resize(nextCols, nextRows);
    record.cols = nextCols;
    record.rows = nextRows;
    this.emit({
      type: "resized",
      sessionId: record.sessionId,
      id: record.id,
      cols: nextCols,
      rows: nextRows,
    });
    return { cols: nextCols, rows: nextRows };
  }

  terminate(id: string): void {
    const record = this.terminals.get(id);
    if (!record) {
      throw new Error("unknown terminal session");
    }
    if (record.finished) return;
    discardProcess(record.process);
    if (!record.finished) {
      this.finishTerminal(record, null);
    }
  }

  terminateSession(sessionId: string): void {
    for (const record of [...this.terminals.values()]) {
      if (record.sessionId !== sessionId || record.finished) continue;
      this.terminate(record.id);
    }
  }

  liveCount(sessionId?: string): number {
    let count = 0;
    for (const record of this.terminals.values()) {
      if (record.finished) continue;
      if (sessionId !== undefined && record.sessionId !== sessionId) continue;
      count += 1;
    }
    return count;
  }

  attachedSubscriberIds(id: string): string[] {
    const record = this.terminals.get(id);
    if (!record) return [];
    const seen = new Set<string>();
    for (const att of record.attachments.values()) {
      if (att.subscriberId !== undefined) {
        seen.add(att.subscriberId);
      }
    }
    return [...seen];
  }

  disposeAll(): void {
    this.disposeGeneration += 1;
    for (const record of [...this.terminals.values()]) {
      if (record.finished) continue;
      discardProcess(record.process);
      if (!record.finished) {
        this.finishTerminal(record, null);
      }
    }
  }

  /**
   * Wait briefly for any killed OS child processes to exit, escalating to
   * SIGKILL if a real child process ignores SIGTERM/SIGHUP.
   */
  async waitForProcessExits(timeoutMs = 1000): Promise<void> {
    const pendingOpens = [...this.pendingOpens];
    if (pendingOpens.length > 0) {
      await Promise.allSettled(pendingOpens);
    }
    const stillRunning = [...this.terminals.values()].filter(
      (record) => !record.processHasExited && record.pid !== undefined,
    );
    if (stillRunning.length === 0) return;

    const allExited = Promise.all(stillRunning.map((r) => r.processExited));
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        allExited,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    for (const record of stillRunning) {
      if (!record.processHasExited && record.pid !== undefined) {
        try {
          process.kill(record.pid, "SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    }
  }

  private detachFromRecord(
    record: TerminalRecord,
    attachmentId: string,
    subscriberId?: string,
  ): void {
    const att = record.attachments.get(attachmentId);
    if (!att) return;
    if (
      subscriberId !== undefined &&
      att.subscriberId !== undefined &&
      att.subscriberId !== subscriberId
    ) {
      return;
    }
    record.attachments.delete(attachmentId);
    if (record.controllerId === attachmentId) {
      this.promoteNextController(record);
    }
  }

  private promoteNextController(record: TerminalRecord): void {
    if (record.finished) {
      record.controllerId = null;
      return;
    }
    const next = record.attachments.values().next().value as
      AttachmentRecord | undefined;
    if (next) {
      next.role = "controller";
      record.controllerId = next.id;
    } else {
      record.controllerId = null;
    }
    this.emit({
      type: "controller_changed",
      sessionId: record.sessionId,
      id: record.id,
      attachmentId: record.controllerId,
    });
  }

  private finishTerminal(record: TerminalRecord, code: number | null): void {
    if (record.finished) return;
    record.finished = true;
    record.exitCode = code;
    record.controllerId = null;
    record.attachments.clear();
    this.emit({
      type: "exited",
      sessionId: record.sessionId,
      id: record.id,
      code,
    });
    const finished = [...this.terminals.values()].filter((t) => t.finished);
    while (finished.length > this.maxSessions) {
      const oldest = finished.shift();
      if (oldest && oldest.id !== record.id) {
        this.terminals.delete(oldest.id);
      }
    }
  }
}
