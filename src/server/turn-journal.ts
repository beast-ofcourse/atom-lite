import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { userStateDir } from "../config/paths.js";
import type { TurnJournalEntry, TurnJournalStoreLike } from "./interfaces.js";

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/;

export interface TurnJournalStoreOptions {
  dir?: string;
}

function validateSessionId(sessionId: string): string {
  if (
    !sessionId ||
    typeof sessionId !== "string" ||
    sessionId.includes("..") ||
    sessionId.includes("/") ||
    sessionId.includes("\\") ||
    sessionId.includes("\0") ||
    basename(sessionId) !== sessionId ||
    !SAFE_SESSION_ID_RE.test(sessionId)
  ) {
    throw new Error(`Invalid turn journal sessionId: ${String(sessionId)}`);
  }
  return sessionId;
}

function parseEntry(raw: unknown): TurnJournalEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.sessionId !== "string" ||
    obj.sessionId.length === 0 ||
    typeof obj.turnId !== "string" ||
    obj.turnId.length === 0 ||
    typeof obj.workspace !== "string" ||
    typeof obj.startedAt !== "string" ||
    obj.startedAt.length === 0 ||
    typeof obj.attempts !== "number" ||
    !Number.isFinite(obj.attempts) ||
    obj.attempts < 0
  ) {
    return undefined;
  }
  return {
    sessionId: obj.sessionId,
    turnId: obj.turnId,
    workspace: obj.workspace,
    startedAt: obj.startedAt,
    attempts: obj.attempts,
  };
}

function compareEntriesByStartedAt(
  a: TurnJournalEntry,
  b: TurnJournalEntry,
): number {
  const timeA = Date.parse(a.startedAt);
  const timeB = Date.parse(b.startedAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeA - timeB;
  }
  if (a.startedAt !== b.startedAt) {
    return a.startedAt < b.startedAt ? -1 : 1;
  }
  if (a.sessionId !== b.sessionId) {
    return a.sessionId < b.sessionId ? -1 : 1;
  }
  return 0;
}

/**
 * Crash-recovery store for active turns, persisting one atomic 0600 JSON file
 * per session under `<stateDir>/turns/<sessionId>.json`.
 */
export class TurnJournalStore implements TurnJournalStoreLike {
  readonly dir: string;

  constructor(options: TurnJournalStoreOptions = {}) {
    this.dir = resolve(options.dir ?? join(userStateDir(), "turns"));
  }

  private filePath(sessionId: string): string {
    const safeId = validateSessionId(sessionId);
    const candidate = resolve(this.dir, `${safeId}.json`);
    if (!candidate.startsWith(this.dir + sep)) {
      throw new Error(
        `Turn journal path escapes store directory: ${sessionId}`,
      );
    }
    return candidate;
  }

  private ensureDir(): void {
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(this.dir, 0o700);
      } catch {
        // Best effort on non-POSIX filesystems.
      }
    }
  }

  write(entry: TurnJournalEntry): void {
    const target = this.filePath(entry.sessionId);
    this.ensureDir();

    const safeId = validateSessionId(entry.sessionId);
    const tmp = join(
      this.dir,
      `.${safeId}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );
    const payload = JSON.stringify(entry, null, 2) + "\n";

    try {
      writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {
        // Best effort on non-POSIX filesystems.
      }
      renameSync(tmp, target);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // Ignore cleanup errors for temp files.
      }
      throw err;
    }
  }

  read(sessionId: string): TurnJournalEntry | undefined {
    const target = this.filePath(sessionId);
    let text: string;
    try {
      text = readFileSync(target, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw err;
    }
    try {
      return parseEntry(JSON.parse(text));
    } catch {
      return undefined;
    }
  }

  remove(sessionId: string): void {
    const target = this.filePath(sessionId);
    try {
      unlinkSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw err;
    }
  }

  list(): TurnJournalEntry[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const entries: TurnJournalEntry[] = [];
    for (const name of names) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue;
      const fullPath = join(this.dir, name);
      try {
        const text = readFileSync(fullPath, "utf8");
        const parsed = parseEntry(JSON.parse(text));
        if (parsed) {
          entries.push(parsed);
        }
      } catch {
        // Ignore corrupt or concurrently removed journal files.
      }
    }

    entries.sort(compareEntriesByStartedAt);
    return entries;
  }
}
