import { loadConfig, projectInstructionPatterns } from "../config/load.js";
import { resolveTelemetryConfig } from "../telemetry/config.js";
import {
  createTelemetryClient,
  printTelemetryNoticeOnce,
} from "../telemetry/client.js";
import { TelemetryIdentityStore } from "../telemetry/identity.js";
import { TelemetryQueue } from "../telemetry/queue.js";
import { runTelemetryCommand } from "../telemetry/commands.js";
import { resolveCompactionPolicy } from "../context/compaction-policy.js";
import { DEFAULT_SYSTEM_PROMPT } from "../agent/system-prompt.js";
import {
  defaultAgentDir,
  defaultUserConfigPath,
  defaultUsageLedgerPath,
  userConfigDir,
} from "../config/paths.js";
import {
  saveDisabledTools,
  saveLspEnabled,
  saveMcpDisabled,
  saveModelVariant,
  saveProviderSelection,
  saveTheme,
  saveTreeFilterMode,
} from "../config/write.js";
import { resolveApiKey, saveApiKey } from "../config/credentials.js";
import {
  DefaultSkillRegistry,
  skillCacheSignature,
} from "../skills/registry.js";
import { join, resolve } from "node:path";
import {
  writeFileSync,
  readFileSync,
  existsSync,
  realpathSync,
  readdirSync,
  statSync,
} from "node:fs";
import { execSync, spawn } from "node:child_process";
import {
  createLiveShellConfig,
  shellInvocation,
  terminateProcessTree,
} from "../security/process.js";
import {
  BackgroundTaskManager,
  createTaskStore,
  type BackgroundTask,
} from "../runtime/background-tasks.js";
import { UndoManager, type UndoRecord } from "../runtime/undo.js";
import { subagentViews } from "../runtime/subagent-view.js";
import {
  SubagentTranscriptService,
  type SubagentTranscript,
} from "../runtime/subagent-transcript.js";
import { FrameCoalescer } from "../runtime/frame-coalescer.js";
import { StreamCoalescer } from "./stream-coalescer.js";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { GoalReviewPacket } from "../runtime/goal-review.js";
import { registerLazySubagents } from "../runtime/lazy-subagents.js";
import { isTranscriptFormat, renderTranscript } from "../sessions/export.js";
import {
  appendAttachmentSuffix,
  formatMentionToken,
  MAX_ATTACHMENTS_PER_MESSAGE,
  stripAttachmentSuffix,
  validateAttachmentPath,
} from "../sessions/attachments.js";
import {
  pruneRecallStack,
  recallLastQueued,
  trackQueued,
  type MessageQueueEntry,
  type RecallEntry,
} from "./queued-messages.js";
import { borderKind, isShellDraft, shellTriggerCommand } from "./shell-mode.js";
import { altDAction } from "./editor-delete.js";
import type { PickerItem } from "./picker.js";
import type { PaletteItem } from "./palette.js";
import { openUrl } from "./open-url.js";
import { VERSION } from "../version.js";
import {
  checkForUpdate,
  compareVersions,
  fetchLatestVersion,
  isManagedInstall,
  resolveInstallCommand,
  runInstaller,
  runningEntryPath,
  updateCheckAllowed,
  writeUpdateCache,
} from "./update.js";
import {
  bareCommandName,
  createCommandRegistry,
  discoverPromptTemplates,
  parseCommandInput,
  runLspCommand,
  runToolsCommand,
  shadowedBuiltinTemplates,
  type CommandContext,
} from "./commands.js";
import type { Theme } from "./theme.js";
import { purgeOrphanCheckpoints } from "../runtime/legacy-checkpoint-purge.js";
import type { ApprovalDecision } from "./approval-prompt.js";
import {
  DEFAULT_VARIANT_ID,
  resolveModelCapabilities,
} from "../providers/model-catalog.js";
import {
  clampVariant,
  modelFacts,
  nextVariant,
  rejectVariantChange,
  variantIds,
  variantStatus,
} from "./variant-controls.js";
import { exitHeadless } from "./headless-exit.js";
import { runSessionListRequest } from "./session-list.js";
import type { WebModel } from "../web/protocol.js";
import {
  buildSessionUsageSummary,
  formatSessionUsage,
} from "../usage/session-summary.js";
import {
  fetchProviderUsage,
  hasQuotaEndpoint,
  type ProviderUsageState,
} from "../providers/quota.js";

import { AgentRuntime, sessionSelectionForSession } from "../agent/loop.js";
import { buildBtwPrompt } from "../agent/btw.js";
import { generateBranchSummary } from "../sessions/branch-summary.js";
import {
  applyTreeLabel,
  cloneCurrentSession,
  DoubleEscapeTracker,
  doubleEscapeEligible,
  forkSessionAt,
  hasTreeEntries,
  listForkMessages,
  navigateTreeSelection,
  TreeOperationGuard,
  TREE_COMPACTION_WAIT_MESSAGE,
  type BranchSummaryChoice,
} from "./tree-flows.js";
import { FileUsageLedger } from "../usage/ledger.js";
import { DefaultAgentRegistry } from "../agents/registry.js";
import { resolveConfiguredAgent } from "../agents/selection.js";
import {
  JsonlSession,
  JsonlSessionStore,
  InMemorySession,
  type Session,
} from "../sessions/store.js";
import { SessionLockError } from "../sessions/lock.js";
import { randomUUID } from "node:crypto";
import type {
  ExtensionLoader,
  StagedExtensionSet,
} from "../extensions/loader.js";
import type { ExtensionUICallbacks } from "../extensions/ui.js";
import { buildToolInventory, type ToolInventory } from "../tools/inventory.js";
import { resolveModelTools } from "../extensions/tool-adapter.js";
import { ToolControl } from "../tools/tool-control.js";
import { ToolDisabledState } from "../tools/user-disabled.js";
import { describeScopes } from "../extensions/manifest.js";
import type { AtomEvent } from "../extensions/types.js";
import {
  denyProject,
  isProjectDenied,
  isProjectTrusted,
  trustProject,
  untrustProject,
} from "../extensions/trust.js";
import {
  formatSessionSearch,
  searchSessions,
  sessionTitleFromEvents,
} from "../sessions/search.js";
import {
  providerSwitchNotice,
  sessionSelectionFromEvents,
} from "../sessions/history.js";
import { createMouseCapture, shouldEnableMouse } from "./mouse.js";
import { createAttention } from "./attention.js";
import {
  readTool,
  writeTool,
  editTool,
  createBashTool,
  webfetchTool,
  websearchTool,
  grepTool,
  globTool,
  taskTool,
  goalTool,
  questionTool,
  toolSearchTool,
  lspDiagnosticsTool,
  lspDefinitionTool,
  lspReferencesTool,
  lspSymbolsTool,
  clearFormatterCache,
} from "../tools/index.js";
import type { McpManager } from "../mcp/index.js";
import { createProvider } from "../providers/factory.js";
import { rewritePrompt } from "../prompt-rewrite.js";
import { setHeader } from "../providers/http-headers.js";
import {
  availableProviderNames,
  allProviderPresets,
  getPreset,
  listModelsForProvider,
  materializeProviderConfig,
  presetModelDefaults,
  probeApiKey,
  providerLabel,
  type ProviderPreset,
} from "../providers/catalog.js";
import {
  configuredInstructionUrls,
  fetchInstructionUrls,
} from "../context/instructions.js";
import { ContextManager } from "../context/manager.js";

import type { QuestionContext, QuestionOutcome } from "../runtime/questions.js";

/**
 * Interactive exit path: notify extensions before tearing the host down.
 * Kept separate from the TUI so the ordering is observable with fakes.
 */
export async function closeInteractiveSession(
  loader: Pick<ExtensionLoader, "notifySessionEnd">,
  shutdown: () => Promise<void>,
  exit: (code: number) => void,
): Promise<void> {
  await loader.notifySessionEnd().catch(() => {});
  await shutdown();
  exit(0);
}

export async function run(args: string[]): Promise<void> {
  if (args[0] === "export") {
    const { runExportCommand } = await import("./export-command.js");
    const code = await runExportCommand(args.slice(1));
    if (code !== 0) process.exitCode = code;
    return;
  }
  // Harness subcommand: dispatch before any provider, session store or TUI is
  // created so a fixture test needs no network or user configuration.
  if (args[0] === "extension" && args[1] !== "test") {
    const { runExtensionCommand } = await import("./extension-command.js");
    await runExtensionCommand(args.slice(1));
    return;
  }

  if (args[0] === "extension" && args[1] === "test") {
    const fixture = args[2];
    if (!fixture) {
      process.stderr.write(
        "atom-lite: extension test requires a fixture path\n",
      );
      process.exitCode = 1;
      return;
    }
    let resolved = fixture;
    if (!existsSync(fixture)) {
      const { resolveInstalledFixture } =
        await import("../extensions/installed.js");
      resolved = resolveInstalledFixture(fixture) ?? fixture;
    }
    const { runExtensionTest } = await import("../extensions/harness.js");
    const result = await runExtensionTest(resolved);
    for (const line of result.output) process.stdout.write(`${line}\n`);
    if (!result.passed) process.exitCode = 1;
    return;
  }

  if (
    args[0] === "install" ||
    args[0] === "uninstall" ||
    args[0] === "remove"
  ) {
    const { runExtensionCommand } = await import("./extension-command.js");
    const subcommand = args[0] === "install" ? "install" : "remove";
    await runExtensionCommand([subcommand, ...args.slice(1)]);
    return;
  }

  let providerOverride: string | undefined;
  let modelOverride: string | undefined;
  let jsonMode = false;
  let jsonEventStream = false;
  let printMode = false;
  let noSession = false;
  let thinkingOverride: string | undefined;
  const systemPromptPaths: string[] = [];
  const toolAllowlist = new Set<string>();
  let showVersion = false;
  let sessionOverride: string | undefined;
  let themeOverride: string | undefined;
  let noColor = false;
  let listSessions = false;
  let searchSessionsQuery: string | undefined;
  let serveMode = false;
  let servePort: number | undefined;
  let timeBudgetSec: number | undefined;
  let shareMode = false;
  let showQr = true;
  let noBrowser = false;
  const positional: string[] = [];
  const extensionPaths: string[] = [];
  const oneRunNpmSources: string[] = [];
  const oneRunGitSources: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-e" || a === "--extension") {
      const path = args[++i];
      if (!path) continue;
      const { classifySource } = await import("../extensions/installed.js");
      const kind = classifySource(path, process.cwd());
      if (kind === "npm") oneRunNpmSources.push(path);
      else if (kind === "git") oneRunGitSources.push(path);
      else extensionPaths.push(path);
    } else if (a === "--provider") providerOverride = args[++i];
    else if (a === "--model") modelOverride = args[++i];
    else if (a === "--json") jsonMode = true;
    else if (a === "--mode") {
      const mode = args[++i];
      if (mode === "json") {
        jsonMode = true;
        jsonEventStream = true;
      } else {
        process.stderr.write(`atom-lite: unsupported mode ${mode ?? ""}\n`);
        process.exitCode = 1;
        return;
      }
    } else if (a === "-p") printMode = true;
    else if (a === "--no-session") noSession = true;
    else if (a === "--append-system-prompt") {
      const path = args[++i];
      if (path) systemPromptPaths.push(path);
    } else if (a === "--tools") {
      for (const name of (args[++i] ?? "").split(",")) {
        const trimmed = name.trim();
        if (trimmed) toolAllowlist.add(trimmed);
      }
    } else if (a === "--thinking") thinkingOverride = args[++i];
    else if (a === "--version") showVersion = true;
    else if (a === "--continue") positional.push("__continue__");
    else if (a === "--session") sessionOverride = args[++i];
    else if (a === "--list-sessions") listSessions = true;
    else if (a === "--search-sessions") searchSessionsQuery = args[++i] ?? "";
    else if (a === "--theme") themeOverride = args[++i];
    else if (a === "--no-color") noColor = true;
    else if (a === "--no-tools") positional.push("__notools__");
    else if (a === "--serve") {
      serveMode = true;
      const next = args[i + 1];
      if (next && /^\d+$/.test(next)) {
        servePort = parseInt(next, 10);
        i++;
      }
    } else if (a === "--share") {
      shareMode = true;
      serveMode = true;
    } else if (a === "--no-qr") {
      showQr = false;
    } else if (a === "--no-browser") {
      noBrowser = true;
    } else if (a === "--time-budget") {
      const value = Number(args[++i]);
      if (Number.isFinite(value) && value > 0)
        timeBudgetSec = Math.floor(value);
    } else if (a === "--help") {
      process.stdout.write(
        "atom-lite [task] [--provider NAME] [--model MODEL] [--continue] [--session ID] [--list-sessions] [--search-sessions QUERY] [--no-tools] [--no-session] [--json] [--mode json] [-p] [--thinking LEVEL] [--tools NAMES] [--append-system-prompt FILE] [--time-budget SECONDS] [--theme NAME] [--no-color] [-e PATH|SOURCE] [--serve [PORT]] [--share] [--no-qr] [--no-browser] [--version] [--help]\n" +
          "atom-lite install <source> [flags]   install an extension (npm:, git:, owner/repo, path)\n" +
          "atom-lite remove|uninstall <id|source>  remove an installed extension\n" +
          "atom-lite extension <install|link|new|remove|uninstall|list|update|enable|disable|doctor|test> [source|id] [flags]\n" +
          "atom-lite extension test <path>  run an extension fixture without a provider\n" +
          "atom-lite export [session-id] [--format md|json|html] [--out path] [--force] [--no-redact]\n",
      );
      return;
    } else if (a.startsWith("--")) {
      process.stderr.write(`atom-lite: ignoring unknown option ${a}\n`);
    } else {
      positional.push(a);
    }
  }

  if (showVersion) {
    const { VERSION } = await import("../version.js");
    process.stdout.write(VERSION + "\n");
    return;
  }

  if (listSessions || searchSessionsQuery !== undefined) {
    runSessionListRequest({ list: listSessions, query: searchSessionsQuery });
    return;
  }

  try {
    const remoteCatalog = await import("../providers/remote-catalog.js");
    remoteCatalog.ensureRemoteCatalogLoaded();
    remoteCatalog.startRemoteCatalogRefresh();
  } catch {
    // Offline or broken cache: provider lookups fall back to bundled data.
  }

  const configWarnings: string[] = [];
  let config = loadConfig({
    onWarning: (message) => configWarnings.push(message),
  });
  config.shell = createLiveShellConfig(
    config.shell,
    () => {
      const paths = [
        defaultUserConfigPath(),
        join(process.cwd(), ".atom-lite", "config.json"),
      ];
      return paths
        .map((path) => {
          try {
            const stat = statSync(path);
            return `${stat.mtimeMs}:${stat.size}`;
          } catch {
            return "-";
          }
        })
        .join("|");
    },
    () => loadConfig({ onWarning: () => {} }).shell,
  );
  if (noSession) config.sessions.enabled = false;
  const disabledTools = new ToolDisabledState(
    config.runtime.disabledTools ?? [],
  );
  const persistDisabledTools = config.runtime.disabledTools !== undefined;
  if (
    thinkingOverride &&
    !["minimal", "low", "medium", "high", "xhigh", "max"].includes(
      thinkingOverride,
    )
  ) {
    process.stderr.write(
      `atom-lite: invalid thinking level ${thinkingOverride}\n`,
    );
    process.exitCode = 1;
    return;
  }
  let appendedSystemPrompt = "";
  for (const path of systemPromptPaths) {
    if (!existsSync(path) || !statSync(path).isFile()) {
      process.stderr.write(
        `atom-lite: system prompt file not found: ${path}\n`,
      );
      process.exitCode = 1;
      return;
    }
    appendedSystemPrompt += `${readFileSync(path, "utf8").trim()}\n\n`;
  }
  const baseSystemPrompt = appendedSystemPrompt
    ? `${DEFAULT_SYSTEM_PROMPT}\n\n${appendedSystemPrompt.trim()}`
    : DEFAULT_SYSTEM_PROMPT;
  const lspApi = await import("../lsp/index.js");
  lspApi.initLsp(config, process.cwd());
  // Exit handlers cannot await: kill spawned language servers synchronously
  // so none outlives the CLI.
  process.on("exit", () => lspApi.killLsp());
  // Modes that own a long-running loop (serve) install a hook so shutdown
  // waits for their final events before the process exits.
  let shutdownHook: (() => Promise<void>) | undefined;
  const signalShutdown = () => {
    void lspApi
      .shutdownLsp()
      .finally(() => Promise.resolve(shutdownHook?.()))
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", signalShutdown);
  process.on("SIGTERM", signalShutdown);
  const initialProfile = providerOverride ?? config.defaultProvider;
  if (!(config.providers as Record<string, unknown>)[initialProfile]) {
    const preset = getPreset(initialProfile);
    if (preset) {
      (config.providers as Record<string, unknown>)[initialProfile] =
        materializeProviderConfig(preset);
    }
  }
  let provider = createProvider(config, providerOverride, modelOverride);
  const modelByProvider = new Map<string, string>();
  let variantId = DEFAULT_VARIANT_ID;
  let currentModelCapabilities: import("../types.js").ModelInfo | undefined;
  let currentLiveMetadata: unknown;
  let currentMode: "plan" | "yolo" = config.runtime.mode;
  let currentBashOnly = config.runtime.bashOnly;
  let tuiReady = false;
  const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
  const modelCache = new Map<string, { models: string[]; at: number }>();
  if (modelOverride) modelByProvider.set(provider.id, modelOverride);
  const startupModelByProvider = new Map(modelByProvider);
  if (!startupModelByProvider.has(provider.id)) {
    startupModelByProvider.set(provider.id, provider.model ?? "default");
  }
  const useTools = !positional.includes("__notools__");
  const discoveryEnabled = config.runtime.toolSearch.enabled !== false;
  const defer = <T extends { exposure?: string }>(tool: T) =>
    toolAllowlist.size === 0 && discoveryEnabled
      ? { ...tool, exposure: "deferred" as const }
      : tool;
  const baseBuiltInTools = useTools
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
  const lspTools = useTools
    ? [lspDiagnosticsTool, lspDefinitionTool, lspReferencesTool, lspSymbolsTool]
    : [];
  const currentBuiltInTools = () =>
    lspApi.lspEnabled() ? [...baseBuiltInTools, ...lspTools] : baseBuiltInTools;

  const interactive = process.stdin.isTTY === true && !jsonMode && !printMode;
  if (!interactive) {
    for (const message of configWarnings)
      process.stderr.write(`atom-lite: ${message}\n`);
  }
  let refreshConfigWarning: (() => void) | undefined;
  const reportInstructionWarning = (message: string): void => {
    if (interactive) {
      configWarnings.push(message);
      refreshConfigWarning?.();
    } else {
      process.stderr.write(`atom-lite: ${message}\n`);
    }
  };

  // one-shot task from positional or stdin
  let stdinTask = "";
  if (
    !process.stdin.isTTY &&
    positional.filter((p) => !p.startsWith("__")).length === 0
  ) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    stdinTask = Buffer.concat(chunks).toString("utf8").trim();
  }
  const taskArgs = positional.filter((p) => !p.startsWith("__"));
  const oneShot = (taskArgs.join(" ").trim() || stdinTask).trim();

  const store = new JsonlSessionStore();
  const sessionsEnabled = config.sessions.enabled !== false;
  let session: Session;
  if (!sessionsEnabled) {
    if (sessionOverride || positional.includes("__continue__")) {
      process.stderr.write(
        "atom-lite: sessions are disabled in config; starting an ephemeral session\n",
      );
    }
    session = new InMemorySession(randomUUID(), process.cwd(), provider.id);
  } else {
    if (config.sessions.retentionDays) {
      store.pruneOldSessions(config.sessions.retentionDays);
    }
    try {
      session = sessionOverride
        ? (store.resume(sessionOverride) ??
          store.create(process.cwd(), provider.id))
        : positional.includes("__continue__")
          ? (store.resumeLatest(process.cwd()) ??
            store.create(process.cwd(), provider.id))
          : store.create(process.cwd(), provider.id);
    } catch (err) {
      if (err instanceof SessionLockError) {
        process.stderr.write(`atom-lite: ${err.message}\n`);
        process.exitCode = 1;
        return;
      }
      throw err;
    }
  }

  if (session.workspace !== process.cwd()) {
    try {
      process.chdir(session.workspace);
    } catch {
      process.stderr.write(
        `atom-lite: could not enter session directory ${session.workspace}\n`,
      );
    }
  }

  let agentReg = new DefaultAgentRegistry(process.cwd(), {
    projectTrusted: isProjectTrusted(process.cwd()),
  });
  const configuredAgent = resolveConfiguredAgent(
    agentReg,
    config.runtime.agent,
  );
  if (configuredAgent.warning && !interactive) {
    process.stderr.write(`atom-lite: ${configuredAgent.warning}\n`);
  }

  // Automatic checkpoints were removed (ADR 0018); sweep up orphaned capture
  // directories left by terminated workers. Cheap readdir; runs every start
  // so the huge leftovers from the checkpoint era get collected.
  try {
    purgeOrphanCheckpoints();
  } catch {
    // best effort; never block startup on legacy cleanup
  }

  const mcpServers = (config.mcpServers ?? {}) as Record<string, unknown>;
  let mcpApi: typeof import("../mcp/index.js") | undefined;
  type McpManagerLike = Pick<
    McpManager,
    | "status"
    | "serverNames"
    | "syncTools"
    | "setEnabled"
    | "reconnect"
    | "close"
    | "authenticate"
    | "logout"
    | "prompts"
    | "invokePromptCommand"
  > & { onToolsChanged?: McpManager["onToolsChanged"] };
  let mcpManager: McpManagerLike;
  if (Object.keys(mcpServers).length > 0) {
    mcpApi = await import("../mcp/index.js");
    mcpManager = new mcpApi.McpManager({
      servers: mcpServers as any,
      workspace: () => process.cwd(),
      onEvent: (event) => {
        try {
          (session as any)?.appendEvent?.(event);
        } catch {
          // Observability must not break the session.
        }
      },
    });
    void mcpManager.syncTools().catch(() => {});
  } else {
    mcpManager = {
      onToolsChanged: undefined,
      status: () => [],
      serverNames: () => [],
      syncTools: async () => [],
      setEnabled: async (name: string) => {
        throw new Error(`Unknown MCP server: ${name}`);
      },
      reconnect: async (name?: string) => {
        if (name !== undefined) throw new Error(`Unknown MCP server: ${name}`);
        return [];
      },
      authenticate: async (name: string) => {
        throw new Error(`Unknown MCP server: ${name}`);
      },
      logout: async (name: string) => {
        throw new Error(`Unknown MCP server: ${name}`);
      },
      prompts: () => [],
      invokePromptCommand: async (server: string) => {
        throw new Error(`Unknown MCP server: ${server}`);
      },
      close: async () => {},
    };
  }
  const formatMcpStatus = (statuses: ReturnType<McpManager["status"]>) =>
    mcpApi ? mcpApi.formatMcpStatus(statuses) : "MCP servers: none configured";
  const formatMcpDoctor = (statuses: ReturnType<McpManager["status"]>) =>
    mcpApi
      ? mcpApi.formatMcpDoctor(statuses)
      : ["  mcp:", "    none configured"];

  const extensionUICallbacks: ExtensionUICallbacks = {};
  const extensionProviderNames = new Set<string>();
  function resolveExtensionApiKey(value: unknown): string | undefined {
    if (typeof value !== "string" || !value) return undefined;
    if (value.startsWith("!")) {
      try {
        const { execFileSync } = require("node:child_process");
        const parts = value.slice(1).trim().split(/\s+/);
        return execFileSync(parts[0], parts.slice(1), {
          encoding: "utf8",
        }).trim();
      } catch {
        return undefined;
      }
    }
    if (value.startsWith("$")) return process.env[value.slice(1)] ?? value;
    if (value.startsWith("${") && value.endsWith("}"))
      return process.env[value.slice(2, -1)] ?? value;
    return value;
  }
  /** Current turn's signal, read by `pi.exec` so turn abort cancels children. */
  let activeExtensionSignal: AbortSignal | undefined;
  const strictCliSources =
    extensionPaths.length + oneRunNpmSources.length + oneRunGitSources.length >
    0;
  const buildExtensionLoader = async (): Promise<ExtensionLoader> => {
    const [
      { ExtensionLoader: RealExtensionLoader },
      { createDefaultExtensionUI },
    ] = await Promise.all([
      import("../extensions/loader.js"),
      import("../extensions/ui.js"),
    ]);
    return new RealExtensionLoader({
      cliPaths: extensionPaths,
      oneRunNpmSources,
      oneRunGitSources,
      strictCliSources,
      cwd: process.cwd(),
      agentDir: defaultAgentDir(),
      userDir: join(userConfigDir(), "extensions"),
      projectDir: process.cwd(),
      hasUI: interactive,
      session,
      uiFactory: (registries, ctx) =>
        createDefaultExtensionUI(registries, ctx, extensionUICallbacks),
      onLifecycleEvent: (event) => {
        if (event.type !== "extension_error") return;
        const where = event.method ? ` ${event.method}` : "";
        process.stderr.write(
          `atom-lite: extension ${event.extensionId}${where}: ${event.error ?? "error"}\n`,
        );
      },
      host: {
        signal: () => activeExtensionSignal,
        onToolOutput: (stream, text) => {
          try {
            (session as any)?.appendEvent?.({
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
        // The bridged provider lives only in memory. Drop it from every host
        // selection source in the same call as the API unregister.
        delete (config.providers as Record<string, unknown>)[name];
        modelCache.delete(name);
        extensionProviderNames.delete(name);
        if (provider.id === name) {
          const fallback = availableProviderNames(config).find(
            (candidate) => candidate !== name,
          );
          if (fallback) {
            void switchToModel(
              fallback,
              String(profileConfig(fallback)?.model ?? "default"),
            );
          }
        }
      },
    });
  };
  let realExtensionLoader: ExtensionLoader | undefined;
  const hasExtensionCandidates = ((): boolean => {
    if (strictCliSources) return true;
    if (Object.keys(config.extensions?.installed ?? {}).length > 0) return true;
    const dirs = [
      join(process.cwd(), ".pi", "extensions"),
      join(defaultAgentDir(), "extensions"),
      join(userConfigDir(), "extensions"),
      join(process.cwd(), ".atom-lite", "extensions"),
    ];
    if (
      dirs.some((dir) => {
        try {
          return existsSync(dir) && readdirSync(dir).length > 0;
        } catch {
          return true;
        }
      })
    )
      return true;
    return (
      existsSync(join(defaultAgentDir(), "settings.json")) ||
      existsSync(join(process.cwd(), ".pi", "settings.json"))
    );
  })();
  type ExtensionLoaderLike = Pick<
    ExtensionLoader,
    | "discover"
    | "loadAll"
    | "reportTopLevelError"
    | "loadedExtensions"
    | "list"
    | "processedCount"
    | "dispatchEvent"
    | "hasEventHandler"
    | "notifySessionEnd"
    | "runBounded"
    | "report"
    | "doctor"
    | "doctorJson"
    | "diagnostics"
    | "stageExtensions"
    | "commitStaged"
  >;
  let extensionLoader: ExtensionLoaderLike;
  if (hasExtensionCandidates) {
    realExtensionLoader = await buildExtensionLoader();
    extensionLoader = realExtensionLoader;
  } else {
    const topLevelErrors: { method: string; message: string; stack: string }[] =
      [];
    extensionLoader = {
      discover: () => realExtensionLoader?.discover() ?? [],
      loadAll: async () => (await realExtensionLoader?.loadAll()) ?? [],
      reportTopLevelError: (error: unknown, method: string) => {
        if (realExtensionLoader) {
          realExtensionLoader.reportTopLevelError(error, method);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        const stack =
          error instanceof Error ? (error.stack ?? message) : message;
        topLevelErrors.push({ method, message, stack });
        process.stderr.write(
          `atom-lite: extension ${method} failed: ${message}\n`,
        );
      },
      loadedExtensions: () => realExtensionLoader?.loadedExtensions() ?? [],
      list: () => realExtensionLoader?.list() ?? [],
      processedCount: () => realExtensionLoader?.processedCount() ?? 0,
      dispatchEvent: async (event: AtomEvent, payload?: unknown) =>
        realExtensionLoader?.dispatchEvent(event, payload) ?? [],
      hasEventHandler: (event: AtomEvent) =>
        realExtensionLoader?.hasEventHandler(event) ?? false,
      notifySessionEnd: async () => {
        await realExtensionLoader?.notifySessionEnd();
      },
      runBounded: async <T>(
        meta: Parameters<ExtensionLoader["runBounded"]>[0],
        fn: () => T | Promise<T>,
        options?: Parameters<ExtensionLoader["runBounded"]>[2],
      ): Promise<T | undefined> =>
        realExtensionLoader
          ? realExtensionLoader.runBounded(meta, fn, options)
          : undefined,
      report: () => realExtensionLoader?.report() ?? [],
      doctor: () => {
        if (realExtensionLoader) return realExtensionLoader.doctor();
        const base = "No extensions discovered.";
        if (topLevelErrors.length === 0) return base;
        const errorLines = topLevelErrors.map(
          ({ method, message, stack }) =>
            `error\tapp\t${method}\treject\t${message}\t${stack.split("\n")[0]}`,
        );
        return `${base}\nboundary errors:\n${errorLines.join("\n")}`;
      },
      doctorJson: () =>
        realExtensionLoader ? realExtensionLoader.doctorJson() : "[]",
      diagnostics: () => realExtensionLoader?.diagnostics() ?? [],
      stageExtensions: async () => {
        realExtensionLoader ??= await buildExtensionLoader();
        return realExtensionLoader.stageExtensions();
      },
      commitStaged: async (staged: StagedExtensionSet) => {
        await realExtensionLoader?.commitStaged(staged);
      },
    };
  }
  const pendingTrust = extensionLoader
    .discover()
    .filter(
      (entry) =>
        entry.source === "project" &&
        !entry.trusted &&
        entry.skipReason === "project is not trusted",
    );
  if (!interactive && pendingTrust.length > 0) {
    process.stderr.write(
      `atom-lite: skipping ${pendingTrust.length} untrusted project extension(s); run interactively to review\n`,
    );
  }
  const untrustedAgents = agentReg.untrusted();
  if (!interactive && untrustedAgents.length > 0) {
    process.stderr.write(
      `atom-lite: skipping ${untrustedAgents.length} untrusted project agent(s); run interactively to review\n`,
    );
  }
  try {
    await extensionLoader.loadAll();
  } catch (error) {
    if (strictCliSources) throw error;
    // A top-level load failure is not an extension-scoped error; record it so
    // it still appears in doctor and tell the user on stderr.
    extensionLoader.reportTopLevelError(error, "loadAll");
  }
  // Remove any previously bridged extension providers before re-bridging.
  for (const name of extensionProviderNames) {
    delete (config.providers as Record<string, unknown>)[name];
  }
  extensionProviderNames.clear();

  // Bridge Pi-style extension providers into Atom-lite's config so they
  // appear in /provider, /model, and the command palette.
  for (const loaded of extensionLoader.loadedExtensions()) {
    for (const [name, provider] of loaded.registries?.providers ?? new Map()) {
      const cfg = (provider as any)?.config ?? {};
      const firstModel =
        Array.isArray(cfg.models) && cfg.models.length > 0
          ? (cfg.models[0].id ?? cfg.models[0].name ?? "default")
          : "default";
      const apiKey = resolveExtensionApiKey(cfg.apiKey);
      const headers = {
        ...(cfg.headers as Record<string, string> | undefined),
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
        contextWindow: cfg.models?.[0]?.contextWindow,
      };
      extensionProviderNames.add(name);
    }
  }

  // Resolve the model-visible tool set and the full tool inventory from the
  // same inputs at every refresh point. No cached snapshot: a runtime mutation
  // or reload must be visible on the next turn, and --no-tools must suppress
  // every tool source.
  const currentMcpTools = (includeMcp: boolean) =>
    // createMcpTools requires the concrete class (private fields), which
    // the no-servers stub cannot be; the stub path never reaches it
    // because mcpApi is undefined then.
    includeMcp && mcpApi
      ? [
          ...mcpApi.createMcpTools(mcpManager as unknown as McpManager),
          ...mcpApi.createMcpResourceTools(mcpManager as unknown as McpManager),
        ]
      : [];
  const currentTools = (includeMcp: boolean) =>
    resolveModelTools({
      builtInTools: currentBuiltInTools(),
      mcpTools: currentMcpTools(includeMcp),
      loader: extensionLoader,
      useTools,
      allowlist: toolAllowlist,
      disabledTools: disabledTools.snapshot(),
      isToolAvailable: (name: string) =>
        name !== "question" || questions !== undefined,
    });
  const currentToolInventory = (): ToolInventory =>
    buildToolInventory({
      builtInTools: currentBuiltInTools(),
      extensionLoader,
      mcpTools: currentMcpTools(true),
      mcpServers: mcpManager.status(),
      allowlist: toolAllowlist,
      useTools,
      disabledTools: disabledTools.snapshot(),
      codeModeEnabled: config.runtime.codeMode.enabled !== false,
      bashOnly: currentBashOnly,
      isToolAvailable: (name: string) =>
        name !== "question" || questions !== undefined,
    });
  // The loader owns handler dispatch; the CLI delegates so every host event
  // goes through the same awaited, error-contained seam.
  const writeStreamRecord = (record: unknown): void => {
    process.stdout.write(`${JSON.stringify(record)}\n`);
  };
  const emitJsonResult = (result: unknown, sessionId: string): void => {
    writeStreamRecord(
      jsonEventStream
        ? { type: "result", result, sessionId }
        : { result, sessionId },
    );
  };
  const extensionDispatch = Object.assign(
    (event: AtomEvent, payload: unknown) => {
      const message =
        typeof payload === "object" && payload !== null
          ? (payload as { message?: unknown }).message
          : undefined;
      if (jsonEventStream && event === "message_end" && message) {
        writeStreamRecord({ type: "message_end", message });
      }
      return extensionLoader.dispatchEvent(event, payload);
    },
    {
      hasHandler: (event: AtomEvent) => extensionLoader.hasEventHandler(event),
    },
  );

  /**
   * Persist a model switch with the ephemeral flag for bridged providers and
   * announce it. Shared by the web switch and /model so neither can forget the
   * flag or the config_change dispatch.
   */
  async function commitModelSelection(
    profile: string,
    model: string,
    reportPersistError: (message: string) => void,
  ): Promise<void> {
    try {
      saveProviderSelection(
        profile,
        { model },
        {
          defaultProvider: profile,
          ephemeral: extensionProviderNames.has(profile),
        },
      );
    } catch (err) {
      reportPersistError(err instanceof Error ? err.message : String(err));
    }
    await extensionDispatch("config_change", {
      type: "config_change",
      scope: "model",
      provider: profile,
      model,
    });
  }

  const usageLedger = config.usage.ledgerEnabled
    ? new FileUsageLedger(
        config.usage.ledgerPath ?? defaultUsageLedgerPath(),
        config.usage.prices,
      )
    : undefined;

  const providerProfile =
    (config.providers as Record<string, any>)[initialProfile] ?? {};
  const selectedModel = modelOverride ?? provider.model ?? "default";
  const compactionStrategy = resolveCompactionPolicy(
    {
      global: config.context.compactionStrategy,
      provider: providerProfile.compactionStrategy,
      models: providerProfile.models,
    },
    selectedModel,
    typeof (provider as any).compact === "function",
  );

  // Declared before the MCP wiring below so refresh callbacks can no-op
  // safely until the component exists and its first snapshot is built.
  let startupSummary: InstanceType<typeof StartupSummary> | undefined;
  let startupSummaryReady = false;

  const configuredUrls = configuredInstructionUrls(config.instructions);
  const instructionUrlContent = await fetchInstructionUrls(
    configuredUrls,
    undefined,
    undefined,
    reportInstructionWarning,
    config.context.maxProjectInstructionBytes,
  );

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
    model: modelOverride ?? provider.model ?? "default",
    userInstructionsPath: undefined,
    instructions: config.instructions,
    projectInstructions: projectInstructionPatterns(config),
    instructionUrlContent,
    onInstructionWarning: reportInstructionWarning,
    usageLedger,
  });

  let sessionTrusted = false;

  const approvals: import("../runtime/approvals.js").ApprovalContext = {
    mode: "ask",
    // Installed below once the interactive UI helpers exist.
    handler: undefined,
    isTrusted: () => sessionTrusted,
    trustSession: () => {
      sessionTrusted = true;
    },
    resetTrust: () => {
      sessionTrusted = false;
    },
    nonInteractive: !interactive,
  };

  const questions: QuestionContext = {
    // Installed below once the TUI exists.
    handler: undefined,
    nonInteractive: !interactive,
  };

  const backgroundTasks = new BackgroundTaskManager({
    shell: config.shell,
    maxConcurrent: config.subagents.maxConcurrent,
    jobTimeoutMs: config.subagents.timeoutMs,
  });
  const subagentTranscripts = new SubagentTranscriptService({
    statusOf: (id) => backgroundTasks.get(id)?.status,
    sessionStore: store,
  });
  const undoManager = new UndoManager();

  // Surface determines only the reported label; consent resolution is
  // identical everywhere. Session start happens before any turn can run.
  const telemetryStartedAt = Date.now();
  const telemetryConfig = resolveTelemetryConfig(config.telemetry);
  const telemetryIdentity = new TelemetryIdentityStore();
  const telemetryQueue = new TelemetryQueue();
  const telemetry = createTelemetryClient({
    config: telemetryConfig,
    identity: telemetryIdentity,
    queue: telemetryQueue,
    surface: servePort !== undefined ? "web" : interactive ? "cli" : "headless",
  });
  if (telemetryConfig.enabled) {
    printTelemetryNoticeOnce(telemetryIdentity, (text) =>
      process.stderr.write(text),
    );
  }
  telemetry.sessionStart({ resumed: sessionOverride !== undefined });
  // One idempotent exit path: every shutdown site (headless finally, serve
  // hook, TUI exit, SIGTERM) funnels here so session_end is emitted once.
  let telemetryEnded = false;
  const endTelemetry = async (
    endReason: "exit" | "abort" | "error" = "exit",
  ): Promise<void> => {
    if (telemetryEnded) return;
    telemetryEnded = true;
    telemetry.sessionEnd({
      durationMs: Date.now() - telemetryStartedAt,
      endReason,
    });
    await telemetry.shutdown().catch(() => {});
  };

  // Built per call so reviewer runs follow later model/provider switches.
  const goalReviewer = async (
    packet: GoalReviewPacket,
    signal: AbortSignal,
  ) => {
    const { createGoalReviewerSpawner } =
      await import("../runtime/goal-reviewer.js");
    return createGoalReviewerSpawner({
      provider,
      model: modelOverride ?? provider.model,
      workspace: session.workspace,
      tools: currentTools(false),
      getDisabledTools: () => disabledTools.list(),
      persona: agentReg.get("reviewer"),
      backgroundTasks,
      web: config.web,
      shell: config.shell,
      formatter: config.formatter,
      supportsVision: currentModelCapabilities?.supportsVision,
      limits: {
        maxParallelToolCalls: config.runtime.maxParallelToolCalls,
        maxToolOutputBytes: config.runtime.maxToolOutputBytes,
        maxBashTimeMs: config.runtime.maxBashTimeMs,
      },
    })(packet, signal);
  };

  // --tools is a model-visible allowlist: the synthetic Code Mode tool is
  // only added when named, so `--tools tool_search` declares just tool_search.
  const runtimeCodeMode =
    toolAllowlist.size > 0 && !toolAllowlist.has("execute")
      ? { ...config.runtime.codeMode, enabled: false }
      : config.runtime.codeMode;
  const runtime = new AgentRuntime({
    provider,
    model: modelOverride ?? provider.model,
    workspace: session.workspace,
    backgroundTasks,
    telemetry,
    tools: currentTools(false),
    streamToolDiffs: interactive && !serveMode,
    disabledTools: disabledTools.list(),
    approvals,
    questions,
    persona: configuredAgent.persona,
    goalReviewer,
    mode: config.runtime.mode,
    bashOnly: config.runtime.bashOnly,
    web: config.web,
    shell: config.shell,
    formatter: config.formatter,
    maxTokensPerSession: config.runtime.maxTokensPerSession,
    maxTokensPerTurn: config.runtime.maxTokensPerTurn,
    timeBudgetSec: timeBudgetSec ?? null,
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
    onEvent: (event: unknown) => {
      if (jsonEventStream && typeof event === "object" && event !== null) {
        const type = (event as { type?: unknown }).type;
        // Tool records make headless runs auditable: with --no-session they are
        // the only copy of what each call did.
        if (
          type === "usage" ||
          type === "tool_call" ||
          type === "tool_result"
        ) {
          writeStreamRecord(event);
        }
      }
    },
    bashConcurrency: config.runtime.bashConcurrency,
    limits: {
      maxParallelToolCalls: config.runtime.maxParallelToolCalls,
      maxToolOutputBytes: config.runtime.maxToolOutputBytes,
      maxBashTimeMs: config.runtime.maxBashTimeMs,
    },
  });
  if (thinkingOverride) {
    variantId = thinkingOverride === "off" ? "none" : thinkingOverride;
    runtime.setVariant(variantId);
  }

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

  const setToolEnabledFromUi = (name: string, enabled: boolean): string => {
    const result = toolControl.setEnabled(name, enabled);
    return result.ok ? result.message : result.error;
  };

  const toggleToolFromUi = (name: string): string => {
    const result = toolControl.toggle(name);
    return result.ok ? result.message : result.error;
  };

  const resetToolsFromUi = (): string => {
    const result = toolControl.reset();
    return result.ok ? result.message : result.error;
  };

  const setLspEnabledFromUi = async (enabled: boolean): Promise<string> => {
    try {
      saveLspEnabled(enabled);
    } catch (error) {
      return `failed to save LSP setting: ${
        error instanceof Error ? error.message : String(error)
      }`;
    }
    await lspApi.setLspEnabled(enabled);
    config.lsp.enabled = enabled;
    runtime.setTools(currentTools(true));
    return `LSP: ${enabled ? "on" : "off"} — applies next turn`;
  };

  const toolsSnapshot = () => {
    const inventory = currentToolInventory();
    return {
      entries: inventory.entries,
      disabledCount: inventory.entries.filter((entry) => entry.state === "off")
        .length,
      noTools: inventory.noTools,
    };
  };

  const lazySubagents = registerLazySubagents(backgroundTasks, {
    backgroundTasks,
    sessionStore: store,
    usageLedger,
    telemetry,
    transcript: subagentTranscripts,
  });

  backgroundTasks.registerProducer("image", async (params, registerCancel) => {
    const command = String(params.command ?? "");
    if (!command) throw new Error("image job needs params.command");
    await new Promise<void>((resolve, reject) => {
      const { shell, args, options } = shellInvocation(command, config.shell);
      const child = spawn(shell, args, {
        cwd: process.cwd(),
        env: process.env,
        ...options,
      });
      registerCancel(() => child.kill("SIGTERM"));
      let stderr = "";
      child.stderr?.on("data", (c: Buffer) => {
        // Keep only the tail: a chatty failing command must not grow
        // this string without bound for the life of the job.
        stderr = (stderr + c.toString()).slice(-8192);
      });
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolve() : reject(new Error(stderr || `exit ${code}`)),
      );
    });
    return String(params.path ?? "image generated");
  });

  const taskStore = (s: { id: string; workspace: string } = session) =>
    createTaskStore(`${s.workspace}\u0000${s.id}`);
  const syncBackgroundTasksFor = (s: { id: string; workspace: string }) => {
    backgroundTasks.switchStore(taskStore(s));
    subagentTranscripts.clear();
  };
  const syncBackgroundTasks = () => syncBackgroundTasksFor(session);
  backgroundTasks.setStore(taskStore());
  for (const lost of await lazySubagents.reconcileWorktrees(process.cwd())) {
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

  mcpManager.onToolsChanged = () => {
    runtime.setTools(currentTools(true));
    refreshStartupSummary();
    try {
      refreshCommandRegistry(true);
    } catch {
      // The interactive registry may not exist yet on the headless path.
    }
  };

  await extensionDispatch("session_start", {
    type: "session_start",
    reason: "startup",
  });

  if (serveMode) {
    // Web surface: the same runtime, tools, session, and approvals, driven
    // from a browser instead of the terminal.
    if (oneShot) {
      process.stderr.write(
        "atom-lite: a task argument is ignored in --serve mode; type it in the browser\n",
      );
    }
    // Await the probe (bounded by the provider's model-list timeout) so the
    // hello snapshot and runtime window agree from the first paint.
    await refreshContextWindow();
    runtime.setVariants(currentModelCapabilities?.variants ?? []);
    await prepareSessionSelection();
    // Picker values encode provider and model in one string; keep that split
    // in one place so the initial list and the live refresh read it alike.
    const parseModelKey = (
      key: string,
    ): { provider: string; model: string } => {
      const [provider, model] = key.split("\u0000");
      return { provider, model };
    };
    const webModelFacts = (profile: string, model: string) => {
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
    const webModels = () =>
      buildModelItems().map((item) => {
        const { provider, model } = parseModelKey(item.value);
        const resolved = webModelFacts(provider, model);
        return {
          provider,
          model,
          label: item.description ?? providerLabel(provider),
          contextWindow: resolved.contextWindow,
          reasoning: resolved.reasoning,
          variants: (resolved.variants ?? []).map((variant) => variant.id),
        };
      });
    const webSwitchModel = async (profile: string, model: string) => {
      if (!applyProviderModelLive(profile, model)) {
        return { error: `unknown provider: ${profile}` };
      }
      try {
        await refreshContextWindow();
      } catch (err) {
        // The live switch already succeeded; metadata refresh is best effort.
        process.stderr.write(
          `atom-lite: could not refresh model metadata: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      applyModelVariantDefault(profile, model);
      await commitModelSelection(profile, model, (message) => {
        // A read-only config must not block the live switch.
        process.stderr.write(
          `atom-lite: could not persist model choice: ${message}\n`,
        );
      });
      return {
        provider: profile,
        model,
        models: webModels(),
        variant: variantId,
      };
    };
    const webProviders = () =>
      allProviderPresets().map((preset) => {
        const key = preset.requiresKey
          ? resolveApiKey(preset.id, { apiKeyEnv: preset.keyEnv })
          : null;
        return {
          id: preset.id,
          label: preset.label,
          description: preset.description,
          configured: Boolean(profileConfig(preset.id)),
          requiresKey: preset.requiresKey,
          keyEnv: preset.keyEnv,
          keyUrl: preset.keyUrl,
          local: Boolean(preset.local),
          hasKey: Boolean(key),
        };
      });
    const webConnectProvider = async (
      id: string,
      apiKey: string | undefined,
    ) => {
      const preset = getPreset(id);
      if (!preset) return { error: `unknown provider: ${id}` };
      const key =
        apiKey?.trim() ||
        (preset.requiresKey
          ? resolveApiKey(preset.id, { apiKeyEnv: preset.keyEnv })
          : null);
      if (preset.requiresKey && !key) {
        return { error: `enter an API key for ${preset.label}` };
      }
      let discovered: string[] | undefined;
      if (preset.requiresKey && key) {
        const probe = await probeApiKey(preset, key);
        if (probe.invalid) {
          return { error: `${preset.label} rejected that API key` };
        }
        saveApiKey(preset.id, key);
        discovered = probe.models;
      }
      try {
        const chosen = await activateProviderCore(preset, discovered);
        if (!chosen) return { error: `could not activate ${preset.label}` };
        return {
          provider: preset.id,
          model: chosen,
          models: webModels(),
          variant: variantId,
        };
      } catch (err) {
        return {
          error: `could not activate ${preset.label}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    };
    const lanAddress = shareMode
      ? (await import("../web/lan.js")).findLanAddress()
      : undefined;
    if (shareMode && !lanAddress) {
      process.stderr.write("atom-lite: no LAN IPv4 address found\n");
      process.exitCode = 1;
      return;
    }
    const webAgentList = (registry: DefaultAgentRegistry) =>
      registry.primary().map((agent) => ({
        name: agent.name,
        description: agent.description,
        source: agent.source,
      }));
    const webAgents = (root: string) =>
      webAgentList(
        new DefaultAgentRegistry(root, {
          projectTrusted: isProjectTrusted(root),
        }),
      );
    const webSwitchAgent = (name: string, root: string) => {
      const registry = new DefaultAgentRegistry(root, {
        projectTrusted: isProjectTrusted(root),
      });
      const persona = registry.get(name);
      if (!persona || persona.mode !== "primary") {
        return { error: `unknown agent: ${name}` };
      }
      runtime.setPersona(persona);
      return { agent: persona.name, agents: webAgentList(registry) };
    };

    const { startWebServer, webThemeFor, webThemeNameFor } =
      await import("../web/server.js");
    const resolvedWebTheme = (await import("./theme.js")).resolveTheme(
      themeOverride ?? config.ui.theme,
      { noColor, env: process.env },
    );
    const server = await startWebServer({
      runtime,
      session,
      subagents: {
        list: () => subagentViews(backgroundTasks.list()),
        cancel: (id) => backgroundTasks.cancel(id),
        cancelSubagents: () => backgroundTasks.cancelSubagents(),
        subscribe: (listener) => backgroundTasks.subscribe(listener),
        setSession: (id) =>
          syncBackgroundTasksFor({ id, workspace: session.workspace }),
      },
      transcripts: {
        get: (taskId, childSessionId) =>
          subagentTranscripts.get(taskId, childSessionId),
        subscribeEvents: (listener) =>
          subagentTranscripts.subscribeEvents(listener),
      },
      approvals,
      questions,
      providerName: provider.id,
      model: provider.model ?? "",
      models: webModels(),
      switchModel: webSwitchModel,
      providers: webProviders,
      connectProvider: webConnectProvider,
      agent: runtime.getPersona()?.name ?? null,
      agents: webAgents,
      switchAgent: webSwitchAgent,
      refreshModels: async () => {
        const names = availableProviderNames(config);
        if (!names.includes(provider.id) && profileConfig(provider.id)) {
          names.unshift(provider.id);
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
            return [...new Set([...configured, ...live])].map(
              (model) => `${name}\u0000${model}`,
            );
          }),
        );
        const seen = new Set<string>();
        const found: WebModel[] = [];
        for (const key of batches.flat()) {
          if (seen.has(key)) continue;
          seen.add(key);
          const { provider, model } = parseModelKey(key);
          const resolved = webModelFacts(provider, model);
          found.push({
            provider,
            model,
            label: providerLabel(provider),
            contextWindow: resolved.contextWindow,
            reasoning: resolved.reasoning,
            variants: (resolved.variants ?? []).map((variant) => variant.id),
          });
        }
        return found;
      },
      rewritePrompt: async (draft) => {
        const profile = config.promptRewrite.provider;
        const model = config.promptRewrite.model;
        if (
          !config.providers ||
          !(config.providers as Record<string, unknown>)[profile]
        ) {
          throw new Error(`provider profile "${profile}" not found`);
        }
        return rewritePrompt(
          draft,
          createProvider(config, profile, model),
          model,
        );
      },
      skills: (() => {
        let cachedRoot = "";
        let cachedSignature = "";
        let registry: InstanceType<typeof DefaultSkillRegistry> | undefined;
        return (root: string) => {
          const signature = skillCacheSignature(root);
          if (
            !registry ||
            root !== cachedRoot ||
            signature !== cachedSignature
          ) {
            registry = new DefaultSkillRegistry(root);
            cachedRoot = root;
            cachedSignature = signature;
          }
          return registry.list().map((skill) => ({
            name: skill.name,
            description: skill.description,
            scope: skill.scope,
          }));
        };
      })(),
      mcpStatus: () => mcpManager.status(),
      setMcpEnabled: async (name, enabled) => {
        await mcpManager.setEnabled(name, enabled);
        runtime.setTools(currentTools(true));
        return mcpManager.status();
      },
      toolsStatus: () => toolsSnapshot(),
      setToolEnabled: async (name, enabled) => {
        const result = toolControl.setEnabled(name, enabled);
        if (!result.ok) throw new Error(result.error);
        return toolsSnapshot();
      },
      mode: currentMode,
      variant: variantId,
      setMode: (mode) => {
        currentMode = mode;
        runtime.setMode(mode);
      },
      setVariant: (variant) => {
        variantId = variant;
        runtime.setVariant(variant);
        persistVariantChoice(variant);
      },
      defaultVariant: (profile, model) =>
        config.modelVariants?.[`${profile}/${model}`] ?? DEFAULT_VARIANT_ID,
      store: sessionsEnabled ? store : undefined,
      workspace: process.cwd(),
      theme: webThemeFor(resolvedWebTheme.mode),
      themeName: webThemeNameFor(resolvedWebTheme.id),
      port: servePort ?? 7317,
      openBrowser: !shareMode && !noBrowser,
      bindHost: shareMode ? "0.0.0.0" : undefined,
      allowedHost: lanAddress,
    });

    let closing = false;
    let resolveStop!: () => void;
    const stopped = new Promise<void>((resolve) => {
      resolveStop = resolve;
    });
    const shutdown = (): void => {
      if (closing) return;
      closing = true;
      void server.close().finally(() => resolveStop());
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    const finished = (async () => {
      await stopped;
      await extensionLoader.notifySessionEnd();
    })();
    shutdownHook = async () => {
      shutdown();
      await endTelemetry();
      await finished;
    };

    if (shareMode) {
      const shareUrl = `http://${lanAddress}:${server.port}/?token=${encodeURIComponent(server.token)}`;
      process.stdout.write(`atom-lite: local web UI at ${server.url}\n`);
      process.stdout.write(`atom-lite: shared UI at ${shareUrl}\n`);
      if (showQr) {
        try {
          const { default: QRCode } = await import("qrcode");
          const qr = await QRCode.toString(shareUrl, {
            type: "terminal",
            small: true,
          });
          process.stdout.write(`${qr}\n`);
        } catch {
          process.stdout.write(
            "atom-lite: QR rendering unavailable; use the URL above\n",
          );
        }
      }
    } else {
      process.stdout.write(`atom-lite: web UI at ${server.url}\n`);
    }
    await finished;
    await mcpManager.close().catch(() => {});
    return;
  }

  if (oneShot || !interactive) {
    // non-interactive / one-shot path
    // Resolve the model's capabilities so media reads and compaction see the
    // same window and vision support the interactive path has.
    await refreshContextWindow();
    const controller = new AbortController();
    const onSigint = () => controller.abort();
    process.on("SIGINT", onSigint);
    activeExtensionSignal = controller.signal;
    try {
      if (useTools) {
        await mcpManager.syncTools();
        runtime.setTools(currentTools(true));
      }
      const trimmedOneShot = (oneShot || "").trim();
      const parsedOneShot = parseCommandInput(trimmedOneShot);
      if (trimmedOneShot.startsWith("/btw")) {
        const q = trimmedOneShot.slice(4).trim();
        if (!q) throw new Error("usage: /btw <question>");
        if (!session) throw new Error("no active session");
        const answer = await runtime.generate(
          buildBtwPrompt(q),
          session,
          controller.signal,
        );
        if (jsonMode) emitJsonResult(answer, session.id);
        else process.stdout.write(answer + "\n");
      } else if (parsedOneShot?.name === "tools") {
        const output = runToolsCommand(parsedOneShot.args, {
          listTools: (query) => toolControl.list(query),
          setToolEnabled: setToolEnabledFromUi,
          toggleTool: toggleToolFromUi,
          resetTools: resetToolsFromUi,
        });
        if (output !== undefined) {
          if (jsonMode) emitJsonResult(output, session.id);
          else process.stdout.write(output + "\n");
        }
      } else if (parsedOneShot?.name.toLowerCase() === "lsp") {
        const output = await runLspCommand(parsedOneShot.args, {
          isEnabled: () => lspApi.lspEnabled(),
          setEnabled: setLspEnabledFromUi,
        });
        if (jsonMode) emitJsonResult(output, session.id);
        else process.stdout.write(output + "\n");
      } else if (
        parsedOneShot &&
        mcpManager
          .prompts()
          .some((prompt) => prompt.commandName === parsedOneShot.name)
      ) {
        const prompt = mcpManager
          .prompts()
          .find((entry) => entry.commandName === parsedOneShot.name)!;
        const text = await mcpManager.invokePromptCommand(
          prompt.server,
          prompt.remoteName,
          parsedOneShot.args,
        );
        const result = await runtime.runAgentTurn(
          text,
          session,
          controller.signal,
        );
        if (jsonMode) emitJsonResult(result, session.id);
        else process.stdout.write(result + "\n");
      } else if (parsedOneShot?.name.toLowerCase() === "mcp") {
        const output = await executeMcpCommand(parsedOneShot.args, {
          say: (line) => process.stderr.write(line + "\n"),
          readCallbackUrl: async () => {
            const readline = await import("node:readline");
            const rl = readline.createInterface({
              input: process.stdin,
              output: process.stderr,
            });
            try {
              return await new Promise<string>((resolve) =>
                rl.question("Paste the OAuth callback URL: ", resolve),
              );
            } finally {
              rl.close();
            }
          },
        });
        if (jsonMode) emitJsonResult(output, session.id);
        else process.stdout.write(output + "\n");
      } else {
        const result = await runtime.runAgentTurn(
          oneShot || " ",
          session,
          controller.signal,
        );
        if (jsonMode) emitJsonResult(result, session.id);
        else process.stdout.write(result + "\n");
      }
    } catch (err) {
      if (jsonMode)
        process.stderr.write(
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }) + "\n",
        );
      else
        process.stderr.write(
          `atom-lite: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      process.exitCode = 1;
    } finally {
      activeExtensionSignal = undefined;
      // Every terminal mode emits session_end, including --json and one-shot.
      await endTelemetry(process.exitCode ? "error" : "exit");
      await extensionLoader.notifySessionEnd();
      await mcpManager.close().catch(() => {});
      process.off("SIGINT", onSigint);
    }
    // A running background job keeps the process alive on purpose; otherwise
    // exit now instead of waiting for the catalog socket to go idle.
    if (!backgroundTasks.list().some((task) => task.status === "running")) {
      await exitHeadless(() => session.flush?.());
    }
    return;
  }

  // ---- Interactive TUI (first-class) ----
  const [
    {
      resolveTheme,
      resolveThemeName,
      themeLabel,
      themeNames,
      markdownThemeFor,
    },
    { renderMermaidBlocks },
    { Activity, SPINNER_FRAMES },
    { openToolsPicker },
    {
      TuiAltScreen,
      Text,
      Editor,
      Container,
      Spacer,
      ScrollView,
      VStack,
      Markdown,
      ProcessTerminal,
      isKeyRelease,
      isKeyRepeat,
      Key,
      matchesKey,
    },
    { openSearchablePicker },
    { subagentPickerItems },
    { openTreeSelector },
    { openCommandPalette },
    { SecretInput },
    { SelectionEditor },
    { AtAutocompleteProvider },
    { importClipboardAttachments, nativeClipboardPort },
    { StatusLine },
    { ConfigWarning },
    { Footer },
    { GoalPanel },
    { SubagentTranscriptView },
    { ToolBox, isCompactTool },
    { UserBox },
    { openMessagePopover, MESSAGE_POPOVER_WIDTH },
    { ApprovalPrompt },
    { QuestionPromptView },
    { Banner },
    { pickStartupTip },
    { StartupSummary },
    { StreamText, STREAM_LIVE_LINES, STREAM_SEAL_BATCH },
    { ThinkingBlock },
    { Transcript },
    { createMainRow },
    { ProjectTrustPrompt },
    { installEditorKeybindings },
    { DialogBoundary },
    { formatTurnStats },
    { buildShortcutRows, ShortcutTable },
  ] = await Promise.all([
    import("./theme.js"),
    import("./mermaid.js"),
    import("./activity.js"),
    import("./tools-picker.js"),
    import("@earendil-works/pi-tui"),
    import("./picker.js"),
    import("./subagent-picker.js"),
    import("./tree-selector.js"),
    import("./palette.js"),
    import("./secret-input.js"),
    import("./selection-editor.js"),
    import("./at-completion.js"),
    import("./clipboard-paste.js"),
    import("./status-line.js"),
    import("./config-warning.js"),
    import("./footer.js"),
    import("./goal-panel.js"),
    import("./subagent-transcript-view.js"),
    import("./tool-box.js"),
    import("./user-box.js"),
    import("./message-popover.js"),
    import("./approval-prompt.js"),
    import("./question-prompt.js"),
    import("./banner.js"),
    import("./tips.js"),
    import("./startup-summary.js"),
    import("./stream-text.js"),
    import("./thinking-block.js"),
    import("./transcript.js"),
    import("./main-layout.js"),
    import("./trust-prompt.js"),
    import("./editor-keybindings.js"),
    import("../extensions/ui.js"),
    import("./turn-stats.js"),
    import("./shortcuts.js"),
  ]);
  installEditorKeybindings();

  const mouseEnabled = shouldEnableMouse({
    interactive,
    configured: config.ui.mouse,
    stdoutIsTTY: process.stdout.isTTY === true,
  });
  const terminal = new ProcessTerminal();
  const attention = createAttention({
    notifications: config.ui.attention.notifications,
    sound: config.ui.attention.sound,
    volume: config.ui.attention.volume,
    write: (data) => terminal.write(data),
  });
  process.stdin.on("data", (chunk: string | Buffer) => {
    attention.handleRawInput(
      typeof chunk === "string" ? chunk : chunk.toString("utf8"),
    );
  });
  const tui = new TuiAltScreen(terminal, false, undefined, {
    mouse: mouseEnabled,
    openUrl,
  });
  const mouseCapture = createMouseCapture((data) => terminal.write(data));

  runtime.setVariant(variantId);

  let themeName = themeOverride ?? config.ui.theme;
  if (noColor) themeName = "ansi";
  let terminalScheme: "dark" | "light" | undefined;
  let theme: Theme = resolveTheme(themeName, {
    noColor,
    env: process.env,
    scheme: terminalScheme,
  });

  runtime.restoreSessionState(session);
  const goalPanel = new GoalPanel(theme);
  goalPanel.setState(runtime.getGoal());

  const transcript = new Transcript(theme);
  const banner = new Banner(theme);
  if (config.ui.startupTips) banner.setTip(pickStartupTip());
  startupSummary = new StartupSummary(theme);
  startupSummary.setMode(config.ui.startupSummary);
  const content = new VStack([banner, startupSummary, transcript.container]);
  const output = new ScrollView(content, {
    follow: "end",
    primary: true,
    // Transient scrollbar: appears on scroll activity when the transcript
    // overflows the viewport, hides after a short idle delay. "always" would
    // reserve a content column (see ScrollView.getContentWidth), shifting
    // wrap widths and the tool-box click hit-test metrics.
    scrollbar: "auto",
    scrollbarTrackStyle: () => theme.tokens.dim("│"),
    scrollbarThumbStyle: (text) => theme.tokens.accent(text),
  });
  const streamText = new StreamText(
    transcript,
    STREAM_LIVE_LINES,
    STREAM_SEAL_BATCH,
    markdownThemeFor(theme),
  );
  const streamCoalescer = new StreamCoalescer((text) => {
    if (text) streamText.append(text);
    tui.requestRender();
  });
  const flushPendingStreamText = (): void => {
    if (!streamCoalescer.hasPending) return;
    streamCoalescer.flush();
  };
  const scheduleStreamRender = (): void => {
    streamCoalescer.schedule();
  };

  function headerLabel(): string {
    const cwd = process.cwd();
    const home = process.env.HOME ?? "";
    let displayPath = cwd;
    if (home && cwd.startsWith(home))
      displayPath = "~" + cwd.slice(home.length);
    let branch = "";
    try {
      branch = execSync("git rev-parse --abbrev-ref HEAD", {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (branch === "HEAD") {
        branch = execSync("git rev-parse --short HEAD", {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      }
    } catch {
      branch = "";
    }
    return branch ? `${displayPath}:${branch}` : displayPath;
  }
  // Resolving the branch spawns git; keep it out of the per-frame status path.
  let cwdLabel = headerLabel();
  const statusBar = new StatusLine(theme);
  const configWarning = new ConfigWarning(theme);
  configWarning.setMessages(configWarnings);
  refreshConfigWarning = () => {
    configWarning.setMessages(configWarnings);
    tui.requestRender();
  };
  const footer = new Footer(theme);
  const activity = new Activity({ theme, onChange: () => updateStatus() });
  tuiReady = true;
  statusBar.setParts({
    left: `${provider.id}/${provider.model ?? "default"}`,
    cwd: cwdLabel,
    variant: variantStatus(currentModelCapabilities, variantId),
    mode: currentMode,
    agent: runtime.getPersona()?.name ?? "default",
    activity: activity.text(),
  });
  footer.setParts({ autoCompact: true });

  const selectListTheme = {
    selectedPrefix: (s: string) => theme.tokens.accent(s),
    selectedText: (s: string) => s,
    description: (s: string) => theme.tokens.dim(s),
    scrollInfo: (s: string) => theme.tokens.dim(s),
    noMatch: (s: string) => theme.tokens.dim(s),
  };
  let currentBorderColor = (s: string) => theme.tokens.border(s);
  const editorTheme = {
    borderColor: (s: string) => currentBorderColor(s),
    selectList: selectListTheme,
  };
  const input = new SelectionEditor(tui, editorTheme, {});
  const { CombinedAutocompleteProvider } =
    await import("@earendil-works/pi-tui");
  type PendingAttachment = {
    path: string;
    relativePath: string;
    token?: string;
    kind: "image" | "file";
  };
  const pendingAttachments: PendingAttachment[] = [];
  let suppressAttachmentPrune = false;
  const resetPendingAttachments = (): void => {
    pendingAttachments.length = 0;
  };
  const prunePendingAttachments = (text: string): void => {
    for (let index = pendingAttachments.length - 1; index >= 0; index -= 1) {
      const entry = pendingAttachments[index];
      if (entry.token && !text.includes(entry.token)) {
        pendingAttachments.splice(index, 1);
      }
    }
  };
  const recordPendingAttachment = (
    entry: PendingAttachment,
  ): string | undefined => {
    if (pendingAttachments.some((item) => item.path === entry.path)) {
      return undefined;
    }
    if (pendingAttachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
      return "attachment unavailable: at most 10 attachments per message";
    }
    pendingAttachments.push(entry);
    return undefined;
  };
  const createAutocompleteProvider = () =>
    new AtAutocompleteProvider({
      basePath: process.cwd(),
      delegate: new CombinedAutocompleteProvider(
        commandRegistry.autocomplete() as any,
        process.cwd(),
        fdPath,
      ),
      fdPath,
      onFileSelected: (path, insertedText) => {
        const validated = validateAttachmentPath(process.cwd(), path);
        if (!validated.ok) {
          recordPendingAttachment({
            path: resolve(process.cwd(), path),
            relativePath: path,
            token: insertedText,
            kind: "file",
          });
          appendLine(validated.error, theme.tokens.error);
          tui.requestRender();
          return;
        }
        const error = recordPendingAttachment({
          path: validated.path,
          relativePath: validated.relativePath,
          token: insertedText,
          kind: "file",
        });
        if (error) {
          appendLine(error, theme.tokens.error);
        } else {
          appendLine(
            `attached file: ${validated.relativePath}`,
            theme.tokens.dim,
          );
        }
        tui.requestRender();
      },
    });
  const refreshAutocompleteProvider = (): void => {
    input.setAutocompleteProvider(createAutocompleteProvider());
  };
  const takePromptAttachments = ():
    | {
        ok: true;
        relativePaths: string[];
      }
    | { ok: false; error: string } => {
    if (pendingAttachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      return {
        ok: false,
        error: "attachment unavailable: at most 10 attachments per message",
      };
    }
    const relativePaths: string[] = [];
    for (const entry of pendingAttachments) {
      const validated = validateAttachmentPath(process.cwd(), entry.path);
      if (!validated.ok) return { ok: false, error: validated.error };
      relativePaths.push(validated.relativePath);
    }
    return { ok: true, relativePaths };
  };
  const attachFileFromCommand = (path: string): void => {
    const trimmed = path.trim();
    if (!trimmed) {
      appendLine("usage: /attach <path>");
      return;
    }
    const validated = validateAttachmentPath(process.cwd(), trimmed);
    if (!validated.ok) {
      appendLine(validated.error, theme.tokens.error);
      tui.requestRender();
      return;
    }
    const error = recordPendingAttachment({
      path: validated.path,
      relativePath: validated.relativePath,
      kind: "file",
    });
    if (error) appendLine(error, theme.tokens.error);
    else
      appendLine(`attached file: ${validated.relativePath}`, theme.tokens.dim);
    tui.requestRender();
  };
  const pasteClipboardAttachments = async (): Promise<void> => {
    if (uiModalOpen) return;
    const remaining = MAX_ATTACHMENTS_PER_MESSAGE - pendingAttachments.length;
    if (remaining <= 0) {
      appendLine(
        "attachment unavailable: at most 10 attachments per message",
        theme.tokens.error,
      );
      tui.requestRender();
      return;
    }
    const { attachments, errors } = await importClipboardAttachments({
      workspace: process.cwd(),
      sessionId: session.id,
      clipboard: nativeClipboardPort(),
      maxCount: remaining,
    });
    for (const error of errors) appendLine(error, theme.tokens.error);
    for (const attachment of attachments) {
      const token = formatMentionToken(attachment.relativePath).slice(1);
      const error = recordPendingAttachment({
        path: attachment.path,
        relativePath: attachment.relativePath,
        token,
        kind: attachment.kind,
      });
      if (error) {
        appendLine(error, theme.tokens.error);
        continue;
      }
      input.insertTextAtCursor(`${token} `);
      appendLine(
        `${attachment.kind === "image" ? "attached image" : "attached file"}: ${attachment.relativePath}`,
        theme.tokens.dim,
      );
    }
    tui.requestRender();
  };
  let skillSignature = skillCacheSignature(process.cwd());
  let skillReg = new DefaultSkillRegistry(process.cwd());
  function cachedSkillRegistry(): InstanceType<typeof DefaultSkillRegistry> {
    const sig = skillCacheSignature(process.cwd());
    if (sig !== skillSignature) {
      skillReg = new DefaultSkillRegistry(process.cwd());
      skillSignature = sig;
    }
    return skillReg;
  }

  const collectExtensionCommands = () => {
    const out: any[] = [];
    for (const loaded of extensionLoader.loadedExtensions()) {
      for (const command of loaded.registries?.commands?.values?.() ?? []) {
        const run = command.run ?? command.handler;
        out.push({
          ...command,
          extensionContext: loaded.context,
          run: (args: string, ctx: any) =>
            extensionLoader.runBounded(
              { extensionId: loaded.id, method: `command:/${command.name}` },
              () => (typeof run === "function" ? run(args, ctx) : undefined),
              { rethrow: true },
            ),
        });
      }
    }
    return out;
  };

  const promptTemplates = discoverPromptTemplates(
    join(defaultAgentDir(), "prompts"),
    [
      join(process.cwd(), ".atom-lite", "prompts"),
      join(process.cwd(), ".pi", "prompts"),
    ],
    isProjectTrusted(process.cwd()),
  );
  const warnedMcpPromptCollisions = new Set<string>();
  let commandRegistry = createCommandRegistry({
    skills: skillReg.list(),
    extensionCommands: collectExtensionCommands(),
    promptTemplates,
  });
  registerMcpPromptCommands(commandRegistry);

  function buildStartupSummaryData() {
    const issues: Array<{
      path: string;
      message: string;
      level: "error" | "warning";
    }> = [];
    for (const diagnostic of extensionLoader.diagnostics()) {
      if (diagnostic.status === "error" || diagnostic.status === "skipped") {
        issues.push({
          path: diagnostic.entryPath,
          message: diagnostic.error ?? diagnostic.status,
          level: "error",
        });
      }
      for (const warning of diagnostic.warnings ?? []) {
        issues.push({
          path: diagnostic.entryPath,
          message: warning,
          level: "warning",
        });
      }
    }
    const mcpServers = mcpManager.status();
    for (const server of mcpServers) {
      if (server.state === "failed" && server.lastError) {
        issues.push({
          path: server.name,
          message: server.lastError,
          level: "error",
        });
      } else if (server.state === "needs_auth") {
        issues.push({
          path: server.name,
          message:
            server.lastError ?? `needs auth: run /mcp auth ${server.name}`,
          level: "warning",
        });
      }
    }
    return {
      workspace: process.cwd(),
      contextFiles: contextManager.loadedInstructionPaths(process.cwd()),
      skills: cachedSkillRegistry().list(),
      prompts: promptTemplates,
      extensions: extensionLoader
        .loadedExtensions()
        .filter((e) => e.status === "loaded")
        .map((e) => ({ id: e.id, origin: e.origin, entryPath: e.entryPath })),
      mcpServers,
      issues,
    };
  }

  function refreshStartupSummary(): void {
    if (!startupSummaryReady || !startupSummary) return;
    startupSummary.setData(buildStartupSummaryData());
    tui.requestRender();
  }

  if (startupSummary) {
    startupSummary.setData(buildStartupSummaryData());
    if (config.ui.startupSummary === "expanded") {
      startupSummary.setExpanded(true);
    }
    startupSummaryReady = true;
  }

  let registrySkillSignature = skillSignature;
  function registerMcpPromptCommands(registry: typeof commandRegistry): void {
    for (const prompt of mcpManager.prompts()) {
      if (registry.get(prompt.commandName)) {
        if (!warnedMcpPromptCollisions.has(prompt.commandName)) {
          warnedMcpPromptCollisions.add(prompt.commandName);
          try {
            appendLine(
              `warning: MCP prompt command /${prompt.commandName} skipped: name already in use`,
              theme.tokens.warning,
            );
          } catch {
            // The transcript may not exist yet during early startup.
          }
        }
        continue;
      }
      registry.register({
        name: prompt.commandName,
        description:
          prompt.description ??
          `MCP prompt ${prompt.remoteName} from ${prompt.server}`,
        category: "MCP prompts",
        argumentHint:
          prompt.arguments.length > 0
            ? prompt.arguments.map((arg) => `<${arg.name}>`).join(" ")
            : undefined,
        async run(ctx, args) {
          const text = await mcpManager.invokePromptCommand(
            prompt.server,
            prompt.remoteName,
            args,
          );
          if (ctx.isTurnActive?.()) await ctx.steer(text);
          else await ctx.runTurn(text);
        },
      });
    }
  }
  function refreshCommandRegistry(force = false): void {
    const sig = skillCacheSignature(process.cwd());
    if (!force && sig === registrySkillSignature) return;
    const refreshedTemplates = discoverPromptTemplates(
      join(defaultAgentDir(), "prompts"),
      [
        join(process.cwd(), ".atom-lite", "prompts"),
        join(process.cwd(), ".pi", "prompts"),
      ],
      isProjectTrusted(process.cwd()),
    );
    commandRegistry = createCommandRegistry({
      skills: cachedSkillRegistry().list(),
      extensionCommands: collectExtensionCommands(),
      promptTemplates: refreshedTemplates,
    });
    registerMcpPromptCommands(commandRegistry);
    reportShadowedBuiltinTemplates(refreshedTemplates);
    registrySkillSignature = sig;
    refreshAutocompleteProvider();
  }
  const fdPath = (() => {
    for (const bin of ["fd", "fdfind"]) {
      try {
        const found = execSync(`command -v ${bin}`, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (found) return found;
      } catch {
        // ignore
      }
    }
    return null;
  })();
  refreshAutocompleteProvider();

  // Skills should autocomplete (fill the input) rather than execute immediately
  // when selected from the autocomplete list; Enter on a typed command still
  // runs them. Convert a confirming Enter into a Tab completion for skills.
  const originalHandleInput = input.handleInput.bind(input);
  input.handleInput = (data: string) => {
    try {
      if (
        (data === "\r" || data === "\n") &&
        (input as any).autocompleteState &&
        (input as any).autocompleteList
      ) {
        const selected = (input as any).autocompleteList.getSelectedItem?.();
        const name = selected?.value ?? selected?.name ?? selected?.label;
        const cmd = name
          ? commandRegistry.get(String(name).replace(/^\//, ""))
          : undefined;
        if (cmd?.bareInvokable) {
          originalHandleInput("\t");
          return;
        }
      }
    } catch {
      // Fall through to default handling on any introspection failure.
    }
    originalHandleInput(data);
  };

  const root = new VStack([]);
  root.addChild(configWarning, {
    grow: 0,
    shrink: 0,
    visible: () => configWarning.hasMessages,
  });
  const mainRow = createMainRow(output, goalPanel);
  // Keep fixed chrome (spacer, input, status, header, dropdown)
  // from being collapsed when the transcript grows; only the output region may
  // shrink.
  // An explicit basis skips intrinsic height measurement, which would call
  // HStack.render and composite every line of the scrollable transcript.
  root.addChild(mainRow, { basis: 0, grow: 1, shrink: 1, minSize: 0 });
  root.addChild(new Spacer(1), { grow: 0, shrink: 0, minSize: 1 });
  const questionDock = new Container();
  root.addChild(questionDock, { grow: 0, shrink: 0, minSize: 0 });
  root.addChild(input, { grow: 0, shrink: 0 });
  root.addChild(statusBar, { grow: 0, shrink: 0 });
  root.addChild(footer, { grow: 0, shrink: 0 });
  const dropdownContainer = new Container();
  root.addChild(dropdownContainer, { grow: 0, shrink: 0 });
  tui.setLayoutRoot(root);

  tui.setFocus(input);

  if (!noColor) {
    try {
      tui.setTerminalColorSchemeNotifications(true);
      tui.onTerminalColorSchemeChange((scheme) => {
        terminalScheme = scheme;
        if (themeName === "auto") applyTheme("auto", false);
      });
    } catch {
      // Terminals that do not support colour-scheme reports keep the
      // COLORFGBG/dark fallback.
    }
  }

  let thinkingText: InstanceType<typeof ThinkingBlock> | null = null;
  let showThinking = config.ui.showThinking;
  let expandTools = false;
  let uiModalOpen = false;
  const treeOperationGuard = new TreeOperationGuard();
  let closeActiveOverlay: (() => void) | undefined;
  const dialogBoundary = new DialogBoundary();
  const toolBoxes: InstanceType<typeof ToolBox>[] = [];
  const toolBoxesById = new Map<string, InstanceType<typeof ToolBox>>();
  let shellBoxCounter = 0;
  transcript.onPrune = (child) => {
    const index = toolBoxes.indexOf(child as InstanceType<typeof ToolBox>);
    if (index >= 0) toolBoxes.splice(index, 1);
    if (child instanceof ToolBox && toolBoxesById.get(child.id) === child) {
      toolBoxesById.delete(child.id);
    }
  };

  /**
   * Close whichever modal overlay owns the keyboard. Callers that clear the
   * dropdown container directly must use this first, or the overlay's input
   * listener would keep consuming keys after it disappears from the screen.
   */
  function closeOverlay(): void {
    // Reject any dialog promise still waiting on this overlay so an extension
    // awaiting it cannot hang the turn after teardown.
    dialogBoundary.cancelAll("dialog overlay closed");
    const close = closeActiveOverlay;
    closeActiveOverlay = undefined;
    close?.();
  }

  function appendLine(
    text: string,
    style: (value: string) => string = theme.tokens.text,
  ): void {
    thinkingText?.end();
    thinkingText = null;
    finalizeText();
    transcript.add(new Text(style(text)));
    tui.requestRender();
  }

  let refreshSubagentPicker: (() => void) | undefined;
  backgroundTasks.subscribe(() => {
    refreshSubagentPicker?.();
    updateStatus();
    tui.requestRender();
  });

  let subagentTranscriptView:
    InstanceType<typeof SubagentTranscriptView> | undefined;
  let subagentTranscriptHandle: ReturnType<typeof tui.showOverlay> | undefined;
  let returnToSubagentPicker = false;

  function openSubagentPicker(initialTaskId?: string): boolean {
    if (!interactive) return false;
    uiModalOpen = true;
    const buildItems = () =>
      subagentPickerItems(subagentViews(backgroundTasks.list()));
    let picker: ReturnType<typeof openSearchablePicker>;
    const update = () => {
      picker.updateItems(buildItems());
    };
    picker = openSearchablePicker({
      tui,
      container: dropdownContainer,
      title: "Subagents",
      theme,
      items: buildItems(),
      initialValue: initialTaskId,
      maxVisible: 15,
      noMatchText: () => "no active subagents",
      onSelect: (item) => {
        uiModalOpen = false;
        openSubagentTranscript(item.value, { returnToPicker: true });
      },
      onCancel: () => {
        uiModalOpen = false;
      },
      onClose: () => {
        if (refreshSubagentPicker === update) refreshSubagentPicker = undefined;
      },
      restoreFocus: () => tui.setFocus(input),
    });
    refreshSubagentPicker = update;
    closeActiveOverlay = picker.close;
    return true;
  }

  function openSubagentTranscript(
    taskId: string,
    options: { returnToPicker?: boolean } = {},
  ): void {
    if (!interactive) return;
    if (!subagentTranscriptView) {
      subagentTranscriptView = new SubagentTranscriptView({
        theme,
        getRows: () => terminal.rows,
        getViews: () => subagentViews(backgroundTasks.list()),
        getTranscript: (id, childSessionId) =>
          subagentTranscripts.get(id, childSessionId),
        stop: (id) => backgroundTasks.cancel(id),
        stopAll: () => backgroundTasks.cancelSubagents(),
        status: (message) => {
          if (subagentTranscriptView?.isOpen) {
            subagentTranscriptView.setNotice(message);
          } else {
            appendLine(message, theme.tokens.dim);
          }
        },
        onClose: (closedTaskId) => closeSubagentTranscript(closedTaskId),
      });
    }
    returnToSubagentPicker = options.returnToPicker === true;
    subagentTranscriptView.open(taskId);
    if (!subagentTranscriptHandle) {
      subagentTranscriptHandle = tui.showOverlay(subagentTranscriptView, {
        width: "100%",
        maxHeight: "100%",
        anchor: "top-left",
        margin: 0,
      });
    }
    tui.requestRender();
  }

  function closeSubagentTranscript(taskId?: string): void {
    subagentTranscriptHandle?.hide();
    subagentTranscriptHandle = undefined;
    const shouldReturn = returnToSubagentPicker;
    returnToSubagentPicker = false;
    if (shouldReturn) {
      openSubagentPicker(taskId);
      return;
    }
    updateStatus();
    tui.requestRender();
  }

  const transcriptFrame = new FrameCoalescer();
  let pendingTranscript: SubagentTranscript | undefined;
  const applyPendingTranscript = (): void => {
    const next = pendingTranscript;
    pendingTranscript = undefined;
    if (
      !next ||
      !subagentTranscriptView?.isOpen ||
      subagentTranscriptView.activeTaskId !== next.taskId
    ) {
      return;
    }
    subagentTranscriptView.setTranscript(next);
    tui.requestRender();
  };
  subagentTranscripts.subscribe((transcript, change) => {
    if (
      !subagentTranscriptView?.isOpen ||
      subagentTranscriptView.activeTaskId !== transcript.taskId
    ) {
      return;
    }
    pendingTranscript = transcript;
    if (change?.structural) {
      transcriptFrame.clear();
      applyPendingTranscript();
      return;
    }
    transcriptFrame.schedule(applyPendingTranscript);
  });

  function reportShadowedBuiltinTemplates(
    templates: readonly { name: string }[],
  ): void {
    for (const name of shadowedBuiltinTemplates(templates)) {
      appendLine(
        `warning: prompt template "${name}" is shadowed by the built-in /${name} command`,
        theme.tokens.warning,
      );
    }
  }

  reportShadowedBuiltinTemplates(promptTemplates);

  function appendDelta(delta: string): void {
    streamCoalescer.append(delta);
  }

  /** Review project-local extensions and agent personas once per decision. */
  function maybeReviewProjectTrust(): void {
    if (uiModalOpen) return;
    const pending = extensionLoader
      .discover()
      .filter(
        (entry) =>
          entry.source === "project" &&
          !entry.trusted &&
          entry.skipReason === "project is not trusted",
      );
    const untrustedAgents = agentReg.untrusted();
    if (pending.length === 0 && untrustedAgents.length === 0) return;

    const hasAgents = untrustedAgents.length > 0;
    const entries = [
      ...pending.map((entry) => ({
        id: entry.id,
        entryPath: entry.entryPath,
        version: entry.manifest?.version,
        capabilities: entry.manifest?.capabilities ?? [],
        scopes: describeScopes(entry.manifest?.scopes),
      })),
      ...untrustedAgents.map((agent) => ({
        id: `${agent.name} (agent)`,
        entryPath: agent.path,
        capabilities: ["agent persona: system prompt and tool permissions"],
      })),
    ];
    const options = hasAgents
      ? {
          title:
            pending.length > 0
              ? "project agents and extensions need approval"
              : "project agents need approval",
          note: "only approve projects you trust; extensions run with your permissions and agents can change the system prompt and tool permissions",
        }
      : undefined;

    uiModalOpen = true;
    closeOverlay();
    dropdownContainer.clear();
    const prompt = new ProjectTrustPrompt(
      entries,
      process.cwd(),
      (decision) => {
        uiModalOpen = false;
        dropdownContainer.clear();
        tui.setFocus(input);
        if (decision === "approve") {
          trustProject(process.cwd());
          appendLine("approved project files");
        } else {
          denyProject(process.cwd());
          appendLine("denied project files");
        }

        agentReg = new DefaultAgentRegistry(process.cwd(), {
          projectTrusted: isProjectTrusted(process.cwd()),
        });
        const selected = resolveConfiguredAgent(agentReg, config.runtime.agent);
        if (
          selected.persona &&
          runtime.getPersona()?.name !== selected.persona.name
        ) {
          runtime.setPersona(selected.persona);
          appendLine(
            `agent: ${selected.persona.name}${selected.persona.description ? ` — ${selected.persona.description}` : ""}`,
          );
          updateStatus();
        } else if (selected.warning) {
          appendLine(`atom-lite: ${selected.warning}`, theme.tokens.warning);
        }

        // Trust approval changes which extensions discover() sees, so use the
        // same atomic path as /reload instead of a partial load.
        void reloadExtensions();
      },
      options,
    );
    dropdownContainer.addChild(prompt);
    tui.setFocus(prompt);
    tui.requestRender();
  }

  function finalizeText(): void {
    flushPendingStreamText();
    streamText.finalize();
  }

  let activeTurnController: AbortController | null = null;
  let turnStartedAt = 0;
  let turnOutputTokens = 0;
  let turnModelMs = 0;
  const turnTimingRef: {
    current?: import("../agent/types.js").TurnTiming;
  } = {};
  const currentTurnTiming = ():
    import("../agent/types.js").TurnTiming | undefined => turnTimingRef.current;
  let shellMode = false;
  let rewriteInFlight = false;
  let altDArmedAt: number | null = null;
  const doubleEscapeTracker = new DoubleEscapeTracker();
  const messageQueue: MessageQueueEntry[] = [];
  const steeringQueue: string[] = [];
  const recallStack: RecallEntry[] = [];
  runtime.setSteeringQueue(steeringQueue);
  const turnViews = new WeakMap<
    UndoRecord,
    { mark: Component | undefined; removed: Component[] }
  >();
  const userMessageTargets = new WeakMap<
    InstanceType<typeof UserBox>,
    { ordinal: number; prompt?: string; record?: UndoRecord }
  >();
  let activeMessagePopover: ReturnType<typeof openMessagePopover> | undefined;

  function wireUserBox(
    box: InstanceType<typeof UserBox>,
    ordinal: number,
    prompt?: string,
  ): void {
    userMessageTargets.set(box, { ordinal, prompt });
    box.onMouse = (event) => handleUserBoxMouse(box, event);
  }

  transcript.onBeforeMouseEvent = (event) => {
    if (!activeMessagePopover) return false;
    if (event.type !== "press" || event.button !== "left") return false;
    activeMessagePopover.close();
    return true;
  };

  function countUserMessages(): number {
    let count = 0;
    for (const message of session.messages) {
      if (message.role === "user") count++;
    }
    return count;
  }

  function markTurnStart(
    prompt: string,
    spacerCount = 1,
  ): { mark: Component | undefined; box: InstanceType<typeof UserBox> } {
    const mark = transcript.mark();
    for (let i = 0; i < spacerCount; i++) transcript.add(new Spacer(1));
    const box = new UserBox(`> ${stripAttachmentSuffix(prompt)}`);
    transcript.add(box);
    wireUserBox(box, countUserMessages(), stripAttachmentSuffix(prompt).trim());
    tui.requestRender();
    return { mark, box };
  }

  /** Run one interactive turn while keeping the status bar's activity fresh. */
  async function runTurn(
    prompt: string,
    submittedAt = Date.now(),
    origin?: {
      mark: Component | undefined;
      prompt: string;
      box?: InstanceType<typeof UserBox>;
    },
  ): Promise<void> {
    // origin.mark is undefined on a first turn; only internal turns capture here.
    const turnMark = origin ? origin.mark : transcript.mark();
    activity.start("formulating");
    turnStartedAt = Date.now();
    const queuedMs = Math.max(0, turnStartedAt - submittedAt);
    turnOutputTokens = 0;
    turnModelMs = 0;
    turnTimingRef.current = undefined;
    const controller = new AbortController();
    activeTurnController = controller;
    doubleEscapeTracker.reset();
    activeExtensionSignal = controller.signal;
    const messageCountBefore = session.messages.length;
    const preflightStartedAt = Date.now();
    let beforeSnapshot: string | undefined;
    let cancelled = false;
    let failed = false;
    try {
      beforeSnapshot = await undoManager.captureBefore(session);
      if (useTools) {
        await mcpManager.syncTools();
        runtime.setTools(currentTools(true));
      }
      const turnResult = await runtime.runAgentTurn(
        prompt,
        session,
        controller.signal,
        {
          queuedMs,
          preflightMs: Date.now() - preflightStartedAt,
        },
      );
      if (turnResult === "TOKEN_BUDGET_REACHED") {
        appendLine("token budget reached; stopping", theme.tokens.warning);
        tui.requestRender();
      } else if (turnResult === "GOAL_PAUSED") {
        appendLine(
          "goal paused; use /goal resume to continue",
          theme.tokens.warning,
        );
        syncGoalPanel();
      }
    } catch (err) {
      steeringQueue.length = 0;
      if (err instanceof Error && err.message === "USER_CANCELLED") {
        cancelled = true;
        appendLine("cancelled");
      } else {
        failed = true;
        appendLine(
          `atom-lite: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      try {
        const record = await undoManager.commitTurn(session, {
          before: beforeSnapshot,
          messageCountBefore,
          messageCountAfter: session.messages.length,
          prompt: origin?.prompt,
        });
        if (record) {
          turnViews.set(record, { mark: turnMark, removed: [] });
          if (origin?.box) {
            const target = userMessageTargets.get(origin.box);
            if (target) target.record = record;
          }
        }
      } catch {
        // best effort
      }
      if (activeTurnController === controller) activeTurnController = null;
      doubleEscapeTracker.reset();
      if (activeExtensionSignal === controller.signal)
        activeExtensionSignal = undefined;
      activity.stop();
      if (turnStartedAt > 0) {
        const timing = currentTurnTiming();
        appendLine(
          formatTurnStats(
            Date.now() - turnStartedAt,
            turnOutputTokens,
            turnModelMs,
            timing
              ? {
                  modelCalls: timing.modelCalls,
                  promptTokens: timing.inputTokens,
                  cacheHitRate:
                    timing.inputTokens > 0
                      ? (timing.cachedInputTokens / timing.inputTokens) * 100
                      : undefined,
                }
              : undefined,
          ),
          theme.tokens.dim,
        );
        turnStartedAt = 0;
        turnOutputTokens = 0;
        turnModelMs = 0;
        turnTimingRef.current = undefined;
      }
      attention.notifyTurnComplete({
        title: sessionTitleFromEvents(session.events),
        failed,
        cancelled,
      });
      if (!cancelled && messageQueue.length > 0) {
        const next = messageQueue.shift()!;
        const { mark, box } = markTurnStart(next.text);
        void runTurn(next.modelText ?? next.text, next.submittedAt, {
          mark,
          prompt: next.text,
          box,
        }).catch((err) => {
          appendLine(
            `atom-lite: ${err instanceof Error ? err.message : String(err)}`,
            theme.tokens.error,
          );
        });
      }
    }
  }

  async function waitForTurnCompletion(): Promise<void> {
    while (activeTurnController !== null) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  function finishUndo(popped: UndoRecord[], restoreFiles: boolean): void {
    for (const record of popped) {
      const view = turnViews.get(record);
      if (!view) continue;
      if (!view.mark) {
        view.removed = transcript.rewindTo(undefined);
      } else if (transcript.container.children.includes(view.mark)) {
        view.removed = transcript.rewindTo(view.mark);
      } else if (transcript.wasPruned(view.mark)) {
        // Every remaining row is newer than a pruned boundary.
        view.removed = transcript.rewindTo(undefined);
      }
    }
    resetPendingAttachments();
    const targetRecord = popped[popped.length - 1];
    if (targetRecord.prompt) {
      input.setText(targetRecord.prompt);
      refreshInputBorder(targetRecord.prompt);
    }
    if (!restoreFiles) {
      appendLine(
        "Undo: rewound conversation (files left unchanged)",
        theme.tokens.success,
      );
    } else {
      const files = new Set(popped.flatMap((record) => record.files));
      if (files.size > 0) {
        appendLine(
          `Undo: reverted ${files.size} file(s)`,
          theme.tokens.success,
        );
        for (const record of [...popped].reverse()) {
          for (const entry of record.diff) {
            appendLine(entry.diff, theme.tokens.dim);
          }
        }
      } else {
        appendLine(
          "Undo: rewound conversation (file undo requires a git repository)",
          theme.tokens.success,
        );
      }
    }
    tui.requestRender();
  }

  async function runUndo(): Promise<void> {
    if (activeTurnController !== null) {
      activeTurnController.abort();
      await waitForTurnCompletion();
    }
    let record: UndoRecord | undefined;
    try {
      record = await undoManager.undo(session);
    } catch (err) {
      appendLine(
        `Undo failed: ${err instanceof Error ? err.message : String(err)}`,
        theme.tokens.error,
      );
      tui.requestRender();
      return;
    }
    if (!record) {
      appendLine("Nothing to undo");
      tui.requestRender();
      return;
    }
    finishUndo([record], true);
  }

  async function runRedo(): Promise<void> {
    if (activeTurnController !== null) {
      activeTurnController.abort();
      await waitForTurnCompletion();
    }
    let record: UndoRecord | undefined;
    try {
      record = await undoManager.redo(session);
    } catch (err) {
      appendLine(
        `Redo failed: ${err instanceof Error ? err.message : String(err)}`,
        theme.tokens.error,
      );
      tui.requestRender();
      return;
    }
    if (!record) {
      appendLine("Nothing to redo");
      tui.requestRender();
      return;
    }
    const view = turnViews.get(record);
    if (view) transcript.restoreAfter(view.mark, view.removed);
    if (record.prompt && input.getText() === record.prompt) {
      input.setText("");
      refreshInputBorder("");
    }
    if (record.restoreFilesOnRedo === false) {
      appendLine(
        "Redo: restored conversation (files left unchanged)",
        theme.tokens.success,
      );
    } else if (record.files.length > 0) {
      appendLine(
        `Redo: restored ${record.files.length} file(s)`,
        theme.tokens.success,
      );
    } else {
      appendLine(
        "Redo: restored conversation (file redo requires a git repository)",
        theme.tokens.success,
      );
    }
    tui.requestRender();
  }

  async function runUndoToHere(
    target: UndoRecord,
    restoreFiles: boolean,
  ): Promise<void> {
    if (activeTurnController !== null) {
      activeTurnController.abort();
      await waitForTurnCompletion();
    }
    let popped: UndoRecord[];
    try {
      popped = await undoManager.undoTo(session, target, { restoreFiles });
    } catch (err) {
      appendLine(
        `Undo failed: ${err instanceof Error ? err.message : String(err)}`,
        theme.tokens.error,
      );
      tui.requestRender();
      return;
    }
    if (popped.length === 0) {
      appendLine("Nothing to undo");
      tui.requestRender();
      return;
    }
    finishUndo(popped, restoreFiles);
  }

  async function promptBtwQuestion(): Promise<string | undefined> {
    return new Promise<string | undefined>((resolve) => {
      if (!interactive) {
        resolve(undefined);
        return;
      }
      uiModalOpen = true;
      closeOverlay();
      dropdownContainer.clear();
      const wrapper = new Container();
      wrapper.addChild(new Text(theme.tokens.accent("/btw")));
      wrapper.addChild(
        new Text(
          theme.tokens.dim("Ask a side question about the conversation"),
        ),
      );
      const editor = new Editor(tui, editorTheme, {});
      let settled = false;
      const finish = (value: string | undefined) => {
        if (settled) return;
        settled = true;
        removeInput();
        closeActiveOverlay = undefined;
        dropdownContainer.clear();
        uiModalOpen = false;
        tui.setFocus(input);
        tui.requestRender();
        resolve(value);
      };
      editor.onSubmit = (value: string) => {
        finish(value.trim() || undefined);
      };
      wrapper.addChild(editor);
      wrapper.addChild(
        new Text(theme.tokens.dim("Enter to submit · Esc to cancel")),
      );
      dropdownContainer.addChild(wrapper);
      tui.setFocus(editor);
      tui.requestRender();
      const removeInput = tui.addInputListener((data: string) => {
        if (matchesKey(data, Key.escape)) {
          finish(undefined);
          return { consume: true };
        }
        return undefined;
      });
      closeActiveOverlay = () => {
        removeInput();
        dropdownContainer.clear();
        uiModalOpen = false;
      };
    });
  }

  async function showBtwAnswer(
    question: string,
    answer: string,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      uiModalOpen = true;
      closeOverlay();
      dropdownContainer.clear();
      const wrapper = new Container();
      wrapper.addChild(new Text(theme.tokens.accent("/btw")));
      wrapper.addChild(
        new Text(theme.tokens.dim(question.replace(/\s+/g, " "))),
      );
      const body = new Container();
      body.addChild(
        new Markdown(
          answer.trim() || "(no answer)",
          0,
          0,
          markdownThemeFor(theme),
        ),
      );
      const scroll = new ScrollView(body, { follow: "none" });
      wrapper.addChild(scroll);
      wrapper.addChild(new Text(theme.tokens.dim("Enter/Esc to close")));
      dropdownContainer.addChild(wrapper);
      tui.requestRender();

      const removeInput = tui.addInputListener((data: string) => {
        if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) {
          removeInput();
          closeActiveOverlay = undefined;
          dropdownContainer.clear();
          uiModalOpen = false;
          tui.setFocus(input);
          tui.requestRender();
          resolve();
          return { consume: true };
        }
        return undefined;
      });
      closeActiveOverlay = () => {
        removeInput();
        dropdownContainer.clear();
        uiModalOpen = false;
      };
    });
  }

  async function runBtw(question: string): Promise<void> {
    if (!session) {
      appendLine("no active session", theme.tokens.error);
      tui.requestRender();
      return;
    }
    let q = question.trim();
    if (!q) {
      q = (await promptBtwQuestion()) ?? "";
      if (!q) {
        appendLine("usage: /btw <question>");
        tui.requestRender();
        return;
      }
    }
    // Show a loading overlay immediately so the side question is visible even
    // while a turn is running and the answer is still being generated.
    uiModalOpen = true;
    closeOverlay();
    dropdownContainer.clear();
    const loading = new Container();
    loading.addChild(new Text(theme.tokens.accent("/btw")));
    loading.addChild(new Text(theme.tokens.dim(q.replace(/\s+/g, " "))));
    loading.addChild(new Text(theme.tokens.dim("thinking… (Esc to cancel)")));
    dropdownContainer.addChild(loading);
    tui.requestRender();

    const controller = new AbortController();
    const previousExtensionSignal = activeExtensionSignal;
    activeExtensionSignal = controller.signal;

    const removeLoadingInput = tui.addInputListener((data: string) => {
      if (matchesKey(data, Key.escape)) {
        controller.abort();
        return { consume: true };
      }
      return undefined;
    });
    closeActiveOverlay = () => {
      removeLoadingInput();
      dropdownContainer.clear();
      uiModalOpen = false;
    };
    try {
      const answer = await runtime.generate(
        buildBtwPrompt(q),
        session,
        controller.signal,
      );
      await showBtwAnswer(q, answer);
    } catch (err) {
      closeOverlay();
      dropdownContainer.clear();
      uiModalOpen = false;
      appendLine(
        `atom-lite: ${err instanceof Error ? err.message : String(err)}`,
        theme.tokens.error,
      );
      tui.requestRender();
    } finally {
      removeLoadingInput();
      closeActiveOverlay = undefined;
      activeExtensionSignal = previousExtensionSignal;
    }
  }

  function changeDirectory(directory: string): void {
    if (activeTurnController !== null) {
      appendLine("finish the turn first", theme.tokens.error);
      tui.requestRender();
      return;
    }
    let resolved: string;
    try {
      resolved = realpathSync(resolve(directory));
      if (!statSync(resolved).isDirectory()) {
        appendLine(`cd: not a directory: ${directory}`, theme.tokens.error);
        tui.requestRender();
        return;
      }
    } catch {
      appendLine(`cd: no such directory: ${directory}`, theme.tokens.error);
      tui.requestRender();
      return;
    }
    try {
      process.chdir(resolved);
    } catch (err) {
      appendLine(
        `cd: ${err instanceof Error ? err.message : String(err)}`,
        theme.tokens.error,
      );
      tui.requestRender();
      return;
    }
    session.workspace = resolved;
    runtime.setWorkspace(resolved);
    sessionTrusted = false;
    refreshAutocompleteProvider();
    resetPendingAttachments();
    undoManager.clear(session);
    refreshStartupSummary();
    cwdLabel = headerLabel();
    const event = { type: "session_directory_changed", directory: resolved };
    if (session.appendDurableEvent) session.appendDurableEvent(event);
    else session.appendEvent?.(event);
    updateStatus();
    appendLine(`directory: ${resolved}`, theme.tokens.success);
    tui.requestRender();
  }

  function formatShellCommandResult(result: {
    code: number | null;
    signal: string | null;
    stdout: string;
    stderr: string;
    truncated: boolean;
    durationMs: number;
  }): string {
    const parts: string[] = [];
    parts.push(`exit_code: ${result.code ?? "null"}`);
    if (result.signal) parts.push(`signal: ${result.signal}`);
    if (result.truncated) parts.push("OUTPUT_TRUNCATED");
    parts.push(`duration_ms: ${result.durationMs}`);
    if (result.stdout) parts.push(`stdout:\n${result.stdout}`);
    if (result.stderr) parts.push(`stderr:\n${result.stderr}`);
    return parts.join("\n");
  }

  function formatBackgroundShellResult(task: BackgroundTask): string {
    const parts: string[] = [];
    parts.push(`status: ${task.status}`);
    parts.push(`exit_code: ${task.exitCode ?? "null"}`);
    if (task.signal) parts.push(`signal: ${task.signal}`);
    if (task.error) parts.push(`error: ${task.error}`);
    if (task.truncated) parts.push("OUTPUT_TRUNCATED");
    parts.push(`duration_ms: ${task.durationMs ?? 0}`);
    if (task.output) parts.push(`output:\n${task.output}`);
    if (task.outputPath) parts.push(`outputPath: ${task.outputPath}`);
    return parts.join("\n");
  }

  /** Run a shell command directly (shell mode / `!` prefix). */
  async function runShellCommand(command: string): Promise<void> {
    const start = Date.now();
    thinkingText?.end();
    thinkingText = null;
    finalizeText();
    const box = new ToolBox({
      id: `shell-${++shellBoxCounter}`,
      name: "bash",
      args: { command },
      theme,
    });
    box.setExpanded(expandTools);
    transcript.add(box);
    toolBoxes.push(box);
    toolBoxesById.set(box.id, box);
    const cap = 30000;
    let stdout = "";
    let stderr = "";
    let truncated = false;
    const append = (target: "out" | "err", chunk: Buffer) => {
      const s = chunk.toString("utf8");
      let accepted = s;
      if (target === "out") {
        if (stdout.length + s.length > cap) {
          truncated = true;
          accepted = s.slice(0, Math.max(0, cap - stdout.length));
          stdout += accepted;
        } else {
          stdout += s;
        }
      } else {
        if (stderr.length + s.length > cap) {
          truncated = true;
          accepted = s.slice(0, Math.max(0, cap - stderr.length));
          stderr += accepted;
        } else {
          stderr += s;
        }
      }
      if (accepted) {
        box.appendLive(accepted);
        tui.requestRender();
      }
    };
    type ShellOutcome =
      | {
          kind: "foreground";
          code: number | null;
          signal: string | null;
        }
      | { kind: "background"; task: BackgroundTask };
    try {
      const { shell, args, options } = shellInvocation(command, config.shell);
      const child = spawn(shell, args, {
        cwd: process.cwd(),
        env: process.env,
        detached: process.platform !== "win32",
        ...options,
      });
      const onStdout = (c: Buffer) => append("out", c);
      const onStderr = (c: Buffer) => append("err", c);
      child.stdout?.on("data", onStdout);
      child.stderr?.on("data", onStderr);
      let settled = false;
      let resolveExit!: (outcome: ShellOutcome) => void;
      const exit = new Promise<ShellOutcome>((resolve) => {
        resolveExit = resolve;
      });
      const timer = setTimeout(() => {
        terminateProcessTree(child, "SIGTERM");
        setTimeout(() => terminateProcessTree(child, "SIGKILL"), 1000).unref();
        settle({ kind: "foreground", code: null, signal: "SIGTERM" });
      }, 120000);
      timer.unref();
      const settle = (outcome: ShellOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveExit(outcome);
      };
      child.on("exit", (code, signal) =>
        settle({ kind: "foreground", code, signal }),
      );
      child.on("error", (err) => {
        if (!settled) {
          stderr = `COMMAND_FAILED: ${err instanceof Error ? err.message : String(err)}`;
        }
        settle({ kind: "foreground", code: null, signal: null });
      });
      const handoffToBackground = (): boolean => {
        if (settled) return false;
        child.stdout?.removeAllListeners("data");
        child.stderr?.removeAllListeners("data");
        try {
          const task = backgroundTasks.adopt(
            command,
            child,
            stdout + stderr,
            start,
            {
              onComplete: (settled) => {
                box.setResult(formatBackgroundShellResult(settled), {
                  isError: settled.status !== "completed",
                });
                appendLine(
                  `background task ${settled.id}: ${settled.status} (exit ${settled.exitCode ?? "null"})`,
                  theme.tokens.dim,
                );
                tui.requestRender();
              },
            },
          );
          box.setResult(
            `moved to background: ${task.id}\noutputPath: ${task.outputPath ?? "(none)"}`,
          );
          appendLine(
            `moved shell command to background: ${task.id}`,
            theme.tokens.dim,
          );
          settle({ kind: "background", task });
          return true;
        } catch (err) {
          child.stdout?.on("data", onStdout);
          child.stderr?.on("data", onStderr);
          throw err;
        }
      };
      const unregister =
        backgroundTasks.registerForegroundShell(handoffToBackground);
      let outcome: ShellOutcome;
      try {
        outcome = await exit;
      } finally {
        unregister();
      }
      if (outcome.kind === "background") {
        cwdLabel = headerLabel();
        updateStatus();
        tui.requestRender();
        return;
      }
      const content = formatShellCommandResult({
        code: outcome.code,
        signal: outcome.signal,
        stdout,
        stderr,
        truncated,
        durationMs: Date.now() - start,
      });
      box.setResult(content, {
        isError: !(outcome.code === 0 && !outcome.signal && !stderr),
      });
    } catch (err) {
      box.setResult(
        `shell error: ${err instanceof Error ? err.message : String(err)}`,
        { isError: true },
      );
    }
    cwdLabel = headerLabel();
    updateStatus();
  }

  function updateStatus(): void {
    const usage = runtime.getContextUsage();
    const cum = runtime.getCumulativeUsage();
    const activeVariant = clampVariant(currentModelCapabilities, variantId);
    statusBar.setParts({
      left: `${provider.id}/${currentModelLabel()}`,
      cwd: cwdLabel,
      variant: activeVariant ? `variant: ${activeVariant}` : undefined,
      mode: currentMode,
      bashOnly: currentBashOnly,
      agent: runtime.getPersona()?.name ?? "default",
      activity: activity.text(),
      subagents: backgroundTasks
        .list()
        .filter((task) => task.type === "subagent" && task.status === "running")
        .length,
    });
    footer.setParts({
      used: usage.used,
      window: usage.window,
      percent: usage.percent ?? null,
      reasoning: currentModelCapabilities?.reasoning === true,
      variant: activeVariant,
      autoCompact: true,
      cumulativeInput: cum.input,
      cumulativeOutput: cum.output,
      cumulativeCacheRead: cum.cacheRead,
      cumulativeCacheWrite: cum.cacheWrite,
      cumulativeCost: cum.cost,
      cacheHitRate: cum.cumulativeCacheHitRate,
    });
    tui.requestRender();
  }

  function applyBashOnly(enabled: boolean): void {
    currentBashOnly = enabled;
    runtime.setBashOnly(enabled);
  }

  function resetBashOnly(): void {
    applyBashOnly(config.runtime.bashOnly);
  }

  async function showUsage(): Promise<void> {
    const summary = buildSessionUsageSummary(session.events ?? [], {
      currentProvider: provider.id,
      currentModel: currentModelLabel(),
      includeProvider: provider.id,
    });
    const quotas: Record<string, ProviderUsageState> = {};
    for (const section of summary.providers) {
      quotas[section.provider] = hasQuotaEndpoint(section.provider)
        ? { status: "loading" }
        : { status: "unsupported" };
    }
    const render = () =>
      formatSessionUsage(summary, {
        currentProvider: provider.id,
        quotas,
      });
    const block = new Markdown(render(), 0, 0, markdownThemeFor(theme), {
      color: theme.tokens.text,
    });
    transcript.add(block);
    tui.requestRender();
    await Promise.all(
      summary.providers.map(async (section) => {
        const slug = section.provider;
        if (!hasQuotaEndpoint(slug)) return;
        const preset = getPreset(slug);
        const pcfg = profileConfig(slug);
        const apiKey = resolveApiKey(slug, {
          apiKeyEnv:
            (typeof pcfg?.apiKeyEnv === "string" ? pcfg.apiKeyEnv : null) ??
            preset?.keyEnv ??
            null,
          inline: typeof pcfg?.apiKey === "string" ? pcfg.apiKey : null,
        });
        quotas[slug] = await fetchProviderUsage(slug, {
          apiKey: apiKey ?? undefined,
        });
      }),
    );
    block.setText(render());
    tui.requestRender();
  }

  function syncGoalPanel(): void {
    goalPanel.setState(runtime.getGoal());
    updateStatus();
    tui.requestRender();
  }

  function currentModelLabel(): string {
    return modelOverride ?? provider.model ?? "default";
  }

  function applyTheme(name: string, persist: boolean): void {
    themeName = name;
    theme = resolveTheme(name, {
      noColor,
      env: process.env,
      scheme: terminalScheme,
    });
    banner.setTheme(theme);
    startupSummary?.setTheme(theme);
    transcript.setTheme(theme);
    thinkingText?.setTheme(theme);
    statusBar.setTheme(theme);
    configWarning.setTheme(theme);
    goalPanel.setTheme(theme);
    subagentTranscriptView?.setTheme(theme);
    activity.setTheme(theme);
    for (const box of toolBoxes) box.setTheme(theme);
    if (persist) {
      try {
        saveTheme(name);
      } catch (err) {
        appendLine(
          `warning: could not persist theme: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    updateStatus();
    tui.requestRender();
  }

  async function refreshContextWindow(): Promise<void> {
    const profile = provider.id;
    const model = currentModelLabel();
    const pcfg = profileConfig(profile);
    const caps = capabilityOptions(profile, model);
    let liveMetadata: unknown;
    if (typeof provider.getModelInfo === "function") {
      try {
        liveMetadata = await provider.getModelInfo.call(provider);
      } catch {
        // Keep the catalog resolution when the provider probe fails.
      }
    }
    currentLiveMetadata = liveMetadata;
    const resolved = resolveModelCapabilities(profile, model, {
      profileContextWindow:
        typeof pcfg?.contextWindow === "number"
          ? pcfg.contextWindow
          : undefined,
      ...caps,
      liveMetadata,
    });
    currentModelCapabilities = resolved;
    runtime.setVariants(resolved.variants ?? []);
    runtime.setContextWindow(resolved.contextWindow);
    runtime.setSupportsVision(resolved.supportsVision);
    if (tuiReady) updateStatus();
  }

  function refreshInputBorder(draft?: string): void {
    const shellActive = shellMode || isShellDraft(draft ?? input.getText());
    const kind = borderKind(shellActive, variantId);
    currentBorderColor =
      kind === "shell"
        ? (s: string) => theme.tokens.error(s)
        : kind === "warning"
          ? (s: string) => theme.tokens.warning(s)
          : kind === "border"
            ? (s: string) => theme.tokens.border(s)
            : (s: string) => theme.tokens.accent(s);
  }

  function setVariantBorderColor(_id: string | undefined): void {
    refreshInputBorder();
  }

  function applyModelVariant(
    profile: string,
    model: string,
    requested: string,
  ): void {
    const resolved = resolveModelCapabilities(profile, model, {
      profileContextWindow: profileConfig(profile)?.contextWindow as
        number | undefined,
      ...capabilityOptions(profile, model),
    });
    variantId = clampVariant(resolved, requested) ?? DEFAULT_VARIANT_ID;
    runtime.setVariants(resolved.variants ?? []);
    runtime.setVariant(variantId);
    if (!serveMode) {
      setVariantBorderColor(variantId);
      updateStatus();
    }
  }

  function applyModelVariantDefault(profile: string, model: string): void {
    const key = `${profile}/${model}`;
    applyModelVariant(profile, model, config.modelVariants?.[key] ?? variantId);
  }

  function applyProviderModelLive(profile: string, model: string): boolean {
    const pcfg = ensureProfile(profile);
    if (!pcfg) return false;
    pcfg.model = model;
    config.defaultProvider = profile;
    modelByProvider.set(profile, model);
    modelOverride = model;
    provider = createProvider(config, profile, model);
    runtime.switchModel(provider, model);
    return true;
  }

  async function prepareSessionSelection(): Promise<void> {
    await restoreSessionSelection();
    if (
      !session.events.some((event) =>
        ["provider_selected", "model_switched", "variant_selected"].includes(
          event.type,
        ),
      )
    ) {
      session.appendEvent?.({
        type: "provider_selected",
        provider: provider.id,
        model: currentModelLabel(),
        variant: variantId,
      });
    }
  }

  async function restoreSessionSelection(
    resetMissingSelection = false,
  ): Promise<void> {
    const saved = sessionSelectionFromEvents(session.events);
    let switched = false;
    if (saved.provider && saved.provider !== provider.id) {
      if (profileConfig(saved.provider) || getPreset(saved.provider)) {
        const configured = profileConfig(saved.provider)?.model;
        const model =
          saved.model ??
          modelByProvider.get(saved.provider) ??
          (typeof configured === "string" ? configured : currentModelLabel());
        switched = applyProviderModelLive(saved.provider, model);
      }
    } else if (saved.model && saved.model !== currentModelLabel()) {
      switched = applyProviderModelLive(provider.id, saved.model);
    } else if (resetMissingSelection && !saved.model) {
      const configured = profileConfig(provider.id)?.model;
      const fallback =
        startupModelByProvider.get(provider.id) ??
        (typeof configured === "string" ? configured : undefined);
      if (fallback && fallback !== currentModelLabel()) {
        switched = applyProviderModelLive(provider.id, fallback);
      }
    }
    if (switched) await refreshContextWindow();
    if (saved.variant) {
      applyModelVariant(provider.id, currentModelLabel(), saved.variant);
    } else if (resetMissingSelection) {
      const key = `${provider.id}/${currentModelLabel()}`;
      applyModelVariant(
        provider.id,
        currentModelLabel(),
        config.modelVariants?.[key] ?? DEFAULT_VARIANT_ID,
      );
    }
  }

  // Resolve the initial model's window off the startup path; the live
  // metadata probe updates the runtime window when it lands.
  void refreshContextWindow();
  applyModelVariantDefault(provider.id, currentModelLabel());
  await prepareSessionSelection();

  for (const loaded of extensionLoader.loadedExtensions()) {
    for (const [name, provider] of loaded.registries?.providers ?? new Map()) {
      const cfg = (provider as any)?.config ?? {};
      const models = Array.isArray(cfg.models)
        ? cfg.models.map((m: any) => m.id ?? m.name).filter(Boolean)
        : [];
      if (models.length > 0) {
        modelCache.set(name, { models, at: Date.now() });
      }
    }
  }

  function profileConfig(profile: string): Record<string, unknown> | undefined {
    return (config.providers as Record<string, unknown>)[profile] as
      Record<string, unknown> | undefined;
  }

  /** Preset capability defaults plus the user's `modelOverrides` for one model. */
  function capabilityOptions(profile: string, model: string) {
    const pcfg = profileConfig(profile);
    return {
      presetDefaults: presetModelDefaults(profile, model),
      override: config.modelOverrides?.[`${profile}/${model}`],
      profileSupportsVision:
        typeof pcfg?.supportsVision === "boolean"
          ? pcfg.supportsVision
          : undefined,
    };
  }

  /** Ensure a preset profile exists in the in-memory config. */
  function ensureProfile(profile: string): Record<string, unknown> | undefined {
    let pcfg = profileConfig(profile);
    if (pcfg) return pcfg;
    const preset = getPreset(profile);
    if (!preset) return undefined;
    pcfg = materializeProviderConfig(preset);
    (config.providers as Record<string, unknown>)[profile] = pcfg;
    saveProviderSelection(profile, pcfg);
    return pcfg;
  }

  function modelsFor(profile: string): string[] {
    const cached = modelCache.get(profile);
    if (cached) return cached.models;
    const pcfg = profileConfig(profile);
    const preset = getPreset(profile);
    const fallback = [
      ...(preset?.fallbackModels ?? []),
      ...(pcfg?.model ? [String(pcfg.model)] : []),
    ];
    return [...new Set(fallback.filter(Boolean))];
  }

  function buildModelItems(): PickerItem[] {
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
    const items: PickerItem[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      let pcfg = profileConfig(name);
      if (!pcfg) {
        const preset = getPreset(name);
        if (!preset) continue;
        // Materialize env/credential-only presets in memory so they appear in
        // the picker without being written to disk until the user picks one.
        pcfg = materializeProviderConfig(preset);
        (config.providers as Record<string, unknown>)[name] = pcfg;
      }
      for (const model of modelsFor(name)) {
        const value = `${name}\u0000${model}`;
        if (seen.has(value)) continue;
        seen.add(value);
        const isCurrent = name === provider.id && model === currentModelLabel();
        const resolved =
          isCurrent && currentModelCapabilities
            ? currentModelCapabilities
            : resolveModelCapabilities(name, model, {
                profileContextWindow:
                  typeof pcfg?.contextWindow === "number"
                    ? pcfg.contextWindow
                    : undefined,
                ...capabilityOptions(name, model),
              });
        items.push({
          value,
          label: `${model}${isCurrent ? "  (current)" : ""}`,
          description: `${providerLabel(name)} · ${modelFacts(resolved)}`,
        });
      }
    }
    return items;
  }

  const modelRefreshInFlight = new Map<string, Promise<void>>();

  function refreshModelCache(
    names: string[],
    onUpdate: (pending: number) => void,
  ): void {
    if (names.length === 0) return;
    const pending = new Set(names);
    for (const name of names) {
      const refresh =
        modelRefreshInFlight.get(name) ??
        listModelsForProvider(config, name).then((models) => {
          if (models.length) {
            const configured = profileConfig(name)?.model;
            modelCache.set(name, {
              models: [
                ...new Set([
                  ...(configured ? [String(configured)] : []),
                  ...models,
                ]),
              ],
              at: Date.now(),
            });
          }
        });
      modelRefreshInFlight.set(name, refresh);
      void refresh.finally(() => {
        if (modelRefreshInFlight.get(name) === refresh) {
          modelRefreshInFlight.delete(name);
        }
        pending.delete(name);
        onUpdate(pending.size);
      });
    }
  }

  /** Providers whose model list is missing or older than the cache TTL. */
  function providersNeedingRefresh(names: string[]): string[] {
    return names.filter((name) => {
      const cached = modelCache.get(name);
      return !cached || Date.now() - cached.at >= MODEL_CACHE_TTL_MS;
    });
  }

  async function switchToModel(profile: string, model: string): Promise<void> {
    if (!applyProviderModelLive(profile, model)) {
      appendLine(`unknown provider: ${profile}`);
      return;
    }
    await refreshContextWindow();
    applyModelVariantDefault(profile, model);
    session.appendEvent?.({
      type: "model_switched",
      provider: profile,
      model,
      variant: variantId,
    });
    if (variantIds(currentModelCapabilities).length === 0) {
      appendLine("no variants available for this model");
    }
    await commitModelSelection(profile, model, (message) => {
      appendLine(`warning: could not persist model choice: ${message}`);
    });
  }

  /** Interpret `/model` arguments: bare model, provider/model, or provider. */
  function switchModelTarget(target: string): void {
    const rest = target.trim();
    if (!rest) {
      openModelPicker();
      return;
    }
    const knownModels = modelsFor(provider.id);
    if (knownModels.includes(rest)) {
      void switchToModel(provider.id, rest);
      return;
    }
    const slash = rest.indexOf("/");
    if (slash > 0) {
      const profile = rest.slice(0, slash);
      const model = rest.slice(slash + 1);
      if (profileConfig(profile) || getPreset(profile)) {
        void switchToModel(profile, model);
        return;
      }
    }
    if (profileConfig(rest) || getPreset(rest)) {
      ensureProfile(rest);
      const pcfg = profileConfig(rest);
      void switchToModel(
        rest,
        String(pcfg?.model ?? modelOverride ?? "default"),
      );
      return;
    }
    void switchToModel(provider.id, rest);
  }

  function openModelPicker(): void {
    const names = availableProviderNames(config);
    if (!names.includes(provider.id) && profileConfig(provider.id)) {
      names.unshift(provider.id);
    }
    uiModalOpen = true;
    const picker = openSearchablePicker({
      tui,
      container: dropdownContainer,
      title: "Select model",
      theme,
      items: buildModelItems(),
      maxVisible: 15,
      onSelect: (item) => {
        uiModalOpen = false;
        const sep = item.value.indexOf("\u0000");
        const profile = item.value.slice(0, sep);
        const model = item.value.slice(sep + 1);
        void switchToModel(profile, model);
      },
      onCancel: () => {
        uiModalOpen = false;
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = picker.close;
    const stale = providersNeedingRefresh(names);
    if (stale.length) {
      picker.setStatus(
        `loading live models from ${stale.length} provider${stale.length === 1 ? "" : "s"}…`,
      );
      refreshModelCache(stale, (pending) => {
        picker.setStatus(
          pending > 0
            ? `loading live models from ${pending} provider${pending === 1 ? "" : "s"}…`
            : "",
        );
        picker.updateItems(buildModelItems());
      });
    }
  }

  function providerItems(): PickerItem[] {
    return allProviderPresets().map((preset) => {
      const configured = Boolean(profileConfig(preset.id));
      const key = preset.requiresKey
        ? resolveApiKey(preset.id, { apiKeyEnv: preset.keyEnv })
        : null;
      const status = !preset.requiresKey
        ? preset.local
          ? "local · no key"
          : "no key"
        : key
          ? "key saved"
          : preset.keyEnv
            ? `needs key (${preset.keyEnv})`
            : "needs key";
      return {
        value: preset.id,
        label: `${configured ? "✓ " : "  "}${preset.label}`,
        description: `${preset.description} · ${status}`,
      };
    });
  }

  async function activateProviderCore(
    preset: ProviderPreset,
    models?: string[],
  ): Promise<string | undefined> {
    const existing = profileConfig(preset.id);
    const pcfg = materializeProviderConfig(preset, existing);
    (config.providers as Record<string, unknown>)[preset.id] = pcfg;
    config.defaultProvider = preset.id;
    saveProviderSelection(preset.id, pcfg, { defaultProvider: preset.id });
    if (models?.length) {
      modelCache.set(preset.id, {
        models: [...new Set([String(pcfg.model), ...models])],
        at: Date.now(),
      });
    }
    const chosen = modelByProvider.get(preset.id) ?? String(pcfg.model);
    if (!applyProviderModelLive(preset.id, chosen)) return undefined;
    await refreshContextWindow();
    applyModelVariantDefault(preset.id, chosen);
    session.appendEvent?.({
      type: "provider_selected",
      provider: preset.id,
      model: chosen,
      variant: variantId,
    });
    return chosen;
  }

  async function activateProvider(
    preset: ProviderPreset,
    models?: string[],
  ): Promise<void> {
    const chosen = await activateProviderCore(preset, models);
    if (!chosen) return;
    appendLine(`provider: ${preset.label} (${preset.id}) · model: ${chosen}`);
  }

  function closeApiKeyPrompt(): void {
    closeOverlay();
    dropdownContainer.clear();
    uiModalOpen = false;
    tui.setFocus(input);
    tui.requestRender();
  }

  function promptForApiKey(
    preset: ProviderPreset,
    existingKey: string | null,
  ): void {
    uiModalOpen = true;
    closeOverlay();
    dropdownContainer.clear();
    const wrapper = new Container();
    wrapper.addChild(new Text(theme.tokens.accent(`${preset.label} API key`)));
    if (preset.keyUrl)
      wrapper.addChild(
        new Text(theme.tokens.dim(`create one: ${preset.keyUrl}`)),
      );
    if (existingKey)
      wrapper.addChild(
        new Text(
          theme.tokens.dim("a key is already saved — press Enter to keep it"),
        ),
      );
    const secret = new SecretInput(
      "API key",
      existingKey ? "hidden (Enter keeps saved key)" : "paste key (hidden)",
    );
    const status = new Text("");
    wrapper.addChild(secret);
    wrapper.addChild(status);
    dropdownContainer.addChild(wrapper);
    tui.setFocus(secret);
    tui.requestRender();

    let busy = false;
    secret.onCancel = () => {
      if (busy) return;
      closeApiKeyPrompt();
      appendLine(`cancelled ${preset.label} setup`);
    };
    secret.onSubmit = async (value: string) => {
      if (busy) return;
      const key = value.trim();
      if (!key) {
        if (existingKey) {
          closeApiKeyPrompt();
          try {
            activateProvider(preset);
          } catch (err) {
            appendLine(
              `could not activate ${preset.label}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          return;
        }
        status.setText(theme.tokens.dim("an API key is required"));
        tui.requestRender();
        return;
      }
      busy = true;
      status.setText(theme.tokens.dim("validating key…"));
      tui.requestRender();
      await new Promise((r) => setImmediate(r));
      const probe = await probeApiKey(preset, key);
      if (probe.invalid) {
        busy = false;
        status.setText(theme.tokens.error(`✗ key rejected by ${preset.label}`));
        secret.reset();
        tui.requestRender();
        return;
      }
      try {
        saveApiKey(preset.id, key);
      } catch (err) {
        busy = false;
        status.setText(
          theme.tokens.error(
            `✗ could not save key: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        tui.requestRender();
        return;
      }
      closeApiKeyPrompt();
      if (!probe.ok) {
        appendLine(
          `warning: could not verify ${preset.label} key (${probe.error ?? "network error"}); saved anyway`,
        );
      }
      try {
        activateProvider(preset, probe.models);
      } catch (err) {
        appendLine(
          `could not activate ${preset.label}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };
  }

  function startProviderSetup(profile: string): void {
    const preset = getPreset(profile);
    if (!preset) {
      appendLine(`unknown provider: ${profile}`);
      return;
    }
    if (!preset.requiresKey) {
      try {
        activateProvider(preset);
      } catch (err) {
        appendLine(
          `could not activate ${preset.label}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }
    const existingKey = resolveApiKey(preset.id, { apiKeyEnv: preset.keyEnv });
    promptForApiKey(preset, existingKey);
  }

  function openProviderPicker(): void {
    uiModalOpen = true;
    const picker = openSearchablePicker({
      tui,
      container: dropdownContainer,
      title: "Select provider",
      theme,
      items: providerItems(),
      maxVisible: 12,
      onSelect: (item) => {
        uiModalOpen = false;
        startProviderSetup(item.value);
      },
      onCancel: () => {
        uiModalOpen = false;
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = picker.close;
  }

  function variantDescription(id: string): string {
    if (id === DEFAULT_VARIANT_ID) return "provider default";
    const settings = currentModelCapabilities?.variants?.find(
      (variant) => variant.id === id,
    )?.settings;
    if (settings?.reasoning === false) return "no reasoning";
    const effort = settings?.reasoningEffort;
    if (typeof effort === "string") return `effort: ${effort}`;
    const budget = settings?.reasoningBudget;
    if (typeof budget === "number") return `budget: ${budget} tokens`;
    return "reasoning enabled";
  }

  function openVariantPicker(): void {
    const ids = variantIds(currentModelCapabilities);
    if (ids.length === 0) {
      appendLine("no variants available for this model");
      return;
    }
    uiModalOpen = true;
    const picker = openSearchablePicker({
      tui,
      container: dropdownContainer,
      title: "Select variant",
      theme,
      items: ids.map((id) => ({
        value: id,
        label: id,
        description: variantDescription(id),
      })),
      maxVisible: Math.max(3, ids.length),
      initialValue: variantId,
      onSelect: (item) => {
        uiModalOpen = false;
        setVariantTarget(item.value);
      },
      onCancel: () => {
        uiModalOpen = false;
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = picker.close;
    picker.setStatus("applies to the next turn");
  }

  function persistVariantChoice(variant: string): void {
    const key = `${provider.id}/${currentModelLabel()}`;
    config.modelVariants[key] = variant;
    try {
      saveModelVariant(key, variant, {
        ephemeral: extensionProviderNames.has(provider.id),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (serveMode) {
        process.stderr.write(
          `atom-lite: could not persist variant choice: ${message}\n`,
        );
      } else {
        appendLine(`warning: could not persist variant choice: ${message}`);
      }
    }
  }

  function setVariantTarget(requested: string): void {
    if (rejectVariantChange(() => activeTurnController !== null, appendLine)) {
      return;
    }
    const active = clampVariant(
      currentModelCapabilities,
      requested === "off" ? "none" : requested,
    );
    if (active === undefined) {
      appendLine("no variants available for this model");
      return;
    }
    variantId = active;
    runtime.setVariant(active);
    setVariantBorderColor(active);
    session.appendEvent?.({
      type: "variant_selected",
      provider: provider.id,
      model: currentModelLabel(),
      variant: active,
    });
    persistVariantChoice(active);
    updateStatus();
    appendLine(`variant: ${active}`);
  }

  function setCodeModeTarget(arg: string): void {
    const describe = (mode: string): string =>
      mode === "direct" ? "off (direct)" : `on (${mode})`;
    const current = runtime.codeModeSurface();
    const normalized = arg.trim().toLowerCase();
    if (normalized === "status") {
      appendLine(`codemode: ${describe(current)}`);
      return;
    }
    let next: "direct" | "hybrid" | "execute";
    if (normalized === "" || normalized === "toggle") {
      next = current === "direct" ? "hybrid" : "direct";
    } else if (normalized === "on") {
      next = "hybrid";
    } else if (normalized === "off") {
      next = "direct";
    } else if (
      normalized === "direct" ||
      normalized === "hybrid" ||
      normalized === "execute"
    ) {
      next = normalized;
    } else {
      appendLine(
        `unknown codemode mode: ${arg} (usage: /codemode [on|off|direct|hybrid|execute|status])`,
      );
      return;
    }
    if (activeTurnController !== null) {
      appendLine("cannot change codemode while a turn is running");
      return;
    }
    runtime.setCodeModeMode(next);
    // In-memory only: subagent runtimes inherit the surface without writing
    // the user's config file.
    config.runtime.codeMode = {
      ...(config.runtime.codeMode ?? {}),
      enabled: true,
      mode: next,
    };
    appendLine(`codemode: ${describe(next)} — applies next turn`);
  }

  function themePickerItems(): PickerItem[] {
    return themeNames().map((name) => ({
      value: name,
      label: name,
      description: themeLabel(name),
    }));
  }

  function setThemeTarget(name: string): void {
    if (!themeNames().includes(name)) {
      appendLine(
        `unknown theme: ${name} (available: ${themeNames().join(", ")})`,
      );
      return;
    }
    applyTheme(name, true);
    appendLine(`theme: ${themeLabel(name)}`);
  }

  function openThemePicker(): void {
    uiModalOpen = true;
    const original = themeName;
    const picker = openSearchablePicker({
      tui,
      container: dropdownContainer,
      title: "Select theme",
      theme,
      items: themePickerItems(),
      maxVisible: 4,
      initialValue: themeName,
      onPreview: (item) => applyTheme(item.value, false),
      onSelect: (item) => {
        uiModalOpen = false;
        setThemeTarget(item.value);
      },
      onCancel: () => {
        uiModalOpen = false;
        applyTheme(original, false);
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = picker.close;
  }

  function agentPickerItems(): PickerItem[] {
    const active = runtime.getPersona()?.name;
    return agentReg.primary().map((agent) => ({
      value: agent.name,
      label: `${agent.name === active ? "* " : "  "}${agent.name}`,
      description: agent.description,
    }));
  }

  function openAgentPicker(): void {
    agentReg = new DefaultAgentRegistry(process.cwd(), {
      projectTrusted: isProjectTrusted(process.cwd()),
    });
    const activeName = runtime.getPersona()?.name;
    if (activeName && !agentReg.get(activeName)) {
      runtime.setPersona(undefined);
      updateStatus();
    }
    uiModalOpen = true;
    const picker = openSearchablePicker({
      tui,
      container: dropdownContainer,
      title: "Select agent",
      theme,
      items: agentPickerItems(),
      maxVisible: 15,
      initialValue: runtime.getPersona()?.name,
      onSelect: (item) => {
        uiModalOpen = false;
        const persona = agentReg.get(item.value);
        if (!persona) {
          appendLine(`unknown agent: ${item.value}`);
          return;
        }
        runtime.setPersona(persona);
        appendLine(
          `agent: ${persona.name}${persona.description ? ` — ${persona.description}` : ""}`,
        );
        updateStatus();
      },
      onCancel: () => {
        uiModalOpen = false;
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = picker.close;
  }

  async function loadSkill(name: string, extra: string): Promise<boolean> {
    const registry = cachedSkillRegistry();
    const content = registry.load(name);
    if (!content) {
      appendLine(`skill not found: ${name}`);
      return false;
    }
    let mark: Component | undefined;
    let box: InstanceType<typeof UserBox> | undefined;
    if (extra) ({ mark, box } = markTurnStart(extra));
    session.appendMessage({ role: "system", content });
    if (typeof session.appendEvent === "function") {
      session.appendEvent({ type: "skill_loaded", name });
    }
    try {
      await (session as any).flush?.();
    } catch {
      // Best effort.
    }
    appendLine(`Loaded skill: ${name}`, theme.tokens.dim);
    if (extra) {
      await runTurn(extra, Date.now(), { mark, prompt: extra, box });
    }
    return true;
  }

  const commandContext: CommandContext = {
    get session() {
      return session;
    },
    runtime,
    approvals,
    appendLine,
    clearContent: () => {
      session.messages.length = 0;
      finalizeText();
      transcript.reset();
      toolBoxes.length = 0;
      toolBoxesById.clear();
      tui.requestRender();
    },
    newSession: async () => {
      if (activeTurnController !== null) {
        appendLine(
          "cannot switch sessions while a turn is running",
          theme.tokens.error,
        );
        tui.requestRender();
        return;
      }
      try {
        await session.flush?.();
      } catch (err) {
        appendLine(
          `could not flush session before switching: ${err instanceof Error ? err.message : String(err)}`,
          theme.tokens.error,
        );
        tui.requestRender();
        return;
      }
      const next = store.create(process.cwd(), provider.id);
      session.releaseLock?.();
      session = next;
      resetPendingAttachments();
      syncBackgroundTasks();
      sessionTrusted = false;
      session.messages.length = 0;
      finalizeText();
      transcript.reset();
      toolBoxes.length = 0;
      toolBoxesById.clear();
      runtime.resetContextUsage();
      runtime.resetSessionState(session);
      resetBashOnly();
      syncGoalPanel();
    },
    updateStatus,
    runDoctor,
    runMcp,
    runTelemetry: (args: string) =>
      runTelemetryCommand(args, {
        config: telemetryConfig,
        identity: telemetryIdentity,
        emitter: telemetry,
        queue: telemetryQueue,
        write: (line) => appendLine(line),
      }),
    runCompact,
    runUpdate,
    runExport,
    openModelPicker,
    openProviderPicker,
    openVariantPicker,
    openThemePicker,
    openAgentPicker,
    openSessionsPicker,
    openTreeSelector: () => openTreeSelectorFlow(),
    openForkSelector: () => openForkSelectorFlow(),
    cloneCurrentLeaf: () => cloneCurrentLeafFlow(),
    navigateTree: (entryId, options) => navigateTreeEntry(entryId, options),
    showUsage,
    openKeybindings: () => {
      const path = defaultUserConfigPath();
      appendLine(`keybindings config: ${path}`);
      const editor = process.env.EDITOR || process.env.VISUAL;
      if (editor) {
        try {
          spawn(editor, [path], { stdio: "inherit" });
        } catch (error) {
          appendLine(
            `could not open editor: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else if (process.platform === "linux") {
        try {
          spawn("xdg-open", [path], {
            detached: true,
            stdio: "ignore",
          }).unref();
        } catch {
          // Best effort.
        }
      }
      tui.requestRender();
    },
    appendShortcuts: () => {
      thinkingText?.end();
      thinkingText = null;
      finalizeText();
      transcript.add(
        new ShortcutTable(
          theme,
          buildShortcutRows((config as any).keybindings ?? {}),
        ),
      );
      tui.requestRender();
    },
    searchSessions: searchSessionsInStore,
    renameSession,
    listTools: (query) => toolControl.list(query),
    setToolEnabled: setToolEnabledFromUi,
    toggleTool: toggleToolFromUi,
    resetTools: resetToolsFromUi,
    openToolsPicker: () => openToolsPickerFlow(),
    openSubagentsPicker: () => openSubagentPicker(),
    attachFile: attachFileFromCommand,
    listExtensions: () => {
      const report = extensionLoader.report();
      if (report.length === 0) return "No extensions discovered.";
      return report
        .map((ext) => {
          const origin = ext.origin
            ? `${ext.source}:${ext.origin}`
            : ext.source;
          const version = ext.version ? `v${ext.version}` : "-";
          const counts = `${ext.toolCount} tools / ${ext.commandCount} commands`;
          const error = ext.error ? `\t${ext.error}` : "";
          const warning = ext.warnings?.length
            ? `\twarning: ${ext.warnings.join("; ")}`
            : "";
          return `${ext.id}\t${origin}\t${version}\t${ext.status}\t${counts}\t${ext.entryPath}${error}${warning}`;
        })
        .join("\n");
    },
    extensionDoctor: () => extensionLoader.doctor(),
    extensionDoctorJson: () => extensionLoader.doctorJson(),
    reloadExtensions,
    setProjectTrust: (decision) => {
      if (decision === "allow") {
        trustProject(process.cwd());
        appendLine("project trusted; run /reload to apply");
      } else if (decision === "deny") {
        denyProject(process.cwd());
        appendLine("project denied; run /reload to apply");
      } else {
        untrustProject(process.cwd());
        appendLine("project trust reset (undecided); run /reload to apply");
      }
      appendLine(
        `current status: ${
          isProjectDenied(process.cwd())
            ? "denied"
            : isProjectTrusted(process.cwd())
              ? "trusted"
              : "undecided"
        }`,
      );
    },
    switchModel: switchModelTarget,
    startProviderSetup,
    setVariant: setVariantTarget,
    setCodeMode: setCodeModeTarget,
    isBashOnly: () => currentBashOnly,
    setBashOnly: applyBashOnly,
    isLspEnabled: () => lspApi.lspEnabled(),
    setLspEnabled: setLspEnabledFromUi,
    setTheme: setThemeTarget,
    listSkills: () =>
      cachedSkillRegistry()
        .list()
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
        })),
    loadSkill,
    listAgents: () => {
      // Rescan so deleted or newly added personas are reflected immediately.
      agentReg = new DefaultAgentRegistry(process.cwd(), {
        projectTrusted: isProjectTrusted(process.cwd()),
      });
      const activeName = runtime.getPersona()?.name;
      if (activeName && !agentReg.get(activeName)) {
        runtime.setPersona(undefined);
        updateStatus();
      }
      const active = runtime.getPersona()?.name;
      return agentReg.list().map((agent) => ({
        name: agent.name,
        description: agent.description,
        mode: agent.mode,
        active: agent.name === active,
      }));
    },
    activateAgent: (name) => {
      agentReg = new DefaultAgentRegistry(process.cwd(), {
        projectTrusted: isProjectTrusted(process.cwd()),
      });
      const persona = agentReg.get(name);
      if (!persona) {
        appendLine(`unknown agent: ${name}`);
        return;
      }
      runtime.setPersona(persona);
      appendLine(
        `agent: ${persona.name}${persona.description ? ` — ${persona.description}` : ""}`,
      );
      updateStatus();
    },
    runTurn,
    steer: async (text) => {
      const message = text.trim();
      if (!message) {
        appendLine("usage: /steer <message>");
        return;
      }
      if (activeTurnController) {
        steeringQueue.push(message);
        trackQueued(recallStack, messageQueue, steeringQueue, "steer", message);
        appendLine(`steering: ${message}`, theme.tokens.dim);
      } else {
        const { mark, box } = markTurnStart(message, 2);
        await runTurn(message, Date.now(), { mark, prompt: message, box });
      }
      tui.requestRender();
    },
    runUndo,
    runRedo,
    runBtw,
    changeDirectory,
    isTurnActive: () => activeTurnController !== null,
    requestExit: () => {
      attention.setActive(false);
      void closeInteractiveSession(
        extensionLoader,
        () =>
          endTelemetry()
            .then(() => lspApi.shutdownLsp())
            .finally(() =>
              mcpManager.close().finally(() => {
                tui.stop();
              }),
            ),
        (code) => process.exit(code),
      );
    },
  };

  function restoreTranscript(next: any): void {
    finalizeText();
    transcript.reset();
    // Drop stale references so toggles only affect the resumed transcript.
    toolBoxes.length = 0;
    toolBoxesById.clear();
    thinkingText?.end();
    thinkingText = null;
    banner.setTheme(theme);
    startupSummary?.setTheme(theme);

    const messages = Array.isArray(next?.messages) ? next.messages : [];

    // Index tool results by their call id so each restored ToolBox can carry
    // its output and render as the same collapsible block used live.
    const resultsByCallId = new Map<string, any>();
    for (const message of messages) {
      if (message?.role === "tool" && message.toolCallId) {
        resultsByCallId.set(String(message.toolCallId), message);
      }
    }
    const renderedToolCallIds = new Set<string>();

    const textOf = (content: unknown): string => {
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        return content
          .map((part: any) =>
            part?.type === "text" ? String(part.text ?? "") : "",
          )
          .join("");
      }
      return "";
    };

    let userOrdinal = 0;
    for (const message of messages) {
      if (!message || typeof message !== "object") continue;
      if (message.role === "system") {
        // Continuations are one-shot instructions, but the user must still be
        // able to see what the agent was told after a compaction.
        const text = textOf(message.content).trim();
        if (text.startsWith("Continuation after compaction:")) {
          transcript.add(new Spacer(1));
          transcript.add(new Text(theme.tokens.dim(text), 1, 0));
        }
        continue;
      }

      if (message.role === "user") {
        const ordinal = userOrdinal++;
        const text = stripAttachmentSuffix(textOf(message.content)).trim();
        if (text) {
          transcript.add(new Spacer(1));
          const box = new UserBox(`> ${text}`);
          transcript.add(box);
          wireUserBox(box, ordinal, text);
        }
        continue;
      }

      if (message.role === "assistant") {
        const thinking = String((message as any).thinking ?? "").trim();
        if (thinking && showThinking) {
          transcript.add(new Spacer(1));
          const thinkingBlock = new ThinkingBlock(theme);
          thinkingBlock.append(thinking);
          transcript.add(thinkingBlock);
        }
        const text = textOf(message.content).trim();
        if (text) {
          let rendered = text;
          try {
            rendered = renderMermaidBlocks(text);
          } catch {
            // Keep the raw text if mermaid rendering fails.
          }
          transcript.add(new Markdown(rendered, 0, 0, markdownThemeFor(theme)));
        }
        for (const call of message.toolCalls ?? []) {
          const box = new ToolBox({
            id: String(call?.id ?? ""),
            name: String(call?.name ?? ""),
            args: call?.arguments ?? {},
            theme,
          });
          box.setExpanded(expandTools);
          const result = resultsByCallId.get(String(call?.id ?? ""));
          if (result) {
            box.setResult(String(result.content ?? ""), {
              isError: result.isError === true,
              diff: Array.isArray(result.diff) ? result.diff : undefined,
            });
            renderedToolCallIds.add(String(call?.id ?? ""));
          }
          transcript.add(box);
          toolBoxes.push(box);
          toolBoxesById.set(box.id, box);
        }
        continue;
      }

      if (message.role === "tool") {
        if (renderedToolCallIds.has(String(message.toolCallId ?? ""))) continue;
        const text = String(message.content ?? "").trim();
        if (text) {
          transcript.add(
            new Text(theme.tokens.text(`[${message.name}] ${text}`)),
          );
        }
        continue;
      }
    }

    tui.requestRender();
  }

  async function resumeSession(id: string): Promise<void> {
    if (activeTurnController !== null) {
      appendLine(
        "cannot switch sessions while a turn is running",
        theme.tokens.error,
      );
      tui.requestRender();
      return;
    }
    if (id === session.id) {
      appendLine(`already on session ${id}`);
      return;
    }
    try {
      await session.flush?.();
    } catch (err) {
      appendLine(
        `could not flush session before switching: ${err instanceof Error ? err.message : String(err)}`,
        theme.tokens.error,
      );
      tui.requestRender();
      return;
    }
    let next;
    try {
      next = store.resume(id);
    } catch (err) {
      appendLine(
        `could not resume session: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    if (!next) {
      appendLine(`could not resume session: ${id}`);
      return;
    }
    const saved = sessionSelectionFromEvents(next.events);
    const notice = providerSwitchNotice(
      { provider: provider.id, model: currentModelLabel(), variant: variantId },
      saved,
    );
    const previous = session;
    session = next;
    sessionTrusted = false;
    resetPendingAttachments();
    syncBackgroundTasks();
    previous.releaseLock?.();
    if (session.workspace !== process.cwd()) {
      try {
        process.chdir(session.workspace);
      } catch {
        appendLine(
          `could not enter session directory ${session.workspace}`,
          theme.tokens.error,
        );
      }
    }
    runtime.setWorkspace(session.workspace);
    refreshAutocompleteProvider();
    refreshStartupSummary();
    cwdLabel = headerLabel();
    session.appendEvent?.({ type: "session_resumed", from: previous.id });
    runtime.resetContextUsage();
    runtime.restoreSessionState(next);
    resetBashOnly();
    syncGoalPanel();
    restoreTranscript(next);
    await restoreSessionSelection(true);
    const title = sessionTitleFromEvents(next.events);
    appendLine(
      `resumed session ${session.id}: ${title} (${session.messages.length} messages)`,
    );
    if (notice) appendLine(notice, theme.tokens.warning);
    updateStatus();
    tui.requestRender();
  }

  function reportTreeStatus(message: string, isError = false): void {
    appendLine(message, isError ? theme.tokens.error : theme.tokens.text);
    tui.requestRender();
  }

  async function activateCopiedSession(
    next: Session,
    editorText: string,
  ): Promise<void> {
    if (activeTurnController !== null) {
      throw new Error("cannot switch sessions while a turn is running");
    }
    const previous = session;
    const previousTrusted = sessionTrusted;
    const previousCwd = process.cwd();
    const previousBashOnly = currentBashOnly;
    try {
      const notice = providerSwitchNotice(
        {
          provider: provider.id,
          model: currentModelLabel(),
          variant: variantId,
        },
        sessionSelectionForSession(next),
      );
      session = next;
      syncBackgroundTasks();
      sessionTrusted = false;
      if (next.workspace !== process.cwd()) {
        try {
          process.chdir(next.workspace);
        } catch {
          appendLine(
            `could not enter session directory ${next.workspace}`,
            theme.tokens.error,
          );
        }
      }
      runtime.setWorkspace(next.workspace);
      refreshAutocompleteProvider();
      refreshStartupSummary();
      cwdLabel = headerLabel();
      runtime.resetContextUsage();
      runtime.restoreSessionState(next);
      resetPendingAttachments();
      resetBashOnly();
      undoManager.clear(next);
      syncGoalPanel();
      restoreTranscript(next);
      await restoreSessionSelection(true);
      if (notice) appendLine(notice, theme.tokens.warning);
      input.setText(editorText);
      refreshInputBorder(editorText);
      updateStatus();
      tui.requestRender();
    } catch (error) {
      // Activation failed part-way: restore the source session as active
      // (its lock was never released) and let the caller discard `next`.
      session = previous;
      syncBackgroundTasks();
      sessionTrusted = previousTrusted;
      try {
        if (process.cwd() !== previousCwd) process.chdir(previousCwd);
        runtime.setWorkspace(previous.workspace);
        refreshAutocompleteProvider();
        refreshStartupSummary();
        cwdLabel = headerLabel();
        runtime.restoreSessionState(previous);
        applyBashOnly(previousBashOnly);
        syncGoalPanel();
        restoreTranscript(previous);
        updateStatus();
        tui.requestRender();
      } catch {
        // Rollback failure must not mask the activation error rethrown below.
      }
      throw error;
    }
  }

  function treeSwitchDeps() {
    return {
      getSession: () => session,
      guard: treeOperationGuard,
      isCompactionInProgress: () => runtime.isCompactionInProgress(),
      fork: async (source: Session, entryId: string) => {
        if (typeof source.forkBefore === "function")
          return source.forkBefore(entryId);
        if (source instanceof JsonlSession)
          return store.forkFrom(source, entryId);
        throw new Error("session does not support forking");
      },
      clone: async (source: Session) => {
        if (typeof source.clone === "function") return source.clone();
        if (source instanceof JsonlSession) return store.cloneFrom(source);
        throw new Error("session does not support cloning");
      },
      activate: activateCopiedSession,
      report: reportTreeStatus,
    };
  }

  async function cloneCurrentLeafFlow(): Promise<void> {
    await cloneCurrentSession(treeSwitchDeps());
  }

  function openForkSelectorFlow(): void {
    if (treeOperationGuard.isActive() || runtime.isCompactionInProgress()) {
      reportTreeStatus(TREE_COMPACTION_WAIT_MESSAGE, true);
      return;
    }
    const messages = listForkMessages(session.getEntries());
    if (messages.length === 0) {
      appendLine("No messages to fork from");
      tui.requestRender();
      return;
    }
    const token = treeOperationGuard.tryAcquire();
    if (!token) {
      reportTreeStatus(TREE_COMPACTION_WAIT_MESSAGE, true);
      return;
    }
    uiModalOpen = true;
    const picker = openSearchablePicker({
      tui,
      container: dropdownContainer,
      title: "Fork from message",
      theme,
      items: messages.map((message) => ({
        value: message.entryId,
        label: message.excerpt,
      })),
      initialValue: messages[messages.length - 1].entryId,
      maxVisible: 15,
      onSelect: (item) => {
        uiModalOpen = false;
        treeOperationGuard.release(token);
        const picked = messages.find(
          (message) => message.entryId === item.value,
        );
        void forkSessionAt(treeSwitchDeps(), item.value, picked?.text ?? "");
      },
      onCancel: () => {
        uiModalOpen = false;
        treeOperationGuard.release(token);
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = () => {
      picker.close();
      treeOperationGuard.release(token);
      uiModalOpen = false;
    };
  }

  async function abortActiveTurnForTreeNavigation(): Promise<void> {
    while (activeTurnController !== null) {
      activeTurnController.abort();
      await waitForTurnCompletion();
    }
    // Queued prompts belong to the branch being left; restore them to the
    // editor instead of letting them run against the new branch.
    const queued = messageQueue.splice(0).map((entry) => entry.text);
    steeringQueue.length = 0;
    pruneRecallStack(recallStack, messageQueue, steeringQueue);
    if (queued.length > 0) {
      const restored = queued.join("\n\n");
      const draft = input.getText();
      input.setText(draft.trim() ? `${restored}\n\n${draft}` : restored);
    }
  }

  function promptBranchSummaryChoice(): Promise<
    BranchSummaryChoice | undefined
  > {
    return new Promise((resolve) => {
      uiModalOpen = true;
      const picker = openSearchablePicker({
        tui,
        container: dropdownContainer,
        title: "Summarize abandoned branch?",
        theme,
        items: [
          { value: "no-summary", label: "No summary" },
          { value: "summarize", label: "Summarize" },
          { value: "custom", label: "Summarize with custom prompt" },
        ],
        maxVisible: 3,
        onSelect: (item) => {
          uiModalOpen = false;
          resolve(item.value as BranchSummaryChoice);
        },
        onCancel: () => {
          uiModalOpen = false;
          resolve(undefined);
        },
        restoreFocus: () => tui.setFocus(input),
      });
      closeActiveOverlay = picker.close;
      tui.requestRender();
    });
  }

  async function promptBranchSummaryInstructions(): Promise<
    string | undefined
  > {
    return new Promise<string | undefined>((resolve) => {
      uiModalOpen = true;
      closeOverlay();
      dropdownContainer.clear();
      const wrapper = new Container();
      wrapper.addChild(
        new Text(theme.tokens.accent("Summarize with custom prompt")),
      );
      wrapper.addChild(
        new Text(
          theme.tokens.dim("Additional instructions for the branch summary"),
        ),
      );
      const editor = new Editor(tui, editorTheme, {});
      let settled = false;
      const finish = (value: string | undefined) => {
        if (settled) return;
        settled = true;
        removeInput();
        closeActiveOverlay = undefined;
        dropdownContainer.clear();
        uiModalOpen = false;
        tui.setFocus(input);
        tui.requestRender();
        resolve(value);
      };
      editor.onSubmit = (value: string) => {
        finish(value);
      };
      wrapper.addChild(editor);
      wrapper.addChild(
        new Text(theme.tokens.dim("Enter to submit · Esc to cancel")),
      );
      dropdownContainer.addChild(wrapper);
      tui.setFocus(editor);
      tui.requestRender();
      const removeInput = tui.addInputListener((data: string) => {
        if (matchesKey(data, Key.escape)) {
          finish(undefined);
          return { consume: true };
        }
        return undefined;
      });
      closeActiveOverlay = () => {
        removeInput();
        dropdownContainer.clear();
        uiModalOpen = false;
      };
    });
  }

  function armBranchSummaryAbort(controller: AbortController): () => void {
    uiModalOpen = true;
    dropdownContainer.clear();
    const wrapper = new Container();
    wrapper.addChild(
      new Text(theme.tokens.accent("Summarizing abandoned branch")),
    );
    wrapper.addChild(new Text(theme.tokens.dim("Esc to cancel")));
    dropdownContainer.addChild(wrapper);
    tui.requestRender();
    const removeInput = tui.addInputListener((data: string) => {
      if (matchesKey(data, Key.escape)) controller.abort();
      return { consume: true };
    });
    let cleaned = false;
    return () => {
      if (cleaned) return;
      cleaned = true;
      removeInput();
      dropdownContainer.clear();
      uiModalOpen = false;
      closeActiveOverlay = undefined;
      tui.setFocus(input);
      tui.requestRender();
    };
  }

  async function afterTreeNavigate(): Promise<void> {
    const notice = providerSwitchNotice(
      { provider: provider.id, model: currentModelLabel(), variant: variantId },
      sessionSelectionForSession(session),
    );
    resetPendingAttachments();
    runtime.resetContextUsage();
    runtime.restoreSessionState(session);
    undoManager.clear(session);
    syncGoalPanel();
    restoreTranscript(session);
    await restoreSessionSelection(true);
    if (notice) appendLine(notice, theme.tokens.warning);
    updateStatus();
    tui.requestRender();
  }

  async function navigateTreeEntry(
    entryId: string,
    options?: { summarize?: boolean },
  ): Promise<void> {
    await navigateTreeSelection(
      {
        session,
        guard: treeOperationGuard,
        report: reportTreeStatus,
        abortActiveTurn: abortActiveTurnForTreeNavigation,
        isCompactionInProgress: () => runtime.isCompactionInProgress(),
        chooseSummary: promptBranchSummaryChoice,
        promptCustomInstructions: promptBranchSummaryInstructions,
        generateSummary: async (request) =>
          generateBranchSummary({
            session,
            oldLeafId: request.oldLeafId,
            newLeafId: request.newLeafId,
            customInstructions: request.customInstructions,
            provider,
            model: currentModelLabel(),
            signal: request.signal,
            usageLedger,
            sessionId: session.id,
            requestId: randomUUID(),
          }),
        armSummaryAbort: armBranchSummaryAbort,
        afterNavigate: afterTreeNavigate,
        getEditorText: () => input.getText(),
        setEditorText: (text) => {
          input.setText(text);
          refreshInputBorder(text);
        },
      },
      entryId,
      {
        summarize: options?.summarize,
        skipSummaryPrompt: config.sessions.branchSummarySkipPrompt === true,
        reopenSelector: (selectedId) => openTreeSelectorFlow(selectedId),
      },
    );
  }

  function openTreeSelectorFlow(initialSelectedId?: string | null): void {
    if (treeOperationGuard.isActive() || runtime.isCompactionInProgress()) {
      reportTreeStatus(TREE_COMPACTION_WAIT_MESSAGE, true);
      return;
    }
    if (!hasTreeEntries(session.getEntries())) {
      appendLine("No entries in session");
      tui.requestRender();
      return;
    }
    const token = treeOperationGuard.tryAcquire();
    if (!token) {
      reportTreeStatus(TREE_COMPACTION_WAIT_MESSAGE, true);
      return;
    }
    uiModalOpen = true;
    const selector = openTreeSelector({
      tui,
      container: dropdownContainer,
      nodes: session.getTree(),
      currentLeafId: session.getLeafId(),
      initialSelectedId: initialSelectedId ?? null,
      initialFilterMode: config.sessions.treeFilterMode,
      terminalHeight: terminal.rows,
      theme,
      onSelect: (entryId) => {
        uiModalOpen = false;
        treeOperationGuard.release(token);
        void navigateTreeEntry(entryId);
      },
      onCancel: () => {
        uiModalOpen = false;
        treeOperationGuard.release(token);
      },
      onLabelChange: (entryId, label) => {
        applyTreeLabel(session, entryId, label);
      },
      onFilterModeChange: (mode) => {
        config.sessions.treeFilterMode = mode;
        try {
          saveTreeFilterMode(mode);
        } catch (error) {
          appendLine(
            `warning: could not persist tree filter mode: ${error instanceof Error ? error.message : String(error)}`,
            theme.tokens.warning,
          );
        }
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = () => {
      selector.close();
      treeOperationGuard.release(token);
      uiModalOpen = false;
    };
  }

  function renameSession(title: string): void {
    const trimmed = title.trim();
    if (!trimmed) {
      appendLine("usage: /rename rename <title>");
      return;
    }
    session.appendEvent?.({ type: "session_renamed", title: trimmed });
    appendLine(`session renamed: ${trimmed}`);
    tui.requestRender();
  }

  function searchSessionsInStore(query: string): void {
    const matches = searchSessions(
      store.list(undefined, { searchText: true }),
      query,
    );
    if (matches.length === 0) {
      appendLine(`no sessions match “${query}”`);
      return;
    }
    appendLine(formatSessionSearch(matches));
  }

  function openSessionsPicker(initialScope: "workspace" | "all"): void {
    if (activeTurnController !== null) {
      appendLine(
        "cannot switch sessions while a turn is running",
        theme.tokens.error,
      );
      tui.requestRender();
      return;
    }
    uiModalOpen = true;
    let scope = initialScope;
    const buildItems = (): PickerItem[] => {
      const summaries =
        scope === "all" ? store.list() : store.list(process.cwd());
      const toggle: PickerItem = {
        value: "__scope__",
        label:
          scope === "all" ? "Show this workspace only" : "Show all workspaces",
        description: `scope: ${scope === "all" ? "all workspaces" : process.cwd()}`,
      };
      return [
        toggle,
        ...summaries.map((summary: any) => ({
          value: `session:${summary.id}`,
          label: summary.title ?? summary.id,
          description: `${summary.updatedAt ?? "unknown"} · ${summary.provider} · ${summary.messageCount ?? 0} messages · ${summary.workspace}`,
        })),
      ];
    };

    let picker: ReturnType<typeof openSearchablePicker>;
    picker = openSearchablePicker({
      tui,
      container: dropdownContainer,
      title: "Resume session",
      theme,
      items: buildItems(),
      closeOnSelect: false,
      onSelect: (item) => {
        if (item.value === "__scope__") {
          scope = scope === "all" ? "workspace" : "all";
          picker.updateItems(buildItems());
          picker.setStatus(
            scope === "all"
              ? "showing all workspaces"
              : "showing this workspace",
          );
          return;
        }
        picker.close();
        uiModalOpen = false;
        resumeSession(item.value.slice("session:".length));
      },
      onCancel: () => {
        uiModalOpen = false;
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = picker.close;
    picker.setStatus(
      scope === "all" ? "showing all workspaces" : "showing this workspace",
    );
  }

  function buildPaletteItems(): PaletteItem[] {
    const items: PaletteItem[] = [];

    for (const command of commandRegistry.list()) {
      const hint = command.argumentHint ? ` ${command.argumentHint}` : "";
      for (const name of [command.name, ...(command.aliases ?? [])]) {
        items.push({
          id: `command:${name}`,
          label: `/${name}${hint}`,
          description: command.description,
          category: command.category,
          keywords: command.aliases,
          action: async () => {
            await commandRegistry.dispatch(`/${name}`, commandContext);
            telemetry.commandRun({ command: name, via: "palette" });
          },
        });
      }
    }

    const profiles = new Set([
      ...availableProviderNames(config),
      ...Object.keys(config.providers as Record<string, unknown>),
    ]);
    for (const profile of profiles) {
      const preset = getPreset(profile);
      items.push({
        id: `provider:${profile}`,
        label: providerLabel(profile),
        description: preset?.description ?? "configured provider",
        category: "Providers",
        action: () => {
          if (preset) startProviderSetup(profile);
          else
            switchModelTarget(
              `${profile}/${String(profileConfig(profile)?.model ?? "default")}`,
            );
        },
      });
    }

    for (const item of buildModelItems()) {
      const separator = item.value.indexOf("\u0000");
      const profile = item.value.slice(0, separator);
      const model = item.value.slice(separator + 1);
      items.push({
        id: `model:${item.value}`,
        label: item.label.replace("  (current)", ""),
        description: `${providerLabel(profile)}${item.label.includes("(current)") ? " · current" : ""}`,
        category: "Models",
        action: () => switchToModel(profile, model),
      });
    }

    for (const name of themeNames()) {
      items.push({
        id: `theme:${name}`,
        label: name,
        description: themeLabel(name),
        category: "Themes",
        action: () => setThemeTarget(name),
      });
    }

    for (const summary of store.list(process.cwd()).slice(0, 8)) {
      items.push({
        id: `session:${summary.id}`,
        label: summary.title ?? summary.id,
        description: `${summary.updatedAt ?? "unknown"} · ${summary.provider} · ${summary.messageCount ?? 0} messages`,
        category: "Sessions",
        keywords: [summary.provider, summary.workspace],
        action: () => resumeSession(summary.id),
      });
    }

    return items;
  }

  function openPalette(): void {
    if (uiModalOpen) return;
    refreshCommandRegistry();
    uiModalOpen = true;
    const palette = openCommandPalette({
      tui,
      container: dropdownContainer,
      items: buildPaletteItems(),
      theme,
      title: "Command palette",
      onSelect: () => {
        uiModalOpen = false;
      },
      onCancel: () => {
        uiModalOpen = false;
      },
      onError: (err) => {
        uiModalOpen = false;
        appendLine(
          `palette: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = palette.close;

    // The palette lists models too; refresh stale caches in the background and
    // update the open list when live discovery finishes.
    const stale = providersNeedingRefresh(availableProviderNames(config));
    if (stale.length) {
      refreshModelCache(stale, () => {
        palette.updateItems(buildPaletteItems());
      });
    }
  }

  function toggleTools(): void {
    expandTools = !expandTools;
    for (const box of toolBoxes) {
      box.setExpanded(expandTools);
    }
    startupSummary?.setExpanded(expandTools);
    tui.requestRender();
  }

  async function reloadExtensions(): Promise<void> {
    // Build the replacement set first. Until staging succeeds the previous set
    // stays live, so a failed reload changes nothing but the reported error.
    let staged: StagedExtensionSet;
    try {
      staged = await extensionLoader.stageExtensions();
    } catch (error) {
      extensionLoader.reportTopLevelError(error, "loadAll");
      appendLine(
        `extensions: reload failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      tui.requestRender();
      return;
    }

    const previous = extensionLoader.loadedExtensions();
    // Notify the outgoing set while its generation is still current.
    for (const loaded of previous) {
      const handlers = loaded.registries?.handlers?.get?.("session_shutdown");
      if (handlers) {
        for (const handler of handlers) {
          try {
            await handler(
              { type: "session_shutdown", reason: "reload" },
              (loaded.context ?? {}) as any,
            );
          } catch (error) {
            appendLine(
              `extension shutdown error: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
    }
    // One swap: the staged generation becomes live, old handlers go stale.
    await extensionLoader.commitStaged(staged);

    // Remove previously bridged providers, then re-bridge.
    for (const name of extensionProviderNames) {
      delete (config.providers as Record<string, unknown>)[name];
      modelCache.delete(name);
    }
    extensionProviderNames.clear();
    for (const loaded of extensionLoader.loadedExtensions()) {
      for (const [name, provider] of loaded.registries?.providers ??
        new Map()) {
        const cfg = (provider as any)?.config ?? {};
        const firstModel =
          Array.isArray(cfg.models) && cfg.models.length > 0
            ? (cfg.models[0].id ?? cfg.models[0].name ?? "default")
            : "default";
        const apiKey = resolveExtensionApiKey(cfg.apiKey);
        const headers = {
          ...(cfg.headers as Record<string, string> | undefined),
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
          contextWindow: cfg.models?.[0]?.contextWindow,
        };
        extensionProviderNames.add(name);
        const models = Array.isArray(cfg.models)
          ? cfg.models.map((m: any) => m.id ?? m.name).filter(Boolean)
          : [];
        if (models.length > 0) modelCache.set(name, { models, at: Date.now() });
      }
    }

    // Re-apply extension tools.
    try {
      await mcpManager.syncTools();
    } catch {
      // ignore
    }
    runtime.setTools(currentTools(true));

    // Force context caches (AGENTS.md and skills) and registries to rescan.
    runtime.invalidateContextCaches();
    // Reset the cached signature so cachedSkillRegistry() actually rebuilds
    // instead of returning the stale registry.
    skillSignature = "";
    skillReg = cachedSkillRegistry();
    agentReg = new DefaultAgentRegistry(process.cwd(), {
      projectTrusted: isProjectTrusted(process.cwd()),
    });

    // Refresh project trust-dependent registries and persona state.
    const currentPersonaName = runtime.getPersona()?.name;
    const reloadedPersona = currentPersonaName
      ? agentReg.get(currentPersonaName)
      : undefined;
    if (reloadedPersona) {
      runtime.setPersona(reloadedPersona);
    } else {
      const selected = resolveConfiguredAgent(agentReg, config.runtime.agent);
      if (selected.persona) runtime.setPersona(selected.persona);
      else if (selected.warning)
        appendLine(`atom-lite: ${selected.warning}`, theme.tokens.warning);
    }
    updateStatus();

    // Emit session_start with reason reload.
    for (const loaded of extensionLoader.loadedExtensions()) {
      const handlers = loaded.registries?.handlers?.get?.(
        "session_start" as any,
      );
      if (handlers) {
        for (const handler of handlers) {
          try {
            await handler(
              { type: "session_start", reason: "reload" },
              (loaded.context ?? {}) as any,
            );
          } catch (error) {
            appendLine(
              `extension start error: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
    }
    clearFormatterCache();
    refreshCommandRegistry(true);
    refreshStartupSummary();
    appendLine(
      `extensions: ${extensionLoader.processedCount()} reloaded (see /extensions)`,
    );
    await extensionDispatch("config_change", {
      type: "config_change",
      scope: "extensions",
    });
    tui.requestRender();
  }

  // Wire interactive extension UI callbacks now that the TUI exists.
  extensionUICallbacks.notify = (
    message: string,
    type?: "info" | "warning" | "error",
  ) => {
    const style =
      type === "error"
        ? theme.tokens.error
        : type === "warning"
          ? theme.tokens.warning
          : theme.tokens.accent;
    appendLine(`${style(`[ext]`)} ${message}`);
  };
  extensionUICallbacks.requestRender = () => tui.requestRender();
  extensionUICallbacks.getToolsExpanded = () => expandTools;
  extensionUICallbacks.setToolsExpanded = (expanded: boolean) => {
    if (expandTools !== expanded) toggleTools();
  };

  extensionUICallbacks.select = (title, options, _opts) =>
    dialogBoundary.run<string | undefined>("select", ({ resolve }) => {
      if (!interactive) {
        resolve(undefined);
        return;
      }
      uiModalOpen = true;
      closeOverlay();
      dropdownContainer.clear();
      const items = (options ?? []).map((option: any, index: number) => ({
        value: String(index),
        label: String(option),
      }));
      const picker = openSearchablePicker({
        tui,
        container: dropdownContainer,
        title: String(title ?? "Select"),
        theme,
        items,
        closeOnSelect: true,
        onSelect: (item) => {
          uiModalOpen = false;
          dropdownContainer.clear();
          tui.setFocus(input);
          resolve(options?.[Number(item.value)]);
        },
        onCancel: () => {
          uiModalOpen = false;
          dropdownContainer.clear();
          tui.setFocus(input);
          resolve(undefined);
        },
        restoreFocus: () => tui.setFocus(input),
      });
      closeActiveOverlay = picker.close;
      tui.requestRender();
    });

  extensionUICallbacks.confirm = (title, message, _opts) =>
    dialogBoundary.run<boolean>("confirm", ({ resolve }) => {
      if (!interactive) {
        resolve(false);
        return;
      }
      uiModalOpen = true;
      closeOverlay();
      dropdownContainer.clear();
      const items = [
        { value: "yes", label: "Yes" },
        { value: "no", label: "No" },
      ];
      const picker = openSearchablePicker({
        tui,
        container: dropdownContainer,
        title: `${title ?? "Confirm"}: ${message ?? ""}`,
        theme,
        items,
        closeOnSelect: true,
        onSelect: (item) => {
          uiModalOpen = false;
          dropdownContainer.clear();
          tui.setFocus(input);
          resolve(item.value === "yes");
        },
        onCancel: () => {
          uiModalOpen = false;
          dropdownContainer.clear();
          tui.setFocus(input);
          resolve(false);
        },
        restoreFocus: () => tui.setFocus(input),
      });
      closeActiveOverlay = picker.close;
      tui.requestRender();
    });

  extensionUICallbacks.input = (title, _placeholder, _opts) =>
    dialogBoundary.run<string | undefined>("input", ({ resolve }) => {
      if (!interactive) {
        resolve(undefined);
        return;
      }
      uiModalOpen = true;
      closeOverlay();
      dropdownContainer.clear();
      const wrapper = new Container();
      wrapper.addChild(new Text(theme.tokens.accent(String(title ?? "Input"))));
      const editor = new Editor(tui, editorTheme, {});
      editor.onSubmit = (value: string) => {
        uiModalOpen = false;
        dropdownContainer.clear();
        tui.setFocus(input);
        resolve(value.trim());
      };
      wrapper.addChild(editor);
      dropdownContainer.addChild(wrapper);
      tui.setFocus(editor);
      tui.requestRender();
    });

  function forkTargetForOrdinal(
    ordinal: number,
    prompt?: string,
  ): { entryId: string; text: string } | undefined {
    const entries =
      typeof session.getActivePath === "function"
        ? session.getActivePath()
        : session.getEntries();
    const forks = listForkMessages(entries);
    const byOrdinal = forks[ordinal];
    if (forks.length === countUserMessages()) return byOrdinal;
    const matches =
      prompt !== undefined &&
      byOrdinal !== undefined &&
      stripAttachmentSuffix(byOrdinal.text).trim() === prompt;
    return matches ? byOrdinal : undefined;
  }

  function handleUserBoxMouse(
    box: InstanceType<typeof UserBox>,
    event: TuiMouseEvent,
  ): boolean {
    if (activeMessagePopover) {
      if (event.type === "click") activeMessagePopover.close();
      return true;
    }
    if (uiModalOpen || activeTurnController !== null) return false;
    if (event.type !== "click") return true;
    return openUserMessagePopover(box);
  }

  function openUserMessagePopover(box: InstanceType<typeof UserBox>): boolean {
    if (activeTurnController !== null || activeMessagePopover) return false;
    const target = userMessageTargets.get(box);
    if (!target) return false;
    const record = target.record;
    const canUndo =
      record !== undefined && undoManager.hasRecord(session, record);
    const fork = forkTargetForOrdinal(target.ordinal, target.prompt);
    const items = [
      { action: "undo" as const, label: "Undo", disabled: !canUndo },
      {
        action: "undo-keep-files" as const,
        label: "Undo without reverting files",
        disabled: !canUndo,
      },
      { action: "fork" as const, label: "Fork from here", disabled: !fork },
    ];
    const anchor = {
      x: Math.max(
        0,
        Math.floor((terminal.columns - MESSAGE_POPOVER_WIDTH) / 2),
      ),
      y: Math.max(0, Math.floor((terminal.rows - (items.length + 4)) / 2)),
    };
    uiModalOpen = true;
    const closeSelf = () => handle.close();
    const handle = openMessagePopover({
      tui,
      theme,
      anchor,
      items,
      onSelect: (action) => {
        if (action === "fork") {
          if (!fork) return;
          if (activeTurnController !== null) {
            appendLine("cannot fork while a turn is running");
            return;
          }
          void forkSessionAt(treeSwitchDeps(), fork.entryId, fork.text);
        } else if (record) {
          void runUndoToHere(record, action === "undo");
        }
      },
      onClose: () => {
        uiModalOpen = false;
        if (activeMessagePopover === handle) activeMessagePopover = undefined;
        if (closeActiveOverlay === closeSelf) closeActiveOverlay = undefined;
      },
      restoreFocus: () => tui.setFocus(input),
    });
    activeMessagePopover = handle;
    closeActiveOverlay = closeSelf;
    return true;
  }

  tui.addInputListener((data: string) => {
    // Releases and repeats must not toggle modal shortcuts twice.
    if (isKeyRelease(data) || isKeyRepeat(data)) return undefined;

    if (subagentTranscriptView?.isOpen) {
      subagentTranscriptView.handleKey(data);
      tui.requestRender();
      return { consume: true };
    }

    // Any key other than alt+d disarms the alt+d clear-all escalation.
    const altD = matchesKey(data, Key.alt("d"));
    if (!altD) altDArmedAt = null;
    // Any key other than Escape disarms a pending double-Escape.
    if (!matchesKey(data, Key.escape)) doubleEscapeTracker.reset();

    const keybindings = ((config as any).keybindings ?? {}) as Record<
      string,
      string | null
    >;
    const matchesBinding = (action: string): boolean => {
      const key = keybindings[action];
      return typeof key === "string" && matchesKey(data, key as any);
    };

    if (matchesBinding("backgroundShell") && !uiModalOpen) {
      const outcome = backgroundTasks.handoffForegroundShells();
      if (outcome.failed > 0) {
        appendLine(
          `failed to move ${outcome.failed} shell command(s) to background`,
          theme.tokens.error,
        );
      }
      if (outcome.backgrounded > 0 || outcome.failed > 0) {
        tui.requestRender();
        return { consume: true };
      }
    }

    if (!uiModalOpen) {
      // Home/End keep their editor meaning while the prompt has text.
      if (input.getText().length === 0) {
        if (matchesKey(data, Key.home)) {
          output.scrollToStart();
          return { consume: true };
        }
        if (matchesKey(data, Key.end)) {
          output.scrollToEnd();
          return { consume: true };
        }
      }
      if (matchesBinding("jumpBottom")) {
        output.scrollToEnd();
        return { consume: true };
      }
      if (matchesBinding("newSession")) {
        void commandContext.newSession();
        tui.requestRender();
        return { consume: true };
      }
      if (matchesBinding("searchSessions")) {
        openSessionsPicker("workspace");
        return { consume: true };
      }
      if (matchesBinding("scrollUp")) {
        output.scrollBy(-5);
        return { consume: true };
      }
      if (matchesBinding("scrollDown")) {
        output.scrollBy(5);
        return { consume: true };
      }
      if (matchesBinding("toggleThinking")) {
        showThinking = !showThinking;
        tui.requestRender();
        return { consume: true };
      }
      if (matchesBinding("toggleGoalPanel")) {
        goalPanel.toggle();
        tui.requestRender();
        return { consume: true };
      }
      if (matchesBinding("cycleVariant") || matchesBinding("cycleThinking")) {
        const next = nextVariant(currentModelCapabilities, variantId);
        if (next === undefined) {
          appendLine("no variants available for this model");
        } else {
          setVariantTarget(next);
        }
        tui.requestRender();
        return { consume: true };
      }
      if (matchesBinding("pasteImage")) {
        void pasteClipboardAttachments();
        return { consume: true };
      }
    }

    // Ctrl+P opens the command palette unless a modal owns the keyboard.
    if (matchesKey(data, Key.ctrl("p")) && !uiModalOpen) {
      openPalette();
      return { consume: true };
    }
    // Ctrl+O toggles tool expansion (unless a modal is capturing input).
    if (matchesKey(data, Key.ctrl("o")) && !uiModalOpen) {
      toggleTools();
      return { consume: true };
    }
    // Tab toggles plan/yolo mode unless the editor's completion menu owns it.
    if (
      matchesKey(data, Key.tab) &&
      !uiModalOpen &&
      !(input as any).isShowingAutocomplete?.()
    ) {
      currentMode = currentMode === "plan" ? "yolo" : "plan";
      runtime.setMode(currentMode);
      updateStatus();
      tui.requestRender();
      return { consume: true };
    }
    // Shift+Tab rewrites the current draft via a hidden prompt-engineer model.
    if (
      matchesKey(data, Key.shift("tab")) &&
      !uiModalOpen &&
      !shellMode &&
      !rewriteInFlight
    ) {
      const draft = input.getText();
      if (draft.trim().length > 0) {
        rewriteInFlight = true;
        activity.start("rewriting");
        updateStatus();
        void (async () => {
          try {
            const cfg = config;
            const profile = cfg.promptRewrite.provider;
            const model = cfg.promptRewrite.model;
            if (
              !cfg.providers ||
              !(cfg.providers as Record<string, unknown>)[profile]
            ) {
              tui.flash(
                `prompt rewrite failed: provider profile "${profile}" not found`,
                4000,
              );
              return;
            }
            const hiddenProvider = createProvider(cfg, profile, model);
            const rewritten = await rewritePrompt(draft, hiddenProvider, model);
            if (input.getText() !== draft) return;
            if (rewritten.trim() === draft.trim()) return;
            input.setText(rewritten);
            tui.requestRender();
          } catch (e) {
            tui.flash(
              `prompt rewrite failed: ${e instanceof Error ? e.message : String(e)}`,
              4000,
            );
          } finally {
            rewriteInFlight = false;
            activity.stop();
            updateStatus();
            tui.requestRender();
          }
        })();
      }
      return { consume: true };
    }
    // Alt+X pulls the newest queued message back into the composer.
    if (matchesKey(data, Key.alt("x")) && !uiModalOpen && !shellMode) {
      const recalled = recallLastQueued(
        recallStack,
        messageQueue,
        steeringQueue,
      );
      if (recalled === undefined) {
        tui.flash("no queued message to edit", 2500);
      } else {
        const draft = input.getText();
        input.setText(draft.trim() ? `${recalled}\n\n${draft}` : recalled);
        appendLine(`editing queued: ${recalled}`, theme.tokens.dim);
        tui.setFocus(input);
        tui.requestRender();
      }
      return { consume: true };
    }
    // Alt+D deletes the current prompt line; a fast second press clears all.
    if (altD && !uiModalOpen) {
      const now = Date.now();
      if (altDAction(altDArmedAt, now) === "clearAll") {
        altDArmedAt = null;
        input.deleteAllText();
      } else {
        altDArmedAt = now;
        input.deleteCurrentLine();
      }
      tui.requestRender();
      return { consume: true };
    }
    if (altD) altDArmedAt = null;
    // Escape exits shell mode; cancelling the active turn takes two presses.
    if (matchesKey(data, Key.escape) && !uiModalOpen) {
      if (activeTurnController) {
        if (doubleEscapeTracker.press(Date.now())) {
          activeTurnController.abort();
        } else {
          tui.flash("press escape again to abort", 1500);
        }
        return { consume: true };
      }
      if (shellMode) {
        doubleEscapeTracker.reset();
        shellMode = false;
        refreshInputBorder();
        tui.requestRender();
        return { consume: true };
      }
      // A second Escape on an empty editor opens the configured tree action;
      // the first press only arms (and falls through unchanged).
      if (
        doubleEscapeEligible({
          action: config.ui.doubleEscapeAction,
          editorText: input.getText(),
          modalOpen: uiModalOpen || treeOperationGuard.isActive(),
          shellMode,
          activeTurn: activeTurnController !== null,
        })
      ) {
        if (doubleEscapeTracker.press(Date.now())) {
          if (config.ui.doubleEscapeAction === "fork") openForkSelectorFlow();
          else openTreeSelectorFlow();
          return { consume: true };
        }
      } else {
        doubleEscapeTracker.reset();
      }
    }
    return undefined;
  });

  runtime.setEventSink((e) => {
    if (e.type === "thinking_delta") {
      activity.setPhase("thinking");
      if (!showThinking) return;
      if (!thinkingText) {
        thinkingText = new ThinkingBlock(theme);
        transcript.add(new Spacer(1));
        transcript.add(thinkingText);
      }
      thinkingText.append(e.text);
      scheduleStreamRender();
    } else if (e.type === "assistant_delta") {
      activity.setPhase("working");
      thinkingText?.end();
      thinkingText = null;
      appendDelta(e.text);
    } else if (e.type === "assistant_text") {
      activity.setPhase("working");
      thinkingText?.end();
      thinkingText = null;
      appendDelta(e.text);
      finalizeText();
    } else if (e.type === "provider_retry") {
      const detail =
        e.delayMs > 0
          ? `${e.reason} — retrying in ${Math.max(1, Math.round(e.delayMs / 1000))}s`
          : `${e.reason}…`;
      activity.setPhase("formulating", detail);
    } else if (e.type === "context_usage") {
      updateStatus();
    } else if (e.type === "usage") {
      turnOutputTokens += e.output ?? 0;
      turnModelMs += e.elapsedMs ?? 0;
    } else if (e.type === "turn_timing") {
      turnTimingRef.current = e.timing;
    } else if (e.type === "background_task_complete") {
      appendLine(
        `background task ${e.id}: ${e.status} (exit ${e.exitCode ?? "null"})`,
        theme.tokens.dim,
      );
      tui.requestRender();
      if (
        e.status !== "running" &&
        e.status !== "cancelled" &&
        !activeTurnController
      ) {
        void runTurn("Continue with the background task result.").catch(
          (err) => {
            appendLine(
              `atom-lite: ${err instanceof Error ? err.message : String(err)}`,
              theme.tokens.error,
            );
          },
        );
      }
    } else if (e.type === "instructions_updated") {
      if (e.added.length || e.changed.length) {
        appendLine(
          `instructions updated: ${[...e.added, ...e.changed].join(", ")}`,
          theme.tokens.dim,
        );
      }
      if (e.removed.length) {
        appendLine(
          `instructions removed: ${e.removed.join(", ")}`,
          theme.tokens.dim,
        );
      }
      tui.requestRender();
    } else if (e.type === "goal_state") {
      syncGoalPanel();
    } else if (e.type === "goal_review_started") {
      activity.setPhase("reviewing");
      appendLine(
        `goal review round ${e.round}: running in background — do not interrupt`,
        theme.tokens.dim,
      );
      tui.requestRender();
    } else if (e.type === "goal_review_verdict") {
      activity.setPhase("working");
      if (e.verdict === "PROMISE-DONE") {
        appendLine(
          `goal review: PROMISE-DONE (round ${e.round})${e.summary ? " — " + e.summary : ""}`,
          theme.tokens.success,
        );
      } else if (e.verdict === "NOT-YET") {
        appendLine(
          `goal review: NOT-YET (round ${e.round}) — findings returned to agent`,
          theme.tokens.warning,
        );
      } else {
        appendLine(
          `goal review: inconclusive (round ${e.round})${e.reason ? " — " + e.reason : ""}`,
          theme.tokens.warning,
        );
      }
      if (e.exhausted) {
        appendLine(
          "goal review exhausted: goal remains active and unverified — /goal resume to re-verify, /goal complete to accept, /goal clear to drop",
          theme.tokens.error,
        );
      }
      tui.requestRender();
    } else if (e.type === "compaction_continuation") {
      appendLine(e.text, theme.tokens.dim);
      tui.requestRender();
    } else if (e.type === "context_compaction_started") {
      appendLine(
        `compacting with ${e.model} (${e.strategy})`,
        theme.tokens.dim,
      );
      tui.requestRender();
    } else if (e.type === "context_compaction_failed") {
      appendLine(`compaction failed: ${e.reason}`, theme.tokens.warning);
      tui.requestRender();
    } else if (e.type === "stop_gate_nudge") {
      appendLine(
        `stop gate (${e.round}): ${e.tool} failed, sending the evidence back`,
        theme.tokens.warning,
      );
      tui.requestRender();
    } else if (e.type === "budget_warning") {
      appendLine(
        `budget warning (${e.scope}): ${e.used}/${e.limit} tokens`,
        theme.tokens.warning,
      );
      tui.requestRender();
    } else if (e.type === "response_truncated") {
      appendLine(
        `response truncated: ${e.model} hit its output token limit`,
        theme.tokens.warning,
      );
      tui.requestRender();
    } else if (e.type === "model_error") {
      const target = `${e.provider}/${e.model}`;
      appendLine(
        `model call failed (${target}): ${e.message}${e.retry ? " (retrying)" : ""}`,
        theme.tokens.error,
      );
      tui.requestRender();
    } else if (e.type === "error") {
      appendLine(e.message, theme.tokens.error);
      tui.requestRender();
    } else if (e.type === "tool_call") {
      thinkingText?.end();
      thinkingText = null;
      finalizeText();
      activity.setPhase("working", e.name);
      const box = new ToolBox({ id: e.id, name: e.name, args: e.args, theme });
      box.setExpanded(expandTools);
      const previous = transcript.container.children.at(-1);
      const tight =
        isCompactTool(e.name) &&
        previous instanceof ToolBox &&
        isCompactTool(previous.name);
      if (!tight) transcript.add(new Spacer(1));
      transcript.add(box);
      toolBoxes.push(box);
      toolBoxesById.set(box.id, box);
      tui.requestRender();
    } else if (e.type === "tool_diff") {
      const box = toolBoxesById.get(e.toolCallId);
      if (box) {
        activity.setPhase("working", e.name);
        box.appendDiff(e.lines);
        tui.requestRender();
      }
    } else if (e.type === "tool_output") {
      const box = toolBoxesById.get(e.toolCallId);
      if (box) {
        activity.setPhase("working", e.name);
        box.appendLive(e.text);
        tui.requestRender();
      }
    } else if (e.type === "tool_result") {
      const last =
        toolBoxesById.get(e.toolCallId) ?? toolBoxes[toolBoxes.length - 1];
      if (last) {
        last.setResult(e.content, { isError: e.isError, diff: e.diff });
        if (e.name === "task") {
          try {
            const parsed = JSON.parse(e.content);
            if (typeof parsed?.task_id === "string") {
              last.setSubagentTaskId(parsed.task_id);
            }
          } catch {
            // A non-JSON task result carries no subagent link.
          }
        }
        activity.setPhase("working");
        tui.requestRender();
      }
    } else if (e.type === "final") {
      thinkingText?.end();
      thinkingText = null;
      finalizeText();
      // A turn can switch branches or directories; refresh once per turn rather
      // than spawning git from the frame loop.
      const wasActive = activity.active;
      cwdLabel = headerLabel();
      activity.stop();
      if (!wasActive) updateStatus();
    }
  });

  async function runDoctor(): Promise<string> {
    const lines: string[] = ["Doctor:"];
    try {
      const doctorWarnings: string[] = [];
      loadConfig({ onWarning: (message) => doctorWarnings.push(message) });
      if (doctorWarnings.length)
        lines.push(`  config: WARN ${doctorWarnings.join("; ")}`);
      else lines.push("  config: ok");
    } catch (e) {
      lines.push(
        `  config: FAIL ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    try {
      const r = await provider.generate({
        model: modelOverride ?? "default",
        messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
        tools: [],
      });
      lines.push(`  provider generate: ok (${r.finishReason})`);
    } catch (e) {
      lines.push(
        `  provider generate: FAIL ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    lines.push(...formatMcpDoctor(mcpManager.status()));
    return lines.join("\n");
  }

  function mcpPickerItems(): PickerItem[] {
    return mcpManager.status().map((status) => ({
      value: status.name,
      label: `${status.enabled ? "[on]" : "[off]"} ${status.name}`,
      description: `${
        status.enabled
          ? status.state === "needs_auth"
            ? "needs auth"
            : status.state
          : "disabled"
      }${status.transport ? ` · ${status.transport}` : ""}${
        status.protocolVersion ? ` · ${status.protocolVersion}` : ""
      }${status.toolCount ? ` · ${status.toolCount} tools` : ""}${
        status.lastError ? ` · ${status.lastError}` : ""
      } · space to ${status.enabled ? "disable" : "enable"}`,
    }));
  }

  function openMcpPicker(): void {
    if (mcpManager.serverNames().length === 0) {
      appendLine("MCP servers: none configured");
      return;
    }
    uiModalOpen = true;
    let picker: ReturnType<typeof openSearchablePicker>;
    let toggleTimer: ReturnType<typeof setInterval> | undefined;
    let pendingToggle: Promise<void> = Promise.resolve();
    const stopSpinner = (): void => {
      if (toggleTimer === undefined) return;
      clearInterval(toggleTimer);
      toggleTimer = undefined;
    };
    picker = openSearchablePicker({
      tui,
      container: dropdownContainer,
      title: "MCP servers",
      theme,
      items: mcpPickerItems(),
      closeOnSelect: false,
      onToggle: (item) => {
        pendingToggle = pendingToggle.then(async () => {
          const status = mcpManager.status().find((s) => s.name === item.value);
          if (!status) return;
          const disabled = status.enabled;
          const verb = disabled ? "disconnecting" : "connecting";
          let frame = 0;
          const show = (): void =>
            picker.setStatus(`${SPINNER_FRAMES[frame]} ${verb} ${item.value}…`);
          stopSpinner();
          show();
          toggleTimer = setInterval(() => {
            frame = (frame + 1) % SPINNER_FRAMES.length;
            show();
          }, 120);
          toggleTimer.unref?.();
          try {
            await mcpManager.setEnabled(item.value, !disabled);
            runtime.setTools(currentTools(true));
            saveMcpDisabled(item.value, disabled);
            stopSpinner();
            picker.updateItems(mcpPickerItems());
            picker.setStatus(
              `${item.value}: ${disabled ? "disabled" : "enabled"}`,
            );
            updateStatus();
          } catch (e) {
            stopSpinner();
            picker.setStatus(
              `failed to apply ${item.value}: ${
                e instanceof Error ? e.message : String(e)
              }`,
            );
          }
        });
      },
      onSelect: () => {
        stopSpinner();
        picker.close();
        uiModalOpen = false;
      },
      onCancel: () => {
        stopSpinner();
        uiModalOpen = false;
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = () => {
      stopSpinner();
      picker.close();
    };
    picker.setStatus("↑/↓ select · space toggle · enter close");
  }

  function openToolsPickerFlow(): boolean {
    if (currentToolInventory().noTools) return false;
    uiModalOpen = true;
    let handle: ReturnType<typeof openToolsPicker>;
    handle = openToolsPicker({
      tui,
      container: dropdownContainer,
      theme,
      getEntries: () => currentToolInventory().entries,
      toggleTool: toggleToolFromUi,
      onClose: () => {
        uiModalOpen = false;
        closeActiveOverlay = undefined;
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = () => {
      handle.close();
    };
    return true;
  }

  async function executeMcpCommand(
    args: string,
    deps: {
      say?: (line: string) => void;
      readCallbackUrl?: () => Promise<string>;
    } = {},
  ): Promise<string> {
    const trimmed = (args ?? "").trim();
    if (!trimmed) return formatMcpStatus(mcpManager.status());
    if (trimmed === "reconnect" || trimmed.startsWith("reconnect ")) {
      const server = trimmed.slice("reconnect".length).trim();
      try {
        if (server) await mcpManager.reconnect(server);
        else await mcpManager.reconnect();
      } catch (e) {
        return `mcp reconnect failed: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (useTools) {
        await mcpManager.syncTools();
        runtime.setTools(currentTools(true));
      }
      return formatMcpStatus(mcpManager.status());
    }
    const authMatch = /^auth\s+(\S+)$/.exec(trimmed);
    if (authMatch) {
      const name = authMatch[1];
      try {
        await mcpManager.authenticate(name, {
          openUrl: (url) => {
            deps.say?.(`sign-in URL for ${name}: ${url}`);
            openUrl(url);
          },
          readCallbackUrl: deps.readCallbackUrl,
        });
      } catch (e) {
        return `mcp auth failed for ${name}: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (useTools) runtime.setTools(currentTools(true));
      return formatMcpStatus(mcpManager.status());
    }
    const logoutMatch = /^logout\s+(\S+)$/.exec(trimmed);
    if (logoutMatch) {
      const name = logoutMatch[1];
      try {
        await mcpManager.logout(name);
      } catch (e) {
        return `mcp logout failed for ${name}: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (useTools) runtime.setTools(currentTools(true));
      return formatMcpStatus(mcpManager.status());
    }
    return "usage: /mcp [reconnect [server]|auth <server>|logout <server>]";
  }

  async function runMcp(args: string): Promise<void> {
    const trimmed = (args ?? "").trim();
    if (!trimmed) {
      openMcpPicker();
      return;
    }
    appendLine(
      await executeMcpCommand(trimmed, {
        say: (line) => appendLine(line),
      }),
    );
  }

  async function runExport(args: string): Promise<void> {
    const tokens = (args ?? "").trim().split(/\s+/).filter(Boolean);
    let format = "md";
    let force = false;
    let redact = true;
    const positional: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === "--format") {
        format = tokens[++i] ?? format;
      } else if (t.startsWith("--format=")) {
        format = t.slice("--format=".length);
      } else if (t === "--force") {
        force = true;
      } else if (t === "--no-redact") {
        redact = false;
      } else {
        positional.push(t);
      }
    }
    if (!isTranscriptFormat(format)) {
      appendLine(
        `unsupported export format: ${format} (use md, json, or html)`,
      );
      return;
    }
    const outPath = positional[0] || `${session.id}.${format}`;

    if (existsSync(outPath) && !force) {
      appendLine(`export refused: ${outPath} already exists (use --force)`);
      return;
    }

    if (!redact) {
      appendLine("warning: redaction disabled; secrets may be written to disk");
    }

    const content = renderTranscript(
      {
        id: session.id,
        title: sessionTitleFromEvents(session.events),
        workspace: session.workspace,
        provider: session.provider,
        messages: session.messages,
        events: session.events,
      },
      { format, redact },
    );
    writeFileSync(outPath, content, "utf8");
    appendLine(`exported session to ${outPath}`);
  }

  async function runCompact(args: string): Promise<void> {
    const focus = (args ?? "").trim();
    if (session.messages.length <= 6) {
      appendLine("nothing to compact");
      return;
    }
    const summary = await runtime.compactSession(session, focus || undefined);
    if (!summary) {
      appendLine(
        session.messages.length <= 6
          ? "nothing to compact"
          : "compaction failed; see the notice above",
      );
      return;
    }
    appendLine(`compacted: ${summary.slice(0, 200)}`);
  }

  async function runUpdate(args: string): Promise<void> {
    const checkOnly = (args ?? "").trim() === "--check";
    appendLine("checking for updates…", theme.tokens.dim);
    const latest = await fetchLatestVersion();
    if (!latest) {
      appendLine(
        "could not reach the npm registry; update manually: npm install -g atom-lite@latest",
        theme.tokens.warning,
      );
      return;
    }
    writeUpdateCache(latest);
    if (compareVersions(latest, VERSION) <= 0) {
      banner.setUpdateHint(null);
      appendLine(`atom-lite v${VERSION} is up to date`, theme.tokens.text);
      tui.requestRender();
      return;
    }
    if (checkOnly) {
      appendLine(
        `atom-lite v${latest} is available (current v${VERSION})`,
        theme.tokens.text,
      );
      return;
    }
    const plan = resolveInstallCommand(runningEntryPath());
    if (plan.message) {
      appendLine(
        `atom-lite v${latest} is available: ${plan.message}`,
        theme.tokens.text,
      );
      return;
    }
    appendLine(
      `updating atom-lite v${VERSION} -> v${latest} (${plan.command} ${plan.args.join(" ")})`,
      theme.tokens.dim,
    );
    const code = await runInstaller(plan, (line) =>
      appendLine(line, theme.tokens.dim),
    );
    if (code === 0) {
      banner.setUpdateHint(null);
      appendLine(
        `updated to v${latest} - restart atom-lite to use it`,
        theme.tokens.text,
      );
    } else {
      appendLine(
        `update failed${code === null ? "" : ` (exit ${code})`}; run manually: ${plan.command} ${plan.args.join(" ")}`,
        theme.tokens.warning,
      );
    }
    tui.requestRender();
  }

  input.onChange = (text: string) => {
    if (!suppressAttachmentPrune && text.length > 0) {
      prunePendingAttachments(text);
    }
    refreshInputBorder(text);
  };

  input.onSubmit = async (value: string) => {
    if (uiModalOpen || treeOperationGuard.isActive()) {
      input.setText(value);
      return;
    }
    const trimmed = value.trim();
    prunePendingAttachments(value);
    suppressAttachmentPrune = true;
    input.setText("");
    suppressAttachmentPrune = false;
    refreshInputBorder("");
    if (trimmed) {
      try {
        (input as any).addToHistory?.(trimmed);
      } catch {
        // Best effort; history is non-critical.
      }
    }
    if (!trimmed) {
      resetPendingAttachments();
      tui.requestRender();
      return;
    }

    // Shell mode: every line is a shell command. `!` alone (or as first char)
    // enters shell mode; Escape exits it.
    if (shellMode) {
      const cmd = trimmed.startsWith("!") ? trimmed.slice(1).trim() : trimmed;
      await runShellCommand(cmd);
      tui.requestRender();
      return;
    }

    // `!` as first character enters shell mode.
    const shellCommand = shellTriggerCommand(trimmed);
    if (shellCommand !== null) {
      shellMode = true;
      refreshInputBorder("");
      if (shellCommand) {
        await runShellCommand(shellCommand);
      }
      tui.requestRender();
      return;
    }

    refreshCommandRegistry();
    // One reporter for every command dispatch failure, slash or bare name, so
    // both paths surface the same attributable error line.
    const reportCommandFailure = (error: unknown): void => {
      appendLine(
        `command failed: ${error instanceof Error ? error.message : String(error)}`,
        theme.tokens.error,
      );
    };
    if (trimmed.startsWith("/")) {
      let result;
      try {
        result = await commandRegistry.dispatch(trimmed, commandContext);
      } catch (error) {
        reportCommandFailure(error);
        return;
      }
      if (result.exit) return;
      telemetry.commandRun({ command: result.name ?? "other", via: "tui" });
      if (!result.handled) {
        appendLine(
          `unknown command: ${trimmed.split(/\s+/)[0]} (type /help for a list of commands)`,
        );
      }
      return;
    }

    // Skills remain invokable by bare name, but still run through the registry.
    const bare = bareCommandName(commandRegistry, trimmed);
    if (bare) {
      try {
        await commandRegistry.dispatch(
          `/${bare} ${trimmed.slice(bare.length)}`,
          commandContext,
        );
        telemetry.commandRun({ command: bare, via: "tui" });
      } catch (error) {
        reportCommandFailure(error);
      }
      return;
    }

    const attached = takePromptAttachments();
    if (!attached.ok) {
      appendLine(attached.error, theme.tokens.error);
      input.setText(value);
      refreshInputBorder(value);
      tui.requestRender();
      return;
    }
    const modelText = appendAttachmentSuffix(trimmed, attached.relativePaths);
    resetPendingAttachments();

    if (activeTurnController) {
      messageQueue.push({
        text: trimmed,
        modelText,
        submittedAt: Date.now(),
      });
      trackQueued(recallStack, messageQueue, steeringQueue, "queued", trimmed);
      appendLine(`queued: ${trimmed}`, theme.tokens.dim);
      tui.requestRender();
      return;
    }
    const { mark, box } = markTurnStart(trimmed);
    await runTurn(modelText, Date.now(), { mark, prompt: trimmed, box });
  };

  approvals.handler = interactive
    ? (req) =>
        new Promise<ApprovalDecision>((resolve) => {
          uiModalOpen = true;
          closeOverlay();
          dropdownContainer.clear();
          activity.setPhase("waiting");
          const prompt = new ApprovalPrompt(req, (decision) => {
            uiModalOpen = false;
            dropdownContainer.clear();
            tui.setFocus(input);
            activity.setPhase("working");
            if (decision === "trust-session") {
              appendLine(
                "trusted this session: outside-workspace operations will run without approval",
                theme.tokens.dim,
              );
            }
            resolve(decision);
          });
          dropdownContainer.addChild(prompt);
          tui.setFocus(prompt);
          tui.requestRender();
        })
    : undefined;

  questions.handler = interactive
    ? (request, signal) =>
        new Promise<QuestionOutcome>((resolve) => {
          let settled = false;
          let attempts = 0;
          let timer: NodeJS.Timeout | undefined;

          const finish = (outcome: QuestionOutcome) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            if (timer) clearTimeout(timer);
            questionDock.clear();
            uiModalOpen = false;
            tui.setFocus(input);
            activity.setPhase("working");
            tui.requestRender();
            resolve(outcome);
          };
          const onAbort = () => finish({ status: "cancelled" });
          signal?.addEventListener("abort", onAbort, { once: true });

          // A permission request or another modal owns the keyboard first.
          // Wait for it instead of clobbering its prompt.
          const mount = () => {
            if (settled) return;
            if (uiModalOpen && attempts < 1200) {
              attempts += 1;
              timer = setTimeout(mount, 50);
              return;
            }
            if (uiModalOpen) {
              finish({
                status: "cancelled",
                message: "Another prompt is open; answer it first.",
              });
              return;
            }
            uiModalOpen = true;
            closeOverlay();
            dropdownContainer.clear();
            activity.setPhase("waiting");
            const prompt = new QuestionPromptView({
              questions: request.questions,
              theme,
              onOutcome: finish,
            });
            questionDock.addChild(prompt);
            tui.setFocus(prompt);
            tui.requestRender();
          };
          mount();
        })
    : undefined;

  process.on("SIGTERM", () => {
    attention.setActive(false);
    void endTelemetry("abort")
      .then(() => mcpManager.close())
      .finally(() => {
        tui.stop();
        process.exit(0);
      });
  });

  tui.start();
  attention.enable();
  // Pay the one-time cold render at startup so the first keystroke or wheel
  // event does not stall on layout/JIT warm-up.
  (tui as unknown as { doRender(): void }).doRender();
  if (
    updateCheckAllowed(process.env, config.ui.updateCheck) &&
    isManagedInstall(runningEntryPath())
  ) {
    void checkForUpdate().then((latest) => {
      if (!latest) return;
      banner.setUpdateHint(`v${latest} available · /update`);
      tui.requestRender();
    });
  }
  const configuredUntrusted =
    configuredAgent.warning !== undefined &&
    agentReg.untrusted().some((agent) => agent.name === config.runtime.agent);
  if (configuredAgent.warning && !configuredUntrusted) {
    appendLine(`atom-lite: ${configuredAgent.warning}`, theme.tokens.warning);
  }
  maybeReviewProjectTrust();
  process.once("exit", () => {
    attention.disable();
    if (mouseEnabled) mouseCapture.disable();
  });
  if (process.platform !== "win32") {
    process.on("SIGTSTP", () => {
      attention.disable();
      if (mouseEnabled) mouseCapture.disable();
      process.kill(process.pid, "SIGSTOP");
    });
    process.on("SIGCONT", () => {
      attention.enable();
      if (mouseEnabled) mouseCapture.enable();
      tui.requestRender();
    });
  }

  // Some terminals answer OSC 11 but not the colour-scheme report. Query the
  // background once and derive light/dark from its luminance.
  if (!noColor && typeof tui.queryTerminalColors === "function") {
    void tui
      .queryTerminalColors({ timeoutMs: 250 })
      .then((colors) => {
        const background = colors.background;
        if (!background) return;
        const luminance =
          (0.2126 * background.r +
            0.7152 * background.g +
            0.0722 * background.b) /
          255;
        terminalScheme = luminance > 0.5 ? "light" : "dark";
        if (themeName === "auto") applyTheme("auto", false);
      })
      .catch(() => {
        // Keep the static fallback.
      });
  }
}
