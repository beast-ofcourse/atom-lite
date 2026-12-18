// Process policy helpers (full implementation in later tickets).
import { spawn } from "node:child_process";

export function defaultShell(): string {
  if (process.platform === "win32") {
    return process.env.ComSpec ?? "cmd.exe";
  }
  return process.env.SHELL ?? "/bin/sh";
}

/**
 * How to run one command string in the platform shell.
 *
 * Windows: cmd.exe strips the outer quote pair only under `/s`, so the command
 * is wrapped in quotes and handed over verbatim. Without verbatim args libuv
 * re-quotes with MSVC rules, which cmd.exe does not understand, and nested
 * quotes (quoted exe paths, `powershell -Command "..."`) arrive mangled.
 */
export function shellInvocation(command: string): {
  shell: string;
  args: string[];
  options: { windowsVerbatimArguments: boolean };
} {
  const shell = defaultShell();
  if (process.platform === "win32") {
    return {
      shell,
      args: ["/d", "/s", "/c", `"${command}"`],
      options: { windowsVerbatimArguments: true },
    };
  }
  return {
    shell,
    args: ["-c", command],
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
