import { realpathSync } from "node:fs";

const PRESERVED_BOOLEAN_FLAGS = new Set([
  "--experimental-ffi",
  "--use-system-ca",
  "--use-env-proxy",
  "--enable-source-maps",
  "--no-addons",
  "--no-warnings",
]);

const PRESERVED_VALUE_FLAGS = new Set(["--conditions", "--disable-warning"]);

export interface SelfCommandOptions {
  execPath?: string;
  execArgv?: readonly string[];
  entrypoint?: string;
}

/** Filter Node `execArgv` down to flags safe to preserve when respawning Atom-lite. */
export function filterNodeFlags(execArgv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < execArgv.length; i += 1) {
    const arg = execArgv[i]!;
    if (PRESERVED_BOOLEAN_FLAGS.has(arg)) {
      out.push(arg);
      continue;
    }
    if (PRESERVED_VALUE_FLAGS.has(arg)) {
      if (i + 1 < execArgv.length) {
        out.push(arg, execArgv[i + 1]!);
        i += 1;
      }
      continue;
    }
    if (
      arg.startsWith("--conditions=") ||
      arg.startsWith("--disable-warning=")
    ) {
      out.push(arg);
    }
  }
  return out;
}

/** Build the command vector needed to relaunch the current Atom-lite entrypoint. */
export function selfCommand(options?: SelfCommandOptions): string[] {
  const execPath = options?.execPath ?? process.execPath;
  const execArgv = options?.execArgv ?? process.execArgv;
  const rawEntrypoint =
    options && "entrypoint" in options ? options.entrypoint : process.argv[1];
  const flags = filterNodeFlags(execArgv);

  if (!rawEntrypoint) {
    return [execPath, ...flags];
  }

  let resolvedEntrypoint = rawEntrypoint;
  try {
    resolvedEntrypoint = realpathSync(rawEntrypoint);
  } catch {
    // Keep the original argv[1] when realpath resolution fails.
  }

  return [execPath, ...flags, resolvedEntrypoint];
}
