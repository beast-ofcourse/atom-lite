import { effectiveExposure, isLoadableExposure } from "../tools/exposure.js";
import { resolveShellToolName } from "../runtime/modes.js";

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

function isLoaded(
  tool: SelectableTool,
  loaded: ReadonlySet<string> | undefined,
): boolean {
  return loaded?.has(tool.definition.name) === true;
}

function directAllowlist(
  mode: Exclude<CodeModeSurface, "direct">,
): ReadonlySet<string> {
  return mode === "hybrid" ? HYBRID_DIRECT_TOOLS : CODE_MODE_DIRECT_TOOLS;
}

/** Tools offered directly; catalog modes restrict the list to `execute` plus an allowlist. */
export function selectProviderTools<T extends SelectableTool>(
  tools: readonly T[],
  mode: CodeModeSurface,
  loaded?: ReadonlySet<string>,
): T[] {
  mode = normalizeCodeModeSurface(mode);
  const allowlist = mode === "direct" ? null : directAllowlist(mode);
  return tools.filter((tool) => {
    const exposure = effectiveExposure(tool);
    if (exposure === "hidden") return false;
    if (exposure === "model-only") return true;
    if (isLoadableExposure(exposure)) return isLoaded(tool, loaded);
    if (allowlist === null) return true;
    return (
      tool.definition.name === EXECUTE_TOOL_NAME ||
      allowlist.has(tool.definition.name)
    );
  });
}

/** Tools offered while bash-only mode is active: exactly the registered shell tool. */
export function selectBashOnlyTools<T extends SelectableTool>(
  tools: readonly T[],
): T[] {
  const shellName = resolveShellToolName(
    tools.map((tool) => tool.definition.name),
  );
  if (shellName === undefined) return [];
  return tools.filter((tool) => tool.definition.name === shellName);
}

/** Tools hidden from the direct list but reachable from a script, for catalog rendering. */
export function hiddenTools<T extends SelectableTool>(
  tools: readonly T[],
  mode: CodeModeSurface,
  loaded?: ReadonlySet<string>,
): T[] {
  mode = normalizeCodeModeSurface(mode);
  if (mode === "direct") return [];
  const allowlist = directAllowlist(mode);
  return tools.filter((tool) => {
    if (tool.definition.name === EXECUTE_TOOL_NAME) return false;
    const exposure = effectiveExposure(tool);
    if (exposure === "hidden" || exposure === "model-only") return false;
    if (isLoadableExposure(exposure)) return !isLoaded(tool, loaded);
    return !allowlist.has(tool.definition.name);
  });
}
