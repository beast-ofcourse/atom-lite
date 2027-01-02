import { createServer, type Server } from "node:http";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveApiKey, saveApiKey } from "../config/credentials.js";
import { loadConfig } from "../config/load.js";
import {
  defaultUsageLedgerPath,
  userConfigDir,
  userStateDir,
} from "../config/paths.js";
import { saveLspEnabled, saveProviderSelection } from "../config/write.js";
import {
  denyProject,
  trustProject,
  untrustProject,
} from "../extensions/trust.js";
import * as lspApi from "../lsp/index.js";
import { McpManager } from "../mcp/manager.js";
import {
  allProviderPresets,
  getPreset,
  materializeProviderConfig,
  probeApiKey,
} from "../providers/catalog.js";
import { createProvider } from "../providers/factory.js";
import { DEFAULT_VARIANT_ID } from "../providers/model-catalog.js";
import { connectOrSpawnPtyDaemon } from "../pty/client.js";
import {
  DEFAULT_APPROVAL_GRACE_MS,
  DEFAULT_SERVICE_HOSTNAME,
  EVENT_HEARTBEAT_MS,
  EVENT_QUEUE_CAPACITY,
  PROTOCOL_VERSION,
  SESSION_IDLE_RELEASE_MS,
  SESSION_IDLE_SWEEP_MS,
  type PtyHandoffDescriptor,
  type ServerInfo,
} from "../service/protocol.js";
import { clientBaseUrl } from "../service/registration.js";
import { JsonlSessionStore } from "../sessions/store.js";
import {
  createTelemetryClient,
  printTelemetryNoticeOnce,
} from "../telemetry/client.js";
import { runTelemetryCommand } from "../telemetry/commands.js";
import { resolveTelemetryConfig } from "../telemetry/config.js";
import { TelemetryIdentityStore } from "../telemetry/identity.js";
import { TelemetryQueue } from "../telemetry/queue.js";
import {
  FileUsageLedger,
  getUsageBreakdown,
  type UsageLedger,
} from "../usage/ledger.js";
import { VERSION } from "../version.js";
import { isAndroid, pickNativeDirectory } from "../web/native-picker.js";
import { AuthGuard, PairingService } from "./auth.js";
import { EventFeed } from "./event-feed.js";
import { createDaemonRequestHandler } from "./http.js";
import {
  DaemonHttpError,
  type DaemonHandle,
  type DaemonOptions,
  type DaemonRouteDeps,
  type TerminalBackendLike,
} from "./interfaces.js";
import type {
  DaemonCommandCatalog,
  DirectoryListing,
  ProviderConnectResult,
  UsageBreakdownEntry,
  WebAgent,
  WebMcpServer,
  WebModel,
  WebProvider,
  WebSkill,
} from "./protocol.js";
import { SessionManager } from "./session-manager.js";
import { createSessionRuntime } from "./session-runtime.js";
import { ServerStatus } from "./status.js";
import { DaemonTerminalBackend, LocalTerminalBackend } from "./terminals.js";
import { TurnJournalStore } from "./turn-journal.js";
import { createWebSurface } from "./web-surface.js";
import { WorkspaceManager } from "./workspace.js";

export interface StartDaemonInternalOptions extends DaemonOptions {
  /** Hold server status at `"starting"` so `runServerProcess` can write registration first. */
  deferReady?: boolean;
  /** Surface label for telemetry (read from `ATOM_LITE_SURFACE` before process env cleanup). */
  telemetrySurface?: "cli" | "headless" | "web";
  /** Optional custom session store root dir (defaults to `<config>/sessions`). */
  sessionsDir?: string;
  /** Optional custom turn journal dir (defaults to `<state>/turns`). */
  turnJournalDir?: string;
  /** Optional PTY command override for spawning `pty-daemon`. */
  ptyCommand?: string[];
  /** Optional PTY daemon claim/start timeout in ms (default 5000). */
  ptyTimeoutMs?: number;
}

function isWildcardHostname(host: string): boolean {
  const bare = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return bare === "0.0.0.0" || bare === "::";
}

function formatHostForUrl(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

function computeServerUrls(
  hostname: string,
  port: number,
  allowedHost?: string,
  tunnelUrl?: string,
): string[] {
  const urls: string[] = [];
  const push = (u: string | undefined): void => {
    if (!u) return;
    if (!urls.includes(u)) urls.push(u);
  };

  push(clientBaseUrl(hostname, port));

  const bare = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (bare === "0.0.0.0" || bare === "::") {
    const family = bare === "0.0.0.0" ? "IPv4" : "IPv6";
    const ifaces = networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue;
      for (const info of entries) {
        if (info.internal) continue;
        if (info.family !== family) continue;
        push(`http://${formatHostForUrl(info.address)}:${port}`);
      }
    }
  }

  if (allowedHost && !isWildcardHostname(allowedHost)) {
    push(`http://${formatHostForUrl(allowedHost)}:${port}`);
  }

  if (tunnelUrl) {
    push(tunnelUrl);
  }

  return urls;
}

function mapMcpServers(manager: McpManager): WebMcpServer[] {
  return manager.status().map((s) => ({
    name: s.name,
    state: s.state,
    enabled: s.enabled,
    requiresApproval: s.requiresApproval,
    toolCount: s.toolCount,
    tools: [...s.tools],
    ...(s.lastError !== undefined ? { lastError: s.lastError } : {}),
    ...(s.transport !== undefined ? { transport: s.transport } : {}),
    ...(s.protocolVersion !== undefined
      ? { protocolVersion: s.protocolVersion }
      : {}),
  }));
}

function browseDirectoriesAt(rawPath?: string): DirectoryListing {
  const target = rawPath?.trim()
    ? resolve(
        rawPath.trim() === "~"
          ? homedir()
          : rawPath.trim().startsWith("~/")
            ? join(homedir(), rawPath.trim().slice(2))
            : rawPath.trim(),
      )
    : homedir();
  let resolvedPath = target;
  try {
    resolvedPath = realpathSync(target);
  } catch {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `directory does not exist: ${target}`,
    );
  }
  let stat;
  try {
    stat = statSync(resolvedPath);
  } catch {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `directory does not exist: ${target}`,
    );
  }
  if (!stat.isDirectory()) {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `not a directory: ${resolvedPath}`,
    );
  }
  const parentDir = dirname(resolvedPath);
  const parent = parentDir !== resolvedPath ? parentDir : null;
  const directories: Array<{ name: string; path: string }> = [];
  try {
    const entries = readdirSync(resolvedPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        directories.push({
          name: entry.name,
          path: join(resolvedPath, entry.name),
        });
      }
    }
  } catch {
    // Unreadable directory yields empty list.
  }
  directories.sort((a, b) => a.name.localeCompare(b.name));
  return { path: resolvedPath, parent, directories };
}

async function listenServer(
  server: Server,
  hostname: string,
  port: number,
  fallbackCount: number,
): Promise<number> {
  const maxAttempts = port === 0 ? 1 : Math.max(1, fallbackCount + 1);
  let lastError: unknown;
  for (let offset = 0; offset < maxAttempts; offset++) {
    const candidatePort = port === 0 ? 0 : port + offset;
    try {
      await new Promise<void>((res, rej) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          rej(err);
        };
        const onListening = () => {
          server.off("error", onError);
          res();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(candidatePort, hostname);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("HTTP server did not bind a TCP port");
      }
      return address.port;
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EADDRINUSE" || offset + 1 >= maxAttempts) {
        throw err;
      }
    }
  }
  throw lastError;
}

/**
 * Start an Atom-lite HTTP JSON + SSE daemon instance.
 * Usable directly in tests (`startDaemon({ port: 0, password })`) and by
 * `runServerProcess` for foreground, managed service, and standalone stdio modes.
 */
export async function startDaemon(
  options: StartDaemonInternalOptions,
): Promise<DaemonHandle> {
  const mode = options.mode ?? "foreground";
  const hostname = options.hostname ?? DEFAULT_SERVICE_HOSTNAME;
  const rawWorkspace =
    options.workspace ?? (mode === "service" ? homedir() : process.cwd());
  let defaultWorkspace: string;
  try {
    defaultWorkspace = realpathSync(rawWorkspace);
  } catch {
    defaultWorkspace = resolve(rawWorkspace);
  }

  const status = new ServerStatus();
  const pairing = new PairingService();
  const events = new EventFeed({
    heartbeatMs: options.eventHeartbeatMs ?? EVENT_HEARTBEAT_MS,
    queueCapacity: options.eventQueueCapacity ?? EVENT_QUEUE_CAPACITY,
  });

  const workspaces = new WorkspaceManager();
  const defaultWsContext = workspaces.get(defaultWorkspace);
  const baseConfig = defaultWsContext.loadConfig().config;
  defaultWsContext.ensureLsp(baseConfig);

  const sessionsDir = options.sessionsDir ?? join(userConfigDir(), "sessions");
  const store = new JsonlSessionStore({ rootDir: sessionsDir });

  // Shared daemon-wide usage ledger.
  const usageLedger: UsageLedger = new FileUsageLedger(
    defaultUsageLedgerPath(),
    { prices: baseConfig.usage?.prices },
  );

  // Bind the HTTP server FIRST before starting MCP, telemetry, or PTY daemon
  // so losing EADDRINUSE contenders never clobber the winning daemon's PTY socket.
  let boundPort = options.port;
  let handler:
    | ((
        req: import("node:http").IncomingMessage,
        res: import("node:http").ServerResponse,
      ) => Promise<void>)
    | undefined;

  const httpServer = createServer((req, res) => {
    if (!handler) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            code: "service_starting",
            message: "Background service is starting.",
          },
        }),
      );
      return;
    }
    void handler(req, res).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "internal_error",
              message: err instanceof Error ? err.message : String(err),
            },
          }),
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  boundPort = await listenServer(
    httpServer,
    hostname,
    options.port,
    options.portScanFallback ?? 0,
  );

  // Shared daemon-wide telemetry client.
  const telemetryStartedAt = Date.now();
  const telemetryConfig = resolveTelemetryConfig(baseConfig.telemetry);
  const telemetryIdentity = new TelemetryIdentityStore();
  const telemetryQueue = new TelemetryQueue();
  const telemetrySurface =
    options.telemetrySurface ?? (mode === "stdio" ? "headless" : "web");
  const telemetry = createTelemetryClient({
    config: telemetryConfig,
    identity: telemetryIdentity,
    queue: telemetryQueue,
    surface: telemetrySurface,
  });
  if (telemetryConfig.enabled) {
    printTelemetryNoticeOnce(telemetryIdentity, (text) =>
      process.stderr.write(text),
    );
  }
  telemetry.sessionStart({ resumed: false });

  // Shared daemon-wide MCP manager (user config only).
  const userOnlyConfig = loadConfig({ projectRoot: homedir() });
  const mcpServersConfig = userOnlyConfig.mcpServers ?? {};
  const mcpManager = new McpManager({
    servers: mcpServersConfig,
    workspace: () => defaultWorkspace,
    onEvent: (ev) => {
      if (
        ev.type === "mcp_server_failed" ||
        ev.type === "mcp_server_needs_auth"
      ) {
        process.stderr.write(
          `atom-lite: mcp[${ev.server}] ${ev.type}${
            "error" in ev && ev.error ? `: ${ev.error}` : ""
          }\n`,
        );
      }
    },
  });
  const hasConfiguredMcp = Object.keys(mcpServersConfig).length > 0;
  if (hasConfiguredMcp) {
    await Promise.race([
      mcpManager.syncTools().catch(() => {}),
      new Promise<void>((res) => {
        const t = setTimeout(res, 8000);
        t.unref?.();
      }),
    ]);
  }

  // Terminal backend: PTY daemon in service mode when requested, else in-process registry.
  let terminalBackend: TerminalBackendLike;
  if (options.ptyDaemon) {
    const ptyClient = await connectOrSpawnPtyDaemon({
      handoff: options.ptyHandoff,
      command: options.ptyCommand,
      timeoutMs: options.ptyTimeoutMs ?? 5000,
    });
    if (ptyClient) {
      terminalBackend = new DaemonTerminalBackend({
        events,
        client: ptyClient,
        openTerminal: options.openTerminal,
      });
    } else {
      process.stderr.write(
        "atom-lite: persistent terminal daemon unavailable; using in-process terminals\n",
      );
      terminalBackend = new LocalTerminalBackend({
        events,
        openTerminal: options.openTerminal,
      });
    }
  } else {
    terminalBackend = new LocalTerminalBackend({
      events,
      openTerminal: options.openTerminal,
    });
  }

  const resumeTurns = options.resumeTurns ?? mode === "service";
  const turnJournal = resumeTurns
    ? new TurnJournalStore({ dir: options.turnJournalDir })
    : undefined;

  const sessions = new SessionManager({
    store,
    workspaceManager: workspaces,
    eventFeed: events,
    terminalBackend,
    mcpManager,
    createRuntime: createSessionRuntime,
    defaultWorkspace,
    turnJournal,
    usageLedger,
    telemetry,
    resumeTurns,
    approvalGraceMs: options.approvalGraceMs ?? DEFAULT_APPROVAL_GRACE_MS,
    sessionIdleReleaseMs:
      options.sessionIdleReleaseMs ?? SESSION_IDLE_RELEASE_MS,
    sessionIdleSweepMs: options.sessionIdleSweepMs ?? SESSION_IDLE_SWEEP_MS,
    providerOverride: options.providerOverride,
  });

  // Fan out daemon-wide MCP tool changes to every open session host.
  mcpManager.onToolsChanged = () => {
    sessions.refreshAllTools();
  };

  let activeTunnelUrl: string | undefined = options.tunnelUrlGetter?.();
  let auth: AuthGuard;

  const getTunnelUrl = (): string | undefined =>
    activeTunnelUrl ?? options.tunnelUrlGetter?.();

  const getServerInfo = (): ServerInfo => ({
    version: VERSION,
    protocol: PROTOCOL_VERSION,
    pid: process.pid,
    status: status.current(),
    urls: computeServerUrls(
      hostname,
      boundPort,
      options.allowedHost,
      getTunnelUrl(),
    ),
    workspace: defaultWorkspace,
    capabilities: {
      persistentTerminals: terminalBackend.persistent,
      nativePicker: !isAndroid(),
    },
    paths: {
      state: userStateDir(),
      config: userConfigDir(),
      sessions: sessionsDir,
    },
  });

  const webSurface = createWebSurface({
    defaultWorkspace: () => defaultWorkspace,
    theme: options.webTheme,
    themeName: options.webThemeName,
  });

  auth = new AuthGuard({
    password: options.password,
    hostname,
    port: boundPort,
    allowedHosts: options.allowedHost ? [options.allowedHost] : undefined,
    corsOrigins: options.cors,
  });

  const existingTunnel = getTunnelUrl();
  if (existingTunnel) {
    auth.addAllowedHost(existingTunnel);
    auth.addCorsOrigin(existingTunnel);
  }

  let closed = false;
  let closePromise: Promise<void> | undefined;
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

  const close = async (
    closeOpts: { keepPtyDaemon?: boolean } = {},
  ): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      if (closed) return;
      closed = true;
      status.beginStopping();

      // Stop accepting new connections and close SSE streams.
      events.closeAll();
      await new Promise<void>((res) => {
        httpServer.close(() => res());
        httpServer.closeAllConnections?.();
      });

      // Dispose all open sessions (interrupts active turns, preserves turn journals).
      await sessions.disposeAll("shutdown").catch(() => {});

      // Close terminal backend (keeps PTY daemon alive if handoff was prepared).
      await terminalBackend
        .close({ keepDaemon: closeOpts.keepPtyDaemon })
        .catch(() => {});

      await mcpManager.close().catch(() => {});
      await endTelemetry("exit");
    })();
    return closePromise;
  };

  // Helper to resolve workspace context cleanly for catalog endpoints.
  const workspaceForQuery = (raw?: string) =>
    workspaces.get(raw?.trim() || defaultWorkspace);

  const listModels = async (
    workspace?: string,
    refresh?: boolean,
  ): Promise<WebModel[]> => {
    const ws = workspaceForQuery(workspace);
    const matchingHost = sessions
      .allOpen()
      .find((h) => h.workspace === ws.root);
    if (matchingHost) {
      return matchingHost.models(refresh);
    }
    const { config } = ws.loadConfig();
    const out: WebModel[] = [];
    const seen = new Set<string>();
    for (const [providerId, rawCfg] of Object.entries(config.providers ?? {})) {
      if (!rawCfg || typeof rawCfg !== "object") continue;
      const pcfg = rawCfg as Record<string, unknown>;
      const modelId =
        typeof pcfg.model === "string" && pcfg.model ? pcfg.model : "default";
      const key = `${providerId}\0${modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        provider: providerId,
        model: modelId,
        label: getPreset(providerId)?.label ?? providerId,
        ...(typeof pcfg.contextWindow === "number"
          ? { contextWindow: pcfg.contextWindow }
          : {}),
      });
    }
    return out;
  };

  const listProviders = (): WebProvider[] => {
    const { config } = workspaces.get(defaultWorkspace).loadConfig();
    const configuredProviders = (config.providers ?? {}) as Record<
      string,
      Record<string, unknown>
    >;
    return allProviderPresets().map((preset) => {
      const existing = configuredProviders[preset.id];
      const inlineKey =
        typeof existing?.apiKey === "string" && existing.apiKey
          ? existing.apiKey
          : null;
      const hasKey = !preset.requiresKey
        ? true
        : Boolean(
            resolveApiKey(preset.id, {
              apiKeyEnv: preset.keyEnv,
              inline: inlineKey,
            }),
          );
      return {
        id: preset.id,
        label: preset.label,
        description: preset.description,
        configured: Boolean(existing),
        requiresKey: preset.requiresKey,
        ...(preset.keyEnv ? { keyEnv: preset.keyEnv } : {}),
        ...(preset.keyUrl ? { keyUrl: preset.keyUrl } : {}),
        local: Boolean(preset.local),
        hasKey,
      };
    });
  };

  const connectProvider = async (
    id: string,
    apiKey?: string,
  ): Promise<ProviderConnectResult> => {
    const preset = getPreset(id);
    if (!preset) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `unknown provider: ${id}`,
      );
    }
    const key =
      apiKey?.trim() ||
      (preset.requiresKey
        ? resolveApiKey(preset.id, { apiKeyEnv: preset.keyEnv })
        : null);
    if (preset.requiresKey && !key) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `enter an API key for ${preset.label}`,
      );
    }
    let discovered: string[] | undefined;
    if (preset.requiresKey && key) {
      const probe = await probeApiKey(preset, key);
      if (probe.invalid) {
        throw new DaemonHttpError(
          400,
          "invalid_request",
          `${preset.label} rejected that API key`,
        );
      }
      saveApiKey(preset.id, key);
      discovered = probe.models;
    }

    const { config } = workspaces.get(defaultWorkspace).loadConfig();
    const existing = (
      config.providers as Record<string, Record<string, unknown>>
    )[preset.id];
    const materialized = materializeProviderConfig(preset, existing);
    const chosenModel =
      discovered?.find((m) => Boolean(m)) ??
      (typeof materialized.model === "string" && materialized.model
        ? materialized.model
        : preset.model || "default");
    saveProviderSelection(
      preset.id,
      { ...materialized, model: chosenModel },
      { defaultProvider: preset.id },
    );
    workspaces.invalidate();

    // Verify provider instantiates cleanly.
    const refreshed = workspaces.get(defaultWorkspace).loadConfig().config;
    createProvider(refreshed, preset.id, chosenModel);

    // Update open sessions that match or switch default.
    const models = await listModels(defaultWorkspace, true);
    return {
      provider: preset.id,
      model: chosenModel,
      models,
      variant: DEFAULT_VARIANT_ID,
    };
  };

  const listAgents = (workspace?: string): WebAgent[] => {
    const ws = workspaceForQuery(workspace);
    return ws
      .agents()
      .primary()
      .map((a) => ({
        name: a.name,
        description: a.description,
        source: a.source,
      }));
  };

  const listSkills = (workspace?: string): WebSkill[] => {
    const ws = workspaceForQuery(workspace);
    return ws.skills().map((s) => ({
      name: s.name,
      description: s.description,
      ...(s.scope ? { scope: s.scope } : {}),
    }));
  };

  const listCommands = async (
    workspace?: string,
  ): Promise<DaemonCommandCatalog> => {
    const ws = workspaceForQuery(workspace);
    const matchingHost = sessions
      .allOpen()
      .find((h) => h.workspace === ws.root);
    if (matchingHost) {
      return matchingHost.commands();
    }
    return {
      extensionCommands: [],
      promptTemplates: ws.promptTemplates(),
      skills: listSkills(ws.root),
    };
  };

  const routeDeps: DaemonRouteDeps = {
    status,
    auth,
    pairing,
    events,
    sessions,
    terminals: terminalBackend,
    workspaces,
    webSurface,
    getServerInfo,
    defaultWorkspace: () => defaultWorkspace,
    listModels,
    listProviders,
    connectProvider,
    listAgents,
    listSkills,
    listCommands,
    listMcp: () => mapMcpServers(mcpManager),
    listMcpPrompts: () =>
      mcpManager.prompts().map((p) => ({
        server: p.server,
        remoteName: p.remoteName,
        commandName: p.commandName,
        ...(p.description !== undefined ? { description: p.description } : {}),
      })),
    invokeMcpPrompt: async (server: string, name: string, args = "") =>
      mcpManager.invokePromptCommand(server, name, args),
    setMcpEnabled: async (name: string, enabled: boolean) => {
      try {
        await mcpManager.setEnabled(name, enabled);
      } catch (err) {
        throw new DaemonHttpError(
          404,
          "not_found",
          err instanceof Error ? err.message : String(err),
        );
      }
      sessions.refreshAllTools();
      return mapMcpServers(mcpManager);
    },
    reconnectMcp: async (name: string) => {
      try {
        await mcpManager.reconnect(name);
      } catch (err) {
        throw new DaemonHttpError(
          404,
          "not_found",
          err instanceof Error ? err.message : String(err),
        );
      }
      sessions.refreshAllTools();
      return mapMcpServers(mcpManager);
    },
    extensionsReport: async (workspace?: string) => {
      const ws = workspaceForQuery(workspace);
      const host = sessions.allOpen().find((h) => h.workspace === ws.root);
      if (host) {
        const doc = await host.doctor();
        return { report: doc, doctor: doc, doctorJson: "[]" };
      }
      return {
        report: "No extensions loaded.",
        doctor: "ok",
        doctorJson: "[]",
      };
    },
    reloadExtensions: async () => {
      workspaces.invalidate();
      await sessions.reloadAllExtensions();
    },
    trustWorkspace: async (
      workspace: string,
      decision: "allow" | "deny" | "reset",
    ) => {
      if (decision === "allow") trustProject(workspace);
      else if (decision === "deny") denyProject(workspace);
      else untrustProject(workspace);
      workspaces.invalidate(workspace);
      await sessions.reloadAllExtensions();
    },
    doctor: async (sessionId?: string) => {
      if (sessionId) {
        const host = await sessions.getOrOpen(sessionId);
        return host.doctor();
      }
      const first = sessions.allOpen()[0];
      if (first) return first.doctor();
      return `Atom-lite daemon v${VERSION}\nStatus: ${status.current()}\nWorkspace: ${defaultWorkspace}\nOpen sessions: 0\nPersistent terminals: ${terminalBackend.persistent}`;
    },
    browseDirectories: (path?: string) => browseDirectoriesAt(path),
    pickWorkspace: async () => {
      if (isAndroid()) return null;
      return pickNativeDirectory();
    },
    usageBreakdown: (): UsageBreakdownEntry[] =>
      getUsageBreakdown(usageLedger.records ?? []),
    runTelemetry: async (args: string) => {
      const lines: string[] = [];
      const currentCfg = resolveTelemetryConfig(
        workspaces.get(defaultWorkspace).loadConfig().config.telemetry,
      );
      await runTelemetryCommand(args, {
        config: currentCfg,
        identity: telemetryIdentity,
        emitter: telemetry,
        queue: telemetryQueue,
        write: (line: string) => lines.push(line),
      });
      return lines;
    },
    lspStatus: () => lspApi.lspEnabled(),
    setLspEnabled: async (enabled: boolean) => {
      saveLspEnabled(enabled);
      await lspApi.setLspEnabled(enabled);
      workspaces.invalidate();
      sessions.refreshAllTools();
      return lspApi.lspEnabled();
    },
    requestShutdown: () => {
      if (options.onShutdownRequested) {
        options.onShutdownRequested();
      } else {
        void close().catch(() => {});
      }
    },
    preparePtyHandoff: async (): Promise<PtyHandoffDescriptor | null> => {
      if (!terminalBackend.prepareHandoff) return null;
      return terminalBackend.prepareHandoff();
    },
    shutdownPty: async (): Promise<void> => {
      if (terminalBackend.shutdownDaemon) {
        await terminalBackend.shutdownDaemon();
      }
    },
  };

  handler = createDaemonRequestHandler(routeDeps);

  if (!options.deferReady) {
    status.ready();
  }

  const baseUrl = clientBaseUrl(hostname, boundPort);

  return {
    url: baseUrl,
    port: boundPort,
    hostname,
    password: options.password,
    status,
    auth,
    sessions,
    events,
    terminals: terminalBackend,
    serverInfo: getServerInfo,
    tunnelUrl: getTunnelUrl,
    setTunnelUrl: (nextUrl: string | undefined) => {
      const prev = activeTunnelUrl;
      if (prev && prev !== nextUrl) {
        auth.removeAllowedHost(prev);
        auth.removeCorsOrigin(prev);
      }
      activeTunnelUrl = nextUrl;
      if (nextUrl) {
        auth.addAllowedHost(nextUrl);
        auth.addCorsOrigin(nextUrl);
      }
    },
    close,
  };
}
