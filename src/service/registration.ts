import { readFileSync, unlinkSync } from "node:fs";
import { REGISTRATION_CHECK_MS, type ServiceRegistration } from "./protocol.js";
import { atomicWriteJson, serviceRegistrationPath } from "./paths.js";

function isValidUrl(raw: string): boolean {
  try {
    new URL(raw);
    return true;
  } catch {
    return false;
  }
}

function parseRegistration(raw: unknown): ServiceRegistration | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;

  if (typeof record.id !== "string" || record.id.length === 0) return undefined;
  if (typeof record.version !== "string" || record.version.length === 0) {
    return undefined;
  }
  if (
    typeof record.protocol !== "number" ||
    !Number.isFinite(record.protocol) ||
    !Number.isInteger(record.protocol)
  ) {
    return undefined;
  }
  if (
    typeof record.url !== "string" ||
    record.url.length === 0 ||
    !isValidUrl(record.url)
  ) {
    return undefined;
  }
  if (
    typeof record.pid !== "number" ||
    !Number.isInteger(record.pid) ||
    record.pid < 0
  ) {
    return undefined;
  }
  if (typeof record.password !== "string" || record.password.length === 0) {
    return undefined;
  }
  if (typeof record.startedAt !== "string" || record.startedAt.length === 0) {
    return undefined;
  }

  return {
    id: record.id,
    version: record.version,
    protocol: record.protocol,
    url: record.url,
    pid: record.pid,
    password: record.password,
    startedAt: record.startedAt,
  };
}

/** Read and validate the background service registration file. */
export function readRegistration(
  file = serviceRegistrationPath(),
): ServiceRegistration | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return parseRegistration(raw);
  } catch {
    return undefined;
  }
}

/** Atomically write a service registration file with `0600` permissions. */
export function writeRegistration(
  reg: ServiceRegistration,
  file = serviceRegistrationPath(),
): void {
  atomicWriteJson(file, reg);
}

/** Compare two service registrations by their identity fields. */
export function sameRegistration(
  a: ServiceRegistration | undefined,
  b: ServiceRegistration | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.version === b.version &&
    a.protocol === b.protocol &&
    a.url === b.url &&
    a.pid === b.pid &&
    a.password === b.password
  );
}

/** Remove the registration file only if its current contents still match `expected`. */
export function removeRegistrationIfOwned(
  expected: ServiceRegistration,
  file = serviceRegistrationPath(),
): boolean {
  const current = readRegistration(file);
  if (!current || !sameRegistration(current, expected)) {
    return false;
  }
  try {
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

export interface RegistrationWatcherOptions {
  file?: string;
  intervalMs?: number;
}

export interface RegistrationWatcher {
  stop(): void;
}

/**
 * Periodically verify that the registration file still belongs to `expected`.
 * Fires `onReplaced` once and stops if the file disappears, becomes corrupt, or changes.
 */
export function createRegistrationWatcher(
  expected: ServiceRegistration,
  onReplaced: () => void,
  options: RegistrationWatcherOptions = {},
): RegistrationWatcher {
  const file = options.file ?? serviceRegistrationPath();
  const intervalMs = options.intervalMs ?? REGISTRATION_CHECK_MS;
  let stopped = false;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };

  const timer = setInterval(() => {
    if (stopped) return;
    const current = readRegistration(file);
    if (!current || !sameRegistration(current, expected)) {
      stop();
      onReplaced();
    }
  }, intervalMs);

  timer.unref();

  return { stop };
}

/** Build a client-connectable HTTP base URL for a bound hostname and port. */
export function clientBaseUrl(hostname: string, port: number): string {
  if (hostname === "0.0.0.0" || hostname === "") {
    return `http://127.0.0.1:${port}`;
  }
  if (hostname === "::" || hostname === "[::]") {
    return `http://[::1]:${port}`;
  }
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return `http://${hostname}:${port}`;
  }
  if (hostname.includes(":")) {
    return `http://[${hostname}]:${port}`;
  }
  return `http://${hostname}:${port}`;
}
