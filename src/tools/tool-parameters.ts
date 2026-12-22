import { TOOL_HASH_PARAM } from "../extensions/tool-adapter.js";
import type { Tool } from "./types.js";

export interface ToolParameterEntry {
  name: string;
  description?: string;
}

export const PROVIDER_PARAMETER_NAME = /^[A-Za-z0-9_.-]+$/;

export function toolParameterEntries(tool: Tool): ToolParameterEntry[] {
  const parameters = tool.definition.parameters;
  if (
    !parameters ||
    typeof parameters !== "object" ||
    Array.isArray(parameters)
  ) {
    return [];
  }
  const properties = (parameters as { properties?: unknown }).properties;
  if (
    !properties ||
    typeof properties !== "object" ||
    Array.isArray(properties)
  ) {
    return [];
  }
  const entries: ToolParameterEntry[] = [];
  for (const [name, schema] of Object.entries(
    properties as Record<string, unknown>,
  )) {
    if (name === TOOL_HASH_PARAM) continue;
    const description =
      schema &&
      typeof schema === "object" &&
      !Array.isArray(schema) &&
      typeof (schema as { description?: unknown }).description === "string"
        ? (schema as { description: string }).description
        : undefined;
    entries.push(description === undefined ? { name } : { name, description });
  }
  return entries;
}

export function firstInvalidParameterName(
  entries: readonly ToolParameterEntry[],
): string | undefined {
  return entries.find((entry) => !PROVIDER_PARAMETER_NAME.test(entry.name))
    ?.name;
}
