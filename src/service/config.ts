import { randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import {
  RESERVED_SERVICE_ENV_VARS,
  STDERR_LIMIT_BYTES,
  type ServiceConfigData,
} from "./protocol.js";
import {
  atomicWriteJson,
  serviceConfigPath,
  serviceLogPath,
  serviceRotatedLogPath,
} from "./paths.js";

const CORS_ERROR_MESSAGE =
  "CORS must be a comma-separated list of HTTP(S) origins without paths or trailing slashes";

export type SanitizedServiceConfig = Omit<
  ServiceConfigData,
  "password" | "remote"
> & {
  remote?: Record<string, never>;
};

function isReservedEnvKey(key: string): boolean {
  if (RESERVED_SERVICE_ENV_VARS.has(key)) return true;
  if (
    process.platform === "win32" &&
    RESERVED_SERVICE_ENV_VARS.has(key.toUpperCase())
  ) {
    return true;
  }
  return false;
}

/** Read `<config>/service.json`, returning `{}` when missing or invalid. */
export function readServiceConfig(
  path = serviceConfigPath(),
): ServiceConfigData {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    const out: ServiceConfigData = {};

    if (typeof record.disabled === "boolean") {
      out.disabled = record.disabled;
    }
    if (typeof record.hostname === "string" && record.hostname.length > 0) {
      out.hostname = record.hostname;
    }
    if (
      typeof record.port === "number" &&
      Number.isInteger(record.port) &&
      record.port >= 1 &&
      record.port <= 65535
    ) {
      out.port = record.port;
    }
    if (typeof record.password === "string" && record.password.length > 0) {
      out.password = record.password;
    }
    if (Array.isArray(record.cors)) {
      const origins = record.cors.filter(
        (entry): entry is string => typeof entry === "string",
      );
      out.cors = origins;
    }
    if (
      record.env &&
      typeof record.env === "object" &&
      !Array.isArray(record.env)
    ) {
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(
        record.env as Record<string, unknown>,
      )) {
        if (typeof value === "string") {
          env[key] = value;
        }
      }
      out.env = env;
    }
    if (
      record.remote &&
      typeof record.remote === "object" &&
      !Array.isArray(record.remote) &&
      typeof (record.remote as Record<string, unknown>).route === "string"
    ) {
      out.remote = {
        route: (record.remote as Record<string, unknown>).route as string,
      };
    }
    if (typeof record.remoteAccepted === "boolean") {
      out.remoteAccepted = record.remoteAccepted;
    }

    return out;
  } catch {
    return {};
  }
}

/** Atomically persist `<config>/service.json` with `0600` permissions. */
export function writeServiceConfig(
  data: ServiceConfigData,
  path = serviceConfigPath(),
): void {
  atomicWriteJson(path, data);
}

/** Return a display-safe view of service config with `password` omitted and `remote` redacted to `{}`. */
export function sanitizedServiceConfig(
  data: ServiceConfigData,
): SanitizedServiceConfig {
  const { password: _password, remote, ...rest } = data;
  const out: SanitizedServiceConfig = { ...rest };
  if (remote !== undefined) {
    out.remote = {};
  }
  return out;
}

/** Return the persisted service password, generating and saving one if missing. */
export function ensureServicePassword(path = serviceConfigPath()): string {
  const config = readServiceConfig(path);
  if (typeof config.password === "string" && config.password.length > 0) {
    return config.password;
  }
  const password = randomBytes(32).toString("base64url");
  writeServiceConfig({ ...config, password }, path);
  return password;
}

/** Strip reserved service environment variables from a user-provided env map. */
export function filterReservedServiceEnv(
  env: Record<string, string | undefined> | undefined,
): Record<string, string> {
  const filtered: Record<string, string> = {};
  if (!env) return filtered;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isReservedEnvKey(key)) continue;
    filtered[key] = value;
  }
  return filtered;
}

/** Parse a `"true"` or `"false"` configuration value with an exact label-prefixed error. */
export function parseBooleanValue(raw: string, label: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  const display =
    label.length > 0 ? label[0]!.toUpperCase() + label.slice(1) : "Value";
  throw new Error(`${display} must be true or false`);
}

/** Parse a TCP port integer in `1..65535`. */
export function parsePortValue(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error("Port must be between 1 and 65535");
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Port must be between 1 and 65535");
  }
  return port;
}

/** Parse a comma-separated list of strict HTTP(S) origins (no path or trailing slash). */
export function parseCorsValue(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(CORS_ERROR_MESSAGE);
  }
  const parts = trimmed.split(",").map((part) => part.trim());
  const origins: string[] = [];
  const seen = new Set<string>();
  for (const item of parts) {
    if (!item) {
      throw new Error(CORS_ERROR_MESSAGE);
    }
    let url: URL;
    try {
      url = new URL(item);
    } catch {
      throw new Error(CORS_ERROR_MESSAGE);
    }
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.origin !== item
    ) {
      throw new Error(CORS_ERROR_MESSAGE);
    }
    if (!seen.has(item)) {
      seen.add(item);
      origins.push(item);
    }
  }
  return origins;
}

/** Validate an environment variable name before storing it in `service.json`. */
export function validateEnvKey(key: string): void {
  if (isReservedEnvKey(key)) {
    throw new Error(`Cannot override reserved environment variable: ${key}`);
  }
  if (!key || key.includes("=") || key.includes("\0")) {
    throw new Error(`Invalid environment variable name: ${key}`);
  }
}

/** Generate a 16-character lowercase hex remote tunnel route token. */
export function generateRemoteRoute(): string {
  return randomBytes(8).toString("hex");
}

function splitLogLines(content: string): string[] {
  if (content.length === 0) return [];
  const trimmedEnd = content.endsWith("\r\n")
    ? content.slice(0, -2)
    : content.endsWith("\n")
      ? content.slice(0, -1)
      : content;
  return trimmedEnd.split(/\r?\n/);
}

function readLogLinesIfExists(filePath: string): string[] {
  try {
    return splitLogLines(readFileSync(filePath, "utf8"));
  } catch {
    return [];
  }
}

/**
 * Read the last `lines` lines from `service.log`, prepending tail lines from
 * `service.log.1` when fewer than `lines` exist in the current log.
 */
export function readServiceLogs(
  lines = 50,
  logPath = serviceLogPath(),
): string {
  if (!Number.isFinite(lines) || lines <= 0) return "";
  const limit = Math.floor(lines);
  const currentLines = readLogLinesIfExists(logPath);

  if (currentLines.length >= limit) {
    return currentLines.slice(-limit).join("\n");
  }

  const needed = limit - currentLines.length;
  const rotatedLines = readLogLinesIfExists(serviceRotatedLogPath(logPath));
  const combined =
    rotatedLines.length > 0
      ? [...rotatedLines.slice(-needed), ...currentLines]
      : currentLines;

  return combined.join("\n");
}

/**
 * Read up to the last `limitBytes` bytes from `logPath` (starting no earlier
 * than `startOffset` when `startOffset` is valid and `<= fileSize`).
 */
export function readServiceLogTail(
  logPath = serviceLogPath(),
  startOffset?: number,
  limitBytes = STDERR_LIMIT_BYTES,
): string {
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) return "";
  let fd: number | undefined;
  try {
    fd = openSync(logPath, "r");
    const fileSize = fstatSync(fd).size;
    if (fileSize <= 0) return "";

    const effectiveStart =
      typeof startOffset === "number" &&
      Number.isFinite(startOffset) &&
      startOffset >= 0 &&
      startOffset <= fileSize
        ? Math.floor(startOffset)
        : 0;

    const available = fileSize - effectiveStart;
    if (available <= 0) return "";

    const bytesToRead = Math.min(available, Math.floor(limitBytes));
    const readPos = fileSize - bytesToRead;
    const buffer = Buffer.allocUnsafe(bytesToRead);

    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const n = readSync(
        fd,
        buffer,
        totalRead,
        bytesToRead - totalRead,
        readPos + totalRead,
      );
      if (n <= 0) break;
      totalRead += n;
    }

    // If truncated mid-stream, skip up to 3 leading UTF-8 continuation bytes.
    let sliceStart = 0;
    if (readPos > effectiveStart) {
      while (
        sliceStart < totalRead &&
        sliceStart < 3 &&
        (buffer[sliceStart]! & 0xc0) === 0x80
      ) {
        sliceStart += 1;
      }
    }

    return buffer.subarray(sliceStart, totalRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}
