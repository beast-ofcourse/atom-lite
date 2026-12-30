import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseScopeManifest, type ScopeManifest } from "./manifest.js";
import type { InstalledExtension } from "../config/schema.js";
import { VERSION } from "../version.js";

export type ExtensionSource = "cli" | "user" | "project" | "package";

export const MISSING_INSTALL_HINT =
  "install directory is missing; reinstall with 'atom-lite extension install <source>'";

export interface ExtensionManifest {
  name?: string;
  version?: string;
  extensions: string[];
  capabilities: string[];
  /** Declared capability scopes. Undefined means legacy-unscoped. */
  scopes?: ScopeManifest;
  engines?: { "atom-lite"?: string };
  /** Which manifest field declared the extension entrypoints. */
  kind?: "pi" | "atom";
}

export interface DiscoveredExtension {
  id: string;
  source: ExtensionSource;
  /** Human-readable origin for diagnostics (for example "pi global"). */
  origin?: string;
  rootPath: string;
  entryPath: string;
  manifest?: ExtensionManifest;
  errors: string[];
  /** Non-fatal findings, such as an engine declaration mismatch. */
  warnings?: string[];
  /** Project extensions are trusted only after an explicit project decision. */
  trusted: boolean;
  /** Set when the extension was discovered but must not be loaded. */
  skipReason?: string;
}

export interface DiscoverExtensionsOptions {
  cliPaths?: string[];
  /** Extra global extension directory (Atom-native). */
  userDir?: string;
  /** Extra project extension directory (Atom-native). */
  projectDir?: string;
  packageRoots?: string[];
  /** Workspace root. Enables project and settings discovery and trust checks. */
  cwd?: string;
  /** Pi agent directory (`~/.pi/agent` by default). */
  agentDir?: string;
  trustedProjects?: string[];
  deniedProjects?: string[];
  /** Installed declarations are an authoritative discovery source. */
  installed?: InstalledExtension[];
}

import type { JsonValue } from "../types.js";
const EXTENSION_SUFFIXES = [".ts", ".js", ".mjs", ".lua"] as const;
const EXTENSION_EXTENSIONS = new Set<string>(EXTENSION_SUFFIXES);

function readJson(path: string): JsonValue | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as JsonValue;
  } catch {
    return undefined;
  }
}

export function extensionSuffix(path: string): string | undefined {
  const lower = path.toLowerCase();
  for (const suffix of EXTENSION_EXTENSIONS) {
    if (lower.endsWith(suffix)) return suffix;
  }
  return undefined;
}

function isExtensionFile(path: string): boolean {
  return extensionSuffix(path) !== undefined;
}

function stripExtension(path: string): string {
  const suffix = extensionSuffix(path);
  return suffix ? path.slice(0, -suffix.length) : path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseManifest(raw: unknown): {
  manifest?: ExtensionManifest;
  errors: string[];
} {
  if (!isRecord(raw)) {
    return { errors: ["package.json must be an object"] };
  }

  const pi = raw.pi;
  const atom = raw.atom;
  if (pi === undefined && atom === undefined) {
    return { errors: [] };
  }

  const errors: string[] = [];
  const field = pi !== undefined ? "pi" : "atom";
  const declaration = field === "pi" ? pi : atom;
  if (!isRecord(declaration)) {
    return { errors: [`"${field}" field must be an object`] };
  }

  const extensionsRaw = declaration.extensions;
  if (!Array.isArray(extensionsRaw) || extensionsRaw.length === 0) {
    errors.push(`"${field}.extensions" must be a non-empty array of strings`);
  }
  const extensions: string[] = [];
  if (Array.isArray(extensionsRaw)) {
    for (const entry of extensionsRaw) {
      if (typeof entry !== "string" || entry.trim() === "") {
        errors.push(`"${field}.extensions" entries must be non-empty strings`);
      } else {
        extensions.push(entry);
      }
    }
  }

  const capabilities: string[] = [];
  const capabilitiesRaw =
    declaration.capabilities ??
    (isRecord(atom) ? atom.capabilities : undefined);
  if (capabilitiesRaw !== undefined) {
    if (!Array.isArray(capabilitiesRaw)) {
      errors.push(`"${field}.capabilities" must be an array of strings`);
    } else {
      for (const capability of capabilitiesRaw) {
        if (typeof capability !== "string") {
          errors.push(`"${field}.capabilities" entries must be strings`);
        } else {
          capabilities.push(capability);
        }
      }
    }
  }

  const permissionsRaw =
    declaration.permissions ?? (isRecord(atom) ? atom.permissions : undefined);
  const { manifest: scopes, errors: scopeErrors } =
    parseScopeManifest(permissionsRaw);
  errors.push(...scopeErrors);

  let engines: ExtensionManifest["engines"];
  const enginesRaw = isRecord(atom) ? atom.engines : undefined;
  if (enginesRaw !== undefined) {
    if (!isRecord(enginesRaw)) {
      errors.push('"atom.engines" must be an object');
    } else if (
      enginesRaw["atom-lite"] !== undefined &&
      typeof enginesRaw["atom-lite"] !== "string"
    ) {
      errors.push('"atom.engines.atom-lite" must be a string');
    } else {
      engines = { "atom-lite": enginesRaw["atom-lite"] as string };
    }
  }

  if (errors.length > 0) return { errors };

  return {
    manifest: {
      name: typeof raw.name === "string" ? raw.name : undefined,
      version: typeof raw.version === "string" ? raw.version : undefined,
      extensions,
      capabilities,
      scopes,
      engines,
      kind: field,
    },
    errors: [],
  };
}

function parseVersion(value: string): [number, number, number] | undefined {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(value.trim());
  if (!match) return undefined;
  return [Number(match[1] ?? 0), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareVersions(
  left: [number, number, number],
  right: [number, number, number],
): number {
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function satisfiesEngine(constraint: string, version: string): boolean {
  if (constraint.trim() === "*") return true;
  const match = /^(>=|<=|>|<|\^|~|=)?\s*v?(\d+(?:\.\d+){0,2})/.exec(
    constraint.trim(),
  );
  const current = parseVersion(version);
  if (!match || !current) return false;
  const operator = match[1] ?? "=";
  const declared = parseVersion(match[2]);
  if (!declared) return false;
  const compared = compareVersions(current, declared);
  if (operator === ">=") return compared >= 0;
  if (operator === "<=") return compared <= 0;
  if (operator === ">") return compared > 0;
  if (operator === "<") return compared < 0;
  if (operator === "^") return compared >= 0 && current[0] === declared[0];
  if (operator === "~")
    return (
      compared >= 0 && current[0] === declared[0] && current[1] === declared[1]
    );
  return compared === 0;
}

function engineWarnings(manifest?: ExtensionManifest): string[] {
  const declared = manifest?.engines?.["atom-lite"];
  if (!declared || satisfiesEngine(declared, VERSION)) return [];
  return [
    `engine mismatch: requires atom-lite ${declared}, running ${VERSION}`,
  ];
}

function candidate(
  source: ExtensionSource,
  origin: string,
  rootPath: string,
  entryPath: string,
  manifest?: ExtensionManifest,
  errors: string[] = [],
): DiscoveredExtension {
  return {
    id: basename(rootPath).replace(
      new RegExp(
        "\\.(" + EXTENSION_SUFFIXES.map((s) => s.slice(1)).join("|") + ")$",
        "i",
      ),
      "",
    ),
    source,
    origin,
    rootPath,
    entryPath: resolve(entryPath),
    manifest,
    errors,
    trusted: source !== "project",
  };
}

function packageCandidates(
  source: ExtensionSource,
  origin: string,
  packageDir: string,
): DiscoveredExtension[] | undefined {
  const packageJsonPath = join(packageDir, "package.json");
  if (!existsSync(packageJsonPath)) return undefined;
  const { manifest, errors } = parseManifest(readJson(packageJsonPath));
  if (errors.length > 0) {
    return [
      candidate(source, origin, packageDir, packageDir, undefined, errors),
    ];
  }
  if (!manifest) return undefined;
  return manifest.extensions.map((relativeEntry) => {
    const resolvedEntry = resolve(packageDir, relativeEntry);
    const missing = existsSync(resolvedEntry)
      ? []
      : [`extension entry does not exist: ${relativeEntry}`];
    return candidate(
      source,
      origin,
      packageDir,
      resolvedEntry,
      manifest,
      missing,
    );
  });
}

function indexEntry(dir: string): string | undefined {
  for (const name of ["index.ts", "index.js", "index.mjs", "index.lua"]) {
    const fullPath = join(dir, name);
    if (existsSync(fullPath)) return fullPath;
  }
  return undefined;
}

function discoverDirectory(
  source: ExtensionSource,
  origin: string,
  dir: string,
): DiscoveredExtension[] {
  const out: DiscoveredExtension[] = [];
  if (!existsSync(dir)) return out;
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    return out;
  }
  if (!stat.isDirectory()) return out;

  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  entries.sort();

  for (const entry of entries) {
    const fullPath = join(dir, entry);
    let entryStat;
    try {
      entryStat = statSync(fullPath);
    } catch {
      continue;
    }

    if (entryStat.isFile() && isExtensionFile(fullPath)) {
      out.push(candidate(source, origin, fullPath, fullPath));
      continue;
    }

    if (!entryStat.isDirectory()) continue;

    const packaged = packageCandidates(source, origin, fullPath);
    if (packaged !== undefined) {
      out.push(...packaged);
      continue;
    }

    const index = indexEntry(fullPath);
    if (index) out.push(candidate(source, origin, fullPath, index));
  }

  return out;
}

function discoverPath(
  source: ExtensionSource,
  origin: string,
  inputPath: string,
): DiscoveredExtension[] {
  if (!existsSync(inputPath)) return [];
  let stat;
  try {
    stat = statSync(inputPath);
  } catch {
    return [];
  }
  if (stat.isFile()) {
    if (!isExtensionFile(inputPath)) return [];
    return [candidate(source, origin, inputPath, inputPath)];
  }
  if (stat.isDirectory()) {
    const packaged = packageCandidates(source, origin, inputPath);
    if (packaged !== undefined) return packaged;
    const index = indexEntry(inputPath);
    if (index) return [candidate(source, origin, inputPath, index)];
    return discoverDirectory(source, origin, inputPath);
  }
  return [];
}

function settingsExtensionPaths(settingsPath: string): string[] {
  const raw = readJson(settingsPath);
  if (!isRecord(raw)) return [];
  const extensions = raw.extensions;
  if (!Array.isArray(extensions)) return [];
  return extensions
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => resolve(dirname(settingsPath), entry));
}

function uniqueIds(entries: DiscoveredExtension[]): DiscoveredExtension[] {
  const used = new Set<string>();
  return entries.map((entry) => {
    if (!used.has(entry.id)) {
      used.add(entry.id);
      return entry;
    }
    const base = `${entry.id}:${basename(stripExtension(entry.entryPath))}`;
    let id = base;
    let suffix = 2;
    while (used.has(id)) id = `${base}:${suffix++}`;
    used.add(id);
    return { ...entry, id };
  });
}

export function discoverExtensions(
  options: DiscoverExtensionsOptions = {},
): DiscoveredExtension[] {
  const out: DiscoveredExtension[] = [];
  const cwd = options.cwd ? resolve(options.cwd) : undefined;

  for (const cliPath of options.cliPaths ?? []) {
    out.push(...discoverPath("cli", "cli", cliPath));
  }

  if (cwd) {
    out.push(
      ...discoverDirectory(
        "project",
        "pi project",
        join(cwd, ".pi", "extensions"),
      ),
    );
  }

  if (options.agentDir) {
    out.push(
      ...discoverDirectory(
        "user",
        "pi global",
        join(options.agentDir, "extensions"),
      ),
    );
  }

  // Settings entries come after extension directories so directory discovery
  // wins duplicate-resolution ties.
  if (options.agentDir) {
    for (const path of settingsExtensionPaths(
      join(options.agentDir, "settings.json"),
    )) {
      out.push(...discoverPath("user", "pi global settings", path));
    }
  }
  if (cwd) {
    for (const path of settingsExtensionPaths(
      join(cwd, ".pi", "settings.json"),
    )) {
      out.push(...discoverPath("project", "pi project settings", path));
    }
  }

  // Atom-native directories are the lowest-precedence discovery source.
  if (options.userDir) {
    out.push(...discoverDirectory("user", "atom global", options.userDir));
  }
  if (options.projectDir) {
    out.push(
      ...discoverDirectory("project", "atom project", options.projectDir),
    );
  }

  for (const root of options.packageRoots ?? []) {
    out.push(...discoverDirectory("package", "package", root));
  }

  if (options.installed && options.installed.length > 0) {
    const installedRoots = new Set<string>();
    const additions: DiscoveredExtension[] = [];
    for (const declaration of options.installed) {
      const dir =
        declaration.scope === "project"
          ? join(cwd ?? process.cwd(), ".atom-lite", "extensions")
          : options.userDir;
      if (!dir) continue;
      const target = resolve(dir, declaration.id);
      if (dirname(target) !== resolve(dir)) continue;
      installedRoots.add(target);
      const source: ExtensionSource =
        declaration.scope === "project" ? "project" : "user";
      const found = discoverPath(source, `installed:${declaration.id}`, target);
      if (found.length === 0 && !existsSync(target)) {
        additions.push({
          id: declaration.id,
          source,
          origin: `installed:${declaration.id}`,
          rootPath: target,
          entryPath: target,
          errors: [],
          trusted: source !== "project",
          skipReason: MISSING_INSTALL_HINT,
        });
      }
      for (const entry of found) {
        additions.push({
          ...entry,
          id: declaration.id,
          ...(declaration.enabled ? {} : { skipReason: "disabled" }),
        });
      }
    }
    if (installedRoots.size > 0) {
      const kept = out.filter(
        (entry) => !installedRoots.has(resolve(entry.rootPath)),
      );
      out.splice(0, out.length, ...kept, ...additions);
    }
  }

  const seen = new Set<string>();
  const deduped = out.filter((entry) => {
    const key = resolve(entry.entryPath);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const trustKey =
    cwd ?? (options.projectDir ? resolve(options.projectDir) : undefined);
  const trusted = new Set(
    (options.trustedProjects ?? []).map((path) => resolve(path)),
  );
  const denied = new Set(
    (options.deniedProjects ?? []).map((path) => resolve(path)),
  );

  const resolved = uniqueIds(deduped).map((entry) => {
    if (entry.skipReason === "disabled") return entry;
    if (entry.source !== "project") {
      return { ...entry, trusted: true };
    }
    if (trustKey && denied.has(trustKey)) {
      return {
        ...entry,
        trusted: false,
        skipReason: "project extensions are denied",
      };
    }
    if (trustKey && trusted.has(trustKey)) {
      return { ...entry, trusted: true, skipReason: undefined };
    }
    return {
      ...entry,
      trusted: false,
      skipReason: "project is not trusted",
    };
  });

  return resolved.map((entry) => {
    const warnings = engineWarnings(entry.manifest);
    return warnings.length > 0 ? { ...entry, warnings } : entry;
  });
}

export function formatExtensionDiscovery(
  extensions: DiscoveredExtension[],
): string {
  if (extensions.length === 0) return "No extensions found.";
  return extensions
    .map((extension) => {
      const status =
        extension.errors.length > 0
          ? `invalid: ${extension.errors.join("; ")}`
          : extension.skipReason
            ? `skipped: ${extension.skipReason}`
            : "ok";
      const manifestName = extension.manifest?.name;
      const label = manifestName
        ? `${manifestName} (${extension.id})`
        : extension.id;
      const warning = extension.warnings?.length
        ? `\twarning: ${extension.warnings.join("; ")}`
        : "";
      return `${extension.source}\t${label}\t${extension.entryPath}\t${status}${warning}`;
    })
    .join("\n");
}
