import type { McpExposure, McpServerConfig } from "../config/schema.js";

export type { McpExposure, McpServerConfig };

export type JsonRpcId = number | string;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcMessage =
  JsonRpcRequest | JsonRpcNotification | JsonRpcSuccess | JsonRpcFailure;

export interface McpTransportCloseInfo {
  code?: number | null;
  signal?: string | null;
}

export interface McpTransportHandlers {
  onMessage(message: unknown): void;
  onError(error: Error): void;
  onClose(info: McpTransportCloseInfo): void;
}

/** A bidirectional JSON-RPC carrier. Tests inject a fake; production uses stdio. */
export interface McpTransport {
  start(): Promise<void>;
  send(message: unknown): void;
  close(): void | Promise<void>;
  setHandlers(handlers: McpTransportHandlers): void;
  /** Optional diagnostic text (stderr) for connection failures. */
  stderrText?(): string;
  /** Notify transports that should send the negotiated protocol version. */
  setProtocolVersion?(protocolVersion: string): void;
}

export type McpTransportFactory = (
  serverName: string,
  config: McpServerConfig,
) => McpTransport;

export interface McpRemoteTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpRemoteResource {
  name?: string;
  uri?: string;
  uriTemplate?: string;
  description?: string;
  mimeType?: string;
}

export interface McpRemotePromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpRemotePrompt {
  name: string;
  description?: string;
  arguments?: McpRemotePromptArgument[];
}

/** A discovered tool after namespacing and policy decoration. */
export interface McpToolState {
  server: string;
  remoteName: string;
  /** Namespaced model-facing name: `mcp__<server>__<tool>`. */
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  requiresApproval: boolean;
  callTimeoutMs: number;
  exposure: McpExposure;
  serverDescription?: string;
  /** Full `initialize.instructions` text, when the server sent any. */
  instructions?: string;
}

export interface McpResourceState {
  server: string;
  name?: string;
  uri?: string;
  uriTemplate?: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptArgumentState {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpPromptState {
  server: string;
  remoteName: string;
  /** Slash-command name: `<sanitized server>:<sanitized prompt>`. */
  commandName: string;
  description?: string;
  arguments: McpPromptArgumentState[];
}

export type McpServerState =
  | "disabled"
  | "idle"
  | "connecting"
  | "needs_auth"
  | "ready"
  | "failed"
  | "closed";

export interface McpServerStatus {
  name: string;
  state: McpServerState;
  enabled: boolean;
  requiresApproval: boolean;
  toolCount: number;
  tools: string[];
  lastError?: string;
  transport?: string;
  protocolVersion?: string;
}

export type McpEvent =
  | {
      type: "mcp_server_connected";
      server: string;
      toolCount: number;
    }
  | {
      type: "mcp_server_failed";
      server: string;
      error: string;
    }
  | {
      type: "mcp_tools_changed";
      server: string;
      toolCount: number;
    }
  | {
      type: "mcp_server_needs_auth";
      server: string;
      error: string;
    }
  | {
      type: "mcp_resources_changed";
      server: string;
      resourceCount: number;
    }
  | {
      type: "mcp_prompts_changed";
      server: string;
      promptCount: number;
    };

export interface McpCallResult {
  content?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}
