import { readFileSync } from "node:fs";
import { ENSURE_TIMING, type Endpoint, type EnsureTiming } from "./protocol.js";
import type {
  DiscoverOptions,
  EnsureOptions,
  StopOptions,
} from "./interfaces.js";
import { serviceRegistrationPath } from "./paths.js";
import { readRegistration, removeRegistrationIfOwned } from "./registration.js";
import {
  authHeaders,
  decideService,
  endpointFromRegistration,
  matchesVersion,
  probeResult,
  type ProbedService,
} from "./probe.js";
import { selfCommand } from "./self-command.js";
import { createContenderPool, spawnServiceContender } from "./contenders.js";
import {
  clearPtyHandoff,
  completePtyHandoff,
  preparePtyHandoff,
  ptyHandoffEnvironment,
} from "./pty-handoff.js";

const UNRESPONSIVE_PROBE_THRESHOLD = 3;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function readProcessStartToken(pid: number): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return undefined;
    // Field 22 (starttime) is index 19 after the ") " delimiter (fields start at field 3 = state).
    const rest = stat
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/);
    return rest[19];
  } catch {
    return undefined;
  }
}

function isSameLiveProcess(
  pid: number,
  initialStartToken: string | undefined,
): boolean {
  if (!isProcessAlive(pid)) return false;
  if (initialStartToken !== undefined) {
    const current = readProcessStartToken(pid);
    if (current !== undefined && current !== initialStartToken) {
      return false;
    }
  }
  return true;
}

function signalProcess(pid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(
  pid: number,
  intervalMs: number,
  maxAttempts: number,
): Promise<boolean> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (!isProcessAlive(pid)) return true;
    await delay(intervalMs);
  }
  return !isProcessAlive(pid);
}

/**
 * Discover a live, compatible, ready background service matching `options.version`.
 */
export async function discover(
  options: DiscoverOptions = {},
): Promise<Endpoint | undefined> {
  const file = options.file ?? serviceRegistrationPath();
  const info = readRegistration(file);
  if (!info) return undefined;

  const timeoutMs = options.timeoutMs ?? ENSURE_TIMING.requestTimeoutMs;
  const { service } = await probeResult(info, timeoutMs);
  if (!service) return undefined;

  if (
    service.state === "ready" &&
    service.compatible &&
    matchesVersion(service.version, options.version)
  ) {
    return service.endpoint;
  }

  return undefined;
}

/**
 * Probe the currently registered service at `options.url`, accepting any state
 * (`ready`, `waiting`, or `failed`) when compatible (and version-agnostic when
 * `options.version` is omitted).
 */
export async function incumbent(
  options: DiscoverOptions & { url: string },
): Promise<{ service: ProbedService; endpoint: Endpoint } | undefined> {
  const file = options.file ?? serviceRegistrationPath();
  const info = readRegistration(file);
  if (!info || info.url !== options.url) return undefined;

  const timeoutMs = options.timeoutMs ?? ENSURE_TIMING.requestTimeoutMs;
  const { service } = await probeResult(info, timeoutMs);
  if (!service || !service.compatible) return undefined;

  if (
    options.version !== undefined &&
    !matchesVersion(service.version, options.version)
  ) {
    return undefined;
  }

  return { service, endpoint: service.endpoint };
}

/**
 * Stop the registered background service, optionally preparing PTY handoff,
 * escalating `POST /api/server/shutdown` -> `SIGTERM` -> `SIGKILL`, and removing
 * the registration file if still owned.
 */
export async function stop(options: StopOptions = {}): Promise<void> {
  const file = options.file ?? serviceRegistrationPath();
  const timing: EnsureTiming = { ...ENSURE_TIMING, ...options.timing };
  const info = readRegistration(file);

  if (!info) {
    if (options.terminals !== "handoff") {
      clearPtyHandoff(file);
    }
    return;
  }

  if (!isProcessAlive(info.pid)) {
    clearPtyHandoff(file);
    removeRegistrationIfOwned(info, file);
    return;
  }

  if (options.terminals === "handoff") {
    const handoffTimeoutMs =
      options.timing?.requestTimeoutMs ??
      Math.max(timing.requestTimeoutMs, 10_000);
    await preparePtyHandoff(file, info, handoffTimeoutMs);
  } else {
    clearPtyHandoff(file);
  }

  const endpoint = endpointFromRegistration(info);
  const shutdownUrl = `${info.url.replace(/\/+$/, "")}/api/server/shutdown`;
  try {
    const response = await fetch(shutdownUrl, {
      method: "POST",
      headers: authHeaders(endpoint),
      signal: AbortSignal.timeout(timing.requestTimeoutMs),
    });
    await response.body?.cancel().catch(() => {});
  } catch {
    // Best effort: proceed to signal escalation.
  }

  const initialStartToken = readProcessStartToken(info.pid);
  if (isSameLiveProcess(info.pid, initialStartToken)) {
    const currentBeforeTerm = readRegistration(file);
    if (
      !currentBeforeTerm ||
      (currentBeforeTerm.id === info.id && currentBeforeTerm.pid === info.pid)
    ) {
      signalProcess(info.pid, "SIGTERM");
    }
    const exitedAfterTerm = await waitForProcessExit(
      info.pid,
      timing.stopPollIntervalMs,
      timing.stopPollAttempts,
    );
    if (!exitedAfterTerm && isSameLiveProcess(info.pid, initialStartToken)) {
      const currentBeforeKill = readRegistration(file);
      if (
        !currentBeforeKill ||
        (currentBeforeKill.id === info.id && currentBeforeKill.pid === info.pid)
      ) {
        signalProcess(info.pid, "SIGKILL");
      }
      await waitForProcessExit(
        info.pid,
        timing.stopPollIntervalMs,
        timing.stopPollAttempts,
      );
    }
  }

  removeRegistrationIfOwned(info, file);
}

/**
 * Ensure a compatible, ready background service is running, starting or
 * replacing it via bounded contenders and unresponsive-service recovery.
 */
export async function ensure(options: EnsureOptions = {}): Promise<Endpoint> {
  const file = options.file ?? serviceRegistrationPath();
  const timing: EnsureTiming = { ...ENSURE_TIMING, ...options.timing };
  const fullCommand =
    options.command !== undefined
      ? options.command
      : [...selfCommand(), "serve", "--service"];
  if (fullCommand.length === 0) {
    throw new Error("Service command must not be empty");
  }
  const [cmd, ...args] = fullCommand;

  const pool = createContenderPool(timing);
  const deadline = Date.now() + timing.ensureTimeoutMs;

  let consecutiveTimeouts = 0;
  let timedOutIdentity: { id: string; pid: number } | undefined;
  let notifiedStart = false;

  while (true) {
    pool.reap();

    const info = readRegistration(file);
    let registered = info !== undefined;

    if (info) {
      const remainingBeforeProbe = deadline - Date.now();
      if (remainingBeforeProbe <= 0) {
        throw (
          pool.failureError() ??
          new Error("Timed out waiting for the background service to start")
        );
      }

      const probeTimeout = Math.min(
        timing.requestTimeoutMs,
        Math.max(1, remainingBeforeProbe),
      );
      const result = await probeResult(info, probeTimeout);

      if (result.timedOut) {
        if (Date.now() >= deadline) {
          pool.reap();
          throw (
            pool.failureError() ??
            new Error("Timed out waiting for the background service to start")
          );
        }

        if (
          timedOutIdentity &&
          timedOutIdentity.id === info.id &&
          timedOutIdentity.pid === info.pid
        ) {
          consecutiveTimeouts += 1;
        } else {
          timedOutIdentity = { id: info.id, pid: info.pid };
          consecutiveTimeouts = 1;
        }

        if (consecutiveTimeouts >= UNRESPONSIVE_PROBE_THRESHOLD) {
          console.warn(
            "Background service is unresponsive; recovery cannot preserve persistent terminals",
          );
          clearPtyHandoff(file);
          pool.evict(info.pid);
          const current = readRegistration(file);
          if (current && current.id === info.id && current.pid === info.pid) {
            const startToken = readProcessStartToken(current.pid);
            if (isSameLiveProcess(current.pid, startToken)) {
              signalProcess(current.pid, "SIGTERM");
              const exited = await waitForProcessExit(
                current.pid,
                timing.stopPollIntervalMs,
                timing.stopPollAttempts,
              );
              if (!exited && isSameLiveProcess(current.pid, startToken)) {
                const recheck = readRegistration(file);
                if (
                  recheck &&
                  recheck.id === current.id &&
                  recheck.pid === current.pid
                ) {
                  signalProcess(current.pid, "SIGKILL");
                  await waitForProcessExit(
                    current.pid,
                    timing.stopPollIntervalMs,
                    timing.stopPollAttempts,
                  );
                }
              }
            }
            removeRegistrationIfOwned(current, file);
          }
          pool.recruitNow();
          consecutiveTimeouts = 0;
          timedOutIdentity = undefined;
          continue;
        }
      } else {
        consecutiveTimeouts = 0;
        timedOutIdentity = undefined;
      }

      if (result.service) {
        const decision = decideService(result.service, {
          version: options.version,
        });

        if (decision.tag === "fail") {
          throw decision.error;
        }

        if (decision.tag === "reuse") {
          completePtyHandoff(file, info);
          return result.service.endpoint;
        }

        if (decision.tag === "replace") {
          notifiedStart = true;
          options.onStart?.("version-mismatch", result.service.version);
          await stop({
            file,
            terminals: decision.terminals,
            timing,
          });
          pool.evict(info.pid);
          pool.resetDelay();
          pool.recruitNow();
          consecutiveTimeouts = 0;
          timedOutIdentity = undefined;
          continue;
        }
      } else if (!result.timedOut && !isProcessAlive(info.pid)) {
        removeRegistrationIfOwned(info, file);
        pool.evict(info.pid);
        pool.recruitNow();
        registered = false;
      }
    } else {
      consecutiveTimeouts = 0;
      timedOutIdentity = undefined;
    }

    pool.reap();

    if (!registered && pool.liveCount() === 0 && pool.failureError()) {
      throw pool.failureError()!;
    }

    const now = Date.now();
    if (now >= deadline) {
      throw (
        pool.failureError() ??
        new Error("Timed out waiting for the background service to start")
      );
    }

    if (pool.shouldRecruit(registered, now)) {
      if (!registered && !notifiedStart) {
        notifiedStart = true;
        options.onStart?.("missing");
      }
      const spawnEnv = ptyHandoffEnvironment(file, options.env);
      const contender = spawnServiceContender(cmd!, args, spawnEnv);
      pool.add(contender, now);
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      pool.reap();
      throw (
        pool.failureError() ??
        new Error("Timed out waiting for the background service to start")
      );
    }

    await delay(Math.min(timing.pollIntervalMs, remaining));
  }
}
