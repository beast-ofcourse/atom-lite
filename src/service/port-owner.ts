import { execFileSync } from "node:child_process";

const LOOKUP_TIMEOUT_MS = 1500;

function readProcessCommand(pid: number): string | undefined {
  if (process.platform === "win32") return undefined;
  try {
    const output = execFileSync("ps", ["-p", String(pid), "-o", "comm="], {
      encoding: "utf8",
      timeout: LOOKUP_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return output.length > 0 ? output : undefined;
  } catch {
    return undefined;
  }
}

/** Parse `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fp -Fc` output into `"PID <pid> (<cmd>)"`. */
export function parseLsofPortOwner(output: string): string | undefined {
  let pid: number | undefined;
  let command: string | undefined;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1).trim();
    if (tag === "p") {
      const parsed = Number(value);
      if (Number.isInteger(parsed) && parsed > 0) {
        if (pid !== undefined && command) {
          return `PID ${pid} (${command})`;
        }
        pid = parsed;
        command = undefined;
      }
    } else if (tag === "c" && pid !== undefined && value) {
      command = value;
      return `PID ${pid} (${command})`;
    }
  }

  if (pid !== undefined) {
    const resolved = command ?? readProcessCommand(pid);
    return resolved ? `PID ${pid} (${resolved})` : `PID ${pid}`;
  }
  return undefined;
}

/** Parse `ss -H -ltnp sport = :<port>` output into `"PID <pid> (<cmd>)"`. */
export function parseSsPortOwner(
  output: string,
  hostname?: string,
): string | undefined {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const ordered = hostname
    ? [
        ...lines.filter((line) => line.includes(hostname)),
        ...lines.filter((line) => !line.includes(hostname)),
      ]
    : lines;

  for (const line of ordered) {
    const withCmd = line.match(/users:\(\("([^"]+)",pid=(\d+)/);
    if (withCmd) {
      const cmd = withCmd[1]!.trim();
      const pid = Number(withCmd[2]);
      if (Number.isInteger(pid) && pid > 0) {
        return cmd ? `PID ${pid} (${cmd})` : `PID ${pid}`;
      }
    }
    const pidOnly = line.match(/pid=(\d+)/);
    if (pidOnly) {
      const pid = Number(pidOnly[1]);
      if (Number.isInteger(pid) && pid > 0) {
        const cmd = readProcessCommand(pid);
        return cmd ? `PID ${pid} (${cmd})` : `PID ${pid}`;
      }
    }
  }
  return undefined;
}

/** Best-effort, non-throwing lookup of the process listening on a TCP port. */
export function describePortOwner(port: number, hostname?: string): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return "another process";
  }

  if (process.platform !== "win32") {
    try {
      const lsofOut = execFileSync(
        "lsof",
        ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp", "-Fc"],
        {
          encoding: "utf8",
          timeout: LOOKUP_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      const parsed = parseLsofPortOwner(lsofOut);
      if (parsed) return parsed;
    } catch {
      // Fall through to `ss`.
    }

    try {
      const ssOut = execFileSync(
        "ss",
        ["-H", "-ltnp", "sport", "=", `:${port}`],
        {
          encoding: "utf8",
          timeout: LOOKUP_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      const parsed = parseSsPortOwner(ssOut, hostname);
      if (parsed) return parsed;
    } catch {
      // Fall through to generic description.
    }
  }

  return "another process";
}

/** Format the user-facing conflict message when the managed service port is occupied. */
export function formatPortConflictMessage(
  port: number,
  hostname: string,
  owner?: string,
): string {
  const resolvedOwner =
    owner && owner.trim().length > 0
      ? owner.trim()
      : describePortOwner(port, hostname);
  return `Managed service port ${port} on ${hostname} is already in use by ${resolvedOwner}. Configure another port with \`atom-lite service set port ${port}\` and start the service again.`;
}
