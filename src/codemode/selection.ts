/** Code Mode surface modes. */
export type CodeModeSurface = "direct" | "hybrid" | "execute";

/** Unknown surface values (programmatic callers) fall back to `direct` everywhere. */
export function normalizeCodeModeSurface(mode: unknown): CodeModeSurface {
  return mode === "hybrid" || mode === "execute" ? mode : "direct";
}

/** Session/UI tools that stay directly callable even in catalog-first mode. */
export const CODE_MODE_DIRECT_TOOLS = new Set([
  "question",
  "task",
  "todo",
  "goal",
]);

/** Mutation/process tools that stay direct in hybrid mode; bulk read tools go script-only. */
export const HYBRID_DIRECT_TOOLS = new Set([
  "edit",
  "write",
  "bash",
  ...CODE_MODE_DIRECT_TOOLS,
]);

export const EXECUTE_TOOL_NAME = "execute";

export interface SelectableTool {
  readonly definition: { readonly name: string };
  readonly exposure?: string;
}

/** Tools offered directly; catalog modes restrict the list to `execute` plus an allowlist. */
export function selectProviderTools<T extends SelectableTool>(
  tools: readonly T[],
  mode: CodeModeSurface,
): T[] {
  mode = normalizeCodeModeSurface(mode);
  const visible = tools.filter((tool) => {
    const exposure = tool.exposure ?? "direct";
    if (exposure === "hidden" || exposure === "codemode") return false;
    return true;
  });
  if (mode === "direct") return [...visible];
  if (mode === "hybrid") {
    return visible.filter(
      (tool) =>
        tool.definition.name === EXECUTE_TOOL_NAME ||
        HYBRID_DIRECT_TOOLS.has(tool.definition.name),
    );
  }
  return visible.filter(
    (tool) =>
      tool.definition.name === EXECUTE_TOOL_NAME ||
      CODE_MODE_DIRECT_TOOLS.has(tool.definition.name),
  );
}

/** Tools hidden from the direct list but reachable from a script, for catalog rendering. */
export function hiddenTools<T extends SelectableTool>(
  tools: readonly T[],
  mode: CodeModeSurface,
): T[] {
  mode = normalizeCodeModeSurface(mode);
  if (mode === "direct") return [];
  const direct =
    mode === "hybrid" ? HYBRID_DIRECT_TOOLS : CODE_MODE_DIRECT_TOOLS;
  return tools.filter(
    (tool) =>
      tool.definition.name !== EXECUTE_TOOL_NAME &&
      !direct.has(tool.definition.name) &&
      (tool.exposure ?? "direct") !== "hidden",
  );
}
