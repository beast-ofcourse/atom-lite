import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  Tool,
  ToolContext,
  ToolExposure,
  ToolResult,
} from "../tools/types.js";
import type { ImagePart, ToolCall } from "../types.js";
import { checkApproval } from "../runtime/approvals.js";
import type { McpManager } from "./manager.js";
import type { McpToolState } from "./types.js";

export const MCP_APPROVAL_REQUIRED = "MCP_APPROVAL_REQUIRED";
export const MCP_CALL_FAILED = "MCP_CALL_FAILED";
export const MCP_APPROVAL_PREFIX = "mcp";

const MIME_EXTENSIONS: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/flac": "flac",
  "audio/aac": "aac",
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/octet-stream": "bin",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
};

export interface NormalizedMcpResult {
  content: string;
  images?: ImagePart[];
  structuredContent?: unknown;
  isError?: boolean;
}

function extensionForMime(mimeType: string): string {
  return MIME_EXTENSIONS[mimeType.toLowerCase()] ?? "bin";
}

function saveBinary(data: string, mimeType: string, label: string): string {
  const dir = join(tmpdir(), "atom-lite-mcp");
  mkdirSync(dir, { recursive: true });
  const safeLabel =
    label.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 48) || "mcp";
  const path = join(
    dir,
    `${safeLabel}-${randomUUID()}.${extensionForMime(mimeType)}`,
  );
  const bytes = Buffer.from(data, "base64");
  writeFileSync(path, bytes);
  return path;
}

function isTextMime(mimeType: string): boolean {
  const mime = mimeType.toLowerCase();
  return (
    mime.startsWith("text/") ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml") ||
    mime === "application/json" ||
    mime === "application/xml"
  );
}

function isValidBase64(data: string): boolean {
  if (!data) return false;
  try {
    return (
      Buffer.from(data, "base64").toString("base64").replace(/=+$/, "") ===
      data.replace(/=+$/, "").replace(/\s/g, "")
    );
  } catch {
    return false;
  }
}

function truncateText(content: string, maxBytes: number | undefined): string {
  if (!maxBytes || maxBytes <= 0) return content;
  const buf = Buffer.from(content, "utf8");
  if (buf.byteLength <= maxBytes) return content;
  const notice = `\n[truncated; MCP output limit ${maxBytes} bytes]`;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(notice, "utf8"));
  let end = budget;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return `${buf.subarray(0, end).toString("utf8")}${notice}`;
}

/**
 * Map an MCP result into Atom-lite's tool result shape: text in order, images
 * as image parts, binary payloads saved to files, and structured content
 * preserved for Code Mode.
 */
export function normalizeMcpResult(
  result: unknown,
  options: { server: string; tool: string; maxToolOutputBytes?: number } = {
    server: "mcp",
    tool: "tool",
  },
): NormalizedMcpResult {
  if (result == null) return { content: "" };
  if (typeof result !== "object") return { content: String(result) };
  const record = result as Record<string, unknown>;
  const images: ImagePart[] = [];
  const parts: string[] = [];

  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (!part || typeof part !== "object") {
        parts.push(String(part));
        continue;
      }
      const typed = part as Record<string, unknown>;
      if (typed.type === "text" && typeof typed.text === "string") {
        parts.push(typed.text);
      } else if (typed.type === "image") {
        const mimeType =
          typeof typed.mimeType === "string" ? typed.mimeType : "image/png";
        const data = typeof typed.data === "string" ? typed.data : "";
        if (
          mimeType.toLowerCase().startsWith("image/") &&
          isValidBase64(data)
        ) {
          images.push({ data, mime: mimeType.toLowerCase() });
        } else {
          parts.push(`[${mimeType} image unavailable]`);
        }
      } else if (typed.type === "audio") {
        const mimeType =
          typeof typed.mimeType === "string" ? typed.mimeType : "audio/mpeg";
        const data = typeof typed.data === "string" ? typed.data : "";
        if (data) {
          const path = saveBinary(
            data,
            mimeType,
            `${options.server}-${options.tool}`,
          );
          const bytes = Buffer.byteLength(data, "base64");
          parts.push(`[${mimeType} saved to ${path} (${bytes} bytes)]`);
        } else {
          parts.push(`[${mimeType} audio unavailable]`);
        }
      } else if (typed.type === "resource") {
        const resource = typed.resource;
        if (resource && typeof resource === "object") {
          const r = resource as Record<string, unknown>;
          const mimeType =
            typeof r.mimeType === "string"
              ? r.mimeType
              : "application/octet-stream";
          if (typeof r.text === "string") {
            parts.push(r.text);
          } else if (typeof r.blob === "string" && r.blob) {
            if (isTextMime(mimeType)) {
              parts.push(Buffer.from(r.blob, "base64").toString("utf8"));
            } else {
              const path = saveBinary(
                r.blob,
                mimeType,
                `${options.server}-${options.tool}`,
              );
              const bytes = Buffer.byteLength(r.blob, "base64");
              const uri = typeof r.uri === "string" ? ` ${r.uri}` : "";
              parts.push(
                `[${mimeType} saved to ${path} (${bytes} bytes)${uri}]`,
              );
            }
          } else if (typeof r.uri === "string") {
            parts.push(`[resource ${r.uri}]`);
          } else {
            parts.push("[resource]");
          }
        } else {
          parts.push("[resource]");
        }
      } else if (typed.type === "resource_link") {
        parts.push(
          typeof typed.uri === "string"
            ? `[resource_link ${typed.uri}]`
            : "[resource_link]",
        );
      } else if (typeof typed.type === "string") {
        const mimeType =
          typeof typed.mimeType === "string" ? typed.mimeType : typed.type;
        const data =
          typeof typed.data === "string"
            ? typed.data
            : typeof typed.blob === "string"
              ? typed.blob
              : undefined;
        if (data) {
          const path = saveBinary(
            data,
            mimeType,
            `${options.server}-${options.tool}`,
          );
          const bytes = Buffer.byteLength(data, "base64");
          parts.push(`[${mimeType} saved to ${path} (${bytes} bytes)]`);
        } else {
          parts.push(`[${typed.type}]`);
        }
      } else {
        parts.push(`[${JSON.stringify(typed).slice(0, 120)}]`);
      }
    }
  } else if (Array.isArray(record.contents)) {
    // A resources/read result: normalize each content entry like a resource part.
    return normalizeMcpResult(
      {
        content: (record.contents as unknown[]).map((entry) => ({
          type: "resource",
          resource: entry,
        })),
      },
      options,
    );
  } else if (typeof record.result === "string") {
    parts.push(record.result);
  } else if (Object.keys(record).length > 0) {
    try {
      parts.push(JSON.stringify(record));
    } catch {
      parts.push(String(record));
    }
  }

  const content = truncateText(
    parts.join("\n").trim(),
    options.maxToolOutputBytes,
  );
  return {
    content,
    ...(images.length > 0 ? { images } : {}),
    ...(record.structuredContent !== undefined
      ? { structuredContent: record.structuredContent }
      : {}),
    isError: Boolean(record.isError),
  };
}

/**
 * Wrap one discovered MCP tool as an Atom-lite `Tool`. The execution path is
 * the same as built-ins: it receives the normal context, honours approval
 * policy, and returns the normal result shape.
 */
export class McpTool implements Tool {
  readonly definition: Tool["definition"];
  readonly annotations?: Record<string, unknown>;
  readonly exposure: ToolExposure;
  readonly mcpServer: NonNullable<Tool["mcpServer"]>;

  constructor(
    private readonly manager: McpManager,
    private readonly tool: McpToolState,
  ) {
    this.definition = {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    };
    this.annotations = tool.annotations;
    this.exposure = tool.exposure;
    this.mcpServer = {
      name: tool.server,
      ...(tool.serverDescription !== undefined
        ? { description: tool.serverDescription }
        : {}),
      ...(tool.instructions !== undefined
        ? { instructions: tool.instructions }
        : {}),
    };
  }

  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const args = (call.arguments ?? {}) as Record<string, unknown>;
    const current = this.manager
      .tools()
      .find(
        (t) =>
          t.server === this.tool.server &&
          t.remoteName === this.tool.remoteName,
      );
    const requiresApproval =
      current?.requiresApproval ?? this.tool.requiresApproval;
    const callTimeoutMs = current?.callTimeoutMs ?? this.tool.callTimeoutMs;

    if (requiresApproval) {
      const approvals = ctx.approvals;
      const request = {
        command: `${MCP_APPROVAL_PREFIX} ${this.tool.server}/${this.tool.remoteName} ${JSON.stringify(args)}`,
        cwd: ctx.workspace,
        timeoutMs: callTimeoutMs,
        sandboxed: true,
      };
      if (!approvals) {
        return {
          toolCallId: call.id,
          name: this.tool.name,
          content: `${MCP_APPROVAL_REQUIRED}: approvals unavailable`,
          isError: true,
        };
      }
      const decision = await checkApproval(approvals, request);
      if (!decision.allowed) {
        return {
          toolCallId: call.id,
          name: this.tool.name,
          content: `${MCP_APPROVAL_REQUIRED}: ${this.tool.server}/${this.tool.remoteName}`,
          isError: true,
        };
      }
    }

    try {
      const result = await this.manager.callTool(
        this.tool.server,
        this.tool.remoteName,
        args,
        {
          signal: ctx.signal,
          questions: ctx.questions,
          workspace: ctx.workspace,
        },
      );
      const normalized = normalizeMcpResult(result, {
        server: this.tool.server,
        tool: this.tool.remoteName,
        maxToolOutputBytes: ctx.maxToolOutputBytes,
      });
      const failed = Boolean(result?.isError);
      return {
        toolCallId: call.id,
        name: this.tool.name,
        content: failed
          ? `${MCP_CALL_FAILED}: ${this.tool.server}/${this.tool.remoteName}: ${normalized.content}`
          : normalized.content,
        ...(normalized.images ? { images: normalized.images } : {}),
        ...(normalized.structuredContent !== undefined
          ? { structuredContent: normalized.structuredContent }
          : {}),
        isError: failed,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === "USER_CANCELLED") {
        return {
          toolCallId: call.id,
          name: this.tool.name,
          content: "USER_CANCELLED",
          isError: true,
        };
      }
      return {
        toolCallId: call.id,
        name: this.tool.name,
        content: `${MCP_CALL_FAILED}: ${this.tool.server}/${this.tool.remoteName}: ${message}`,
        isError: true,
      };
    }
  }
}

export function createMcpTools(manager: McpManager): Tool[] {
  return manager.tools().map((tool) => new McpTool(manager, tool));
}

function resourceToolsDisabled(manager: McpManager): boolean {
  return !manager.status().some((status) => status.state === "ready");
}

export function createMcpResourceTools(manager: McpManager): Tool[] {
  if (resourceToolsDisabled(manager)) return [];
  const listTool: Tool = {
    definition: {
      name: "list_mcp_resources",
      description:
        "List resources and resource templates published by connected MCP servers, optionally for one server.",
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description: "MCP server name; omit for all servers",
          },
        },
        additionalProperties: false,
      },
    },
    annotations: { readOnlyHint: true },
    exposure: "codemode",
    async execute(call, ctx) {
      const args = (call.arguments ?? {}) as Record<string, unknown>;
      const server = typeof args.server === "string" ? args.server : undefined;
      try {
        const resources = await manager.listResources(server, {
          signal: ctx.signal,
          questions: ctx.questions,
          workspace: ctx.workspace,
        });
        const lines = resources.map((entry) => {
          const id = entry.uri ?? entry.uriTemplate ?? "(no uri)";
          const name = entry.name ? ` ${entry.name}` : "";
          const mime = entry.mimeType ? ` (${entry.mimeType})` : "";
          const description = entry.description ? `: ${entry.description}` : "";
          return `- ${entry.server}${name} ${id}${mime}${description}`;
        });
        return {
          toolCallId: call.id,
          name: "list_mcp_resources",
          content:
            lines.length > 0 ? lines.join("\n") : "No MCP resources available.",
        };
      } catch (error) {
        return {
          toolCallId: call.id,
          name: "list_mcp_resources",
          content: `MCP_RESOURCE_FAILED: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }
    },
  };
  const readTool: Tool = {
    definition: {
      name: "read_mcp_resource",
      description: "Read one MCP resource by server name and URI.",
      parameters: {
        type: "object",
        properties: {
          server: { type: "string", description: "MCP server name" },
          uri: { type: "string", description: "Resource URI" },
        },
        required: ["server", "uri"],
        additionalProperties: false,
      },
    },
    annotations: { readOnlyHint: true },
    exposure: "codemode",
    async execute(call, ctx) {
      const args = (call.arguments ?? {}) as Record<string, unknown>;
      const server = typeof args.server === "string" ? args.server : "";
      const uri = typeof args.uri === "string" ? args.uri : "";
      try {
        const result = await manager.readResource(server, uri, {
          signal: ctx.signal,
          questions: ctx.questions,
          workspace: ctx.workspace,
        });
        const normalized = normalizeMcpResult(result, {
          server,
          tool: "resource",
          maxToolOutputBytes: ctx.maxToolOutputBytes,
        });
        return {
          toolCallId: call.id,
          name: "read_mcp_resource",
          content: normalized.content,
          ...(normalized.images ? { images: normalized.images } : {}),
          ...(normalized.structuredContent !== undefined
            ? { structuredContent: normalized.structuredContent }
            : {}),
          isError: normalized.isError,
        };
      } catch (error) {
        return {
          toolCallId: call.id,
          name: "read_mcp_resource",
          content: `MCP_RESOURCE_FAILED: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }
    },
  };
  return [listTool, readTool];
}

/** Map an MCP tool result into the single string Atom-lite tools use. */
export function summariseMcpResult(result: unknown): string {
  if (result == null) return "";
  if (typeof result !== "object") return String(result);
  const record = result as Record<string, unknown>;
  if (Array.isArray(record.content)) {
    const parts = record.content.map((part) => {
      if (!part || typeof part !== "object") return String(part);
      const typed = part as Record<string, unknown>;
      if (typed.type === "text" && typeof typed.text === "string") {
        return typed.text;
      }
      if (typed.type === "image") {
        const mime =
          typeof typed.mimeType === "string" ? typed.mimeType : "image";
        const bytes = byteLengthOf(typed.data);
        return `[${mime} ${bytes} bytes]`;
      }
      if (typed.type === "audio") {
        const mime =
          typeof typed.mimeType === "string" ? typed.mimeType : "audio";
        const bytes = byteLengthOf(typed.data);
        return `[${mime} ${bytes} bytes]`;
      }
      if (typed.type === "resource") {
        const resource = typed.resource;
        if (resource && typeof resource === "object") {
          const r = resource as Record<string, unknown>;
          const mime = typeof r.mimeType === "string" ? r.mimeType : "resource";
          const bytes = byteLengthOf(r.blob);
          return `[${mime} ${bytes} bytes]`;
        }
        return "[resource]";
      }
      if (typed.type === "resource_link") {
        return typeof typed.uri === "string"
          ? `[resource_link ${typed.uri}]`
          : "[resource_link]";
      }
      if (typeof typed.type === "string") {
        const mime =
          typeof typed.mimeType === "string" ? typed.mimeType : typed.type;
        const bytes = byteLengthOf(typed.data ?? typed.blob);
        if (bytes > 0) return `[${mime} ${bytes} bytes]`;
        return `[${typed.type}]`;
      }
      return `[${JSON.stringify(typed).slice(0, 120)}]`;
    });
    return parts.join("\n").trim();
  }
  if (typeof record.result === "string") return record.result;
  try {
    return JSON.stringify(record);
  } catch {
    return String(record);
  }
}

function byteLengthOf(value: unknown): number {
  if (typeof value === "string") {
    try {
      return Buffer.byteLength(value, "base64");
    } catch {
      return Buffer.byteLength(value, "utf8");
    }
  }
  if (value instanceof Uint8Array) return value.byteLength;
  return 0;
}
