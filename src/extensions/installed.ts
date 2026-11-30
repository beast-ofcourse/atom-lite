import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  defaultUserConfigPath,
  defaultAgentDir,
  userConfigDir,
} from "../config/paths.js";
import {
  InstalledExtensionSchema,
  type InstalledExtension,
} from "../config/schema.js";
import { readUserConfig, updateUserConfig } from "../config/write.js";
import { describeScopes, parseScopeManifest } from "./manifest.js";
import { discoverExtensions, extensionSuffix } from "./discovery.js";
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
