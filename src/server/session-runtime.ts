import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { AgentRuntime } from "../agent/loop.js";
import { DEFAULT_SYSTEM_PROMPT } from "../agent/system-prompt.js";
import type { DefaultAgentRegistry } from "../agents/registry.js";
import { resolveConfiguredAgent } from "../agents/selection.js";
import { clampVariant } from "../cli/variant-controls.js";
import { resolveApiKey } from "../config/credentials.js";
import { projectInstructionPatterns } from "../config/load.js";
import {
  defaultAgentDir,
  defaultUsageLedgerPath,
  userConfigDir,
} from "../config/paths.js";
import { saveDisabledTools, saveProviderSelection } from "../config/write.js";
import { resolveCompactionPolicy } from "../context/compaction-policy.js";
import {
  configuredInstructionUrls,
  fetchInstructionUrls,
} from "../context/instructions.js";
import { ContextManager } from "../context/manager.js";
import { ExtensionLoader } from "../extensions/loader.js";
import { resolveModelTools } from "../extensions/tool-adapter.js";
import type { AtomEvent } from "../extensions/types.js";
import {
  createDefaultExtensionUI,
  type ExtensionUICallbacks,
} from "../extensions/ui.js";
import { lspEnabled, registerLspWorkspace } from "../lsp/index.js";
import { createMcpResourceTools, createMcpTools } from "../mcp/tools.js";
import {
  availableProviderNames,
  getPreset,
  listModelsForProvider,
  materializeProviderConfig,
  presetModelDefaults,
  providerLabel,
} from "../providers/catalog.js";
import { createProvider } from "../providers/factory.js";
import { setHeader } from "../providers/http-headers.js";
import {
  DEFAULT_VARIANT_ID,
  resolveModelCapabilities,
} from "../providers/model-catalog.js";
import type { ProviderAdapter } from "../providers/types.js";
import type { ApprovalContext } from "../runtime/approvals.js";
import {
  BackgroundTaskManager,
  createTaskStore,
} from "../runtime/background-tasks.js";
import type { GoalReviewPacket } from "../runtime/goal-review.js";
import { registerLazySubagents } from "../runtime/lazy-subagents.js";
import type { QuestionContext } from "../runtime/questions.js";
import { SubagentTranscriptService } from "../runtime/subagent-transcript.js";
import { UndoManager } from "../runtime/undo.js";
import { shellInvocation } from "../security/process.js";
import { sessionSelectionFromEvents } from "../sessions/history.js";
import {
  clearFormatterCache,
  createBashTool,
  editTool,
  globTool,
  goalTool,
  grepTool,
  lspDefinitionTool,
  lspDiagnosticsTool,
  lspReferencesTool,
  lspSymbolsTool,
  questionTool,
  readTool,
  taskTool,
  toolSearchTool,
  webfetchTool,
  websearchTool,
  writeTool,
} from "../tools/index.js";
import { buildToolInventory, type ToolInventory } from "../tools/inventory.js";
import { ToolControl } from "../tools/tool-control.js";
import type { Tool } from "../tools/types.js";
import { ToolDisabledState } from "../tools/user-disabled.js";
import type { Message, ModelInfo } from "../types.js";
import { FileUsageLedger } from "../usage/ledger.js";
import {
  DaemonHttpError,
  type CreateSessionRuntimeOptions,
  type SessionRuntimeBundle,
  type WorkspaceContextLike,
} from "./interfaces.js";
import {
  legacyEffortVariant,
  type WebAgent,
  type WebModel,
  type WebToolSnapshot,
} from "./protocol.js";
import { WorkspaceContext, resolveWorkspaceRoot } from "./workspace.js";

function resolveExtensionApiKey(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  if (value.startsWith("!")) {
    try {
      const parts = value.slice(1).trim().split(/\s+/);
      if (parts.length === 0 || !parts[0]) return undefined;
      return execFileSync(parts[0], parts.slice(1), {
        encoding: "utf8",
      }).trim();
    } catch {
      return undefined;
    }
  }
  if (value.startsWith("$")) return process.env[value.slice(1)] ?? value;
  if (value.startsWith("${") && value.endsWith("}")) {
    return process.env[value.slice(2, -1)] ?? value;
  }
  return value;
}

function hasAuthHeader(headers: unknown): boolean {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    return false;
  }
  return Object.keys(headers as Record<string, unknown>).some((name) => {
    const lower = name.toLowerCase();
    return (
      lower === "authorization" ||
      lower === "x-api-key" ||
      lower === "x-goog-api-key"
    );
  });
}

function webAgentList(registry: DefaultAgentRegistry): WebAgent[] {
  return registry.primary().map((agent) => ({
    name: agent.name,
    description: agent.description,
    source: agent.source,
  }));
}

export async function createSessionRuntime(
  options: CreateSessionRuntimeOptions,
): Promise<SessionRuntimeBundle> {
  let currentWorkspaceContext: WorkspaceContextLike = options.workspaceContext;
  let workspace = currentWorkspaceContext.root;

  const { config, warnings: loadedWarnings } =
    currentWorkspaceContext.loadConfig();
  const warnings = [...loadedWarnings];
  currentWorkspaceContext.ensureLsp(config);

  const useTools = options.noTools !== true;
  const toolAllowlist = new Set<string>();
  for (const name of options.tools ?? []) {
    const trimmed = name.trim();
    if (trimmed) toolAllowlist.add(trimmed);
  }
  const disabledTools = new ToolDisabledState(
    config.runtime.disabledTools ?? [],
  );
  const persistDisabledTools = config.runtime.disabledTools !== undefined;

  const trimmedAppend = options.appendSystemPrompt?.trim();
  const baseSystemPrompt = trimmedAppend
    ? `${DEFAULT_SYSTEM_PROMPT}\n\n${trimmedAppend}`
    : DEFAULT_SYSTEM_PROMPT;

  const discoveryEnabled = config.runtime.toolSearch.enabled !== false;
  const defer = <T extends { exposure?: string }>(tool: T) =>
    toolAllowlist.size === 0 && discoveryEnabled
      ? { ...tool, exposure: "deferred" as const }
      : tool;
  const baseBuiltInTools: Tool[] = useTools
    ? [
        readTool,
        writeTool,
        editTool,
        createBashTool(config.shell),
        ...(discoveryEnabled ? [toolSearchTool] : []),
        defer(webfetchTool),
        defer(websearchTool),
        defer(grepTool),
        defer(globTool),
        defer(taskTool),
        defer(goalTool),
        defer(questionTool),
      ]
    : [];
  const lspTools: Tool[] = useTools
    ? [lspDiagnosticsTool, lspDefinitionTool, lspReferencesTool, lspSymbolsTool]
    : [];
  const currentBuiltInTools = (): Tool[] =>
    lspEnabled() ? [...baseBuiltInTools, ...lspTools] : baseBuiltInTools;

  let sessionTrusted = false;
  const approvals: ApprovalContext = {
    mode: "ask",
    handler: undefined,
    isTrusted: () => sessionTrusted,
    trustSession: () => {
      sessionTrusted = true;
    },
    resetTrust: () => {
      sessionTrusted = false;
    },
    nonInteractive: false,
  };

  const questions: QuestionContext = {
    handler: undefined,
    nonInteractive: false,
  };

  const extensionProviderNames = new Set<string>();
  const modelCache = new Map<string, { models: string[]; at: number }>();
  const modelByProvider = new Map<string, string>();

  let provider!: ProviderAdapter;
  let modelOverride: string | undefined = options.model;
  let variantId = DEFAULT_VARIANT_ID;
  let currentModelCapabilities: ModelInfo | undefined;
  let currentLiveMetadata: unknown;
  let currentMode: "plan" | "yolo" = options.mode ?? config.runtime.mode;
  let disposed = false;

  const profileConfig = (
    profile: string,
  ): Record<string, unknown> | undefined =>
    (config.providers as Record<string, unknown>)[profile] as
      Record<string, unknown> | undefined;

  const ensureProfileInMemory = (
    profile: string,
  ): Record<string, unknown> | undefined => {
    let pcfg = profileConfig(profile);
    if (pcfg) return pcfg;
    const preset = getPreset(profile);
    if (!preset) return undefined;
    pcfg = materializeProviderConfig(preset);
    (config.providers as Record<string, unknown>)[profile] = pcfg;
    return pcfg;
  };

  const currentModelLabel = (): string =>
    modelOverride ?? provider?.model ?? "default";

  const capabilityOptions = (profile: string, model: string) => {
    const pcfg = profileConfig(profile);
    return {
      presetDefaults: presetModelDefaults(profile, model),
      override: config.modelOverrides?.[`${profile}/${model}`],
      profileSupportsVision:
        typeof pcfg?.supportsVision === "boolean"
          ? pcfg.supportsVision
          : undefined,
    };
  };

  const buildProviderStrict = (
    profile: string,
    model?: string,
    allowUnconfiguredFallback = false,
  ): { adapter: ProviderAdapter; pcfg: Record<string, unknown> } => {
    const pcfg = ensureProfileInMemory(profile);
    if (!pcfg) {
      if (allowUnconfiguredFallback) {
        const adapter = createProvider(
          config,
          profile,
          model,
        ) as ProviderAdapter;
        return { adapter, pcfg: {} };
      }
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `Unknown provider: ${profile}`,
      );
    }

    const preset = getPreset(profile);
    const apiKeyEnv =
      typeof pcfg.apiKeyEnv === "string" && pcfg.apiKeyEnv
        ? pcfg.apiKeyEnv
        : preset?.keyEnv;
    const inlineKey =
      typeof pcfg.apiKey === "string" && pcfg.apiKey ? pcfg.apiKey : null;
    const needsKey =
      !hasAuthHeader(pcfg.headers) &&
      pcfg.type !== "ollama" &&
      (preset
        ? preset.requiresKey
        : Boolean(typeof pcfg.apiKeyEnv === "string" && pcfg.apiKeyEnv));

    if (needsKey) {
      const key = resolveApiKey(profile, { apiKeyEnv, inline: inlineKey });
      if (!key) {
        const hint = apiKeyEnv
          ? ` (set ${apiKeyEnv} or connect the provider)`
          : "";
        throw new DaemonHttpError(
          400,
          "invalid_request",
          `Provider "${profile}" requires an API key${hint}`,
          "connect_provider",
        );
      }
    }

    try {
      const adapter = createProvider(config, profile, model) as ProviderAdapter;
      return { adapter, pcfg };
    } catch (error) {
      if (error instanceof DaemonHttpError) throw error;
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `Failed to initialize provider "${profile}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };

  const extensionUICallbacks: ExtensionUICallbacks = {
    notify: options.onExtensionNotice
      ? (message, type) => options.onExtensionNotice!(message, type)
      : undefined,
    select: options.onExtensionUiRequest
      ? async (title, choices) => {
          const res = await options.onExtensionUiRequest!({
            kind: "select",
            title,
            options: choices,
          });
          if (res.cancelled) return undefined;
          return typeof res.value === "string" ? res.value : undefined;
        }
      : undefined,
    confirm: options.onExtensionUiRequest
      ? async (title, message) => {
          const res = await options.onExtensionUiRequest!({
            kind: "confirm",
            title,
            message,
          });
          if (res.cancelled) return false;
          return Boolean(res.value);
        }
      : undefined,
    input: options.onExtensionUiRequest
      ? async (title, placeholder) => {
          const res = await options.onExtensionUiRequest!({
            kind: "input",
            title,
            placeholder,
          });
          if (res.cancelled) return undefined;
          return typeof res.value === "string" ? res.value : undefined;
        }
      : undefined,
    editor: options.onExtensionUiRequest
      ? async (title, prefill) => {
          const res = await options.onExtensionUiRequest!({
            kind: "editor",
            title,
            prefill,
          });
          if (res.cancelled) return undefined;
          return typeof res.value === "string" ? res.value : undefined;
        }
      : undefined,
  };

  const cliPaths = options.extensions?.paths ?? [];
  const oneRunNpmSources = options.extensions?.npm ?? [];
  const oneRunGitSources = options.extensions?.git ?? [];
  const strictCliSources =
    cliPaths.length + oneRunNpmSources.length + oneRunGitSources.length > 0;

  let switchModelImpl:
    | ((
        providerName: string,
        modelId: string,
      ) => Promise<{
        provider: string;
        model: string;
        variant: string;
        models: WebModel[];
      }>)
    | undefined;

  const extensionLoader = new ExtensionLoader({
    cliPaths,
    oneRunNpmSources,
    oneRunGitSources,
    strictCliSources,
    hasUI: true,
    cwd: workspace,
    projectDir: workspace,
    userDir: join(userConfigDir(), "extensions"),
    agentDir: defaultAgentDir(),
    session: options.session,
    uiFactory: (registries, ctx) =>
      createDefaultExtensionUI(registries, ctx, extensionUICallbacks),
    onLifecycleEvent: (event) => {
      if (event.type !== "extension_error") return;
      const where = event.method ? ` ${event.method}` : "";
      warnings.push(
        `extension ${event.extensionId}${where}: ${event.error ?? "error"}`,
      );
    },
    host: {
      onToolOutput: (stream, text) => {
        try {
          options.session.appendEvent?.({
            type: "tool_output",
            toolCallId: "pi.exec",
            name: "pi.exec",
            stream,
            text,
          });
        } catch {
          // Observability must not break a running extension.
        }
      },
    },
    onProviderUnregistered: (name) => {
      delete (config.providers as Record<string, unknown>)[name];
      modelCache.delete(name);
      extensionProviderNames.delete(name);
      if (provider && provider.id === name && switchModelImpl) {
        const fallback = availableProviderNames(config).find(
          (candidate) => candidate !== name,
        );
        if (fallback) {
          const fallbackModel = String(
            profileConfig(fallback)?.model ?? "default",
          );
          void switchModelImpl(fallback, fallbackModel).catch(() => {});
        }
      }
    },
  });

  try {
    const pendingTrust = extensionLoader
      .discover()
      .filter(
        (entry) =>
          entry.source === "project" &&
          !entry.trusted &&
          entry.skipReason === "project is not trusted",
      );
    if (pendingTrust.length > 0) {
      process.stderr.write(
        `atom-lite: skipping ${pendingTrust.length} untrusted project extension(s); run interactively to review\n`,
      );
    }
    await extensionLoader.loadAll();
  } catch (error) {
    if (strictCliSources) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `Failed to load requested extension: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    extensionLoader.reportTopLevelError(error, "loadAll");
  }

  const syncExtensionProviders = (): void => {
    for (const name of extensionProviderNames) {
      delete (config.providers as Record<string, unknown>)[name];
    }
    extensionProviderNames.clear();

    for (const loaded of extensionLoader.loadedExtensions()) {
      for (const [name, extProvider] of loaded.registries?.providers ??
        new Map()) {
        const cfg =
          (extProvider as { config?: Record<string, unknown> })?.config ?? {};
        const modelsArr = Array.isArray(cfg.models) ? cfg.models : [];
        const firstEntry = modelsArr[0] as
          { id?: string; name?: string; contextWindow?: number } | undefined;
        const firstModel = firstEntry?.id ?? firstEntry?.name ?? "default";
        const apiKey = resolveExtensionApiKey(cfg.apiKey);
        const headers: Record<string, string> = {
          ...((cfg.headers as Record<string, string> | undefined) ?? {}),
        };
        if (cfg.authHeader && apiKey) {
          setHeader(headers, "Authorization", `Bearer ${apiKey}`);
        }
        (config.providers as Record<string, unknown>)[name] = {
          type: "openai-compatible",
          baseUrl: cfg.baseUrl,
          model: firstModel,
          apiKey: apiKey ?? null,
          apiKeyEnv: null,
          headers,
          contextWindow: firstEntry?.contextWindow,
        };
        extensionProviderNames.add(name);
        const modelIds = modelsArr
          .map((m: { id?: string; name?: string }) => m?.id ?? m?.name)
          .filter(
            (id: unknown): id is string =>
              typeof id === "string" && id.length > 0,
          );
        if (modelIds.length > 0) {
          modelCache.set(name, { models: modelIds, at: Date.now() });
        }
      }
    }
  };
  syncExtensionProviders();

  const savedSelection = sessionSelectionFromEvents(options.session.events);
  const cleanupOnInitError = async (): Promise<void> => {
    await extensionLoader.notifySessionEnd().catch(() => {});
  };

  if (options.providerOverride) {
    provider = options.providerOverride;
    modelOverride = options.model ?? provider.model ?? "default";
  } else {
    const initialProfile =
      options.provider ?? savedSelection.provider ?? config.defaultProvider;
    const requestedModel =
      options.model ?? (options.provider ? undefined : savedSelection.model);
    const allowFallback =
      !options.provider &&
      (!savedSelection.provider ||
        savedSelection.provider === "none" ||
        savedSelection.provider === "fake") &&
      (initialProfile === "none" ||
        initialProfile === "fake" ||
        Object.keys(config.providers ?? {}).length === 0);
    try {
      const built = buildProviderStrict(
        initialProfile,
        requestedModel,
        allowFallback,
      );
      provider = built.adapter;
      modelOverride =
        requestedModel ??
        provider.model ??
        (typeof built.pcfg.model === "string" ? built.pcfg.model : "default");
    } catch (error) {
      await cleanupOnInitError();
      throw error;
    }
  }
  modelByProvider.set(provider.id, currentModelLabel());

  let agentReg: DefaultAgentRegistry = currentWorkspaceContext.agents();
  const requestedAgentName = options.agent ?? config.runtime.agent;
  const configuredAgent = resolveConfiguredAgent(agentReg, requestedAgentName);
  if (configuredAgent.warning) {
    if (options.agent) {
      await cleanupOnInitError();
      throw new DaemonHttpError(
        400,
        "invalid_request",
        configuredAgent.warning,
      );
    }
    warnings.push(configuredAgent.warning);
  }

  const currentMcpTools = (includeMcp: boolean): Tool[] => {
    if (!includeMcp || !useTools) return [];
    const manager = options.mcpManager;
    if (!manager || typeof manager.tools !== "function") return [];
    return [...createMcpTools(manager), ...createMcpResourceTools(manager)];
  };

  const currentTools = (refresh = true): Tool[] =>
    resolveModelTools({
      builtInTools: currentBuiltInTools(),
      mcpTools: currentMcpTools(refresh),
      loader: extensionLoader,
      useTools,
      allowlist: toolAllowlist,
      disabledTools: disabledTools.snapshot(),
      isToolAvailable: (name: string) =>
        name !== "question" || questions !== undefined,
    });

  const extensionDispatch = Object.assign(
    (event: AtomEvent, payload: unknown) => {
      const message =
        typeof payload === "object" && payload !== null
          ? (payload as { message?: unknown }).message
          : undefined;
      if (
        event === "message_end" &&
        message &&
        typeof message === "object" &&
        options.onExtensionMessageEnd
      ) {
        try {
          options.onExtensionMessageEnd(message as Message);
        } catch {
          // Callback errors must not disrupt extension dispatch.
        }
      }
      return extensionLoader.dispatchEvent(event, payload);
    },
    {
      hasHandler: (event: AtomEvent) =>
        (event === "message_end" && Boolean(options.onExtensionMessageEnd)) ||
        extensionLoader.hasEventHandler(event),
    },
  );

  const usageLedger =
    options.usageLedger ??
    (config.usage.ledgerEnabled
      ? new FileUsageLedger(
          config.usage.ledgerPath ?? defaultUsageLedgerPath(),
          config.usage.prices,
        )
      : undefined);

  const providerProfile = (profileConfig(provider.id) ?? {}) as Record<
    string,
    any
  >;
  const selectedModel = currentModelLabel();
  const compactionStrategy = resolveCompactionPolicy(
    {
      global: config.context.compactionStrategy,
      provider: providerProfile.compactionStrategy,
      models: providerProfile.models,
    },
    selectedModel,
    typeof provider.compact === "function",
  );

  const reportInstructionWarning = (message: string): void => {
    warnings.push(message);
  };
  const configuredUrls = configuredInstructionUrls(config.instructions);
  const instructionUrlContent =
    configuredUrls.length > 0
      ? await fetchInstructionUrls(
          configuredUrls,
          undefined,
          undefined,
          reportInstructionWarning,
          config.context.maxProjectInstructionBytes,
        )
      : new Map<string, string>();

  const contextManager = new ContextManager({
    systemPrompt: baseSystemPrompt,
    compactionStrategy,
    maxInputTokens: config.context.maxInputTokens ?? null,
    reserveOutputTokens: config.context.reserveOutputTokens,
    compactAtPercent: config.context.compactAtPercent,
    maxProjectInstructionBytes: config.context.maxProjectInstructionBytes,
    compactEveryNTurns: config.context.compactEveryNTurns ?? 0,
    compactionModel: config.context.compactionModel ?? null,
    keepTokens: config.context.keepTokens,
    buffer: config.context.buffer,
    background: config.context.background,
    cacheMode: config.context.cacheMode,
    provider,
    model: selectedModel,
    userInstructionsPath: undefined,
    instructions: config.instructions,
    projectInstructions: projectInstructionPatterns(config),
    instructionUrlContent,
    onInstructionWarning: reportInstructionWarning,
    usageLedger,
  });

  const backgroundTasks = new BackgroundTaskManager({
    shell: config.shell,
    maxConcurrent: config.subagents.maxConcurrent,
    jobTimeoutMs: config.subagents.timeoutMs,
  });
  const subagentTranscripts = new SubagentTranscriptService({
    statusOf: (id) => backgroundTasks.get(id)?.status,
    sessionStore: options.store,
  });
  const undoManager = new UndoManager();

  const lazySubagents = registerLazySubagents(backgroundTasks, {
    backgroundTasks,
    sessionStore: options.store,
    usageLedger,
    telemetry: options.telemetry,
    transcript: subagentTranscripts,
  });

  backgroundTasks.registerProducer("image", async (params, registerCancel) => {
    const command = String(params.command ?? "");
    if (!command) throw new Error("image job needs params.command");
    await new Promise<void>((resolvePromise, reject) => {
      const {
        shell,
        args,
        options: shellOpts,
      } = shellInvocation(command, config.shell);
      const child = spawn(shell, args, {
        cwd: workspace,
        env: process.env,
        ...shellOpts,
      });
      registerCancel(() => child.kill("SIGTERM"));
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-8192);
      });
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0
          ? resolvePromise()
          : reject(new Error(stderr || `exit ${code}`)),
      );
    });
    return String(params.path ?? "image generated");
  });

  backgroundTasks.setStore(createTaskStore(`session:${options.session.id}`));
  for (const lost of await lazySubagents.reconcileWorktrees(workspace)) {
    const task = backgroundTasks.get(lost.taskId);
    if (!task?.envelope || task.status !== "lost") continue;
    backgroundTasks.patchTask(lost.taskId, {
      envelope: {
        ...task.envelope,
        evidence: {
          ...task.envelope.evidence,
          changedFiles: lost.changedFiles,
          diffPath: lost.patchPath,
        },
        worktree: {
          state: "pending",
          path: lost.worktreePath,
          patchPath: lost.patchPath,
        },
      },
    });
  }

  // Built per call so reviewer runs follow later model/provider/workspace switches.
  const goalReviewer = async (
    packet: GoalReviewPacket,
    signal: AbortSignal,
  ) => {
    const { createGoalReviewerSpawner } =
      await import("../runtime/goal-reviewer.js");
    return createGoalReviewerSpawner({
      provider,
      model: currentModelLabel(),
      workspace,
      tools: currentTools(false),
      getDisabledTools: () => disabledTools.list(),
      persona: agentReg.get("reviewer"),
      backgroundTasks,
      web: config.web,
      shell: config.shell,
      formatter: config.formatter,
      timeoutSec: config.goal.reviewerTimeoutSec,
      allowWeb: config.goal.reviewerAllowWeb,
      supportsVision: currentModelCapabilities?.supportsVision,
      limits: {
        maxParallelToolCalls: config.runtime.maxParallelToolCalls,
        maxToolOutputBytes: config.runtime.maxToolOutputBytes,
        maxBashTimeMs: config.runtime.maxBashTimeMs,
      },
    })(packet, signal);
  };

  const runtimeCodeMode =
    toolAllowlist.size > 0 && !toolAllowlist.has("execute")
      ? { ...config.runtime.codeMode, enabled: false }
      : config.runtime.codeMode;

  const runtime = new AgentRuntime({
    provider,
    model: selectedModel,
    workspace,
    backgroundTasks,
    telemetry: options.telemetry,
    tools: currentTools(true),
    streamToolDiffs: true,
    disabledTools: disabledTools.list(),
    approvals,
    questions,
    persona: configuredAgent.persona,
    goalReviewer,
    goalConfig: config.goal,
    mode: currentMode,
    bashOnly: config.runtime.bashOnly,
    web: config.web,
    shell: config.shell,
    formatter: config.formatter,
    maxTokensPerSession: config.runtime.maxTokensPerSession,
    maxTokensPerTurn: config.runtime.maxTokensPerTurn,
    timeBudgetSec: options.timeBudgetSec ?? null,
    codeMode: runtimeCodeMode,
    usageLedger,
    contextManager,
    warming: config.context.warming,
    background: config.context.background,
    extensionDispatch,
    subagentStartContext: (info) => ({
      ...info,
      profile: info.provider.id,
      personas: agentReg,
      modelRoles: config.subagents.modelRoles,
      isolation: config.subagents.isolation,
      providerExists: (profile: string) =>
        Boolean((config.providers as Record<string, unknown>)[profile]),
      providerFactory: (profile: string, model: string) =>
        createProvider(config, profile, model),
      extensionDispatch,
    }),
    bashConcurrency: config.runtime.bashConcurrency,
    limits: {
      maxParallelToolCalls: config.runtime.maxParallelToolCalls,
      maxToolOutputBytes: config.runtime.maxToolOutputBytes,
      maxBashTimeMs: config.runtime.maxBashTimeMs,
    },
  });

  const currentToolInventory = (): ToolInventory =>
    buildToolInventory({
      builtInTools: currentBuiltInTools(),
      extensionLoader,
      mcpTools: currentMcpTools(true),
      mcpServers: options.mcpManager.status(),
      allowlist: toolAllowlist,
      useTools,
      disabledTools: disabledTools.snapshot(),
      codeModeEnabled: config.runtime.codeMode.enabled !== false,
      bashOnly: runtime.getBashOnly(),
      isToolAvailable: (name: string) =>
        name !== "question" || questions !== undefined,
    });

  const refreshTools = (): void => {
    syncExtensionProviders();
    runtime.setDisabledTools(disabledTools.list());
    runtime.setTools(currentTools(true));
  };

  const toolControl = new ToolControl({
    state: disabledTools,
    inventory: () => currentToolInventory(),
    onChange: () => {
      runtime.setDisabledTools(disabledTools.list());
      runtime.setTools(currentTools(true));
    },
    persist: persistDisabledTools
      ? (names) => saveDisabledTools(names)
      : undefined,
  });

  const toolsSnapshot = (): WebToolSnapshot => {
    const inventory = currentToolInventory();
    return {
      entries: inventory.entries,
      disabledCount: inventory.entries.filter((entry) => entry.state === "off")
        .length,
      noTools: inventory.noTools,
    };
  };

  const webModelFacts = (profile: string, model: string): ModelInfo => {
    const configuredWindow = profileConfig(profile)?.contextWindow;
    const liveMetadata =
      profile === provider.id && model === currentModelLabel()
        ? currentLiveMetadata
        : undefined;
    return resolveModelCapabilities(profile, model, {
      profileContextWindow:
        typeof configuredWindow === "number" ? configuredWindow : undefined,
      ...capabilityOptions(profile, model),
      liveMetadata,
    });
  };

  const applyCatalogCapabilities = (liveMetadata?: unknown): ModelInfo => {
    const profile = provider.id;
    const model = currentModelLabel();
    const pcfg = profileConfig(profile);
    const resolved = resolveModelCapabilities(profile, model, {
      profileContextWindow:
        typeof pcfg?.contextWindow === "number"
          ? pcfg.contextWindow
          : undefined,
      ...capabilityOptions(profile, model),
      liveMetadata,
    });
    currentModelCapabilities = resolved;
    runtime.setVariants(resolved.variants ?? []);
    runtime.setContextWindow(resolved.contextWindow);
    runtime.setSupportsVision(resolved.supportsVision);
    return resolved;
  };

  const refreshContextWindow = async (): Promise<void> => {
    const profile = provider.id;
    const model = currentModelLabel();
    let liveMetadata: unknown;
    if (typeof provider.getModelInfo === "function") {
      try {
        liveMetadata = await provider.getModelInfo.call(provider);
      } catch {
        // Keep the catalog resolution when the provider probe fails.
      }
    }
    if (disposed || provider.id !== profile || currentModelLabel() !== model) {
      return;
    }
    currentLiveMetadata = liveMetadata;
    applyCatalogCapabilities(liveMetadata);
  };

  const applyModelVariant = (
    profile: string,
    model: string,
    requested: string,
  ): void => {
    const resolved = webModelFacts(profile, model);
    const normalized = legacyEffortVariant(requested);
    variantId = clampVariant(resolved, normalized) ?? DEFAULT_VARIANT_ID;
    runtime.setVariants(resolved.variants ?? []);
    runtime.setVariant(variantId);
  };

  const applyModelVariantDefault = (profile: string, model: string): void => {
    const key = `${profile}/${model}`;
    applyModelVariant(
      profile,
      model,
      config.modelVariants?.[key] ?? runtime.getVariant(),
    );
  };

  const modelsFor = (profile: string): string[] => {
    const cached = modelCache.get(profile);
    const pcfg = profileConfig(profile);
    const preset = getPreset(profile);
    const base = cached
      ? cached.models
      : [
          ...(preset?.fallbackModels ?? []),
          ...(pcfg?.model ? [String(pcfg.model)] : []),
        ];
    const currentExtra =
      profile === provider.id && currentModelLabel()
        ? [currentModelLabel()]
        : [];
    return [...new Set([...base, ...currentExtra].filter(Boolean))];
  };

  const models = (): WebModel[] => {
    const names = availableProviderNames(config);
    if (
      !names.includes(provider.id) &&
      (profileConfig(provider.id) ||
        options.providerOverride?.id === provider.id)
    ) {
      names.unshift(provider.id);
    } else {
      const idx = names.indexOf(provider.id);
      if (idx > 0) {
        names.splice(idx, 1);
        names.unshift(provider.id);
      }
    }

    const out: WebModel[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      let pcfg = profileConfig(name);
      if (!pcfg && options.providerOverride?.id !== name) {
        const preset = getPreset(name);
        if (!preset) continue;
        pcfg = materializeProviderConfig(preset);
        (config.providers as Record<string, unknown>)[name] = pcfg;
      }
      for (const model of modelsFor(name)) {
        const key = `${name}\u0000${model}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const resolved = webModelFacts(name, model);
        out.push({
          provider: name,
          model,
          label: providerLabel(name),
          contextWindow: resolved.contextWindow,
          reasoning: resolved.reasoning,
          variants: (resolved.variants ?? []).map((variant) => variant.id),
        });
      }
    }
    return out;
  };

  const refreshModels = async (): Promise<WebModel[]> => {
    const names = availableProviderNames(config);
    if (!names.includes(provider.id) && profileConfig(provider.id)) {
      names.unshift(provider.id);
    } else {
      const idx = names.indexOf(provider.id);
      if (idx > 0) {
        names.splice(idx, 1);
        names.unshift(provider.id);
      }
    }
    const batches = await Promise.all(
      names.map(async (name) => {
        let pcfg = profileConfig(name);
        if (!pcfg) {
          const preset = getPreset(name);
          if (!preset) return [] as string[];
          pcfg = materializeProviderConfig(preset);
          (config.providers as Record<string, unknown>)[name] = pcfg;
        }
        const configured = pcfg?.model ? [String(pcfg.model)] : [];
        const live = await listModelsForProvider(config, name, 8000);
        const combined = [...new Set([...configured, ...live])];
        if (live.length > 0) {
          modelCache.set(name, { models: combined, at: Date.now() });
        }
        return combined.map((model) => `${name}\u0000${model}`);
      }),
    );

    const seen = new Set<string>();
    const found: WebModel[] = [];

    if (
      options.providerOverride &&
      !names.includes(options.providerOverride.id)
    ) {
      const overrideId = options.providerOverride.id;
      const overrideModel = currentModelLabel();
      const key = `${overrideId}\u0000${overrideModel}`;
      seen.add(key);
      const resolved = webModelFacts(overrideId, overrideModel);
      found.push({
        provider: overrideId,
        model: overrideModel,
        label: providerLabel(overrideId),
        contextWindow: resolved.contextWindow,
        reasoning: resolved.reasoning,
        variants: (resolved.variants ?? []).map((variant) => variant.id),
      });
    }

    for (const key of batches.flat()) {
      if (seen.has(key)) continue;
      seen.add(key);
      const [prov, model] = key.split("\u0000");
      const resolved = webModelFacts(prov, model);
      found.push({
        provider: prov,
        model,
        label: providerLabel(prov),
        contextWindow: resolved.contextWindow,
        reasoning: resolved.reasoning,
        variants: (resolved.variants ?? []).map((variant) => variant.id),
      });
    }
    return found;
  };

  const switchModel = async (
    providerName: string,
    modelId: string,
  ): Promise<{
    provider: string;
    model: string;
    variant: string;
    models: WebModel[];
  }> => {
    const trimmedProvider = providerName.trim();
    const trimmedModel = modelId.trim();
    if (!trimmedProvider || !trimmedModel) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        "provider and model are required",
      );
    }

    const isOverrideSwitch =
      options.providerOverride !== undefined &&
      trimmedProvider === options.providerOverride.id &&
      !profileConfig(trimmedProvider) &&
      !getPreset(trimmedProvider);

    if (isOverrideSwitch) {
      modelByProvider.set(trimmedProvider, trimmedModel);
      modelOverride = trimmedModel;
      provider = options.providerOverride!;
      currentLiveMetadata = undefined;
      runtime.switchModel(provider, trimmedModel);
      applyCatalogCapabilities();
      await refreshContextWindow();
      applyModelVariantDefault(trimmedProvider, trimmedModel);
      options.session.appendEvent?.({
        type: "model_switched",
        provider: trimmedProvider,
        model: trimmedModel,
        variant: variantId,
      });
      await extensionDispatch("config_change", {
        type: "config_change",
        scope: "model",
        provider: trimmedProvider,
        model: trimmedModel,
      });
      return {
        provider: trimmedProvider,
        model: trimmedModel,
        variant: variantId,
        models: models(),
      };
    }

    const { adapter: nextProvider, pcfg } = buildProviderStrict(
      trimmedProvider,
      trimmedModel,
    );
    pcfg.model = trimmedModel;
    config.defaultProvider = trimmedProvider;
    modelByProvider.set(trimmedProvider, trimmedModel);
    modelOverride = trimmedModel;
    provider = nextProvider;
    currentLiveMetadata = undefined;
    runtime.switchModel(provider, trimmedModel);
    applyCatalogCapabilities();
    try {
      await refreshContextWindow();
    } catch {
      // Live switch succeeded; metadata refresh is best effort.
    }
    applyModelVariantDefault(trimmedProvider, trimmedModel);
    options.session.appendEvent?.({
      type: "model_switched",
      provider: trimmedProvider,
      model: trimmedModel,
      variant: variantId,
    });
    try {
      saveProviderSelection(
        trimmedProvider,
        { ...pcfg, model: trimmedModel },
        {
          defaultProvider: trimmedProvider,
          ephemeral: extensionProviderNames.has(trimmedProvider),
        },
      );
    } catch {
      // A read-only config must not block a live model switch.
    }
    await extensionDispatch("config_change", {
      type: "config_change",
      scope: "model",
      provider: trimmedProvider,
      model: trimmedModel,
    });
    return {
      provider: trimmedProvider,
      model: trimmedModel,
      variant: variantId,
      models: models(),
    };
  };
  switchModelImpl = switchModel;

  const setAgent = async (
    name: string | null,
  ): Promise<{ agent: string | null; agents: WebAgent[] }> => {
    agentReg = currentWorkspaceContext.agents();
    if (name === null || name.trim() === "") {
      runtime.setPersona(undefined);
      return { agent: null, agents: webAgentList(agentReg) };
    }
    const trimmed = name.trim();
    const resolved = resolveConfiguredAgent(agentReg, trimmed);
    if (!resolved.persona) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        resolved.warning ?? `unknown agent: ${trimmed}`,
      );
    }
    runtime.setPersona(resolved.persona);
    return { agent: resolved.persona.name, agents: webAgentList(agentReg) };
  };

  const setWorkspace = (root: string): void => {
    const target = resolveWorkspaceRoot(root);
    workspace = target;
    options.session.workspace = target;
    if (target !== currentWorkspaceContext.root) {
      currentWorkspaceContext = new WorkspaceContext(target);
    }
    agentReg = currentWorkspaceContext.agents();
    runtime.setWorkspace(target);
    runtime.invalidateContextCaches();
    approvals.resetTrust?.();
    registerLspWorkspace(target);
    clearFormatterCache();

    const activePersona = runtime.getPersona();
    if (activePersona) {
      const nextPersona = agentReg.get(activePersona.name);
      if (!nextPersona || nextPersona.mode !== "primary") {
        runtime.setPersona(undefined);
      } else if (nextPersona.path !== activePersona.path) {
        runtime.setPersona(nextPersona);
      }
    }
  };

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    await extensionLoader.notifySessionEnd().catch(() => {});
    backgroundTasks.cancelAll();
    subagentTranscripts.clear();
    runtime.dispose();
  };

  // Resolve initial model capabilities and apply clamped variant.
  applyCatalogCapabilities();
  await refreshContextWindow();
  const initialVariantRequested =
    options.variant ??
    savedSelection.variant ??
    config.modelVariants?.[`${provider.id}/${currentModelLabel()}`] ??
    DEFAULT_VARIANT_ID;
  applyModelVariant(provider.id, currentModelLabel(), initialVariantRequested);

  if (
    !options.session.events.some((event) =>
      ["provider_selected", "model_switched", "variant_selected"].includes(
        event.type,
      ),
    )
  ) {
    options.session.appendEvent?.({
      type: "provider_selected",
      provider: provider.id,
      model: currentModelLabel(),
      variant: variantId,
    });
  }

  await extensionDispatch("session_start", {
    type: "session_start",
    reason: "startup",
  });

  return {
    runtime,
    config,
    warnings,
    get providerName() {
      return provider.id;
    },
    get model() {
      return currentModelLabel();
    },
    get variant() {
      return runtime.getVariant();
    },
    set variant(next: string) {
      applyModelVariant(provider.id, currentModelLabel(), next);
    },
    get mode() {
      return runtime.getMode();
    },
    set mode(next: "plan" | "yolo") {
      currentMode = next;
      runtime.setMode(next);
    },
    get agent() {
      return runtime.getPersona()?.name ?? null;
    },
    approvals,
    questions,
    backgroundTasks,
    subagentTranscripts,
    undoManager,
    extensionLoader,
    disabledTools,
    toolControl,
    currentTools,
    toolsSnapshot,
    models,
    refreshModels,
    switchModel,
    setAgent,
    setWorkspace,
    refreshTools,
    dispose,
  };
}
