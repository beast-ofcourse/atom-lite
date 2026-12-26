import type { AgentPersona } from "../agents/registry.js";
import type { Tool } from "../tools/types.js";
import type { SubagentIsolation } from "./subagent-contract.js";

export const CHILD_EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "question",
  "goal",
  "task",
  "execute",
  "tool_search",
]);

const READONLY_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "webfetch",
  "websearch",
]);

export function toolIsReadOnly(tool: Tool): boolean {
  if (READONLY_TOOL_ALLOWLIST.has(tool.definition.name)) return true;
  if (tool.annotations?.readOnlyHint === true) return true;
  const definition = tool.definition as typeof tool.definition & {
    annotations?: Record<string, unknown>;
  };
  return definition.annotations?.readOnlyHint === true;
}

export function personaDeniesToolOutright(
  persona: AgentPersona | undefined,
  toolName: string,
): boolean {
  const rules = persona?.permissions[toolName];
  if (!rules) return false;
  const decisions = Object.values(rules);
  return decisions.length > 0 && decisions.every((rule) => rule === "deny");
}

export function filterSubagentTools(
  tools: Tool[],
  options: { isolation: SubagentIsolation; persona?: AgentPersona },
): Tool[] {
  const { isolation, persona } = options;
  return tools
    .filter((tool) => {
      const name = tool.definition.name;
      if (CHILD_EXCLUDED_TOOL_NAMES.has(name)) return false;
      if (personaDeniesToolOutright(persona, name)) return false;
      if (isolation !== "readonly") return true;
      return toolIsReadOnly(tool);
    })
    .map((tool) =>
      tool.exposure === "deferred" || tool.exposure === "codemode"
        ? { ...tool, exposure: "direct" as const }
        : tool,
    );
}
