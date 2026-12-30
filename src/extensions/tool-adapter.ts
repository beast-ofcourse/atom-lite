import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Tool, ToolResult } from "../tools/types.js";
import type { ToolCall, ToolContext } from "../tools/types.js";
import type { ExtensionTool, ExtensionContext } from "./types.js";
import {
  applyToolMiddleware,
  collectToolMiddleware,
  type ToolMiddlewareHandler,
  type ToolMiddlewareRegistration,
} from "./tool-middleware.js";

interface SchemaProperty {
  type?: string | string[];
  items?: SchemaProperty;
  properties?: Record<string, SchemaProperty>;
  required?: string[];
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  pattern?: string;
  additionalProperties?: boolean | SchemaProperty;
  [key: string]: unknown;
}

type CoercedValue =
  | string
  | number
  | boolean
  | null
  | CoercedValue[]
  | { [key: string]: CoercedValue };

export function coerceToolArguments(
  schema: Record<string, unknown> | undefined,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...(input ?? {}) };
  const properties = (schema?.properties ?? {}) as Record<
    string,
    SchemaProperty
  >;
  for (const [key, prop] of Object.entries(properties)) {
    if (!Object.hasOwn(result, key) || result[key] === undefined) continue;
    const type = prop?.type;
    if (result[key] === null) {
      // A null is a value the model deliberately sent. Keep it even for
      // non-required properties; coercion below is a no-op for null.
      continue;
    }
    if (type === "number" || type === "integer") {
      if (typeof result[key] === "string") {
        const n = Number(result[key]);
        if (!Number.isNaN(n)) result[key] = n;
      } else if (typeof result[key] === "boolean") {
        result[key] = result[key] ? 1 : 0;
      }
    } else if (type === "boolean") {
      if (typeof result[key] === "string") {
        if (result[key] === "true") result[key] = true;
        if (result[key] === "false") result[key] = false;
      } else if (typeof result[key] === "number") {
        result[key] = result[key] !== 0;
      }
    } else if (type === "string") {
      if (result[key] !== null && typeof result[key] !== "string") {
        result[key] = String(result[key]);
      }
    } else if (type === "array") {
      if (!Array.isArray(result[key]) && result[key] !== null) {
        result[key] = [result[key]];
      }
      if (Array.isArray(result[key]) && prop?.items) {
        result[key] = (result[key] as unknown[]).map((item) =>
          typeof prop.items === "object" && prop.items?.type
            ? coerceScalar(prop.items, item)
            : item,
        );
      }
    } else if (type === "object" && prop?.properties) {
      if (result[key] && typeof result[key] === "object") {
        result[key] = coerceToolArguments(
          prop,
          result[key] as Record<string, unknown>,
        );
      }
    }
  }
  return result;
}

function coerceScalar(prop: SchemaProperty, value: unknown): CoercedValue {
  if (value === null) return null;
  const type = prop?.type;
  if (type === "number" || type === "integer") {
    if (typeof value === "string") {
      const n = Number(value);
      if (!Number.isNaN(n)) return n;
    }
    return value as CoercedValue;
  }
  if (type === "boolean" && typeof value === "string") {
    if (value === "true") return true;
    if (value === "false") return false;
    return value as CoercedValue;
  }
  if (type === "string" && value !== null && typeof value !== "string") {
    return String(value);
  }
  return value as CoercedValue;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "array":
      return Array.isArray(value);
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "null":
      return value === null;
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "object":
      return (
        typeof value === "object" && value !== null && !Array.isArray(value)
      );
    case "string":
      return typeof value === "string";
    default:
      return true;
  }
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function matchesPattern(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    // A malformed pattern is a schema bug; it must not block every call.
    return true;
  }
}

function validateValue(
  schema: SchemaProperty | undefined,
  value: unknown,
  path: string,
  errors: string[],
): void {
  if (!schema || typeof schema !== "object") return;
  const types =
    schema.type === undefined
      ? []
      : Array.isArray(schema.type)
        ? schema.type
        : [schema.type];
  if (types.length > 0 && !types.some((type) => matchesType(value, type))) {
    errors.push(
      `${path}: expected ${types.join(" or ")}, got ${describeValue(value)}`,
    );
    return;
  }
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((option) => isDeepStrictEqual(option, value))
  ) {
    errors.push(
      `${path}: expected one of ${schema.enum.map((option) => JSON.stringify(option)).join(", ")}`,
    );
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: must be <= ${schema.maximum}`);
    }
  }
  if (typeof value === "string" && typeof schema.pattern === "string") {
    if (!matchesPattern(schema.pattern, value)) {
      errors.push(`${path}: must match ${schema.pattern}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.items && typeof schema.items === "object") {
      value.forEach((item, index) =>
        validateValue(schema.items, item, `${path}[${index}]`, errors),
      );
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(record, key) || record[key] === undefined) {
        errors.push(`${path}.${key}: required`);
      }
    }
    for (const [key, property] of Object.entries(properties)) {
      if (!Object.hasOwn(record, key) || record[key] === undefined) continue;
      validateValue(property, record[key], `${path}.${key}`, errors);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!Object.hasOwn(properties, key)) {
          errors.push(`${path}.${key}: unexpected property`);
        }
      }
    } else if (
      schema.additionalProperties &&
      typeof schema.additionalProperties === "object"
    ) {
      const additional = schema.additionalProperties;
      for (const key of Object.keys(record)) {
        if (!Object.hasOwn(properties, key)) {
          validateValue(additional, record[key], `${path}.${key}`, errors);
        }
      }
    }
  }
}

function validateToolArguments(
  schema: Record<string, unknown> | undefined,
  args: Record<string, unknown>,
): string[] {
  const errors: string[] = [];
  validateValue(
    schema as SchemaProperty | undefined,
    args,
    "arguments",
    errors,
  );
  return errors;
}

/** Reserved schema property that carries the definition hash to the model. */
export const TOOL_HASH_PARAM = "__atomToolHash";

function definitionHash(tool: ExtensionTool): string {
  const material = JSON.stringify({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters ?? {},
    exposure: tool.exposure ?? "direct",
  });
  return createHash("sha256").update(material).digest("hex").slice(0, 12);
}

export function extensionToolToAgentTool(
  extensionTool: ExtensionTool,
  extensionContext: ExtensionContext,
  extensionId?: string,
): Tool {
  const hash = definitionHash(extensionTool);
  const attribution = extensionId ? `[extension:${extensionId}] ` : "";
  const declaresParameters = extensionTool.parameters !== undefined;
  const original = (extensionTool.parameters ?? {}) as Record<string, unknown>;
  const originalProperties =
    original.properties && typeof original.properties === "object"
      ? (original.properties as Record<string, unknown>)
      : {};
  const originalRequired = Array.isArray(original.required)
    ? (original.required as string[])
    : [];
  // The model receives a hash it must echo back on direct calls. Code Mode
  // scripts never see it, and a tool without a parameter schema has no argument
  // contract to guard, so the token is advertised only where it is enforced.
  const parameters: Record<string, unknown> = declaresParameters
    ? {
        ...original,
        properties: {
          ...originalProperties,
          [TOOL_HASH_PARAM]: {
            type: "string",
            enum: [hash],
            description:
              "Definition version token. Echo the value from the tool definition.",
          },
        },
        required: [...originalRequired, TOOL_HASH_PARAM],
      }
    : original;
  const tool: Tool = {
    definition: {
      name: extensionTool.name,
      description: extensionTool.description,
      parameters,
    },
    annotations: extensionTool.annotations,
    exposure: extensionTool.exposure,
    execute: async (
      call: ToolCall,
      toolCtx: ToolContext,
    ): Promise<ToolResult> => {
      const coerced = coerceToolArguments(
        extensionTool.parameters,
        call.arguments ?? {},
      );
      const presented = (coerced as Record<string, unknown>)[TOOL_HASH_PARAM];
      delete coerced[TOOL_HASH_PARAM];
      call.arguments = coerced;
      if (presented !== undefined && presented !== hash) {
        return {
          toolCallId: call.id,
          name: call.name,
          content: `${attribution}Tool "${call.name}" definition changed since this call was made (expected ${hash}, got ${String(presented)}). Retry with the current definition.`,
          isError: true,
        };
      }
      // Code Mode scripts receive the schema without the token, so an inner
      // call cannot present it; only direct calls must.
      if (
        presented === undefined &&
        declaresParameters &&
        toolCtx.codeModeImages === undefined
      ) {
        return {
          toolCallId: call.id,
          name: call.name,
          content: `${attribution}Tool "${call.name}" is missing its definition token (${TOOL_HASH_PARAM}). Retry with the current definition.`,
          isError: true,
        };
      }
      const argumentErrors = validateToolArguments(
        extensionTool.parameters,
        coerced,
      );
      if (argumentErrors.length > 0) {
        return {
          toolCallId: call.id,
          name: call.name,
          content: `${attribution}Invalid arguments for tool "${call.name}": ${argumentErrors.join("; ")}.`,
          isError: true,
        };
      }
      const signal = toolCtx.signal;
      const onUpdate = (partial: unknown) => {
        toolCtx.onToolOutput?.(call, "stdout", JSON.stringify(partial));
      };
      const ctx = { ...extensionContext };
      let raw: any;
      try {
        // One uniform signature. Function.length is not a reliable arity:
        // default parameters reduce it, and an explicit declaration is not
        // required of extension authors.
        raw = await extensionTool.execute(
          call.id,
          coerced,
          signal,
          onUpdate,
          ctx,
        );
      } catch (error) {
        return {
          toolCallId: call.id,
          name: call.name,
          content: `${attribution}COMMAND_FAILED: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }

      const content = Array.isArray(raw?.content)
        ? raw.content
            .map((part: any) =>
              part?.type === "text" ? String(part.text ?? "") : "",
            )
            .join("")
        : typeof raw === "string"
          ? raw
          : raw === undefined
            ? ""
            : JSON.stringify(raw);

      return {
        toolCallId: call.id,
        name: call.name,
        content,
        isError: raw?.isError === true,
        details: raw?.details,
        structuredContent: raw?.structuredContent,
        usage: raw?.usage,
        diff: raw?.diff,
      };
    },
  };
  return tool;
}

export interface ToolSourceLoader {
  list: () => Array<{
    status: string;
    id?: string;
    registries: {
      tools: Map<string, ExtensionTool>;
      activeTools?: Set<string> | null;
      toolMiddleware?: ToolMiddlewareRegistration[];
    };
    context?: ExtensionContext;
  }>;
}

/**
 * Claim the unique model-visible name for an extension tool. Shared by tool
 * collection and the tool inventory so displayed names always match offered
 * names.
 */
export function claimExtensionToolName(
  base: string,
  extensionId: string,
  claimed: Set<string>,
): string {
  let name = base;
  if (claimed.has(name)) {
    name = `${extensionId}_${base}`;
    let suffix = 2;
    while (claimed.has(name)) name = `${extensionId}_${base}_${suffix++}`;
  }
  claimed.add(name);
  return name;
}

/**
 * Collect model-visible extension tools. Hidden tools are excluded here but
 * stay in their extension's registry, so commands and other tools can still
 * call them. Names are made unique before the list reaches AgentRuntime, whose
 * tool map would otherwise silently let the last tool win.
 */
export function collectExtensionTools(
  loader: ToolSourceLoader,
  reservedNames: Iterable<string> = [],
): Tool[] {
  const out: Tool[] = [];
  const claimedNames = new Set<string>();
  const middleware = collectToolMiddleware(loader);
  for (const name of reservedNames) claimedNames.add(name);
  for (const loaded of loader.list()) {
    // Only successfully activated extensions contribute tools to the model.
    if (loaded.status !== "loaded") continue;
    const id = loaded.id ?? "extension";
    const ctx = loaded.context ?? {
      workspace: process.cwd(),
      trusted: true,
      hasUI: false,
      ui: null as any,
      log: () => {},
    };
    const active = loaded.registries.activeTools;
    for (const tool of loaded.registries.tools.values()) {
      // setActiveTools narrows the model-visible set; registration still keeps
      // the tool available to commands and other tools.
      if (active && !active.has(tool.name)) continue;
      // Only `hidden` is withheld from the model. `codemode` and `deferred`
      // are tolerated as model-visible tools with their annotations intact;
      // callers that cannot render those modes still receive a usable schema.
      if ((tool.exposure ?? "direct") === "hidden") continue;
      const base = tool.name;
      const name = claimExtensionToolName(base, id, claimedNames);
      if (name !== base) {
        // The author must learn that their tool was renamed, not discover it
        // from a missing tool call later.
        ctx.log?.(
          `tool "${base}" renamed to "${name}" because its name is already in use`,
        );
      }
      // Wrap by the name the author registered, before any collision rename.
      // Hidden tools were filtered above, so a wrapper can never make one
      // model-visible.
      const wrapped = applyToolMiddleware(
        extensionToolToAgentTool({ ...tool, name }, ctx, loaded.id ?? id),
        middleware.get(tool.name),
      );
      out.push(wrapped);
    }
  }
  return out;
}

export interface ToolResolutionOptions {
  builtInTools?: Tool[];
  mcpTools?: Tool[];
  loader?: ToolSourceLoader | null;
  /** False for --no-tools: no tool definitions reach the model at all. */
  useTools?: boolean;
  /** --tools allowlist; empty or absent allows every resolved tool. */
  allowlist?: ReadonlySet<string>;
  /** Tool names the user disabled through /tools. */
  disabledTools?: ReadonlySet<string>;
  /** Runtime availability gate (for example interactive-only tools without a client). */
  isToolAvailable?: (name: string) => boolean;
}

/**
 * Resolve the complete model-visible tool set from current state. Call this at
 * every refresh point (turn start, MCP change, reload, trust approval) so a
 * runtime tool mutation or reload is reflected on the next turn. No caller
 * keeps a cached snapshot.
 */
export function resolveModelTools(options: ToolResolutionOptions): Tool[] {
  if (options.useTools === false) return [];
  const reservedNames = [
    ...(options.builtInTools ?? []),
    ...(options.mcpTools ?? []),
  ].map((tool) => tool.definition.name);
  const middleware = options.loader
    ? collectToolMiddleware(options.loader)
    : new Map<string, ToolMiddlewareHandler[]>();
  const hostTools = [
    ...(options.builtInTools ?? []),
    ...(options.mcpTools ?? []),
  ].map((tool) =>
    applyToolMiddleware(tool, middleware.get(tool.definition.name)),
  );
  const extensionTools = options.loader
    ? collectExtensionTools(options.loader, reservedNames)
    : [];
  const resolved = [
    ...hostTools.slice(0, options.builtInTools?.length ?? 0),
    ...extensionTools,
    ...hostTools.slice(options.builtInTools?.length ?? 0),
  ];
  const allowlist = options.allowlist;
  const allowlisted =
    allowlist && allowlist.size > 0
      ? resolved.filter((tool) => allowlist.has(tool.definition.name))
      : resolved;
  const disabledTools = options.disabledTools;
  const enabled =
    !disabledTools || disabledTools.size === 0
      ? allowlisted
      : allowlisted.filter((tool) => !disabledTools.has(tool.definition.name));
  const available = options.isToolAvailable;
  return available
    ? enabled.filter((tool) => available(tool.definition.name))
    : enabled;
}
