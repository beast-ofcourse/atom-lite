import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { userCacheDir } from "../config/paths.js";
import { VERSION } from "../version.js";

const REGISTRY_LATEST_URL = "https://registry.npmjs.org/atom-lite/latest";
const CHECK_TIMEOUT_MS = 2000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Numeric semver compare; a prerelease ranks below its release. */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => {
    const [core, ...pre] = value.trim().replace(/^v/, "").split("-");
    const parts = core.split(".").map((part) => Number.parseInt(part, 10) || 0);
    while (parts.length < 3) parts.push(0);
    return { parts, prerelease: pre.length > 0 ? pre.join("-") : undefined };
  };
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < 3; index += 1) {
    const diff = left.parts[index]! - right.parts[index]!;
    if (diff !== 0) return diff;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === undefined) return 1;
  if (right.prerelease === undefined) return -1;
  return left.prerelease.localeCompare(right.prerelease);
}

/** Latest published version, or undefined when the registry is unreachable. */
export async function fetchLatestVersion(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<string | undefined> {
  try {
    const response = await fetchImpl(REGISTRY_LATEST_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { version?: unknown };
    return typeof body?.version === "string" && body.version
      ? body.version
      : undefined;
  } catch {
    return undefined;
  }
}

export interface CachedUpdateCheck {
  checkedAt: number;
  latest: string;
}

export function updateCachePath(): string {
  return join(userCacheDir(), "update-check.json");
}

export function readUpdateCache(
  path = updateCachePath(),
  now = Date.now(),
): CachedUpdateCheck | undefined {
  try {
    const parsed = JSON.parse(
      readFileSync(path, "utf8"),
    ) as Partial<CachedUpdateCheck>;
    if (
      typeof parsed.latest !== "string" ||
      typeof parsed.checkedAt !== "number"
    ) {
      return undefined;
    }
    if (now - parsed.checkedAt > CACHE_TTL_MS) return undefined;
    return { checkedAt: parsed.checkedAt, latest: parsed.latest };
  } catch {
    return undefined;
  }
}

export function writeUpdateCache(
  latest: string,
  path = updateCachePath(),
  now = Date.now(),
): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ checkedAt: now, latest }));
  } catch {
    // Losing the cache only costs the next startup one registry request.
  }
}

export interface UpdateCheckOptions {
  current?: string;
  fetchImpl?: typeof fetch;
  cachePath?: string;
  now?: number;
}

/** Newer published version, or undefined; reuses the cache while fresh. */
export async function checkForUpdate(
  options: UpdateCheckOptions = {},
): Promise<string | undefined> {
  const current = options.current ?? VERSION;
  const now = options.now ?? Date.now();
  const path = options.cachePath ?? updateCachePath();
  const cached = readUpdateCache(path, now);
  const latest =
    cached?.latest ?? (await fetchLatestVersion(options.fetchImpl));
  if (!latest) return undefined;
  if (!cached) writeUpdateCache(latest, path, now);
  return compareVersions(latest, current) > 0 ? latest : undefined;
}

/** Config decides, then convention env vars can turn the check off. */
export function updateCheckAllowed(
  env: NodeJS.ProcessEnv,
  configured: boolean,
): boolean {
  if (!configured) return false;
  const truthy = (value: string | undefined): boolean =>
    value !== undefined && value !== "" && value !== "0" && value !== "false";
  return (
    !truthy(env.ATOM_LITE_NO_UPDATE_CHECK) && !truthy(env.NO_UPDATE_NOTIFIER)
  );
}

/**
 * Real path of the running entry: a bin symlink such as
 * `~/.bun/bin/atom-lite` must resolve into the package it points at.
 */
export function runningEntryPath(argv: string[] = process.argv): string {
  const entry = argv[1] ?? "";
  if (!entry) return "";
  try {
    return realpathSync(entry);
  } catch {
    return entry;
  }
}

/** True when the running entry belongs to an installed package, not a checkout. */
export function isManagedInstall(entryPath: string): boolean {
  return entryPath.replace(/\\/g, "/").includes("/node_modules/atom-lite/");
}

export interface InstallPlan {
  command: string;
  args: string[];
  /** Set instead of a command when no install should run. */
  message?: string;
}

/** Global install command for the package manager that owns this entry path. */
export function resolveInstallCommand(entryPath: string): InstallPlan {
  const path = entryPath.replace(/\\/g, "/");
  if (path.includes("/_npx/") || path.includes("/_bunx/")) {
    return { command: "", args: [], message: "run npx atom-lite@latest" };
  }
  if (path.includes("/.bun/")) {
    return { command: "bun", args: ["add", "-g", "atom-lite@latest"] };
  }
  if (path.includes("/pnpm/")) {
    return { command: "pnpm", args: ["add", "-g", "atom-lite@latest"] };
  }
  if (path.includes("/yarn/")) {
    return { command: "yarn", args: ["global", "add", "atom-lite@latest"] };
  }
  return { command: "npm", args: ["install", "-g", "atom-lite@latest"] };
}

/** Run the installer, streaming each output line; resolves its exit code. */
export function runInstaller(
  plan: InstallPlan,
  onLine: (line: string) => void,
): Promise<number | null> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(plan.command, plan.args, {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      resolve(null);
      return;
    }
    const emit = (chunk: Buffer): void => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (line.trim()) onLine(line.trimEnd());
      }
    };
    child.stdout?.on("data", emit);
    child.stderr?.on("data", emit);
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code));
  });
}
