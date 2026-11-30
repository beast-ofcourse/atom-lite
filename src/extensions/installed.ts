import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  defaultUserConfigPath,
  defaultAgentDir,
  userCacheDir,
  userConfigDir,
} from "../config/paths.js";
import {
  InstalledExtensionSchema,
  type InstalledExtension,
} from "../config/schema.js";
import { readUserConfig, updateUserConfig } from "../config/write.js";
import { describeScopes, parseScopeManifest } from "./manifest.js";
import {
  discoverExtensions,
  extensionSuffix,
  MISSING_INSTALL_HINT,
} from "./discovery.js";
import { ExtensionStore } from "./store.js";

export type InstallScope = "user" | "project";

export interface LocalInstallOptions {
  source: string;
  cwd: string;
  scope: InstallScope;
  name?: string;
  dryRun?: boolean;
}

export interface InstallPlan {
  id: string;
  source: string;
  scope: InstallScope;
  target: string;
  scopes: string[];
  legacy: boolean;
  kind: "file" | "directory";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function installedDir(scope: InstallScope): string {
  return scope === "user"
    ? join(userConfigDir(), "extensions")
    : join(process.cwd(), ".atom-lite", "extensions");
}

function declarationConfigPath(scope: InstallScope): string {
  return scope === "user"
    ? defaultUserConfigPath()
    : join(process.cwd(), ".atom-lite", "config.json");
}

export function readDeclarations(): InstalledExtension[] {
  const out: InstalledExtension[] = [];
  for (const scope of ["user", "project"] as const) {
    const extensions = readUserConfig(declarationConfigPath(scope)).extensions;
    if (!isObject(extensions) || !isObject(extensions.installed)) continue;
    for (const value of Object.values(extensions.installed)) {
      const parsed = InstalledExtensionSchema.safeParse(value);
      if (parsed.success) out.push(parsed.data);
    }
  }
  return out;
}

export function findInstalled(
  idOrSource: string,
): { declaration: InstalledExtension; configPath: string } | undefined {
  const match = readDeclarations().find(
    (declaration) =>
      declaration.id === idOrSource || declaration.source === idOrSource,
  );
  if (!match) return undefined;
  return {
    declaration: match,
    configPath: declarationConfigPath(match.scope),
  };
}

function sourceScopes(source: string, kind: InstallPlan["kind"]): {
  scopes: string[];
  legacy: boolean;
} {
  const root = kind === "file" ? dirname(source) : source;
  const packagePath = join(root, "package.json");
  if (!existsSync(packagePath)) return { scopes: [], legacy: true };
  try {
    const raw = JSON.parse(readFileSync(packagePath, "utf8")) as Record<
      string,
      unknown
    >;
    const declaration = isObject(raw.atom) ? raw.atom : raw.pi;
    const permissions = isObject(declaration)
      ? declaration.permissions
      : undefined;
    const { manifest, errors } = parseScopeManifest(permissions);
    if (!manifest || errors.length > 0) return { scopes: [], legacy: true };
    return { scopes: describeScopes(manifest), legacy: false };
  } catch {
    return { scopes: [], legacy: true };
  }
}

export function planLocalInstall(options: LocalInstallOptions): InstallPlan {
  const source = resolve(options.cwd, options.source);
  if (!existsSync(source)) {
    throw new Error(`source does not exist: ${options.source}`);
  }
  const stat = statSync(source);
  let kind: InstallPlan["kind"] | undefined;
  if (stat.isDirectory()) kind = "directory";
  else if (stat.isFile() && extensionSuffix(source)) kind = "file";
  if (!kind) {
    throw new Error(
      "source must be a .js, .mjs, .ts or .lua file or a directory",
    );
  }

  const suffix = kind === "file" ? extensionSuffix(source)! : "";
  const derived = suffix ? basename(source).slice(0, -suffix.length) : basename(source);
  const id = options.name ?? derived;
  if (id === "" || id === "." || id === ".." || basename(id) !== id) {
    throw new Error(`invalid extension id: ${id}`);
  }

  const dir = resolve(installedDir(options.scope));
  const target = resolve(dir, id);
  if (dirname(target) !== dir) {
    throw new Error(`extension id escapes the install directory: ${id}`);
  }

  const existing = findInstalled(id);
  if (existing && existing.declaration.source !== source) {
    throw new Error(
      `"${id}" is already installed from a different source; use --name to choose another id`,
    );
  }

  const { scopes, legacy } = sourceScopes(source, kind);
  return { id, source, scope: options.scope, target, scopes, legacy, kind };
}

export interface InstallResult {
  plan: InstallPlan;
  created: boolean;
  noop: boolean;
}

export function installLocal(options: LocalInstallOptions): InstallResult {
  const plan = planLocalInstall(options);
  if (options.dryRun) return { plan, created: false, noop: false };
  if (findInstalled(plan.id)) return { plan, created: false, noop: true };

  mkdirSync(dirname(plan.target), { recursive: true });
  rmSync(plan.target, { recursive: true, force: true });

  if (plan.kind === "directory") {
    try {
      symlinkSync(plan.source, plan.target, "dir");
    } catch {
      cpSync(plan.source, plan.target, { recursive: true });
    }
  } else {
    mkdirSync(plan.target, { recursive: true });
    const entry = basename(plan.source);
    const entryPath = join(plan.target, entry);
    try {
      symlinkSync(plan.source, entryPath, "file");
    } catch {
      copyFileSync(plan.source, entryPath);
    }
    writeFileSync(
      join(plan.target, "package.json"),
      JSON.stringify({ atom: { extensions: [entry] } }, null, 2) + "\n",
    );
  }

  updateUserConfig((config) => {
    const extensions = isObject(config.extensions) ? config.extensions : {};
    const installed = isObject(extensions.installed)
      ? { ...extensions.installed }
      : {};
    installed[plan.id] = {
      id: plan.id,
      source: plan.source,
      scope: plan.scope,
      enabled: true,
      installKind: "local",
    };
    extensions.installed = installed;
    config.extensions = extensions;
  }, declarationConfigPath(plan.scope));

  return { plan, created: true, noop: false };
}

export function removeInstalled(
  idOrSource: string,
): InstalledExtension | undefined {
  const found = findInstalled(idOrSource);
  if (!found) return undefined;
  const { declaration, configPath } = found;

  updateUserConfig((config) => {
    const extensions = isObject(config.extensions) ? config.extensions : {};
    if (!isObject(extensions.installed)) return;
    const installed = { ...extensions.installed };
    delete installed[declaration.id];
    extensions.installed = installed;
    config.extensions = extensions;
  }, configPath);

  const dir = resolve(installedDir(declaration.scope));
  const target = resolve(dir, declaration.id);
  if (dirname(target) === dir) {
    rmSync(target, { recursive: true, force: true });
  }
  new ExtensionStore({
    id: declaration.id,
    agentDir: defaultAgentDir(),
  }).archive();
  return declaration;
}

export function resolveInstalledFixture(id: string): string | undefined {
  const found = findInstalled(id);
  if (!found || found.declaration.id !== id) return undefined;
  return discoverExtensions({
    cwd: process.cwd(),
    userDir: installedDir("user"),
    installed: [found.declaration],
  }).find((entry) => entry.id === id)?.entryPath;
}

export function setInstalledEnabled(id: string, enabled: boolean): boolean {
  const found = findInstalled(id);
  if (!found || found.declaration.id !== id) return false;
  updateUserConfig((config) => {
    const extensions = isObject(config.extensions) ? config.extensions : {};
    if (!isObject(extensions.installed)) return;
    const installed = { ...extensions.installed };
    const declaration = installed[id];
    if (!isObject(declaration)) return;
    installed[id] = { ...declaration, enabled };
    extensions.installed = installed;
    config.extensions = extensions;
  }, found.configPath);
  return true;
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const NPM_SPEC = /^(@?[\w.-]+\/)?[\w.-]+(?:@[^\s]+)?$/;

class NpmError extends Error {
  constructor(
    message: string,
    readonly output: string,
  ) {
    super(message);
  }
}

function readPackageFacts(path: string): Record<string, unknown> | undefined {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return isObject(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function readTarballFacts(path: string): Record<string, unknown> | undefined {
  try {
    const archive = gunzipSync(readFileSync(path));
    for (let offset = 0; offset + 512 <= archive.length; ) {
      const header = archive.subarray(offset, offset + 512);
      if (header.every((byte) => byte === 0)) break;
      const name = header
        .subarray(0, 100)
        .toString("utf8")
        .replace(/\0.*$/, "");
      const sizeText = header
        .subarray(124, 136)
        .toString("utf8")
        .replace(/\0.*$/, "")
        .trim();
      const size = parseInt(sizeText, 8) || 0;
      if (name === "package/package.json") {
        const raw = JSON.parse(
          archive.subarray(offset + 512, offset + 512 + size).toString("utf8"),
        ) as unknown;
        return isObject(raw) ? raw : undefined;
      }
      offset += 512 + Math.ceil(size / 512) * 512;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function scopesFromFacts(raw?: Record<string, unknown>): {
  scopes: string[];
  legacy: boolean;
} {
  if (!raw) return { scopes: [], legacy: true };
  const declaration = isObject(raw.atom) ? raw.atom : raw.pi;
  const permissions = isObject(declaration) ? declaration.permissions : undefined;
  if (!isObject(permissions)) return { scopes: [], legacy: true };
  const { manifest, errors } = parseScopeManifest(permissions);
  if (!manifest || errors.length > 0) return { scopes: [], legacy: true };
  return { scopes: describeScopes(manifest), legacy: false };
}

export interface NpmSource {
  spec: string;
  name: string;
  id: string;
  version?: string;
  pin?: string;
  archive: boolean;
  facts?: Record<string, unknown>;
}

export function parseNpmSource(
  source: string,
  cwd = process.cwd(),
): NpmSource {
  const spec = source.startsWith("npm:") ? source.slice(4) : source;
  if (spec.trim() === "") throw new Error("npm source is empty");

  const file = /^file:(.+)$/.exec(spec);
  let name: string | undefined;
  let version: string | undefined;
  let facts: Record<string, unknown> | undefined;
  let archive = false;
  if (file) {
    const path = resolve(cwd, file[1]);
    archive = /\.(tgz|tar\.gz)$/i.test(path);
    facts = archive
      ? readTarballFacts(path)
      : readPackageFacts(join(path, "package.json"));
    name = typeof facts?.name === "string" ? facts.name : undefined;
    version = typeof facts?.version === "string" ? facts.version : undefined;
    if (!name) throw new Error(`cannot determine package name from ${source}`);
  } else {
    const scoped = /^(@[^/]+\/[^@]+)(?:@(.+))?$/.exec(spec);
    const bare = /^([^@/]+)(?:@(.+))?$/.exec(spec);
    const match = scoped ?? bare;
    if (!match) throw new Error(`invalid npm source: ${source}`);
    name = match[1];
    version = match[2];
  }

  const id = name.split("/").pop()!.replace(/[^A-Za-z0-9._-]/g, "-");
  if (id === "" || id === "." || id === "..") {
    throw new Error(`invalid npm package name: ${name}`);
  }

  return {
    spec,
    name,
    id,
    version,
    pin: version && EXACT_VERSION.test(version) && (archive || !file) ? version : undefined,
    archive,
    facts,
  };
}

export function isNpmSourceLike(source: string, cwd = process.cwd()): boolean {
  if (source.startsWith("npm:")) return true;
  if (
    !source ||
    source.startsWith(".") ||
    source.startsWith("file:") ||
    source.startsWith("git") ||
    source.includes("://") ||
    source.includes("\\") ||
    isAbsolute(source)
  ) {
    return false;
  }
  return !existsSync(resolve(cwd, source)) && NPM_SPEC.test(source);
}

export interface NpmInstallPlan {
  id: string;
  source: string;
  scope: InstallScope;
  target: string;
  scopes: string[];
  legacy: boolean;
  npm: NpmSource;
}

export function planNpmInstall(options: {
  source: string;
  cwd: string;
  scope: InstallScope;
  name?: string;
}): NpmInstallPlan {
  const npm = parseNpmSource(options.source, options.cwd);
  const id = options.name ?? npm.id;
  if (id === "" || id === "." || id === ".." || basename(id) !== id) {
    throw new Error(`invalid extension id: ${id}`);
  }
  const dir = resolve(installedDir(options.scope));
  const target = resolve(dir, id);
  if (dirname(target) !== dir) {
    throw new Error(`extension id escapes the install directory: ${id}`);
  }
  const existing = findInstalled(id);
  if (existing && existing.declaration.source !== options.source) {
    throw new Error(
      `"${id}" is already installed from a different source; use --name to choose another id`,
    );
  }
  const { scopes, legacy } = scopesFromFacts(npm.facts);
  return {
    id,
    source: options.source,
    scope: options.scope,
    target,
    scopes,
    legacy,
    npm,
  };
}

function installedPackagePath(target: string, name: string): string {
  return join(target, "node_modules", ...name.split("/"), "package.json");
}

function installedVersion(target: string, name: string): string | undefined {
  const facts = readPackageFacts(installedPackagePath(target, name));
  return typeof facts?.version === "string" ? facts.version : undefined;
}

function writeManagedManifest(
  plan: NpmInstallPlan,
  installed: Record<string, unknown>,
): void {
  const declaration = isObject(installed.atom)
    ? installed.atom
    : isObject(installed.pi)
      ? installed.pi
      : undefined;
  const packageDir = dirname(installedPackagePath(plan.target, plan.npm.name));
  const entriesRaw = declaration?.extensions;
  const entries = Array.isArray(entriesRaw)
    ? entriesRaw.filter((entry): entry is string => typeof entry === "string")
    : [];
  const extensions = (entries.length > 0 ? entries : ["index.js"]).map((entry) =>
    relative(plan.target, resolve(packageDir, entry)),
  );
  const manifest: Record<string, unknown> = {
    name: plan.id,
    ...(typeof installed.version === "string"
      ? { version: installed.version }
      : {}),
    private: true,
    dependencies: { [plan.npm.name]: plan.npm.spec },
    atom: {
      extensions,
      ...(isObject(declaration?.permissions)
        ? { permissions: declaration.permissions }
        : {}),
    },
  };
  writeFileSync(
    join(plan.target, "package.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
}

function materializeNpm(plan: NpmInstallPlan, allowScripts: boolean): string {
  rmSync(plan.target, { recursive: true, force: true });
  mkdirSync(plan.target, { recursive: true });
  writeFileSync(
    join(plan.target, "package.json"),
    JSON.stringify(
      {
        name: plan.id,
        private: true,
        dependencies: { [plan.npm.name]: plan.npm.spec },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(join(plan.target, ".gitignore"), "node_modules/\n");

  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = ["install", "--no-audit", "--no-fund"];
  if (!allowScripts) args.push("--ignore-scripts");
  const run = spawnSync(npmCommand, args, {
    cwd: plan.target,
    encoding: "utf8",
    timeout: 120_000,
  });
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}${run.error?.message ?? ""}`;
  if (run.error || run.status !== 0) {
    rmSync(plan.target, { recursive: true, force: true });
    throw new NpmError(
      `npm install failed for ${plan.source}: ${output.trim().split("\n")[0]}`,
      output,
    );
  }

  if (allowScripts) {
    const approve = spawnSync(npmCommand, ["install-scripts", "approve", "--all"], {
      cwd: plan.target,
      encoding: "utf8",
      timeout: 120_000,
    });
    if (approve.status === 0) {
      const rebuild = spawnSync(npmCommand, ["rebuild"], {
        cwd: plan.target,
        encoding: "utf8",
        timeout: 120_000,
      });
      if (rebuild.status !== 0) {
        rmSync(plan.target, { recursive: true, force: true });
        throw new NpmError(
          `npm rebuild failed for ${plan.source}`,
          `${rebuild.stdout ?? ""}${rebuild.stderr ?? ""}`,
        );
      }
    }
  }

  const packagePath = installedPackagePath(plan.target, plan.npm.name);
  const installed = readPackageFacts(packagePath);
  if (!installed) {
    rmSync(plan.target, { recursive: true, force: true });
    throw new NpmError(
      `npm install produced no package for ${plan.source}`,
      output,
    );
  }
  writeManagedManifest(plan, installed);
  return typeof installed.version === "string" ? installed.version : "";
}

export interface NpmInstallResult {
  plan: NpmInstallPlan;
  created: boolean;
  noop: boolean;
}

export function installNpm(
  plan: NpmInstallPlan,
  allowScripts = false,
): NpmInstallResult {
  const existing = findInstalled(plan.id);
  if (
    existing?.declaration.source === plan.source &&
    existsSync(plan.target)
  ) {
    return { plan, created: false, noop: true };
  }
  materializeNpm(plan, allowScripts);
  updateUserConfig((config) => {
    const extensions = isObject(config.extensions) ? config.extensions : {};
    const installed = isObject(extensions.installed)
      ? { ...extensions.installed }
      : {};
    installed[plan.id] = {
      id: plan.id,
      source: plan.source,
      scope: plan.scope,
      enabled: true,
      ...(plan.npm.pin ? { pin: plan.npm.pin } : {}),
      installKind: "npm",
    };
    extensions.installed = installed;
    config.extensions = extensions;
  }, declarationConfigPath(plan.scope));
  return { plan, created: true, noop: false };
}

export interface NpmUpdateResult {
  id: string;
  changed: boolean;
  before?: string;
  after?: string;
  reason?: "pinned" | "offline";
}

function isOfflineError(output: string): boolean {
  return /ENOTFOUND|ENETUNREACH|EAI_AGAIN|ERR_NETWORK|ENOTCACHED|\boffline\b/i.test(
    output,
  );
}

export function updateNpm(
  declaration: InstalledExtension,
  allowScripts = false,
): NpmUpdateResult {
  const { id } = declaration;
  if (declaration.pin) {
    return { id, changed: false, before: declaration.pin, reason: "pinned" };
  }
  if (process.env.npm_config_offline === "true") {
    return { id, changed: false, reason: "offline" };
  }

  const plan = planNpmInstall({
    source: declaration.source,
    cwd: process.cwd(),
    scope: declaration.scope,
    name: id,
  });
  const managed = readPackageFacts(join(plan.target, "package.json"));
  const before =
    typeof managed?.version === "string"
      ? managed.version
      : installedVersion(plan.target, plan.npm.name);
  const missing = !existsSync(plan.target);
  const backup = `${plan.target}.bak`;
  rmSync(backup, { recursive: true, force: true });
  if (!missing) renameSync(plan.target, backup);

  try {
    const after = materializeNpm(plan, allowScripts);
    rmSync(backup, { recursive: true, force: true });
    return { id, changed: before !== after, before, after };
  } catch (error) {
    rmSync(plan.target, { recursive: true, force: true });
    if (!missing && existsSync(backup)) renameSync(backup, plan.target);
    if (error instanceof NpmError && isOfflineError(error.output)) {
      return { id, changed: false, before, reason: "offline" };
    }
    throw error;
  }
}

export function resolveOneRunNpm(
  source: string,
  cwd = process.cwd(),
): string {
  const npm = parseNpmSource(source, cwd);
  const hash = createHash("sha256").update(npm.spec).digest("hex").slice(0, 16);
  const target = join(userCacheDir(), "one-run", hash, npm.id);
  const packagePath = installedPackagePath(target, npm.name);
  if (npm.pin && existsSync(packagePath)) return target;
  materializeNpm(
    {
      id: npm.id,
      source,
      scope: "user",
      target,
      scopes: [],
      legacy: true,
      npm,
    },
    false,
  );
  return target;
}
