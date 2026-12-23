const MAX_DEPTH = 6;

export const TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {
  bash: "shell",
  Bash: "shell",
};

/**
 * Resolve the disabled tool name for a call, including alias variants that
 * point at the same target (bash/Bash -> shell). Returns the disabled name.
 */
export function matchDisabledAlias(
  name: string,
  isDisabled: (name: string) => boolean,
): string | undefined {
  if (isDisabled(name)) return name;
  const target = TOOL_NAME_ALIASES[name];
  if (target === undefined) return undefined;
  for (const [key, value] of Object.entries(TOOL_NAME_ALIASES)) {
    if (key !== name && value === target && isDisabled(key)) return key;
  }
  return undefined;
}

type Schema = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typeList(schema: Schema): string[] {
  const type = schema.type;
  if (typeof type === "string") return [type];
  if (Array.isArray(type)) {
    return type.filter((entry): entry is string => typeof entry === "string");
  }
  return [];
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
      return isRecord(value);
    case "string":
      return typeof value === "string";
    default:
      return true;
  }
}

function resolveRef(ref: string, root: unknown): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    let key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    try {
      key = decodeURIComponent(key);
    } catch {}
    if (!isRecord(current) && !Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
    if (current === undefined) return undefined;
  }
  return current;
}

function withoutKeys(schema: Schema, keys: readonly string[]): Schema {
  const rest: Schema = {};
  for (const [key, entry] of Object.entries(schema)) {
    if (!keys.includes(key)) rest[key] = entry;
  }
  return rest;
}

function isDroppablePlaceholder(
  value: unknown,
  schema: Schema,
  required: boolean,
): boolean {
  if (required) return false;
  if (!(value === null || (isRecord(value) && Object.keys(value).length === 0)))
    return false;
  if (schema.nullable !== undefined && schema.nullable !== false) return false;
  if (
    "$ref" in schema ||
    "enum" in schema ||
    "const" in schema ||
    "anyOf" in schema ||
    "oneOf" in schema ||
    "allOf" in schema ||
    "not" in schema
  ) {
    return false;
  }
  const types = typeList(schema);
  if (types.length === 0) return false;
  if (types.includes("null") || types.includes("object")) return false;
  return true;
}

function patternSchemaFor(
  patternProperties: Schema,
  key: string,
): Schema | undefined {
  for (const [pattern, schema] of Object.entries(patternProperties)) {
    if (!isRecord(schema)) continue;
    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch {
      continue;
    }
    if (regex.test(key)) return schema;
  }
  return undefined;
}

function repairArray(
  value: unknown[],
  schema: Schema,
  root: unknown,
  depth: number,
): unknown {
  let prefixItems = Array.isArray(schema.prefixItems)
    ? schema.prefixItems
    : undefined;
  let itemsSchema = isRecord(schema.items) ? schema.items : undefined;
  if (!prefixItems && Array.isArray(schema.items)) prefixItems = schema.items;
  const additionalItems = isRecord(schema.additionalItems)
    ? schema.additionalItems
    : undefined;
  let changed = false;
  const out = new Array<unknown>(value.length);
  for (let i = 0; i < value.length; i++) {
    const prefix = prefixItems?.[i];
    const effective =
      prefixItems && i < prefixItems.length
        ? isRecord(prefix)
          ? prefix
          : undefined
        : (itemsSchema ?? additionalItems);
    const repaired =
      effective === undefined
        ? value[i]
        : repair(value[i], effective, root, depth + 1, new Set<string>());
    if (repaired !== value[i]) changed = true;
    out[i] = repaired;
  }
  return changed ? out : value;
}

function repairObject(
  value: Record<string, unknown>,
  schema: Schema,
  root: unknown,
  depth: number,
): unknown {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [],
  );
  const closed =
    schema.additionalProperties === false &&
    !isRecord(schema.patternProperties) &&
    !("anyOf" in schema) &&
    !("oneOf" in schema) &&
    !("allOf" in schema);
  const patternProperties = isRecord(schema.patternProperties)
    ? schema.patternProperties
    : undefined;
  const additionalProperties = isRecord(schema.additionalProperties)
    ? schema.additionalProperties
    : undefined;
  let changed = false;
  const entries: Array<[string, unknown]> = [];
  for (const key of Object.keys(value)) {
    const raw = value[key];
    if (!Object.prototype.hasOwnProperty.call(properties, key)) {
      const effective =
        (patternProperties
          ? patternSchemaFor(patternProperties, key)
          : undefined) ?? additionalProperties;
      if (effective !== undefined) {
        const repaired = repair(
          raw,
          effective,
          root,
          depth + 1,
          new Set<string>(),
        );
        if (repaired !== raw) changed = true;
        entries.push([key, repaired]);
      } else if (closed) {
        changed = true;
      } else {
        entries.push([key, raw]);
      }
      continue;
    }
    const propSchema = properties[key];
    if (
      isRecord(propSchema) &&
      isDroppablePlaceholder(raw, propSchema, required.has(key))
    ) {
      changed = true;
      continue;
    }
    const repaired = isRecord(propSchema)
      ? repair(raw, propSchema, root, depth + 1, new Set<string>())
      : raw;
    if (repaired !== raw) changed = true;
    entries.push([key, repaired]);
  }
  if (!changed) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of entries) out[key] = entry;
  return out;
}

function repair(
  value: unknown,
  schema: unknown,
  root: unknown,
  depth: number,
  refChain: ReadonlySet<string>,
): unknown {
  if (depth > MAX_DEPTH) return value;
  if (!isRecord(schema)) return value;

  const ref = schema.$ref;
  if (typeof ref === "string") {
    if (refChain.has(ref)) return value;
    const target = resolveRef(ref, root);
    if (!isRecord(target)) return value;
    const merged: Schema = { ...target, ...withoutKeys(schema, ["$ref"]) };
    return repair(value, merged, root, depth, new Set([...refChain, ref]));
  }

  if ("allOf" in schema || "not" in schema) return value;
  if ("anyOf" in schema && "oneOf" in schema) return value;
  for (const composition of ["anyOf", "oneOf"] as const) {
    if (!(composition in schema)) continue;
    const candidates = schema[composition];
    if (!Array.isArray(candidates)) return value;
    const nonNull = candidates.filter((candidate) => {
      if (!isRecord(candidate)) return true;
      const types = typeList(candidate);
      return !(types.length === 1 && types[0] === "null");
    });
    if (nonNull.length !== 1 || !isRecord(nonNull[0])) return value;
    const effective: Schema = {
      ...nonNull[0],
      ...withoutKeys(schema, ["anyOf", "oneOf"]),
    };
    return repair(value, effective, root, depth, refChain);
  }

  const types = typeList(schema);
  const wantsObject =
    types.includes("object") ||
    (types.length === 0 &&
      (isRecord(schema.properties) ||
        isRecord(schema.additionalProperties) ||
        isRecord(schema.patternProperties)));
  const wantsArray =
    types.includes("array") ||
    (types.length === 0 &&
      (Array.isArray(schema.prefixItems) ||
        isRecord(schema.items) ||
        Array.isArray(schema.items)));

  if (typeof value === "string" && !types.includes("string")) {
    const trimmed = value.trim();
    if (
      (wantsObject && trimmed.startsWith("{")) ||
      (wantsArray && trimmed.startsWith("["))
    ) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (
          (wantsObject && isRecord(parsed)) ||
          (wantsArray && Array.isArray(parsed))
        ) {
          return repair(parsed, schema, root, depth, refChain);
        }
      } catch {}
    }
  }

  if (
    typeof value === "string" &&
    types.length > 0 &&
    !types.some((type) => matchesType(value, type))
  ) {
    if (
      (types.includes("number") || types.includes("integer")) &&
      value.trim() !== ""
    ) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        if (types.includes("number")) return parsed;
        if (Number.isSafeInteger(parsed)) return parsed;
      }
    }
    if (types.includes("boolean")) {
      if (value === "true") return true;
      if (value === "false") return false;
    }
  }

  if (wantsObject && isRecord(value)) {
    return repairObject(value, schema, root, depth);
  }
  if (wantsArray) {
    if (Array.isArray(value)) {
      return repairArray(value, schema, root, depth);
    }
    const itemsSchema = isRecord(schema.items)
      ? schema.items
      : Array.isArray(schema.prefixItems) && isRecord(schema.prefixItems[0])
        ? schema.prefixItems[0]
        : undefined;
    if (itemsSchema) {
      const repaired = repair(
        value,
        itemsSchema,
        root,
        depth + 1,
        new Set<string>(),
      );
      if (repaired !== value || typesMatchValue(repaired, itemsSchema)) {
        return [repaired];
      }
    }
  }
  return value;
}

function typesMatchValue(value: unknown, schema: Schema): boolean {
  const types = typeList(schema);
  if (types.length > 0) return types.some((type) => matchesType(value, type));
  if (
    isRecord(schema.properties) ||
    isRecord(schema.additionalProperties) ||
    isRecord(schema.patternProperties)
  ) {
    return isRecord(value);
  }
  return false;
}

export function repairToolInput(
  value: unknown,
  schema: Record<string, unknown> | undefined,
): unknown {
  try {
    return repair(value, schema, schema, 0, new Set<string>());
  } catch {
    return value;
  }
}

export function resolveToolAlias<T>(
  calledName: string,
  toolMap: ReadonlyMap<string, T>,
): { name: string; tool: T } | undefined {
  const target = TOOL_NAME_ALIASES[calledName];
  if (target === undefined || toolMap.has(calledName)) return undefined;
  const tool = toolMap.get(target);
  if (tool === undefined) return undefined;
  return { name: target, tool };
}

export function toolRepairNote(
  calledName: string,
  options?: { codeMode?: boolean },
): string {
  const sentence = options?.codeMode
    ? `There is no "${calledName}" tool, so this ran inside execute as tools.shell(input). Call it there next time.`
    : `There is no "${calledName}" tool, so this ran as "shell". Call "shell" next time.`;
  return `<tool-repair>${sentence}</tool-repair>`;
}

export function withToolRepairNote(
  content: string,
  calledName: string,
  options?: { codeMode?: boolean },
): string {
  const note = toolRepairNote(calledName, options);
  return content ? `${note}\n${content}` : note;
}
