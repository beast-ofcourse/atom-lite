import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { McpClient } from "./client.js";
import { StdioTransport } from "./stdio-transport.js";
import { HttpTransport } from "./http-transport.js";
import {
  authenticateMcpServer,
  ensureAccessToken,
  forceRefreshAccessToken,
  logoutMcpServer,
} from "./oauth.js";
import { askQuestion, type QuestionContext } from "../runtime/questions.js";
import { openUrl } from "../cli/open-url.js";
import type {
  McpCallResult,
  McpEvent,
  McpExposure,
  McpPromptState,
  McpRemotePrompt,
  McpRemoteResource,
  McpRemoteTool,
  McpResourceState,
  McpServerConfig,
  McpServerState,
  McpServerStatus,
  McpToolState,
  McpTransport,
  McpTransportCloseInfo,
  McpTransportFactory,
} from "./types.js";

const MAX_TOOL_NAME_LENGTH = 64;
const STARTUP_GRACE_MS = 2000;

/** Sanitise one name segment to the character set tool APIs accept. */
export function sanitizeNameSegment(value: string, fallback = "tool"): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

function shortHash(value: string): string {
  return createHash("sha1").update(value).digest("hex").slice(0, 8);
}

function bounded(name: string): string {
  if (name.length <= MAX_TOOL_NAME_LENGTH) return name;
  const hash = shortHash(name);
  return `${name.slice(0, MAX_TOOL_NAME_LENGTH - hash.length - 1).replace(/_+$/, "")}_${hash}`;
}

/**
 * Resolve a remote tool to its model-facing name. The server and tool segments
 * are sanitised and the whole name is capped so it stays valid everywhere.
 */
export function namespacedToolName(server: string, tool: string): string {
  return bounded(
    `mcp__${sanitizeNameSegment(server, "server")}__${sanitizeNameSegment(tool)}`,
  );
}

export function resolveServerExposure(config: McpServerConfig): McpExposure {
  if (config.exposure !== undefined) return config.exposure;
  return config.codemode === false ? "direct" : "codemode";
}

function matchesWildcard(pattern: string, value: string): boolean {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`).test(value);
}

export function resolveToolExposure(
  config: McpServerConfig,
  remoteName: string,
): McpExposure {
  const overrides = config.toolExposure ?? {};
  if (Object.prototype.hasOwnProperty.call(overrides, remoteName)) {
    const exact = overrides[remoteName];
    if (exact !== undefined) return exact;
  }
  for (const [pattern, exposure] of Object.entries(overrides)) {
    if (pattern.includes("*") && matchesWildcard(pattern, remoteName)) {
      return exposure;
    }
  }
  return resolveServerExposure(config);
}

function resolveServerDescription(
  config: McpServerConfig,
  instructions?: string,
): string | undefined {
  const configured = config.description?.trim();
  if (configured) return configured;
  if (instructions === undefined) return undefined;
  const firstLine = instructions.split(/\r?\n/, 1)[0]?.trim();
  return firstLine ? firstLine : undefined;
}

export function normalizeRemoteUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.hash = "";
    return url.href;
  } catch {
    return raw;
  }
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    );
  } catch {
    return false;
  }
}

/**
 * The URL Atom-lite should connect to first. When its own Code Mode will wrap
 * the server's tools, it asks the server for raw tools instead of nesting two
 * Code Modes; loopback and explicitly configured URLs are left untouched.
 */
export function effectiveRemoteUrl(
  config: McpServerConfig,
): string | undefined {
  if (!config.url) return undefined;
  try {
    const url = new URL(config.url);
    if (url.searchParams.has("codemode")) return config.url;
    if (resolveServerExposure(config) !== "codemode") return config.url;
    if (isLoopbackUrl(config.url)) return config.url;
    url.searchParams.set("codemode", "false");
    return url.href;
  } catch {
    return config.url;
  }
}

/** Split a prompt command's arguments, preserving quoted values with spaces. */
export function parsePromptArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | undefined;
  let started = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === '"') {
      if (ch === "\\" && i + 1 < input.length) {
        current += input[++i];
      } else if (ch === '"') {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || current) {
        tokens.push(current);
        current = "";
        started = false;
      }
    } else {
      current += ch;
      started = true;
    }
  }
  if (started || current) tokens.push(current);
  return tokens;
}

export interface McpCallContext {
  signal?: AbortSignal;
  questions?: QuestionContext;
  workspace?: string;
}

export interface McpManagerOptions {
  servers?: Record<string, McpServerConfig>;
  transportFactory?: McpTransportFactory;
  onEvent?: (event: McpEvent) => void;
  workspace?: string | (() => string);
  credentialsPath?: string;
  fetchFn?: typeof fetch;
  oauthOpenUrl?: (url: string) => void;
  oauthReadCallbackUrl?: () => Promise<string>;
  oauthTimeoutMs?: number;
  /** Opens confirmed URL elicitations; defaults to the platform opener. */
  elicitationOpenUrl?: (url: string) => void;
}

interface ElicitationContext {
  questions?: QuestionContext;
  workspace?: string;
  signal?: AbortSignal;
}

interface ServerRecord {
  name: string;
  config: McpServerConfig;
  state: McpServerState;
  client?: McpClient;
  transport?: McpTransport;
  remoteTools: McpRemoteTool[];
  resources: McpResourceState[];
  prompts: McpRemotePrompt[];
  instructions?: string;
  protocolVersion?: string;
  hasResources: boolean;
  hasPrompts: boolean;
  lastError?: string;
  failedReported: boolean;
  needsAuthReported: boolean;
  connectPromise?: Promise<void>;
  refreshPromise?: Promise<void>;
  resourcesRefreshPromise?: Promise<void>;
  promptsRefreshPromise?: Promise<void>;
  generation: number;
  elicitationContexts: ElicitationContext[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function httpStatusOf(error: unknown): number | undefined {
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; status?: unknown };
    if (typeof record.status === "number") return record.status;
    if (typeof record.code === "number" && record.code >= 100)
      return record.code;
  }
  return undefined;
}

function isTransientError(error: unknown): boolean {
  const status = httpStatusOf(error);
  if (status !== undefined) {
    return (
      status === 408 || status === 429 || (status >= 500 && status !== 501)
    );
  }
  return /timed out|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|network error|socket/i.test(
    errorMessage(error),
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function delay(ms: number): Promise<void> {
  return sleep(ms);
}

class NeedsAuthError extends Error {}

function promptCommandName(server: string, remoteName: string): string {
  return `${sanitizeNameSegment(server, "server")}:${sanitizeNameSegment(remoteName)}`;
}

function joinPromptMessages(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const messages = (result as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return "";
  const parts: string[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const content = (message as { content?: unknown }).content;
    const blocks = Array.isArray(content) ? content : [content];
    for (const block of blocks) {
      if (block && typeof block === "object") {
        const typed = block as Record<string, unknown>;
        if (typed.type === "text" && typeof typed.text === "string") {
          parts.push(typed.text);
          continue;
        }
        parts.push(
          `[${typeof typed.type === "string" ? typed.type : "message"} message]`,
        );
        continue;
      }
      parts.push("[message]");
    }
  }
  return parts.join("\n");
}

/**
 * Owns the lifetime of every configured MCP server. Connections are lazy,
 * failures are isolated per server, and every state transition is observable.
 */
export class McpManager {
  onToolsChanged?: (tools: McpToolState[]) => void;
  private readonly records: Map<string, ServerRecord>;
  private readonly transportFactory: McpTransportFactory;
  private readonly onEvent?: (event: McpEvent) => void;
  private readonly workspaceProvider?: string | (() => string);
  private readonly credentialsPath?: string;
  private readonly fetchFn?: typeof fetch;
  private readonly oauthOpenUrl?: (url: string) => void;
  private readonly oauthReadCallbackUrl?: () => Promise<string>;
  private readonly oauthTimeoutMs?: number;
  private readonly elicitationOpenUrl?: (url: string) => void;
  private closed = false;

  constructor(options: McpManagerOptions = {}) {
    this.records = new Map();
    this.transportFactory =
      options.transportFactory ??
      ((name, config) => this.defaultTransport(name, config));
    this.onEvent = options.onEvent;
    this.workspaceProvider = options.workspace;
    this.credentialsPath = options.credentialsPath;
    this.fetchFn = options.fetchFn;
    this.oauthOpenUrl = options.oauthOpenUrl;
    this.oauthReadCallbackUrl = options.oauthReadCallbackUrl;
    this.oauthTimeoutMs = options.oauthTimeoutMs;
    this.elicitationOpenUrl = options.elicitationOpenUrl;
    for (const [name, config] of Object.entries(options.servers ?? {})) {
      this.records.set(name, {
        name,
        config,
        state: config.enabled ? "idle" : "disabled",
        remoteTools: [],
        resources: [],
        prompts: [],
        hasResources: false,
        hasPrompts: false,
        failedReported: false,
        needsAuthReported: false,
        generation: 0,
        elicitationContexts: [],
      });
    }
  }

  private defaultTransport(
    name: string,
    config: McpServerConfig,
  ): McpTransport {
    if (config.url) {
      const originalUrl = normalizeRemoteUrl(
        this.records.get(name)?.config.url ?? config.url,
      );
      const oauthEnabled = this.records.get(name)?.config.oauth !== false;
      return new HttpTransport({
        url: config.url,
        headers: config.headers ?? {},
        fetchFn: this.fetchFn,
        getAccessToken: oauthEnabled
          ? () =>
              ensureAccessToken(name, originalUrl, {
                credentialsPath: this.credentialsPath,
                fetchFn: this.fetchFn,
              })
          : undefined,
      });
    }
    return new StdioTransport(config);
  }

  private workspaceDirectory(): string | undefined {
    if (typeof this.workspaceProvider === "function") {
      return this.workspaceProvider();
    }
    return this.workspaceProvider;
  }

  /** Configured server names, including disabled entries. */
  serverNames(): string[] {
    return [...this.records.keys()];
  }

  /** True when there is at least one enabled server. */
  hasEnabledServers(): boolean {
    return [...this.records.values()].some((record) => record.config.enabled);
  }

  status(): McpServerStatus[] {
    const namesByRemote = new Map(
      this.tools().map((tool) => [
        `${tool.server} ${tool.remoteName}`,
        tool.name,
      ]),
    );
    return [...this.records.values()].map((record) => ({
      name: record.name,
      state: record.state,
      enabled: record.config.enabled,
      requiresApproval: record.config.requiresApproval,
      toolCount: record.state === "ready" ? record.remoteTools.length : 0,
      tools:
        record.state === "ready"
          ? record.remoteTools.map(
              (tool) =>
                namesByRemote.get(`${record.name} ${tool.name}`) ??
                namespacedToolName(record.name, tool.name),
            )
          : [],
      lastError: record.lastError,
      transport: record.config.url ? "http" : "stdio",
      ...(record.protocolVersion
        ? { protocolVersion: record.protocolVersion }
        : {}),
    }));
  }

  /** Discovered tools across every ready server. */
  tools(): McpToolState[] {
    interface Entry {
      record: ServerRecord;
      remote: McpRemoteTool;
      serverDescription?: string;
    }
    const entries: Entry[] = [];
    for (const record of this.records.values()) {
      if (record.state !== "ready") continue;
      const serverDescription = resolveServerDescription(
        record.config,
        record.instructions,
      );
      for (const remote of record.remoteTools) {
        entries.push({
          record,
          remote,
          ...(serverDescription !== undefined ? { serverDescription } : {}),
        });
      }
    }
    // Collision hashes are assigned in a stable order so tool names never
    // depend on a server's discovery order.
    const used = new Set<string>();
    const nameByEntry = new Map<Entry, string>();
    const ordered = [...entries].sort(
      (a, b) =>
        a.record.name.localeCompare(b.record.name) ||
        a.remote.name.localeCompare(b.remote.name),
    );
    for (const entry of ordered) {
      nameByEntry.set(
        entry,
        this.uniqueName(entry.record.name, entry.remote.name, used),
      );
    }
    return entries.map((entry) => {
      const { record, remote } = entry;
      return {
        server: record.name,
        remoteName: remote.name,
        name:
          nameByEntry.get(entry) ??
          namespacedToolName(record.name, remote.name),
        description:
          remote.description ?? `MCP tool ${remote.name} from ${record.name}`,
        inputSchema: remote.inputSchema ?? {
          type: "object",
          properties: {},
        },
        ...(remote.annotations ? { annotations: remote.annotations } : {}),
        requiresApproval: record.config.requiresApproval,
        callTimeoutMs: record.config.callTimeoutMs,
        exposure: resolveToolExposure(record.config, remote.name),
        ...(entry.serverDescription !== undefined
          ? { serverDescription: entry.serverDescription }
          : {}),
        ...(record.instructions !== undefined
          ? { instructions: record.instructions }
          : {}),
      };
    });
  }

  resources(server?: string): McpResourceState[] {
    if (server !== undefined) {
      const record = this.records.get(server);
      if (!record) throw new Error(`Unknown MCP server: ${server}`);
      if (record.state !== "ready") return [];
      if (!record.hasResources) {
        throw new Error(
          `MCP_RESOURCE_UNSUPPORTED: ${server} does not advertise resources`,
        );
      }
      return [...record.resources];
    }
    const all: McpResourceState[] = [];
    for (const record of this.records.values()) {
      if (record.state === "ready" && record.hasResources) {
        all.push(...record.resources);
      }
    }
    return all;
  }

  prompts(): McpPromptState[] {
    const prompts: McpPromptState[] = [];
    for (const record of this.records.values()) {
      if (record.state !== "ready") continue;
      for (const prompt of record.prompts) {
        prompts.push({
          server: record.name,
          remoteName: prompt.name,
          commandName: promptCommandName(record.name, prompt.name),
          ...(prompt.description !== undefined
            ? { description: prompt.description }
            : {}),
          arguments: (prompt.arguments ?? []).map((arg) => ({
            name: arg.name,
            ...(arg.description !== undefined
              ? { description: arg.description }
              : {}),
            ...(arg.required !== undefined ? { required: arg.required } : {}),
          })),
        });
      }
    }
    return prompts;
  }

  async readResource(
    server: string,
    uri: string,
    options: McpCallContext = {},
  ): Promise<unknown> {
    const record = this.requireReady(server);
    if (!record.hasResources) {
      throw new Error(
        `MCP_RESOURCE_UNSUPPORTED: ${server} does not advertise resources`,
      );
    }
    return record.client!.readResource(uri, {
      timeoutMs: record.config.callTimeoutMs,
      signal: options.signal,
    });
  }

  async listResources(
    server?: string,
    options: McpCallContext = {},
  ): Promise<McpResourceState[]> {
    void options;
    return this.resources(server);
  }

  async getPrompt(
    server: string,
    name: string,
    args: Record<string, string>,
    options: McpCallContext = {},
  ): Promise<unknown> {
    const record = this.requireReady(server);
    if (!record.hasPrompts) {
      throw new Error(
        `MCP_PROMPT_UNSUPPORTED: ${server} does not advertise prompts`,
      );
    }
    return record.client!.getPrompt(name, args, {
      timeoutMs: record.config.callTimeoutMs,
      signal: options.signal,
    });
  }

  /** Invoke a discovered prompt and return its text messages joined in order. */
  async invokePromptCommand(
    server: string,
    remoteName: string,
    argsString: string,
  ): Promise<string> {
    const prompt = this.prompts().find(
      (entry) => entry.server === server && entry.remoteName === remoteName,
    );
    const declared = prompt?.arguments ?? [];
    const tokens = parsePromptArgs(argsString);
    const args: Record<string, string> = {};
    for (let i = 0; i < declared.length; i++) {
      args[declared[i].name] = tokens[i] ?? "";
    }
    const result = await this.getPrompt(server, remoteName, args);
    return joinPromptMessages(result);
  }

  /**
   * Connect every idle server and return the current tool list. A failing
   * server is recorded and skipped; it never rejects the overall discovery.
   * The wait is capped so an unresponsive server cannot hold up a turn.
   */
  async syncTools(options: { waitMs?: number } = {}): Promise<McpToolState[]> {
    if (this.closed) return [];
    const pending: Promise<void>[] = [];
    for (const record of this.records.values()) {
      if (!record.config.enabled) continue;
      if (record.state === "idle") pending.push(this.connect(record.name));
      else if (record.connectPromise) pending.push(record.connectPromise);
    }
    if (pending.length > 0) {
      const waitMs = options.waitMs ?? STARTUP_GRACE_MS;
      if (waitMs > 0) {
        await Promise.race([Promise.allSettled(pending), delay(waitMs)]);
      } else {
        await Promise.allSettled(pending);
      }
    }
    return this.tools();
  }

  /**
   * Connect or disconnect one configured server for this process. The change
   * is in-memory; the config file on disk is not rewritten.
   */
  async setEnabled(name: string, enabled: boolean): Promise<McpServerStatus[]> {
    if (this.closed) throw new Error("MCP manager is closed");
    const record = this.records.get(name);
    if (!record) throw new Error(`Unknown MCP server: ${name}`);
    record.config.enabled = enabled;
    await this.reset(record);
    if (enabled) await this.connect(name);
    return this.status();
  }

  /** Retry one server, or every server when no name is given. */
  async reconnect(name?: string): Promise<McpServerStatus[]> {
    if (this.closed) throw new Error("MCP manager is closed");
    if (name !== undefined) {
      if (!this.records.has(name)) {
        throw new Error(`Unknown MCP server: ${name}`);
      }
      await this.reset(this.records.get(name)!);
      if (this.records.get(name)!.config.enabled) {
        await this.connect(name);
      }
      return this.status();
    }
    for (const record of this.records.values()) {
      await this.reset(record);
    }
    await Promise.all(
      [...this.records.values()]
        .filter((record) => record.config.enabled)
        .map((record) => this.connect(record.name)),
    );
    return this.status();
  }

  /** Run the OAuth sign-in flow for one remote server, then reconnect it. */
  async authenticate(
    name: string,
    deps: {
      openUrl?: (url: string) => void;
      readCallbackUrl?: () => Promise<string>;
      timeoutMs?: number;
    } = {},
  ): Promise<McpServerStatus[]> {
    if (this.closed) throw new Error("MCP manager is closed");
    const record = this.records.get(name);
    if (!record) throw new Error(`Unknown MCP server: ${name}`);
    if (!record.config.url) {
      throw new Error(`MCP server ${name} is not a remote server`);
    }
    const serverUrl = normalizeRemoteUrl(record.config.url);
    try {
      await authenticateMcpServer({
        serverName: name,
        serverUrl,
        oauth: record.config.oauth === false ? {} : record.config.oauth,
        credentialsPath: this.credentialsPath,
        fetchFn: this.fetchFn,
        openUrl: deps.openUrl ?? this.oauthOpenUrl ?? ((url) => openUrl(url)),
        readCallbackUrl: deps.readCallbackUrl ?? this.oauthReadCallbackUrl,
        timeoutMs: deps.timeoutMs ?? this.oauthTimeoutMs,
      });
    } catch (error) {
      this.setNeedsAuth(record, error);
      throw error;
    }
    await this.reset(record);
    if (record.config.enabled) await this.connect(name);
    return this.status();
  }

  /** Remove stored OAuth credentials for one server and disconnect it. */
  async logout(name: string): Promise<McpServerStatus[]> {
    if (this.closed) throw new Error("MCP manager is closed");
    const record = this.records.get(name);
    if (!record) throw new Error(`Unknown MCP server: ${name}`);
    logoutMcpServer(name, this.credentialsPath);
    await this.reset(record);
    return this.status();
  }

  async callTool(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    options: McpCallContext = {},
  ): Promise<McpCallResult> {
    const record = this.requireReady(server);
    const context: ElicitationContext = {
      questions: options.questions,
      workspace: options.workspace ?? this.workspaceDirectory(),
      signal: options.signal,
    };
    record.elicitationContexts.push(context);
    try {
      try {
        return await this.callToolOnce(record, tool, args, options);
      } catch (error) {
        if (await this.maybeRecoverCall(record, error, tool, args, options)) {
          // reset() clears active elicitation contexts; restore this call's.
          if (!record.elicitationContexts.includes(context)) {
            record.elicitationContexts.push(context);
          }
          return await this.callToolOnce(
            this.requireReady(server),
            tool,
            args,
            options,
          );
        }
        throw error;
      }
    } finally {
      const idx = record.elicitationContexts.indexOf(context);
      if (idx >= 0) record.elicitationContexts.splice(idx, 1);
    }
  }

  private async callToolOnce(
    record: ServerRecord,
    tool: string,
    args: Record<string, unknown>,
    options: McpCallContext,
  ): Promise<McpCallResult> {
    if (options.signal?.aborted) throw new Error("USER_CANCELLED");
    const result = await record.client!.callTool(tool, args, {
      timeoutMs: record.config.callTimeoutMs,
      signal: options.signal,
    });
    if (typeof result === "object" && result !== null) {
      return result as McpCallResult;
    }
    return { content: result };
  }

  /**
   * Recover one failed call: refresh an expired token and retry, or rebuild
   * an expired legacy HTTP session and retry once. Returns false when the
   * failure is final (including an auth failure that settles as needs auth).
   */
  private async maybeRecoverCall(
    record: ServerRecord,
    error: unknown,
    _tool: string,
    _args: Record<string, unknown>,
    _options: McpCallContext,
  ): Promise<boolean> {
    void _tool;
    void _args;
    void _options;
    const status = httpStatusOf(error);
    const message = errorMessage(error);
    if (
      record.config.url &&
      record.config.oauth !== false &&
      (status === 401 || status === 403)
    ) {
      const refreshed = await forceRefreshAccessToken(
        record.name,
        normalizeRemoteUrl(record.config.url),
        { credentialsPath: this.credentialsPath, fetchFn: this.fetchFn },
      );
      if (refreshed) return true;
      this.setNeedsAuth(record, error);
      return false;
    }
    const sessionExpired =
      record.config.url &&
      record.protocolVersion !== undefined &&
      record.protocolVersion !== "2026-07-28" &&
      (status === 404 || /not initialized/i.test(message));
    if (sessionExpired) {
      if (this.closed) return false;
      await this.reset(record);
      if (record.config.enabled) await this.connect(record.name);
      return record.state === "ready" && Boolean(record.client);
    }
    return false;
  }

  /** Close every server without reporting failures. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const records = [...this.records.values()];
    for (const record of records) {
      record.generation++;
      record.state = "closed";
    }
    await Promise.all(
      records.map(async (record) => {
        const client = record.client;
        record.client = undefined;
        record.transport = undefined;
        record.instructions = undefined;
        record.remoteTools = [];
        record.resources = [];
        record.prompts = [];
        await client?.close().catch(() => {});
        return undefined;
      }),
    );
  }

  private requireReady(server: string): ServerRecord {
    const record = this.records.get(server);
    if (!record) throw new Error(`Unknown MCP server: ${server}`);
    if (record.state !== "ready" || !record.client) {
      throw new Error(
        `MCP_SERVER_UNAVAILABLE: ${server} is ${record.state}${
          record.lastError ? ` (${record.lastError})` : ""
        }`,
      );
    }
    return record;
  }

  /** Internal: establish one server and cache its tools. */
  private async connect(name: string): Promise<void> {
    const record = this.records.get(name);
    if (!record || this.closed || !record.config.enabled) return;
    if (record.state === "ready") return;
    if (record.connectPromise) return record.connectPromise;

    const generation = record.generation;
    record.connectPromise = (async () => {
      record.state = "connecting";
      record.lastError = undefined;
      try {
        await this.connectWithRetries(record, generation);
      } catch (error) {
        if (this.closed || record.generation !== generation) return;
        const status = httpStatusOf(error);
        if (
          record.config.url &&
          record.config.oauth !== false &&
          (status === 401 || status === 403)
        ) {
          this.setNeedsAuth(record, error);
        } else {
          this.fail(record, error, record.transport);
        }
      } finally {
        if (record.generation === generation) {
          record.connectPromise = undefined;
        }
      }
    })();

    return record.connectPromise;
  }

  private async connectWithRetries(
    record: ServerRecord,
    generation: number,
  ): Promise<void> {
    const configuredUrl = record.config.url;
    const firstUrl = effectiveRemoteUrl(record.config) ?? configuredUrl;
    const urls: Array<string | undefined> = [firstUrl];
    if (configuredUrl && firstUrl !== configuredUrl) urls.push(configuredUrl);
    let authRefreshTried = false;

    for (let urlIndex = 0; urlIndex < urls.length; urlIndex++) {
      const url = urls[urlIndex];
      for (let attempt = 1; ; attempt++) {
        const attemptConfig: McpServerConfig = url
          ? { ...record.config, url }
          : record.config;
        const transport = this.transportFactory(record.name, attemptConfig);
        const client = new McpClient(transport, {
          protocolMode: record.config.protocol ?? "auto",
          serverName: record.name,
          elicitationHandler: (params) =>
            this.handleElicitation(record, params),
          rootsHandler: this.workspaceDirectory()
            ? () => ({
                roots: [
                  {
                    name: "workspace",
                    uri: pathToFileURL(this.workspaceDirectory()!).href,
                  },
                ],
              })
            : undefined,
          onClose: (info) => {
            if (record.client === client && record.state === "ready") {
              this.handleUnexpectedClose(record, info);
            }
          },
        });
        record.transport = transport;
        record.client = client;
        client.onNotification("notifications/tools/list_changed", () => {
          void this.refreshTools(record.name);
        });
        client.onNotification("notifications/resources/list_changed", () => {
          void this.refreshResources(record.name);
        });
        client.onNotification("notifications/prompts/list_changed", () => {
          void this.refreshPrompts(record.name);
        });

        try {
          const connectResult = await client.connect({
            startupTimeoutMs: record.config.startupTimeoutMs,
          });
          if (
            this.closed ||
            record.generation !== generation ||
            record.client !== client
          ) {
            await client.close().catch(() => {});
            return;
          }
          const remoteTools = await client.listTools({
            timeoutMs: record.config.callTimeoutMs,
          });
          if (
            this.closed ||
            record.generation !== generation ||
            record.client !== client
          ) {
            await client.close().catch(() => {});
            return;
          }
          const capabilities =
            connectResult.capabilities &&
            typeof connectResult.capabilities === "object" &&
            !Array.isArray(connectResult.capabilities)
              ? (connectResult.capabilities as Record<string, unknown>)
              : {};
          const hasResources = capabilities.resources !== undefined;
          const hasPrompts = capabilities.prompts !== undefined;
          let resources: McpRemoteResource[] = [];
          let templates: McpRemoteResource[] = [];
          let prompts: McpRemotePrompt[] = [];
          if (hasResources) {
            resources = await client
              .listResources({ timeoutMs: record.config.callTimeoutMs })
              .catch(() => []);
            templates = await client
              .listResourceTemplates({ timeoutMs: record.config.callTimeoutMs })
              .catch(() => []);
          }
          if (hasPrompts) {
            prompts = await client
              .listPrompts({ timeoutMs: record.config.callTimeoutMs })
              .catch(() => []);
          }
          if (
            this.closed ||
            record.generation !== generation ||
            record.client !== client
          ) {
            await client.close().catch(() => {});
            return;
          }
          record.remoteTools = remoteTools;
          record.instructions = connectResult.instructions;
          record.protocolVersion = connectResult.protocolVersion;
          record.hasResources = hasResources;
          record.hasPrompts = hasPrompts;
          record.resources = [
            ...resources.map((entry) => ({
              server: record.name,
              ...(entry.name !== undefined ? { name: entry.name } : {}),
              ...(entry.uri !== undefined ? { uri: entry.uri } : {}),
              ...(entry.description !== undefined
                ? { description: entry.description }
                : {}),
              ...(entry.mimeType !== undefined
                ? { mimeType: entry.mimeType }
                : {}),
            })),
            ...templates.map((entry) => ({
              server: record.name,
              ...(entry.name !== undefined ? { name: entry.name } : {}),
              ...(entry.uriTemplate !== undefined
                ? { uriTemplate: entry.uriTemplate }
                : {}),
              ...(entry.description !== undefined
                ? { description: entry.description }
                : {}),
              ...(entry.mimeType !== undefined
                ? { mimeType: entry.mimeType }
                : {}),
            })),
          ];
          record.prompts = prompts;
          record.state = "ready";
          record.failedReported = false;
          record.needsAuthReported = false;
          record.lastError = undefined;
          this.emit({
            type: "mcp_server_connected",
            server: record.name,
            toolCount: remoteTools.length,
          });
          this.emitToolsChanged();
          return;
        } catch (error) {
          await client.close().catch(() => {});
          if (record.client === client) {
            record.client = undefined;
            // Keep the transport so connect() can attach captured stderr.
          }
          if (this.closed || record.generation !== generation) return;
          const status = httpStatusOf(error);
          // The Code Mode query parameter is rejected: retry the configured URL.
          if (
            urlIndex < urls.length - 1 &&
            (status === 400 || status === 404)
          ) {
            break;
          }
          if (
            record.config.url &&
            record.config.oauth !== false &&
            (status === 401 || status === 403) &&
            !authRefreshTried
          ) {
            authRefreshTried = true;
            const refreshed = await forceRefreshAccessToken(
              record.name,
              normalizeRemoteUrl(record.config.url),
              { credentialsPath: this.credentialsPath, fetchFn: this.fetchFn },
            );
            if (refreshed) continue;
          }
          if (isTransientError(error) && attempt < 3) {
            await sleep(100 * attempt);
            if (this.closed || record.generation !== generation) return;
            continue;
          }
          throw error;
        }
      }
    }
  }

  private async refreshTools(name: string): Promise<void> {
    const record = this.records.get(name);
    if (!record || this.closed || record.state !== "ready") return;
    if (record.refreshPromise) return record.refreshPromise;
    const client = record.client;
    if (!client) return;
    record.refreshPromise = (async () => {
      try {
        const remoteTools = await client.listTools({
          timeoutMs: record.config.callTimeoutMs,
        });
        if (record.client !== client || this.closed) return;
        record.remoteTools = remoteTools;
        record.lastError = undefined;
        this.emit({
          type: "mcp_tools_changed",
          server: name,
          toolCount: remoteTools.length,
        });
        this.emitToolsChanged();
      } catch (error) {
        if (record.client !== client) return;
        record.lastError = errorMessage(error);
        if (client.isClosed()) {
          this.fail(record, error, record.transport);
        }
      } finally {
        record.refreshPromise = undefined;
      }
    })();
    return record.refreshPromise;
  }

  private async refreshResources(name: string): Promise<void> {
    const record = this.records.get(name);
    if (
      !record ||
      this.closed ||
      record.state !== "ready" ||
      !record.hasResources
    )
      return;
    if (record.resourcesRefreshPromise) return record.resourcesRefreshPromise;
    const client = record.client;
    if (!client) return;
    record.resourcesRefreshPromise = (async () => {
      try {
        const resources = await client.listResources({
          timeoutMs: record.config.callTimeoutMs,
        });
        const templates = await client
          .listResourceTemplates({ timeoutMs: record.config.callTimeoutMs })
          .catch(() => []);
        if (record.client !== client || this.closed) return;
        record.resources = [
          ...resources.map((entry) => ({
            server: record.name,
            ...(entry.name !== undefined ? { name: entry.name } : {}),
            ...(entry.uri !== undefined ? { uri: entry.uri } : {}),
            ...(entry.description !== undefined
              ? { description: entry.description }
              : {}),
            ...(entry.mimeType !== undefined
              ? { mimeType: entry.mimeType }
              : {}),
          })),
          ...templates.map((entry) => ({
            server: record.name,
            ...(entry.name !== undefined ? { name: entry.name } : {}),
            ...(entry.uriTemplate !== undefined
              ? { uriTemplate: entry.uriTemplate }
              : {}),
            ...(entry.description !== undefined
              ? { description: entry.description }
              : {}),
            ...(entry.mimeType !== undefined
              ? { mimeType: entry.mimeType }
              : {}),
          })),
        ];
        this.emit({
          type: "mcp_resources_changed",
          server: name,
          resourceCount: record.resources.length,
        });
        this.emitToolsChanged();
      } catch {
        // A failed resource refresh keeps the previous catalog.
      } finally {
        record.resourcesRefreshPromise = undefined;
      }
    })();
    return record.resourcesRefreshPromise;
  }

  private async refreshPrompts(name: string): Promise<void> {
    const record = this.records.get(name);
    if (
      !record ||
      this.closed ||
      record.state !== "ready" ||
      !record.hasPrompts
    )
      return;
    if (record.promptsRefreshPromise) return record.promptsRefreshPromise;
    const client = record.client;
    if (!client) return;
    record.promptsRefreshPromise = (async () => {
      try {
        const prompts = await client.listPrompts({
          timeoutMs: record.config.callTimeoutMs,
        });
        if (record.client !== client || this.closed) return;
        record.prompts = prompts;
        this.emit({
          type: "mcp_prompts_changed",
          server: name,
          promptCount: prompts.length,
        });
        this.emitToolsChanged();
      } catch {
        // A failed prompt refresh keeps the previous catalog.
      } finally {
        record.promptsRefreshPromise = undefined;
      }
    })();
    return record.promptsRefreshPromise;
  }

  private async handleElicitation(
    record: ServerRecord,
    params: unknown,
  ): Promise<unknown> {
    const contexts = record.elicitationContexts;
    let context = contexts[0];
    if (!context) return { action: "decline" };
    if (contexts.length > 1) {
      contexts.shift();
    }
    if (!params || typeof params !== "object") return { action: "decline" };
    const request = params as Record<string, unknown>;
    if (request.mode === "url") {
      return this.handleUrlElicitation(context, request);
    }
    return this.handleFormElicitation(context, request);
  }

  private async handleFormElicitation(
    context: ElicitationContext,
    request: Record<string, unknown>,
  ): Promise<unknown> {
    const schema =
      request.requestedSchema && typeof request.requestedSchema === "object"
        ? (request.requestedSchema as Record<string, unknown>)
        : undefined;
    const properties =
      schema?.properties && typeof schema.properties === "object"
        ? (schema.properties as Record<string, unknown>)
        : undefined;
    const entries = properties ? Object.entries(properties) : [];
    if (entries.length === 0) return { action: "decline" };
    const message =
      typeof request.message === "string" && request.message
        ? request.message
        : "This MCP tool needs additional input.";
    const questions = entries.map(([key, raw]) => {
      const prop =
        raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const title = typeof prop.title === "string" ? prop.title : key;
      if (Array.isArray(prop.enum)) {
        return {
          question: `${message}\n${title}:`,
          header: title.slice(0, 32),
          options: prop.enum.map((value) => ({
            label: String(value),
            description: String(value),
          })),
        };
      }
      if (
        prop.type === "array" &&
        prop.items &&
        typeof prop.items === "object" &&
        Array.isArray((prop.items as Record<string, unknown>).enum)
      ) {
        const values = (prop.items as Record<string, unknown>)
          .enum as unknown[];
        return {
          question: `${message}\n${title}:`,
          header: title.slice(0, 32),
          multiple: true,
          options: values.map((value) => ({
            label: String(value),
            description: String(value),
          })),
        };
      }
      return {
        question: `${message}\n${title}:`,
        header: title.slice(0, 32),
        options: [],
      };
    });

    const outcome = await askQuestion(
      context.questions,
      { questions },
      context.signal,
    );
    if (context.signal?.aborted) return { action: "cancel" };
    if (outcome.status !== "answered") return { action: "decline" };

    const content: Record<string, unknown> = {};
    for (let i = 0; i < entries.length; i++) {
      const [key, raw] = entries[i];
      const prop =
        raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const answers = outcome.answers[i] ?? [];
      const toValue = (label: string): unknown => {
        const enumValues = Array.isArray(prop.enum)
          ? prop.enum
          : prop.type === "array" &&
              prop.items &&
              typeof prop.items === "object" &&
              Array.isArray((prop.items as Record<string, unknown>).enum)
            ? ((prop.items as Record<string, unknown>).enum as unknown[])
            : undefined;
        if (enumValues) {
          const match = enumValues.find((value) => String(value) === label);
          if (match !== undefined) return match;
          return label;
        }
        if (prop.type === "number" || prop.type === "integer") {
          const num = Number(label);
          return Number.isFinite(num) ? num : label;
        }
        if (prop.type === "boolean") {
          if (label === "true") return true;
          if (label === "false") return false;
        }
        return label;
      };
      const isArrayEnum =
        prop.type === "array" &&
        prop.items &&
        typeof prop.items === "object" &&
        Array.isArray((prop.items as Record<string, unknown>).enum);
      content[key] = isArrayEnum
        ? answers.map(toValue)
        : answers.length > 0
          ? toValue(answers[0])
          : "";
    }
    return { action: "accept", content };
  }

  private async handleUrlElicitation(
    context: ElicitationContext,
    request: Record<string, unknown>,
  ): Promise<unknown> {
    const url = typeof request.url === "string" ? request.url : "";
    if (!url) return { action: "decline" };
    const message =
      typeof request.message === "string" && request.message
        ? request.message
        : "This MCP tool asks you to open a URL.";
    const outcome = await askQuestion(
      context.questions,
      {
        questions: [
          {
            question: `${message}\n${url}`,
            header: "Open URL?",
            options: [
              { label: "Open URL", description: url },
              { label: "Cancel", description: "Do not open the URL" },
            ],
          },
        ],
      },
      context.signal,
    );
    if (context.signal?.aborted) return { action: "cancel" };
    if (outcome.status !== "answered") return { action: "decline" };
    const answer = outcome.answers[0]?.[0] ?? "";
    if (answer !== "Open URL") return { action: "decline" };
    (this.elicitationOpenUrl ?? openUrl)(url);
    return { action: "accept", content: {} };
  }

  private handleUnexpectedClose(
    record: ServerRecord,
    info: McpTransportCloseInfo,
  ): void {
    if (this.closed || record.state === "closed" || record.state !== "ready") {
      return;
    }
    const detail =
      info.code !== undefined && info.code !== null
        ? `MCP server exited (code ${info.code})`
        : info.signal
          ? `MCP server exited (signal ${info.signal})`
          : "MCP server exited";
    record.lastError = detail;
    this.fail(record, new Error(detail), record.transport);
  }

  private fail(
    record: ServerRecord,
    error: unknown,
    transport: McpTransport | undefined,
  ): void {
    record.state = "failed";
    record.remoteTools = [];
    record.resources = [];
    record.prompts = [];
    record.instructions = undefined;
    const stderr = transport?.stderrText?.();
    const message = errorMessage(error);
    record.lastError =
      stderr && !message.includes(stderr)
        ? `${message}: ${stderr.slice(-2000)}`
        : message;
    if (!record.failedReported) {
      record.failedReported = true;
      this.emit({
        type: "mcp_server_failed",
        server: record.name,
        error: record.lastError,
      });
    }
    this.emitToolsChanged();
  }

  private setNeedsAuth(record: ServerRecord, error: unknown): void {
    record.state = "needs_auth";
    record.remoteTools = [];
    record.resources = [];
    record.prompts = [];
    record.instructions = undefined;
    const detail = errorMessage(error);
    record.lastError = detail.startsWith("needs auth")
      ? detail
      : `needs auth: run /mcp auth ${record.name}${detail ? ` (${detail})` : ""}`;
    if (!record.needsAuthReported) {
      record.needsAuthReported = true;
      this.emit({
        type: "mcp_server_needs_auth",
        server: record.name,
        error: record.lastError,
      });
    }
    this.emitToolsChanged();
  }

  private async reset(record: ServerRecord): Promise<void> {
    record.generation++;
    const pending = record.connectPromise;
    const client = record.client;
    record.client = undefined;
    record.transport = undefined;
    record.connectPromise = undefined;
    record.refreshPromise = undefined;
    record.resourcesRefreshPromise = undefined;
    record.promptsRefreshPromise = undefined;
    await client?.close().catch(() => {});
    if (pending) await pending.catch(() => {});
    record.remoteTools = [];
    record.resources = [];
    record.prompts = [];
    record.instructions = undefined;
    record.protocolVersion = undefined;
    record.hasResources = false;
    record.hasPrompts = false;
    record.lastError = undefined;
    record.failedReported = false;
    record.needsAuthReported = false;
    record.elicitationContexts = [];
    record.state = record.config.enabled ? "idle" : "disabled";
    this.emitToolsChanged();
  }

  private uniqueName(server: string, tool: string, used: Set<string>): string {
    const base = namespacedToolName(server, tool);
    let name = base;
    if (used.has(name)) {
      const hash = shortHash(`${server} ${tool}`);
      name = `${base.slice(0, MAX_TOOL_NAME_LENGTH - hash.length - 1).replace(/_+$/, "")}_${hash}`;
    }
    used.add(name);
    return name;
  }

  private emitToolsChanged(): void {
    if (this.closed) return;
    try {
      this.onToolsChanged?.(this.tools());
    } catch {
      // Consumers must not break server lifecycle.
    }
  }

  private emit(event: McpEvent): void {
    if (this.closed) return;
    try {
      this.onEvent?.(event);
    } catch {
      // Observability must never break tool execution.
    }
  }
}
