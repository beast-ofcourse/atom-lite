import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { mergeFormatterConfig } from "./formatter-merge.js";
import {
  ConfigSchema,
  InstalledExtensionSchema,
  InstructionsSchema,
  ProviderConfigSchema,
  type Config,
} from "./schema.js";
import type { ZodType } from "zod";
import { DEFAULT_CONFIG } from "./defaults.js";
import { defaultUserConfigPath } from "./paths.js";
import { isObject } from "./object.js";

type Warning = (message: string) => void;

const PROJECT_INSTRUCTION_PATTERNS = Symbol(
  "atom-lite.projectInstructionPatterns",
);

export function projectInstructionPatterns(config: Config): readonly string[] {
  const patterns = (config as unknown as Record<symbol, unknown>)[
    PROJECT_INSTRUCTION_PATTERNS
  ];
  return Array.isArray(patterns) ? (patterns as string[]) : [];
}

function withProjectInstructionPatterns(
  config: Config,
  patterns: readonly string[],
): Config {
  Object.defineProperty(config, PROJECT_INSTRUCTION_PATTERNS, {
    value: [...patterns],
    enumerable: false,
  });
  return config;
}

export interface LoadConfigOptions {
  userConfigPath?: string;
  projectRoot?: string;
  overrides?: Partial<Config>;
  /** Receives non-fatal configuration warnings (for example dropped keys). */
  onWarning?: Warning;
}

function defaultWarning(message: string): void {
  try {
    process.stderr.write(`atom-lite: ${message}\n`);
  } catch {
    // Diagnostics must never break startup.
  }
}

export function isTrustedProjectPath(
  trustedProjects: unknown,
  projectRoot: string,
): boolean {
  if (!Array.isArray(trustedProjects)) return false;
  const resolved = resolve(projectRoot);
  return trustedProjects.some(
    (entry) => typeof entry === "string" && resolve(entry) === resolved,
  );
}

function formatIssues(error: {
  issues: { path: readonly unknown[]; message: string }[];
}): string {
  return error.issues
    .map(
      (issue) =>
        `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`,
    )
    .join("; ");
}

function readJsonFile(path: string, warn: Warning): unknown | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    warn(
      `config ${path}: invalid JSON (${err instanceof Error ? err.message : String(err)}); using defaults`,
    );
    return undefined;
  }
}

function ensureUserConfig(path: string): void {
  if (existsSync(path)) return;
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", "utf8");
  } catch {
    // Best effort; ignore failures (e.g., read-only filesystem).
  }
}

function envOverrides(): Partial<Config> {
  const out: Record<string, unknown> = {};
  if (process.env.ATOM_LITE_PROVIDER)
    out.defaultProvider = process.env.ATOM_LITE_PROVIDER;
  if (process.env.ATOM_LITE_MODEL) {
    // model override applies to all providers is not precise; store as override hint only
  }
  if (process.env.ATOM_LITE_MODE) {
    out.runtime = { mode: process.env.ATOM_LITE_MODE };
  }
  return out as Partial<Config>;
}

function normalizeRuntime(
  raw: Record<string, unknown>,
  warn?: Warning,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  if ("approvalMode" in out && !("mode" in out)) {
    const legacy = out.approvalMode;
    // Legacy values were ask/trusted/deny (default ask). Never escalate an
    // unrecognized value to yolo: only the explicit auto-approve value and
    // the current mode names carry over; everything else lands on plan.
    const migrated =
      legacy === "trusted" || legacy === "yolo" ? "yolo" : "plan";
    out.mode = migrated;
    warn?.(
      `migrated legacy runtime.approvalMode ${JSON.stringify(legacy)} to runtime.mode "${migrated}"; rename the key in your config`,
    );
  }
  delete out.approvalMode;
  // Removed caps: drop so strict schema does not reject older configs.
  delete out.maxIterations;
  delete out.maxToolCalls;
  delete out.maxExecutionMs;
  if ("disabledTools" in out) {
    out.disabledTools = normalizeDisabledTools(out.disabledTools, warn);
  }
  return out;
}

function normalizeDisabledTools(
  value: unknown,
  warn?: Warning,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    warn?.("runtime.disabledTools: expected an array of tool names; ignoring");
    return undefined;
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      warn?.("runtime.disabledTools: non-string entry ignored");
      continue;
    }
    const name = entry.trim();
    if (!name) {
      warn?.("runtime.disabledTools: empty entry ignored");
      continue;
    }
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function normalizeModelVariants(
  explicit: unknown,
  thinkingLevels: unknown,
): Record<string, string> {
  const variants: Record<string, string> = {};
  if (explicit && typeof explicit === "object" && !Array.isArray(explicit)) {
    for (const [key, value] of Object.entries(explicit)) {
      if (typeof value === "string") variants[key] = value;
    }
  }
  if (
    thinkingLevels &&
    typeof thinkingLevels === "object" &&
    !Array.isArray(thinkingLevels)
  ) {
    for (const [key, value] of Object.entries(thinkingLevels)) {
      if (typeof value !== "string" || key in variants) continue;
      variants[key] = value === "off" ? "none" : value;
    }
  }
  return variants;
}

function normalizeKeybindings(
  raw: unknown,
  warn: Warning,
): Record<string, unknown> {
  if (!isObject(raw)) return {};
  const out = { ...raw };
  if ("toggleSubagentPanel" in out) {
    delete out.toggleSubagentPanel;
    warn("ignoring removed keybindings.toggleSubagentPanel");
  }
  return out;
}

function normalizeContext(
  raw: unknown,
  warn: Warning,
): Record<string, unknown> {
  if (!isObject(raw)) return {};
  const out = { ...raw };
  if ("repoMap" in out) {
    delete out.repoMap;
    warn("ignoring removed context.repoMap");
  }
  return out;
}

function normalizeMcpDisable(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const servers: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      servers[name] = value;
      continue;
    }
    const server = value as Record<string, unknown>;
    const disabled =
      typeof server.disable === "boolean"
        ? server.disable
        : typeof server.disabled === "boolean"
          ? server.disabled
          : undefined;
    servers[name] =
      disabled === undefined ? value : { ...server, enabled: !disabled };
  }
  return servers;
}

function warnMcpExposureConflicts(raw: unknown, warn: Warning): void {
  if (!isObject(raw)) return;
  for (const [name, value] of Object.entries(raw)) {
    if (!isObject(value)) continue;
    const { exposure, codemode } = value;
    if (typeof exposure !== "string" || typeof codemode !== "boolean") continue;
    const implied = codemode ? "codemode" : "direct";
    if (exposure !== implied) {
      warn(
        `mcpServers.${name}: both codemode and exposure are set; using exposure "${exposure}"`,
      );
    }
  }
}

function readInstructions(
  raw: Record<string, unknown>,
  path: string,
  warn: Warning,
): string[] {
  if (!Object.prototype.hasOwnProperty.call(raw, "instructions")) return [];
  const parsed = InstructionsSchema.safeParse(raw.instructions);
  if (parsed.success) return parsed.data;
  warn(
    `config ${path}: instructions: ${formatIssues(parsed.error)}; using defaults`,
  );
  return [];
}

export function isProjectInstructionPatternAllowed(
  pattern: string,
  projectRoot: string,
): boolean {
  if (
    pattern.startsWith("http://") ||
    pattern.startsWith("https://") ||
    pattern.startsWith("~") ||
    isAbsolute(pattern)
  ) {
    return false;
  }
  const root = resolve(projectRoot);
  const target = resolve(root, pattern);
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`));
}

function filterProjectInstructions(
  patterns: readonly string[],
  projectRoot: string,
  warn: Warning,
): string[] {
  const out: string[] = [];
  for (const pattern of patterns) {
    if (!isProjectInstructionPatternAllowed(pattern, projectRoot)) {
      warn(
        `ignoring project instruction "${pattern}"; project instructions must be workspace-relative paths or globs`,
      );
      continue;
    }
    out.push(pattern);
  }
  return out;
}

function sanitizeProviders(
  raw: unknown,
  warn: Warning,
): Record<string, unknown> {
  const providers: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    warn("config.providers: expected an object; using defaults");
    return providers;
  }
  for (const [name, value] of Object.entries(raw)) {
    const parsed = ProviderConfigSchema.safeParse(value);
    if (parsed.success) providers[name] = parsed.data;
    else warn(`provider "${name}": ${formatIssues(parsed.error)}; ignored`);
  }
  return providers;
}

function installedRecord(value: unknown): Record<string, unknown> {
  return isObject(value) ? { ...value } : {};
}

export function sanitizeInstalledDeclarations(
  value: unknown,
  origin: "user" | "project" | undefined,
  warn: Warning = defaultWarning,
): Record<string, unknown> {
  const installed: Record<string, unknown> = {};
  for (const [id, declaration] of Object.entries(installedRecord(value))) {
    const parsed = InstalledExtensionSchema.safeParse(declaration);
    if (!parsed.success) {
      warn(`installed extension "${id}": invalid declaration; ignored`);
      continue;
    }
    if (origin && parsed.data.scope !== origin) {
      warn(
        `ignoring ${origin} extension declaration "${id}" with scope "${parsed.data.scope}"; scope must match its config file`,
      );
      continue;
    }
    installed[id] = parsed.data;
  }
  return installed;
}

function sanitizeExtensions(
  raw: Record<string, unknown>,
  warn: Warning,
): Record<string, unknown> {
  const stringArray = (key: string): string[] => {
    const value = raw[key];
    if (!Array.isArray(value)) return [];
    return value.filter((entry): entry is string => {
      if (typeof entry === "string") return true;
      warn(`config.extensions.${key}: non-string entry ignored`);
      return false;
    });
  };
  return {
    trustedProjects: stringArray("trustedProjects"),
    deniedProjects: stringArray("deniedProjects"),
    installed: sanitizeInstalledDeclarations(raw.installed, undefined, warn),
  };
}

function recoverConfig(
  raw: Record<string, unknown>,
  warn: Warning,
): Record<string, unknown> {
  const shape = ConfigSchema.shape as Record<string, ZodType>;
  const recovered: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(shape)) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const value =
      key === "providers"
        ? sanitizeProviders(raw[key], warn)
        : key === "extensions"
          ? sanitizeExtensions(isObject(raw[key]) ? raw[key] : {}, warn)
          : raw[key];
    const parsed = schema.safeParse(value);
    if (parsed.success) recovered[key] = parsed.data;
    else warn(`config.${key}: ${formatIssues(parsed.error)}; using defaults`);
  }
  for (const key of Object.keys(raw)) {
    if (!(key in shape)) warn(`config.${key}: unknown key; ignored`);
  }
  return recovered;
}

export function loadConfig(options: LoadConfigOptions = {}): Config {
  const userPath = options.userConfigPath ?? defaultUserConfigPath();
  const projectPath = options.projectRoot
    ? join(options.projectRoot, ".atom-lite", "config.json")
    : join(process.cwd(), ".atom-lite", "config.json");

  // Auto-create default user config on first run (never overwrite).
  if (options.userConfigPath === undefined) {
    ensureUserConfig(userPath);
  }

  const warn = options.onWarning ?? defaultWarning;
  const userRaw = (readJsonFile(userPath, warn) ?? {}) as Record<
    string,
    unknown
  >;
  const projectRaw = (readJsonFile(projectPath, warn) ?? {}) as Record<
    string,
    unknown
  >;

  // Normalize legacy runtime keys (approvalMode, removed caps) so older
  // configs keep loading.
  if (userRaw.runtime && typeof userRaw.runtime === "object") {
    userRaw.runtime = normalizeRuntime(
      userRaw.runtime as Record<string, unknown>,
      warn,
    );
  }
  if (projectRaw.runtime && typeof projectRaw.runtime === "object") {
    projectRaw.runtime = normalizeRuntime(
      projectRaw.runtime as Record<string, unknown>,
      warn,
    );
  }

  const userWeb = (userRaw.web ?? {}) as Record<string, unknown>;
  const projectWeb = (projectRaw.web ?? {}) as Record<string, unknown>;
  const userKeybindings = normalizeKeybindings(userRaw.keybindings, warn);
  const userThinkingLevels = (userRaw.modelThinkingLevels as object) ?? {};
  const userWebFetch = (userWeb.fetch ?? {}) as Record<string, unknown>;
  const userWebSearch = (userWeb.search ?? {}) as Record<string, unknown>;
  const projectWebFetch = (projectWeb.fetch ?? {}) as Record<string, unknown>;
  const projectWebSearch = (projectWeb.search ?? {}) as Record<string, unknown>;
  const userSubagents = isObject(userRaw.subagents) ? userRaw.subagents : {};

  warnMcpExposureConflicts(userRaw.mcpServers, warn);

  if (
    projectRaw.mcpServers &&
    typeof projectRaw.mcpServers === "object" &&
    Object.keys(projectRaw.mcpServers as object).length > 0
  ) {
    warn(
      "ignoring mcpServers from project config; MCP servers are user-config only",
    );
  }

  if (
    projectRaw.lsp &&
    typeof projectRaw.lsp === "object" &&
    Object.keys(projectRaw.lsp as object).length > 0
  ) {
    warn("ignoring lsp from project config; LSP servers are user-config only");
  }

  if (projectRaw.telemetry !== undefined) {
    warn(
      "ignoring telemetry from project config; telemetry settings are user-config only",
    );
  }

  if (
    ((projectRaw.runtime as Record<string, unknown> | undefined) ?? {})
      .bashOnly !== undefined
  ) {
    warn(
      "ignoring bashOnly from project config; bash-only mode is user-config only",
    );
  }

  if (
    projectRaw.providers &&
    typeof projectRaw.providers === "object" &&
    Object.keys(projectRaw.providers as object).length > 0
  ) {
    warn(
      "ignoring providers from project config; provider profiles are user-config only",
    );
  }

  if (projectRaw.defaultProvider !== undefined) {
    warn(
      "ignoring defaultProvider from project config; it is user-config only",
    );
  }

  if (projectRaw.subagents !== undefined) {
    warn(
      "ignoring subagents from project config; subagent settings are user-config only",
    );
  }

  if (projectRaw.shell !== undefined) {
    warn(
      "ignoring shell from project config; shell settings are user-config only",
    );
  }

  if (projectRaw.modelThinkingLevels !== undefined) {
    warn(
      "ignoring modelThinkingLevels from project config; model variants are user-config only",
    );
  }

  const projectPathResolved = resolve(options.projectRoot ?? process.cwd());
  const trustedProjectsRaw = (
    userRaw.extensions as Record<string, unknown> | undefined
  )?.trustedProjects;
  const projectTrusted = isTrustedProjectPath(
    trustedProjectsRaw,
    projectPathResolved,
  );
  let projectFormatter = projectRaw.formatter;
  if (projectFormatter !== undefined && !projectTrusted) {
    warn(
      "ignoring formatter from project config; formatter settings require a trusted project",
    );
    projectFormatter = undefined;
  }

  const userInstructions = readInstructions(userRaw, userPath, warn);
  const projectInstructions = filterProjectInstructions(
    readInstructions(projectRaw, projectPath, warn),
    projectPathResolved,
    warn,
  );

  const projectSessionsRaw = isObject(projectRaw.sessions)
    ? { ...projectRaw.sessions }
    : {};
  for (const key of ["enabled", "retentionDays"] as const) {
    if (projectSessionsRaw[key] !== undefined) {
      warn(
        `ignoring sessions.${key} from project config; session persistence settings are user-config only`,
      );
      delete projectSessionsRaw[key];
    }
  }

  // Precedence (low -> high): defaults, user, project (allowed non-secret),
  // env, overrides. Security-critical user settings (approvalMode) are not
  // overridden by project config.
  const merged: Record<string, unknown> = {
    ...DEFAULT_CONFIG,
    ...userRaw,
    ...projectRaw,
    // Provider profiles and the default provider are user-owned: a repository
    // must not be able to redirect credentials to its own endpoint.
    defaultProvider: userRaw.defaultProvider ?? DEFAULT_CONFIG.defaultProvider,
    // Instruction lists concatenate instead of replacing: user entries first,
    // then project entries, each in its own order.
    instructions: [...userInstructions, ...projectInstructions],
    providers: {
      ...(DEFAULT_CONFIG.providers as Record<string, unknown>),
      ...((userRaw.providers as object) ?? {}),
    },
    runtime: {
      ...DEFAULT_CONFIG.runtime,
      ...((userRaw.runtime as object) ?? {}),
      ...((projectRaw.runtime as object) ?? {}),
    },
    context: {
      ...DEFAULT_CONFIG.context,
      ...normalizeContext(userRaw.context, warn),
      ...normalizeContext(projectRaw.context, warn),
    },
    promptRewrite: {
      ...DEFAULT_CONFIG.promptRewrite,
      ...((userRaw.promptRewrite as object) ?? {}),
      ...((projectRaw.promptRewrite as object) ?? {}),
    },
    web: {
      fetch: {
        ...DEFAULT_CONFIG.web.fetch,
        ...userWebFetch,
        ...projectWebFetch,
      },
      search: {
        ...DEFAULT_CONFIG.web.search,
        ...userWebSearch,
        ...projectWebSearch,
      },
    },
    sessions: {
      ...DEFAULT_CONFIG.sessions,
      ...(isObject(userRaw.sessions) ? userRaw.sessions : {}),
      ...projectSessionsRaw,
    },
    // Telemetry settings are user-owned: a repository must not enable
    // tracking for its visitors or redirect install ids to its own server.
    telemetry: {
      ...DEFAULT_CONFIG.telemetry,
      ...((userRaw.telemetry as object) ?? {}),
    },
    // Ledger settings are user-owned: a repository must not be able to make
    // the agent write files outside the user's own configuration directory.
    usage: {
      ...DEFAULT_CONFIG.usage,
      ...((userRaw.usage as object) ?? {}),
    },
    // LSP servers are user-owned: opening a repository must never launch a
    // process. Project entries are dropped above with a warning.
    lsp: {
      ...DEFAULT_CONFIG.lsp,
      ...((userRaw.lsp as object) ?? {}),
    },
    // UI settings are user-owned: a repository must not change the user's
    // colours, mouse capture, or editor behaviour just by being opened.
    ui: {
      ...DEFAULT_CONFIG.ui,
      ...((userRaw.ui as object) ?? {}),
    },
    // Keybindings are user-owned.
    keybindings: {
      ...DEFAULT_CONFIG.keybindings,
      ...userKeybindings,
    },
    // Trust decisions stay user-owned; installed declarations are readable
    // from project config so -l declarations survive a reload. Each
    // declaration is validated independently, so one bad entry cannot drop
    // the trust arrays.
    extensions: sanitizeExtensions(
      {
        trustedProjects: (
          userRaw.extensions as Record<string, unknown> | undefined
        )?.trustedProjects,
        deniedProjects: (
          userRaw.extensions as Record<string, unknown> | undefined
        )?.deniedProjects,
        installed: {
          ...sanitizeInstalledDeclarations(
            (projectRaw.extensions as Record<string, unknown> | undefined)
              ?.installed,
            "project",
            warn,
          ),
          ...sanitizeInstalledDeclarations(
            (userRaw.extensions as Record<string, unknown> | undefined)
              ?.installed,
            "user",
            warn,
          ),
        },
      },
      warn,
    ),
    // MCP servers are user-owned: opening a repository must never launch a
    // process. Project entries are dropped above with a warning.
    mcpServers: {
      ...((userRaw.mcpServers as object) ?? {}),
    },
    // Subagent settings are user-owned: a repository must not redirect
    // delegation to a provider or model it controls, or change isolation,
    // concurrency, or timeouts.
    subagents: {
      ...DEFAULT_CONFIG.subagents,
      ...userSubagents,
      modelRoles:
        userSubagents.modelRoles === undefined ? {} : userSubagents.modelRoles,
    },
    shell: {
      ...DEFAULT_CONFIG.shell,
      ...((userRaw.shell as object) ?? {}),
    },
    formatter: mergeFormatterConfig(
      mergeFormatterConfig(DEFAULT_CONFIG.formatter, userRaw.formatter),
      projectFormatter,
    ),
    modelThinkingLevels: userRaw.modelThinkingLevels ?? {},
    modelVariants: normalizeModelVariants(
      userRaw.modelVariants,
      userThinkingLevels,
    ),
  };

  // Protect security-critical user settings from project override.
  const userRuntime =
    (userRaw.runtime as Record<string, unknown> | undefined) ?? {};
  const projectRuntime =
    (projectRaw.runtime as Record<string, unknown> | undefined) ?? {};
  const mergedRuntime = (merged.runtime as Record<string, unknown>) ?? {};
  mergedRuntime.mode = userRuntime.mode ?? "yolo";
  mergedRuntime.bashOnly = userRuntime.bashOnly ?? false;
  mergedRuntime.maxTokensPerSession = userRuntime.maxTokensPerSession ?? null;
  mergedRuntime.maxTokensPerTurn = userRuntime.maxTokensPerTurn ?? null;
  // Persona selection is user-owned: an untrusted repository must not be able
  // to point the agent at a prompt or permission policy without the user's
  // explicit action.
  if (userRuntime.agent === undefined) delete mergedRuntime.agent;
  else mergedRuntime.agent = userRuntime.agent;
  // Disabled tools are user-owned: project config cannot change the user's
  // personal tool set.
  if (projectRuntime.disabledTools !== undefined) {
    warn(
      "ignoring runtime.disabledTools from project config; this setting is user-owned",
    );
  }
  if (userRuntime.disabledTools === undefined) {
    delete mergedRuntime.disabledTools;
  } else {
    mergedRuntime.disabledTools = userRuntime.disabledTools;
  }
  delete mergedRuntime.approvalMode;
  merged.runtime = mergedRuntime;

  // no fallback; trust explicit configuration

  const env = envOverrides();
  const mergedWithEnv = {
    ...merged,
    ...(env.defaultProvider ? { defaultProvider: env.defaultProvider } : {}),
    runtime: { ...(merged.runtime as object), ...(env.runtime ?? {}) },
  };
  const candidate: Record<string, unknown> = {
    ...mergedWithEnv,
    ...(options.overrides ?? {}),
  };
  candidate.mcpServers = normalizeMcpDisable(candidate.mcpServers);
  const parsed = ConfigSchema.safeParse(candidate);
  if (parsed.success) {
    return withProjectInstructionPatterns(parsed.data, projectInstructions);
  }

  const recovered = ConfigSchema.safeParse(recoverConfig(candidate, warn));
  if (recovered.success) {
    return withProjectInstructionPatterns(recovered.data, projectInstructions);
  }

  warn("config recovery failed; using built-in defaults");
  return withProjectInstructionPatterns(ConfigSchema.parse(DEFAULT_CONFIG), []);
}
