import type { McpTransport, McpTransportHandlers } from "./types.js";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface HttpTransportOptions {
  url: string;
  headers?: Record<string, string>;
  /** Returns a bearer token for the Authorization header, when available. */
  getAccessToken?: () => Promise<string | null> | string | null;
  fetchFn?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requestIdOf(message: unknown): string | number | undefined {
  if (!isRecord(message)) return undefined;
  const id = message.id;
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

function methodOf(message: unknown): string | undefined {
  return isRecord(message) && typeof message.method === "string"
    ? message.method
    : undefined;
}

class SseEventParser {
  private buffer = "";
  private dataLines: string[] = [];

  constructor(private readonly onData: (data: string) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.consume(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  }

  end(): void {
    if (this.buffer) {
      const line = this.buffer.endsWith("\r")
        ? this.buffer.slice(0, -1)
        : this.buffer;
      this.buffer = "";
      this.consume(line);
    }
    this.flush();
  }

  private consume(line: string): void {
    if (line === "") {
      this.flush();
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("data:")) {
      const value = line.slice(5);
      this.dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }

  private flush(): void {
    if (this.dataLines.length === 0) return;
    const data = this.dataLines.join("\n");
    this.dataLines = [];
    this.onData(data);
  }
}

export class McpHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "McpHttpError";
    this.status = status;
  }
}

/**
 * MCP Streamable HTTP transport: one POST per JSON-RPC message, JSON or
 * SSE-framed responses, session-id tracking, and a best-effort GET stream
 * for server notifications. Redirects are followed manually so credentials
 * never cross origins.
 */
export class HttpTransport implements McpTransport {
  private readonly endpoint: string;
  private readonly configuredHeaders: Record<string, string>;
  private readonly getAccessToken?: HttpTransportOptions["getAccessToken"];
  private readonly fetchFn: typeof fetch;
  private handlers?: McpTransportHandlers;
  private sessionId?: string;
  private protocolVersion?: string;
  private sendChain: Promise<void> = Promise.resolve();
  private getAbort?: AbortController;
  private closed = false;
  private initialized = false;

  constructor(options: HttpTransportOptions) {
    this.endpoint = options.url;
    this.configuredHeaders = { ...(options.headers ?? {}) };
    this.getAccessToken = options.getAccessToken;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  setHandlers(handlers: McpTransportHandlers): void {
    this.handlers = handlers;
  }

  setProtocolVersion(protocolVersion: string): void {
    this.protocolVersion = protocolVersion;
    this.maybeOpenGetStream();
  }

  get sessionIdValue(): string | undefined {
    return this.sessionId;
  }

  async start(): Promise<void> {
    const parsed = new URL(this.endpoint);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Invalid MCP server URL: ${this.endpoint}`);
    }
  }

  send(message: unknown): void {
    if (this.closed) throw new Error("MCP HTTP transport is closed");
    this.sendChain = this.sendChain
      .then(() => this.post(message))
      .catch(() => {});
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.getAbort?.abort();
    this.getAbort = undefined;
    if (!this.sessionId) return;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      timer.unref?.();
      try {
        await this.fetchFn(this.endpoint, {
          method: "DELETE",
          headers: await this.buildHeaders(false),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Session termination is best effort.
    }
  }

  private async buildHeaders(
    json: boolean,
    crossOrigin = false,
  ): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      Accept: "application/json, text/event-stream",
    };
    if (json) headers["Content-Type"] = "application/json";
    if (!crossOrigin) {
      for (const [key, value] of Object.entries(this.configuredHeaders)) {
        headers[key] = value;
      }
      if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
      if (this.protocolVersion) {
        headers["Mcp-Protocol-Version"] = this.protocolVersion;
      }
      const token = this.getAccessToken ? await this.getAccessToken() : null;
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  private async post(message: unknown): Promise<void> {
    if (this.closed) return;
    const id = requestIdOf(message);
    const method = methodOf(message);
    const body = JSON.stringify(message);
    let url = this.endpoint;
    let currentMethod = "POST";
    let currentBody: string | undefined = body;
    let crossOrigin = false;
    try {
      for (let hop = 0; hop <= 5; hop++) {
        const headers = await this.buildHeaders(
          currentBody !== undefined,
          crossOrigin,
        );
        const response = await this.fetchFn(url, {
          method: currentMethod,
          headers,
          body: currentBody,
          redirect: "manual",
        });
        const location = response.headers.get("location");
        if (location && REDIRECT_STATUSES.has(response.status)) {
          await response.body?.cancel().catch(() => {});
          if (hop === 5) {
            this.failRequest(
              id,
              new McpHttpError(
                response.status,
                `HTTP ${response.status}: too many redirects`,
              ),
            );
            return;
          }
          let next: URL;
          try {
            next = new URL(location, url);
          } catch {
            this.failRequest(
              id,
              new McpHttpError(0, "HTTP redirect to an invalid URL"),
            );
            return;
          }
          if (
            (next.protocol !== "http:" && next.protocol !== "https:") ||
            next.username ||
            next.password
          ) {
            this.failRequest(
              id,
              new McpHttpError(
                0,
                "HTTP redirect target must be http(s) without credentials",
              ),
            );
            return;
          }
          crossOrigin = crossOrigin || next.origin !== new URL(url).origin;
          if (
            response.status === 301 ||
            response.status === 302 ||
            response.status === 303
          ) {
            currentMethod = "GET";
            currentBody = undefined;
          }
          url = next.href;
          continue;
        }
        await this.handleResponse(response, id, method);
        return;
      }
    } catch (error) {
      if (this.closed) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.failRequest(
        id,
        new McpHttpError(0, `Network error contacting MCP server: ${detail}`),
        method,
      );
    }
  }

  private async handleResponse(
    response: Response,
    id: string | number | undefined,
    method: string | undefined,
  ): Promise<void> {
    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    if (response.status >= 400) {
      const text = await response.text().catch(() => "");
      const snippet = text.trim().slice(0, 200);
      const lower = snippet.toLowerCase();
      let message: string;
      if (lower.includes("not initialized")) {
        message = `HTTP ${response.status}: server session not initialized${snippet ? `: ${snippet}` : ""}`;
      } else if (snippet) {
        message = `HTTP ${response.status}: ${snippet}`;
      } else {
        message = `HTTP ${response.status}`;
      }
      this.failRequest(id, new McpHttpError(response.status, message), method);
      return;
    }
    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel().catch(() => {});
      return;
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      const text = await response.text();
      this.dispatchSse(text);
    } else {
      const text = await response.text();
      const trimmed = text.trim();
      if (trimmed) {
        try {
          this.handlers?.onMessage(JSON.parse(trimmed));
        } catch {
          this.handlers?.onError(new Error("MCP server sent invalid JSON"));
        }
      }
    }
    if (method === "initialize" && !this.initialized && !this.closed) {
      this.initialized = true;
      this.maybeOpenGetStream();
    }
  }

  private dispatchSse(text: string): void {
    const parser = new SseEventParser((data) => this.handleSseData(data));
    parser.push(text);
    parser.end();
  }

  private handleSseData(data: string): void {
    const trimmed = data.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    try {
      this.handlers?.onMessage(JSON.parse(trimmed));
    } catch {
      this.handlers?.onError(new Error("MCP server sent invalid SSE data"));
    }
  }

  private failRequest(
    id: string | number | undefined,
    error: McpHttpError,
    method?: string,
  ): void {
    if (id === undefined) {
      // A failed notification has no caller to reject; surface auth and
      // network failures so the manager can react, ignore the rest quietly
      // through the transport error channel only for real faults.
      if (error.status === 401 || error.status === 403 || error.status === 0) {
        this.handlers?.onError(error);
      }
      return;
    }
    void method;
    this.handlers?.onMessage({
      jsonrpc: "2.0",
      id,
      error: { code: error.status || -32000, message: error.message },
    });
  }

  private maybeOpenGetStream(): void {
    if (this.initialized && this.protocolVersion && !this.closed) {
      this.openGetStream();
    }
  }

  private openGetStream(): void {
    if (this.closed || this.getAbort) return;
    const controller = new AbortController();
    this.getAbort = controller;
    void (async () => {
      try {
        const headers = await this.buildHeaders(false);
        headers.Accept = "text/event-stream";
        const response = await this.fetchFn(this.endpoint, {
          method: "GET",
          headers,
          signal: controller.signal,
          redirect: "manual",
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => {});
          return;
        }
        const session = response.headers.get("mcp-session-id");
        if (session) this.sessionId = session;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const parser = new SseEventParser((data) => this.handleSseData(data));
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parser.push(decoder.decode(value, { stream: true }));
        }
        parser.push(decoder.decode());
        parser.end();
      } catch {
        // The GET stream is optional; servers that refuse it keep working
        // over POST responses.
      } finally {
        if (this.getAbort === controller) this.getAbort = undefined;
      }
    })();
  }
}
