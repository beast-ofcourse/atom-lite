import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { userConfigDir } from "../config/paths.js";
import { terminateProcessTree, type ShellConfig } from "../security/process.js";
import {
  isSupervisedProcessRunning,
  readSupervised,
  spawnSupervised,
  supervisedFromParams,
  supervisedParams,
  supervisedReader,
  terminateSupervised,
  waitSupervised,
  type SupervisedProcess,
} from "./supervised-process.js";
import {
  lostSubagentEnvelope,
  type SubagentEnvelope,
} from "./subagent-envelope.js";
import { errorCode, errorMessage } from "./error-info.js";
import { subagentViews, type SubagentView } from "./subagent-view.js";

const OUTPUT_DIR = join(tmpdir(), "atom-lite-task-output");

export function writeOutputFile(output: string, label: string): string {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const path = join(OUTPUT_DIR, `${label}-${randomUUID()}.log`);
  writeFileSync(path, output);
  return path;
}

function deleteOutputFile(outputPath: string | undefined): void {
  if (!outputPath || !existsSync(outputPath)) return;
  try {
    unlinkSync(outputPath);
  } catch {
    // A concurrent reader may already have removed it.
  }
}

export type BackgroundTaskStatus =
  "running" | "completed" | "failed" | "cancelled" | "timed_out" | "lost";

export type JobKind = "shell" | "subagent" | "image" | "codemode";

export interface RecoveryDescriptor {
  kind: JobKind;
  id: string;
  params?: Record<string, unknown>;
}

export interface BackgroundTask {
  id: string;
  type: JobKind;
  command: string;
  title?: string;
  status: BackgroundTaskStatus;
  output: string;
  error?: string;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  truncated: boolean;
  outputPath?: string;
  path?: string;
  model?: string;
  childSessionID?: string;
  agent?: string;
  description?: string;
  metadata?: Record<string, unknown>;
  recovery?: RecoveryDescriptor;
  envelope?: SubagentEnvelope;
  /** Round counter for multi-round jobs (subagents start at 1). */
  round?: number;
  /** Effective wall-clock timeout of this job, or null when disabled. */
  timeoutMs?: number | null;
}

export interface AdoptShellOptions {
  /**
   * Receives the settled record instead of the manager-wide onComplete callback.
   * Returning false falls back to the manager-wide callback.
   */
  onComplete?: (task: BackgroundTask) => boolean | void;
}

export interface ForegroundShellHost {
  adopt(
    command: string,
    child: ReturnType<typeof spawn>,
    priorOutput: string,
    startedAt: number,
    options?: AdoptShellOptions,
  ): BackgroundTask;
  registerForegroundShell(handoff: () => boolean): () => void;
}

export interface ForegroundShellHandoffOutcome {
  backgrounded: number;
  failed: number;
}

export interface StartJobInput {
  kind: JobKind;
  run: () => Promise<string>;
  id?: string;
  startedAt?: number;
  title?: string;
  command?: string;
  path?: string;
  model?: string;
  childSessionID?: string;
  agent?: string;
  description?: string;
  metadata?: Record<string, unknown>;
  recovery?: RecoveryDescriptor;
  round?: number;
  cancel?: (reason?: JobCancelReason) => void;
  /** Per-job wall-clock timeout; null disables it, undefined uses the manager default. */
  timeoutMs?: number | null;
  /** Check the shared background job cap before creating the record. */
  enforceCapacity?: boolean;
}

export type JobRecoverer = (descriptor: RecoveryDescriptor) => Promise<string>;
export type JobCancelReason = "timeout";

export type JobProducer = (
  params: Record<string, unknown>,
  registerCancel: (cancel: (reason?: JobCancelReason) => void) => void,
  fields?: Partial<StartJobInput>,
  context?: Record<string, unknown>,
) => Promise<string>;
export interface BackgroundFollowupInput {
  prompt: string;
  agent?: string;
  model?: string;
  context?: Record<string, unknown>;
}
export interface JobControl {
  apply?(id: string): Promise<unknown>;
  discard?(id: string): Promise<unknown>;
  followup?(id: string, input: BackgroundFollowupInput): Promise<unknown>;
}
export type JobPreflight = (
  params: Record<string, unknown>,
  fields?: Partial<StartJobInput>,
  context?: Record<string, unknown>,
) => void | Promise<void>;

interface InternalTask extends BackgroundTask {
  child: ReturnType<typeof spawn> | null;
  timer: NodeJS.Timeout | null;
  waiters: Array<(t: BackgroundTask) => void>;
  cancelJob?: (reason?: JobCancelReason) => void;
  supervised?: SupervisedProcess;
  pollTimer?: NodeJS.Timeout;
  onComplete?: (task: BackgroundTask) => boolean | void;
}

export interface WaitOutcome {
  task?: BackgroundTask;
  timedOut: boolean;
}

export interface TaskStore {
  load(): BackgroundTask[];
  save(task: BackgroundTask): void;
  remove(id: string): void;
}

export function createTaskStore(
  namespace: string,
  baseDir = join(userConfigDir(), "background-tasks"),
): TaskStore {
  const dir = baseDir;
  const key = createHash("sha256").update(namespace).digest("hex").slice(0, 16);
  const path = join(dir, `${key}.json`);
  // Atomic replace: a crash mid-write leaves the previous file intact
  // instead of corrupt JSON that load() would silently discard.
  const writeAll = (records: BackgroundTask[]): void => {
    mkdirSync(dir, { recursive: true });
    const tmp = `${path}.tmp-${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(records));
    renameSync(tmp, path);
  };
  return {
    load() {
      if (!existsSync(path)) return [];
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        return Array.isArray(parsed) ? (parsed as BackgroundTask[]) : [];
      } catch {
        return [];
      }
    },
    save(task) {
      const all = this.load().filter((t) => t.id !== task.id);
      all.push(task);
      // Bound finished records only. Dropping by total count would evict
      // still-running records (and delete their live output files) once
      // more than MAX_FINISHED shorter jobs finish around them.
      const finished = all.filter(
        (t) => t.status !== "running" && !hasPendingWorktree(t),
      );
      const dropped = finished.slice(
        0,
        Math.max(0, finished.length - MAX_FINISHED),
      );
      for (const record of dropped) deleteOutputFile(record.outputPath);
      const droppedIds = new Set(dropped.map((t) => t.id));
      writeAll(all.filter((t) => !droppedIds.has(t.id)));
    },
    remove(id) {
      if (!existsSync(path)) return;
      const all = this.load();
      const removed = all.find((t) => t.id === id);
      deleteOutputFile(removed?.outputPath);
      writeAll(all.filter((t) => t.id !== id));
    },
  };
}

export const DEFAULT_MAX_CONCURRENT = 10;
const MAX_TIMER_MS = 2_147_483_647;
export const DEFAULT_JOB_TIMEOUT_MS = 10 * 60 * 1000;
const TIMEOUT_SETTLE_GRACE_MS = 5000;
const OUTPUT_CAP = 30_000;

/** setTimeout overflows above 2^31-1 and fires after ~1ms; clamp instead. */
function clampTimer(ms: number): number {
  return Math.min(Math.max(1, Math.floor(ms)), MAX_TIMER_MS);
}

function hasPendingWorktree(task: Pick<BackgroundTask, "envelope">): boolean {
  return task.envelope?.worktree?.state === "pending";
}
/**
 * Finished task records are kept so the `task` tool can report status, but
 * they are bounded: `start()` prunes the oldest finished records so long
 * sessions cannot grow the manager's memory without limit.
 */
const MAX_FINISHED = 32;

export interface BackgroundTaskManagerOptions {
  /** Wall-clock job limit. Defaults to DEFAULT_JOB_TIMEOUT_MS. */
  jobTimeoutMs?: number;
  /** Max running background jobs. Defaults to DEFAULT_MAX_CONCURRENT. */
  maxConcurrent?: number;
  /** Shell settings applied to shell jobs started without an explicit config. */
  shell?: ShellConfig;
}

export class BackgroundTaskManager {
  readonly jobTimeoutMs: number;
  readonly maxConcurrent: number;
  private readonly shellConfig?: ShellConfig;
  private tasks = new Map<string, InternalTask>();
  private counter = 0;
  private completedQueue: string[] = [];
  private onComplete?: (task: BackgroundTask) => void;
  private foregroundShellHandoffs = new Set<() => boolean>();
  private subscribers = new Set<(views: SubagentView[]) => void>();
  private store?: TaskStore;
  private recoverers = new Map<JobKind, JobRecoverer>();
  private producers = new Map<JobKind, JobProducer>();
  private preflights = new Map<JobKind, JobPreflight>();
  private controls = new Map<JobKind, JobControl>();

  constructor(options: BackgroundTaskManagerOptions = {}) {
    this.jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    this.maxConcurrent = Math.max(
      1,
      Math.floor(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT),
    );
    this.shellConfig = options.shell;
  }

  setOnComplete(callback: (task: BackgroundTask) => void): void {
    this.onComplete = callback;
  }

  registerForegroundShell(handoff: () => boolean): () => void {
    this.foregroundShellHandoffs.add(handoff);
    return () => this.foregroundShellHandoffs.delete(handoff);
  }

  handoffForegroundShells(): ForegroundShellHandoffOutcome {
    let backgrounded = 0;
    let failed = 0;
    for (const handoff of [...this.foregroundShellHandoffs]) {
      try {
        if (handoff()) backgrounded++;
      } catch {
        failed++;
      }
    }
    return { backgrounded, failed };
  }

  subscribe(listener: (views: SubagentView[]) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  private notify(): void {
    if (this.subscribers.size === 0) return;
    const views = subagentViews(this.list());
    for (const listener of this.subscribers) {
      try {
        listener(views);
      } catch {
        // Subscriber failures must never break the job that caused them.
      }
    }
  }

  registerRecovery(kind: JobKind, recoverer: JobRecoverer): void {
    this.recoverers.set(kind, recoverer);
  }

  registerProducer(
    kind: JobKind,
    producer: JobProducer,
    preflight?: JobPreflight,
  ): void {
    this.producers.set(kind, producer);
    if (preflight) this.preflights.set(kind, preflight);
    else this.preflights.delete(kind);
  }

  hasProducer(kind: JobKind): boolean {
    return this.producers.has(kind);
  }

  /** Post-completion actions a produced job kind exposes (apply, discard). */
  registerControl(kind: JobKind, control: JobControl): void {
    this.controls.set(kind, control);
  }

  controlFor(kind: JobKind): JobControl | undefined {
    return this.controls.get(kind);
  }

  /** Capacity for externally started work: background shell commands and
   * produced jobs (subagents, images). Internal tracking jobs created via
   * startJob directly (Code Mode foreground waits, goal review) are
   * exempt — they wrap work the caller already owns. */
  private assertCapacity(protectId?: string): void {
    this.prune(MAX_FINISHED, protectId);
    const running = [...this.tasks.values()].filter(
      (t) => t.status === "running",
    ).length;
    if (running >= this.maxConcurrent) {
      throw new Error("too many background tasks");
    }
  }

  /** Persistence is best-effort: a failed save must never break settling,
   * block waiters, or crash the host via an observer exception. The
   * in-memory record stays canonical for the life of the process. */
  private persist(record: BackgroundTask): void {
    try {
      this.store?.save(record);
    } catch {
      // Store unavailable (disk full, permissions); job state still settles.
    }
  }

  async preflightProducedJob(
    kind: JobKind,
    params: Record<string, unknown> = {},
    fields: Partial<StartJobInput> = {},
    context?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.producers.has(kind)) {
      throw new Error(`NO_PRODUCER_FOR_${kind}`);
    }
    const preflight = this.preflights.get(kind);
    if (!preflight) return;
    await preflight(params, fields, context);
  }

  startProducedJob(
    kind: JobKind,
    params: Record<string, unknown> = {},
    fields: Partial<StartJobInput> = {},
    context?: Record<string, unknown>,
    options: { timeoutMs?: number | null } = {},
  ): BackgroundTask {
    const producer = this.producers.get(kind);
    if (!producer) throw new Error(`NO_PRODUCER_FOR_${kind}`);
    // Check capacity before creating the job record or invoking the producer
    // so a rejected start has no side effects (no model call, no child process).
    this.assertCapacity();
    const id = `bg-${++this.counter}`;
    let cancelWork: ((reason?: JobCancelReason) => void) | undefined;
    let cancelRequested = false;
    let cancelReason: JobCancelReason | undefined;
    const requestCancel = (reason?: JobCancelReason): void => {
      cancelRequested = true;
      cancelReason = reason ?? cancelReason;
      cancelWork?.(reason ?? cancelReason);
    };
    let resolveWork!: (output: string) => void;
    let rejectWork!: (reason: unknown) => void;
    const work = new Promise<string>((resolve, reject) => {
      resolveWork = resolve;
      rejectWork = reject;
    });
    const task = this.startJob({
      ...fields,
      id,
      kind,
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
      recovery: { kind, id, params },
      cancel: (reason) => requestCancel(reason),
      run: () => work,
    });
    const runContext: Record<string, unknown> = {
      ...(context ?? {}),
      taskId: id,
    };
    try {
      const started = producer(
        params,
        (cancel) => {
          cancelWork = cancel;
          if (cancelRequested) cancel(cancelReason);
        },
        fields,
        runContext,
      );
      Promise.resolve(started).then(resolveWork, rejectWork);
    } catch (err) {
      rejectWork(err);
    }
    return task;
  }

  switchStore(store: TaskStore): void {
    this.cancelAll();
    this.tasks.clear();
    this.setStore(store);
  }

  setStore(store: TaskStore): void {
    this.store = store;
    for (const record of store.load()) {
      const sequence = Number(record.id.replace("bg-", ""));
      if (Number.isFinite(sequence) && sequence > this.counter) {
        this.counter = sequence;
      }
      // A corrupt store with duplicate ids must not crash restore or
      // double-register watchers; the first record wins.
      if (this.tasks.has(record.id)) continue;
      if (record.status !== "running") {
        this.recordRestored(record);
        continue;
      }
      const supervised =
        record.type === "shell"
          ? supervisedFromParams(record.recovery?.params)
          : undefined;
      if (supervised) {
        const task: InternalTask = {
          ...record,
          child: null,
          timer: null,
          waiters: [],
        };
        this.tasks.set(record.id, task);
        this.reattachSupervised(task, supervised);
        continue;
      }
      const descriptor = record.recovery ?? {
        kind: record.type,
        id: record.id,
      };
      // Code Mode and subagents have no resume path: a job running when the
      // process stopped is reported as lost, its record intact, never replayed.
      if (record.type === "codemode" || record.type === "subagent") {
        record.status = "lost";
        record.error = "PROCESS_LOST_ON_RESTART";
        record.finishedAt = Date.now();
        record.durationMs = Math.max(0, record.finishedAt - record.startedAt);
        if (record.type === "subagent") {
          record.envelope = lostSubagentEnvelope(record);
        }
        this.persist(record);
        this.recordRestored(record);
        continue;
      }
      const recoverer = this.recoverers.get(descriptor.kind);
      if (!recoverer) {
        record.status = "cancelled";
        record.error = "PROCESS_LOST_ON_RESTART";
        record.finishedAt = record.startedAt;
        record.durationMs = 0;
        this.persist(record);
        this.recordRestored(record);
        continue;
      }
      let resume!: (value: string) => void;
      let abandon!: (reason: unknown) => void;
      const run = new Promise<string>((resolve, reject) => {
        resume = resolve;
        abandon = reject;
      });
      this.startJob({
        kind: record.type,
        id: record.id,
        startedAt: record.startedAt,
        title: record.title,
        command: record.command,
        path: record.path,
        model: record.model,
        childSessionID: record.childSessionID,
        agent: record.agent,
        description: record.description,
        metadata: record.metadata,
        ...(record.timeoutMs !== undefined
          ? { timeoutMs: record.timeoutMs }
          : {}),
        ...(record.round !== undefined ? { round: record.round } : {}),
        recovery: descriptor,
        run: () => run,
      });
      void Promise.resolve()
        .then(() => recoverer(descriptor))
        .then(resume, abandon);
    }
    this.notify();
  }

  private recordRestored(record: BackgroundTask): void {
    this.tasks.set(record.id, {
      ...record,
      child: null,
      timer: null,
      waiters: [],
    });
  }

  private prune(maxFinished: number = MAX_FINISHED, protectId?: string): void {
    const finished: string[] = [];
    for (const [id, t] of this.tasks) {
      if (
        id !== protectId &&
        t.status !== "running" &&
        !hasPendingWorktree(t)
      ) {
        finished.push(id);
      }
    }
    let excess = finished.length - maxFinished;
    if (excess <= 0) return;
    // Map iteration is insertion-ordered, so this prunes the oldest.
    for (const id of finished) {
      if (excess <= 0) break;
      this.tasks.delete(id);
      this.store?.remove(id);
      excess--;
    }
  }

  start(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    shellConfig?: ShellConfig,
  ): BackgroundTask {
    this.assertCapacity();
    const id = `bg-${++this.counter}`;
    const descriptor = spawnSupervised(
      command,
      cwd,
      env,
      join(tmpdir(), "atom-lite-supervised"),
      shellConfig ?? this.shellConfig,
    );
    const task: InternalTask = {
      id,
      type: "shell",
      command,
      status: "running",
      output: "",
      exitCode: null,
      signal: null,
      startedAt: descriptor.startedAt,
      truncated: false,
      timeoutMs: this.jobTimeoutMs,
      supervised: descriptor,
      recovery: {
        kind: "shell",
        id,
        params: supervisedParams(descriptor),
      },
      child: null,
      timer: null,
      waiters: [],
    };
    this.tasks.set(id, task);
    this.attachSupervised(task, descriptor);
    const snapshot = this.snapshot(task);
    this.persist(snapshot);
    this.notify();
    return snapshot;
  }

  /**
   * Takes over a process already started by the foreground bash tool. The
   * caller has captured output up to this point; this manager streams and
   * settles everything the process writes afterwards.
   */
  adopt(
    command: string,
    child: ReturnType<typeof spawn>,
    priorOutput: string,
    startedAt: number,
    options: AdoptShellOptions = {},
  ): BackgroundTask {
    // No capacity check: the command is already running in the foreground,
    // so refusing adoption would orphan it. Retention still prunes.
    this.prune();
    const id = `bg-${++this.counter}`;
    const task: InternalTask = {
      id,
      type: "shell",
      command,
      status: "running",
      output: "",
      exitCode: null,
      signal: null,
      startedAt,
      truncated: priorOutput.length > OUTPUT_CAP,
      timeoutMs: this.jobTimeoutMs,
      child: null,
      timer: null,
      waiters: [],
      ...(options.onComplete ? { onComplete: options.onComplete } : {}),
    };
    this.tasks.set(id, task);
    this.attach(task, child, priorOutput);
    const snapshot = this.snapshot(task);
    this.persist(snapshot);
    this.notify();
    return snapshot;
  }

  startJob(input: StartJobInput): BackgroundTask {
    if (input.enforceCapacity) this.assertCapacity();
    this.prune();
    const id = input.id ?? `bg-${++this.counter}`;
    if (input.id && this.tasks.has(id)) {
      // Overwriting a live entry would orphan the earlier job: its timer,
      // waiters, and completion callback would settle a task the manager
      // no longer tracks.
      throw new Error(`duplicate background job id "${id}"`);
    }
    const sequence = Number(id.replace("bg-", ""));
    if (Number.isFinite(sequence) && sequence > this.counter) {
      this.counter = sequence;
    }
    const timeoutMs =
      input.timeoutMs === undefined ? this.jobTimeoutMs : input.timeoutMs;
    const task: InternalTask = {
      id,
      type: input.kind,
      command: input.command ?? input.title ?? input.description ?? input.kind,
      title: input.title,
      status: "running",
      output: "",
      exitCode: null,
      signal: null,
      startedAt: input.startedAt ?? Date.now(),
      truncated: false,
      path: input.path,
      model: input.model,
      childSessionID: input.childSessionID,
      agent: input.agent,
      description: input.description,
      metadata: input.metadata,
      round: input.round ?? (input.kind === "subagent" ? 1 : undefined),
      timeoutMs,
      recovery: input.recovery ? { ...input.recovery, id } : undefined,
      child: null,
      timer: null,
      waiters: [],
    };
    this.tasks.set(id, task);
    const outputPath = writeOutputFile("", id);
    task.outputPath = outputPath;
    this.beginRun(task, {
      kind: input.kind,
      run: input.run,
      cancel: input.cancel,
    });
    this.persist(this.snapshot(task));
    this.notify();
    return this.snapshot(task);
  }

  private beginRun(
    task: InternalTask,
    input: {
      kind: JobKind;
      run: () => Promise<string>;
      cancel?: (reason?: JobCancelReason) => void;
    },
  ): void {
    const outputPath = task.outputPath!;
    const timeoutMs =
      task.timeoutMs === undefined ? this.jobTimeoutMs : task.timeoutMs;
    let active = true;
    let timedOut = false;
    let timeoutFallback: NodeJS.Timeout | undefined;
    const clearTimeoutFallback = (): void => {
      if (timeoutFallback) clearTimeout(timeoutFallback);
      timeoutFallback = undefined;
    };
    task.cancelJob = () => {
      active = false;
      clearTimeoutFallback();
      input.cancel?.();
    };
    // Code Mode jobs have no wall-clock kill; they run until the script
    // ends, are cancelled, or the process stops.
    if (input.kind !== "codemode" && timeoutMs !== null) {
      task.timer = setTimeout(() => {
        if (!active) return;
        timedOut = true;
        input.cancel?.("timeout");
        // Give the producer a bounded window to abort its work and record a
        // final envelope before the job settles as timed out.
        timeoutFallback = setTimeout(() => {
          if (!active) return;
          active = false;
          this.settle(task, "timed_out", null, "TIMEOUT", "TIMEOUT");
        }, TIMEOUT_SETTLE_GRACE_MS);
        timeoutFallback.unref();
      }, clampTimer(timeoutMs));
      task.timer.unref();
    }

    Promise.resolve()
      .then(input.run)
      .then(
        (output) => {
          if (!active) return;
          active = false;
          clearTimeoutFallback();
          this.recordOutput(task, output, outputPath);
          if (timedOut) {
            this.settle(task, "timed_out", null, "TIMEOUT", "TIMEOUT");
            return;
          }
          this.settle(task, "completed", 0, null);
        },
        (err) => {
          if (!active) return;
          active = false;
          clearTimeoutFallback();
          const message = errorMessage(err);
          const code = errorCode(err) ?? "JOB_FAILED";
          const failureOutput =
            err &&
            typeof err === "object" &&
            typeof (err as { output?: unknown }).output === "string"
              ? (err as { output: string }).output
              : `JOB_FAILED: ${message}`;
          this.recordOutput(task, failureOutput, outputPath);
          this.settle(
            task,
            timedOut ? "timed_out" : "failed",
            null,
            timedOut ? "TIMEOUT" : null,
            timedOut ? "TIMEOUT" : code,
          );
        },
      );
  }

  /** Reset a settled task record for another round without starting it. */
  reopen(id: string): BackgroundTask | undefined {
    const task = this.tasks.get(id);
    if (!task || task.status === "running") return undefined;
    this.assertCapacity(id);
    this.resetForReopen(task);
    const snapshot = this.snapshot(task);
    this.persist(snapshot);
    this.notify();
    return snapshot;
  }

  /**
   * Reopen a settled task and immediately run another round under the same id.
   * Capacity is checked before any record mutation.
   */
  reopenProducedJob(
    id: string,
    run: (
      registerCancel: (cancel: (reason?: JobCancelReason) => void) => void,
    ) => Promise<string>,
  ): BackgroundTask {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`background job "${id}" not found`);
    if (task.status === "running") {
      throw new Error(`background job "${id}" is already running`);
    }
    this.assertCapacity(id);
    this.resetForReopen(task);
    let cancelWork: ((reason?: JobCancelReason) => void) | undefined;
    let cancelRequested = false;
    let cancelReason: JobCancelReason | undefined;
    const requestCancel = (reason?: JobCancelReason): void => {
      cancelRequested = true;
      cancelReason = reason ?? cancelReason;
      cancelWork?.(reason ?? cancelReason);
    };
    let resolveWork!: (output: string) => void;
    let rejectWork!: (reason: unknown) => void;
    const work = new Promise<string>((resolve, reject) => {
      resolveWork = resolve;
      rejectWork = reject;
    });
    this.beginRun(task, {
      kind: task.type,
      run: () => work,
      cancel: (reason) => requestCancel(reason),
    });
    const snapshot = this.snapshot(task);
    this.persist(snapshot);
    this.notify();
    try {
      const started = run((cancel) => {
        cancelWork = cancel;
        if (cancelRequested) cancel(cancelReason);
      });
      Promise.resolve(started).then(resolveWork, rejectWork);
    } catch (err) {
      rejectWork(err);
    }
    return snapshot;
  }

  private resetForReopen(task: InternalTask): void {
    if (task.timer) clearTimeout(task.timer);
    task.timer = null;
    if (task.pollTimer) clearInterval(task.pollTimer);
    task.pollTimer = undefined;
    task.cancelJob = undefined;
    task.status = "running";
    task.finishedAt = undefined;
    task.durationMs = undefined;
    task.error = undefined;
    task.exitCode = null;
    task.signal = null;
    task.round = (task.round ?? 1) + 1;
    task.waiters = [];
    this.completedQueue = this.completedQueue.filter((id) => id !== task.id);
  }

  private attachSupervised(
    task: InternalTask,
    descriptor: SupervisedProcess,
  ): void {
    task.outputPath = descriptor.outputPath;
    this.watchSupervised(task, descriptor);
    this.armTimeout(task, descriptor);
  }

  private reattachSupervised(
    task: InternalTask,
    descriptor: SupervisedProcess,
  ): void {
    task.outputPath = descriptor.outputPath;
    task.supervised = descriptor;
    if (!isSupervisedProcessRunning(descriptor)) {
      const current = readSupervised(descriptor);
      this.applyOutput(task, current.output, descriptor.outputPath);
      if (current.code === null) {
        this.settle(task, "cancelled", null, null, "PROCESS_LOST_ON_RESTART");
      } else {
        this.settle(
          task,
          current.code === 0 ? "completed" : "failed",
          current.code,
          null,
          current.code === 0 ? undefined : "COMMAND_FAILED",
        );
      }
      return;
    }
    this.watchSupervised(task, descriptor);
    this.armTimeout(task, descriptor);
  }

  private armTimeout(task: InternalTask, descriptor: SupervisedProcess): void {
    task.timer = setTimeout(
      () => {
        terminateSupervised(descriptor, "SIGTERM");
        setTimeout(
          () => terminateSupervised(descriptor, "SIGKILL"),
          1000,
        ).unref();
        this.settle(task, "timed_out", null, "SIGTERM", "TIMEOUT");
      },
      clampTimer(task.timeoutMs ?? this.jobTimeoutMs),
    );
    task.timer.unref();
  }

  private watchSupervised(
    task: InternalTask,
    descriptor: SupervisedProcess,
  ): void {
    const readDelta = supervisedReader(descriptor);
    task.pollTimer = setInterval(() => {
      this.appendOutput(task, readDelta(), descriptor.outputPath);
    }, 100);
    task.pollTimer.unref();
    void waitSupervised(descriptor).then((result) => {
      if (task.status !== "running") return;
      this.applyOutput(task, result.output, descriptor.outputPath);
      this.settle(
        task,
        result.code === 0 ? "completed" : "failed",
        result.code,
        null,
        result.code === 0 ? undefined : "COMMAND_FAILED",
      );
    });
  }

  private appendOutput(
    task: InternalTask,
    text: string,
    outputPath: string,
  ): void {
    if (!text || task.status !== "running") return;
    task.outputPath = outputPath;
    if (task.output.length + text.length > OUTPUT_CAP) {
      task.truncated = true;
      task.output += text.slice(
        0,
        Math.max(0, OUTPUT_CAP - task.output.length),
      );
    } else {
      task.output += text;
    }
  }

  private applyOutput(
    task: InternalTask,
    output: string,
    outputPath: string,
  ): void {
    if (!output) return;
    task.outputPath = outputPath;
    task.output = output.slice(0, OUTPUT_CAP);
    task.truncated = output.length > OUTPUT_CAP;
  }

  private recordOutput(
    task: InternalTask,
    text: string,
    outputPath: string,
  ): void {
    if (!text || task.status !== "running") return;
    // The output file is a best-effort artifact; a write failure here must
    // not wedge the job before it settles. In-memory output stays canonical.
    try {
      mkdirSync(dirname(outputPath), { recursive: true });
      appendFileSync(outputPath, text);
    } catch {
      // Output artifact unavailable; preview in the record is unaffected.
    }
    if (task.output.length + text.length > OUTPUT_CAP) {
      task.truncated = true;
      task.output += text.slice(
        0,
        Math.max(0, OUTPUT_CAP - task.output.length),
      );
    } else {
      task.output += text;
    }
  }

  private attach(
    task: InternalTask,
    child: ReturnType<typeof spawn>,
    priorOutput = "",
  ): void {
    task.child = child;
    const outputPath = writeOutputFile(priorOutput, task.id);
    task.outputPath = outputPath;
    task.output = priorOutput.slice(0, OUTPUT_CAP);

    if (child.exitCode !== null || child.signalCode !== null) {
      const code = child.exitCode;
      const signal = child.signalCode;
      queueMicrotask(() => {
        if (signal) this.settle(task, "cancelled", code, signal);
        else if (code === 0) this.settle(task, "completed", code, null);
        else this.settle(task, "failed", code ?? null, null, "COMMAND_FAILED");
      });
      return;
    }

    const append = (chunk: Buffer) =>
      this.recordOutput(task, chunk.toString("utf8"), outputPath);
    child.stdout?.on("data", (c: Buffer) => append(c));
    child.stderr?.on("data", (c: Buffer) => append(c));

    let closeGuard: NodeJS.Timeout | undefined;
    const clearCloseGuard = (): void => {
      if (closeGuard) clearTimeout(closeGuard);
      closeGuard = undefined;
    };
    // Wait for 'close' so the last stdout/stderr chunks are recorded before
    // settling. If a descendant keeps the pipes open after the child exits,
    // destroy them after a short grace instead of hanging the job.
    child.on("exit", () => {
      if (closeGuard) return;
      closeGuard = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 500);
      closeGuard.unref();
    });
    child.on("close", (code, signal) => {
      clearCloseGuard();
      if (signal) this.settle(task, "cancelled", code, signal);
      else if (code === 0) this.settle(task, "completed", code, null);
      else this.settle(task, "failed", code, null, "COMMAND_FAILED");
    });
    child.on("error", (err) => {
      clearCloseGuard();
      const text = `COMMAND_FAILED: ${err instanceof Error ? err.message : String(err)}`;
      this.recordOutput(task, text, outputPath);
      this.settle(task, "failed", null, null, "COMMAND_FAILED");
    });

    task.timer = setTimeout(
      () => {
        terminateProcessTree(child, "SIGTERM");
        setTimeout(() => terminateProcessTree(child, "SIGKILL"), 1000).unref();
        this.settle(task, "timed_out", null, "SIGTERM", "TIMEOUT");
      },
      clampTimer(task.timeoutMs ?? this.jobTimeoutMs),
    );
    task.timer.unref();
  }

  private settle(
    task: InternalTask,
    status: Exclude<BackgroundTaskStatus, "running">,
    code: number | null,
    signal: string | null,
    error?: string,
  ): BackgroundTask {
    if (task.status !== "running") return this.snapshot(task);
    task.status = status;
    task.exitCode = code;
    task.signal = signal;
    task.finishedAt = Date.now();
    task.durationMs = task.finishedAt - task.startedAt;
    if (error) task.error = error;
    if (task.timer) clearTimeout(task.timer);
    task.timer = null;
    if (task.pollTimer) clearInterval(task.pollTimer);
    task.pollTimer = undefined;
    this.completedQueue.push(task.id);
    const settled = this.snapshot(task);
    this.persist(settled);
    this.notify();
    const waiters = task.waiters;
    task.waiters = [];
    for (const waiter of waiters) waiter(settled);
    try {
      if (task.onComplete) {
        if (task.onComplete(settled) === false) this.onComplete?.(settled);
      } else {
        this.onComplete?.(settled);
      }
    } catch {
      // Observers must not break settlement; the job is already recorded
      // and its waiters resolved.
    }
    return settled;
  }

  private snapshot(t: InternalTask): BackgroundTask {
    return {
      id: t.id,
      type: t.type,
      command: t.command,
      title: t.title,
      status: t.status,
      output: t.output,
      ...(t.error !== undefined ? { error: t.error } : {}),
      exitCode: t.exitCode,
      signal: t.signal,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      durationMs: t.durationMs,
      truncated: t.truncated,
      outputPath: t.outputPath,
      path: t.path,
      model: t.model,
      childSessionID: t.childSessionID,
      agent: t.agent,
      description: t.description,
      metadata: t.metadata ? { ...t.metadata } : undefined,
      ...(t.timeoutMs !== undefined ? { timeoutMs: t.timeoutMs } : {}),
      ...(t.round !== undefined ? { round: t.round } : {}),
      envelope: t.envelope,
      recovery: t.recovery
        ? {
            ...t.recovery,
            params: t.recovery.params ? { ...t.recovery.params } : undefined,
          }
        : undefined,
    };
  }

  get(id: string): BackgroundTask | undefined {
    const t = this.tasks.get(id);
    return t ? this.snapshot(t) : undefined;
  }

  patchTask(
    id: string,
    patch: Partial<
      Pick<
        BackgroundTask,
        | "agent"
        | "model"
        | "childSessionID"
        | "metadata"
        | "envelope"
        | "description"
        | "title"
        | "path"
        | "round"
      >
    >,
  ): BackgroundTask | undefined {
    const t = this.tasks.get(id);
    if (!t) return undefined;
    if (patch.agent !== undefined) t.agent = patch.agent;
    if (patch.model !== undefined) t.model = patch.model;
    if (patch.childSessionID !== undefined)
      t.childSessionID = patch.childSessionID;
    if (patch.metadata !== undefined) {
      t.metadata = { ...(t.metadata ?? {}), ...patch.metadata };
    }
    if (patch.envelope !== undefined) t.envelope = patch.envelope;
    if (patch.description !== undefined) t.description = patch.description;
    if (patch.title !== undefined) t.title = patch.title;
    if (patch.path !== undefined) t.path = patch.path;
    if (patch.round !== undefined) t.round = patch.round;
    const snapshot = this.snapshot(t);
    this.persist(snapshot);
    this.notify();
    return snapshot;
  }

  output(id: string): BackgroundTask | undefined {
    return this.get(id);
  }

  list(): BackgroundTask[] {
    return [...this.tasks.values()]
      .map((t) => this.snapshot(t))
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  cancel(id: string): BackgroundTask | undefined {
    const t = this.tasks.get(id);
    if (!t || t.status !== "running") return t ? this.snapshot(t) : undefined;
    return this.cancelTask(t);
  }

  cancelAll(): BackgroundTask[] {
    return this.cancelMatching(() => true);
  }

  cancelSubagents(): BackgroundTask[] {
    return this.cancelMatching((t) => t.type === "subagent");
  }

  cancelExcept(kind: JobKind): BackgroundTask[] {
    return this.cancelMatching((t) => t.type !== kind);
  }

  private cancelMatching(
    match: (t: InternalTask) => boolean,
  ): BackgroundTask[] {
    return [...this.tasks.values()]
      .filter((t) => t.status === "running" && match(t))
      .map((t) => this.cancelTask(t));
  }

  private cancelTask(t: InternalTask): BackgroundTask {
    if (t.supervised) {
      terminateSupervised(t.supervised, "SIGTERM");
      // A shell wrapper that ignores SIGTERM would otherwise keep running
      // (and writing files) after its job reports cancelled.
      const descriptor = t.supervised;
      setTimeout(
        () => terminateSupervised(descriptor, "SIGKILL"),
        1000,
      ).unref();
    }
    const settled = this.settle(t, "cancelled", null, "SIGTERM");
    if (t.cancelJob) t.cancelJob();
    const child = t.child;
    if (child) {
      terminateProcessTree(child, "SIGTERM");
      setTimeout(() => terminateProcessTree(child, "SIGKILL"), 1000).unref();
    }
    return settled;
  }

  async wait(
    id: string,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<BackgroundTask | undefined> {
    return (await this.waitDetailed(id, timeoutMs, signal))?.task;
  }

  async waitDetailed(
    id: string,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<WaitOutcome | undefined> {
    const t = this.tasks.get(id);
    if (!t) return undefined;
    if (t.status !== "running")
      return { task: this.snapshot(t), timedOut: false };
    if (signal?.aborted) return { task: this.get(id), timedOut: false };

    // setTimeout overflows above 2^31-1 (fires after ~1ms with a warning),
    // so a huge caller-supplied budget would return timed_out instantly.
    // Clamp to the largest safe timer; non-finite budgets use the default.
    const budget = Number.isFinite(timeoutMs)
      ? Math.min(Math.max(0, timeoutMs), MAX_TIMER_MS)
      : 30_000;

    return new Promise<WaitOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: WaitOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        const idx = t.waiters.indexOf(waiter);
        if (idx >= 0) t.waiters.splice(idx, 1);
        resolve(outcome);
      };
      const timer = setTimeout(
        () => finish({ task: this.get(id), timedOut: true }),
        budget,
      );
      const waiter = (task: BackgroundTask) =>
        finish({ task, timedOut: false });
      const onAbort = () => finish({ task: this.get(id), timedOut: false });
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      t.waiters.push(waiter);
    });
  }

  drainCompleted(): BackgroundTask[] {
    const out: BackgroundTask[] = [];
    for (const id of this.completedQueue) {
      const t = this.get(id);
      if (t) out.push(t);
    }
    this.completedQueue = [];
    return out;
  }
}
