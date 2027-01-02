import { spawn } from "node:child_process";
import { closeSync } from "node:fs";
import {
  MAX_CONTENDERS,
  STDERR_LIMIT_BYTES,
  type EnsureTiming,
} from "./protocol.js";
import { openServiceLogFd } from "./paths.js";
import { readServiceLogTail } from "./config.js";

export interface ContenderExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface ServiceContender {
  readonly pid: number | undefined;
  readonly exit: ContenderExit | undefined;
  readonly exited: boolean;
  stderr(): string;
  kill?(signal?: NodeJS.Signals | number): void;
}

export interface SpawnContenderOptions {
  logPath?: string;
  cwd?: string;
}

/**
 * Spawn a detached background service contender whose stdout/stderr append
 * directly to the managed service log.
 */
export function spawnServiceContender(
  command: string,
  args: string[],
  env?: Record<string, string | undefined>,
  options?: SpawnContenderOptions,
): ServiceContender {
  const { fd, path: logPath, startOffset } = openServiceLogFd(options?.logPath);

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (env) {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) {
        delete childEnv[key];
      } else {
        childEnv[key] = value;
      }
    }
  }

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(command, args, {
      cwd: options?.cwd,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
      env: childEnv,
    });
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }

  let exitState: ContenderExit | undefined;
  let spawnErrorMessage: string | undefined;

  child.once("exit", (code, signal) => {
    if (!exitState) {
      exitState = { code, signal };
    }
  });

  child.once("error", (err) => {
    if (!exitState) {
      spawnErrorMessage = err.message;
      exitState = { code: 1, signal: null };
    }
  });

  child.unref();

  return {
    pid: child.pid,
    get exit(): ContenderExit | undefined {
      return exitState;
    },
    get exited(): boolean {
      return exitState !== undefined;
    },
    stderr(): string {
      const tail = readServiceLogTail(
        logPath,
        startOffset,
        STDERR_LIMIT_BYTES,
      ).trim();
      if (tail) return tail;
      return spawnErrorMessage ?? "";
    },
    kill(signal?: NodeJS.Signals | number): void {
      try {
        child.kill(signal);
      } catch {
        // Ignore if already exited.
      }
    },
  };
}

export interface ContenderPool {
  reap(): void;
  liveCount(): number;
  failureError(): Error | undefined;
  shouldRecruit(registered: boolean, now?: number): boolean;
  add(contender: ServiceContender, now?: number): void;
  evict(pid: number | undefined): void;
  recruitNow(): void;
  resetDelay(): void;
  currentDelay(): number;
}

/**
 * Manage up to `MAX_CONTENDERS` live service startup attempts with exponential
 * backoff on clean (`code === 0`) exits and first-failure retention.
 */
export function createContenderPool(
  timing: Pick<EnsureTiming, "spawnDelayMs" | "maxSpawnDelayMs">,
): ContenderPool {
  let live: ServiceContender[] = [];
  let currentSpawnDelay = timing.spawnDelayMs;
  let lastSpawnAt: number | undefined;
  let registeredWaitSince: number | undefined;
  let immediateRecruit = false;
  let rememberedFailure: Error | undefined;
  let lastNow: number | undefined;
  let usesExplicitNow = false;

  const formatFailure = (exit: ContenderExit, stderrText: string): Error => {
    const trimmed = stderrText.trim();
    const headline =
      exit.signal !== null
        ? `Server process terminated by ${exit.signal}`
        : `Server process exited with code ${exit.code ?? "unknown"}`;
    return new Error(trimmed ? `${headline}\n${trimmed}` : headline);
  };

  return {
    reap(): void {
      const remaining: ServiceContender[] = [];
      for (const contender of live) {
        const exit = contender.exit;
        if (!exit) {
          remaining.push(contender);
          continue;
        }
        if (exit.signal !== null) {
          if (!rememberedFailure) {
            rememberedFailure = formatFailure(exit, contender.stderr());
          }
        } else if (exit.code === 0) {
          currentSpawnDelay = Math.min(
            currentSpawnDelay * 2,
            timing.maxSpawnDelayMs,
          );
        } else {
          if (!rememberedFailure) {
            rememberedFailure = formatFailure(exit, contender.stderr());
          }
        }
      }
      live = remaining;
    },

    liveCount(): number {
      return live.length;
    },

    failureError(): Error | undefined {
      return rememberedFailure;
    },

    shouldRecruit(registered: boolean, now?: number): boolean {
      const effectiveNow = now ?? Date.now();
      if (now !== undefined) {
        usesExplicitNow = true;
      }
      lastNow = effectiveNow;

      if (live.length >= MAX_CONTENDERS || rememberedFailure !== undefined) {
        return false;
      }

      if (immediateRecruit) {
        return true;
      }

      if (lastSpawnAt === undefined) {
        if (!registered) {
          registeredWaitSince = undefined;
          return true;
        }
        if (registeredWaitSince === undefined) {
          registeredWaitSince = effectiveNow;
          return false;
        }
        return effectiveNow - registeredWaitSince >= currentSpawnDelay;
      }

      return effectiveNow - lastSpawnAt >= currentSpawnDelay;
    },

    add(contender: ServiceContender, now?: number): void {
      const effectiveNow =
        now ??
        (usesExplicitNow && lastNow !== undefined ? lastNow : Date.now());
      live.push(contender);
      lastSpawnAt = effectiveNow;
      registeredWaitSince = undefined;
      immediateRecruit = false;
    },

    evict(pid: number | undefined): void {
      if (pid === undefined) return;
      live = live.filter((contender) => contender.pid !== pid);
    },

    recruitNow(): void {
      lastSpawnAt = undefined;
      registeredWaitSince = undefined;
      immediateRecruit = true;
    },

    resetDelay(): void {
      currentSpawnDelay = timing.spawnDelayMs;
    },

    currentDelay(): number {
      return currentSpawnDelay;
    },
  };
}
