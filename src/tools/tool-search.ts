import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";

export const TOOL_SEARCH_NAME = "tool_search";
export const DEFAULT_TOOL_SEARCH_LIMIT = 8;

export const TOOL_SEARCH_DESCRIPTION =
  "Search deferred and Code Mode tools with BM25 over their names, descriptions, parameters, and namespaces. Matching tools are loaded for the next call and become directly callable on your next call.";

const INVALID_QUERY = "TOOL_ARGUMENT_INVALID: query must not be empty";
const INVALID_LIMIT = "TOOL_ARGUMENT_INVALID: limit must be a positive integer";
const UNAVAILABLE = "COMMAND_FAILED: tool_search is unavailable";

function failure(call: ToolCall, content: string): ToolResult {
  return {
    toolCallId: call.id,
    name: TOOL_SEARCH_NAME,
    content,
    isError: true,
  };
}

function firstLine(description: string | undefined): string {
  if (typeof description !== "string") return "";
  return (description.split(/\r?\n/, 1)[0] ?? "").trim();
}

export const toolSearchTool: Tool = {
  exposure: "model-only",
  annotations: { readOnlyHint: true },
  definition: {
    name: TOOL_SEARCH_NAME,
    description: TOOL_SEARCH_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "What to search for: a tool name, capability, or keywords.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description: `Maximum number of tools to load (default ${DEFAULT_TOOL_SEARCH_LIMIT}).`,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const args = (call.arguments ?? {}) as Record<string, unknown>;
    if (typeof args.query !== "string" || args.query.trim() === "") {
      return failure(call, INVALID_QUERY);
    }
    const limit = args.limit;
    if (
      limit !== undefined &&
      (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0)
    ) {
      return failure(call, INVALID_LIMIT);
    }
    if (!ctx.toolSearch) {
      return failure(call, UNAVAILABLE);
    }
    const outcome = await ctx.toolSearch(
      args.query.trim(),
      (limit as number | undefined) ?? DEFAULT_TOOL_SEARCH_LIMIT,
    );
    const { loaded, skipped } = outcome;
    if (loaded.length === 0 && skipped.length === 0) {
      return {
        toolCallId: call.id,
        name: TOOL_SEARCH_NAME,
        content: "No matching tools found.",
        details: { loaded: [] },
      };
    }
    const lines = [
      `Loaded ${loaded.length} tool(s). They are available from your next call:`,
    ];
    for (const tool of loaded) {
      lines.push(`- ${tool.name}: ${firstLine(tool.description)}`);
    }
    for (const item of skipped) {
      lines.push(
        `Warning: skipped ${item.name}: parameter "${item.parameter}" is not a valid provider parameter name.`,
      );
    }
    return {
      toolCallId: call.id,
      name: TOOL_SEARCH_NAME,
      content: lines.join("\n"),
      details: { loaded: loaded.map((tool) => tool.name) },
    };
  },
};
