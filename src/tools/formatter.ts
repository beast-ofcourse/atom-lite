import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, extname, join, resolve } from "node:path";
import { isWithinWorkspace } from "../security/paths.js";
import type { FormatterConfig, FormatterEntry } from "../config/schema.js";

export type { FormatterConfig, FormatterEntry };

export interface FormatterInfo {
  name: string;
  extensions: string[];
  command: string[];
  environment?: Record<string, string>;
  builtIn: boolean;
  enabled(): boolean;
}

export interface FormatterRunSpec {
  command: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}

export interface FormatterRunResult {
  code: number | null;
  timedOut?: boolean;
  error?: string;
}

export interface FormatterDeps {
  which?: (name: string) => boolean;
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string | undefined;
  run?: (spec: FormatterRunSpec) => Promise<FormatterRunResult>;
  warn?: (message: string) => void;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export type FormatFileResult =
  | { status: "formatted"; name: string }
  | { status: "failed"; name: string; message: string }
  | { status: "skipped" };

interface BuiltinDef {
  name: string;
  extensions: string[];
  command: string[];
  binary: string;
  localBin?: string;
  venvBin?: string;
  packageDeps?: string[];
}

const JS_EXTS = [
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".json",
  ".jsonc",
  ".css",
  ".scss",
  ".less",
  ".html",
  ".htm",
  ".vue",
];

const BUILTINS: BuiltinDef[] = [
  {
    name: "gofmt",
    extensions: [".go"],
    command: ["gofmt", "-w", "$FILE"],
    binary: "gofmt",
  },
  {
    name: "mix",
    extensions: [".ex", ".exs"],
    command: ["mix", "format", "$FILE"],
    binary: "mix",
  },
  {
    name: "oxfmt",
    extensions: JS_EXTS,
    command: ["oxfmt", "$FILE"],
    binary: "oxfmt",
    localBin: "node_modules/.bin/oxfmt",
    packageDeps: ["oxfmt"],
  },
  {
    name: "prettier",
    extensions: [
      ...JS_EXTS,
      ".md",
      ".mdx",
      ".yaml",
      ".yml",
      ".graphql",
      ".gql",
    ],
    command: ["prettier", "--write", "$FILE"],
    binary: "prettier",
    localBin: "node_modules/.bin/prettier",
    packageDeps: ["prettier"],
  },
  {
    name: "biome",
    extensions: [
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      ".ts",
      ".tsx",
      ".mts",
      ".cts",
      ".json",
      ".jsonc",
      ".css",
      ".scss",
      ".html",
    ],
    command: ["biome", "format", "--write", "$FILE"],
    binary: "biome",
    localBin: "node_modules/.bin/biome",
    packageDeps: ["@biomejs/biome"],
  },
  {
    name: "zig",
    extensions: [".zig"],
    command: ["zig", "fmt", "$FILE"],
    binary: "zig",
  },
  {
    name: "clang-format",
    extensions: [
      ".c",
      ".h",
      ".cpp",
      ".hpp",
      ".cc",
      ".cxx",
      ".hh",
      ".hxx",
      ".cs",
    ],
    command: ["clang-format", "-i", "$FILE"],
    binary: "clang-format",
  },
  {
    name: "ktlint",
    extensions: [".kt", ".kts"],
    command: ["ktlint", "-F", "$FILE"],
    binary: "ktlint",
  },
  {
    name: "ruff",
    extensions: [".py"],
    command: ["ruff", "format", "$FILE"],
    binary: "ruff",
    venvBin: ".venv/bin/ruff",
  },
  {
    name: "air",
    extensions: [".r", ".R"],
    command: ["air", "format", "$FILE"],
    binary: "air",
  },
  {
    name: "uv",
    extensions: [".py"],
    command: ["uv", "run", "ruff", "format", "$FILE"],
    binary: "uv",
  },
  {
    name: "rubocop",
    extensions: [".rb"],
    command: ["rubocop", "-a", "$FILE"],
    binary: "rubocop",
  },
  {
    name: "standardrb",
    extensions: [".rb"],
    command: ["standardrb", "--fix", "$FILE"],
    binary: "standardrb",
  },
  {
    name: "htmlbeautifier",
    extensions: [".erb", ".html", ".htm"],
    command: ["htmlbeautifier", "$FILE"],
    binary: "htmlbeautifier",
  },
  {
    name: "dart",
    extensions: [".dart"],
    command: ["dart", "format", "$FILE"],
    binary: "dart",
  },
  {
    name: "ocamlformat",
    extensions: [".ml", ".mli"],
    command: ["ocamlformat", "--inplace", "$FILE"],
    binary: "ocamlformat",
  },
  {
    name: "terraform",
    extensions: [".tf", ".tfvars"],
    command: ["terraform", "fmt", "$FILE"],
    binary: "terraform",
  },
  {
    name: "latexindent",
    extensions: [".tex"],
    command: ["latexindent", "-w", "$FILE"],
    binary: "latexindent",
  },
  {
    name: "gleam",
    extensions: [".gleam"],
    command: ["gleam", "format", "$FILE"],
    binary: "gleam",
  },
  {
    name: "shfmt",
    extensions: [".sh", ".bash", ".zsh"],
    command: ["shfmt", "-w", "$FILE"],
    binary: "shfmt",
  },
  {
    name: "nixfmt",
    extensions: [".nix"],
    command: ["nixfmt", "$FILE"],
    binary: "nixfmt",
  },
  {
    name: "rustfmt",
    extensions: [".rs"],
    command: ["rustfmt", "$FILE"],
    binary: "rustfmt",
  },
  {
    name: "pint",
    extensions: [".php"],
    command: ["pint", "$FILE"],
    binary: "pint",
  },
  {
    name: "ormolu",
    extensions: [".hs"],
    command: ["ormolu", "--mode", "inplace", "$FILE"],
    binary: "ormolu",
  },
  {
    name: "cljfmt",
    extensions: [".clj", ".cljs", ".cljc", ".edn"],
    command: ["cljfmt", "fix", "$FILE"],
    binary: "cljfmt",
  },
  {
    name: "dfmt",
    extensions: [".d"],
    command: ["dfmt", "-i", "$FILE"],
    binary: "dfmt",
  },
];

const BUILTIN_BY_NAME = new Map(BUILTINS.map((def) => [def.name, def]));
const availabilityCache = new Map<string, boolean>();

export function clearFormatterCache(): void {
  availabilityCache.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultWarn(message: string): void {
  try {
    process.stderr.write(`atom-lite: ${message}\n`);
  } catch {
    // Diagnostics must never break a tool call.
  }
}

function defaultWhich(
  name: string,
  env: Record<string, string | undefined>,
): boolean {
  if (name.includes("/") || name.includes("\\")) return existsSync(name);
  const pathValue = env.PATH ?? "";
  return pathValue
    .split(delimiter)
    .some(
      (dir) =>
        dir !== "" &&
        (existsSync(join(dir, name)) || existsSync(join(dir, `${name}.exe`))),
    );
}

function hasPackageDep(
  workspace: string,
  deps: FormatterDeps,
  names: string[],
): boolean {
  const read = deps.readFile ?? defaultReadFile;
  const text = read(join(workspace, "package.json"));
  if (!text) return false;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    for (const section of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      const entries = parsed[section];
      if (isRecord(entries) && names.some((name) => name in entries))
        return true;
    }
  } catch {
    return false;
  }
  return false;
}

function defaultReadFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function commandAvailable(
  argv0: string,
  workspace: string,
  deps: FormatterDeps,
  env: Record<string, string | undefined>,
): boolean {
  const which = deps.which;
  if (argv0.includes("/") || argv0.includes("\\")) {
    return deps.exists
      ? deps.exists(resolve(workspace, argv0))
      : existsSync(resolve(workspace, argv0));
  }
  return which ? which(argv0) : defaultWhich(argv0, env);
}

function builtinCommand(
  def: BuiltinDef,
  workspace: string,
  exists: (path: string) => boolean,
): string[] {
  for (const local of [def.localBin, def.venvBin]) {
    if (!local) continue;
    const path = join(workspace, local);
    if (exists(path)) return [path, ...def.command.slice(1)];
  }
  return [...def.command];
}

function makeEnabled(
  cacheKey: string,
  probe: () => boolean,
  useCache: boolean,
): () => boolean {
  return () => {
    if (useCache) {
      const cached = availabilityCache.get(cacheKey);
      if (cached !== undefined) return cached;
    }
    const result = probe();
    if (useCache) availabilityCache.set(cacheKey, result);
    return result;
  };
}

export function resolveFormatters(
  config: FormatterConfig | undefined,
  workspace: string,
  deps: FormatterDeps = {},
): FormatterInfo[] {
  const warn = deps.warn ?? defaultWarn;
  if (config === undefined || config === false) return [];
  const env = deps.env ?? process.env;
  const exists = deps.exists ?? existsSync;
  const useCache = !deps.which && !deps.exists && !deps.readFile;
  const ws = resolve(workspace);

  const infos: FormatterInfo[] = [];
  if (config === true) {
    for (const def of BUILTINS)
      infos.push(builtinInfo(def, {}, ws, deps, env, exists, useCache));
    return infos;
  }

  const removed = new Set<string>();
  const customs: FormatterInfo[] = [];
  for (const [name, entry] of Object.entries(config)) {
    const def = BUILTIN_BY_NAME.get(name);
    if (def) {
      if (entry.disabled === true) removed.add(name);
      continue;
    }
    if (entry.disabled === true) continue;
    if (!entry.command?.length || !entry.extensions?.length) {
      warn(
        `formatter "${name}" ignored: custom formatters need both command and extensions`,
      );
      continue;
    }
    const command = [...entry.command];
    customs.push({
      name,
      extensions: [...entry.extensions],
      command,
      ...(entry.environment ? { environment: { ...entry.environment } } : {}),
      builtIn: false,
      enabled: makeEnabled(
        `${ws}\0${name}`,
        () => commandAvailable(command[0], ws, deps, env),
        useCache,
      ),
    });
  }

  for (const def of BUILTINS) {
    if (removed.has(def.name)) continue;
    infos.push(
      builtinInfo(def, config[def.name] ?? {}, ws, deps, env, exists, useCache),
    );
  }
  return [...infos, ...customs];
}

function builtinInfo(
  def: BuiltinDef,
  entry: FormatterEntry,
  workspace: string,
  deps: FormatterDeps,
  env: Record<string, string | undefined>,
  exists: (path: string) => boolean,
  useCache: boolean,
): FormatterInfo {
  const overridden = entry.command !== undefined;
  const command = overridden
    ? [...(entry.command as string[])]
    : builtinCommand(def, workspace, exists);
  return {
    name: def.name,
    extensions: entry.extensions ? [...entry.extensions] : [...def.extensions],
    command,
    ...(entry.environment ? { environment: { ...entry.environment } } : {}),
    builtIn: true,
    enabled: makeEnabled(
      `${workspace}\0${def.name}\0${command[0]}`,
      () => {
        if (overridden)
          return commandAvailable(command[0], workspace, deps, env);
        if (def.localBin && exists(join(workspace, def.localBin))) return true;
        if (def.venvBin && exists(join(workspace, def.venvBin))) return true;
        if (def.packageDeps && hasPackageDep(workspace, deps, def.packageDeps))
          return true;
        return deps.which
          ? deps.which(def.binary)
          : defaultWhich(def.binary, env);
      },
      useCache,
    ),
  };
}

function mergeEntry(base: unknown, layer: unknown): unknown {
  if (!isRecord(base) || !isRecord(layer)) return layer;
  const out: Record<string, unknown> = { ...base };
  if (layer.disabled !== undefined) out.disabled = layer.disabled;
  if (layer.command !== undefined) out.command = layer.command;
  if (layer.extensions !== undefined) out.extensions = layer.extensions;
  if (layer.environment !== undefined) {
    out.environment = isRecord(layer.environment)
      ? {
          ...(isRecord(base.environment) ? base.environment : {}),
          ...layer.environment,
        }
      : layer.environment;
  }
  return out;
}

export function mergeFormatterConfig(base: unknown, layer: unknown): unknown {
  if (layer === undefined) return base;
  if (typeof layer === "boolean") return layer;
  if (!isRecord(layer)) return layer;
  if (!isRecord(base)) return layer;
  const merged: Record<string, unknown> = { ...base };
  for (const [name, entry] of Object.entries(layer)) {
    merged[name] = name in merged ? mergeEntry(merged[name], entry) : entry;
  }
  return merged;
}

function runFormatter(spec: FormatterRunSpec): Promise<FormatterRunResult> {
  return new Promise((resolveRun) => {
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const done = (result: FormatterRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolveRun(result);
    };
    let child;
    try {
      child = spawn(spec.command[0], spec.command.slice(1), {
        cwd: spec.cwd,
        env: spec.env,
        stdio: "ignore",
      });
    } catch (err) {
      done({
        code: null,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Child may already be gone.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Child may already be gone.
        }
      }, 250);
      killTimer.unref();
    }, spec.timeoutMs);
    timer.unref();
    child.on("error", (err) => done({ code: null, error: err.message }));
    child.on("close", (code, signal) =>
      done({
        code,
        ...(timedOut ? { timedOut: true } : {}),
        ...(!timedOut && signal ? { error: `killed by ${signal}` } : {}),
      }),
    );
  });
}

export async function formatFileDetailed(
  filePath: string,
  options: {
    workspace: string;
    config?: FormatterConfig;
    deps?: FormatterDeps;
  },
): Promise<FormatFileResult> {
  const deps = options.deps ?? {};
  const warn = deps.warn ?? defaultWarn;
  try {
    if (options.config === undefined || options.config === false)
      return { status: "skipped" };
    if (!isWithinWorkspace(options.workspace, filePath))
      return { status: "skipped" };
    const ext = extname(filePath);
    if (!ext) return { status: "skipped" };
    const workspace = resolve(options.workspace);
    const absolute = resolve(workspace, filePath);
    const run = deps.run ?? runFormatter;
    const timeoutMs = deps.timeoutMs ?? 30_000;
    let lastFailure: { name: string; message: string } | undefined;
    for (const info of resolveFormatters(options.config, workspace, deps)) {
      if (!info.extensions.includes(ext)) continue;
      if (!info.enabled()) continue;
      const argv = info.command.map((arg) => arg.split("$FILE").join(absolute));
      let result: FormatterRunResult;
      try {
        result = await run({
          command: argv,
          cwd: workspace,
          env: { ...(deps.env ?? process.env), ...info.environment },
          timeoutMs,
        });
      } catch (err) {
        result = {
          code: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (result.code === 0) return { status: "formatted", name: info.name };
      const reason = result.timedOut
        ? `timed out after ${timeoutMs}ms`
        : (result.error ?? `exit code ${result.code}`);
      const message = `formatter "${info.name}" failed for ${absolute}: ${reason} (${argv.join(" ")})`;
      warn(message);
      lastFailure = { name: info.name, message };
    }
    if (lastFailure)
      return {
        status: "failed",
        name: lastFailure.name,
        message: lastFailure.message,
      };
    return { status: "skipped" };
  } catch (err) {
    warn(
      `formatter failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { status: "skipped" };
  }
}

export async function formatFile(
  filePath: string,
  options: {
    workspace: string;
    config?: FormatterConfig;
    deps?: FormatterDeps;
  },
): Promise<{ name: string } | false> {
  const result = await formatFileDetailed(filePath, options);
  return result.status === "formatted" ? { name: result.name } : false;
}
