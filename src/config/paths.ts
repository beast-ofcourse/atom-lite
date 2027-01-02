import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir, platform } from "node:os";
import { fileURLToPath } from "node:url";

/** Base directory for all user-level Atom-lite state. */
export function userConfigDir(): string {
  if (platform() === "win32") {
    const base = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return join(base, "atom-lite");
  }
  if (platform() === "darwin") {
    return join(homedir(), "Library", "Application Support", "atom-lite");
  }
  const base = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(base, "atom-lite");
}

/** Base directory for Atom-lite mutable runtime state (service registration, logs, turn journals, PTY state). */
export function userStateDir(): string {
  if (platform() === "win32") {
    const base =
      process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    return join(base, "atom-lite", "state");
  }
  if (platform() === "darwin") {
    return join(
      homedir(),
      "Library",
      "Application Support",
      "atom-lite",
      "state",
    );
  }
  const base = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  return join(base, "atom-lite");
}

/** Base directory for Atom-lite cache data and generated artifacts. */
export function userCacheDir(): string {
  if (platform() === "win32") {
    const base =
      process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    return join(base, "atom-lite");
  }
  if (platform() === "darwin") {
    return join(homedir(), "Library", "Caches", "atom-lite");
  }
  const base = process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  return join(base, "atom-lite");
}

export function defaultUserConfigPath(): string {
  return join(userConfigDir(), "config.json");
}

/** Pi's agent directory, which owns Pi's global settings and extensions. */
export function defaultAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

export function defaultCredentialsPath(): string {
  return join(userConfigDir(), "credentials.json");
}

/** Default local path for the opt-in per-call usage ledger. */
export function defaultUsageLedgerPath(): string {
  return join(userConfigDir(), "usage-ledger.jsonl");
}

/**
 * Root of the installed atom-lite package, which ships its own docs and
 * examples next to the code. `ATOM_LITE_PACKAGE_DIR` overrides it, like
 * Pi's `PI_PACKAGE_DIR` (useful for Nix/Guix store paths).
 */
export function packageRoot(): string {
  const envDir = process.env.ATOM_LITE_PACKAGE_DIR;
  if (envDir) return resolve(envDir);
  let dir = dirname(fileURLToPath(import.meta.url));
  while (true) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        if (JSON.parse(readFileSync(pkgPath, "utf8"))?.name === "atom-lite") {
          return dir;
        }
      } catch {
        // Keep walking: a malformed manifest is not this package's root.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
    }
    dir = parent;
  }
}

/** Shipped documentation directory (`docs/*.md` in the package). */
export function packageDocsDir(): string {
  return resolve(join(packageRoot(), "docs"));
}

/** Shipped examples directory, including `examples/extensions/`. */
export function packageExamplesDir(): string {
  return resolve(join(packageRoot(), "examples"));
}

/** Main documentation file shipped with the package. */
export function packageReadmePath(): string {
  return resolve(join(packageRoot(), "README.md"));
}
