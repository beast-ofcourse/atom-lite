import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  applyShellCommandPrefix,
  resolveShellPath,
  type ShellConfig,
} from "../security/process.js";

export interface SupervisedProcess {
  pid: number;
  outputPath: string;
  statusPath: string;
  command: string;
  cwd: string;
  startedAt: number;
  token: string;
}

export interface SupervisedResult {
  code: number | null;
  output: string;
}

export function spawnSupervised(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  dir: string,
  shellConfig?: ShellConfig,
): SupervisedProcess {
  mkdirSync(dir, { recursive: true });
  const token = randomUUID();
  const outputPath = join(dir, `${token}.log`);
  const statusPath = join(dir, `${token}.status`);
  writeFileSync(outputPath, "");
  const out = openSync(outputPath, "a");
  const win32 = process.platform === "win32";
  const shell = shellConfig?.shellPath
    ? resolveShellPath(shellConfig.shellPath)
    : win32
      ? "cmd.exe"
      : "/bin/sh";
  const executed = applyShellCommandPrefix(
    shellConfig?.shellCommandPrefix,
    command,
  );
  const wrapped = win32
    ? `(${executed}) & echo !ERRORLEVEL! > "${statusPath}"`
    : `(${executed}); __atom_code=$?; printf '%s' "$__atom_code" > '${statusPath}'; exit $__atom_code # atom:${token}`;
  const args = win32 ? ["/v:on", "/d", "/s", "/c", wrapped] : ["-c", wrapped];
  const child = spawn(shell, args, {
    cwd,
    env,
    detached: !win32,
    stdio: ["ignore", out, out],
  });
  // Spawn failures (e.g. a nonexistent cwd) arrive asynchronously as an
  // 'error' event; without a listener they crash the host process. Record
  // the failure in the status/output files waiters already poll.
  child.on("error", (err) => {
    try {
      writeFileSync(
        outputPath,
        `spawn failed: ${err instanceof Error ? err.message : String(err)}\n`,
        { flag: "a" },
      );
    } catch {
      // Output file already gone; the status write below still settles waiters.
    }
    try {
      if (!existsSync(statusPath)) writeFileSync(statusPath, "1");
    } catch {
      // Best effort: waitSupervised also settles via sameProcess()===false.
    }
  });
  closeSync(out);
  child.unref();
  return {
    pid: child.pid ?? 0,
    outputPath,
    statusPath,
    command,
    cwd,
    startedAt: Date.now(),
    token,
  };
}

export function supervisedParams(
  target: SupervisedProcess,
): Record<string, unknown> {
  return { ...target };
}

export function supervisedFromParams(
  params: Record<string, unknown> | undefined,
): SupervisedProcess | undefined {
  if (!params) return undefined;
  const { pid, outputPath, statusPath, command, cwd, startedAt, token } =
    params;
  if (
    typeof pid !== "number" ||
    typeof outputPath !== "string" ||
    typeof statusPath !== "string" ||
    typeof command !== "string" ||
    typeof cwd !== "string" ||
    typeof startedAt !== "number" ||
    typeof token !== "string"
  ) {
    return undefined;
  }
  return { pid, outputPath, statusPath, command, cwd, startedAt, token };
}

function sameProcess(target: SupervisedProcess): boolean {
  if (!target.pid) return false;
  if (process.platform !== "linux") {
    try {
      globalThis.process.kill(target.pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  try {
    const cmdline = readFileSync(`/proc/${target.pid}/cmdline`, "utf8");
    return cmdline.includes(target.token);
  } catch {
    return false;
  }
}

export function isSupervisedProcessRunning(target: SupervisedProcess): boolean {
  return !isSupervisedFinished(target) && sameProcess(target);
}

export function isSupervisedFinished(target: SupervisedProcess): boolean {
  return readStatusCode(target) !== null;
}

function readStatusCode(target: SupervisedProcess): number | null {
  if (!existsSync(target.statusPath)) return null;
  const raw = readFileSync(target.statusPath, "utf8").trim();
  if (raw === "") return null;
  const code = Number(raw);
  return Number.isFinite(code) ? code : null;
}

export function readSupervised(target: SupervisedProcess): SupervisedResult {
  const output = existsSync(target.outputPath)
    ? readFileSync(target.outputPath, "utf8")
    : "";
  return { code: readStatusCode(target), output };
}

export function supervisedReader(target: SupervisedProcess): () => string {
  let offset = 0;
  const decoder = new StringDecoder("utf8");
  return () => {
    if (!existsSync(target.outputPath)) return "";
    const size = statSync(target.outputPath).size;
    if (size <= offset) return "";
    const fd = openSync(target.outputPath, "r");
    try {
      const length = Math.min(size - offset, 64 * 1024);
      const buffer = Buffer.alloc(length);
      const bytesRead = readSync(fd, buffer, 0, length, offset);
      if (bytesRead <= 0) return "";
      offset += bytesRead;
      return decoder.write(buffer.subarray(0, bytesRead));
    } finally {
      closeSync(fd);
    }
  };
}

export function waitSupervised(
  target: SupervisedProcess,
  intervalMs = 100,
  signal?: AbortSignal,
): Promise<SupervisedResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(readSupervised(target));
    };
    const onAbort = () => finish();
    // A process can disappear from /proc before its shell finishes writing the
    // status file. Reading at that instant yields an empty code and mislabels a
    // successful job as failed, so wait briefly for the code after process exit.
    let missingSince: number | undefined;
    const poll = () => {
      if (isSupervisedFinished(target)) {
        finish();
        return;
      }
      if (!sameProcess(target)) {
        missingSince ??= Date.now();
        if (Date.now() - missingSince >= 2000) finish();
        else {
          timer = setTimeout(poll, intervalMs);
          timer.unref();
        }
        return;
      }
      missingSince = undefined;
      timer = setTimeout(poll, intervalMs);
      timer.unref();
    };
    if (signal?.aborted) onAbort();
    else poll();
  });
}

/** Pids on this host whose command line carries the job token. The
 * supervised shell forks subshells that keep the group alive; matching by
 * token finds them even after the leader pid exits. */
function tokenPids(target: SupervisedProcess): number[] {
  if (process.platform !== "linux") {
    return sameProcess(target) ? [target.pid] : [];
  }
  const pids: number[] = [];
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return sameProcess(target) ? [target.pid] : [];
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8");
      if (cmdline.includes(target.token)) pids.push(Number(entry));
    } catch {
      // Process exited mid-scan or is not ours to inspect.
    }
  }
  return pids;
}

export function terminateSupervised(
  target: SupervisedProcess,
  signal: NodeJS.Signals = "SIGTERM",
): void {
  const members = tokenPids(target);
  if (members.length === 0) return;
  // Signal the whole group first (leader may be gone while forked
  // subshells keep it alive), then any token-matched stragglers.
  try {
    globalThis.process.kill(-target.pid, signal);
  } catch {
    // Group already gone; individual members below may still exist.
  }
  for (const pid of members) {
    try {
      globalThis.process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}
