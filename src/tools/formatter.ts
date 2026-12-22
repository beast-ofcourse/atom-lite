import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, extname, join, resolve } from "node:path";
import { isWithinWorkspace } from "../security/paths.js";
import { terminateProcessTree } from "../security/process.js";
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

export interface FormatterProbeSpec {
  command: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}

export interface FormatterProbeResult {
  code: number | null;
  stdout?: string;
}

export interface FormatterDeps {
  which?: (name: string) => boolean;
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string | undefined;
  run?: (spec: FormatterRunSpec) => Promise<FormatterRunResult>;
  probe?: (spec: FormatterProbeSpec) => FormatterProbeResult;
  warn?: (message: string) => void;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export type FormatFileResult =
  | { status: "formatted"; name: string; command: string[] }
  | { status: "failed"; name: string; message: string }
  | { status: "skipped" };

interface BuiltinContext {
  workspace: string;
  deps: FormatterDeps;
  env: Record<string, string | undefined>;
  exists: (path: string) => boolean;
  command: string[];
}

interface BuiltinDef {
  name: string;
  extensions: string[];
  args: string[];
  binary: string;
  localBin?: string;
  venvBin?: string;
  environment?: Record<string, string>;
  available?: (context: BuiltinContext) => boolean;
}

const WEB_EXTENSIONS = [
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".vue",
  ".svelte",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".md",
  ".mdx",
  ".graphql",
  ".gql",
];

const JS_TS_EXTENSIONS = [
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
];

const BUN_ENVIRONMENT = { BUN_BE_BUN: "1" };

const BUILTINS: BuiltinDef[] = [
  {
    name: "gofmt",
    extensions: [".go"],
    args: ["-w", "$FILE"],
    binary: "gofmt",
  },
  {
    name: "mix",
    extensions: [".ex", ".exs", ".eex", ".heex", ".leex", ".neex", ".sface"],
    args: ["format", "$FILE"],
    binary: "mix",
  },
  {
    name: "oxfmt",
    extensions: JS_TS_EXTENSIONS,
    args: ["$FILE"],
    binary: "oxfmt",
    localBin: "node_modules/.bin/oxfmt",
    environment: BUN_ENVIRONMENT,
    available: oxfmtAvailable,
  },
  {
    name: "prettier",
    extensions: WEB_EXTENSIONS,
    args: ["--write", "$FILE"],
    binary: "prettier",
    localBin: "node_modules/.bin/prettier",
    environment: BUN_ENVIRONMENT,
    available: prettierAvailable,
  },
  {
    name: "biome",
    extensions: WEB_EXTENSIONS,
    args: ["format", "--write", "$FILE"],
    binary: "biome",
    localBin: "node_modules/.bin/biome",
    environment: BUN_ENVIRONMENT,
    available: biomeAvailable,
  },
  {
    name: "zig",
    extensions: [".zig", ".zon"],
    args: ["fmt", "$FILE"],
    binary: "zig",
  },
  {
    name: "clang-format",
    extensions: [
      ".c",
      ".cc",
      ".cpp",
      ".cxx",
      ".c++",
      ".h",
      ".hh",
      ".hpp",
      ".hxx",
      ".h++",
      ".ino",
      ".C",
      ".H",
    ],
    args: ["-i", "$FILE"],
    binary: "clang-format",
    available: clangFormatAvailable,
  },
  {
    name: "ktlint",
    extensions: [".kt", ".kts"],
    args: ["-F", "$FILE"],
    binary: "ktlint",
  },
  {
    name: "ruff",
    extensions: [".py", ".pyi"],
    args: ["format", "$FILE"],
    binary: "ruff",
    venvBin: ".venv/bin/ruff",
    available: ruffAvailable,
  },
  {
    name: "air",
    extensions: [".R"],
    args: ["format", "$FILE"],
    binary: "air",
    available: airAvailable,
  },
  {
    name: "uv",
    extensions: [".py", ".pyi"],
    args: ["format", "--", "$FILE"],
    binary: "uv",
    available: uvAvailable,
  },
  {
    name: "rubocop",
    extensions: [".rb", ".rake", ".gemspec", ".ru"],
    args: ["--autocorrect", "$FILE"],
    binary: "rubocop",
  },
  {
    name: "standardrb",
    extensions: [".rb", ".rake", ".gemspec", ".ru"],
    args: ["--fix", "$FILE"],
    binary: "standardrb",
  },
  {
    name: "htmlbeautifier",
    extensions: [".erb", ".html.erb"],
    args: ["$FILE"],
    binary: "htmlbeautifier",
  },
  {
    name: "dart",
    extensions: [".dart"],
    args: ["format", "$FILE"],
    binary: "dart",
  },
  {
    name: "ocamlformat",
    extensions: [".ml", ".mli"],
    args: ["-i", "$FILE"],
    binary: "ocamlformat",
    available: ocamlformatAvailable,
  },
  {
    name: "terraform",
    extensions: [".tf", ".tfvars"],
    args: ["fmt", "$FILE"],
    binary: "terraform",
  },
  {
    name: "latexindent",
    extensions: [".tex"],
    args: ["-w", "-s", "$FILE"],
    binary: "latexindent",
  },
  {
    name: "gleam",
    extensions: [".gleam"],
    args: ["format", "$FILE"],
    binary: "gleam",
  },
  {
    name: "shfmt",
    extensions: [".sh", ".bash"],
    args: ["-w", "$FILE"],
    binary: "shfmt",
  },
  {
    name: "nixfmt",
    extensions: [".nix"],
    args: ["$FILE"],
    binary: "nixfmt",
  },
  {
    name: "rustfmt",
    extensions: [".rs"],
    args: ["$FILE"],
    binary: "rustfmt",
  },
  {
    name: "pint",
    extensions: [".php"],
    args: ["$FILE"],
    binary: "pint",
    localBin: "vendor/bin/pint",
    available: pintAvailable,
  },
  {
    name: "ormolu",
    extensions: [".hs"],
    args: ["-i", "$FILE"],
    binary: "ormolu",
  },
  {
    name: "cljfmt",
    extensions: [".clj", ".cljs", ".cljc", ".edn"],
    args: ["fix", "--quiet", "$FILE"],
    binary: "cljfmt",
  },
  {
    name: "dfmt",
    extensions: [".d"],
    args: ["-i", "$FILE"],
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

function readWorkspaceFile(
  workspace: string,
  name: string,
  deps: FormatterDeps,
): string | undefined {
  const read = deps.readFile ?? defaultReadFile;
  return read(join(workspace, name));
}

function parseJsonFile(
  workspace: string,
  name: string,
  deps: FormatterDeps,
): Record<string, unknown> | undefined {
  const text = readWorkspaceFile(workspace, name, deps);
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function hasRecordKey(input: unknown, field: string, key: string): boolean {
  if (!isRecord(input)) return false;
  const entries = input[field];
  return isRecord(entries) && key in entries;
}

function hasPackageDep(
  workspace: string,
  deps: FormatterDeps,
  names: string[],
): boolean {
  const pkg = parseJsonFile(workspace, "package.json", deps);
  if (!pkg) return false;
  return names.some(
    (name) =>
      hasRecordKey(pkg, "dependencies", name) ||
      hasRecordKey(pkg, "devDependencies", name),
  );
}

function defaultReadFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function defaultProbe(spec: FormatterProbeSpec): FormatterProbeResult {
  const result = spawnSync(spec.command[0], spec.command.slice(1), {
    cwd: spec.cwd,
    env: spec.env,
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return { code: result.status, stdout: result.stdout ?? "" };
}

function commandAvailable(
  argv0: string,
  workspace: string,
  deps: FormatterDeps,
  env: Record<string, string | undefined>,
): boolean {
  if (argv0.includes("/") || argv0.includes("\\")) {
    const exists = deps.exists ?? existsSync;
    return exists(resolve(workspace, argv0));
  }
  return deps.which ? deps.which(argv0) : defaultWhich(argv0, env);
}

function packageBinaryAvailable(
  binary: string,
  localBin: string,
  workspace: string,
  deps: FormatterDeps,
  env: Record<string, string | undefined>,
): boolean {
  const exists = deps.exists ?? existsSync;
  if (exists(join(workspace, localBin))) return true;
  return deps.which ? deps.which(binary) : defaultWhich(binary, env);
}

function workspaceFileExists(
  workspace: string,
  name: string,
  deps: FormatterDeps,
): boolean {
  const exists = deps.exists ?? existsSync;
  return exists(join(workspace, name));
}

function prettierAvailable(context: BuiltinContext): boolean {
  return (
    hasPackageDep(context.workspace, context.deps, ["prettier"]) &&
    packageBinaryAvailable(
      "prettier",
      "node_modules/.bin/prettier",
      context.workspace,
      context.deps,
      context.env,
    )
  );
}

function oxfmtAvailable(context: BuiltinContext): boolean {
  return (
    hasPackageDep(context.workspace, context.deps, ["oxfmt"]) &&
    packageBinaryAvailable(
      "oxfmt",
      "node_modules/.bin/oxfmt",
      context.workspace,
      context.deps,
      context.env,
    )
  );
}

function biomeAvailable(context: BuiltinContext): boolean {
  const configPresent =
    workspaceFileExists(context.workspace, "biome.json", context.deps) ||
    workspaceFileExists(context.workspace, "biome.jsonc", context.deps);
  return (
    configPresent &&
    packageBinaryAvailable(
      "biome",
      "node_modules/.bin/biome",
      context.workspace,
      context.deps,
      context.env,
    )
  );
}

function clangFormatAvailable(context: BuiltinContext): boolean {
  return (
    workspaceFileExists(context.workspace, ".clang-format", context.deps) &&
    commandAvailable(
      "clang-format",
      context.workspace,
      context.deps,
      context.env,
    )
  );
}

function ocamlformatAvailable(context: BuiltinContext): boolean {
  return (
    workspaceFileExists(context.workspace, ".ocamlformat", context.deps) &&
    commandAvailable(
      "ocamlformat",
      context.workspace,
      context.deps,
      context.env,
    )
  );
}

function ruffAvailable(context: BuiltinContext): boolean {
  const { workspace, deps } = context;
  if (
    !packageBinaryAvailable(
      "ruff",
      ".venv/bin/ruff",
      workspace,
      deps,
      context.env,
    )
  ) {
    return false;
  }
  for (const config of ["pyproject.toml", "ruff.toml", ".ruff.toml"]) {
    if (!workspaceFileExists(workspace, config, deps)) continue;
    const text = readWorkspaceFile(workspace, config, deps) ?? "";
    if (config !== "pyproject.toml" || text.includes("[tool.ruff]")) {
      return true;
    }
  }
  for (const dependency of ["requirements.txt", "pyproject.toml", "Pipfile"]) {
    if (
      workspaceFileExists(workspace, dependency, deps) &&
      (readWorkspaceFile(workspace, dependency, deps) ?? "").includes("ruff")
    ) {
      return true;
    }
  }
  return false;
}

function airAvailable(context: BuiltinContext): boolean {
  if (!commandAvailable("air", context.workspace, context.deps, context.env)) {
    return false;
  }
  const probe = context.deps.probe ?? defaultProbe;
  const result = probe({
    command: [context.command[0] ?? "air", "--help"],
    cwd: context.workspace,
    env: context.env,
  });
  if (result.code !== 0) return false;
  const first = (result.stdout ?? "").split("\n")[0] ?? "";
  return first.includes("R language") && first.includes("formatter");
}

function uvAvailable(context: BuiltinContext): boolean {
  if (!commandAvailable("uv", context.workspace, context.deps, context.env)) {
    return false;
  }
  const probe = context.deps.probe ?? defaultProbe;
  const result = probe({
    command: [context.command[0] ?? "uv", "format", "--help"],
    cwd: context.workspace,
    env: context.env,
  });
  return result.code === 0;
}

function pintAvailable(context: BuiltinContext): boolean {
  const composer = parseJsonFile(
    context.workspace,
    "composer.json",
    context.deps,
  );
  if (!composer) return false;
  const declared =
    hasRecordKey(composer, "require", "laravel/pint") ||
    hasRecordKey(composer, "require-dev", "laravel/pint");
  return (
    declared &&
    workspaceFileExists(context.workspace, "vendor/bin/pint", context.deps)
  );
}

function builtinCommand(
  def: BuiltinDef,
  workspace: string,
  exists: (path: string) => boolean,
): string[] {
  for (const local of [def.localBin, def.venvBin]) {
    if (!local) continue;
    const path = join(workspace, local);
    if (exists(path)) return [path, ...def.args];
  }
  return [def.binary, ...def.args];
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
  const useCache = !deps.which && !deps.exists && !deps.readFile && !deps.probe;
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
  const command = entry.command
    ? [...entry.command]
    : builtinCommand(def, workspace, exists);
  const environment = {
    ...(def.environment ?? {}),
    ...(entry.environment ?? {}),
  };
  return {
    name: def.name,
    extensions: entry.extensions ? [...entry.extensions] : [...def.extensions],
    command,
    ...(Object.keys(environment).length > 0 ? { environment } : {}),
    builtIn: true,
    enabled: makeEnabled(
      `${workspace}\0${def.name}\0${command[0]}`,
      () => {
        if (overridden) {
          return commandAvailable(command[0], workspace, deps, env);
        }
        if (def.available) {
          return def.available({ workspace, deps, env, exists, command });
        }
        return commandAvailable(def.binary, workspace, deps, env);
      },
      useCache,
    ),
  };
}

export { mergeFormatterConfig } from "../config/formatter-merge.js";

function runFormatter(spec: FormatterRunSpec): Promise<FormatterRunResult> {
  return new Promise((resolveRun) => {
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const done = (result: FormatterRunResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolveRun(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.command[0], spec.command.slice(1), {
        cwd: spec.cwd,
        env: spec.env,
        stdio: "ignore",
        detached: process.platform !== "win32",
      });
    } catch (err) {
      done({
        code: null,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child, "SIGTERM");
      killTimer = setTimeout(() => {
        terminateProcessTree(child, "SIGKILL");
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
      if (result.code === 0) {
        warn(
          `formatter "${info.name}" formatted ${absolute} (${argv.join(" ")})`,
        );
        return {
          status: "formatted",
          name: info.name,
          command: argv,
        };
      }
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

export interface FormatCommittedResult {
  content?: Buffer;
  note: string;
}

export async function formatCommittedFile(
  filePath: string,
  options: {
    workspace: string;
    config?: FormatterConfig;
    failureNote: (name: string) => string;
  },
): Promise<FormatCommittedResult> {
  const formatted = await formatFileDetailed(filePath, {
    workspace: options.workspace,
    config: options.config,
  });
  if (formatted.status === "formatted") {
    let content: Buffer | undefined;
    try {
      content = await readFile(filePath);
    } catch {
      // The write already committed; keep the pre-format result.
    }
    return {
      ...(content ? { content } : {}),
      note: ` Formatted with ${formatted.name}.`,
    };
  }
  if (formatted.status === "failed") {
    return { note: options.failureNote(formatted.name) };
  }
  return { note: "" };
}
