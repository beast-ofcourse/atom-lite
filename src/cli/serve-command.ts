import type {
  ServeCommandDeps,
  ServeRunOptions,
} from "../service/interfaces.js";
import { parseCorsOrigins } from "./service-command.js";

export const SERVE_HELP_TEXT =
  [
    "Usage: atom-lite serve [port] [options]",
    "",
    "Options:",
    "  --hostname <host>   Bind address (default: 127.0.0.1)",
    "  --port <port>       Port to listen on (0 for ephemeral in foreground/stdio)",
    "  --cors <origin>     Allow an HTTP(S) CORS origin (repeatable)",
    "  --service           Run as the managed background service daemon",
    "  --stdio             Run standalone and announce endpoint on stdout",
    "  --no-browser        Do not automatically open the browser",
    "  --share             Expose on LAN with QR code (foreground only)",
    "  --no-qr             Do not print a terminal QR code in --share mode",
    "  --workspace <path>  Default workspace directory",
    "  --theme <name>      UI theme name (light, dark, or named theme)",
    "  -h, --help          Show this help message",
  ].join("\n") + "\n";

export interface ParsedServeArgs {
  help: boolean;
  options: ServeRunOptions;
}

export type ParseServeArgsResult =
  { ok: true; value: ParsedServeArgs } | { ok: false; error: string };

function parseNonNegativePort(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return undefined;
  return n;
}

export function parseServeArgs(args: string[]): ParseServeArgsResult {
  let help = false;
  let serviceMode = false;
  let stdioMode = false;
  let share = false;
  let noBrowser = false;
  let showQr = true;
  let hostname: string | undefined;
  let rawFlagPort: string | undefined;
  let rawPositionalPort: string | undefined;
  let workspace: string | undefined;
  let theme: "light" | "dark" | undefined;
  let themeName: string | undefined;
  const corsOrigins: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }

    if (arg === "--service") {
      serviceMode = true;
      continue;
    }

    if (arg === "--stdio") {
      stdioMode = true;
      continue;
    }

    if (arg === "--share") {
      share = true;
      continue;
    }

    if (arg === "--no-browser") {
      noBrowser = true;
      continue;
    }

    if (arg === "--no-qr") {
      showQr = false;
      continue;
    }

    if (arg === "--hostname" || arg.startsWith("--hostname=")) {
      const value =
        arg === "--hostname" ? args[++i] : arg.slice("--hostname=".length);
      if (!value || !value.trim()) {
        return { ok: false, error: "--hostname requires a value" };
      }
      hostname = value.trim();
      continue;
    }

    if (arg === "--port" || arg.startsWith("--port=")) {
      const value = arg === "--port" ? args[++i] : arg.slice("--port=".length);
      if (value === undefined || value === "") {
        return { ok: false, error: "--port requires a value" };
      }
      rawFlagPort = value;
      continue;
    }

    if (arg === "--cors" || arg.startsWith("--cors=")) {
      const value = arg === "--cors" ? args[++i] : arg.slice("--cors=".length);
      if (value === undefined || value === "") {
        return { ok: false, error: "--cors requires a value" };
      }
      const parsedCors = parseCorsOrigins(value);
      if (!parsedCors.ok) {
        return { ok: false, error: parsedCors.error };
      }
      corsOrigins.push(...parsedCors.origins);
      continue;
    }

    if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const value =
        arg === "--workspace" ? args[++i] : arg.slice("--workspace=".length);
      if (!value || !value.trim()) {
        return { ok: false, error: "--workspace requires a value" };
      }
      workspace = value;
      continue;
    }

    if (arg === "--theme" || arg.startsWith("--theme=")) {
      const value =
        arg === "--theme" ? args[++i] : arg.slice("--theme=".length);
      if (!value || !value.trim()) {
        return { ok: false, error: "--theme requires a value" };
      }
      const trimmed = value.trim();
      themeName = trimmed;
      if (trimmed === "light" || trimmed === "dark") {
        theme = trimmed;
      }
      continue;
    }

    if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown option: ${arg}` };
    }

    if (rawPositionalPort === undefined) {
      rawPositionalPort = arg;
      continue;
    }

    return { ok: false, error: `Unexpected argument: ${arg}` };
  }

  if (help) {
    return {
      ok: true,
      value: {
        help: true,
        options: {
          mode: serviceMode ? "service" : stdioMode ? "stdio" : "default",
        },
      },
    };
  }

  if (serviceMode && stdioMode) {
    return { ok: false, error: "--service cannot be combined with --stdio" };
  }

  if (share && serviceMode) {
    return { ok: false, error: "--share cannot be combined with --service" };
  }

  if (share && stdioMode) {
    return { ok: false, error: "--share cannot be combined with --stdio" };
  }

  if (rawPositionalPort !== undefined && rawFlagPort !== undefined) {
    return {
      ok: false,
      error: "Cannot specify both a positional port and --port",
    };
  }

  const mode: ServeRunOptions["mode"] = serviceMode
    ? "service"
    : stdioMode
      ? "stdio"
      : "default";

  let port: number | undefined;
  const rawPort = rawFlagPort ?? rawPositionalPort;
  if (rawPort !== undefined) {
    const parsedPort = parseNonNegativePort(rawPort);
    if (mode === "service") {
      if (parsedPort === undefined || parsedPort < 1) {
        return { ok: false, error: "Port must be between 1 and 65535" };
      }
    } else if (parsedPort === undefined) {
      return { ok: false, error: "Port must be between 0 and 65535" };
    }
    port = parsedPort;
  }

  const options: ServeRunOptions = {
    mode,
    ...(hostname !== undefined ? { hostname } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(corsOrigins.length > 0 ? { cors: [...new Set(corsOrigins)] } : {}),
    ...(noBrowser ? { noBrowser: true } : {}),
    ...(share ? { share: true } : {}),
    showQr,
    ...(workspace !== undefined ? { workspace } : {}),
    ...(theme !== undefined ? { theme } : {}),
    ...(themeName !== undefined ? { themeName } : {}),
  };

  return {
    ok: true,
    value: {
      help: false,
      options,
    },
  };
}

export async function runServeCommand(
  args: string[],
  deps?: ServeCommandDeps,
): Promise<number> {
  const out =
    deps?.stdout ??
    ((text: string) => {
      process.stdout.write(text);
    });
  const err =
    deps?.stderr ??
    ((text: string) => {
      process.stderr.write(text);
    });

  const parsed = parseServeArgs(args);
  if (!parsed.ok) {
    err(`atom-lite: ${parsed.error}\n`);
    return 1;
  }

  if (parsed.value.help) {
    out(SERVE_HELP_TEXT);
    return 0;
  }

  const effectiveDeps: ServeCommandDeps =
    deps ?? {
      runServerProcess: async (opts) => {
        const { runServerProcess } = await import("../server/process.js");
        await runServerProcess(opts);
      },
      stdout: out,
      stderr: err,
    };

  try {
    await effectiveDeps.runServerProcess(parsed.value.options);
    return 0;
  } catch (thrown) {
    err(
      `atom-lite: ${thrown instanceof Error ? thrown.message : String(thrown)}\n`,
    );
    return 1;
  }
}
