import {
  CACHE_TTL_PATTERN,
  DEFAULT_WARMING_DURATION_MS,
} from "../providers/cache.js";
import { basename } from "node:path";
import { z } from "zod";

const CompactionStrategySchema = z.enum(["auto", "summary", "native"]);

const ReasoningOptionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("toggle") }).strict(),
  z
    .object({
      type: z.literal("effort"),
      values: z.array(
        z.union([
          z.null(),
          z.enum([
            "none",
            "minimal",
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
            "default",
          ]),
        ]),
      ),
    })
    .strict(),
  z
    .object({
      type: z.literal("budget_tokens"),
      min: z.number().int().optional(),
      max: z.number().int().optional(),
    })
    .strict(),
]);

const CacheWarmingSchema = z.union([
  z.boolean(),
  z
    .object({
      interval: z
        .union([z.literal("auto"), z.number().int().positive()])
        .default("auto"),
      duration: z
        .number()
        .int()
        .positive()
        .default(DEFAULT_WARMING_DURATION_MS),
    })
    .strict(),
]);

export const ProviderCacheConfigSchema = z
  .object({
    sessionHeader: z.string().min(1).optional(),
    sessionKey: z.string().min(1).optional(),
    markers: z.enum(["none", "anthropic", "alibaba"]).optional(),
    ttl: z
      .string()
      .regex(CACHE_TTL_PATTERN, "expected a duration like 5m or 1h")
      .optional(),
    cachedContent: z.string().min(1).optional(),
    warming: CacheWarmingSchema.optional(),
  })
  .strict();

export const ProviderConfigSchema = z
  .object({
    type: z.string(),
    baseUrl: z.string().url().optional(),
    model: z.string(),
    apiKeyEnv: z.string().nullable().optional(),
    apiKey: z.string().nullable().optional(),
    keepAlive: z.string().optional(),
    think: z.union([z.boolean(), z.string()]).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    options: z.record(z.string(), z.unknown()).optional(),
    /** Explicit context window for custom/local models without metadata. */
    contextWindow: z.number().int().positive().optional(),
    /** Whether the model supports image/vision input. Overrides provider metadata. */
    supportsVision: z.boolean().optional(),
    /** Prompt-cache controls; unset fields send nothing. */
    cache: ProviderCacheConfigSchema.optional(),
    /** Provider-level compaction policy. Model settings override it. */
    compactionStrategy: CompactionStrategySchema.optional(),
    /** Per-model compaction and cache overrides. */
    models: z
      .record(
        z.string(),
        z
          .object({
            compactionStrategy: CompactionStrategySchema.optional(),
            cache: ProviderCacheConfigSchema.optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

export const RuntimeConfigSchema = z
  .object({
    maxParallelToolCalls: z.number().int().positive().default(10),
    maxToolOutputBytes: z.number().int().positive().default(30_000),
    maxBashTimeMs: z.number().int().positive().default(120_000),
    bashConcurrency: z.enum(["serial", "parallel"]).default("parallel"),
    mode: z.enum(["plan", "yolo"]).default("yolo"),
    /** Start sessions with only the shell tool offered and every other tool blocked. User config only. */
    bashOnly: z.boolean().default(false),
    /** Default primary persona applied at startup. User config only. */
    agent: z.string().min(1).optional(),
    maxTokensPerSession: z.number().int().positive().nullable().default(null),
    maxTokensPerTurn: z.number().int().positive().nullable().default(null),
    codeMode: z
      .object({
        enabled: z.boolean().default(false),
        /** Surface: `direct` lists direct, model-only, and loaded tools; `hybrid` keeps edit/write/bash direct and routes bulk read tools through `execute`; `execute` is catalog-first. Default `direct`. */
        mode: z.enum(["direct", "hybrid", "execute"]).default("direct"),
        timeoutMs: z.number().int().positive().default(120000),
        maxToolCalls: z.number().int().nonnegative().default(500),
        maxOutputBytes: z.number().int().positive().default(100000),
      })
      .prefault({}),
    toolSearch: z
      .object({
        enabled: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
    /**
     * Tool names disabled through /tools. Optional with no default so an
     * absent key stays session-only while a present array (even empty) opts
     * into persistence. User config only.
     */
    disabledTools: z.array(z.string().min(1)).optional(),
    /**
     * Accepted for backward compatibility but ignored. Automatic checkpoints
     * were removed entirely (ADR 0018); this schema is `.strict()`, so the key
     * must stay accepted or old user configs fail to load.
     */
    checkpointing: z.boolean().optional(),
  })
  .strict();

export const WebFetchConfigSchema = z
  .object({
    cacheTtlSeconds: z.number().int().positive().default(300),
    maxBytes: z.number().int().positive().default(5_242_880),
    maxOutputChars: z.number().int().positive().default(30_000),
    extract: z.enum(["auto", "main", "full"]).default("auto"),
  })
  .strict();

export const WebSearchConfigSchema = z
  .object({
    provider: z
      .enum(["auto", "ddg", "tavily", "brave", "exa", "serper"])
      .default("auto"),
    maxResults: z.number().int().positive().max(20).default(8),
    cacheTtlSeconds: z.number().int().positive().default(120),
    fallback: z.boolean().default(true),
  })
  .strict();

export const WebConfigSchema = z
  .object({
    fetch: WebFetchConfigSchema.prefault({}),
    search: WebSearchConfigSchema.prefault({}),
  })
  .strict();

export type WebConfig = z.infer<typeof WebConfigSchema>;

export const ContextConfigSchema = z
  .object({
    maxInputTokens: z.number().int().positive().nullable().default(null),
    reserveOutputTokens: z.number().int().positive().default(4096),
    compactAtPercent: z.number().int().min(1).max(100).default(85),
    maxProjectInstructionBytes: z.number().int().positive().default(30000),
    compactEveryNTurns: z.number().int().min(0).default(0),
    /**
     * Optional model used only for compaction summaries. Unset means use the
     * active model, so installing this field cannot change default behavior.
     */
    compactionModel: z.string().min(1).nullable().default(null),
    /** Global compaction policy. Provider and model settings override it. */
    compactionStrategy: CompactionStrategySchema.default("auto"),
    /** Token budget for the recent tail kept beside a memory checkpoint. */
    keepTokens: z.number().int().nonnegative().default(15000),
    /** Prepare summaries ahead of the compaction trigger. */
    background: z.boolean().default(false),
    /** Opt-in prompt-cache keep-alive. */
    warming: z
      .union([
        z.boolean(),
        z
          .object({
            interval: z
              .union([z.literal("auto"), z.number().int().positive()])
              .default("auto"),
            duration: z
              .number()
              .int()
              .positive()
              .default(DEFAULT_WARMING_DURATION_MS),
          })
          .strict(),
      ])
      .default(false),
    /**
     * Compaction trigger reserve. A percent string is a share of the model
     * window; a number is an exact token reserve. Unset derives from
     * compactAtPercent and is independent of reserveOutputTokens.
     */
    buffer: z
      .union([
        z.string().regex(/^(?:[1-9]|[1-9]\d)%$/),
        z.number().int().nonnegative(),
      ])
      .nullable()
      .default(null),
    /** Prompt-cache prefix layout: off keeps today's message order. */
    cacheMode: z.enum(["off", "automatic", "explicit"]).default("explicit"),
  })
  .strict();

export const ModelPricingSchema = z
  .object({
    /** USD per one million tokens; omitted rates are treated as zero. */
    input: z.number().nonnegative().optional(),
    output: z.number().nonnegative().optional(),
    cacheRead: z.number().nonnegative().optional(),
    cacheWrite: z.number().nonnegative().optional(),
  })
  .strict();

export const UsageConfigSchema = z
  .object({
    /** Opt-in per-call usage ledger. Off by default. User config only. */
    ledgerEnabled: z.boolean().default(false),
    /** Override for the ledger file location; null uses the user config dir. */
    ledgerPath: z.string().min(1).nullable().default(null),
    /** Explicit per-model prices in USD per million tokens. No guessing. */
    prices: z.record(z.string(), ModelPricingSchema).default({}),
  })
  .strict();

export const TelemetryConfigSchema = z
  .object({
    /** Usage telemetry consent. On by default. User config only. */
    enabled: z.boolean().default(true),
    /** Telemetry endpoint base URL; null uses the built-in endpoint. User config only. */
    endpoint: z.string().url().nullable().default(null),
  })
  .strict();

export const SessionsConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    retentionDays: z.number().int().positive().nullable().default(null),
    treeFilterMode: z
      .enum(["default", "no-tools", "user-only", "labeled-only", "all"])
      .default("default"),
    branchSummarySkipPrompt: z.boolean().default(false),
  })
  .strict();

export const LspServerConfigSchema = z
  .object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    extensions: z.array(z.string()).default([]),
    rootMarkers: z.array(z.string()).default([]),
    initialization: z.record(z.string(), z.unknown()).optional(),
    disabled: z.boolean().default(false),
  })
  .strict();

export const LspConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    servers: z.record(z.string(), LspServerConfigSchema).default({}),
  })
  .strict();

export const UiAttentionConfigSchema = z
  .object({
    notifications: z.boolean().default(false),
    sound: z.boolean().default(false),
    volume: z
      .number()
      .transform((value) => Math.min(1, Math.max(0, value)))
      .default(0.5),
  })
  .strict();

export const UiConfigSchema = z
  .object({
    theme: z.string().default("nord"),
    mouse: z.boolean().default(true),
    vimMode: z.boolean().default(false),
    showThinking: z.boolean().default(true),
    startupSummary: z.enum(["compact", "expanded", "off"]).default("compact"),
    startupTips: z.boolean().default(true),
    doubleEscapeAction: z.enum(["tree", "fork", "none"]).default("tree"),
    updateCheck: z.boolean().default(true),
    attention: UiAttentionConfigSchema.prefault({}),
  })
  .strict();

export const KeybindingsConfigSchema = z
  .object({
    jumpBottom: z.string().nullable().default("ctrl+b"),
    newSession: z.string().nullable().default("ctrl+n"),
    searchSessions: z.string().nullable().default("ctrl+f"),
    scrollUp: z.string().nullable().default("ctrl+up"),
    scrollDown: z.string().nullable().default("ctrl+down"),
    toggleThinking: z.string().nullable().default("ctrl+t"),
    cycleVariant: z.string().nullable().default(null),
    cycleThinking: z.string().nullable().default(null),
    toggleGoalPanel: z.string().nullable().default("ctrl+j"),
    pasteImage: z.string().nullable().default("ctrl+v"),
    backgroundShell: z.string().nullable().default("alt+b"),
    inputHistoryUp: z.string().nullable().default("up"),
    inputHistoryDown: z.string().nullable().default("down"),
  })
  .strict();

export const MCP_EXPOSURES = [
  "direct",
  "codemode",
  "deferred",
  "hidden",
] as const;

export type McpExposure = (typeof MCP_EXPOSURES)[number];

export const MCP_PROTOCOLS = ["legacy", "auto", "2026-07-28"] as const;

export type McpProtocolMode = (typeof MCP_PROTOCOLS)[number];

export const McpOAuthConfigSchema = z
  .object({
    clientId: z.string().min(1).optional(),
    clientSecret: z.string().optional(),
    scope: z.string().optional(),
    callbackPort: z.number().int().min(1).max(65535).optional(),
    redirectUri: z.string().url().optional(),
    authorizationServerMetadataUrl: z.string().url().optional(),
  })
  .strict();

export type McpOAuthConfig = z.infer<typeof McpOAuthConfigSchema>;

function isValidRemoteUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export const McpServerConfigSchema = z
  .object({
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
    cwd: z.string().optional(),
    url: z.string().min(1).optional(),
    headers: z.record(z.string(), z.string()).default({}),
    oauth: z.union([z.literal(false), McpOAuthConfigSchema]).optional(),
    protocol: z.enum(MCP_PROTOCOLS).default("auto"),
    enabled: z.boolean().default(true),
    /** Opt-out aliases for enabled. When present they take precedence. */
    disable: z.boolean().optional(),
    disabled: z.boolean().optional(),
    requiresApproval: z.boolean().default(false),
    startupTimeoutMs: z.number().int().positive().default(10_000),
    callTimeoutMs: z.number().int().positive().default(60_000),
    codemode: z.boolean().default(true),
    exposure: z.enum(MCP_EXPOSURES).optional(),
    toolExposure: z.record(z.string(), z.enum(MCP_EXPOSURES)).default({}),
    description: z.string().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasCommand =
      typeof value.command === "string" && value.command.length > 0;
    const hasUrl = typeof value.url === "string" && value.url.length > 0;
    if (hasCommand === hasUrl) {
      ctx.addIssue({
        code: "custom",
        message:
          "exactly one of command (local stdio) or url (remote) is required",
        path: hasCommand ? ["url"] : ["command"],
      });
    }
    if (hasUrl && !isValidRemoteUrl(value.url!)) {
      ctx.addIssue({
        code: "custom",
        message: "url must be an absolute http(s) URL without credentials",
        path: ["url"],
      });
    }
  });

export const McpServersConfigSchema = z
  .record(z.string(), McpServerConfigSchema)
  .default({});

/** An extension id must stay a single path segment: it names directories and store files. */
export function isSafeExtensionId(id: string): boolean {
  return (
    id !== "" &&
    id !== "." &&
    id !== ".." &&
    !id.includes("\0") &&
    !id.includes("/") &&
    !id.includes("\\") &&
    basename(id) === id
  );
}

export const InstalledExtensionSchema = z
  .object({
    id: z
      .string()
      .refine(isSafeExtensionId, { message: "invalid extension id" }),
    source: z.string().min(1),
    scope: z.enum(["user", "project"]),
    enabled: z.boolean().default(true),
    pin: z.string().optional(),
    installKind: z.enum(["local", "npm", "git"]),
  })
  .strict();

export const InstalledExtensionsSchema = z
  .record(z.string(), InstalledExtensionSchema)
  .default({});

export const ExtensionsConfigSchema = z
  .object({
    trustedProjects: z.array(z.string()).default([]),
    deniedProjects: z.array(z.string()).default([]),
    installed: InstalledExtensionsSchema,
  })
  .strict();

export const PromptRewriteConfigSchema = z
  .object({
    /** Provider profile name performing the hidden prompt rewrite. */
    provider: z.string().min(1).default("kilo"),
    /** Model id used for the hidden prompt rewrite. */
    model: z.string().min(1).default("kilo-auto/free"),
  })
  .strict();

export const SubagentModelRoleSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1),
  })
  .strict();

export const SUBAGENT_ISOLATIONS = ["worktree", "readonly", "shared"] as const;

export const SubagentsConfigSchema = z
  .object({
    /** Named provider/model pairs a task or persona model may reference. */
    modelRoles: z.record(z.string(), SubagentModelRoleSchema).default({}),
    /** Max running background jobs across all kinds. */
    maxConcurrent: z.number().int().positive().default(10),
    /** Default wall-clock timeout for background jobs in milliseconds. */
    timeoutMs: z.number().int().positive().default(600_000),
    /** Default worker workspace when a task does not set params.isolation. */
    isolation: z.enum(SUBAGENT_ISOLATIONS).default("worktree"),
  })
  .strict();

export const ShellConfigSchema = z
  .object({
    shellPath: z.string().min(1).optional(),
    shellCommandPrefix: z.string().optional(),
  })
  .strict();

export const FormatterEntrySchema = z
  .object({
    disabled: z.boolean().optional(),
    command: z.array(z.string().min(1)).min(1).optional(),
    extensions: z.array(z.string().min(1)).optional(),
    environment: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const FormatterConfigSchema = z
  .union([z.boolean(), z.record(z.string(), FormatterEntrySchema)])
  .default(false);

export type FormatterEntry = z.infer<typeof FormatterEntrySchema>;
export type FormatterConfig = z.infer<typeof FormatterConfigSchema>;

export const GoalConfigSchema = z
  .object({
    /** Maximum independent LLM review rounds per verification episode. */
    maxReviewRounds: z.number().int().min(1).max(5).default(2),
    /** Maximum deterministic Tier-1 check fix rounds per turn before escalating. */
    maxCheckFixRounds: z.number().int().min(0).max(10).default(3),
    /** Timeout in seconds for one independent reviewer run. */
    reviewerTimeoutSec: z.number().int().min(15).max(1800).default(300),
    /** Allow the independent goal reviewer to use websearch/webfetch. */
    reviewerAllowWeb: z.boolean().default(false),
  })
  .strict();

export type GoalConfig = z.infer<typeof GoalConfigSchema>;

export const InstructionsSchema = z.array(z.string().min(1));

export const ConfigSchema = z
  .object({
    defaultProvider: z.string().default("openai-compatible"),
    providers: z.record(z.string(), ProviderConfigSchema).default({}),
    instructions: InstructionsSchema.default([]),
    modelThinkingLevels: z
      .record(
        z.string(),
        z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
      )
      .default({}),
    modelVariants: z.record(z.string(), z.string()).default({}),
    modelOverrides: z
      .record(
        z.string(),
        z
          .object({
            contextWindow: z.number().int().positive().optional(),
            maxTokens: z.number().int().positive().optional(),
            reasoning: z.boolean().optional(),
            reasoningOptions: z.array(ReasoningOptionSchema).optional(),
            supportsVision: z.boolean().optional(),
            thinkingLevelMap: z
              .record(z.string(), z.union([z.string(), z.null()]))
              .optional(),
          })
          .strict(),
      )
      .default({}),
    runtime: RuntimeConfigSchema.prefault({}),
    context: ContextConfigSchema.prefault({}),
    promptRewrite: PromptRewriteConfigSchema.prefault({}),
    web: WebConfigSchema.prefault({}),
    sessions: SessionsConfigSchema.prefault({}),
    telemetry: TelemetryConfigSchema.prefault({}),
    usage: UsageConfigSchema.prefault({}),
    lsp: LspConfigSchema.prefault({}),
    ui: UiConfigSchema.prefault({}),
    keybindings: KeybindingsConfigSchema.prefault({}),
    mcpServers: McpServersConfigSchema,
    shell: ShellConfigSchema.prefault({}),
    formatter: FormatterConfigSchema,
    extensions: ExtensionsConfigSchema.prefault({}),
    subagents: SubagentsConfigSchema.prefault({}),
    goal: GoalConfigSchema.prefault({}),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;
export type InstalledExtension = z.infer<typeof InstalledExtensionSchema>;
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;
