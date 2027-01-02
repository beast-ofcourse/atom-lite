import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { gunzipSync } from "node:zlib";
import {
  defaultUserConfigPath,
  defaultAgentDir,
  userCacheDir,
  userConfigDir,
} from "../config/paths.js";
import {
  InstalledExtensionSchema,
  isSafeExtensionId,
  type InstalledExtension,
} from "../config/schema.js";
import { sanitizeInstalledDeclarations } from "../config/load.js";
import { isObject } from "../config/object.js";
import { readUserConfig, updateUserConfig } from "../config/write.js";
import { describeScopes, parseScopeManifest } from "./manifest.js";
import {
  discoverExtensions,
  extensionSuffix,
  MISSING_INSTALL_HINT,
} from "./discovery.js";
import { ExtensionStore } from "./store.js";
import { isProjectTrusted } from "./trust.js";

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
  manifest: Record<string, unknown>;
  entrypoints: string[];
}

export type SourceKind = "npm" | "git" | "local";

const SOURCE_KINDS: Record<
  "npm" | "git",
  { matches: (source: string, cwd: string) => boolean }
> = {
  npm: { matches: (source, cwd) => isNpmSourceLike(source, cwd) },
  git: {
    matches: (source, cwd) =>
      isGitSourceLike(source) || isGitHubShorthand(source, cwd),
  },
};

export function classifySource(
  source: string,
  cwd = process.cwd(),
): SourceKind {
  for (const [kind, parser] of Object.entries(SOURCE_KINDS) as [
    "npm" | "git",
    { matches: (source: string, cwd: string) => boolean },
  ][]) {
    if (parser.matches(source, cwd)) return kind;
  }
  return "local";
}

class SourceOperationError extends Error {
  constructor(
    message: string,
    readonly output: string,
  ) {
    super(message);
  }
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

export function readDeclarations(
  warn: (message: string) => void = (message) => {
    try {
      process.stderr.write(`atom-lite: ${message}\n`);
    } catch {
      // Diagnostics must never break startup.
    }
  },
): InstalledExtension[] {
  const out: InstalledExtension[] = [];
  for (const scope of ["user", "project"] as const) {
    const extensions = readUserConfig(declarationConfigPath(scope)).extensions;
    if (!isObject(extensions) || !isObject(extensions.installed)) continue;
    const sanitized = sanitizeInstalledDeclarations(
      extensions.installed,
      scope,
      warn,
    );
    for (const value of Object.values(sanitized)) {
      out.push(value as InstalledExtension);
    }
  }
  return out;
}

export function findInstalled(
  idOrSource: string,
): { declaration: InstalledExtension; configPath: string } | undefined {
  const match = readDeclarations().find((declaration) => {
    if (declaration.id === idOrSource || declaration.source === idOrSource)
      return true;
    if (
      declaration.installKind === "git" &&
      (isGitSourceLike(idOrSource) || isGitHubShorthand(idOrSource))
    ) {
      try {
        return gitIdentity(declaration.source) === gitIdentity(idOrSource);
      } catch {
        return false;
      }
    }
    return false;
  });
  if (!match) return undefined;
  return {
    declaration: match,
    configPath: declarationConfigPath(match.scope),
  };
}

function editDeclarations(
  configPath: string,
  edit: (installed: Record<string, unknown>) => void,
): void {
  updateUserConfig((config) => {
    const extensions = isObject(config.extensions) ? config.extensions : {};
    const installed = isObject(extensions.installed)
      ? { ...extensions.installed }
      : {};
    edit(installed);
    extensions.installed = installed;
    config.extensions = extensions;
  }, configPath);
}

function writeDeclaration(
  declaration: InstalledExtension,
  configPath: string,
): void {
  editDeclarations(configPath, (installed) => {
    installed[declaration.id] = declaration;
  });
}

function patchDeclaration(
  id: string,
  configPath: string,
  patch: Record<string, unknown>,
): void {
  editDeclarations(configPath, (installed) => {
    if (isObject(installed[id])) installed[id] = { ...installed[id], ...patch };
  });
}

function deleteDeclaration(id: string, configPath: string): void {
  editDeclarations(configPath, (installed) => {
    delete installed[id];
  });
}

function validateId(id: string): string {
  if (!isSafeExtensionId(id)) {
    throw new Error(`invalid extension id: ${id}`);
  }
  return id;
}

function installTarget(scope: InstallScope, id: string): string {
  const dir = resolve(installedDir(scope));
  const target = resolve(dir, id);
  if (dirname(target) !== dir) {
    throw new Error(`extension id escapes the install directory: ${id}`);
  }
  return target;
}

function sourcePlan(
  raw: Record<string, unknown> | undefined,
  packageDir: string,
  target: string,
  scopeRaw = raw,
): {
  manifest: Record<string, unknown>;
  entrypoints: string[];
  scopes: string[];
  legacy: boolean;
} {
  const declaration = isObject(raw?.atom)
    ? raw.atom
    : isObject(raw?.pi)
      ? raw.pi
      : undefined;
  const entries = Array.isArray(declaration?.extensions)
    ? declaration.extensions.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  const names = entries.length > 0 ? entries : ["index.js"];
  const entrypoints = names.map((entry) =>
    relative(target, resolve(packageDir, entry)),
  );
  const { scopes, legacy } = scopesFromFacts(scopeRaw);
  return {
    manifest: raw ?? { atom: { extensions: names } },
    entrypoints,
    scopes,
    legacy,
  };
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
  const derived = suffix
    ? basename(source).slice(0, -suffix.length)
    : basename(source);
  const id = validateId(options.name ?? derived);
  const target = installTarget(options.scope, id);

  const existing = findInstalled(id);
  if (existing && existing.declaration.source !== source) {
    throw new Error(
      `"${id}" is already installed from a different source; use --name to choose another id`,
    );
  }

  const raw =
    kind === "directory"
      ? readPackageFacts(join(source, "package.json"))
      : { atom: { extensions: [basename(source)] } };
  const scopeRaw =
    kind === "file"
      ? readPackageFacts(join(dirname(source), "package.json"))
      : raw;
  const { manifest, entrypoints, scopes, legacy } = sourcePlan(
    raw,
    target,
    target,
    scopeRaw,
  );
  return {
    id,
    source,
    scope: options.scope,
    target,
    scopes,
    legacy,
    kind,
    manifest,
    entrypoints,
  };
}

export interface InstallResult {
  plan: InstallPlan;
  created: boolean;
  noop: boolean;
}

export function installLocal(options: LocalInstallOptions): InstallResult {
  const plan = planLocalInstall(options);
  if (options.dryRun) return { plan, created: false, noop: false };
  if (findInstalled(plan.id) && existsSync(plan.target)) {
    return { plan, created: false, noop: true };
  }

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

  writeDeclaration(
    {
      id: plan.id,
      source: plan.source,
      scope: plan.scope,
      enabled: true,
      installKind: "local",
    },
    declarationConfigPath(plan.scope),
  );

  return { plan, created: true, noop: false };
}

export function removeInstalled(
  idOrSource: string,
): InstalledExtension | undefined {
  const found = findInstalled(idOrSource);
  if (!found) return undefined;
  const { declaration, configPath } = found;
  validateId(declaration.id);

  deleteDeclaration(declaration.id, configPath);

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
  patchDeclaration(id, found.configPath, { enabled });
  return true;
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const NPM_SPEC = /^(?:@[^/\s]+\/)?[^@/\s]+(?:@[^\s]+)?$/;
const GITHUB_SHORTHAND = /^([A-Za-z0-9_.-]+)\/[A-Za-z0-9_.-]+(?:[#@].+)?$/;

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
    for (let offset = 0; offset + 512 <= archive.length;) {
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
  const permissions = isObject(declaration)
    ? declaration.permissions
    : undefined;
  if (!isObject(permissions)) return { scopes: [], legacy: true };
  const { manifest, errors } = parseScopeManifest(permissions);
  if (!manifest || errors.length > 0) return { scopes: [], legacy: true };
  return { scopes: describeScopes(manifest), legacy: false };
}

export interface NpmSource {
  spec: string;
  /** Passed to `npm install`; file paths are absolute so npm resolves them from the target. */
  installSpec: string;
  name: string;
  id: string;
  version?: string;
  pin?: string;
  archive: boolean;
  facts?: Record<string, unknown>;
}

export function parseNpmSource(source: string, cwd = process.cwd()): NpmSource {
  const spec = source.startsWith("npm:") ? source.slice(4) : source;
  if (spec.trim() === "") throw new Error("npm source is empty");

  const file = /^file:(.+)$/.exec(spec);
  let name: string | undefined;
  let version: string | undefined;
  let facts: Record<string, unknown> | undefined;
  let archive = false;
  let installSpec = spec;
  if (file) {
    const path = resolve(cwd, file[1]);
    installSpec = `file:${path}`;
    archive = /\.(tgz|tar\.gz)$/i.test(path);
    facts = archive
      ? readTarballFacts(path)
      : readPackageFacts(join(path, "package.json"));
    name = typeof facts?.name === "string" ? facts.name : undefined;
    version = typeof facts?.version === "string" ? facts.version : undefined;
    if (!name) throw new Error(`cannot determine package name from ${source}`);
  } else {
    if (!NPM_SPEC.test(spec)) throw new Error(`invalid npm source: ${source}`);
    const scoped = /^(@[^/]+\/[^@]+)(?:@(.+))?$/.exec(spec);
    const bare = /^([^@/]+)(?:@(.+))?$/.exec(spec);
    const match = scoped ?? bare;
    if (!match) throw new Error(`invalid npm source: ${source}`);
    name = match[1];
    version = match[2];
  }

  const id = name
    .split("/")
    .pop()!
    .replace(/[^A-Za-z0-9._-]/g, "-");
  if (id === "" || id === "." || id === "..") {
    throw new Error(`invalid npm package name: ${name}`);
  }

  return {
    spec,
    installSpec,
    name,
    id,
    version,
    pin:
      version && EXACT_VERSION.test(version) && (archive || !file)
        ? version
        : undefined,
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

export function npmIdentity(source: string, cwd = process.cwd()): string {
  return parseNpmSource(source, cwd).name;
}

/** `owner/repo` is GitHub shorthand, never an npm name; a dotted first segment is a host. */
export function isGitHubShorthand(
  source: string,
  cwd = process.cwd(),
): boolean {
  const match = GITHUB_SHORTHAND.exec(source);
  if (!match || match[1].includes(".")) return false;
  return !existsSync(resolve(cwd, source));
}

function registryFacts(spec: string): Record<string, unknown> | undefined {
  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  const run = spawnSync(npmCommand, ["view", spec, "--json"], {
    encoding: "utf8",
    timeout: 15_000,
    env: {
      ...process.env,
      npm_config_fetch_retries: "0",
      npm_config_fetch_timeout: "5_000",
    },
  });
  if (run.status !== 0) return undefined;
  try {
    const raw = JSON.parse(run.stdout ?? "") as unknown;
    return isObject(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function npmFacts(npm: NpmSource): Record<string, unknown> | undefined {
  if (npm.facts || npm.archive || npm.spec.startsWith("file:"))
    return npm.facts;
  return registryFacts(npm.spec);
}

export interface NpmInstallPlan {
  id: string;
  source: string;
  scope: InstallScope;
  target: string;
  scopes: string[];
  legacy: boolean;
  manifest: Record<string, unknown>;
  entrypoints: string[];
  npm: NpmSource;
}

export function planNpmInstall(options: {
  source: string;
  cwd: string;
  scope: InstallScope;
  name?: string;
}): NpmInstallPlan {
  const npm = parseNpmSource(options.source, options.cwd);
  const id = validateId(options.name ?? npm.id);
  const target = installTarget(options.scope, id);
  const existing = findInstalled(id);
  if (existing) {
    const same =
      existing.declaration.installKind === "npm"
        ? npmIdentity(existing.declaration.source, options.cwd) === npm.name
        : existing.declaration.source === options.source;
    if (!same) {
      throw new Error(
        `"${id}" is already installed from a different source; use --name to choose another id`,
      );
    }
  }
  const facts = npmFacts(npm);
  const { manifest, entrypoints, scopes, legacy } = sourcePlan(
    facts,
    dirname(installedPackagePath(target, npm.name)),
    target,
  );
  return {
    id,
    source: options.source,
    scope: options.scope,
    target,
    scopes,
    legacy,
    manifest,
    entrypoints,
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
  plan: Pick<NpmInstallPlan, "id" | "target" | "npm">,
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
  const extensions = (entries.length > 0 ? entries : ["index.js"]).map(
    (entry) => relative(plan.target, resolve(packageDir, entry)),
  );
  const managed = readPackageFacts(join(plan.target, "package.json"));
  const dependencies = isObject(managed?.dependencies)
    ? managed.dependencies
    : {};
  const manifest: Record<string, unknown> = {
    name: plan.id,
    ...(typeof installed.version === "string"
      ? { version: installed.version }
      : {}),
    private: true,
    dependencies,
    atom: {
      extensions,
      ...(isObject(declaration?.permissions)
        ? { permissions: declaration.permissions }
        : {}),
      ...(Array.isArray(declaration?.capabilities)
        ? { capabilities: declaration.capabilities }
        : {}),
      ...(isObject(declaration?.engines)
        ? { engines: declaration.engines }
        : {}),
    },
  };
  writeFileSync(
    join(plan.target, "package.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
}

function materializeNpm(
  plan: Pick<NpmInstallPlan, "id" | "source" | "target" | "npm">,
  allowScripts: boolean,
): string {
  rmSync(plan.target, { recursive: true, force: true });
  mkdirSync(plan.target, { recursive: true });
  writeFileSync(
    join(plan.target, "package.json"),
    JSON.stringify({ name: plan.id, private: true }, null, 2) + "\n",
  );
  writeFileSync(join(plan.target, ".gitignore"), "node_modules/\n");

  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = ["install", plan.npm.installSpec, "--no-audit", "--no-fund"];
  if (!allowScripts) args.push("--ignore-scripts");
  const run = spawnSync(npmCommand, args, {
    cwd: plan.target,
    encoding: "utf8",
    timeout: 120_000,
  });
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}${run.error?.message ?? ""}`;
  if (run.error || run.status !== 0) {
    rmSync(plan.target, { recursive: true, force: true });
    throw new SourceOperationError(
      `npm install failed for ${plan.source}: ${output.trim().split("\n")[0]}`,
      output,
    );
  }

  if (allowScripts) {
    const approve = spawnSync(
      npmCommand,
      ["install-scripts", "approve", "--all"],
      {
        cwd: plan.target,
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    if (approve.status === 0) {
      const rebuild = spawnSync(npmCommand, ["rebuild"], {
        cwd: plan.target,
        encoding: "utf8",
        timeout: 120_000,
      });
      if (rebuild.status !== 0) {
        rmSync(plan.target, { recursive: true, force: true });
        throw new SourceOperationError(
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
    throw new SourceOperationError(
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
    existing?.declaration.installKind === "npm" &&
    npmIdentity(existing.declaration.source) === plan.npm.name &&
    existsSync(plan.target)
  ) {
    return { plan, created: false, noop: true };
  }
  materializeNpm(plan, allowScripts);
  writeDeclaration(
    {
      id: plan.id,
      source: plan.source,
      scope: plan.scope,
      enabled: true,
      ...(plan.npm.pin ? { pin: plan.npm.pin } : {}),
      installKind: "npm",
    },
    declarationConfigPath(plan.scope),
  );
  return { plan, created: true, noop: false };
}

export interface UpdateResult {
  id: string;
  changed: boolean;
  before?: string;
  after?: string;
  reason?: "pinned" | "offline";
}

function isOfflineError(output: string): boolean {
  return /ENOTFOUND|ENETUNREACH|EAI_AGAIN|ERR_NETWORK|ENOTCACHED|\boffline\b|could not resolve host|temporary failure in name resolution|connection timed out|unable to access/i.test(
    output,
  );
}

function withRollback<T>(
  target: string,
  materialize: () => T,
  recover: (error: unknown) => T | undefined,
): T {
  const missing = !existsSync(target);
  const backup = `${target}.bak`;
  rmSync(backup, { recursive: true, force: true });
  if (!missing) renameSync(target, backup);
  try {
    const result = materialize();
    rmSync(backup, { recursive: true, force: true });
    return result;
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    if (!missing && existsSync(backup)) renameSync(backup, target);
    const recovered = recover(error);
    if (recovered !== undefined) return recovered;
    throw error;
  }
}

function offlineUpdate(
  declaration: InstalledExtension,
  error: unknown,
  before?: string,
): UpdateResult | undefined {
  if (
    !(error instanceof SourceOperationError) ||
    !isOfflineError(error.output)
  ) {
    return undefined;
  }
  return {
    id: declaration.id,
    changed: false,
    ...(before === undefined ? {} : { before }),
    reason: "offline",
  };
}

function runUpdate(
  declaration: InstalledExtension,
  prepare: () => { target: string; before: string; materialize: () => string },
): UpdateResult {
  const { id } = declaration;
  if (declaration.pin) {
    return { id, changed: false, before: declaration.pin, reason: "pinned" };
  }
  if (process.env.npm_config_offline === "true") {
    return { id, changed: false, reason: "offline" };
  }
  let prepared: ReturnType<typeof prepare>;
  try {
    prepared = prepare();
  } catch (error) {
    const recovered = offlineUpdate(declaration, error);
    if (recovered) return recovered;
    throw error;
  }
  const { target, before, materialize } = prepared;
  const after = withRollback<string | UpdateResult>(
    target,
    materialize,
    (error) => offlineUpdate(declaration, error, before),
  );
  if (typeof after !== "string") return after;
  return { id, changed: before !== after, before, after };
}

export function updateNpm(
  declaration: InstalledExtension,
  allowScripts = false,
): UpdateResult {
  return runUpdate(declaration, () => {
    const plan = planNpmInstall({
      source: declaration.source,
      cwd: process.cwd(),
      scope: declaration.scope,
      name: declaration.id,
    });
    const managed = readPackageFacts(join(plan.target, "package.json"));
    const before =
      (typeof managed?.version === "string"
        ? managed.version
        : installedVersion(plan.target, plan.npm.name)) ?? "";
    return {
      target: plan.target,
      before,
      materialize: () => materializeNpm(plan, allowScripts),
    };
  });
}

export function resolveOneRunNpm(source: string, cwd = process.cwd()): string {
  const npm = parseNpmSource(source, cwd);
  const hash = createHash("sha256").update(npm.spec).digest("hex").slice(0, 16);
  const target = join(userCacheDir(), "one-run", hash, npm.id);
  const packagePath = installedPackagePath(target, npm.name);
  if (npm.pin && existsSync(packagePath)) return target;
  materializeNpm({ id: npm.id, source, target, npm }, false);
  return target;
}

const GIT_URL = /^(https?|ssh|git|file):\/\//i;
const SCP_GIT = /^(?:[^@/\s]+@)?([^:/\s]+):([^\s]+)$/;
const COMMIT_REF = /^[0-9a-f]{7,40}$/i;
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

function splitGitRef(source: string): { base: string; ref?: string } {
  const hash = source.indexOf("#");
  if (hash >= 0) {
    const ref = source.slice(hash + 1).trim();
    if (!ref) throw new Error(`git source has an empty ref: ${source}`);
    return { base: source.slice(0, hash), ref };
  }
  const at = source.lastIndexOf("@");
  if (at > 0) {
    const before = source.slice(0, at);
    const scheme = before.indexOf("://");
    const separator =
      scheme >= 0 ? before.indexOf("/", scheme + 3) : before.indexOf(":");
    if (separator >= 0 && at > separator) {
      return { base: before, ref: source.slice(at + 1) };
    }
    if (separator < 0 && before.includes("/")) {
      return { base: before, ref: source.slice(at + 1) };
    }
  }
  return { base: source };
}

function normalizeGitBase(base: string): {
  identity: string;
  cloneUrl: string;
} {
  let rest = base;
  if (/^git:/i.test(rest)) {
    rest = rest.slice(4);
    if (!GIT_URL.test(rest)) {
      const first = rest.split("/")[0];
      rest =
        first && !first.includes(".") && rest.includes("/")
          ? `https://github.com/${rest}`
          : `https://${rest}`;
      if (!/\.git$/i.test(rest)) rest += ".git";
    }
  } else if (!GIT_URL.test(rest)) {
    const shorthand = GITHUB_SHORTHAND.exec(rest);
    if (shorthand && !shorthand[1].includes(".")) {
      rest = `https://github.com/${rest}`;
      if (!/\.git$/i.test(rest)) rest += ".git";
    }
  }
  let identity: string;
  const cloneUrl = rest;
  if (GIT_URL.test(rest)) {
    const withoutScheme = rest.replace(GIT_URL, "");
    const slash = withoutScheme.indexOf("/");
    const authority = (
      slash >= 0 ? withoutScheme.slice(0, slash) : withoutScheme
    )
      .split("@")
      .pop()!;
    identity = `${authority.toLowerCase()}/${slash >= 0 ? withoutScheme.slice(slash + 1) : ""}`;
  } else {
    const scp = SCP_GIT.exec(rest);
    if (!scp) throw new Error(`invalid git source: ${base}`);
    identity = `${scp[1].toLowerCase()}/${scp[2]}`;
  }
  identity = identity
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/{2,}/g, "/");
  if (!identity || identity.includes("..")) {
    throw new Error(`invalid git source: ${base}`);
  }
  return { identity, cloneUrl };
}

export interface GitSource {
  identity: string;
  cloneUrl: string;
  ref?: string;
  id: string;
}

export function parseGitSource(source: string): GitSource {
  const { base, ref } = splitGitRef(source);
  const { identity, cloneUrl } = normalizeGitBase(base);
  if (ref && (!SAFE_REF.test(ref) || ref.includes(".."))) {
    throw new Error(`invalid git ref: ${ref}`);
  }
  const id =
    identity
      .split("/")
      .pop()!
      .replace(/[^A-Za-z0-9._-]/g, "-")
      .replace(/\.git$/i, "") || "";
  if (!id || id === "." || id === "..") {
    throw new Error(`invalid git repository name: ${base}`);
  }
  return { identity, cloneUrl, ref, id };
}

export function gitIdentity(source: string): string {
  return parseGitSource(source).identity;
}

export function isGitSourceLike(source: string): boolean {
  if (!source) return false;
  return (
    /^git:/i.test(source) ||
    GIT_URL.test(source) ||
    /^[^@/\s]+@[^:/\s]+:/.test(source)
  );
}

function gitRun(
  args: string[],
  cwd?: string,
): { status: number | null; output: string } {
  const run = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
  });
  return {
    status: run.status,
    output: `${run.stdout ?? ""}${run.stderr ?? ""}${run.error?.message ?? ""}`,
  };
}

function isPinnedRef(ref: string | undefined, target: string): boolean {
  if (!ref) return false;
  if (COMMIT_REF.test(ref)) return true;
  return (
    gitRun(["-C", target, "rev-parse", "--verify", `refs/tags/${ref}`])
      .status === 0
  );
}

function installGitDependencies(target: string, allowScripts: boolean): void {
  const facts = readPackageFacts(join(target, "package.json"));
  const dependencies = isObject(facts?.dependencies)
    ? Object.keys(facts.dependencies)
    : [];
  if (dependencies.length === 0) return;
  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = ["install", "--omit=dev", "--no-audit", "--no-fund"];
  if (!allowScripts) args.push("--ignore-scripts");
  const run = spawnSync(npmCommand, args, {
    cwd: target,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (run.error || run.status !== 0) {
    const output = `${run.stdout ?? ""}${run.stderr ?? ""}${run.error?.message ?? ""}`;
    throw new SourceOperationError(
      `dependency install failed for ${target}: ${output.trim().split("\n")[0]}`,
      output,
    );
  }
}

export interface GitInstallPlan {
  id: string;
  source: string;
  scope: InstallScope;
  target: string;
  git: GitSource;
  scopes: string[];
  legacy: boolean;
  manifest: Record<string, unknown>;
  entrypoints: string[];
}

function inspectGitSource(git: GitSource): ReturnType<typeof sourcePlan> {
  const dir = mkdtempSync(join(tmpdir(), "atom-lite-git-inspect-"));
  try {
    const clone = gitRun(["clone", "--", git.cloneUrl, dir]);
    if (clone.status !== 0) {
      throw new SourceOperationError(
        `git clone failed for ${git.identity}: ${clone.output.trim().split("\n")[0]}`,
        clone.output,
      );
    }
    if (git.ref) {
      const checkout = gitRun(["-C", dir, "checkout", git.ref]);
      if (checkout.status !== 0) {
        throw new SourceOperationError(
          `git checkout ${git.ref} failed for ${git.identity}: ${checkout.output.trim().split("\n")[0]}`,
          checkout.output,
        );
      }
    }
    return sourcePlan(readPackageFacts(join(dir, "package.json")), dir, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function planGitInstall(options: {
  source: string;
  scope: InstallScope;
  name?: string;
}): GitInstallPlan {
  const git = parseGitSource(options.source);
  const id = validateId(options.name ?? git.id);
  const target = installTarget(options.scope, id);
  const existing = findInstalled(id);
  if (existing) {
    const same =
      existing.declaration.installKind === "git"
        ? gitIdentity(existing.declaration.source) === git.identity
        : existing.declaration.source === options.source;
    if (!same) {
      throw new Error(
        `"${id}" is already installed from a different source; use --name to choose another id`,
      );
    }
  }
  const { manifest, entrypoints, scopes, legacy } = inspectGitSource(git);
  return {
    id,
    source: options.source,
    scope: options.scope,
    target,
    git,
    scopes,
    legacy,
    manifest,
    entrypoints,
  };
}

interface GitMaterial {
  commit: string;
  pinned: boolean;
}

function materializeGit(
  plan: Pick<GitInstallPlan, "source" | "target" | "git">,
  allowScripts: boolean,
): GitMaterial {
  try {
    rmSync(plan.target, { recursive: true, force: true });
    mkdirSync(dirname(plan.target), { recursive: true });
    const clone = gitRun(["clone", "--", plan.git.cloneUrl, plan.target]);
    if (clone.status !== 0) {
      throw new SourceOperationError(
        `git clone failed for ${plan.source}: ${clone.output.trim().split("\n")[0]}`,
        clone.output,
      );
    }
    if (plan.git.ref) {
      const checkout = gitRun(["-C", plan.target, "checkout", plan.git.ref]);
      if (checkout.status !== 0) {
        throw new SourceOperationError(
          `git checkout ${plan.git.ref} failed for ${plan.source}: ${checkout.output.trim().split("\n")[0]}`,
          checkout.output,
        );
      }
    }
    const head = gitRun(["-C", plan.target, "rev-parse", "HEAD"]);
    if (head.status !== 0) {
      throw new SourceOperationError(
        `cannot read git HEAD for ${plan.source}`,
        head.output,
      );
    }
    const pinned = isPinnedRef(plan.git.ref, plan.target);
    installGitDependencies(plan.target, allowScripts);
    return { commit: head.output.trim().split("\n")[0], pinned };
  } catch (error) {
    rmSync(plan.target, { recursive: true, force: true });
    throw error;
  }
}

export interface GitInstallResult {
  plan: GitInstallPlan;
  created: boolean;
  noop: boolean;
  commit?: string;
}

export function installGit(
  plan: GitInstallPlan,
  allowScripts = false,
): GitInstallResult {
  if (findInstalled(plan.id) && existsSync(plan.target)) {
    return { plan, created: false, noop: true };
  }
  const material = materializeGit(plan, allowScripts);
  writeDeclaration(
    {
      id: plan.id,
      source: plan.source,
      scope: plan.scope,
      enabled: true,
      ...(material.pinned && plan.git.ref ? { pin: plan.git.ref } : {}),
      installKind: "git",
    },
    declarationConfigPath(plan.scope),
  );
  return {
    plan,
    created: true,
    noop: false,
    commit: material.commit.slice(0, 7),
  };
}

export function updateGit(
  declaration: InstalledExtension,
  allowScripts = false,
): UpdateResult {
  return runUpdate(declaration, () => {
    const plan = planGitInstall({
      source: declaration.source,
      scope: declaration.scope,
      name: declaration.id,
    });
    const head = existsSync(plan.target)
      ? gitRun(["-C", plan.target, "rev-parse", "HEAD"])
      : undefined;
    const before =
      head?.status === 0 ? head.output.trim().split("\n")[0].slice(0, 7) : "";
    return {
      target: plan.target,
      before,
      materialize: () => materializeGit(plan, allowScripts).commit.slice(0, 7),
    };
  });
}

export function resolveOneRunGit(source: string): string {
  const git = parseGitSource(source);
  const hash = createHash("sha256")
    .update(`${git.identity}@${git.ref ?? ""}`)
    .digest("hex")
    .slice(0, 16);
  const cacheRoot = join(userCacheDir(), "one-run");
  const target = resolve(cacheRoot, hash, git.id);
  if (dirname(target) !== resolve(cacheRoot, hash)) {
    throw new Error(`invalid git source name: ${git.id}`);
  }
  if (git.ref && existsSync(target) && isPinnedRef(git.ref, target)) {
    return target;
  }
  materializeGit({ source, target, git }, false);
  return target;
}

export function healMissingInstalls(onError: (error: unknown) => void): void {
  const cwd = process.cwd();
  for (const declaration of readDeclarations()) {
    if (declaration.scope === "project" && !isProjectTrusted(cwd)) continue;
    const dir = resolve(installedDir(declaration.scope));
    const target = resolve(dir, declaration.id);
    if (dirname(target) !== dir || existsSync(target)) continue;
    try {
      if (declaration.installKind === "local") {
        installLocal({
          source: declaration.source,
          cwd,
          scope: declaration.scope,
          name: declaration.id,
        });
      } else if (declaration.installKind === "npm") {
        installNpm(
          planNpmInstall({
            source: declaration.source,
            cwd,
            scope: declaration.scope,
            name: declaration.id,
          }),
        );
      } else if (declaration.installKind === "git") {
        installGit(
          planGitInstall({
            source: declaration.source,
            scope: declaration.scope,
            name: declaration.id,
          }),
        );
      }
    } catch (error) {
      onError(error);
    }
  }
}
