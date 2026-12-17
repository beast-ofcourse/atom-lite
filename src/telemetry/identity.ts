import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { userConfigDir } from "../config/paths.js";

export interface TelemetryState {
  installId: string | null;
  noticeSeen: boolean;
  lastHeartbeatDay: string | null;
}

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function createSessionId(): string {
  return randomUUID();
}

function emptyState(): TelemetryState {
  return { installId: null, noticeSeen: false, lastHeartbeatDay: null };
}

function sanitize(raw: unknown): TelemetryState {
  if (!raw || typeof raw !== "object") return emptyState();
  const obj = raw as Record<string, unknown>;
  return {
    installId:
      typeof obj.installId === "string" && UUID_V4.test(obj.installId)
        ? obj.installId
        : null,
    noticeSeen: obj.noticeSeen === true,
    lastHeartbeatDay:
      typeof obj.lastHeartbeatDay === "string" && DAY.test(obj.lastHeartbeatDay)
        ? obj.lastHeartbeatDay
        : null,
  };
}

// Failed writes keep state in memory so a telemetry outage never reaches callers.
export class TelemetryIdentityStore {
  readonly statePath: string;
  private cached: TelemetryState | null = null;

  constructor(dir: string = userConfigDir()) {
    this.statePath = join(dir, "telemetry-state.json");
  }

  loadState(): TelemetryState {
    if (this.cached) return { ...this.cached };
    try {
      const parsed = JSON.parse(
        readFileSync(this.statePath, "utf8"),
      ) as unknown;
      if (!parsed || typeof parsed !== "object") return emptyState();
      this.cached = sanitize(parsed);
      return { ...this.cached };
    } catch {
      return emptyState();
    }
  }

  peekInstallId(): string | null {
    return this.loadState().installId;
  }

  ensureInstallId(): string {
    const state = this.loadState();
    if (state.installId) return state.installId;
    const installId = randomUUID();
    this.cached = { ...state, installId };
    this.save();
    return installId;
  }

  markNoticeSeen(): void {
    this.cached = { ...this.loadState(), noticeSeen: true };
    this.save();
  }

  heartbeatDue(now: Date = new Date()): boolean {
    return this.loadState().lastHeartbeatDay !== utcDay(now);
  }

  markHeartbeatEnqueued(now: Date = new Date()): void {
    this.cached = { ...this.loadState(), lastHeartbeatDay: utcDay(now) };
    this.save();
  }

  resetInstallId(): string {
    const installId = randomUUID();
    this.cached = {
      ...this.loadState(),
      installId,
      lastHeartbeatDay: null,
    };
    this.save();
    return installId;
  }

  private save(): void {
    if (!this.cached) return;
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      writeFileSync(tmp, JSON.stringify(this.cached, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        // Windows ignores POSIX modes; the user profile ACL is the boundary there.
      }
      renameSync(tmp, this.statePath);
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}
