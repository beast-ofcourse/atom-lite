import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { TSchema } from "typebox";
import type { AgentPersona, AgentRegistry } from "../agents/registry.js";
import { isWithinWorkspace } from "../security/paths.js";
import { errorMessage } from "./error-info.js";

// Typebox is large and only needed when a subagent declares an output schema.
const requireFromHere = createRequire(import.meta.url);

export type SubagentIsolation = "worktree" | "readonly" | "shared";

export interface SubagentCheck {
  command?: string;
  paths?: string[];
}

export interface SubagentContract {
  prompt: string;
  agent: string;
  model?: string;
  isolation?: SubagentIsolation;
  outputSchema?: Record<string, unknown>;
  checks: SubagentCheck[];
  path?: string;
  title?: string;
  description?: string;
}

export interface SubagentStartFields {
  title?: string;
  description?: string;
  path?: string;
  model?: string;
  agent?: string;
}

export class SubagentContractError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "SubagentContractError";
    this.code = code;
    this.details = details;
  }
}

const CONTRACT_KEYS = new Set([
  "prompt",
  "agent",
  "model",
  "isolation",
  "outputSchema",
  "checks",
  "path",
]);

const ISOLATIONS = new Set<SubagentIsolation>([
  "worktree",
  "readonly",
  "shared",
]);

const SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

const NUMBER_KEYWORDS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
];

const STRING_KEYWORDS = ["pattern", "format"];

const NON_NEGATIVE_INTEGER_KEYWORDS = [
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
];

const SCHEMA_ARRAY_KEYWORDS = ["anyOf", "oneOf", "allOf"];

export type SubagentModelSelection = {
  providerProfile: string;
  model: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function schemaError(path: string, message: string): never {
  throw new SubagentContractError(
    "OUTPUT_SCHEMA_INVALID",
    `${path}: ${message}`,
    { path, message },
  );
}

function validateSchemaNode(node: unknown, path: string): void {
  if (!isPlainObject(node)) {
    schemaError(path, "must be a JSON Schema object");
  }
  const schema = node as Record<string, unknown>;

  if (schema.type !== undefined) {
    if (typeof schema.type === "string") {
      if (!SCHEMA_TYPES.has(schema.type)) {
        schemaError(`${path}/type`, `unsupported type "${schema.type}"`);
      }
    } else if (Array.isArray(schema.type)) {
      if (schema.type.length === 0) {
        schemaError(`${path}/type`, "type array must not be empty");
      }
      for (const entry of schema.type) {
        if (typeof entry !== "string" || !SCHEMA_TYPES.has(entry)) {
          schemaError(
            `${path}/type`,
            `unsupported type ${JSON.stringify(entry)}`,
          );
        }
      }
    } else {
      schemaError(`${path}/type`, "must be a string or an array of strings");
    }
  }

  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) {
      schemaError(`${path}/properties`, "must be an object of schemas");
    }
    for (const [name, child] of Object.entries(schema.properties)) {
      validateSchemaNode(child, `${path}/properties/${name}`);
    }
  }

  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      !schema.required.every((entry) => typeof entry === "string")
    ) {
      schemaError(`${path}/required`, "must be an array of strings");
    }
  }

  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      schema.items.forEach((child, index) =>
        validateSchemaNode(child, `${path}/items/${index}`),
      );
    } else {
      validateSchemaNode(schema.items, `${path}/items`);
    }
  }

  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== "boolean"
  ) {
    validateSchemaNode(
      schema.additionalProperties,
      `${path}/additionalProperties`,
    );
  }

  if (schema.enum !== undefined && !Array.isArray(schema.enum)) {
    schemaError(`${path}/enum`, "must be an array");
  }

  for (const keyword of SCHEMA_ARRAY_KEYWORDS) {
    const value = schema[keyword];
    if (value === undefined) continue;
    if (!Array.isArray(value)) {
      schemaError(`${path}/${keyword}`, "must be an array of schemas");
    }
    value.forEach((child, index) =>
      validateSchemaNode(child, `${path}/${keyword}/${index}`),
    );
  }

  for (const keyword of NUMBER_KEYWORDS) {
    const value = schema[keyword];
    if (
      value !== undefined &&
      (typeof value !== "number" || !Number.isFinite(value))
    ) {
      schemaError(`${path}/${keyword}`, "must be a finite number");
    }
  }

  for (const keyword of STRING_KEYWORDS) {
    const value = schema[keyword];
    if (value !== undefined && typeof value !== "string") {
      schemaError(`${path}/${keyword}`, "must be a string");
    }
  }

  for (const keyword of NON_NEGATIVE_INTEGER_KEYWORDS) {
    const value = schema[keyword];
    if (
      value !== undefined &&
      (!Number.isInteger(value) || (value as number) < 0)
    ) {
      schemaError(`${path}/${keyword}`, "must be a non-negative integer");
    }
  }

  if (
    schema.uniqueItems !== undefined &&
    typeof schema.uniqueItems !== "boolean"
  ) {
    schemaError(`${path}/uniqueItems`, "must be a boolean");
  }
}

export function validateSubagentOutputSchema(
  schema: unknown,
): Record<string, unknown> {
  if (!isPlainObject(schema)) {
    throw new SubagentContractError(
      "OUTPUT_SCHEMA_INVALID",
      "outputSchema must be a JSON Schema object",
    );
  }
  validateSchemaNode(schema, "#");
  try {
    const { Compile } = requireFromHere(
      "typebox/compile",
    ) as typeof import("typebox/compile");
    Compile(schema as unknown as TSchema);
  } catch (error) {
    throw new SubagentContractError(
      "OUTPUT_SCHEMA_INVALID",
      `outputSchema is not a valid JSON Schema: ${errorMessage(error)}`,
    );
  }
  return schema;
}

function parseChecks(raw: unknown): SubagentCheck[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new SubagentContractError(
      "CHECKS_INVALID",
      "checks must be an array",
    );
  }
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    const label = `checks[${index}]`;
    if (!isPlainObject(entry)) {
      throw new SubagentContractError(
        "CHECKS_INVALID",
        `${label} must be an object`,
      );
    }
    for (const key of Object.keys(entry)) {
      if (key !== "command" && key !== "paths") {
        throw new SubagentContractError(
          "CHECKS_INVALID",
          `${label} has unknown field "${key}"`,
        );
      }
    }
    const check: SubagentCheck = {};
    if (entry.command !== undefined) {
      if (typeof entry.command !== "string" || entry.command.trim() === "") {
        throw new SubagentContractError(
          "CHECKS_INVALID",
          `${label}.command must be a non-empty string`,
        );
      }
      check.command = entry.command;
    }
    if (entry.paths !== undefined) {
      if (!Array.isArray(entry.paths) || entry.paths.length === 0) {
        throw new SubagentContractError(
          "CHECKS_INVALID",
          `${label}.paths must be a non-empty array of paths`,
        );
      }
      for (const path of entry.paths) {
        if (typeof path !== "string" || path.trim() === "") {
          throw new SubagentContractError(
            "CHECKS_INVALID",
            `${label}.paths entries must be non-empty strings`,
          );
        }
      }
      if (new Set(entry.paths).size !== entry.paths.length) {
        throw new SubagentContractError(
          "CHECKS_INVALID",
          `${label}.paths contains duplicates`,
        );
      }
      check.paths = [...entry.paths];
    }
    if (check.command === undefined && check.paths === undefined) {
      throw new SubagentContractError(
        "CHECKS_INVALID",
        `${label} requires at least one of command or paths`,
      );
    }
    const canonical = canonicalJson(check);
    if (seen.has(canonical)) {
      throw new SubagentContractError(
        "CHECKS_INVALID",
        `${label} duplicates an earlier check`,
      );
    }
    seen.add(canonical);
    return check;
  });
}

function normalizeFocusPath(input: unknown, workspace?: string): string {
  if (typeof input !== "string" || input.trim() === "") {
    throw new SubagentContractError(
      "CONTRACT_INVALID",
      "path must be a non-empty string",
    );
  }
  const root = resolve(workspace ?? process.cwd());
  const target = resolve(root, input);
  const rel = relative(root, target);
  if (
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    !isWithinWorkspace(root, target)
  ) {
    throw new SubagentContractError(
      "PATH_OUTSIDE_WORKSPACE",
      `path "${input}" is outside the workspace`,
      { path: input, workspace: root },
    );
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(target).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw new SubagentContractError(
      "PATH_NOT_DIRECTORY",
      `path "${input}" does not exist or is not a directory`,
      { path: input },
    );
  }
  return rel === "" ? "." : rel.split(sep).join("/");
}

export function parseSubagentContract(
  params: Record<string, unknown>,
  fields: SubagentStartFields = {},
  options: { workspace?: string } = {},
): SubagentContract {
  if (!isPlainObject(params)) {
    throw new SubagentContractError(
      "CONTRACT_INVALID",
      "params must be an object",
    );
  }
  for (const key of Object.keys(params)) {
    if (!CONTRACT_KEYS.has(key)) {
      throw new SubagentContractError(
        "CONTRACT_INVALID",
        `unknown subagent field "${key}"`,
        { field: key },
      );
    }
  }

  const prompt = params.prompt;
  if (typeof prompt !== "string" || prompt.trim() === "") {
    throw new SubagentContractError(
      "CONTRACT_INVALID",
      "prompt is required and must be a non-empty string",
    );
  }

  const contract: SubagentContract = {
    prompt: prompt.trim(),
    agent: "worker",
    checks: [],
  };

  const aliased: Record<"agent" | "model" | "path", unknown> = {
    agent: undefined,
    model: undefined,
    path: undefined,
  };
  for (const field of ["agent", "model", "path"] as const) {
    const fromParams = params[field];
    const fromFields = fields[field];
    if (
      fromParams !== undefined &&
      fromFields !== undefined &&
      fromParams !== fromFields
    ) {
      throw new SubagentContractError(
        "CONFLICTING_FIELDS",
        `conflicting values for ${field}`,
        { field, topLevel: fromFields, params: fromParams },
      );
    }
    aliased[field] = fromParams !== undefined ? fromParams : fromFields;
  }

  if (aliased.agent !== undefined) {
    if (typeof aliased.agent !== "string" || aliased.agent.trim() === "") {
      throw new SubagentContractError(
        "CONTRACT_INVALID",
        "agent must be a non-empty string",
      );
    }
    contract.agent = aliased.agent.trim();
  }

  if (aliased.model !== undefined) {
    if (typeof aliased.model !== "string" || aliased.model.trim() === "") {
      throw new SubagentContractError(
        "CONTRACT_INVALID",
        "model must be a non-empty string",
      );
    }
    contract.model = aliased.model.trim();
  }

  if (params.isolation !== undefined) {
    if (!ISOLATIONS.has(params.isolation as SubagentIsolation)) {
      throw new SubagentContractError(
        "CONTRACT_INVALID",
        'isolation must be one of "worktree", "readonly" or "shared"',
        { isolation: params.isolation },
      );
    }
    contract.isolation = params.isolation as SubagentIsolation;
  }

  if (params.outputSchema !== undefined) {
    contract.outputSchema = validateSubagentOutputSchema(params.outputSchema);
  }

  contract.checks = parseChecks(params.checks);

  if (aliased.path !== undefined) {
    contract.path = normalizeFocusPath(aliased.path, options.workspace);
  }

  if (fields.title !== undefined) {
    if (typeof fields.title !== "string") {
      throw new SubagentContractError(
        "CONTRACT_INVALID",
        "title must be a string",
      );
    }
    contract.title = fields.title;
  }

  if (fields.description !== undefined) {
    if (typeof fields.description !== "string") {
      throw new SubagentContractError(
        "CONTRACT_INVALID",
        "description must be a string",
      );
    }
    contract.description = fields.description;
  }

  return contract;
}

export function validateChecksForIsolation(
  checks: SubagentCheck[],
  isolation: SubagentIsolation,
): void {
  if (isolation === "readonly" && checks.length > 0) {
    throw new SubagentContractError(
      "CHECKS_NOT_ALLOWED_IN_READONLY",
      "checks are not allowed when isolation is readonly",
      { checks: checks.length },
    );
  }
}

export function resolveSubagentPersona(
  registry: AgentRegistry,
  name: string,
): AgentPersona {
  if (registry.untrusted().some((agent) => agent.name === name)) {
    throw new SubagentContractError(
      "AGENT_UNTRUSTED",
      `agent "${name}" is untrusted`,
      { agent: name },
    );
  }
  const persona = registry.get(name);
  if (!persona) {
    throw new SubagentContractError(
      "AGENT_NOT_FOUND",
      `agent "${name}" was not found`,
      { agent: name },
    );
  }
  if (persona.mode !== "subagent") {
    throw new SubagentContractError(
      "AGENT_NOT_SUBAGENT",
      `agent "${name}" is not a subagent persona`,
      { agent: name, mode: persona.mode },
    );
  }
  return persona;
}

export function resolveSubagentModel(input: {
  taskModel?: string;
  personaModel?: string;
  parentProfile: string;
  parentModel: string;
  modelRoles: Record<string, { provider: string; model: string }>;
  providerExists: (profile: string) => boolean;
}): SubagentModelSelection {
  const selected = input.taskModel ?? input.personaModel ?? input.parentModel;
  const role = input.modelRoles[selected];
  if (role) {
    if (!input.providerExists(role.provider)) {
      throw new SubagentContractError(
        "MODEL_UNKNOWN",
        `model role "${selected}" references unknown provider "${role.provider}"`,
        { role: selected, provider: role.provider },
      );
    }
    return { providerProfile: role.provider, model: role.model };
  }
  return { providerProfile: input.parentProfile, model: selected };
}

export function validateResultData(
  schema: Record<string, unknown>,
  data: unknown,
): Array<{ path: string; message: string }> {
  try {
    const Value = (
      requireFromHere("typebox/value") as typeof import("typebox/value")
    ).default;
    const compiled = schema as unknown as TSchema;
    if (Value.Check(compiled, data)) return [];
    return Value.Errors(compiled, data).map((error) => ({
      path: error.instancePath === "" ? "/" : error.instancePath,
      message: error.message,
    }));
  } catch (error) {
    return [{ path: "/", message: errorMessage(error) }];
  }
}
