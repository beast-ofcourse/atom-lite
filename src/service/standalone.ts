import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import {
  PASSWORD_ENV,
  PRINT_LOGS_ENV,
  SERVICE_USERNAME,
  SURFACE_ENV,
  type Endpoint,
} from "./protocol.js";
import type { StandaloneHandle, StandaloneOptions } from "./interfaces.js";
import { selfCommand } from "./self-command.js";

const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_TERM_MS = 3_000;
const DEFAULT_CLOSE_KILL_MS = 5_000;

export interface StartStandaloneOptions extends StandaloneOptions {
  /** Override escalation delay before SIGTERM during `close()` (defaults to 3000 ms). */
  closeTermMs?: number;
  /** Override escalation delay before SIGKILL during `close()` (defaults to 5000 ms). */
  closeKillMs?: number;
}

function parseReadyUrl(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const url = (parsed as Record<string, unknown>).url;
  if (typeof url !== "string" || url.length === 0) return undefined;
  try {
    new URL(url);
    return url;
  } catch {
    return undefined;
  }
}

/**
 * Launch an ephemeral `serve --stdio` standalone server whose lifetime is bound
 * to the open stdin pipe.
 */
export async function startStandalone(
  options: StartStandaloneOptions = {},
): Promise<StandaloneHandle> {
  const password = randomBytes(32).toString("base64url");
  const surface = options.surface ?? "headless";
  const port = options.port ?? 0;
  const timeoutMs = options.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const closeTermMs = options.closeTermMs ?? DEFAULT_CLOSE_TERM_MS;
  const closeKillMs = options.closeKillMs ?? DEFAULT_CLOSE_KILL_MS;

  const baseCommand = options.command ?? selfCommand();
  if (baseCommand.length === 0) {
    throw new Error("Standalone command must not be empty");
  }
  const [cmd, ...baseArgs] = baseCommand;
  const args = [...baseArgs, "serve", "--stdio", "--port", String(port)];

  const printLogs =
    (options.env?.[PRINT_LOGS_ENV] ?? process.env[PRINT_LOGS_ENV]) === "1";
  const stderrMode: "inherit" | "ignore" =
    surface === "headless" || printLogs ? "inherit" : "ignore";

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (value === undefined) {
        delete childEnv[key];
      } else {
        childEnv[key] = value;
      }
    }
  }
  childEnv[PASSWORD_ENV] = password;
  childEnv[SURFACE_ENV] = surface;

  const child = spawn(cmd!, args, {
    cwd: options.cwd,
    env: childEnv,
    stdio: ["pipe", "pipe", stderrMode],
    windowsHide: true,
  });

  // Prevent unhandled EPIPE if the child closes stdin early.
  child.stdin?.on("error", () => {});

  let exited = false;
  let exitPromiseResolve: (() => void) | undefined;
  const exitPromise = new Promise<void>((resolve) => {
    exitPromiseResolve = resolve;
  });

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    if (exited) {
      closePromise = Promise.resolve();
      return closePromise;
    }

    closePromise = new Promise<void>((resolve) => {
      let termTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const clearTimers = (): void => {
        if (termTimer !== undefined) {
          clearTimeout(termTimer);
          termTimer = undefined;
        }
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
      };

      const finish = (): void => {
        clearTimers();
        resolve();
      };

      if (exited) {
        finish();
        return;
      }

      exitPromise.then(finish);

      try {
        child.stdin?.end();
      } catch {
        // Ignore if stdin is already closed.
      }

      termTimer = setTimeout(() => {
        if (!exited) {
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore if already exited.
          }
        }
      }, closeTermMs);
      termTimer.unref();

      killTimer = setTimeout(() => {
        if (!exited) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore if already exited.
          }
        }
      }, closeKillMs);
      killTimer.unref();
    });

    return closePromise;
  };

  let readyUrl: string;
  try {
    readyUrl = await new Promise<string>((resolve, reject) => {
      let settled = false;
      let stdoutBuffer = "";

      const finishResolve = (url: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        child.stdout?.off("data", onStdoutData);
        // Drain any future stdout writes so the child pipe never backpressures.
        child.stdout?.resume();
        resolve(url);
      };

      const finishReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        child.stdout?.off("data", onStdoutData);
        reject(err);
      };

      const onStdoutData = (chunk: Buffer | string): void => {
        stdoutBuffer +=
          typeof chunk === "string" ? chunk : chunk.toString("utf8");
        while (true) {
          const newlineIdx = stdoutBuffer.indexOf("\n");
          if (newlineIdx === -1) break;
          const line = stdoutBuffer.slice(0, newlineIdx);
          stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
          const url = parseReadyUrl(line);
          if (url) {
            finishResolve(url);
            return;
          }
        }
      };

      const readyTimer = setTimeout(() => {
        void close();
        finishReject(new Error("Standalone server did not become ready"));
      }, timeoutMs);
      readyTimer.unref();

      child.stdout?.on("data", onStdoutData);

      child.once("exit", (code, signal) => {
        exited = true;
        exitPromiseResolve?.();
        if (!settled) {
          const message =
            signal !== null
              ? `Standalone server terminated by ${signal}`
              : `Standalone server exited with code ${code ?? "unknown"}`;
          finishReject(new Error(message));
        }
      });

      child.once("error", (err) => {
        exited = true;
        exitPromiseResolve?.();
        if (!settled) {
          finishReject(
            new Error(`Failed to start standalone server: ${err.message}`),
          );
        }
      });
    });
  } catch (err) {
    if (!exited) {
      await close();
    }
    throw err;
  }

  const endpoint: Endpoint = {
    url: readyUrl,
    auth: {
      type: "basic",
      username: SERVICE_USERNAME,
      password,
    },
  };

  return {
    endpoint,
    pid: child.pid,
    close,
  };
}
