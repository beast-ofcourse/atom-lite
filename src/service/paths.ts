import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { userConfigDir, userStateDir } from "../config/paths.js";
import { SERVICE_LOG_MAX_BYTES } from "./protocol.js";

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_MAX_ATTEMPTS = 20;
const RENAME_RETRY_DELAY_MS = 10;

function sleepSync(ms: number): void {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

/** Path to the live background service registration file in user state. */
export function serviceRegistrationPath(): string {
  return join(userStateDir(), "service.json");
}

/** Path to the user-managed service configuration file. */
export function serviceConfigPath(): string {
  return join(userConfigDir(), "service.json");
}

/** Directory containing background service log files. */
export function serviceLogDir(): string {
  return join(userStateDir(), "logs");
}

/** Primary background service log file path. */
export function serviceLogPath(): string {
  return join(serviceLogDir(), "service.log");
}

/** Rotated backup path for the background service log. */
export function serviceRotatedLogPath(logPath = serviceLogPath()): string {
  return `${logPath}.1`;
}

/** Directory storing in-flight turn recovery journals. */
export function turnJournalDir(): string {
  return join(userStateDir(), "turns");
}

/** Journal file path for a single session, safely contained inside `turnJournalDir()`. */
export function turnJournalPath(sessionId: string): string {
  const dir = resolve(turnJournalDir());
  if (
    !sessionId ||
    sessionId === "." ||
    sessionId === ".." ||
    sessionId.includes("\0")
  ) {
    throw new Error(`Invalid session id for turn journal: ${sessionId}`);
  }
  const filePath = resolve(dir, `${sessionId}.json`);
  if (dirname(filePath) !== dir) {
    throw new Error(`Invalid session id for turn journal: ${sessionId}`);
  }
  return filePath;
}

/** Directory storing persistent PTY daemon metadata. */
export function ptyStateDir(): string {
  return join(userStateDir(), "pty");
}

/** Registration file for the persistent PTY daemon. */
export function ptyRegistrationPath(): string {
  return join(ptyStateDir(), "registration.json");
}

/** IPC socket (Unix) or named pipe (Windows) path for the persistent PTY daemon. */
export function ptySocketPath(): string {
  const hash12 = createHash("sha256")
    .update(userStateDir())
    .digest("hex")
    .slice(0, 12);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\atom-lite-pty-${hash12}`;
  }
  return join(tmpdir(), "atom-lite-pty", `${hash12}.sock`);
}

/** Sidecar file carrying an in-flight PTY handoff descriptor during service restarts. */
export function ptyHandoffSidecarPath(registrationFile?: string): string {
  return `${registrationFile ?? serviceRegistrationPath()}.pty-handoff`;
}

/** Create a directory recursively with owner-only (`0700`) permissions. */
export function ensureSecureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best effort on filesystems without POSIX permissions or non-owned ancestors.
    }
  }
}

/**
 * Atomically persist JSON with owner-only (`0600`) permissions, best-effort fsync,
 * and Windows retry backoff on transient `EPERM`/`EACCES`/`EBUSY` rename errors.
 */
export function atomicWriteJson(filePath: string, data: unknown): void {
  ensureSecureDir(dirname(filePath));
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  const payload = Buffer.from(JSON.stringify(data, null, 2) + "\n", "utf8");

  let fd: number | undefined;
  try {
    fd = openSync(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    let written = 0;
    while (written < payload.length) {
      written += writeSync(fd, payload, written, payload.length - written);
    }
    try {
      fsyncSync(fd);
    } catch {
      // Best effort: some filesystems do not support fsync.
    }
    closeSync(fd);
    fd = undefined;

    if (process.platform !== "win32") {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Best effort on filesystems without POSIX permissions.
      }
    }

    let lastError: unknown;
    for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt += 1) {
      try {
        renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastError = err;
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (
          code &&
          RETRYABLE_RENAME_CODES.has(code) &&
          attempt + 1 < RENAME_MAX_ATTEMPTS
        ) {
          sleepSync(RENAME_RETRY_DELAY_MS);
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors if tmp file was already moved or never created.
    }
    throw err;
  }
}

/** Rotate `logPath` to `${logPath}.1` when its size is at least `maxBytes`. */
export function rotateLogIfNeeded(
  logPath: string,
  maxBytes = SERVICE_LOG_MAX_BYTES,
): boolean {
  let size: number;
  try {
    size = statSync(logPath).size;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return false;
    throw err;
  }

  if (size < maxBytes) return false;

  const rotated = serviceRotatedLogPath(logPath);
  if (process.platform === "win32") {
    try {
      unlinkSync(rotated);
    } catch {
      // Ignore if no previous rotated file exists.
    }
  }
  renameSync(logPath, rotated);
  return true;
}

export interface OpenedServiceLog {
  fd: number;
  path: string;
  startOffset: number;
}

/** Ensure the log directory exists, rotate if oversized, and open the log for appending (`0600`). */
export function openServiceLogFd(logPath = serviceLogPath()): OpenedServiceLog {
  ensureSecureDir(dirname(logPath));
  rotateLogIfNeeded(logPath);
  const fd = openSync(
    logPath,
    constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY,
    0o600,
  );
  if (process.platform !== "win32") {
    try {
      fchmodSync(fd, 0o600);
    } catch {
      // Best effort on filesystems without POSIX permissions.
    }
  }
  const startOffset = fstatSync(fd).size;
  return { fd, path: logPath, startOffset };
}
