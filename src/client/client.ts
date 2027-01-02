import type { TerminalAttachResult, TerminalInfo } from "../pty/protocol.js";
import type { ApprovalDecision } from "../runtime/approvals.js";
import type { SubagentTranscript } from "../runtime/subagent-transcript.js";
import type { SubagentView } from "../runtime/subagent-view.js";
import type {
  AttachmentInfo,
  AttachmentUploadBody,
  CreateSessionBody,
  DaemonCommandCatalog,
  DaemonEvent,
  DaemonEventPayloads,
  DirectoryListing,
  GoalMutationBody,
  ProviderConnectResult,
  SessionExportResponse,
  SessionGetResponse,
  SessionState,
  SessionTreeResponse,
  SessionUndoResponse,
  UsageBreakdownEntry,
  WebAgent,
  WebMcpServer,
  WebModel,
  WebProvider,
  WebSkill,
  WebToolSnapshot,
} from "../server/protocol.js";
import {
  SERVICE_USERNAME,
  type PtyHandoffDescriptor,
  type ServerInfo,
} from "../service/protocol.js";
import type { SessionEvent, SessionSummary } from "../sessions/events.js";
import { parseSseStream } from "./sse.js";

export class AtomLiteApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly action?: string;

  constructor(status: number, code: string, message: string, action?: string) {
    super(message);
    this.name = "AtomLiteApiError";
    this.status = status;
    this.code = code;
    if (action !== undefined) {
      this.action = action;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface AtomLiteClientOptions {
  baseUrl: string;
  password?: string;
  fetch?: typeof fetch;
}

export interface EventStreamOptions {
  sessionId?: string;
  types?: string[];
  subscriberId?: string;
  onEvent: (event: DaemonEvent) => void;
  onOpen?: (payload: DaemonEventPayloads["server.connected"]) => void;
  onError?: (error: Error) => void;
  reconnectDelayMs?: number;
}

export interface EventStreamHandle {
  close(): void;
  done: Promise<void>;
}

export interface QuestionAnswerBody {
  answers?: string[][];
  dismiss?: boolean;
  message?: string;
}

export interface ExtensionUiAnswerBody {
  value?: unknown;
  cancelled?: boolean;
}

export interface NavigateTreeBody {
  entryId: string;
  summarize?: boolean;
  instructions?: string;
}

export interface CreateTerminalBody {
  id: string;
  cols?: number;
  rows?: number;
}

export interface TerminalInputBody {
  subscriberId: string;
  attachmentId: string;
  data: string;
  cols?: number;
  rows?: number;
}

export interface TerminalResizeBody {
  subscriberId: string;
  attachmentId: string;
  cols: number;
  rows: number;
}

export interface TerminalAttachBody {
  subscriberId: string;
  attachmentId: string;
  cursor: number;
}

export interface TerminalAttachmentRefBody {
  subscriberId: string;
  attachmentId: string;
}

const DEFAULT_SSE_RECONNECT_DELAY_MS = 1000;

function encodeBasicAuth(password: string): string {
  return `Basic ${Buffer.from(`${SERVICE_USERNAME}:${password}`).toString("base64")}`;
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment);
}

function fallbackErrorCode(status: number): string {
  switch (status) {
    case 400:
      return "invalid_request";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 413:
      return "payload_too_large";
    default:
      return "internal_error";
  }
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

async function parseApiError(res: Response): Promise<AtomLiteApiError> {
  let rawText = "";
  try {
    rawText = await res.text();
  } catch {
    // Ignore body read failures on error responses.
  }
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const errObj = record.error;
        if (errObj && typeof errObj === "object" && !Array.isArray(errObj)) {
          const e = errObj as Record<string, unknown>;
          const code =
            typeof e.code === "string" && e.code
              ? e.code
              : fallbackErrorCode(res.status);
          const message =
            typeof e.message === "string" && e.message
              ? e.message
              : res.statusText || `HTTP ${res.status}`;
          const action =
            typeof e.action === "string" && e.action ? e.action : undefined;
          return new AtomLiteApiError(res.status, code, message, action);
        }
        if (
          typeof record.status === "string" &&
          (record.status === "starting" ||
            record.status === "stopping" ||
            record.status === "failed")
        ) {
          return new AtomLiteApiError(
            res.status,
            `service_${record.status}`,
            `Server is ${record.status}`,
          );
        }
      }
    } catch {
      // Non-JSON error body; fall through to raw text.
    }
  }
  return new AtomLiteApiError(
    res.status,
    fallbackErrorCode(res.status),
    rawText.trim() || res.statusText || `HTTP ${res.status}`,
  );
}

export class AtomLiteClient {
  readonly baseUrl: string;
  private readonly authHeader?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AtomLiteClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    if (options.password !== undefined && options.password !== "") {
      this.authHeader = encodeBasicAuth(options.password);
    }
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  private buildUrl(
    path: string,
    query?: Record<string, string | undefined>,
  ): string {
    const base = `${this.baseUrl}${path}`;
    if (!query) return base;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        params.set(key, value);
      }
    }
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }

  private async request<T>(
    method: string,
    path: string,
    opts?: {
      body?: unknown;
      query?: Record<string, string | undefined>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const url = this.buildUrl(path, opts?.query);
    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (this.authHeader) {
      headers.authorization = this.authHeader;
    }

    let payload: string | undefined;
    if (opts?.body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(opts.body);
    }

    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onExternalAbort: (() => void) | undefined;
    let signal: AbortSignal | undefined = opts?.signal;

    if (opts?.timeoutMs !== undefined && opts.timeoutMs > 0) {
      controller = new AbortController();
      signal = controller.signal;
      if (opts.signal) {
        if (opts.signal.aborted) {
          controller.abort(opts.signal.reason);
        } else {
          onExternalAbort = () => controller?.abort(opts.signal?.reason);
          opts.signal.addEventListener("abort", onExternalAbort, {
            once: true,
          });
        }
      }
      timer = setTimeout(() => {
        controller?.abort(
          new Error(`Request timed out after ${opts.timeoutMs}ms`),
        );
      }, opts.timeoutMs);
    }

    try {
      const res = await this.fetchImpl(url, {
        method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        throw await parseApiError(res);
      }
      if (res.status === 204) {
        return undefined as T;
      }
      const text = await res.text();
      if (!text) {
        return undefined as T;
      }
      return JSON.parse(text) as T;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (opts?.signal && onExternalAbort) {
        opts.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Server
  // ---------------------------------------------------------------------------

  async info(timeoutMs?: number): Promise<ServerInfo> {
    return this.request<ServerInfo>("GET", "/api/info", { timeoutMs });
  }

  async pair(): Promise<{ code: string; expires_in: number }> {
    return this.request<{ code: string; expires_in: number }>(
      "POST",
      "/api/server/pair",
    );
  }

  async shutdown(): Promise<{ stopping: boolean }> {
    return this.request<{ stopping: boolean }>("POST", "/api/server/shutdown");
  }

  async preparePtyHandoff(): Promise<PtyHandoffDescriptor | null> {
    const res = await this.request<{ handoff: PtyHandoffDescriptor | null }>(
      "POST",
      "/api/server/pty/handoff",
    );
    return res.handoff;
  }

  async shutdownPty(): Promise<void> {
    await this.request<void>("POST", "/api/server/pty/shutdown");
  }

  events(options: EventStreamOptions): EventStreamHandle {
    const reconnectDelayMs =
      options.reconnectDelayMs ?? DEFAULT_SSE_RECONNECT_DELAY_MS;
    const url = this.buildUrl("/api/event", {
      sessionId: options.sessionId,
      types:
        options.types && options.types.length > 0
          ? options.types.join(",")
          : undefined,
      subscriberId: options.subscriberId,
    });

    const headers: Record<string, string> = {
      accept: "text/event-stream",
      "cache-control": "no-cache",
    };
    if (this.authHeader) {
      headers.authorization = this.authHeader;
    }

    let closed = false;
    let activeController: AbortController | null = null;
    let cancelSleep: (() => void) | null = null;

    const sleepReconnect = (ms: number): Promise<void> => {
      if (closed) return Promise.resolve();
      const delay = Math.max(0, ms);
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          cancelSleep = null;
          resolve();
        }, delay);
        cancelSleep = () => {
          clearTimeout(timer);
          cancelSleep = null;
          resolve();
        };
      });
    };

    const done = (async () => {
      while (!closed) {
        const controller = new AbortController();
        activeController = controller;
        try {
          const res = await this.fetchImpl(url, {
            method: "GET",
            headers,
            signal: controller.signal,
          });
          if (!res.ok) {
            throw await parseApiError(res);
          }
          if (!res.body) {
            throw new Error("SSE response did not include a readable body");
          }

          for await (const frame of parseSseStream(
            res.body,
            controller.signal,
          )) {
            if (closed) break;
            if (!frame.data) continue;

            let parsed: unknown;
            try {
              parsed = JSON.parse(frame.data);
            } catch (err) {
              options.onError?.(toError(err));
              continue;
            }

            let daemonEvent: DaemonEvent;
            if (
              parsed &&
              typeof parsed === "object" &&
              !Array.isArray(parsed) &&
              typeof (parsed as Record<string, unknown>).type === "string"
            ) {
              daemonEvent = parsed as DaemonEvent;
            } else if (frame.event) {
              daemonEvent = {
                id: frame.id ?? "",
                type: frame.event,
                data: parsed,
                timestamp: new Date().toISOString(),
              };
            } else {
              continue;
            }

            if (daemonEvent.type === "server.connected") {
              try {
                options.onOpen?.(
                  daemonEvent.data as DaemonEventPayloads["server.connected"],
                );
              } catch (err) {
                options.onError?.(toError(err));
              }
            }

            if (closed) break;

            try {
              options.onEvent(daemonEvent);
            } catch (err) {
              options.onError?.(toError(err));
            }
            if (
              !closed &&
              daemonEvent.type === "agent.event" &&
              (daemonEvent.data as { event?: { type?: string } } | null)?.event
                ?.type === "tool_diff"
            ) {
              await new Promise<void>((r) => setImmediate(r));
            }
          }
        } catch (err) {
          if (!closed) {
            options.onError?.(toError(err));
          }
        } finally {
          if (activeController === controller) {
            activeController = null;
          }
        }

        if (!closed) {
          await sleepReconnect(reconnectDelayMs);
        }
      }
    })();

    return {
      close(): void {
        if (closed) return;
        closed = true;
        activeController?.abort();
        cancelSleep?.();
      },
      done,
    };
  }

  // ---------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------

  async listSessions(opts?: {
    workspace?: string;
    query?: string;
  }): Promise<SessionSummary[]> {
    const res = await this.request<{ sessions: SessionSummary[] }>(
      "GET",
      "/api/sessions",
      {
        query: {
          workspace: opts?.workspace,
          query: opts?.query,
        },
      },
    );
    return res.sessions;
  }

  async createSession(body: CreateSessionBody = {}): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      "/api/sessions",
      { body },
    );
    return res.session;
  }

  async getSession(id: string): Promise<SessionGetResponse> {
    return this.request<SessionGetResponse>(
      "GET",
      `/api/sessions/${encodeSegment(id)}`,
    );
  }

  async renameSession(id: string, title: string): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "PATCH",
      `/api/sessions/${encodeSegment(id)}`,
      { body: { title } },
    );
    return res.session;
  }

  async deleteSession(id: string): Promise<boolean> {
    const res = await this.request<{ deleted: boolean }>(
      "DELETE",
      `/api/sessions/${encodeSegment(id)}`,
    );
    return res.deleted;
  }

  async sessionEvents(id: string): Promise<SessionEvent[]> {
    const res = await this.request<{ events: SessionEvent[] }>(
      "GET",
      `/api/sessions/${encodeSegment(id)}/events`,
    );
    return res.events;
  }

  async sessionTree(id: string): Promise<SessionTreeResponse> {
    return this.request<SessionTreeResponse>(
      "GET",
      `/api/sessions/${encodeSegment(id)}/tree`,
    );
  }

  async input(
    id: string,
    text: string,
    opts?: { steer?: boolean; allowEmpty?: boolean },
  ): Promise<{ queued: boolean; turnId?: string }> {
    const body: { text: string; steer?: boolean; allowEmpty?: boolean } = {
      text,
    };
    if (opts?.steer !== undefined) {
      body.steer = opts.steer;
    }
    if (opts?.allowEmpty === true) {
      body.allowEmpty = true;
    }
    return this.request<{ queued: boolean; turnId?: string }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/input`,
      { body },
    );
  }

  async handoffForegroundShells(
    id: string,
  ): Promise<{ backgrounded: number; failed: number }> {
    return this.request<{ backgrounded: number; failed: number }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/handoff-shells`,
      { body: {} },
    );
  }

  async editLastPrompt(id: string, text: string): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/edit-last-prompt`,
      { body: { text } },
    );
    return res.session;
  }

  async recall(id: string, text?: string): Promise<string> {
    const res = await this.request<{ text: string }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/recall`,
      { body: text !== undefined ? { text } : {} },
    );
    return res.text;
  }

  async stop(id: string): Promise<{ stopped: boolean }> {
    return this.request<{ stopped: boolean }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/stop`,
      { body: {} },
    );
  }

  async approval(
    id: string,
    requestId: string,
    decision: ApprovalDecision,
    turnId?: string,
  ): Promise<void> {
    const body: { decision: ApprovalDecision; turnId?: string } = { decision };
    if (turnId !== undefined) {
      body.turnId = turnId;
    }
    await this.request<{ ok: boolean }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/approvals/${encodeSegment(requestId)}`,
      { body },
    );
  }

  async question(
    id: string,
    requestId: string,
    body: QuestionAnswerBody,
  ): Promise<void> {
    await this.request<{ ok: boolean }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/questions/${encodeSegment(requestId)}`,
      { body },
    );
  }

  async extensionUi(
    id: string,
    requestId: string,
    body: ExtensionUiAnswerBody,
  ): Promise<void> {
    await this.request<{ ok: boolean }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/extension-ui/${encodeSegment(requestId)}`,
      { body },
    );
  }

  // ---------------------------------------------------------------------------
  // Session controls
  // ---------------------------------------------------------------------------

  async setModel(
    id: string,
    provider: string,
    model: string,
  ): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/model`,
      { body: { provider, model } },
    );
    return res.session;
  }

  async setAgent(id: string, name: string | null): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/agent`,
      { body: { name } },
    );
    return res.session;
  }

  async setMode(id: string, mode: "plan" | "yolo"): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/mode`,
      { body: { mode } },
    );
    return res.session;
  }

  async setVariant(id: string, variant: string): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/variant`,
      { body: { variant } },
    );
    return res.session;
  }

  async setCodeMode(
    id: string,
    mode: "direct" | "hybrid" | "execute",
  ): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/codemode`,
      { body: { mode } },
    );
    return res.session;
  }

  async setBashOnly(id: string, enabled: boolean): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/bash-only`,
      { body: { enabled } },
    );
    return res.session;
  }

  async goal(
    id: string,
    body: GoalMutationBody,
  ): Promise<{ session: SessionState; turnId?: string }> {
    return this.request<{ session: SessionState; turnId?: string }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/goal`,
      { body },
    );
  }

  async compact(
    id: string,
    focus?: string,
    opts?: { signal?: AbortSignal },
  ): Promise<{ session: SessionState; summary?: string | null }> {
    return this.request<{ session: SessionState; summary?: string | null }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/compact`,
      {
        body: focus !== undefined ? { focus } : {},
        signal: opts?.signal,
      },
    );
  }

  async rewritePrompt(id: string, draft: string): Promise<string> {
    const res = await this.request<{ text: string }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/rewrite-prompt`,
      { body: { draft } },
    );
    return res.text;
  }

  async btw(
    id: string,
    question: string,
    opts?: { signal?: AbortSignal },
  ): Promise<string> {
    const res = await this.request<{ text: string }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/btw`,
      { body: { question }, signal: opts?.signal },
    );
    return res.text;
  }

  async undo(
    id: string,
    opts?: { keepFiles?: boolean },
  ): Promise<SessionUndoResponse> {
    return this.request<SessionUndoResponse>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/undo`,
      { body: opts ?? {} },
    );
  }

  async redo(id: string): Promise<SessionUndoResponse> {
    return this.request<SessionUndoResponse>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/redo`,
      { body: {} },
    );
  }

  async navigateTree(
    id: string,
    body: NavigateTreeBody,
  ): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/tree/navigate`,
      { body },
    );
    return res.session;
  }

  async label(
    id: string,
    entryId: string,
    label: string,
  ): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/tree/label`,
      { body: { entryId, label } },
    );
    return res.session;
  }

  async fork(id: string, entryId: string): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/fork`,
      { body: { entryId } },
    );
    return res.session;
  }

  async clone(id: string): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/clone`,
      { body: {} },
    );
    return res.session;
  }

  async setWorkspace(id: string, path: string): Promise<SessionState> {
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/workspace`,
      { body: { path } },
    );
    return res.session;
  }

  async resumeSession(
    id: string,
    from?: string,
  ): Promise<{ session: SessionState; events: SessionEvent[] }> {
    return this.request<{ session: SessionState; events: SessionEvent[] }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/resume`,
      { body: from !== undefined ? { from } : {} },
    );
  }

  async attachFile(
    id: string,
    body: AttachmentUploadBody,
  ): Promise<AttachmentInfo> {
    const res = await this.request<{ attachment: AttachmentInfo }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/attachments`,
      { body },
    );
    return res.attachment;
  }

  async removeAttachment(id: string, path: string): Promise<void> {
    await this.request<{ ok: boolean }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/attachments/remove`,
      { body: { path } },
    );
  }

  async loadSkill(
    id: string,
    name: string,
    extra?: string,
  ): Promise<SessionState> {
    const body: { name: string; extra?: string } = { name };
    if (extra !== undefined) {
      body.extra = extra;
    }
    const res = await this.request<{ session: SessionState }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/skill`,
      { body },
    );
    return res.session;
  }

  async runCommand(
    id: string,
    name: string,
    args?: string,
  ): Promise<{ output?: string }> {
    return this.request<{ output?: string }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/commands/${encodeSegment(name)}`,
      { body: args !== undefined ? { args } : {} },
    );
  }

  async sessionDiff(
    id: string,
    opts?: { stat?: boolean; path?: string },
  ): Promise<string> {
    const res = await this.request<{ text: string }>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/diff`,
      { body: opts ?? {} },
    );
    return res.text;
  }

  async exportSession(
    id: string,
    opts?: {
      format?: "md" | "json" | "html";
      redact?: boolean;
      force?: boolean;
    },
  ): Promise<SessionExportResponse> {
    return this.request<SessionExportResponse>(
      "POST",
      `/api/sessions/${encodeSegment(id)}/export`,
      { body: opts ?? {} },
    );
  }

  // ---------------------------------------------------------------------------
  // Catalog, tools, LSP & subagents
  // ---------------------------------------------------------------------------

  async models(opts?: {
    workspace?: string;
    refresh?: boolean;
  }): Promise<WebModel[]> {
    const res = await this.request<{ models: WebModel[] }>(
      "GET",
      "/api/models",
      {
        query: {
          workspace: opts?.workspace,
          refresh: opts?.refresh ? "1" : undefined,
        },
      },
    );
    return res.models;
  }

  async providers(): Promise<WebProvider[]> {
    const res = await this.request<{ providers: WebProvider[] }>(
      "GET",
      "/api/providers",
    );
    return res.providers;
  }

  async connectProvider(
    id: string,
    apiKey?: string,
  ): Promise<ProviderConnectResult> {
    const body: { id: string; apiKey?: string } = { id };
    if (apiKey !== undefined) {
      body.apiKey = apiKey;
    }
    return this.request<ProviderConnectResult>(
      "POST",
      "/api/providers/connect",
      { body },
    );
  }

  async agents(workspace?: string): Promise<WebAgent[]> {
    const res = await this.request<{ agents: WebAgent[] }>(
      "GET",
      "/api/agents",
      {
        query: { workspace },
      },
    );
    return res.agents;
  }

  async skills(workspace?: string): Promise<WebSkill[]> {
    const res = await this.request<{ skills: WebSkill[] }>(
      "GET",
      "/api/skills",
      {
        query: { workspace },
      },
    );
    return res.skills;
  }

  async commands(workspace?: string): Promise<DaemonCommandCatalog> {
    return this.request<DaemonCommandCatalog>("GET", "/api/commands", {
      query: { workspace },
    });
  }

  async mcp(): Promise<WebMcpServer[]> {
    const res = await this.request<{ servers: WebMcpServer[] }>(
      "GET",
      "/api/mcp",
    );
    return res.servers;
  }

  async mcpPrompts(): Promise<
    Array<{
      server: string;
      remoteName: string;
      commandName: string;
      description?: string;
    }>
  > {
    const res = await this.request<{
      prompts: Array<{
        server: string;
        remoteName: string;
        commandName: string;
        description?: string;
      }>;
    }>("GET", "/api/mcp/prompts");
    return res.prompts;
  }

  async invokeMcpPrompt(
    server: string,
    name: string,
    args = "",
  ): Promise<string> {
    const res = await this.request<{ text: string }>(
      "POST",
      "/api/mcp/prompts/invoke",
      { body: { server, name, args } },
    );
    return res.text;
  }

  async setMcpEnabled(name: string, enabled: boolean): Promise<WebMcpServer[]> {
    const res = await this.request<{ servers: WebMcpServer[] }>(
      "POST",
      `/api/mcp/${encodeSegment(name)}/enabled`,
      { body: { enabled } },
    );
    return res.servers;
  }

  async reconnectMcp(name: string): Promise<WebMcpServer[]> {
    const res = await this.request<{ servers: WebMcpServer[] }>(
      "POST",
      `/api/mcp/${encodeSegment(name)}/reconnect`,
      { body: {} },
    );
    return res.servers;
  }

  async extensions(opts?: {
    workspace?: string;
    format?: string;
  }): Promise<{ report: string; doctor: string; doctorJson: string }> {
    return this.request<{ report: string; doctor: string; doctorJson: string }>(
      "GET",
      "/api/extensions",
      {
        query: {
          workspace: opts?.workspace,
          format: opts?.format,
        },
      },
    );
  }

  async reloadExtensions(): Promise<void> {
    await this.request<{ ok: boolean }>("POST", "/api/extensions/reload", {
      body: {},
    });
  }

  async trustWorkspace(
    workspace: string,
    decision: "allow" | "deny" | "reset",
  ): Promise<void> {
    await this.request<{ ok: boolean }>("POST", "/api/workspaces/trust", {
      body: { workspace, decision },
    });
  }

  async doctor(sessionId?: string): Promise<string> {
    const res = await this.request<{ text: string }>("GET", "/api/doctor", {
      query: { sessionId },
    });
    return res.text;
  }

  async directories(path?: string): Promise<DirectoryListing> {
    const res = await this.request<{ listing: DirectoryListing }>(
      "GET",
      "/api/directories",
      { query: { path } },
    );
    return res.listing;
  }

  async pickWorkspace(): Promise<string | null> {
    const res = await this.request<{ path: string | null }>(
      "POST",
      "/api/workspace/pick",
      { body: {} },
    );
    return res.path;
  }

  async usage(): Promise<UsageBreakdownEntry[]> {
    const res = await this.request<{ breakdown: UsageBreakdownEntry[] }>(
      "GET",
      "/api/usage",
    );
    return res.breakdown;
  }

  async telemetry(args: string): Promise<string[]> {
    const res = await this.request<{ lines: string[] }>(
      "POST",
      "/api/telemetry",
      { body: { args } },
    );
    return res.lines;
  }

  async tools(sessionId?: string): Promise<WebToolSnapshot> {
    return this.request<WebToolSnapshot>("GET", "/api/tools", {
      query: { sessionId },
    });
  }

  async setToolEnabled(
    name: string,
    enabled: boolean,
    sessionId?: string,
  ): Promise<WebToolSnapshot> {
    const body: { enabled: boolean; sessionId?: string } = { enabled };
    if (sessionId !== undefined) {
      body.sessionId = sessionId;
    }
    return this.request<WebToolSnapshot>(
      "POST",
      `/api/tools/${encodeSegment(name)}/enabled`,
      { body },
    );
  }

  async lspStatus(): Promise<boolean> {
    const res = await this.request<{ enabled: boolean }>("GET", "/api/lsp");
    return res.enabled;
  }

  async setLsp(enabled: boolean): Promise<boolean> {
    const res = await this.request<{ enabled: boolean }>("POST", "/api/lsp", {
      body: { enabled },
    });
    return res.enabled;
  }

  async subagents(sessionId?: string): Promise<SubagentView[]> {
    const res = await this.request<{ subagents: SubagentView[] }>(
      "GET",
      "/api/subagents",
      { query: { sessionId } },
    );
    return res.subagents;
  }

  async subagentTranscript(
    taskId: string,
    sessionId?: string,
  ): Promise<SubagentTranscript> {
    const res = await this.request<{ transcript: SubagentTranscript }>(
      "GET",
      `/api/subagents/${encodeSegment(taskId)}/transcript`,
      { query: { sessionId } },
    );
    return res.transcript;
  }

  async stopSubagent(id: string, sessionId?: string): Promise<void> {
    await this.request<{ ok: boolean }>(
      "POST",
      `/api/subagents/${encodeSegment(id)}/stop`,
      { query: { sessionId }, body: {} },
    );
  }

  async stopSubagents(sessionId?: string): Promise<void> {
    await this.request<{ ok: boolean }>("POST", "/api/subagents/stop", {
      query: { sessionId },
      body: {},
    });
  }

  // ---------------------------------------------------------------------------
  // Terminals
  // ---------------------------------------------------------------------------

  async createTerminal(
    sessionId: string,
    body: CreateTerminalBody,
  ): Promise<TerminalInfo> {
    const res = await this.request<{ terminal: TerminalInfo }>(
      "POST",
      `/api/sessions/${encodeSegment(sessionId)}/terminals`,
      { body },
    );
    return res.terminal;
  }

  async listTerminals(sessionId: string): Promise<TerminalInfo[]> {
    const res = await this.request<{ terminals: TerminalInfo[] }>(
      "GET",
      `/api/sessions/${encodeSegment(sessionId)}/terminals`,
    );
    return res.terminals;
  }

  async terminateTerminal(
    sessionId: string,
    terminalId: string,
  ): Promise<void> {
    await this.request<{ ok: boolean }>(
      "DELETE",
      `/api/sessions/${encodeSegment(sessionId)}/terminals/${encodeSegment(terminalId)}`,
    );
  }

  async terminalInput(
    sessionId: string,
    terminalId: string,
    body: TerminalInputBody,
  ): Promise<void> {
    await this.request<{ ok: boolean }>(
      "POST",
      `/api/sessions/${encodeSegment(sessionId)}/terminals/${encodeSegment(terminalId)}/input`,
      { body },
    );
  }

  async terminalResize(
    sessionId: string,
    terminalId: string,
    body: TerminalResizeBody,
  ): Promise<void> {
    await this.request<{ ok: boolean }>(
      "POST",
      `/api/sessions/${encodeSegment(sessionId)}/terminals/${encodeSegment(terminalId)}/resize`,
      { body },
    );
  }

  async terminalAttach(
    sessionId: string,
    terminalId: string,
    body: TerminalAttachBody,
  ): Promise<TerminalAttachResult> {
    return this.request<TerminalAttachResult>(
      "POST",
      `/api/sessions/${encodeSegment(sessionId)}/terminals/${encodeSegment(terminalId)}/attach`,
      { body },
    );
  }

  async terminalDetach(
    sessionId: string,
    terminalId: string,
    body: TerminalAttachmentRefBody,
  ): Promise<void> {
    await this.request<{ ok: boolean }>(
      "POST",
      `/api/sessions/${encodeSegment(sessionId)}/terminals/${encodeSegment(terminalId)}/detach`,
      { body },
    );
  }

  async terminalTakeover(
    sessionId: string,
    terminalId: string,
    body: TerminalAttachmentRefBody,
  ): Promise<void> {
    await this.request<{ ok: boolean }>(
      "POST",
      `/api/sessions/${encodeSegment(sessionId)}/terminals/${encodeSegment(terminalId)}/takeover`,
      { body },
    );
  }
}
