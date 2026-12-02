/**
 * Pure rendering of a Code Mode tool catalog: TypeScript signatures grouped by
 * namespace, deterministic for a given inventory, budgeted in estimated tokens.
 */

export interface CatalogToolInput {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface CatalogRenderOptions {
  /** Estimated token budget for the whole rendering (4 chars per token). Default 2000. */
  readonly maxTokens?: number;
}

const DEFAULT_MAX_TOKENS = 2000;
const IDENTIFIER_SEGMENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const NAMESPACE_SPLIT = /\.|__/;
const MAX_SCHEMA_DEPTH = 8;

export const estimateTokens = (text: string): number =>
  Math.ceil(text.length / 4);

const compareText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const segmentsOf = (name: string): string[] =>
  name.split(NAMESPACE_SPLIT).filter((segment) => segment.length > 0);

const renderKey = (name: string): string =>
  IDENTIFIER_SEGMENT.test(name) ? name : JSON.stringify(name);

const renderSegment = (segment: string): string =>
  IDENTIFIER_SEGMENT.test(segment)
    ? `.${segment}`
    : `[${JSON.stringify(segment)}]`;

export const toolPath = (name: string): string =>
  "tools" + segmentsOf(name).map(renderSegment).join("");

const namespaceOf = (segments: readonly string[]): string =>
  segments.length <= 1 ? "tools" : `tools.${segments.slice(0, -1).join(".")}`;

const firstLine = (text: string): string => {
  const line =
    text.split("\n").find((candidate) => candidate.trim().length > 0) ?? "";
  const trimmed = line.trim();
  return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
};

interface SchemaShape {
  type?: unknown;
  enum?: unknown;
  const?: unknown;
  anyOf?: unknown;
  oneOf?: unknown;
  allOf?: unknown;
  items?: unknown;
  properties?: unknown;
  required?: unknown;
  additionalProperties?: unknown;
  nullable?: unknown;
  $ref?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function renderSchema(schema: unknown, depth: number): string {
  if (!isRecord(schema)) return "unknown";
  if (depth > MAX_SCHEMA_DEPTH) return "unknown";
  const shape: SchemaShape = schema;

  if (typeof shape.$ref === "string") return "unknown";
  if (shape.const !== undefined)
    return JSON.stringify(shape.const) ?? "unknown";
  if (Array.isArray(shape.enum)) {
    const values = shape.enum.map(
      (value) => JSON.stringify(value) ?? "unknown",
    );
    return values.length > 0 ? values.join(" | ") : "never";
  }

  const union = shape.anyOf ?? shape.oneOf;
  if (Array.isArray(union)) {
    const members = union.map((member) => renderSchema(member, depth + 1));
    return members.length > 0 ? members.join(" | ") : "unknown";
  }
  if (Array.isArray(shape.allOf)) {
    const members = shape.allOf.map((member) =>
      renderSchema(member, depth + 1),
    );
    return members.length > 0 ? members.join(" & ") : "unknown";
  }

  let types: string[] = [];
  if (typeof shape.type === "string") types = [shape.type];
  else if (Array.isArray(shape.type))
    types = shape.type.filter((t): t is string => typeof t === "string");

  const nullable = shape.nullable === true;
  const withNull = nullable || types.includes("null");
  const base = types.filter((t) => t !== "null");
  const body =
    types.length === 0
      ? isRecord(shape.properties)
        ? renderObject(shape, depth)
        : "unknown"
      : base.length === 0
        ? "null"
        : base.map((t) => renderTyped(shape, t, depth)).join(" | ");
  return withNull && body !== "null" ? `${body} | null` : body;
}

function renderTyped(shape: SchemaShape, type: string, depth: number): string {
  switch (type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const item = renderSchema(shape.items, depth + 1);
      return item.includes(" | ") || item.includes(" & ")
        ? `(${item})[]`
        : `${item}[]`;
    }
    case "object":
      return renderObject(shape, depth);
    default:
      return "unknown";
  }
}

function renderObject(shape: SchemaShape, depth: number): string {
  const properties = isRecord(shape.properties) ? shape.properties : {};
  const required = new Set(
    Array.isArray(shape.required)
      ? shape.required.filter(
          (name): name is string => typeof name === "string",
        )
      : [],
  );
  const entries = Object.entries(properties)
    .sort(([a], [b]) => compareText(a, b))
    .map(
      ([name, value]) =>
        `${renderKey(name)}${required.has(name) ? "" : "?"}: ${renderSchema(value, depth + 1)}`,
    );
  if (entries.length === 0) {
    return shape.additionalProperties === true
      ? "Record<string, unknown>"
      : "{}";
  }
  return `{ ${entries.join("; ")} }`;
}

interface CatalogEntry {
  readonly path: string;
  readonly namespace: string;
  readonly signature: string;
  readonly description: string;
}

const inputTypeScript = (parameters: Record<string, unknown>): string => {
  const rendered = renderSchema(parameters ?? {}, 0);
  // An empty input object renders as no parameter list at all.
  return rendered === "{}" ? "" : rendered;
};

const toEntry = (tool: CatalogToolInput): CatalogEntry => {
  const segments = segmentsOf(tool.name);
  const path = toolPath(tool.name);
  const parameters = tool.parameters ?? {};
  const input = inputTypeScript(parameters);
  const signature = `${path}(${input === "" ? "" : `input: ${input}`}): Promise<unknown>`;
  return {
    path,
    namespace: namespaceOf(segments),
    signature,
    description: firstLine(tool.description ?? ""),
  };
};

const renderEntry = (entry: CatalogEntry): string =>
  `- \`${entry.signature}\`` +
  (entry.description ? `\n  ${entry.description}` : "");

const HEADER =
  "Code Mode tools (call as `tools.path(input)` from one short script; prefer one script over many calls; `search` finds tools not listed here; `fetch` makes HTTP requests):";

const remainderFor = (total: number, shown: number): string =>
  `  (${shown} shown, ${total - shown} more not shown; use \`search\` to find them)`;

const renderBudgeted = (
  entries: readonly CatalogEntry[],
  maxTokens: number,
): string => {
  const namespaces = new Map<string, CatalogEntry[]>();
  for (const entry of entries) {
    const list = namespaces.get(entry.namespace) ?? [];
    list.push(entry);
    namespaces.set(entry.namespace, list);
  }
  const orderedNamespaces = [...namespaces.keys()].sort(compareText);
  const totalTools = entries.length;
  const footer =
    totalTools === 1 ? "1 tool total" : `${totalTools} tools total`;
  const headerFor = (namespace: string, total: number) =>
    `namespace ${namespace} (${total} tool${total === 1 ? "" : "s"})`;

  const groups = orderedNamespaces.map((namespace) => ({
    namespace,
    list: namespaces.get(namespace)!,
  }));
  const headerLines = [
    HEADER,
    ...groups.map((g) => headerFor(g.namespace, g.list.length)),
  ];
  // Reserve the always-emitted header/footer and one remainder line per namespace.
  const reserved = estimateTokens(
    [
      ...headerLines,
      footer,
      ...groups.map((g) => remainderFor(g.list.length, 0)),
    ].join("\n"),
  );
  const toolBudget = Math.max(0, maxTokens - reserved);

  let used = 0;
  const candidates = groups.flatMap((g) =>
    g.list.map((entry) => ({ namespace: g.namespace, entry })),
  );
  const accepted = new Set<CatalogEntry>();
  for (const { entry } of candidates) {
    const rendered = renderEntry(entry);
    if (used + estimateTokens(rendered) + 1 > toolBudget) continue;
    used += estimateTokens(rendered) + 1;
    accepted.add(entry);
  }

  const lines: string[] = [HEADER];
  for (const g of groups) {
    lines.push(headerFor(g.namespace, g.list.length));
    const shown = g.list.filter((entry) => accepted.has(entry));
    for (const entry of shown) lines.push(renderEntry(entry));
    const hidden = g.list.length - shown.length;
    if (hidden > 0) lines.push(remainderFor(g.list.length, shown.length));
  }
  lines.push(footer);

  let out = lines.join("\n");
  if (estimateTokens(out) > maxTokens) {
    // Fall back to namespaces + counts only, still listing every namespace.
    const reduced: string[] = [
      HEADER,
      ...groups.map(
        (g) =>
          headerFor(g.namespace, g.list.length) +
          " " +
          remainderFor(g.list.length, 0).trim(),
      ),
      footer,
    ];
    out = reduced.join("\n");
  }
  return out;
};

/** Render the catalog. Deterministic for a given inventory; empty inventory renders just the header. */
export function renderCatalog(
  tools: readonly CatalogToolInput[],
  options: CatalogRenderOptions = {},
): string {
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const entries = tools
    .map(toEntry)
    .sort((a, b) => compareText(a.path, b.path));
  return renderBudgeted(entries, maxTokens);
}

/** Stable key over the inventory, for caching rendered output. */
export const catalogCacheKey = (tools: readonly CatalogToolInput[]): string =>
  JSON.stringify(
    tools
      .map((tool) => [tool.name, tool.description ?? "", tool.parameters ?? {}])
      .sort((a, b) => compareText(String(a[0]), String(b[0]))),
  );
