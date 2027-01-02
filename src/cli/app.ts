import { loadConfig } from "../config/load.js";
import {
  defaultAgentDir,
  defaultUserConfigPath,
  userConfigDir,
} from "../config/paths.js";
import { saveTheme, saveTreeFilterMode } from "../config/write.js";
import { resolveApiKey } from "../config/credentials.js";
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
  type BackgroundTask,
} from "../runtime/background-tasks.js";
import type { SubagentTranscript } from "../runtime/subagent-transcript.js";
import type { SubagentView } from "../runtime/subagent-view.js";
import { FrameCoalescer } from "../runtime/frame-coalescer.js";
import { StreamCoalescer } from "./stream-coalescer.js";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { isTranscriptFormat } from "../sessions/export.js";
import {
  appendAttachmentSuffix,
  formatMentionToken,
  MAX_ATTACHMENTS_PER_MESSAGE,
  stripAttachmentSuffix,
  validateAttachmentPath,
} from "../sessions/attachments.js";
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
  expandDirectoryPath,
  parseCommandInput,
  shadowedBuiltinTemplates,
  type CommandContext,
  type PromptTemplate,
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
import { runSessionListRequest } from "./session-list.js";
import {
  buildSessionUsageSummary,
  formatSessionUsage,
} from "../usage/session-summary.js";
import {
  fetchProviderUsage,
  hasQuotaEndpoint,
  type ProviderUsageState,
} from "../providers/quota.js";
import {
  DoubleEscapeTracker,
  doubleEscapeEligible,
  hasTreeEntries,
  listForkMessages,
  TreeOperationGuard,
  TREE_COMPACTION_WAIT_MESSAGE,
  type BranchSummaryChoice,
} from "./tree-flows.js";
import { DefaultAgentRegistry } from "../agents/registry.js";
import { InMemorySession } from "../sessions/store.js";
import { SessionLockError } from "../sessions/lock.js";
import { randomUUID } from "node:crypto";
import type { ExtensionLoader } from "../extensions/loader.js";
import { describeScopes } from "../extensions/manifest.js";
import { isProjectTrusted } from "../extensions/trust.js";
import {
  formatSessionSearch,
  sessionTitleFromEvents,
} from "../sessions/search.js";
import { createMouseCapture, shouldEnableMouse } from "./mouse.js";
import { createAttention } from "./attention.js";
import {
  getPreset,
  presetModelDefaults,
  providerLabel,
} from "../providers/catalog.js";
import {
  existingInstructionPaths,
  resolveConfiguredInstructionPatterns,
} from "../context/instructions.js";
import type { McpServerStatus } from "../mcp/types.js";
import type { Skill } from "../skills/registry.js";
import type { ModelInfo } from "../types.js";
import type { QuestionOutcome } from "../runtime/questions.js";
import type {
  DaemonCommandCatalog,
  DaemonEventPayloads,
  PendingApprovalView,
  PendingExtensionUiView,
  PendingQuestionView,
  SessionState,
  WebAgent,
  WebMcpServer,
  WebModel,
  WebProvider,
  WebToolSnapshot,
} from "../server/protocol.js";
import type {
  ExtensionUiAnswerBody,
  QuestionAnswerBody,
} from "../client/client.js";
import { toolPickerItems, toolPickerStatus } from "./tools-picker.js";

const HELP_TEXT =
  "atom-lite [task] [--provider NAME] [--model MODEL] [--goal STATEMENT] [--criteria LIST] [--check CMD] [--constraints TEXT] [--continue] [--session ID] [--list-sessions] [--search-sessions QUERY] [--no-tools] [--no-session] [--json] [--mode json] [-p] [--thinking LEVEL] [--tools NAMES] [--append-system-prompt FILE] [--time-budget SECONDS] [--standalone] [--server URL] [--theme NAME] [--no-color] [-e PATH|SOURCE] [--serve [PORT]] [--share] [--no-qr] [--no-browser] [--version] [--help]\n" +
  "atom-lite serve [port] [--hostname H] [--port N] [--cors O]... [--service] [--stdio] [--share] [--no-qr] [--no-browser]\n" +
  "atom-lite service <start|stop|restart|status|health|sessions|pair|get|set|unset|logs> [args]\n" +
  "atom-lite install <source> [flags]   install an extension (npm:, git:, owner/repo, path)\n" +
  "atom-lite remove|uninstall <id|source>  remove an installed extension\n" +
  "atom-lite extension <install|link|new|remove|uninstall|list|update|enable|disable|doctor|test> [source|id] [flags]\n" +
  "atom-lite extension test <path>  run an extension fixture without a provider\n" +
  "atom-lite export [session-id] [--format md|json|html] [--out path] [--force] [--no-redact]\n";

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

function hasLocalExtensionCandidates(
  config: ReturnType<typeof loadConfig>,
  strictCliSources: boolean,
): boolean {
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
  ) {
    return true;
  }
  return (
    existsSync(join(defaultAgentDir(), "settings.json")) ||
    existsSync(join(process.cwd(), ".pi", "settings.json"))
  );
}

async function maybeLoadServeExtensions(options: {
  config: ReturnType<typeof loadConfig>;
  extensionPaths: string[];
  oneRunNpmSources: string[];
  oneRunGitSources: string[];
}): Promise<ExtensionLoader | undefined> {
  const strictCliSources =
    options.extensionPaths.length +
      options.oneRunNpmSources.length +
      options.oneRunGitSources.length >
    0;
  if (!hasLocalExtensionCandidates(options.config, strictCliSources)) {
    return undefined;
  }
  const [
    { ExtensionLoader: RealExtensionLoader },
    { createDefaultExtensionUI },
  ] = await Promise.all([
    import("../extensions/loader.js"),
    import("../extensions/ui.js"),
  ]);
  const loader = new RealExtensionLoader({
    cliPaths: options.extensionPaths,
    oneRunNpmSources: options.oneRunNpmSources,
    oneRunGitSources: options.oneRunGitSources,
    strictCliSources,
    cwd: process.cwd(),
    agentDir: defaultAgentDir(),
    userDir: join(userConfigDir(), "extensions"),
    projectDir: process.cwd(),
    hasUI: false,
    session: new InMemorySession(
      randomUUID(),
      process.cwd(),
      options.config.defaultProvider,
    ),
    uiFactory: (registries, ctx) =>
      createDefaultExtensionUI(registries, ctx, {}),
  });
  try {
    await loader.loadAll();
  } catch (err) {
    if (strictCliSources) throw err;
    loader.reportTopLevelError(err, "loadAll");
  }
  return loader;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
  let goalStatementOpt: string | undefined;
  const goalCriteriaOpt: Array<
    string | { text: string; check?: { kind: "command"; command: string } }
  > = [];
  let goalConstraintsOpt: string | undefined;
  let shareMode = false;
  let showQr = true;
  let noBrowser = false;
  let serverUrl: string | undefined;
  let serverMissingError = false;
  let standaloneMode = false;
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
    else if (a === "--server" || a.startsWith("--server=")) {
      const value = a === "--server" ? args[++i] : a.slice("--server=".length);
      if (value === undefined || value.trim() === "") {
        serverMissingError = true;
      } else {
        serverUrl = value.trim();
      }
    } else if (a === "--standalone") {
      standaloneMode = true;
    } else if (a === "--serve") {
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
    } else if (a === "--goal") {
      const value = args[++i];
      if (value && value.trim()) goalStatementOpt = value.trim();
    } else if (a === "--criteria") {
      const value = args[++i];
      if (value) {
        for (const piece of value.split(/\r?\n|;/)) {
          const trimmed = piece.trim();
          if (trimmed) goalCriteriaOpt.push(trimmed);
        }
      }
    } else if (a === "--check") {
      const value = args[++i];
      if (value && value.trim()) {
        goalCriteriaOpt.push({
          text: value.trim(),
          check: { kind: "command", command: value.trim() },
        });
      }
    } else if (a === "--constraints") {
      const value = args[++i];
      if (value !== undefined) goalConstraintsOpt = value.trim();
    } else if (a === "--help") {
      process.stdout.write(HELP_TEXT);
      return;
    } else if (a.startsWith("--")) {
      process.stderr.write(`atom-lite: ignoring unknown option ${a}\n`);
    } else {
      positional.push(a);
    }
  }

  if (showVersion) {
    process.stdout.write(VERSION + "\n");
    return;
  }

  if (serverMissingError) {
    const message = "--server requires a URL";
    if (jsonMode) {
      process.stderr.write(`${JSON.stringify({ error: message })}\n`);
    } else {
      process.stderr.write(`atom-lite: ${message}\n`);
    }
    process.exitCode = 1;
    return;
  }

  if (serverUrl !== undefined && standaloneMode) {
    const message = "--server and --standalone cannot be combined";
    if (jsonMode) {
      process.stderr.write(`${JSON.stringify({ error: message })}\n`);
    } else {
      process.stderr.write(`atom-lite: ${message}\n`);
    }
    process.exitCode = 1;
    return;
  }

  if (listSessions || searchSessionsQuery !== undefined) {
    runSessionListRequest({ list: listSessions, query: searchSessionsQuery });
    return;
  }

  if (
    thinkingOverride &&
    ![
      "off",
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ].includes(thinkingOverride)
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

  const configWarnings: string[] = [];
  const config = loadConfig({
    onWarning: (message) => configWarnings.push(message),
  });
  if (noSession) config.sessions.enabled = false;

  const taskArgs = positional.filter((p) => !p.startsWith("__"));

  // ---- Legacy `--serve [PORT]` / `--share` foreground server mode ----
  if (serveMode) {
    if (taskArgs.length > 0) {
      process.stderr.write(
        "atom-lite: a task argument is ignored in --serve mode; type it in the browser\n",
      );
    }
    const [
      { resolveTheme },
      { runServerProcess },
      { webThemeFor, webThemeNameFor },
    ] = await Promise.all([
      import("./theme.js"),
      import("../server/process.js"),
      import("../server/web-surface.js"),
    ]);
    const resolvedWebTheme = resolveTheme(themeOverride ?? config.ui.theme, {
      noColor,
      env: process.env,
    });
    const serveExtensionLoader = await maybeLoadServeExtensions({
      config,
      extensionPaths,
      oneRunNpmSources,
      oneRunGitSources,
    });
    let serveDone = false;
    const guardSignal = (sig: "SIGINT" | "SIGTERM") => {
      if (serveDone) return;
      if (process.listenerCount(sig) <= 1) {
        const retry = setTimeout(() => {
          if (!serveDone) process.emit(sig, sig);
        }, 10);
        retry.unref();
      }
    };
    const onServeSigint = () => guardSignal("SIGINT");
    const onServeSigterm = () => guardSignal("SIGTERM");
    process.on("SIGINT", onServeSigint);
    process.on("SIGTERM", onServeSigterm);
    try {
      await runServerProcess({
        mode: "default",
        port: servePort,
        share: shareMode,
        showQr,
        noBrowser,
        theme: webThemeFor(resolvedWebTheme.mode),
        themeName: webThemeNameFor(resolvedWebTheme.id),
        workspace: process.cwd(),
      });
    } finally {
      serveDone = true;
      process.off("SIGINT", onServeSigint);
      process.off("SIGTERM", onServeSigterm);
      await serveExtensionLoader?.notifySessionEnd().catch(() => {});
    }
    return;
  }

  const interactive = process.stdin.isTTY === true && !jsonMode && !printMode;

  // Read piped stdin before deciding headless vs interactive so piped tasks
  // never spin up a local runtime or TUI.
  let stdinTask = "";
  if (!process.stdin.isTTY && taskArgs.length === 0) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    stdinTask = Buffer.concat(chunks).toString("utf8").trim();
  }
  const oneShot = (taskArgs.join(" ").trim() || stdinTask).trim();

  const hasCliExtensions =
    extensionPaths.length + oneRunNpmSources.length + oneRunGitSources.length >
    0;
  const extensionsOpt = hasCliExtensions
    ? {
        ...(extensionPaths.length > 0 ? { paths: extensionPaths } : {}),
        ...(oneRunNpmSources.length > 0 ? { npm: oneRunNpmSources } : {}),
        ...(oneRunGitSources.length > 0 ? { git: oneRunGitSources } : {}),
      }
    : undefined;

  // ---- Headless / one-shot mode (routed through daemon HTTP+SSE) ----
  if (oneShot || !interactive || goalStatementOpt) {
    for (const message of configWarnings) {
      process.stderr.write(`atom-lite: ${message}\n`);
    }
    if (
      config.sessions.enabled === false &&
      (sessionOverride || positional.includes("__continue__"))
    ) {
      process.stderr.write(
        "atom-lite: sessions are disabled in config; starting an ephemeral session\n",
      );
    }
    const { runHeadlessOverDaemon } =
      await import("../client/headless-runner.js");
    const exitCode = await runHeadlessOverDaemon({
      prompt: oneShot || (goalStatementOpt ? "" : " "),
      workspace: process.cwd(),
      ...(goalStatementOpt
        ? {
            goal: {
              statement: goalStatementOpt,
              ...(goalCriteriaOpt.length > 0
                ? { criteria: goalCriteriaOpt }
                : {}),
              ...(goalConstraintsOpt
                ? { constraints: goalConstraintsOpt }
                : {}),
            },
          }
        : {}),
      server: serverUrl,
      standalone: standaloneMode,
      session: sessionOverride,
      continueSession: positional.includes("__continue__"),
      noSession: noSession || config.sessions.enabled === false,
      provider: providerOverride,
      model: modelOverride,
      thinking: thinkingOverride,
      tools: toolAllowlist.size > 0 ? [...toolAllowlist] : undefined,
      noTools: positional.includes("__notools__"),
      appendSystemPrompt: appendedSystemPrompt.trim() || undefined,
      timeBudgetSec,
      extensions: extensionsOpt,
      jsonMode,
      jsonEventStream,
    });
    if (exitCode !== 0) process.exitCode = exitCode;
    return;
  }

  // ---- Interactive TUI over daemon (`TuiDaemonBridge`) ----
  try {
    const remoteCatalog = await import("../providers/remote-catalog.js");
    remoteCatalog.ensureRemoteCatalogLoaded();
    remoteCatalog.startRemoteCatalogRefresh();
  } catch {
    // Offline or broken cache: provider lookups fall back to bundled data.
  }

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

  // Automatic checkpoints were removed (ADR 0018); sweep up orphaned capture
  // directories left by terminated workers.
  try {
    purgeOrphanCheckpoints();
  } catch {
    // Best effort; never block startup on legacy cleanup.
  }

  if (
    config.sessions.enabled === false &&
    (sessionOverride || positional.includes("__continue__"))
  ) {
    process.stderr.write(
      "atom-lite: sessions are disabled in config; starting an ephemeral session\n",
    );
  }

  const { connectTuiToDaemon } = await import("../client/tui-bridge.js");
  let bridge: Awaited<ReturnType<typeof connectTuiToDaemon>>;
  try {
    bridge = await connectTuiToDaemon({
      server: serverUrl,
      standalone: standaloneMode,
      autostart: true,
      surface: "cli",
      sessionId: sessionOverride,
      continueLatest: positional.includes("__continue__"),
      noSession: noSession || config.sessions.enabled === false,
      workspace: process.cwd(),
      provider: providerOverride,
      model: modelOverride,
      variant: thinkingOverride
        ? thinkingOverride === "off"
          ? "none"
          : thinkingOverride
        : undefined,
      tools: toolAllowlist.size > 0 ? [...toolAllowlist] : undefined,
      noTools: positional.includes("__notools__"),
      appendSystemPrompt: appendedSystemPrompt.trim() || undefined,
      timeBudgetSec,
      extensions: extensionsOpt,
    });
  } catch (err) {
    if (err instanceof SessionLockError) {
      process.stderr.write(`atom-lite: ${err.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  if (bridge.session.workspace !== process.cwd()) {
    try {
      process.chdir(bridge.session.workspace);
    } catch {
      // Remote daemon or unavailable local path: keep current cwd.
    }
  }

  const [
    initialModels,
    initialProviders,
    initialAgents,
    initialCatalog,
    initialMcp,
    initialTools,
    initialSubagents,
    initialLspEnabled,
    { resolveTheme, themeLabel, themeNames, markdownThemeFor },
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
      CombinedAutocompleteProvider,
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
    bridge.listModels().catch(() => [] as WebModel[]),
    bridge.listProviders().catch(() => [] as WebProvider[]),
    bridge.listAgents().catch(() => [] as WebAgent[]),
    bridge.listCommands().catch(
      () =>
        ({
          extensionCommands: [],
          promptTemplates: [],
          skills: [],
        }) as DaemonCommandCatalog,
    ),
    bridge.listMcp().catch(() => [] as WebMcpServer[]),
    bridge.toolsStatus().catch(() => undefined),
    bridge.listSubagents().catch(() => [] as SubagentView[]),
    bridge.lspStatus().catch(() => config.lsp.enabled),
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

  // Cached daemon snapshots kept fresh via HTTP responses and SSE events.
  let cachedModels: WebModel[] = initialModels;
  let cachedProviders: WebProvider[] = initialProviders;
  let cachedAgents: WebAgent[] = initialAgents;
  let cachedCatalog: DaemonCommandCatalog = initialCatalog;
  let cachedMcp: WebMcpServer[] = initialMcp;
  let cachedToolsSnapshot: WebToolSnapshot | undefined = initialTools;
  let subagentViewsCache: SubagentView[] = initialSubagents;
  const subagentTranscriptCache = new Map<string, SubagentTranscript>();
  let currentLspEnabled: boolean = initialLspEnabled;

  // Serialize asynchronous session mutations (e.g. /bash-only, Tab mode,
  // variant change) so the next prompt always sees the updated daemon state.
  let mutationChain: Promise<void> = Promise.resolve();
  function enqueueMutation(fn: () => Promise<unknown>): void {
    mutationChain = mutationChain
      .catch(() => {})
      .then(async () => {
        try {
          await fn();
        } catch (err) {
          appendLine(`atom-lite: ${errorText(err)}`, theme.tokens.error);
          tui.requestRender();
        }
      });
  }
  async function flushPendingMutations(): Promise<void> {
    await mutationChain.catch(() => {});
  }

  let currentMode: "plan" | "yolo" = bridge.session.mode;
  let currentBashOnly: boolean = bridge.session.bashOnly;
  let variantId: string = bridge.session.variant || DEFAULT_VARIANT_ID;

  function profileConfig(profile: string): Record<string, unknown> | undefined {
    return (config.providers as Record<string, unknown>)[profile] as
      Record<string, unknown> | undefined;
  }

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

  function resolveCapsFor(profile: string, model: string): ModelInfo {
    const webEntry = cachedModels.find(
      (entry) => entry.provider === profile && entry.model === model,
    );
    const pcfg = profileConfig(profile);
    const base = resolveModelCapabilities(profile, model, {
      profileContextWindow:
        webEntry?.contextWindow ??
        (typeof pcfg?.contextWindow === "number"
          ? pcfg.contextWindow
          : undefined),
      ...capabilityOptions(profile, model),
    });
    if (webEntry) {
      const variants =
        webEntry.variants && webEntry.variants.length > 0
          ? webEntry.variants.map((id) => {
              const existing = base.variants?.find((v) => v.id === id);
              return existing ?? { id, settings: {} };
            })
          : base.variants;
      return {
        ...base,
        contextWindow: webEntry.contextWindow ?? base.contextWindow,
        reasoning: webEntry.reasoning ?? base.reasoning,
        variants,
      };
    }
    return base;
  }

  let currentModelCapabilities: ModelInfo | undefined = resolveCapsFor(
    bridge.session.provider,
    bridge.session.model,
  );

  // Local background task manager solely for interactive `!shell` handoff.
  const shellBackgroundTasks = new BackgroundTaskManager({
    shell: config.shell,
    maxConcurrent: config.subagents.maxConcurrent,
    jobTimeoutMs: config.subagents.timeoutMs,
  });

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

  let themeName = themeOverride ?? config.ui.theme;
  if (noColor) themeName = "ansi";
  let terminalScheme: "dark" | "light" | undefined;
  let theme: Theme = resolveTheme(themeName, {
    noColor,
    env: process.env,
    scheme: terminalScheme,
  });

  const goalPanel = new GoalPanel(theme);
  goalPanel.setState(bridge.session.goal);

  const transcript = new Transcript(theme);
  const banner = new Banner(theme);
  if (config.ui.startupTips) banner.setTip(pickStartupTip());
  const startupSummary = new StartupSummary(theme);
  startupSummary.setMode(config.ui.startupSummary);
  const content = new VStack([banner, startupSummary, transcript.container]);
  const output = new ScrollView(content, {
    follow: "end",
    primary: true,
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
    if (displayPath.length > 44) {
      const parts = displayPath.split("/").filter(Boolean);
      const tail2 = parts.slice(-2).join("/");
      displayPath =
        tail2.length <= 42
          ? `…/${tail2}`
          : `…/${parts[parts.length - 1] ?? displayPath.slice(-40)}`;
    }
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

  let cwdLabel = headerLabel();
  const statusBar = new StatusLine(theme);
  const configWarning = new ConfigWarning(theme);
  configWarning.setMessages(configWarnings);
  const footer = new Footer(theme);
  const activity = new Activity({ theme, onChange: () => updateStatus() });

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

  function buildCatalogPromptTemplates(): PromptTemplate[] {
    return cachedCatalog.promptTemplates.map((tpl) => ({
      name: tpl.name,
      description: tpl.description,
      content: tpl.content,
      source: tpl.source === "project" ? "project" : "user",
      path: tpl.name,
    }));
  }

  function buildCatalogSkills(): Skill[] {
    return cachedCatalog.skills.map(
      (s) =>
        ({
          name: s.name,
          description: s.description,
          scope: s.scope ?? "global",
          path: s.name,
        }) as Skill,
    );
  }

  function buildCatalogExtensionCommands() {
    return cachedCatalog.extensionCommands.map((cmd) => ({
      name: cmd.name,
      description: cmd.description ?? "",
      category: cmd.category ?? "Extensions",
      argumentHint: cmd.argumentHint,
      run: async (cmdArgs: string) => {
        const res = await bridge.runExtensionCommand(
          cmd.name,
          cmdArgs || undefined,
        );
        if (res.output) appendLine(res.output);
      },
    }));
  }

  let commandRegistry = createCommandRegistry({
    skills: buildCatalogSkills(),
    extensionCommands: buildCatalogExtensionCommands(),
    promptTemplates: buildCatalogPromptTemplates(),
  });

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
    { ok: true; relativePaths: string[] } | { ok: false; error: string } => {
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
      sessionId: bridge.sessionId,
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

  function buildStartupSummaryData() {
    const issues: Array<{
      path: string;
      message: string;
      level: "error" | "warning";
    }> = [];
    for (const server of cachedMcp) {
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
    let contextFiles: string[] = [];
    try {
      const configured = resolveConfiguredInstructionPatterns(
        config.instructions,
        process.cwd(),
      );
      contextFiles = existingInstructionPaths([
        join(userConfigDir(), "AGENTS.md"),
        join(process.cwd(), "AGENTS.md"),
        join(process.cwd(), "CLAUDE.md"),
        ...configured.paths,
      ]);
    } catch {
      contextFiles = [];
    }
    return {
      workspace: bridge.session.workspace,
      contextFiles,
      skills: cachedCatalog.skills.map((s) => ({
        name: s.name,
        path: s.name,
        scope: (s.scope ?? "global") as "global" | "project",
      })),
      prompts: cachedCatalog.promptTemplates.map((p) => ({
        name: p.name,
        source: (p.source === "project" ? "project" : "user") as
          "user" | "project",
      })),
      extensions: [],
      mcpServers: cachedMcp as McpServerStatus[],
      issues,
    };
  }

  let startupSummaryReady = false;
  function refreshStartupSummary(): void {
    if (!startupSummaryReady) return;
    startupSummary.setData(buildStartupSummaryData());
    tui.requestRender();
  }

  startupSummary.setData(buildStartupSummaryData());
  if (config.ui.startupSummary === "expanded") {
    startupSummary.setExpanded(true);
  }
  startupSummaryReady = true;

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

  function rebuildCommandRegistry(): void {
    const templates = buildCatalogPromptTemplates();
    commandRegistry = createCommandRegistry({
      skills: buildCatalogSkills(),
      extensionCommands: buildCatalogExtensionCommands(),
      promptTemplates: templates,
    });
    refreshAutocompleteProvider();
  }

  async function refreshCommandRegistryFromDaemon(): Promise<void> {
    try {
      cachedCatalog = await bridge.listCommands();
      rebuildCommandRegistry();
      refreshStartupSummary();
    } catch {
      // Best effort.
    }
  }

  refreshAutocompleteProvider();

  // Skills autocomplete (fill input) rather than executing immediately when
  // selected from the autocomplete list.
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
      // Terminals without colour-scheme reports keep the fallback.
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

  function closeOverlay(): void {
    dialogBoundary.cancelAll("dialog overlay closed");
    const close = closeActiveOverlay;
    closeActiveOverlay = undefined;
    close?.();
  }

  function finalizeText(): void {
    flushPendingStreamText();
    streamText.finalize();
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

  function appendDelta(delta: string): void {
    streamCoalescer.append(delta);
  }

  let refreshSubagentPicker: (() => void) | undefined;
  let subagentTranscriptView:
    InstanceType<typeof SubagentTranscriptView> | undefined;
  let subagentTranscriptHandle: ReturnType<typeof tui.showOverlay> | undefined;
  let returnToSubagentPicker = false;

  function openSubagentPicker(initialTaskId?: string): boolean {
    if (!interactive) return false;
    uiModalOpen = true;
    const buildItems = () => subagentPickerItems(subagentViewsCache);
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
    void bridge
      .listSubagents()
      .then((views) => {
        subagentViewsCache = views;
        if (refreshSubagentPicker === update) {
          update();
          tui.requestRender();
        }
      })
      .catch(() => {});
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
        getViews: () => subagentViewsCache,
        getTranscript: (id, childSessionId) => {
          const cached = subagentTranscriptCache.get(id);
          void bridge
            .subagentTranscript(id)
            .then((fresh) => {
              subagentTranscriptCache.set(id, fresh);
              if (
                subagentTranscriptView?.isOpen &&
                subagentTranscriptView.activeTaskId === id
              ) {
                subagentTranscriptView.setTranscript(fresh);
                tui.requestRender();
              }
            })
            .catch(() => {});
          return (
            cached ?? {
              taskId: id,
              childSessionId,
              updatedAt: Date.now(),
              entries: [],
              truncated: false,
            }
          );
        },
        stop: (id) => {
          void bridge
            .stopSubagent(id)
            .then(() => bridge.listSubagents())
            .then((views) => {
              subagentViewsCache = views;
              refreshSubagentPicker?.();
              updateStatus();
              tui.requestRender();
            })
            .catch((err) => {
              const msg = `failed to stop subagent ${id}: ${errorText(err)}`;
              if (subagentTranscriptView?.isOpen) {
                subagentTranscriptView.setNotice(msg);
              } else {
                appendLine(msg, theme.tokens.error);
              }
              tui.requestRender();
            });
        },
        stopAll: () => {
          void bridge
            .stopSubagents()
            .then(() => bridge.listSubagents())
            .then((views) => {
              subagentViewsCache = views;
              refreshSubagentPicker?.();
              updateStatus();
              tui.requestRender();
            })
            .catch(() => {});
        },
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

  reportShadowedBuiltinTemplates(cachedCatalog.promptTemplates);

  // Turn lifecycle mirrors driven by SSE `turn.started` / `turn.completed`.
  let turnStartedAt = 0;
  let turnOutputTokens = 0;
  let turnModelMs = 0;
  let pendingDrawnUserBoxes = 0;
  const turnTimingRef: {
    current?: import("../agent/types.js").TurnTiming;
  } = {};
  const currentTurnTiming = ():
    import("../agent/types.js").TurnTiming | undefined => turnTimingRef.current;

  let shellMode = false;
  let rewriteInFlight = false;
  let altDArmedAt: number | null = null;
  const doubleEscapeTracker = new DoubleEscapeTracker();

  const userMessageTargets = new WeakMap<
    InstanceType<typeof UserBox>,
    { ordinal: number; prompt?: string }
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
    for (const message of bridge.session.messages) {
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
    const plain = stripAttachmentSuffix(prompt);
    const box = new UserBox(`> ${plain}`);
    transcript.add(box);
    wireUserBox(box, countUserMessages(), plain.trim());
    tui.requestRender();
    return { mark, box };
  }

  /** Submit a turn prompt to the daemon (queued if busy, started if idle). */
  async function submitPromptTurn(
    modelText: string,
    displayText?: string,
  ): Promise<void> {
    await flushPendingMutations();
    const shown = stripAttachmentSuffix(displayText ?? modelText).trim();
    if (bridge.isTurnActive()) {
      try {
        await bridge.queueInput(modelText);
      } catch (err) {
        appendLine(`atom-lite: ${errorText(err)}`, theme.tokens.error);
      }
      tui.requestRender();
      return;
    }
    if (shown) {
      markTurnStart(shown);
      pendingDrawnUserBoxes += 1;
    }
    activity.start("formulating");
    turnStartedAt = Date.now();
    turnOutputTokens = 0;
    turnModelMs = 0;
    turnTimingRef.current = undefined;
    doubleEscapeTracker.reset();
    try {
      const res = await bridge.submitInput(modelText);
      if (res.queued && shown && pendingDrawnUserBoxes > 0) {
        // Rare race: another client started a turn just before ours landed.
        pendingDrawnUserBoxes -= 1;
      }
    } catch (err) {
      if (shown && pendingDrawnUserBoxes > 0) pendingDrawnUserBoxes -= 1;
      activity.stop();
      turnStartedAt = 0;
      appendLine(`atom-lite: ${errorText(err)}`, theme.tokens.error);
    }
    tui.requestRender();
  }

  async function runUndo(keepFiles = false): Promise<void> {
    if (bridge.isTurnActive()) {
      await bridge.stopTurn().catch(() => {});
    }
    let res: Awaited<ReturnType<typeof bridge.undo>>;
    try {
      res = await bridge.undo(keepFiles ? { keepFiles: true } : undefined);
    } catch (err) {
      appendLine(`Undo failed: ${errorText(err)}`, theme.tokens.error);
      tui.requestRender();
      return;
    }
    const record = res.record;
    if (!record) {
      appendLine("Nothing to undo");
      tui.requestRender();
      return;
    }
    restoreTranscript(bridge.session);
    resetPendingAttachments();
    if (record.prompt) {
      const cleanPrompt = stripAttachmentSuffix(record.prompt).trim();
      input.setText(cleanPrompt);
      refreshInputBorder(cleanPrompt);
    }
    if (keepFiles) {
      appendLine(
        "Undo: rewound conversation (files left unchanged)",
        theme.tokens.success,
      );
    } else if (record.files.length > 0) {
      appendLine(
        `Undo: reverted ${record.files.length} file(s)`,
        theme.tokens.success,
      );
      for (const entry of record.diff) {
        appendLine(entry.diff, theme.tokens.dim);
      }
    } else {
      appendLine(
        "Undo: rewound conversation (file undo requires a git repository)",
        theme.tokens.success,
      );
    }
    updateStatus();
    tui.requestRender();
  }

  async function runRedo(): Promise<void> {
    if (bridge.isTurnActive()) {
      await bridge.stopTurn().catch(() => {});
    }
    let res: Awaited<ReturnType<typeof bridge.redo>>;
    try {
      res = await bridge.redo();
    } catch (err) {
      appendLine(`Redo failed: ${errorText(err)}`, theme.tokens.error);
      tui.requestRender();
      return;
    }
    const record = res.record;
    if (!record) {
      appendLine("Nothing to redo");
      tui.requestRender();
      return;
    }
    restoreTranscript(bridge.session);
    if (record.prompt) {
      const cleanPrompt = stripAttachmentSuffix(record.prompt).trim();
      if (
        input.getText() === cleanPrompt ||
        input.getText() === record.prompt
      ) {
        input.setText("");
        refreshInputBorder("");
      }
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
    updateStatus();
    tui.requestRender();
  }

  async function promptBtwQuestion(): Promise<string | undefined> {
    return new Promise<string | undefined>((resolvePromise) => {
      if (!interactive) {
        resolvePromise(undefined);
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
        resolvePromise(value);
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
    return new Promise<void>((resolvePromise) => {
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
          resolvePromise();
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
    let q = question.trim();
    if (!q) {
      q = (await promptBtwQuestion()) ?? "";
      if (!q) {
        appendLine("usage: /btw <question>");
        tui.requestRender();
        return;
      }
    }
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
      const answer = await bridge.btw(q, { signal: controller.signal });
      await showBtwAnswer(q, answer);
    } catch (err) {
      closeOverlay();
      dropdownContainer.clear();
      uiModalOpen = false;
      appendLine(`atom-lite: ${errorText(err)}`, theme.tokens.error);
      tui.requestRender();
    } finally {
      removeLoadingInput();
      closeActiveOverlay = undefined;
    }
  }

  async function changeDirectory(directory: string): Promise<void> {
    if (bridge.isTurnActive()) {
      appendLine("finish the turn first", theme.tokens.error);
      tui.requestRender();
      return;
    }
    const expanded = expandDirectoryPath(directory);
    let resolved: string;
    try {
      resolved = realpathSync(resolve(expanded));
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
      const state = await bridge.changeWorkspace(resolved);
      try {
        process.chdir(state.workspace);
      } catch {
        // Remote workspace may not exist locally.
      }
      refreshAutocompleteProvider();
      resetPendingAttachments();
      await refreshCommandRegistryFromDaemon();
      refreshStartupSummary();
      cwdLabel = headerLabel();
      updateStatus();
      appendLine(`directory: ${state.workspace}`, theme.tokens.success);
    } catch (err) {
      appendLine(`cd: ${errorText(err)}`, theme.tokens.error);
    }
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

  /** Run a shell command directly locally in shell mode (`!` prefix). */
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
      const {
        shell,
        args: shellArgs,
        options,
      } = shellInvocation(command, config.shell);
      const child = spawn(shell, shellArgs, {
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
      const exit = new Promise<ShellOutcome>((resolvePromise) => {
        resolveExit = resolvePromise;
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
          stderr = `COMMAND_FAILED: ${errorText(err)}`;
        }
        settle({ kind: "foreground", code: null, signal: null });
      });
      const handoffToBackground = (): boolean => {
        if (settled) return false;
        child.stdout?.removeAllListeners("data");
        child.stderr?.removeAllListeners("data");
        try {
          const task = shellBackgroundTasks.adopt(
            command,
            child,
            stdout + stderr,
            start,
            {
              onComplete: (settledTask) => {
                box.setResult(formatBackgroundShellResult(settledTask), {
                  isError: settledTask.status !== "completed",
                });
                appendLine(
                  `background task ${settledTask.id}: ${settledTask.status} (exit ${settledTask.exitCode ?? "null"})`,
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
        shellBackgroundTasks.registerForegroundShell(handoffToBackground);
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
      const contentText = formatShellCommandResult({
        code: outcome.code,
        signal: outcome.signal,
        stdout,
        stderr,
        truncated,
        durationMs: Date.now() - start,
      });
      box.setResult(contentText, {
        isError: !(outcome.code === 0 && !outcome.signal && !stderr),
      });
    } catch (err) {
      box.setResult(`shell error: ${errorText(err)}`, { isError: true });
    }
    cwdLabel = headerLabel();
    updateStatus();
  }

  function updateStatus(): void {
    const usage = bridge.runtime.getContextUsage();
    const cum = bridge.runtime.getCumulativeUsage();
    const activeVariant = clampVariant(currentModelCapabilities, variantId);
    statusBar.setParts({
      left: `${bridge.session.provider}/${bridge.session.model || "default"}`,
      cwd: cwdLabel,
      variant: activeVariant ? `variant: ${activeVariant}` : undefined,
      mode: currentMode,
      bashOnly: currentBashOnly,
      agent: bridge.session.agent ?? "default",
      activity: activity.text(),
      subagents: subagentViewsCache.filter((view) => view.status === "running")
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
    updateStatus();
    enqueueMutation(() => bridge.setBashOnly(enabled));
  }

  function syncGoalPanel(): void {
    goalPanel.setState(bridge.session.goal);
    updateStatus();
    tui.requestRender();
  }

  function applyTheme(name: string, persist: boolean): void {
    themeName = name;
    theme = resolveTheme(name, {
      noColor,
      env: process.env,
      scheme: terminalScheme,
    });
    banner.setTheme(theme);
    startupSummary.setTheme(theme);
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
        appendLine(`warning: could not persist theme: ${errorText(err)}`);
      }
    }
    updateStatus();
    tui.requestRender();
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

  function syncLocalFromSessionState(state: SessionState): void {
    currentMode = state.mode;
    currentBashOnly = state.bashOnly;
    variantId = state.variant || DEFAULT_VARIANT_ID;
    currentModelCapabilities = resolveCapsFor(state.provider, state.model);
    goalPanel.setState(state.goal);
    refreshInputBorder();
    updateStatus();
  }

  // Initial status bar and footer state.
  syncLocalFromSessionState(bridge.getState());

  function buildModelItems(): PickerItem[] {
    const currentProvider = bridge.session.provider;
    const currentModel = bridge.session.model;
    const items: PickerItem[] = [];
    const seen = new Set<string>();
    const ordered = [...cachedModels].sort((a, b) => {
      if (a.provider === currentProvider && b.provider !== currentProvider)
        return -1;
      if (b.provider === currentProvider && a.provider !== currentProvider)
        return 1;
      return 0;
    });
    for (const entry of ordered) {
      const value = `${entry.provider}\u0000${entry.model}`;
      if (seen.has(value)) continue;
      seen.add(value);
      const isCurrent =
        entry.provider === currentProvider && entry.model === currentModel;
      const caps = resolveCapsFor(entry.provider, entry.model);
      items.push({
        value,
        label: `${entry.model}${isCurrent ? "  (current)" : ""}`,
        description: `${entry.label ?? providerLabel(entry.provider)} · ${modelFacts(caps)}`,
      });
    }
    if (items.length === 0) {
      const value = `${currentProvider}\u0000${currentModel}`;
      const caps = resolveCapsFor(currentProvider, currentModel);
      items.push({
        value,
        label: `${currentModel}  (current)`,
        description: `${providerLabel(currentProvider)} · ${modelFacts(caps)}`,
      });
    }
    return items;
  }

  async function switchToModel(profile: string, model: string): Promise<void> {
    try {
      const state = await bridge.switchModel(profile, model);
      syncLocalFromSessionState(state);
      if (variantIds(currentModelCapabilities).length === 0) {
        appendLine("no variants available for this model");
      }
    } catch (err) {
      appendLine(errorText(err), theme.tokens.error);
    }
    tui.requestRender();
  }

  function switchModelTarget(target: string): void {
    const rest = target.trim();
    if (!rest) {
      openModelPicker();
      return;
    }
    void bridge
      .switchModel(rest)
      .then((state) => {
        syncLocalFromSessionState(state);
        if (variantIds(currentModelCapabilities).length === 0) {
          appendLine("no variants available for this model");
        }
        tui.requestRender();
      })
      .catch((err) => {
        appendLine(errorText(err), theme.tokens.error);
        tui.requestRender();
      });
  }

  let modelsLastRefreshedAt = 0;
  let modelsRefreshSucceeded = false;
  const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;

  function openModelPicker(): void {
    uiModalOpen = true;
    let open = true;
    const picker = openSearchablePicker({
      tui,
      container: dropdownContainer,
      title: "Select model",
      theme,
      items: buildModelItems(),
      maxVisible: 15,
      onSelect: (item) => {
        open = false;
        uiModalOpen = false;
        const sep = item.value.indexOf("\u0000");
        const profile = item.value.slice(0, sep);
        const model = item.value.slice(sep + 1);
        void switchToModel(profile, model);
      },
      onCancel: () => {
        open = false;
        uiModalOpen = false;
      },
      onClose: () => {
        open = false;
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = picker.close;

    const stale =
      !modelsRefreshSucceeded ||
      Date.now() - modelsLastRefreshedAt >= MODEL_CACHE_TTL_MS;
    if (stale) {
      picker.setStatus("loading live models…");
      const activeProvider = bridge.session.provider;
      const beforeActive = new Set(
        cachedModels
          .filter((c) => c.provider === activeProvider)
          .map((c) => c.model),
      );
      void bridge
        .listModels({ refresh: true })
        .then((fresh) => {
          const freshActive = fresh.filter(
            (m) => m.provider === activeProvider,
          );
          const hadNewForActive =
            freshActive.length > beforeActive.size ||
            freshActive.some((m) => !beforeActive.has(m.model));
          cachedModels = fresh;
          if (hadNewForActive) {
            modelsRefreshSucceeded = true;
            modelsLastRefreshedAt = Date.now();
          }
          if (open) {
            picker.setStatus("");
            picker.updateItems(buildModelItems());
            tui.requestRender();
          }
        })
        .catch(() => {
          if (open) {
            picker.setStatus("");
            tui.requestRender();
          }
        });
    }
  }

  function providerItems(list: WebProvider[]): PickerItem[] {
    return list.map((entry) => {
      const status = !entry.requiresKey
        ? entry.local
          ? "local · no key"
          : "no key"
        : entry.hasKey
          ? "key saved"
          : entry.keyEnv
            ? `needs key (${entry.keyEnv})`
            : "needs key";
      return {
        value: entry.id,
        label: `${entry.configured ? "✓ " : "  "}${entry.label}`,
        description: `${entry.description} · ${status}`,
      };
    });
  }

  function closeApiKeyPrompt(): void {
    closeOverlay();
    dropdownContainer.clear();
    uiModalOpen = false;
    tui.setFocus(input);
    tui.requestRender();
  }

  function promptForApiKey(providerInfo: WebProvider): void {
    uiModalOpen = true;
    closeOverlay();
    dropdownContainer.clear();
    const wrapper = new Container();
    wrapper.addChild(
      new Text(theme.tokens.accent(`${providerInfo.label} API key`)),
    );
    if (providerInfo.keyUrl) {
      wrapper.addChild(
        new Text(theme.tokens.dim(`create one: ${providerInfo.keyUrl}`)),
      );
    }
    if (providerInfo.hasKey) {
      wrapper.addChild(
        new Text(
          theme.tokens.dim("a key is already saved — press Enter to keep it"),
        ),
      );
    }
    const secret = new SecretInput(
      "API key",
      providerInfo.hasKey
        ? "hidden (Enter keeps saved key)"
        : "paste key (hidden)",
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
      appendLine(`cancelled ${providerInfo.label} setup`);
    };
    secret.onSubmit = async (value: string) => {
      if (busy) return;
      const key = value.trim();
      if (!key && !providerInfo.hasKey) {
        status.setText(theme.tokens.dim("an API key is required"));
        tui.requestRender();
        return;
      }
      busy = true;
      status.setText(theme.tokens.dim("validating key…"));
      tui.requestRender();
      try {
        const res = await bridge.connectProvider(
          providerInfo.id,
          key || undefined,
        );
        cachedModels = res.models;
        cachedProviders = await bridge
          .listProviders()
          .catch(() => cachedProviders);
        closeApiKeyPrompt();
        const state = await bridge.switchModel(res.provider, res.model);
        syncLocalFromSessionState(state);
        appendLine(
          `provider: ${providerInfo.label} (${res.provider}) · model: ${res.model}`,
        );
      } catch (err) {
        busy = false;
        status.setText(theme.tokens.error(`✗ ${errorText(err)}`));
        secret.reset();
        tui.requestRender();
      }
    };
  }

  function startProviderSetup(profile: string): void {
    const info = cachedProviders.find((p) => p.id === profile);
    if (!info) {
      const preset = getPreset(profile);
      if (!preset) {
        appendLine(`unknown provider: ${profile}`);
        return;
      }
      if (!preset.requiresKey) {
        void bridge
          .connectProvider(preset.id)
          .then(async (res) => {
            cachedModels = res.models;
            const state = await bridge.switchModel(res.provider, res.model);
            syncLocalFromSessionState(state);
            appendLine(
              `provider: ${preset.label} (${res.provider}) · model: ${res.model}`,
            );
          })
          .catch((err) => {
            appendLine(`could not activate ${preset.label}: ${errorText(err)}`);
          });
        return;
      }
      promptForApiKey({
        id: preset.id,
        label: preset.label,
        description: preset.description,
        configured: Boolean(profileConfig(preset.id)),
        requiresKey: preset.requiresKey,
        keyEnv: preset.keyEnv,
        keyUrl: preset.keyUrl,
        local: Boolean(preset.local),
        hasKey: Boolean(resolveApiKey(preset.id, { apiKeyEnv: preset.keyEnv })),
      });
      return;
    }
    if (!info.requiresKey) {
      void bridge
        .connectProvider(info.id)
        .then(async (res) => {
          cachedModels = res.models;
          const state = await bridge.switchModel(res.provider, res.model);
          syncLocalFromSessionState(state);
          appendLine(
            `provider: ${info.label} (${res.provider}) · model: ${res.model}`,
          );
        })
        .catch((err) => {
          appendLine(`could not activate ${info.label}: ${errorText(err)}`);
        });
      return;
    }
    promptForApiKey(info);
  }

  function openProviderPicker(): void {
    uiModalOpen = true;
    const picker = openSearchablePicker({
      tui,
      container: dropdownContainer,
      title: "Select provider",
      theme,
      items: providerItems(cachedProviders),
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
    void bridge
      .listProviders()
      .then((fresh) => {
        cachedProviders = fresh;
        picker.updateItems(providerItems(fresh));
      })
      .catch(() => {});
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

  function setVariantTarget(requested: string): void {
    if (rejectVariantChange(() => bridge.isTurnActive(), appendLine)) {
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
    refreshInputBorder();
    updateStatus();
    appendLine(`variant: ${active}`);
    enqueueMutation(() => bridge.setVariant(active));
  }

  function setCodeModeTarget(arg: string): void {
    const describe = (mode: string): string =>
      mode === "direct" ? "off (direct)" : `on (${mode})`;
    const current = bridge.session.codeMode;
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
    if (bridge.isTurnActive()) {
      appendLine("cannot change codemode while a turn is running");
      return;
    }
    appendLine(`codemode: ${describe(next)} — applies next turn`);
    enqueueMutation(() => bridge.setCodeMode(next));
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

  function agentPickerItems(agents: WebAgent[]): PickerItem[] {
    const active = bridge.session.agent;
    return agents.map((agent) => ({
      value: agent.name,
      label: `${agent.name === active ? "* " : "  "}${agent.name}`,
      description: agent.description,
    }));
  }

  function openAgentPicker(): void {
    uiModalOpen = true;
    const picker = openSearchablePicker({
      tui,
      container: dropdownContainer,
      title: "Select agent",
      theme,
      items: agentPickerItems(cachedAgents),
      maxVisible: 15,
      initialValue: bridge.session.agent ?? undefined,
      onSelect: (item) => {
        uiModalOpen = false;
        const picked = cachedAgents.find((a) => a.name === item.value);
        enqueueMutation(async () => {
          const state = await bridge.switchAgent(item.value);
          syncLocalFromSessionState(state);
          appendLine(
            `agent: ${item.value}${picked?.description ? ` — ${picked.description}` : ""}`,
          );
        });
      },
      onCancel: () => {
        uiModalOpen = false;
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = picker.close;
    void bridge
      .listAgents()
      .then((fresh) => {
        cachedAgents = fresh;
        picker.updateItems(agentPickerItems(fresh));
      })
      .catch(() => {});
  }

  async function loadSkill(name: string, extra: string): Promise<boolean> {
    const trimmedExtra = extra.trim();
    if (trimmedExtra) {
      markTurnStart(trimmedExtra);
      pendingDrawnUserBoxes += 1;
      activity.start("formulating");
      turnStartedAt = Date.now();
    }
    try {
      await bridge.loadSkill(name, trimmedExtra || undefined);
      appendLine(`Loaded skill: ${name}`, theme.tokens.dim);
      return true;
    } catch (err) {
      if (trimmedExtra && pendingDrawnUserBoxes > 0) {
        pendingDrawnUserBoxes -= 1;
        activity.stop();
        turnStartedAt = 0;
      }
      appendLine(errorText(err));
      return false;
    }
  }

  async function showUsage(): Promise<void> {
    const summary = buildSessionUsageSummary(bridge.session.events ?? [], {
      currentProvider: bridge.session.provider,
      currentModel: bridge.session.model || "default",
      includeProvider: bridge.session.provider,
    });
    const quotas: Record<string, ProviderUsageState> = {};
    for (const section of summary.providers) {
      quotas[section.provider] = hasQuotaEndpoint(section.provider)
        ? { status: "loading" }
        : { status: "unsupported" };
    }
    const render = () =>
      formatSessionUsage(summary, {
        currentProvider: bridge.session.provider,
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

  function restoreTranscript(next: typeof bridge.session): void {
    finalizeText();
    transcript.reset();
    toolBoxes.length = 0;
    toolBoxesById.clear();
    thinkingText?.end();
    thinkingText = null;
    banner.setTheme(theme);
    startupSummary.setTheme(theme);

    const messages = Array.isArray(next?.messages) ? next.messages : [];
    const resultsByCallId = new Map<string, any>();
    for (const message of messages) {
      if (message?.role === "tool" && message.toolCallId) {
        resultsByCallId.set(String(message.toolCallId), message);
      }
    }
    const renderedToolCallIds = new Set<string>();

    const textOf = (contentVal: unknown): string => {
      if (typeof contentVal === "string") return contentVal;
      if (Array.isArray(contentVal)) {
        return contentVal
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
            // Keep raw text if mermaid rendering fails.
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
    if (bridge.isTurnActive()) {
      appendLine(
        "cannot switch sessions while a turn is running",
        theme.tokens.error,
      );
      tui.requestRender();
      return;
    }
    if (id === bridge.sessionId) {
      appendLine(`already on session ${id}`);
      return;
    }
    let state: SessionState;
    try {
      state = await bridge.switchSession(id);
    } catch (err) {
      appendLine(`could not resume session: ${errorText(err)}`);
      tui.requestRender();
      return;
    }
    resetPendingAttachments();
    subagentViewsCache = [];
    subagentTranscriptCache.clear();
    if (state.workspace !== process.cwd()) {
      try {
        process.chdir(state.workspace);
      } catch {
        // Remote workspace may not exist locally.
      }
    }
    refreshAutocompleteProvider();
    await refreshCommandRegistryFromDaemon();
    refreshStartupSummary();
    cwdLabel = headerLabel();
    syncLocalFromSessionState(state);
    restoreTranscript(bridge.session);
    const title = state.title || sessionTitleFromEvents(bridge.session.events);
    appendLine(
      `resumed session ${state.id}: ${title} (${bridge.session.messages.length} messages)`,
    );
    updateStatus();
    tui.requestRender();
  }

  function reportTreeStatus(message: string, isError = false): void {
    appendLine(message, isError ? theme.tokens.error : theme.tokens.text);
    tui.requestRender();
  }

  async function cloneCurrentLeafFlow(): Promise<void> {
    if (
      treeOperationGuard.isActive() ||
      bridge.runtime.isCompactionInProgress()
    ) {
      reportTreeStatus(TREE_COMPACTION_WAIT_MESSAGE, true);
      return;
    }
    if (bridge.isTurnActive()) {
      reportTreeStatus("cannot switch sessions while a turn is running", true);
      return;
    }
    const token = treeOperationGuard.tryAcquire();
    if (!token) {
      reportTreeStatus(TREE_COMPACTION_WAIT_MESSAGE, true);
      return;
    }
    try {
      const state = await bridge.cloneSession();
      resetPendingAttachments();
      syncLocalFromSessionState(state);
      restoreTranscript(bridge.session);
      appendLine(`cloned session: ${state.id}`);
    } catch (err) {
      reportTreeStatus(`clone failed: ${errorText(err)}`, true);
    } finally {
      treeOperationGuard.release(token);
    }
  }

  async function forkAtEntry(entryId: string, text: string): Promise<void> {
    if (
      treeOperationGuard.isActive() ||
      bridge.runtime.isCompactionInProgress()
    ) {
      reportTreeStatus(TREE_COMPACTION_WAIT_MESSAGE, true);
      return;
    }
    if (bridge.isTurnActive()) {
      reportTreeStatus("cannot switch sessions while a turn is running", true);
      return;
    }
    const token = treeOperationGuard.tryAcquire();
    if (!token) {
      reportTreeStatus(TREE_COMPACTION_WAIT_MESSAGE, true);
      return;
    }
    try {
      const state = await bridge.forkSession(entryId);
      resetPendingAttachments();
      syncLocalFromSessionState(state);
      restoreTranscript(bridge.session);
      const clean = stripAttachmentSuffix(text).trim();
      input.setText(clean);
      refreshInputBorder(clean);
      appendLine(`forked session: ${state.id}`);
    } catch (err) {
      reportTreeStatus(`fork failed: ${errorText(err)}`, true);
    } finally {
      treeOperationGuard.release(token);
    }
  }

  async function openForkSelectorFlow(): Promise<void> {
    if (
      treeOperationGuard.isActive() ||
      bridge.runtime.isCompactionInProgress()
    ) {
      reportTreeStatus(TREE_COMPACTION_WAIT_MESSAGE, true);
      return;
    }
    let tree;
    try {
      tree = await bridge.getTree();
    } catch (err) {
      reportTreeStatus(`fork failed: ${errorText(err)}`, true);
      return;
    }
    const messages = listForkMessages(tree.entries);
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
        void forkAtEntry(item.value, picked?.text ?? "");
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

  function promptBranchSummaryChoice(): Promise<
    BranchSummaryChoice | undefined
  > {
    return new Promise((resolvePromise) => {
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
          resolvePromise(item.value as BranchSummaryChoice);
        },
        onCancel: () => {
          uiModalOpen = false;
          resolvePromise(undefined);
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
    return new Promise<string | undefined>((resolvePromise) => {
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
        resolvePromise(value);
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

  async function navigateTreeEntry(
    entryId: string,
    options?: { summarize?: boolean },
  ): Promise<void> {
    if (
      treeOperationGuard.isActive() ||
      bridge.runtime.isCompactionInProgress()
    ) {
      reportTreeStatus(TREE_COMPACTION_WAIT_MESSAGE, true);
      return;
    }
    const token = treeOperationGuard.tryAcquire();
    if (!token) {
      reportTreeStatus(TREE_COMPACTION_WAIT_MESSAGE, true);
      return;
    }
    try {
      let summarize = options?.summarize;
      let instructions: string | undefined;
      if (
        summarize === undefined &&
        config.sessions.branchSummarySkipPrompt !== true
      ) {
        const choice = await promptBranchSummaryChoice();
        if (!choice) return;
        if (choice === "no-summary") summarize = false;
        else if (choice === "summarize") summarize = true;
        else {
          instructions = await promptBranchSummaryInstructions();
          if (instructions === undefined) return;
          summarize = true;
        }
      }
      const state = await bridge.navigateTree(entryId, {
        ...(summarize !== undefined ? { summarize } : {}),
        ...(instructions !== undefined ? { instructions } : {}),
      });
      resetPendingAttachments();
      syncLocalFromSessionState(state);
      restoreTranscript(bridge.session);
      appendLine(`navigated to ${entryId}`);
    } catch (err) {
      reportTreeStatus(`tree navigation failed: ${errorText(err)}`, true);
    } finally {
      treeOperationGuard.release(token);
    }
  }

  async function openTreeSelectorFlow(
    initialSelectedId?: string | null,
  ): Promise<void> {
    if (
      treeOperationGuard.isActive() ||
      bridge.runtime.isCompactionInProgress()
    ) {
      reportTreeStatus(TREE_COMPACTION_WAIT_MESSAGE, true);
      return;
    }
    let tree;
    try {
      tree = await bridge.getTree();
    } catch (err) {
      reportTreeStatus(`tree failed: ${errorText(err)}`, true);
      return;
    }
    if (!hasTreeEntries(tree.entries)) {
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
      nodes: tree.tree,
      currentLeafId: tree.leafId,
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
        void bridge.labelEntry(entryId, label ?? "").catch((err) => {
          appendLine(`label failed: ${errorText(err)}`, theme.tokens.error);
        });
      },
      onFilterModeChange: (mode) => {
        config.sessions.treeFilterMode = mode;
        try {
          saveTreeFilterMode(mode);
        } catch (error) {
          appendLine(
            `warning: could not persist tree filter mode: ${errorText(error)}`,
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
    enqueueMutation(async () => {
      await bridge.renameSession(trimmed);
      appendLine(`session renamed: ${trimmed}`);
      tui.requestRender();
    });
  }

  function searchSessionsInStore(query: string): void {
    void bridge
      .searchSessions(query)
      .then((matches) => {
        if (matches.length === 0) {
          appendLine(`no sessions match “${query}”`);
        } else {
          appendLine(formatSessionSearch(matches));
        }
        tui.requestRender();
      })
      .catch((err) => {
        appendLine(`search failed: ${errorText(err)}`, theme.tokens.error);
        tui.requestRender();
      });
  }

  function openSessionsPicker(initialScope: "workspace" | "all"): void {
    if (bridge.isTurnActive()) {
      appendLine(
        "cannot switch sessions while a turn is running",
        theme.tokens.error,
      );
      tui.requestRender();
      return;
    }
    uiModalOpen = true;
    let scope = initialScope;
    const formatItems = (
      summaries: Awaited<ReturnType<typeof bridge.listSessions>>,
    ): PickerItem[] => {
      const toggle: PickerItem = {
        value: "__scope__",
        label:
          scope === "all" ? "Show this workspace only" : "Show all workspaces",
        description: `scope: ${scope === "all" ? "all workspaces" : bridge.session.workspace}`,
      };
      return [
        toggle,
        ...summaries.map((summary) => ({
          value: `session:${summary.id}`,
          label: summary.title ?? summary.id,
          description: `${summary.updatedAt ?? "unknown"} · ${summary.provider} · ${summary.messageCount ?? 0} messages · ${summary.workspace}`,
        })),
      ];
    };

    const loadScope = async () =>
      bridge.listSessions(
        scope === "all" ? undefined : { workspace: bridge.session.workspace },
      );

    void loadScope()
      .then((summaries) => {
        let picker: ReturnType<typeof openSearchablePicker>;
        picker = openSearchablePicker({
          tui,
          container: dropdownContainer,
          title: "Resume session",
          theme,
          items: formatItems(summaries),
          closeOnSelect: false,
          onSelect: (item) => {
            if (item.value === "__scope__") {
              scope = scope === "all" ? "workspace" : "all";
              void loadScope()
                .then((nextSummaries) => {
                  picker.updateItems(formatItems(nextSummaries));
                  picker.setStatus(
                    scope === "all"
                      ? "showing all workspaces"
                      : "showing this workspace",
                  );
                })
                .catch(() => {});
              return;
            }
            picker.close();
            uiModalOpen = false;
            void resumeSession(item.value.slice("session:".length));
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
      })
      .catch((err) => {
        uiModalOpen = false;
        appendLine(
          `could not list sessions: ${errorText(err)}`,
          theme.tokens.error,
        );
        tui.requestRender();
      });
  }

  let exiting = false;
  function requestExit(): void {
    if (exiting) return;
    exiting = true;
    attention.setActive(false);
    if (mouseEnabled) mouseCapture.disable();
    tui.stop();
    shellBackgroundTasks.cancelAll();
    void bridge
      .dispose()
      .catch(() => {})
      .finally(() => {
        process.exit(0);
      });
  }

  async function runDoctor(): Promise<string> {
    return bridge.doctor();
  }

  function mcpPickerItems(servers: WebMcpServer[]): PickerItem[] {
    return servers.map((status) => ({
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
    void bridge
      .listMcp()
      .then((servers) => {
        cachedMcp = servers;
        if (servers.length === 0) {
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
          items: mcpPickerItems(cachedMcp),
          closeOnSelect: false,
          onToggle: (item) => {
            pendingToggle = pendingToggle.then(async () => {
              const status = cachedMcp.find((s) => s.name === item.value);
              if (!status) return;
              const disabled = status.enabled;
              const verb = disabled ? "disconnecting" : "connecting";
              let frame = 0;
              const show = (): void =>
                picker.setStatus(
                  `${SPINNER_FRAMES[frame]} ${verb} ${item.value}…`,
                );
              stopSpinner();
              show();
              toggleTimer = setInterval(() => {
                frame = (frame + 1) % SPINNER_FRAMES.length;
                show();
              }, 120);
              toggleTimer.unref?.();
              try {
                cachedMcp = await bridge.setMcpEnabled(item.value, !disabled);
                stopSpinner();
                picker.updateItems(mcpPickerItems(cachedMcp));
                picker.setStatus(
                  `${item.value}: ${disabled ? "disabled" : "enabled"}`,
                );
                updateStatus();
              } catch (e) {
                stopSpinner();
                picker.setStatus(
                  `failed to apply ${item.value}: ${errorText(e)}`,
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
      })
      .catch((err) => {
        appendLine(`mcp failed: ${errorText(err)}`, theme.tokens.error);
      });
  }

  let activeToolsPickerHandle: ReturnType<typeof openToolsPicker> | undefined;

  function openToolsPickerFlow(): boolean {
    if (cachedToolsSnapshot?.noTools) return false;
    uiModalOpen = true;
    const handle = openToolsPicker({
      tui,
      container: dropdownContainer,
      theme,
      getEntries: () => cachedToolsSnapshot?.entries ?? [],
      toggleTool: (name: string) => {
        const entries = cachedToolsSnapshot?.entries ?? [];
        const entry = entries.find((item) => item.name === name);
        if (!entry) return `unknown tool: ${name}`;
        if (entry.state === "locked") {
          return `tool ${name} is locked: ${entry.reason ?? "unavailable"}`;
        }
        const nextEnabled = entry.state !== "on";
        entry.state = nextEnabled ? "on" : "off";
        entry.disabledByUser = !nextEnabled;
        enqueueMutation(async () => {
          const snap = await bridge.setToolEnabled(name, nextEnabled);
          cachedToolsSnapshot = snap;
          if (activeToolsPickerHandle === handle) {
            handle.picker.updateItems(toolPickerItems(snap.entries));
            handle.picker.setStatus(toolPickerStatus(snap.entries));
            tui.requestRender();
          }
        });
        return `${name}: ${nextEnabled ? "on" : "off"} (applies from next turn)`;
      },
      onClose: () => {
        uiModalOpen = false;
        if (activeToolsPickerHandle === handle) {
          activeToolsPickerHandle = undefined;
        }
        closeActiveOverlay = undefined;
      },
      restoreFocus: () => tui.setFocus(input),
    });
    activeToolsPickerHandle = handle;
    closeActiveOverlay = () => {
      handle.close();
    };
    void bridge
      .toolsStatus()
      .then((snap) => {
        cachedToolsSnapshot = snap;
        if (activeToolsPickerHandle === handle) {
          handle.picker.updateItems(toolPickerItems(snap.entries));
          handle.picker.setStatus(toolPickerStatus(snap.entries));
          tui.requestRender();
        }
      })
      .catch(() => {});
    return true;
  }

  async function runMcp(argsStr: string): Promise<void> {
    const trimmed = (argsStr ?? "").trim();
    if (!trimmed) {
      openMcpPicker();
      return;
    }
    const res = await bridge.executeCommand("mcp", trimmed);
    if (res.output) appendLine(res.output);
  }

  async function runExport(argsStr: string): Promise<void> {
    const tokens = (argsStr ?? "").trim().split(/\s+/).filter(Boolean);
    let format = "md";
    let force = false;
    let redact = true;
    const positionalArgs: string[] = [];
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
        positionalArgs.push(t);
      }
    }
    if (!isTranscriptFormat(format)) {
      appendLine(
        `unsupported export format: ${format} (use md, json, or html)`,
      );
      return;
    }
    const outPath = positionalArgs[0] || `${bridge.sessionId}.${format}`;
    if (existsSync(outPath) && !force) {
      appendLine(`export refused: ${outPath} already exists (use --force)`);
      return;
    }
    if (!redact) {
      appendLine("warning: redaction disabled; secrets may be written to disk");
    }
    const res = await bridge.exportSession({
      format,
      redact,
      force,
      outPath,
    });
    appendLine(`exported session to ${res.writtenPath ?? outPath}`);
  }

  async function runCompact(argsStr: string): Promise<void> {
    const focus = (argsStr ?? "").trim();
    const res = await bridge.compact(focus || undefined);
    if (!res.summary) {
      appendLine("nothing to compact");
      return;
    }
    appendLine(`compacted: ${res.summary.slice(0, 200)}`);
  }

  async function runUpdate(argsStr: string): Promise<void> {
    const checkOnly = (argsStr ?? "").trim() === "--check";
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

  async function reloadExtensions(): Promise<void> {
    try {
      await bridge.reloadExtensions();
      const [catalog, agents, models] = await Promise.all([
        bridge.listCommands().catch(() => cachedCatalog),
        bridge.listAgents().catch(() => cachedAgents),
        bridge.listModels().catch(() => cachedModels),
      ]);
      cachedCatalog = catalog;
      cachedAgents = agents;
      cachedModels = models;
      rebuildCommandRegistry();
      refreshStartupSummary();
      syncLocalFromSessionState(bridge.getState());
      appendLine("extensions reloaded (see /extensions)");
    } catch (err) {
      appendLine(
        `extensions: reload failed: ${errorText(err)}`,
        theme.tokens.error,
      );
    }
    tui.requestRender();
  }

  function toggleTools(): void {
    expandTools = !expandTools;
    for (const box of toolBoxes) {
      box.setExpanded(expandTools);
    }
    startupSummary.setExpanded(expandTools);
    tui.requestRender();
  }

  const commandContext: CommandContext = {
    get session() {
      return bridge.session;
    },
    get runtime() {
      return bridge.runtime;
    },
    get approvals() {
      return {
        mode: bridge.session.approvals.mode,
        isTrusted: () => bridge.session.approvals.trusted,
      };
    },
    appendLine,
    clearContent: () => {
      finalizeText();
      transcript.reset();
      toolBoxes.length = 0;
      toolBoxesById.clear();
      tui.requestRender();
    },
    newSession: async () => {
      if (bridge.isTurnActive()) {
        appendLine(
          "cannot switch sessions while a turn is running",
          theme.tokens.error,
        );
        tui.requestRender();
        return;
      }
      const prevDisabledNames = (cachedToolsSnapshot?.entries ?? [])
        .filter((e) => e.disabledByUser)
        .map((e) => e.name);
      const state = await bridge.newSession();
      if (prevDisabledNames.length > 0) {
        for (const toolName of prevDisabledNames) {
          try {
            cachedToolsSnapshot = await bridge.setToolEnabled(toolName, false);
          } catch {
            // Best effort carrying session-only toggles across /new.
          }
        }
      }
      resetPendingAttachments();
      subagentViewsCache = [];
      subagentTranscriptCache.clear();
      finalizeText();
      transcript.reset();
      toolBoxes.length = 0;
      toolBoxesById.clear();
      syncLocalFromSessionState(state);
      tui.requestRender();
    },
    updateStatus,
    runDoctor,
    runMcp,
    runTelemetry: async (telemetryArgs: string) => {
      const lines = await bridge.runTelemetry(telemetryArgs || "status");
      for (const line of lines) appendLine(line);
    },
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
          appendLine(`could not open editor: ${errorText(error)}`);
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
    listTools: (query?: string) => {
      if (cachedToolsSnapshot?.noTools) {
        return "tools are disabled (--no-tools)";
      }
      const entries = cachedToolsSnapshot?.entries ?? [];
      if (entries.length === 0) return "tools unavailable";
      const needle = (query ?? "").trim().toLowerCase();
      const filtered = needle
        ? entries.filter(
            (e) =>
              e.name.toLowerCase().includes(needle) ||
              (e.description ?? "").toLowerCase().includes(needle),
          )
        : entries;
      return filtered
        .map((e) => {
          const state = e.state === "off" ? "[off]" : "[on]";
          const desc = e.description ? ` — ${e.description}` : "";
          return `${state} ${e.name}${desc}`;
        })
        .join("\n");
    },
    openToolsPicker: () => openToolsPickerFlow(),
    openSubagentsPicker: () => openSubagentPicker(),
    attachFile: attachFileFromCommand,
    listExtensions: () => "(use /extensions)",
    extensionDoctor: () => "(use /extensions doctor)",
    extensionDoctorJson: () => "[]",
    reloadExtensions,
    setProjectTrust: (decision) => {
      enqueueMutation(async () => {
        await bridge.trustWorkspace(decision);
        appendLine(`workspace trust: ${decision}; run /reload to apply`);
        tui.requestRender();
      });
    },
    switchModel: switchModelTarget,
    startProviderSetup,
    setVariant: setVariantTarget,
    setCodeMode: setCodeModeTarget,
    isBashOnly: () => currentBashOnly,
    setBashOnly: applyBashOnly,
    isLspEnabled: () => currentLspEnabled,
    setLspEnabled: async (enabled: boolean) => {
      try {
        const updated = await bridge.setLspEnabled(enabled);
        currentLspEnabled = updated;
        return `LSP: ${updated ? "on" : "off"} — applies next turn`;
      } catch (err) {
        return `failed to save LSP setting: ${errorText(err)}`;
      }
    },
    setTheme: setThemeTarget,
    listSkills: () =>
      cachedCatalog.skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
      })),
    loadSkill,
    listAgents: () => {
      const active = bridge.session.agent;
      return cachedAgents.map((agent) => ({
        name: agent.name,
        description: agent.description,
        mode: "primary" as const,
        active: agent.name === active,
      }));
    },
    activateAgent: (name) => {
      const picked = cachedAgents.find((a) => a.name === name);
      enqueueMutation(async () => {
        const state = await bridge.switchAgent(name);
        syncLocalFromSessionState(state);
        appendLine(
          `agent: ${name}${picked?.description ? ` — ${picked.description}` : ""}`,
        );
      });
    },
    runTurn: async (prompt) => {
      await submitPromptTurn(prompt);
    },
    steer: async (text) => {
      const message = text.trim();
      if (!message) {
        appendLine("usage: /steer <message>");
        return;
      }
      if (bridge.isTurnActive()) {
        await bridge.steer(message);
      } else {
        await submitPromptTurn(message);
      }
      tui.requestRender();
    },
    runUndo: () => runUndo(false),
    runRedo,
    runBtw,
    changeDirectory: (dir: string) => {
      void changeDirectory(dir);
    },
    isTurnActive: () => bridge.isTurnActive(),
    requestExit,
  };

  /**
   * Dispatch a slash command: handle async daemon-only commands directly
   * (`/goal`, `/tools <args>`, `/extensions`, `/diff`, `/agent <args>`) and
   * route everything else through `commandRegistry`.
   */
  async function dispatchSlashInput(trimmed: string): Promise<{
    handled: boolean;
    exit?: boolean;
    name?: string;
  }> {
    const parsed = parseCommandInput(trimmed);
    if (!parsed) return { handled: false };
    const lower = parsed.name.toLowerCase();

    if (lower === "goal") {
      const res = await bridge.executeCommand("goal", parsed.args);
      if (res.needsPicker === "goal-compose") {
        void openGoalComposer();
        return { handled: true, name: "goal" };
      }
      if (res.output) appendLine(res.output);
      syncGoalPanel();
      return { handled: true, name: "goal" };
    }

    if (lower === "tools" && parsed.args) {
      const res = await bridge.executeCommand("tools", parsed.args);
      if (res.output) appendLine(res.output);
      return { handled: true, name: "tools" };
    }

    if (lower === "extensions") {
      const res = await bridge.executeCommand("extensions", parsed.args);
      if (res.output) appendLine(res.output);
      return { handled: true, name: "extensions" };
    }

    if (lower === "diff") {
      const res = await bridge.executeCommand("diff", parsed.args);
      if (res.output) appendLine(res.output);
      return { handled: true, name: "diff" };
    }

    if (lower === "cd" || lower === "chdir") {
      const target = parsed.args.trim();
      if (!target) {
        appendLine("usage: /cd <directory>");
      } else {
        await changeDirectory(target);
      }
      return { handled: true, name: lower };
    }

    if (lower === "agent" && parsed.args) {
      const res = await bridge.executeCommand("agent", parsed.args);
      if (res.output) appendLine(res.output);
      syncLocalFromSessionState(bridge.getState());
      return { handled: true, name: "agent" };
    }

    const result = await commandRegistry.dispatch(trimmed, commandContext);
    return result;
  }

  function buildPaletteItems(
    sessionsList: Awaited<ReturnType<typeof bridge.listSessions>> = [],
  ): PaletteItem[] {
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
            await dispatchSlashInput(`/${name}`);
          },
        });
      }
    }

    for (const entry of cachedProviders) {
      items.push({
        id: `provider:${entry.id}`,
        label: entry.label,
        description: entry.description,
        category: "Providers",
        action: () => startProviderSetup(entry.id),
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

    for (const summary of sessionsList.slice(0, 8)) {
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
    uiModalOpen = true;
    let open = true;
    const palette = openCommandPalette({
      tui,
      container: dropdownContainer,
      items: buildPaletteItems(),
      theme,
      title: "Command palette",
      onSelect: () => {
        open = false;
        uiModalOpen = false;
      },
      onCancel: () => {
        open = false;
        uiModalOpen = false;
      },
      onError: (err) => {
        open = false;
        uiModalOpen = false;
        appendLine(`palette: ${errorText(err)}`);
      },
      restoreFocus: () => tui.setFocus(input),
    });
    closeActiveOverlay = () => {
      open = false;
      palette.close();
    };

    void Promise.all([
      bridge
        .listSessions({ workspace: bridge.session.workspace })
        .catch(() => []),
      bridge.listModels({ refresh: true }).catch(() => cachedModels),
    ]).then(([sessionsList, freshModels]) => {
      cachedModels = freshModels;
      if (open) {
        palette.updateItems(buildPaletteItems(sessionsList));
      }
    });
  }

  function forkTargetForOrdinal(
    ordinal: number,
    prompt?: string,
  ): { entryId: string; text: string } | undefined {
    const entries = bridge.session.getActivePath();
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
    if (uiModalOpen || bridge.isTurnActive()) return false;
    if (event.type !== "click") return true;
    return openUserMessagePopover(box);
  }

  function openUserMessagePopover(box: InstanceType<typeof UserBox>): boolean {
    if (bridge.isTurnActive() || activeMessagePopover) return false;
    const target = userMessageTargets.get(box);
    if (!target) return false;
    const canUndo = bridge.session.messages.length > 0;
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
          if (bridge.isTurnActive()) {
            appendLine("cannot fork while a turn is running");
            return;
          }
          void forkAtEntry(fork.entryId, fork.text);
        } else {
          void runUndo(action === "undo-keep-files");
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

  // ---- Interactive Approval / Question / Extension-UI handlers ----
  const activeApprovalCancels = new Map<string, () => void>();
  const activeQuestionCancels = new Map<string, () => void>();
  const activeExtensionUiCancels = new Map<string, () => void>();

  function handleApprovalPrompt(
    item: PendingApprovalView,
  ): Promise<ApprovalDecision | void> {
    return new Promise<ApprovalDecision | void>((resolvePromise) => {
      let settled = false;
      const finish = (decision: ApprovalDecision | undefined) => {
        if (settled) return;
        settled = true;
        activeApprovalCancels.delete(item.id);
        uiModalOpen = false;
        dropdownContainer.clear();
        tui.setFocus(input);
        activity.setPhase("working");
        tui.requestRender();
        resolvePromise(decision);
      };
      activeApprovalCancels.set(item.id, () => finish(undefined));
      uiModalOpen = true;
      closeOverlay();
      dropdownContainer.clear();
      activity.setPhase("waiting");
      const prompt = new ApprovalPrompt(item.request, (decision) => {
        if (decision === "trust-session") {
          appendLine(
            "trusted this session: outside-workspace operations will run without approval",
            theme.tokens.dim,
          );
        }
        finish(decision);
      });
      dropdownContainer.addChild(prompt);
      tui.setFocus(prompt);
      tui.requestRender();
    });
  }

  function handleQuestionPrompt(
    item: PendingQuestionView,
  ): Promise<QuestionAnswerBody | void> {
    return new Promise<QuestionAnswerBody | void>((resolvePromise) => {
      let settled = false;
      let attempts = 0;
      let timer: NodeJS.Timeout | undefined;

      const finish = (answer: QuestionAnswerBody | undefined) => {
        if (settled) return;
        settled = true;
        activeQuestionCancels.delete(item.id);
        if (timer) clearTimeout(timer);
        questionDock.clear();
        uiModalOpen = false;
        tui.setFocus(input);
        activity.setPhase("working");
        tui.requestRender();
        resolvePromise(answer);
      };
      activeQuestionCancels.set(item.id, () => finish(undefined));

      const mount = () => {
        if (settled) return;
        if (uiModalOpen && attempts < 1200) {
          attempts += 1;
          timer = setTimeout(mount, 50);
          return;
        }
        if (uiModalOpen) {
          finish({
            dismiss: true,
            message: "Another prompt is open; answer it first.",
          });
          return;
        }
        uiModalOpen = true;
        closeOverlay();
        dropdownContainer.clear();
        activity.setPhase("waiting");
        const prompt = new QuestionPromptView({
          questions: item.questions,
          theme,
          onOutcome: (outcome: QuestionOutcome) => {
            if (outcome.status === "answered") {
              finish({ answers: outcome.answers });
            } else {
              finish({
                dismiss: true,
                ...(outcome.message ? { message: outcome.message } : {}),
              });
            }
          },
        });
        questionDock.addChild(prompt);
        tui.setFocus(prompt);
        tui.requestRender();
      };
      mount();
    });
  }

  async function openGoalComposer(): Promise<void> {
    const existing = bridge.session.goal;
    const askText = (title: string, prefill = ""): Promise<string | null> =>
      new Promise((resolvePrompt) => {
        uiModalOpen = true;
        closeOverlay();
        dropdownContainer.clear();
        const wrapper = new Container();
        wrapper.addChild(new Text(theme.tokens.accent(title)));
        const editor = new Editor(tui, editorTheme, {});
        if (prefill) editor.setText(prefill);
        let done = false;
        const finish = (val: string | null) => {
          if (done) return;
          done = true;
          removeListener();
          uiModalOpen = false;
          dropdownContainer.clear();
          tui.setFocus(input);
          tui.requestRender();
          resolvePrompt(val);
        };
        const removeListener = tui.addInputListener((data: string) => {
          if (matchesKey(data, Key.escape)) {
            finish(null);
            return { consume: true };
          }
          return undefined;
        });
        editor.onSubmit = (value: string) => finish(value.trim());
        wrapper.addChild(editor);
        dropdownContainer.addChild(wrapper);
        tui.setFocus(editor);
        closeActiveOverlay = () => finish(null);
        tui.requestRender();
      });

    const statement = await askText(
      "Goal statement (Enter to continue, Esc to cancel):",
      existing?.statement ?? "",
    );
    if (!statement) return;

    const existingCriteriaStr = (existing?.items ?? [])
      .map((item) =>
        item.check ? `${item.text} [cmd: ${item.check.command}]` : item.text,
      )
      .join("; ");
    const criteriaRaw = await askText(
      "Success criteria (; separated; optional [cmd: npm test], Enter to skip):",
      existingCriteriaStr,
    );
    if (criteriaRaw === null) return;

    const constraintsRaw = await askText(
      "Constraints (optional, Enter to skip):",
      existing?.constraints ?? "",
    );
    if (constraintsRaw === null) return;

    const modeChoice = await new Promise<"start" | "draft" | null>(
      (resolveChoice) => {
        uiModalOpen = true;
        closeOverlay();
        dropdownContainer.clear();
        let done = false;
        const finish = (val: "start" | "draft" | null) => {
          if (done) return;
          done = true;
          uiModalOpen = false;
          dropdownContainer.clear();
          tui.setFocus(input);
          tui.requestRender();
          resolveChoice(val);
        };
        const picker = openSearchablePicker({
          tui,
          container: dropdownContainer,
          title: "Goal action",
          theme,
          items: [
            { value: "start", label: "Save & start now" },
            { value: "draft", label: "Save as draft (/goal start later)" },
          ],
          closeOnSelect: true,
          onSelect: (picked) =>
            finish(picked.value === "draft" ? "draft" : "start"),
          onCancel: () => finish(null),
          restoreFocus: () => tui.setFocus(input),
        });
        closeActiveOverlay = () => {
          picker.close();
          finish(null);
        };
        tui.requestRender();
      },
    );
    if (!modeChoice) return;

    const criteria = criteriaRaw
      ? criteriaRaw
          .split(/\r?\n|;/)
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    try {
      await bridge.goal({
        action: "set",
        statement,
        ...(criteria && criteria.length > 0 ? { criteria } : {}),
        ...(constraintsRaw ? { constraints: constraintsRaw } : {}),
        ...(modeChoice === "draft" ? { draft: true } : {}),
      });
      appendLine(
        modeChoice === "draft"
          ? `goal draft saved: ${statement} (run /goal start to begin)`
          : `goal set: ${statement}`,
      );
      syncGoalPanel();
    } catch (err) {
      appendLine(
        `goal error: ${err instanceof Error ? err.message : String(err)}`,
        theme.tokens.error,
      );
    }
  }

  function handleExtensionUiPrompt(
    item: PendingExtensionUiView,
  ): Promise<ExtensionUiAnswerBody | void> {
    return new Promise<ExtensionUiAnswerBody | void>((resolvePromise) => {
      let settled = false;
      const finish = (answer: ExtensionUiAnswerBody | undefined) => {
        if (settled) return;
        settled = true;
        activeExtensionUiCancels.delete(item.id);
        uiModalOpen = false;
        dropdownContainer.clear();
        tui.setFocus(input);
        tui.requestRender();
        resolvePromise(answer);
      };
      activeExtensionUiCancels.set(item.id, () => finish(undefined));

      if (item.kind === "select") {
        uiModalOpen = true;
        closeOverlay();
        dropdownContainer.clear();
        const opts = item.options ?? [];
        const items = opts.map((option, index) => ({
          value: String(index),
          label: String(option),
        }));
        const picker = openSearchablePicker({
          tui,
          container: dropdownContainer,
          title: String(item.title || "Select"),
          theme,
          items,
          closeOnSelect: true,
          onSelect: (picked) => {
            finish({ value: opts[Number(picked.value)] });
          },
          onCancel: () => {
            finish({ cancelled: true });
          },
          restoreFocus: () => tui.setFocus(input),
        });
        closeActiveOverlay = () => {
          picker.close();
          finish({ cancelled: true });
        };
        tui.requestRender();
        return;
      }

      if (item.kind === "confirm") {
        uiModalOpen = true;
        closeOverlay();
        dropdownContainer.clear();
        const picker = openSearchablePicker({
          tui,
          container: dropdownContainer,
          title: `${item.title || "Confirm"}${item.message ? `: ${item.message}` : ""}`,
          theme,
          items: [
            { value: "yes", label: "Yes" },
            { value: "no", label: "No" },
          ],
          closeOnSelect: true,
          onSelect: (picked) => {
            finish({ value: picked.value === "yes" });
          },
          onCancel: () => {
            finish({ cancelled: true });
          },
          restoreFocus: () => tui.setFocus(input),
        });
        closeActiveOverlay = () => {
          picker.close();
          finish({ cancelled: true });
        };
        tui.requestRender();
        return;
      }

      // "input" or "editor"
      uiModalOpen = true;
      closeOverlay();
      dropdownContainer.clear();
      const wrapper = new Container();
      wrapper.addChild(
        new Text(theme.tokens.accent(String(item.title || "Input"))),
      );
      const editor = new Editor(tui, editorTheme, {});
      if (item.prefill) editor.setText(item.prefill);
      const removeInput = tui.addInputListener((data: string) => {
        if (matchesKey(data, Key.escape)) {
          removeInput();
          finish({ cancelled: true });
          return { consume: true };
        }
        return undefined;
      });
      editor.onSubmit = (value: string) => {
        removeInput();
        finish({ value: value.trim() });
      };
      wrapper.addChild(editor);
      dropdownContainer.addChild(wrapper);
      tui.setFocus(editor);
      closeActiveOverlay = () => {
        removeInput();
        finish({ cancelled: true });
      };
      tui.requestRender();
    });
  }

  // ---- Wire Bridge SSE hooks ----
  bridge.setHooks({
    onAgentEvent: (e) => {
      if (e.type === "subagent_event") {
        // Subagent transcripts stream via `subagents_transcript` SSE snapshots.
        return;
      }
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
        // Do NOT spawn a continuation turn here: SessionHost on the daemon
        // already triggers background-task continuations and streams them.
        appendLine(
          `background task ${e.id}: ${e.status} (exit ${e.exitCode ?? "null"})`,
          theme.tokens.dim,
        );
        tui.requestRender();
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
          e.tier === "checks"
            ? `goal checks (round ${e.round}): running deterministic checks…`
            : `goal review round ${e.round}: CodeMode reviewer running in background — do not interrupt`,
          theme.tokens.dim,
        );
        tui.requestRender();
      } else if (e.type === "goal_review_verdict") {
        activity.setPhase("working");
        if (e.verdict === "PROMISE-DONE") {
          appendLine(
            e.deterministic
              ? `goal verified (deterministic): ${e.summary || "all checks passed"}`
              : `goal review: PROMISE-DONE (round ${e.round})${e.summary ? " — " + e.summary : ""}`,
            theme.tokens.success,
          );
        } else if (e.verdict === "NOT-YET") {
          appendLine(
            e.deterministic
              ? `goal checks failed (round ${e.round}) — output returned to agent`
              : `goal review: NOT-YET (round ${e.round}) — findings returned to agent`,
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
            "goal review exhausted: goal needs attention — /goal resume to re-verify, /goal verify to re-check, /goal complete to accept, /goal clear to drop",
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
        const box = new ToolBox({
          id: e.id,
          name: e.name,
          args: e.args,
          theme,
        });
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
              // Non-JSON task result carries no subagent link.
            }
          }
          activity.setPhase("working");
          tui.requestRender();
        }
      } else if (e.type === "final") {
        thinkingText?.end();
        thinkingText = null;
        finalizeText();
        const wasActive = activity.active;
        cwdLabel = headerLabel();
        activity.stop();
        if (!wasActive) updateStatus();
      }
    },

    onDaemonEvent: (event) => {
      if (event.type === "subagents_transcript") {
        if (
          event.sessionId !== undefined &&
          event.sessionId !== bridge.sessionId
        ) {
          return;
        }
        const data = event.data as DaemonEventPayloads["subagents_transcript"];
        if (data?.taskId && data.transcript) {
          subagentTranscriptCache.set(data.taskId, data.transcript);
          if (
            subagentTranscriptView?.isOpen &&
            subagentTranscriptView.activeTaskId === data.taskId
          ) {
            pendingTranscript = data.transcript;
            transcriptFrame.schedule(applyPendingTranscript);
          }
        }
      }
    },

    onSessionUpdated: (state) => {
      syncLocalFromSessionState(state);
    },

    onSessionSwitched: () => {
      subagentViewsCache = [];
      subagentTranscriptCache.clear();
      void bridge
        .listSubagents()
        .then((views) => {
          subagentViewsCache = views;
          updateStatus();
        })
        .catch(() => {});
      void bridge
        .toolsStatus()
        .then((snap) => {
          cachedToolsSnapshot = snap;
        })
        .catch(() => {});
    },

    onTurnStarted: (data) => {
      turnStartedAt = Date.now();
      turnOutputTokens = 0;
      turnModelMs = 0;
      turnTimingRef.current = undefined;
      doubleEscapeTracker.reset();
      if (pendingDrawnUserBoxes > 0) {
        pendingDrawnUserBoxes -= 1;
      } else if (
        data.input &&
        data.input.trim() &&
        data.input !== "Continue with the background task result."
      ) {
        markTurnStart(data.input);
      }
      activity.start("formulating");
      tui.requestRender();
    },

    onTurnCompleted: (data) => {
      thinkingText?.end();
      thinkingText = null;
      finalizeText();
      doubleEscapeTracker.reset();
      activity.stop();

      const cancelled = data.outcome === "aborted";
      const failed = data.outcome === "error" || data.outcome === "interrupted";
      if (cancelled) {
        appendLine("cancelled");
      } else if (failed) {
        appendLine(
          `atom-lite: ${data.error ?? (data.outcome === "interrupted" ? "turn interrupted" : "turn failed")}`,
        );
      } else if (data.result === "TOKEN_BUDGET_REACHED") {
        appendLine("token budget reached; stopping", theme.tokens.warning);
      } else if (data.result === "GOAL_PAUSED") {
        appendLine(
          "goal paused; use /goal resume to continue",
          theme.tokens.warning,
        );
        syncGoalPanel();
      }

      const elapsedMs =
        typeof data.elapsedMs === "number" && data.elapsedMs >= 0
          ? data.elapsedMs
          : turnStartedAt > 0
            ? Date.now() - turnStartedAt
            : 0;
      const outputTokens =
        typeof data.outputTokens === "number"
          ? data.outputTokens
          : turnOutputTokens;
      const modelMs =
        typeof data.modelMs === "number" ? data.modelMs : turnModelMs;
      const timing = currentTurnTiming();
      const promptTokens = data.promptTokens ?? timing?.inputTokens;
      const cachedInputTokens =
        data.cachedInputTokens ?? timing?.cachedInputTokens;
      const modelCalls = data.modelCalls ?? timing?.modelCalls;
      const statsOpts =
        modelCalls !== undefined || promptTokens !== undefined
          ? {
              modelCalls,
              promptTokens,
              cacheHitRate:
                promptTokens &&
                promptTokens > 0 &&
                cachedInputTokens !== undefined
                  ? (cachedInputTokens / promptTokens) * 100
                  : undefined,
            }
          : undefined;
      if (elapsedMs > 0 || outputTokens > 0 || turnStartedAt > 0) {
        appendLine(
          formatTurnStats(elapsedMs, outputTokens, modelMs, statsOpts),
          theme.tokens.dim,
        );
      }
      turnStartedAt = 0;
      turnOutputTokens = 0;
      turnModelMs = 0;
      turnTimingRef.current = undefined;

      cwdLabel = headerLabel();
      updateStatus();
      attention.notifyTurnComplete({
        title: sessionTitleFromEvents(bridge.session.events),
        failed,
        cancelled,
      });
      tui.requestRender();
    },

    onApprovalRequest: handleApprovalPrompt,
    onApprovalResolved: (data) => {
      activeApprovalCancels.get(data.id)?.();
    },

    onQuestionRequest: handleQuestionPrompt,
    onQuestionResolved: (data) => {
      activeQuestionCancels.get(data.id)?.();
    },

    onExtensionNotice: (notice) => {
      const style =
        notice.type === "error"
          ? theme.tokens.error
          : notice.type === "warning"
            ? theme.tokens.warning
            : theme.tokens.accent;
      appendLine(`${style("[ext]")} ${notice.message}`);
    },

    onExtensionUiRequest: handleExtensionUiPrompt,
    onExtensionUiResolved: (data) => {
      activeExtensionUiCancels.get(data.id)?.();
    },

    onSubagents: (subagents) => {
      subagentViewsCache = subagents;
      refreshSubagentPicker?.();
      updateStatus();
      tui.requestRender();
    },

    onTools: (snapshot) => {
      cachedToolsSnapshot = snapshot;
      if (activeToolsPickerHandle) {
        activeToolsPickerHandle.picker.updateItems(
          toolPickerItems(snapshot.entries),
        );
        activeToolsPickerHandle.picker.setStatus(
          toolPickerStatus(snapshot.entries),
        );
        tui.requestRender();
      }
    },

    onInputQueued: (data) => {
      const plain = stripAttachmentSuffix(data.text).trim();
      appendLine(
        `${data.steer ? "steering" : "queued"}: ${plain}`,
        theme.tokens.dim,
      );
      tui.requestRender();
    },

    onConnectionState: (state) => {
      if (state === "disconnected") {
        tui.flash("reconnecting to daemon…", 3000);
      } else if (state === "reconnected") {
        tui.flash("reconnected to daemon", 2000);
      }
    },

    onResync: (resync) => {
      syncLocalFromSessionState(resync.session);
      if (!bridge.isTurnActive() && resync.events.length > 0) {
        restoreTranscript(bridge.session);
      }
      tui.requestRender();
    },

    onNotice: (message) => {
      appendLine(message, theme.tokens.dim);
    },

    onError: (err) => {
      appendLine(`atom-lite: ${err.message}`, theme.tokens.error);
    },
  });

  // Restore existing messages if we resumed/attached to a non-empty session.
  if (bridge.session.messages.length > 0) {
    restoreTranscript(bridge.session);
  }
  if (bridge.isTurnActive()) {
    activity.start("working");
  }

  // ---- Keyboard shortcuts ----
  tui.addInputListener((data: string) => {
    if (isKeyRelease(data) || isKeyRepeat(data)) return undefined;

    if (subagentTranscriptView?.isOpen) {
      subagentTranscriptView.handleKey(data);
      tui.requestRender();
      return { consume: true };
    }

    const altD = matchesKey(data, Key.alt("d"));
    if (!altD) altDArmedAt = null;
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
      const outcome = shellBackgroundTasks.handoffForegroundShells();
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
      // Hand off server-executed agent/subagent foreground bash shells over the daemon.
      void bridge
        .handoffForegroundShells()
        .then((remoteOutcome) => {
          if (remoteOutcome.failed > 0) {
            appendLine(
              `failed to move ${remoteOutcome.failed} shell command(s) to background`,
              theme.tokens.error,
            );
            tui.requestRender();
          }
        })
        .catch(() => {});
      return { consume: true };
    }

    if (!uiModalOpen) {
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

    if (matchesKey(data, Key.ctrl("p")) && !uiModalOpen) {
      openPalette();
      return { consume: true };
    }
    if (matchesKey(data, Key.ctrl("o")) && !uiModalOpen) {
      toggleTools();
      return { consume: true };
    }
    if (
      matchesKey(data, Key.tab) &&
      !uiModalOpen &&
      !(input as any).isShowingAutocomplete?.()
    ) {
      currentMode = currentMode === "plan" ? "yolo" : "plan";
      updateStatus();
      enqueueMutation(() => bridge.setMode(currentMode));
      tui.requestRender();
      return { consume: true };
    }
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
            const rewritten = await bridge.rewritePrompt(draft);
            if (input.getText() !== draft) return;
            if (rewritten.trim() === draft.trim()) return;
            input.setText(rewritten);
            tui.requestRender();
          } catch (e) {
            tui.flash(`prompt rewrite failed: ${errorText(e)}`, 4000);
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
    if (matchesKey(data, Key.alt("x")) && !uiModalOpen && !shellMode) {
      void bridge
        .recallQueued()
        .then((recalled) => {
          if (recalled === undefined) {
            tui.flash("no queued message to edit", 2500);
          } else {
            const draft = input.getText();
            input.setText(draft.trim() ? `${recalled}\n\n${draft}` : recalled);
            appendLine(`editing queued: ${recalled}`, theme.tokens.dim);
            tui.setFocus(input);
            tui.requestRender();
          }
        })
        .catch(() => {
          tui.flash("no queued message to edit", 2500);
        });
      return { consume: true };
    }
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

    if (matchesKey(data, Key.escape) && !uiModalOpen) {
      if (bridge.isTurnActive()) {
        if (doubleEscapeTracker.press(Date.now())) {
          void bridge.stopTurn().catch(() => {});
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
      if (
        doubleEscapeEligible({
          action: config.ui.doubleEscapeAction,
          editorText: input.getText(),
          modalOpen: uiModalOpen || treeOperationGuard.isActive(),
          shellMode,
          activeTurn: bridge.isTurnActive(),
        })
      ) {
        if (doubleEscapeTracker.press(Date.now())) {
          if (config.ui.doubleEscapeAction === "fork") {
            void openForkSelectorFlow();
          } else {
            void openTreeSelectorFlow();
          }
          return { consume: true };
        }
      } else {
        doubleEscapeTracker.reset();
      }
    }
    return undefined;
  });

  // ---- Composer input hooks ----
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

    if (shellMode) {
      const cmd = trimmed.startsWith("!") ? trimmed.slice(1).trim() : trimmed;
      await runShellCommand(cmd);
      tui.requestRender();
      return;
    }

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

    const reportCommandFailure = (error: unknown): void => {
      appendLine(`command failed: ${errorText(error)}`, theme.tokens.error);
    };

    if (trimmed.startsWith("/")) {
      let result;
      try {
        result = await dispatchSlashInput(trimmed);
      } catch (error) {
        reportCommandFailure(error);
        return;
      }
      if (result.exit) return;
      if (!result.handled) {
        appendLine(
          `unknown command: ${trimmed.split(/\s+/)[0]} (type /help for a list of commands)`,
        );
      }
      return;
    }

    const bare = bareCommandName(commandRegistry, trimmed);
    if (bare) {
      try {
        await dispatchSlashInput(`/${bare} ${trimmed.slice(bare.length)}`);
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
    await submitPromptTurn(modelText, trimmed);
  };

  /** Review project-local extensions and agent personas once when untrusted. */
  async function maybeReviewProjectTrust(): Promise<void> {
    if (
      uiModalOpen ||
      bridge.session.trusted ||
      isProjectTrusted(process.cwd())
    ) {
      return;
    }
    const localAgentReg = new DefaultAgentRegistry(process.cwd(), {
      projectTrusted: false,
    });
    const untrustedAgents = localAgentReg.untrusted();
    let pendingExt: Array<{
      id: string;
      entryPath: string;
      version?: string;
      capabilities: string[];
      scopes?: string[];
    }> = [];
    if (hasLocalExtensionCandidates(config, false)) {
      try {
        const { ExtensionLoader: RealExtensionLoader } =
          await import("../extensions/loader.js");
        const probeLoader = new RealExtensionLoader({
          cwd: process.cwd(),
          agentDir: defaultAgentDir(),
          userDir: join(userConfigDir(), "extensions"),
          projectDir: process.cwd(),
          hasUI: false,
          session: new InMemorySession(
            randomUUID(),
            process.cwd(),
            bridge.session.provider,
          ),
        });
        pendingExt = probeLoader
          .discover()
          .filter(
            (entry) =>
              entry.source === "project" &&
              !entry.trusted &&
              entry.skipReason === "project is not trusted",
          )
          .map((entry) => ({
            id: entry.id,
            entryPath: entry.entryPath,
            version: entry.manifest?.version,
            capabilities: entry.manifest?.capabilities ?? [],
            scopes: describeScopes(entry.manifest?.scopes),
          }));
      } catch {
        // Best effort.
      }
    }
    if (pendingExt.length === 0 && untrustedAgents.length === 0) return;

    const hasAgents = untrustedAgents.length > 0;
    const entries = [
      ...pendingExt,
      ...untrustedAgents.map((agent) => ({
        id: `${agent.name} (agent)`,
        entryPath: agent.path,
        capabilities: ["agent persona: system prompt and tool permissions"],
      })),
    ];
    const options = hasAgents
      ? {
          title:
            pendingExt.length > 0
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
        const mapped = decision === "approve" ? "allow" : "deny";
        appendLine(
          decision === "approve"
            ? "approved project files"
            : "denied project files",
        );
        void bridge
          .trustWorkspace(mapped)
          .then(() => reloadExtensions())
          .catch((err) => {
            appendLine(`trust failed: ${errorText(err)}`, theme.tokens.error);
          });
      },
      options,
    );
    dropdownContainer.addChild(prompt);
    tui.setFocus(prompt);
    tui.requestRender();
  }

  // ---- Signals & TUI startup ----
  process.on("SIGINT", requestExit);
  process.on("SIGTERM", requestExit);

  tui.start();
  attention.enable();
  (tui as unknown as { doRender(): void }).doRender();

  // Dispatch any prompts already pending on a reattached session.
  const initialPending = bridge.getState().pending;
  for (const approval of initialPending.approvals) {
    void handleApprovalPrompt(approval).then((decision) => {
      if (decision) {
        return bridge.answerApproval(approval.id, decision, approval.turnId);
      }
    });
  }
  for (const question of initialPending.questions) {
    void handleQuestionPrompt(question).then((answer) => {
      if (answer) {
        return bridge.answerQuestion(question.id, answer);
      }
    });
  }
  for (const extUi of initialPending.extensionUi) {
    void handleExtensionUiPrompt(extUi).then((answer) => {
      if (answer) {
        return bridge.answerExtensionUi(extUi.id, answer);
      }
    });
  }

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

  void maybeReviewProjectTrust();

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
