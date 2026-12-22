// Process policy helpers (full implementation in later tickets).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";

export interface ShellConfig {
  shellPath?: string;
  shellCommandPrefix?: string;
}

export function defaultShell(): string {
  if (process.platform === "win32") {
    return process.env.ComSpec ?? "cmd.exe";
  }
  return process.env.SHELL ?? "/bin/sh";
}

function expandLeadingTilde(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

function shellExists(candidate: string): boolean {
  if (existsSync(candidate)) return true;
  return process.platform === "win32" && existsSync(`${candidate}.exe`);
}

export function resolveShellPath(shellPath?: string): string {
  if (!shellPath) return defaultShell();
  const expanded = expandLeadingTilde(shellPath);
  if (expanded.includes("/") || expanded.includes("\\")) {
    if (!shellExists(expanded)) {
      throw new Error(`Custom shell path not found: ${expanded}`);
    }
    return expanded;
  }
  const onPath = (process.env.PATH ?? "")
    .split(delimiter)
    .some((dir) => dir !== "" && shellExists(join(dir, expanded)));
  if (!onPath) {
    throw new Error(`Custom shell path not found: ${shellPath}`);
  }
  return shellPath;
}

export function applyShellCommandPrefix(
  prefix: string | undefined,
  command: string,
): string {
  return prefix ? `${prefix}\n${command}` : command;
}

export function createLiveShellConfig(
  initial: ShellConfig,
  currentStamp: () => string,
  load: () => ShellConfig,
): ShellConfig {
  let current = initial;
  let stamp = currentStamp();
  const refresh = (): void => {
    let next: string;
    try {
      next = currentStamp();
    } catch {
      return;
    }
    if (next === stamp) return;
    stamp = next;
    try {
      current = load();
    } catch {
      // Keep the last known-good shell settings.
    }
  };
  return {
    get shellPath() {
      refresh();
      return current.shellPath;
    },
    get shellCommandPrefix() {
      refresh();
      return current.shellCommandPrefix;
    },
  };
}

export function shellDisplayName(config?: ShellConfig): string {
  const path = config?.shellPath
    ? expandLeadingTilde(config.shellPath)
    : defaultShell();
  return basename(path) || path;
}

/**
 * How to run one command string in the platform shell.
 *
 * Windows: cmd.exe strips the outer quote pair only under `/s`, so the command
 * is wrapped in quotes and handed over verbatim. Without verbatim args libuv
 * re-quotes with MSVC rules, which cmd.exe does not understand, and nested
 * quotes (quoted exe paths, `powershell -Command "..."`) arrive mangled.
 */
export function shellInvocation(
  command: string,
  config?: ShellConfig,
): {
  shell: string;
  args: string[];
  options: { windowsVerbatimArguments: boolean };
} {
  const shell = config?.shellPath
    ? resolveShellPath(config.shellPath)
    : defaultShell();
  const executed = applyShellCommandPrefix(config?.shellCommandPrefix, command);
  if (process.platform === "win32") {
    return {
      shell,
      args: ["/d", "/s", "/c", `"${executed}"`],
      options: { windowsVerbatimArguments: true },
    };
  }
  return {
    shell,
    args: ["-c", executed],
    options: { windowsVerbatimArguments: false },
  };
}

/**
 * Terminate a spawned child and, where possible, its whole process tree.
 * POSIX: kill the process group (requires the child to have been spawned with
 * `detached: true`). Windows: use `taskkill /T`.
 */
export function terminateProcessTree(
  child: {
    pid?: number;
    killed?: boolean;
    kill(signal?: NodeJS.Signals | number): boolean;
  },
  signal: NodeJS.Signals = "SIGTERM",
): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    // Non-blocking: spawn taskkill asynchronously instead of execSync.
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          child.kill();
        } catch {
          // Ignore.
        }
      });
      killer.on("close", (code) => {
        if (code !== 0) {
          try {
            child.kill();
          } catch {
            // Ignore.
          }
          setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore.
            }
          }, 1000).unref();
        }
      });
    } catch {
      try {
        child.kill();
      } catch {
        // Ignore.
      }
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Ignore.
    }
  }
}
