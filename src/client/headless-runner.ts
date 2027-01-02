import { existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseCommandInput,
  runLspCommand,
  TOOLS_USAGE,
} from "../cli/commands.js";
import { formatMcpStatus } from "../mcp/format.js";
import type { McpServerStatus } from "../mcp/types.js";
import { QUESTION_UNAVAILABLE } from "../runtime/questions.js";
import type { GoalCriterionInput, GoalState } from "../runtime/goal.js";
import type {
  CreateSessionBody,
  DaemonEvent,
  DaemonEventPayloads,
  TurnCompletedEventData,
} from "../server/protocol.js";
import { readServiceConfig } from "../service/config.js";
import type {
  ServiceLifecycleDeps,
  StandaloneOptions,
} from "../service/interfaces.js";
import { discover } from "../service/lifecycle.js";
import { selfCommand } from "../service/self-command.js";
import { startStandalone } from "../service/standalone.js";
import type { SessionEvent } from "../sessions/events.js";
import { formatToolInventory } from "../tools/inventory.js";
import {
  AtomLiteApiError,
  AtomLiteClient,
  type EventStreamHandle,
} from "./client.js";
import { resolveServer, type ResolvedServer } from "./resolve-server.js";

export interface HeadlessRunOptions {
  /** Prompt text / one-shot task to execute. */
  prompt: string;
  /** Working directory for the session (defaults to `process.cwd()`). */
  workspace?: string;
  /** Explicit daemon URL (`--server URL`). */
  server?: string;
  /** Force a private standalone server (`--standalone`). */
  standalone?: boolean;
  /** Explicit password override (otherwise read from `env.ATOM_LITE_PASSWORD`). */
  password?: string;
  /** Open or create a specific session ID (`--session ID`). */
  session?: string;
  /** Continue the most recently updated session in `workspace` (`--continue`). */
  continueSession?: boolean;
  /** Run in an ephemeral in-memory session (`--no-session`). */
  noSession?: boolean;
  /** Provider profile override (`--provider`). */
  provider?: string;
  /** Model override (`--model`). */
  model?: string;
  /** Thinking / effort level (`--thinking`, mapping `"off"` to `"none"`). */
  thinking?: string;
  /** Session execution mode (`"plan"` or `"yolo"`). */
  mode?: "plan" | "yolo";
  /** Agent persona name override. */
  agent?: string;
  /** Tool allowlist (`--tools`). */
  tools?: string[];
  /** Disable all tools (`--no-tools`). */
  noTools?: boolean;
  /** Content appended to the base system prompt (`--append-system-prompt`). */
  appendSystemPrompt?: string;
  /** Turn time budget in seconds (`--time-budget`). */
  timeBudgetSec?: number;
  /** One-run extension sources (`-e` / `--extension`). */
  extensions?: { paths?: string[]; npm?: string[]; git?: string[] };
  /** Optional goal contract to attach and verify (`--goal`, `--criteria`, `--check`, `--constraints`). */
  goal?: {
    statement: string;
    criteria?: (string | GoalCriterionInput)[];
    constraints?: string;
  };
  /** Emit a single `{ result, sessionId }` JSON line (`--json`). */
  jsonMode?: boolean;
  /** Emit NDJSON event stream ending with `{ type: "result", result, sessionId }` (`--mode json`). */
  jsonEventStream?: boolean;
  /** Output sink for stdout (defaults to `process.stdout.write`). */
  stdout?: (text: string) => void;
  /** Output sink for stderr (defaults to `process.stderr.write`). */
  stderr?: (text: string) => void;
  /** Environment variables (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Optional abort signal for programmatic cancellation. */
  signal?: AbortSignal;
  /** Optional fetch implementation override. */
  fetch?: typeof fetch;
  /** Optional client version override passed to `resolveServer`. */
  version?: string;
  /** Optional standalone command override for `serve --stdio`. */
  standaloneCommand?: string[];
  /** Optional lifecycle dependency overrides passed to `resolveServer`. */
  deps?: Partial<ServiceLifecycleDeps>;
  /** Install a `SIGINT` handler that aborts the running turn via `client.stop` (default `true`). */
  handleSigint?: boolean;
}

const SSE_RECONNECT_DELAY_MS = 200;
const MAX_CONNECT_ERRORS = 3;
const MAX_TURN_STREAM_ERRORS = 5;
const SSE_CLOSE_TIMEOUT_MS = 1_000;
const STOP_SETTLE_FALLBACK_MS = 500;

const PATH_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "APPDATA",
  "LOCALAPPDATA",
] as const;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hasCustomPathEnv(env: NodeJS.ProcessEnv | undefined): boolean {
  if (!env || env === process.env) return false;
  return PATH_ENV_KEYS.some((key) => key in env && env[key] !== undefined);
}

function envHome(env: NodeJS.ProcessEnv): string {
  return env.HOME || env.USERPROFILE || process.env.HOME || homedir();
}

function configDirForEnv(env: NodeJS.ProcessEnv): string {
  if (platform() === "win32") {
    const base =
      env.APPDATA ??
      process.env.APPDATA ??
      join(envHome(env), "AppData", "Roaming");
    return join(base, "atom-lite");
  }
  if (platform() === "darwin") {
    return join(envHome(env), "Library", "Application Support", "atom-lite");
  }
  const base =
    env.XDG_CONFIG_HOME ??
    (env.HOME ? join(env.HOME, ".config") : process.env.XDG_CONFIG_HOME) ??
    join(envHome(env), ".config");
  return join(base, "atom-lite");
}

function stateDirForEnv(env: NodeJS.ProcessEnv): string {
  if (platform() === "win32") {
    const base =
      env.LOCALAPPDATA ??
      process.env.LOCALAPPDATA ??
      join(envHome(env), "AppData", "Local");
    return join(base, "atom-lite", "state");
  }
  if (platform() === "darwin") {
    return join(
      envHome(env),
      "Library",
      "Application Support",
      "atom-lite",
      "state",
    );
  }
  const base =
    env.XDG_STATE_HOME ??
    (env.HOME
      ? join(env.HOME, ".local", "state")
      : process.env.XDG_STATE_HOME) ??
    join(envHome(env), ".local", "state");
  return join(base, "atom-lite");
}

function defaultCliCommand(): string[] {
  const cliMain = fileURLToPath(new URL("../cli/main.js", import.meta.url));
  if (existsSync(cliMain)) {
    return selfCommand({ entrypoint: cliMain });
  }
  return selfCommand();
}

function eventMatchesSession(event: DaemonEvent, sessionId: string): boolean {
  if (event.sessionId !== undefined) {
    return event.sessionId === sessionId;
  }
  if (event.data && typeof event.data === "object") {
    const dataSessionId = (event.data as { sessionId?: unknown }).sessionId;
    if (typeof dataSessionId === "string" && dataSessionId.length > 0) {
      return dataSessionId === sessionId;
    }
  }
  return true;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        return (part as { text: string }).text;
      }
      return "";
    })
    .join("");
}

function extractTurnResultFromEvents(
  events: readonly SessionEvent[],
  turnId: string,
):
  | {
      outcome?: TurnCompletedEventData["outcome"];
      error?: string;
      result: string;
    }
  | undefined {
  let turnStartIdx = -1;
  let completedEvent: SessionEvent | undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev.type === "turn_completed" && ev.turnId === turnId) {
      completedEvent = ev;
      break;
    }
  }
  if (!completedEvent) return undefined;

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev.type === "turn_started" && ev.turnId === turnId) {
      turnStartIdx = i;
      break;
    }
  }

  let lastAssistantText = "";
  const slice = turnStartIdx >= 0 ? events.slice(turnStartIdx) : events;
  for (const ev of slice) {
    if (ev.type === "assistant_message") {
      const msg = ev.message as { content?: unknown } | undefined;
      const text = extractMessageText(msg?.content ?? ev.content);
      if (text) lastAssistantText = text;
    }
  }

  return {
    outcome: completedEvent.outcome as TurnCompletedEventData["outcome"],
    error:
      typeof completedEvent.error === "string"
        ? completedEvent.error
        : undefined,
    result: lastAssistantText,
  };
}

async function runHeadlessToolsCommand(
  client: AtomLiteClient,
  sessionId: string,
  args: string,
): Promise<string> {
  const trimmed = (args ?? "").trim();
  const formatSnapshot = async (query = ""): Promise<string> => {
    const snapshot = await client.tools(sessionId);
    return formatToolInventory(
      { entries: snapshot.entries, noTools: snapshot.noTools === true },
      query,
    );
  };

  if (!trimmed) {
    return formatSnapshot();
  }

  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  const head = match?.[1] ?? trimmed;
  const rest = (match?.[2] ?? "").trim();

  if (head === "list") {
    return formatSnapshot(rest);
  }

  if (head === "reset") {
    const snapshot = await client.tools(sessionId);
    const disabled = snapshot.entries.filter(
      (entry) => entry.disabledByUser || entry.state === "off",
    );
    if (disabled.length === 0) {
      return "no tools are disabled";
    }
    for (const entry of disabled) {
      await client.setToolEnabled(entry.name, true, sessionId);
    }
    return "tools reset: all tools enabled";
  }

  if (head === "off" || head === "on") {
    if (!rest) return TOOLS_USAGE;
    const enabled = head === "on";
    try {
      await client.setToolEnabled(rest, enabled, sessionId);
      return `${rest}: ${enabled ? "on" : "off"} (applies from next turn)`;
    } catch (err) {
      if (err instanceof AtomLiteApiError && err.status === 400) {
        return err.message;
      }
      throw err;
    }
  }

  const targetName = head === "toggle" ? rest : trimmed;
  if (head === "toggle" && !targetName) {
    return TOOLS_USAGE;
  }

  const snapshot = await client.tools(sessionId);
  const entry = snapshot.entries.find((item) => item.name === targetName);
  if (!entry) {
    return `unknown tool: ${targetName}`;
  }
  if (entry.state === "locked") {
    return `tool ${targetName} is locked: ${entry.reason ?? "unavailable"}`;
  }
  const nextEnabled = entry.state !== "on";
  try {
    await client.setToolEnabled(targetName, nextEnabled, sessionId);
    return `${targetName}: ${nextEnabled ? "on" : "off"} (applies from next turn)`;
  } catch (err) {
    if (err instanceof AtomLiteApiError && err.status === 400) {
      return err.message;
    }
    throw err;
  }
}

async function runHeadlessLspCommand(
  client: AtomLiteClient,
  args: string,
): Promise<string> {
  const current = await client.lspStatus();
  return runLspCommand(args, {
    isEnabled: () => current,
    setEnabled: async (next: boolean) => {
      try {
        const updated = await client.setLsp(next);
        return `LSP: ${updated ? "on" : "off"} — applies next turn`;
      } catch (err) {
        if (err instanceof AtomLiteApiError && err.status === 409) {
          return err.message;
        }
        return `failed to save LSP setting: ${errorMessage(err)}`;
      }
    },
  });
}

async function runHeadlessMcpCommand(
  client: AtomLiteClient,
  args: string,
): Promise<string> {
  const trimmed = (args ?? "").trim();
  if (!trimmed) {
    const servers = await client.mcp();
    return formatMcpStatus(servers as McpServerStatus[]);
  }
  if (trimmed === "reconnect" || trimmed.startsWith("reconnect ")) {
    const target = trimmed.slice("reconnect".length).trim();
    try {
      if (target) {
        const servers = await client.reconnectMcp(target);
        return formatMcpStatus(servers as McpServerStatus[]);
      }
      const existing = await client.mcp();
      for (const server of existing) {
        if (server.enabled) {
          await client.reconnectMcp(server.name);
        }
      }
      const refreshed = await client.mcp();
      return formatMcpStatus(refreshed as McpServerStatus[]);
    } catch (err) {
      return `mcp reconnect failed: ${errorMessage(err)}`;
    }
  }
  const authMatch = /^auth\s+(\S+)$/.exec(trimmed);
  if (authMatch) {
    return `mcp auth failed for ${authMatch[1]}: OAuth sign-in requires an interactive terminal`;
  }
  const logoutMatch = /^logout\s+(\S+)$/.exec(trimmed);
  if (logoutMatch) {
    return `mcp logout failed for ${logoutMatch[1]}: MCP logout is not available over daemon HTTP`;
  }
  return "usage: /mcp [reconnect [server]|auth <server>|logout <server>]";
}

function buildCreateSessionBody(
  options: HeadlessRunOptions,
  workspace: string,
  sessionId?: string,
): CreateSessionBody {
  const body: CreateSessionBody = { workspace };
  if (sessionId) body.id = sessionId;
  if (options.noSession) body.ephemeral = true;
  if (options.provider) body.provider = options.provider;
  if (options.model) body.model = options.model;
  if (options.thinking !== undefined) {
    body.variant = options.thinking === "off" ? "none" : options.thinking;
  }
  if (options.mode) body.mode = options.mode;
  if (options.agent) body.agent = options.agent;
  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools;
  }
  if (options.noTools) body.noTools = true;
  if (
    options.appendSystemPrompt !== undefined &&
    options.appendSystemPrompt !== ""
  ) {
    body.appendSystemPrompt = options.appendSystemPrompt;
  }
  if (
    options.timeBudgetSec !== undefined &&
    Number.isFinite(options.timeBudgetSec) &&
    options.timeBudgetSec > 0
  ) {
    body.timeBudgetSec = Math.floor(options.timeBudgetSec);
  }
  if (options.extensions) {
    const ext: NonNullable<CreateSessionBody["extensions"]> = {};
    if (options.extensions.paths && options.extensions.paths.length > 0) {
      ext.paths = options.extensions.paths;
    }
    if (options.extensions.npm && options.extensions.npm.length > 0) {
      ext.npm = options.extensions.npm;
    }
    if (options.extensions.git && options.extensions.git.length > 0) {
      ext.git = options.extensions.git;
    }
    if (ext.paths || ext.npm || ext.git) {
      body.extensions = ext;
    }
  }
  return body;
}

/**
 * Run a one-shot / headless CLI invocation against an Atom-lite daemon
 * (reusing an existing managed service if running, connecting to `--server`,
 * or spawning a private `serve --stdio` standalone server and closing it on exit).
 *
 * Returns exit code `0` on success or `1` on error.
 */
export async function runHeadlessOverDaemon(
  options: HeadlessRunOptions,
): Promise<number> {
  const writeStdout =
    options.stdout ??
    ((text: string) => {
      process.stdout.write(text);
    });
  const writeStderr =
    options.stderr ??
    ((text: string) => {
      process.stderr.write(text);
    });
  const env = options.env ?? process.env;
  const workspace = options.workspace ?? process.cwd();
  const jsonEventStream = options.jsonEventStream === true;
  const jsonMode = options.jsonMode === true || jsonEventStream;
  const installSigint = options.handleSigint !== false;

  const writeJsonLine = (record: unknown): void => {
    writeStdout(`${JSON.stringify(record)}\n`);
  };

  const emitResult = (
    result: string,
    sessionId: string,
    goalState?: GoalState | null,
  ): void => {
    if (jsonEventStream) {
      writeJsonLine({
        type: "result",
        result,
        sessionId,
        ...(goalState !== undefined ? { goal: goalState } : {}),
      });
    } else if (jsonMode) {
      writeJsonLine({
        result,
        sessionId,
        ...(goalState !== undefined ? { goal: goalState } : {}),
      });
    } else {
      writeStdout(`${result}\n`);
    }
  };

  const emitError = (err: unknown): void => {
    const message = errorMessage(err);
    if (jsonMode || jsonEventStream) {
      writeStderr(`${JSON.stringify({ error: message })}\n`);
    } else {
      writeStderr(`atom-lite: ${message}\n`);
    }
  };

  const abortController = new AbortController();
  let resolved: ResolvedServer | undefined;
  let eventStream: EventStreamHandle | undefined;
  let client: AtomLiteClient | undefined;
  let activeSessionId: string | undefined;
  let turnInFlight = false;
  let stopSent = false;
  let stopFallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let abortHook: (() => void) | undefined;

  const triggerAbort = (): void => {
    if (!abortController.signal.aborted) {
      abortController.abort(new Error("USER_CANCELLED"));
    }
    abortHook?.();
    if (client && activeSessionId && turnInFlight && !stopSent) {
      stopSent = true;
      const sid = activeSessionId;
      void client
        .stop(sid)
        .then((res) => {
          if (!res.stopped) {
            abortHook?.();
          } else {
            stopFallbackTimer = setTimeout(() => {
              abortHook?.();
            }, STOP_SETTLE_FALLBACK_MS);
            stopFallbackTimer.unref?.();
          }
        })
        .catch(() => {
          abortHook?.();
        });
    }
  };

  const onSigint = (): void => {
    triggerAbort();
  };
  const onExternalAbort = (): void => {
    triggerAbort();
  };

  if (installSigint) {
    process.on("SIGINT", onSigint);
  }
  if (options.signal) {
    if (options.signal.aborted) {
      triggerAbort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  try {
    if (abortController.signal.aborted) {
      throw new Error("USER_CANCELLED");
    }

    const resolveDeps: Partial<ServiceLifecycleDeps> = { ...options.deps };
    if (!resolveDeps.startStandalone) {
      resolveDeps.startStandalone = (standaloneOpts?: StandaloneOptions) =>
        startStandalone({
          ...standaloneOpts,
          command:
            standaloneOpts?.command ??
            options.standaloneCommand ??
            defaultCliCommand(),
          cwd: standaloneOpts?.cwd ?? workspace,
          env: standaloneOpts?.env ?? options.env,
        });
    }
    if (hasCustomPathEnv(options.env)) {
      if (!resolveDeps.discover) {
        const regFile = join(stateDirForEnv(options.env!), "service.json");
        resolveDeps.discover = (discoverOpts) =>
          discover({ ...discoverOpts, file: discoverOpts?.file ?? regFile });
      }
      if (!resolveDeps.readServiceConfig) {
        const cfgFile = join(configDirForEnv(options.env!), "service.json");
        resolveDeps.readServiceConfig = (path) =>
          readServiceConfig(path ?? cfgFile);
      }
    }

    resolved = await resolveServer({
      server: options.server,
      standalone: options.standalone,
      autostart: false,
      surface: "headless",
      password: options.password,
      version: options.version,
      env,
      stderr: writeStderr,
      fetch: options.fetch,
      deps: resolveDeps,
    });

    if (abortController.signal.aborted) {
      throw new Error("USER_CANCELLED");
    }

    client = new AtomLiteClient({
      baseUrl: resolved.endpoint.url,
      password: resolved.endpoint.auth?.password,
      fetch: options.fetch,
    });

    // Resolve session target: --no-session, --session ID, --continue, or fresh session.
    let sessionIdToOpen: string | undefined;
    if (!options.noSession) {
      if (options.session) {
        sessionIdToOpen = options.session;
      } else if (options.continueSession) {
        const sessions = await client.listSessions({ workspace });
        sessionIdToOpen = sessions[0]?.id;
      }
    }

    if (abortController.signal.aborted) {
      throw new Error("USER_CANCELLED");
    }

    const createBody = buildCreateSessionBody(
      options,
      workspace,
      sessionIdToOpen,
    );
    const session = await client.createSession(createBody);
    activeSessionId = session.id;

    // If an already-open session was resumed with a --model override alone,
    // SessionManager.applyOpenOverrides skips model switch when provider is omitted.
    if (
      !session.running &&
      options.model &&
      options.model !== session.model &&
      (!options.provider || options.provider === session.provider)
    ) {
      await client.setModel(
        session.id,
        options.provider ?? session.provider,
        options.model,
      );
    }

    if (abortController.signal.aborted) {
      throw new Error("USER_CANCELLED");
    }

    const trimmedPrompt = (options.prompt ?? "").trim();
    const parsedCommand = parseCommandInput(trimmedPrompt);

    // One-shot slash commands matching src/cli/app.ts headless parity.
    if (trimmedPrompt.startsWith("/btw")) {
      const question = trimmedPrompt.slice(4).trim();
      if (!question) {
        throw new Error("usage: /btw <question>");
      }
      const answer = await client.btw(session.id, question, {
        signal: abortController.signal,
      });
      emitResult(answer, session.id);
      return 0;
    }

    if (parsedCommand?.name === "tools") {
      const output = await runHeadlessToolsCommand(
        client,
        session.id,
        parsedCommand.args,
      );
      emitResult(output, session.id);
      return 0;
    }

    if (parsedCommand?.name.toLowerCase() === "lsp") {
      const output = await runHeadlessLspCommand(client, parsedCommand.args);
      emitResult(output, session.id);
      return 0;
    }

    if (parsedCommand?.name.toLowerCase() === "mcp") {
      const output = await runHeadlessMcpCommand(client, parsedCommand.args);
      emitResult(output, session.id);
      return 0;
    }

    let effectivePrompt = options.prompt ?? "";
    if (parsedCommand) {
      try {
        const prompts = await client.mcpPrompts();
        const matched = prompts.find(
          (entry) => entry.commandName === parsedCommand.name,
        );
        if (matched) {
          effectivePrompt = await client.invokeMcpPrompt(
            matched.server,
            matched.remoteName,
            parsedCommand.args,
          );
        }
      } catch {
        // Ignore if daemon doesn't support MCP prompt listing or has none.
      }
    }

    // Normal agent turn: subscribe to SSE and wait for server.connected BEFORE posting input.
    const activeClient = client;
    const sessionId = session.id;

    let hasConnected = false;
    let consecutiveErrors = 0;
    let turnSettled = false;
    let targetTurnId: string | undefined;
    let acceptingEvents = !session.running;
    let awaitingQueuedTurn = session.running;

    const handledApprovals = new Set<string>();
    const handledQuestions = new Set<string>();
    const handledExtensionUi = new Set<string>();
    const completedByTurnId = new Map<string, TurnCompletedEventData>();

    let resolveConnected!: () => void;
    let rejectConnected!: (err: Error) => void;
    let connectedSettled = false;
    const connectedPromise = new Promise<void>((res, rej) => {
      resolveConnected = () => {
        if (connectedSettled) return;
        connectedSettled = true;
        res();
      };
      rejectConnected = (err: Error) => {
        if (connectedSettled) return;
        connectedSettled = true;
        rej(err);
      };
    });
    connectedPromise.catch(() => {});

    let resolveTurn!: (data: TurnCompletedEventData) => void;
    let rejectTurn!: (err: Error) => void;
    const turnCompletedPromise = new Promise<TurnCompletedEventData>(
      (res, rej) => {
        resolveTurn = (data) => {
          if (turnSettled) return;
          turnSettled = true;
          res(data);
        };
        rejectTurn = (err) => {
          if (turnSettled) return;
          turnSettled = true;
          rej(err);
        };
      },
    );
    turnCompletedPromise.catch(() => {});

    abortHook = () => {
      if (!connectedSettled) {
        rejectConnected(new Error("USER_CANCELLED"));
      } else if (turnSettled === false && stopSent) {
        // Triggered from stop() fallback when no turn.completed arrived.
        rejectTurn(new Error("USER_CANCELLED"));
      }
    };

    const reconcileAfterReconnect = async (): Promise<void> => {
      if (turnSettled || !targetTurnId) return;
      try {
        const snapshot = await activeClient.getSession(sessionId);
        if (snapshot.session.running || turnSettled) return;
        // Brief yield in case turn.completed arrived on the SSE stream right after reconnect.
        await new Promise<void>((r) => {
          const t = setTimeout(r, 50);
          t.unref?.();
        });
        if (turnSettled || !targetTurnId) return;
        const events = await activeClient.sessionEvents(sessionId);
        const recovered = extractTurnResultFromEvents(events, targetTurnId);
        if (recovered?.outcome) {
          resolveTurn({
            sessionId,
            turnId: targetTurnId,
            outcome: recovered.outcome,
            ...(recovered.error !== undefined
              ? { error: recovered.error }
              : {}),
            result: recovered.result,
          });
        }
      } catch (err) {
        if (err instanceof AtomLiteApiError && err.status === 404) {
          rejectTurn(err);
        }
      }
    };

    eventStream = activeClient.events({
      sessionId,
      reconnectDelayMs: SSE_RECONNECT_DELAY_MS,
      onOpen: () => {
        consecutiveErrors = 0;
        if (!hasConnected) {
          hasConnected = true;
          resolveConnected();
        } else {
          void reconcileAfterReconnect();
        }
      },
      onEvent: (event: DaemonEvent) => {
        consecutiveErrors = 0;
        if (event.type === "server.connected") return;
        if (!eventMatchesSession(event, sessionId)) return;

        switch (event.type) {
          case "approval.requested": {
            const data =
              event.data as DaemonEventPayloads["approval.requested"];
            if (data?.id && !handledApprovals.has(data.id)) {
              handledApprovals.add(data.id);
              void activeClient
                .approval(sessionId, data.id, "deny", data.turnId)
                .catch(() => {});
            }
            break;
          }

          case "question.requested": {
            const data =
              event.data as DaemonEventPayloads["question.requested"];
            if (data?.id && !handledQuestions.has(data.id)) {
              handledQuestions.add(data.id);
              void activeClient
                .question(sessionId, data.id, {
                  dismiss: true,
                  message: QUESTION_UNAVAILABLE,
                })
                .catch(() => {});
            }
            break;
          }

          case "extension.ui.requested": {
            const data =
              event.data as DaemonEventPayloads["extension.ui.requested"];
            if (data?.id && !handledExtensionUi.has(data.id)) {
              handledExtensionUi.add(data.id);
              void activeClient
                .extensionUi(sessionId, data.id, { cancelled: true })
                .catch(() => {});
            }
            break;
          }

          case "turn.started": {
            const data = event.data as DaemonEventPayloads["turn.started"];
            if (
              awaitingQueuedTurn &&
              data?.turnId &&
              data.input === trimmedPrompt
            ) {
              targetTurnId = data.turnId;
              awaitingQueuedTurn = false;
              acceptingEvents = true;
            }
            break;
          }

          case "message.end": {
            const data = event.data as DaemonEventPayloads["message.end"];
            if (jsonEventStream && acceptingEvents && data?.message) {
              writeJsonLine({ type: "message_end", message: data.message });
            }
            break;
          }

          case "agent.event": {
            const data = event.data as DaemonEventPayloads["agent.event"];
            const agentEvent = data?.event;
            if (
              jsonEventStream &&
              acceptingEvents &&
              agentEvent &&
              typeof agentEvent === "object"
            ) {
              const kind = (agentEvent as { type?: unknown }).type;
              if (
                kind === "usage" ||
                kind === "tool_call" ||
                kind === "tool_result"
              ) {
                writeJsonLine(agentEvent);
              }
            }
            break;
          }

          case "turn.completed": {
            const data = event.data as DaemonEventPayloads["turn.completed"];
            if (data?.turnId) {
              completedByTurnId.set(data.turnId, data);
              if (targetTurnId !== undefined && data.turnId === targetTurnId) {
                resolveTurn(data);
              }
            }
            break;
          }

          default:
            break;
        }
      },
      onError: (err: Error) => {
        consecutiveErrors += 1;
        const fatalApi =
          err instanceof AtomLiteApiError &&
          (err.status === 401 || err.status === 403 || err.status === 404);
        if (!hasConnected) {
          if (fatalApi || consecutiveErrors >= MAX_CONNECT_ERRORS) {
            rejectConnected(err);
          }
        } else if (!turnSettled) {
          if (fatalApi || consecutiveErrors >= MAX_TURN_STREAM_ERRORS) {
            rejectTurn(err);
          }
        }
      },
    });

    await connectedPromise;

    if (abortController.signal.aborted) {
      throw new Error("USER_CANCELLED");
    }

    let targetTurnFromGoal: string | undefined;
    const goalPromptOnly =
      Boolean(options.goal?.statement?.trim()) &&
      effectivePrompt.trim().length === 0;
    if (options.goal?.statement?.trim()) {
      const goalRes = await activeClient.goal(sessionId, {
        action: "set",
        statement: options.goal.statement.trim(),
        ...(options.goal.criteria && options.goal.criteria.length > 0
          ? { criteria: options.goal.criteria }
          : {}),
        ...(options.goal.constraints
          ? { constraints: options.goal.constraints }
          : {}),
        autoStart: goalPromptOnly,
      });
      targetTurnFromGoal = goalRes.turnId;
    }

    const allowEmpty = effectivePrompt.trim().length === 0;
    const inputRes = targetTurnFromGoal
      ? { queued: false, turnId: targetTurnFromGoal }
      : await activeClient.input(
          sessionId,
          allowEmpty ? " " : effectivePrompt,
          allowEmpty ? { allowEmpty: true } : undefined,
        );

    if (!inputRes.queued && inputRes.turnId) {
      targetTurnId = inputRes.turnId;
      awaitingQueuedTurn = false;
      acceptingEvents = true;
      const alreadyDone = completedByTurnId.get(inputRes.turnId);
      if (alreadyDone) {
        resolveTurn(alreadyDone);
      }
    } else if (targetTurnId !== undefined) {
      const alreadyDone = completedByTurnId.get(targetTurnId);
      if (alreadyDone) {
        resolveTurn(alreadyDone);
      }
    } else {
      awaitingQueuedTurn = true;
    }

    turnInFlight = !turnSettled;

    if (abortController.signal.aborted && !turnSettled) {
      await activeClient.stop(sessionId).catch(() => {});
      throw new Error("USER_CANCELLED");
    }

    const completed = await turnCompletedPromise;
    turnInFlight = false;

    if (completed.outcome === "completed") {
      if (options.goal?.statement?.trim()) {
        const snap = await activeClient.getSession(sessionId).catch(() => null);
        const finalGoal = snap?.session.goal ?? null;
        emitResult(completed.result ?? "", sessionId, finalGoal);
        return finalGoal?.phase === "complete" ? 0 : 2;
      }
      emitResult(completed.result ?? "", sessionId);
      return 0;
    }
    if (completed.outcome === "aborted") {
      throw new Error("USER_CANCELLED");
    }
    if (completed.outcome === "interrupted") {
      throw new Error(completed.error || "Turn interrupted");
    }
    throw new Error(completed.error || "Turn failed");
  } catch (err) {
    emitError(err);
    return 1;
  } finally {
    turnInFlight = false;
    abortHook = undefined;
    if (stopFallbackTimer !== undefined) {
      clearTimeout(stopFallbackTimer);
      stopFallbackTimer = undefined;
    }
    if (installSigint) {
      process.off("SIGINT", onSigint);
    }
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
    if (eventStream) {
      eventStream.close();
      await Promise.race([
        eventStream.done.catch(() => {}),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, SSE_CLOSE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    }
    if (resolved) {
      await resolved.close().catch(() => {});
    }
  }
}
