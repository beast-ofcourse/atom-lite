import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Config } from "../config/schema.js";
import type { McpManager } from "../mcp/manager.js";
import type { ProviderAdapter } from "../providers/types.js";
import {
  DEFAULT_APPROVAL_GRACE_MS,
  MAX_OPEN_SESSIONS,
  RESUME_MAX_ATTEMPTS,
  SESSION_IDLE_RELEASE_MS,
  SESSION_IDLE_SWEEP_MS,
} from "../service/protocol.js";
import { nowIso, type SessionSummary } from "../sessions/events.js";
import { SessionLockError } from "../sessions/lock.js";
import { searchSessions } from "../sessions/search.js";
import {
  InMemorySession,
  type JsonlSessionStore,
  type Session,
} from "../sessions/store.js";
import type { TelemetryEmitter } from "../telemetry/client.js";
import type { UsageLedger } from "../usage/ledger.js";
import {
  DaemonHttpError,
  type CreateSessionRuntimeFn,
  type EventFeedLike,
  type SessionHostLike,
  type SessionManagerLike,
  type TerminalBackendLike,
  type TurnJournalEntry,
  type TurnJournalStoreLike,
  type WorkspaceManagerLike,
} from "./interfaces.js";
import type { CreateSessionBody } from "./protocol.js";
import { SessionHost } from "./session-host.js";

export interface SessionManagerDeps {
  store: JsonlSessionStore;
  workspaceManager: WorkspaceManagerLike;
  eventFeed: EventFeedLike;
  terminalBackend: TerminalBackendLike;
  mcpManager: McpManager;
  createRuntime: CreateSessionRuntimeFn;
  defaultWorkspace: string;
  turnJournal?: TurnJournalStoreLike;
  usageLedger?: UsageLedger;
  telemetry?: TelemetryEmitter;
  resumeTurns?: boolean;
  approvalGraceMs?: number;
  sessionIdleReleaseMs?: number;
  sessionIdleSweepMs?: number;
  maxOpenSessions?: number;
  providerOverride?: ProviderAdapter;
  createRewriteProvider?: (
    config: Config,
    profile: string,
    model: string,
  ) => ProviderAdapter;
}

const REPEATED_INTERRUPT_ERROR =
  "Execution was interrupted repeatedly and will not be resumed automatically.";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function expandHome(input: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function tryRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export class SessionManager implements SessionManagerLike {
  readonly store: JsonlSessionStore;

  private readonly deps: SessionManagerDeps;
  private readonly hosts = new Map<string, SessionHost>();
  private readonly inFlightOpens = new Map<string, Promise<SessionHost>>();
  private pendingSlots = 0;
  private admissionQueue: Promise<void> = Promise.resolve();
  private readonly maxOpenSessions: number;
  private readonly sessionIdleReleaseMs: number;
  private readonly approvalGraceMs: number;
  private readonly resumeTurns: boolean;
  private sweepTimer: NodeJS.Timeout | undefined;

  constructor(deps: SessionManagerDeps) {
    this.deps = deps;
    this.store = deps.store;
    this.maxOpenSessions = Math.max(
      1,
      Math.floor(deps.maxOpenSessions ?? MAX_OPEN_SESSIONS),
    );
    this.sessionIdleReleaseMs = Math.max(
      0,
      deps.sessionIdleReleaseMs ?? SESSION_IDLE_RELEASE_MS,
    );
    this.approvalGraceMs = Math.max(
      0,
      deps.approvalGraceMs ?? DEFAULT_APPROVAL_GRACE_MS,
    );
    this.resumeTurns = deps.resumeTurns ?? Boolean(deps.turnJournal);

    const sweepMs = deps.sessionIdleSweepMs ?? SESSION_IDLE_SWEEP_MS;
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.sweepIdle().catch(() => {});
      }, sweepMs);
      this.sweepTimer.unref?.();
    }
  }

  private resolveExistingWorkspace(raw: string): string {
    const expanded = expandHome(raw);
    const resolved = resolve(expanded);
    let real: string;
    try {
      real = realpathSync(resolved);
      if (!statSync(real).isDirectory()) {
        throw new DaemonHttpError(
          400,
          "invalid_request",
          `workspace does not exist: ${raw}`,
        );
      }
    } catch (err) {
      if (err instanceof DaemonHttpError) throw err;
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `workspace does not exist: ${raw}`,
      );
    }
    return real;
  }

  private isHostIdle(host: SessionHost): boolean {
    return (
      !host.running &&
      !host.hasPendingPrompts &&
      this.deps.terminalBackend.liveCount(host.id) === 0 &&
      this.deps.eventFeed.subscriberCount(host.id) === 0
    );
  }

  private pickIdleEvictionCandidate(): SessionHost | undefined {
    let oldest: SessionHost | undefined;
    for (const host of this.hosts.values()) {
      if (!this.isHostIdle(host)) continue;
      if (!oldest || host.lastActiveAt < oldest.lastActiveAt) {
        oldest = host;
      }
    }
    return oldest;
  }

  private async reserveCapacitySlot(): Promise<() => void> {
    let releaseQueue!: () => void;
    const prev = this.admissionQueue;
    this.admissionQueue = new Promise<void>((res) => {
      releaseQueue = res;
    });
    await prev;
    let released = false;
    try {
      while (this.hosts.size + this.pendingSlots >= this.maxOpenSessions) {
        const victim = this.pickIdleEvictionCandidate();
        if (!victim) {
          throw new DaemonHttpError(409, "conflict", "too many open sessions");
        }
        this.hosts.delete(victim.id);
        await victim.dispose("evicted");
      }
      this.pendingSlots += 1;
      return () => {
        if (released) return;
        released = true;
        this.pendingSlots = Math.max(0, this.pendingSlots - 1);
      };
    } finally {
      releaseQueue();
    }
  }

  private async buildHost(
    session: Session,
    ephemeral: boolean,
    options?: Partial<CreateSessionBody>,
    isResumed = false,
  ): Promise<SessionHost> {
    const workspaceContext = this.deps.workspaceManager.get(session.workspace);
    let hostRef: SessionHost | undefined;

    const runtimeBundle = await this.deps.createRuntime({
      session,
      workspaceContext,
      store: this.store,
      mcpManager: this.deps.mcpManager,
      usageLedger: this.deps.usageLedger,
      telemetry: this.deps.telemetry,
      provider: options?.provider,
      model: options?.model,
      variant: options?.variant,
      mode: options?.mode,
      agent: options?.agent,
      tools: options?.tools,
      noTools: options?.noTools,
      appendSystemPrompt: options?.appendSystemPrompt,
      timeBudgetSec: options?.timeBudgetSec,
      extensions: options?.extensions,
      providerOverride: this.deps.providerOverride,
      onExtensionMessageEnd: (message) =>
        hostRef?.handleExtensionMessageEnd(message),
      onExtensionNotice: (message, type) =>
        hostRef?.handleExtensionNotice(message, type),
      onExtensionUiRequest: (req) =>
        hostRef
          ? hostRef.handleExtensionUiRequest(req)
          : Promise.resolve({ cancelled: true }),
    });

    if (isResumed && session.events.length > 0) {
      runtimeBundle.runtime.restoreSessionState(session);
      if (options?.variant) {
        runtimeBundle.runtime.setVariant(options.variant);
      }
      if (options?.mode) {
        runtimeBundle.runtime.setMode(options.mode);
      }
    }

    const host = new SessionHost({
      session,
      ephemeral,
      runtimeBundle,
      workspaceManager: this.deps.workspaceManager,
      eventFeed: this.deps.eventFeed,
      store: this.store,
      turnJournal: this.deps.turnJournal,
      resumeTurns: this.resumeTurns,
      approvalGraceMs: this.approvalGraceMs,
      mcpManager: this.deps.mcpManager,
      usageLedger: this.deps.usageLedger,
      createRewriteProvider: this.deps.createRewriteProvider,
      createSessionHostForCopy: (copied) => this.adoptCopiedSession(copied),
    });
    hostRef = host;

    if (isResumed && session.events.length > 0) {
      host.syncFromRuntime();
    }

    return host;
  }

  private async adoptCopiedSession(copied: Session): Promise<SessionHost> {
    let releaseSlot: (() => void) | undefined;
    try {
      releaseSlot = await this.reserveCapacitySlot();
    } catch (err) {
      copied.releaseLock?.();
      throw err;
    }
    const ephemeral = copied instanceof InMemorySession || !copied.filePath;
    let host: SessionHost;
    try {
      host = await this.buildHost(copied, ephemeral, undefined, true);
      this.hosts.set(host.id, host);
    } catch (err) {
      copied.releaseLock?.();
      throw err;
    } finally {
      releaseSlot();
    }
    this.deps.eventFeed.publish(
      "session.created",
      { session: host.info() },
      host.id,
    );
    return host;
  }

  private async applyOpenOverrides(
    host: SessionHost,
    overrides?: Partial<CreateSessionBody>,
  ): Promise<void> {
    if (!overrides || host.running) return;
    const info = host.info();
    if (
      overrides.provider &&
      overrides.model &&
      (overrides.provider !== info.provider || overrides.model !== info.model)
    ) {
      await host.setModel(overrides.provider, overrides.model);
    }
    if (overrides.mode && overrides.mode !== info.mode) {
      host.setMode(overrides.mode);
    }
    if (overrides.variant && overrides.variant !== info.variant) {
      host.setVariant(overrides.variant);
    }
    if (overrides.agent !== undefined && overrides.agent !== info.agent) {
      await host.setAgent(overrides.agent);
    }
  }

  list(workspace?: string, query?: string): SessionSummary[] {
    const hasQuery = Boolean(query && query.trim());
    let entries = this.store.listSessions(undefined, {
      searchText: hasQuery,
    });
    if (workspace) {
      const target = tryRealpath(resolve(expandHome(workspace)));
      entries = entries.filter((entry) => {
        if (entry.workspace === target || entry.workspace === workspace) {
          return true;
        }
        return entry.workspace
          ? tryRealpath(resolve(entry.workspace)) === target
          : false;
      });
    }
    if (hasQuery) {
      entries = searchSessions(entries, query!);
    }
    return entries;
  }

  async create(
    input: CreateSessionBody = {},
  ): Promise<{ host: SessionHostLike; created: boolean }> {
    const rawWorkspace = input.workspace ?? this.deps.defaultWorkspace;
    const workspace = this.resolveExistingWorkspace(rawWorkspace);

    if (input.id) {
      const existing = this.hosts.get(input.id);
      if (existing) {
        await this.applyOpenOverrides(existing, input);
        existing.touch();
        return { host: existing, created: false };
      }
      if (!input.ephemeral) {
        try {
          const opened = await this.open(input.id, input);
          return { host: opened, created: false };
        } catch (err) {
          if (!(err instanceof DaemonHttpError && err.code === "not_found")) {
            throw err;
          }
        }
      }
    }

    const releaseSlot = await this.reserveCapacitySlot();
    let session: Session | undefined;
    try {
      const ephemeral = Boolean(input.ephemeral);
      let defaultProvider = input.provider;
      if (!defaultProvider) {
        try {
          defaultProvider =
            this.deps.workspaceManager.get(workspace).loadConfig().config
              .defaultProvider || "fake";
        } catch {
          defaultProvider = "fake";
        }
      }
      if (ephemeral) {
        session = new InMemorySession(
          input.id ?? randomUUID(),
          workspace,
          defaultProvider,
        );
      } else {
        try {
          session = this.store.createSession({
            workspace,
            provider: defaultProvider,
            ...(input.id ? { id: input.id } : {}),
          });
        } catch (err) {
          if (err instanceof SessionLockError) {
            throw new DaemonHttpError(409, "session_locked", err.message);
          }
          if (
            err instanceof Error &&
            /invalid session id/i.test(err.message)
          ) {
            throw new DaemonHttpError(400, "invalid_request", err.message);
          }
          throw err;
        }
      }

      if (input.title?.trim()) {
        const renameEv = { type: "session_renamed", title: input.title.trim() };
        if (!ephemeral && typeof session.appendDurableEvent === "function") {
          session.appendDurableEvent(renameEv);
          await session.flush?.().catch(() => {});
        } else {
          session.appendEvent?.(renameEv);
        }
      }

      const host = await this.buildHost(session, ephemeral, input, false);
      this.hosts.set(host.id, host);
      this.deps.eventFeed.publish(
        "session.created",
        { session: host.info() },
        host.id,
      );
      return { host, created: true };
    } catch (err) {
      session?.releaseLock?.();
      throw err;
    } finally {
      releaseSlot();
    }
  }

  async open(
    id: string,
    overrides?: Partial<CreateSessionBody>,
  ): Promise<SessionHostLike> {
    const existing = this.hosts.get(id);
    if (existing) {
      await this.applyOpenOverrides(existing, overrides);
      existing.touch();
      return existing;
    }

    const inFlight = this.inFlightOpens.get(id);
    if (inFlight) {
      const host = await inFlight;
      await this.applyOpenOverrides(host, overrides);
      host.touch();
      return host;
    }

    const promise = this.openFromStore(id, overrides);
    this.inFlightOpens.set(id, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlightOpens.get(id) === promise) {
        this.inFlightOpens.delete(id);
      }
    }
  }

  private async openFromStore(
    id: string,
    overrides?: Partial<CreateSessionBody>,
  ): Promise<SessionHost> {
    let session: Session | undefined;
    try {
      session = this.store.resumeSession(id);
    } catch (err) {
      if (err instanceof SessionLockError) {
        throw new DaemonHttpError(409, "session_locked", err.message);
      }
      if (err instanceof Error && /invalid session id/i.test(err.message)) {
        throw new DaemonHttpError(400, "invalid_request", err.message);
      }
      throw err;
    }
    if (!session) {
      throw new DaemonHttpError(404, "not_found", `session not found: ${id}`);
    }

    let releaseSlot: (() => void) | undefined;
    try {
      releaseSlot = await this.reserveCapacitySlot();
    } catch (err) {
      session.releaseLock?.();
      throw err;
    }

    try {
      const host = await this.buildHost(session, false, overrides, true);
      this.hosts.set(host.id, host);
      return host;
    } catch (err) {
      session.releaseLock?.();
      throw err;
    } finally {
      releaseSlot();
    }
  }

  get(id: string): SessionHostLike | undefined {
    return this.hosts.get(id);
  }

  async getOrOpen(id: string): Promise<SessionHostLike> {
    return this.hosts.get(id) ?? this.open(id);
  }

  allOpen(): SessionHostLike[] {
    return [...this.hosts.values()];
  }

  async delete(id: string): Promise<boolean> {
    const existing = this.hosts.get(id);
    let existed = false;
    if (existing) {
      existed = true;
      this.hosts.delete(id);
      await existing.dispose("deleted");
    }

    await this.deps.terminalBackend.terminateSession(id);

    let deletedFromStore = false;
    try {
      deletedFromStore = this.store.deleteSession(id);
    } catch (err) {
      if (err instanceof SessionLockError) {
        throw new DaemonHttpError(409, "session_locked", err.message);
      }
      if (err instanceof Error && /invalid session id/i.test(err.message)) {
        throw new DaemonHttpError(400, "invalid_request", err.message);
      }
      throw err;
    }

    this.deps.turnJournal?.remove(id);

    if (existed || deletedFromStore) {
      this.deps.eventFeed.publish("session.deleted", { id }, id);
      return true;
    }
    return false;
  }

  async sweepIdle(): Promise<number> {
    const now = Date.now();
    const candidates: SessionHost[] = [];
    for (const host of this.hosts.values()) {
      if (
        this.isHostIdle(host) &&
        now - host.lastActiveAt >= this.sessionIdleReleaseMs
      ) {
        candidates.push(host);
      }
    }
    let swept = 0;
    for (const host of candidates) {
      if (
        this.hosts.get(host.id) === host &&
        this.isHostIdle(host) &&
        Date.now() - host.lastActiveAt >= this.sessionIdleReleaseMs
      ) {
        this.hosts.delete(host.id);
        await host.dispose("idle");
        swept += 1;
      }
    }
    return swept;
  }

  async resumeInterruptedTurns(): Promise<void> {
    if (!this.resumeTurns || !this.deps.turnJournal) return;
    const entries = [...this.deps.turnJournal.list()].sort((a, b) =>
      a.startedAt.localeCompare(b.startedAt),
    );

    for (const journal of entries) {
      if (journal.attempts >= RESUME_MAX_ATTEMPTS) {
        await this.failExhaustedJournal(journal);
        continue;
      }

      let host: SessionHostLike;
      try {
        host = await this.open(journal.sessionId);
      } catch (err) {
        if (err instanceof DaemonHttpError) {
          if (err.code === "not_found") {
            this.deps.turnJournal.remove(journal.sessionId);
            continue;
          }
          if (err.code === "session_locked") {
            console.warn(
              `atom-lite: skipping interrupted turn for locked session ${journal.sessionId}: ${err.message}`,
            );
            continue;
          }
        }
        console.warn(
          `atom-lite: failed to reopen interrupted session ${journal.sessionId}: ${errorText(err)}`,
        );
        continue;
      }

      const updated: TurnJournalEntry = {
        ...journal,
        attempts: journal.attempts + 1,
      };
      this.deps.turnJournal.write(updated);
      await host.resumeInterruptedTurn(updated);
    }
  }

  private async failExhaustedJournal(journal: TurnJournalEntry): Promise<void> {
    if (!this.deps.turnJournal) return;
    const existing = this.hosts.get(journal.sessionId);
    if (existing) {
      await existing.recordTurnCompletedError(
        journal.turnId,
        REPEATED_INTERRUPT_ERROR,
      );
      this.deps.turnJournal.remove(journal.sessionId);
      this.deps.eventFeed.publish(
        "turn.completed",
        {
          sessionId: journal.sessionId,
          turnId: journal.turnId,
          outcome: "error",
          error: REPEATED_INTERRUPT_ERROR,
        },
        journal.sessionId,
      );
      return;
    }

    let session: Session | undefined;
    try {
      session = this.store.resumeSession(journal.sessionId);
    } catch (err) {
      if (err instanceof SessionLockError) {
        console.warn(
          `atom-lite: skipping exhausted turn journal for locked session ${journal.sessionId}: ${err.message}`,
        );
        return;
      }
      console.warn(
        `atom-lite: failed to read exhausted session ${journal.sessionId}: ${errorText(err)}`,
      );
      return;
    }

    if (!session) {
      this.deps.turnJournal.remove(journal.sessionId);
      return;
    }

    const ev = {
      type: "turn_completed",
      turnId: journal.turnId,
      outcome: "error" as const,
      error: REPEATED_INTERRUPT_ERROR,
      timestamp: nowIso(),
    };
    try {
      if (typeof session.appendDurableEvent === "function") {
        session.appendDurableEvent(ev);
      } else {
        session.appendEvent?.(ev);
      }
      await session.flush?.();
    } finally {
      session.releaseLock?.();
    }

    this.deps.turnJournal.remove(journal.sessionId);
    this.deps.eventFeed.publish(
      "turn.completed",
      {
        sessionId: journal.sessionId,
        turnId: journal.turnId,
        outcome: "error",
        error: REPEATED_INTERRUPT_ERROR,
      },
      journal.sessionId,
    );
  }

  refreshAllTools(): void {
    for (const host of this.hosts.values()) {
      host.refreshTools();
    }
  }

  async reloadAllExtensions(): Promise<void> {
    await Promise.allSettled(
      [...this.hosts.values()].map((host) => host.reloadExtensions()),
    );
  }

  async disposeAll(reason: "shutdown" | "idle" = "shutdown"): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    const open = [...this.hosts.values()];
    this.hosts.clear();
    await Promise.allSettled(open.map((host) => host.dispose(reason)));
  }
}
