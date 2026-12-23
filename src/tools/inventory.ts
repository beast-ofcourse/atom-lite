import type { Tool, ToolExposure } from "./types.js";
import { effectiveExposure } from "./exposure.js";
import {
  claimExtensionToolName,
  resolveModelTools,
  type ToolSourceLoader,
} from "../extensions/tool-adapter.js";
import { resolveShellToolName } from "../runtime/modes.js";

export type ToolOrigin =
  | { kind: "builtin" }
  | { kind: "extension"; id: string }
  | { kind: "mcp"; server: string };

export interface ToolInventoryEntry {
  /** Final model-visible name. */
  name: string;
  description: string;
  origin: ToolOrigin;
  exposure: ToolExposure;
  state: "on" | "off" | "locked";
  /** Present only when state is "locked". */
  reason?: string;
  disabledByUser: boolean;
}

export interface ToolInventory {
  entries: ToolInventoryEntry[];
  /** True only when --no-tools suppresses every tool source. */
  noTools: boolean;
}

export interface McpServerInventoryStatus {
  name: string;
  state: string;
  enabled: boolean;
  lastError?: string;
}

export interface ToolInventoryOptions {
  builtInTools?: Tool[];
  extensionLoader?: ToolSourceLoader | null;
  mcpTools?: Tool[];
  mcpServers?: McpServerInventoryStatus[];
  allowlist?: ReadonlySet<string>;
  useTools?: boolean;
  disabledTools?: ReadonlySet<string>;
  codeModeEnabled?: boolean;
  /** True in bash-only mode: only the registered shell tool stays on. */
  bashOnly?: boolean;
  isToolAvailable?: (name: string) => boolean;
}

const EXECUTE_TOOL_DESCRIPTION =
  "Run one JavaScript program with every available tool as tools.<name>";

export function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  );
}

export function toolOriginLabel(origin: ToolOrigin): string {
  switch (origin.kind) {
    case "builtin":
      return "Built-in";
    case "extension":
      return `Extension ${origin.id}`;
    case "mcp":
      return `MCP ${origin.server}`;
  }
}

function originOrder(origin: ToolOrigin): [number, string] {
  switch (origin.kind) {
    case "builtin":
      return [0, ""];
    case "extension":
      return [1, origin.id];
    case "mcp":
      return [2, origin.server];
  }
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function mcpServerLockReason(server: McpServerInventoryStatus): string {
  if (!server.enabled) return "MCP server disabled";
  if (server.state === "failed") {
    const detail = firstLine(server.lastError ?? "");
    return detail ? `MCP server failed: ${detail}` : "MCP server failed";
  }
  return `MCP server ${server.state}`;
}

interface InventoryDraft {
  name: string;
  description: string;
  origin: ToolOrigin;
  exposure: ToolExposure;
  sourceReason?: string;
  inactive?: boolean;
  lockedReason?: string;
  placeholder?: boolean;
  needsBaseTool?: boolean;
}

function resolveModelToolsForOptions(options: ToolInventoryOptions): Tool[] {
  return resolveModelTools({
    builtInTools: options.builtInTools,
    mcpTools: options.mcpTools,
    loader: options.extensionLoader,
    useTools: options.useTools,
    allowlist: options.allowlist,
    disabledTools: options.disabledTools,
    isToolAvailable: options.isToolAvailable,
  });
}

export function buildToolInventory(
  options: ToolInventoryOptions,
  resolvedTools?: Tool[],
): ToolInventory {
  if (options.useTools === false) return { entries: [], noTools: true };
  const disabled = options.disabledTools ?? new Set<string>();
  const allowlist =
    options.allowlist && options.allowlist.size > 0
      ? options.allowlist
      : undefined;
  const isToolAvailable = options.isToolAvailable ?? (() => true);
  const builtInTools = options.builtInTools ?? [];
  const mcpTools = options.mcpTools ?? [];
  const mcpServers = options.mcpServers ?? [];
  const resolved = resolvedTools ?? resolveModelToolsForOptions(options);
  const resolvedNames = new Set(resolved.map((tool) => tool.definition.name));
  const drafts: InventoryDraft[] = [];

  for (const tool of builtInTools) {
    drafts.push({
      name: tool.definition.name,
      description: tool.definition.description,
      origin: { kind: "builtin" },
      exposure: effectiveExposure(tool),
    });
  }
  if (
    options.codeModeEnabled !== false &&
    !builtInTools.some((tool) => tool.definition.name === "execute")
  ) {
    drafts.push({
      name: "execute",
      description: EXECUTE_TOOL_DESCRIPTION,
      origin: { kind: "builtin" },
      exposure: "direct",
      needsBaseTool: true,
    });
  }

  for (const tool of mcpTools) {
    drafts.push({
      name: tool.definition.name,
      description: tool.definition.description,
      origin: { kind: "mcp", server: tool.mcpServer?.name ?? "mcp" },
      exposure: effectiveExposure(tool),
    });
  }
  for (const server of mcpServers) {
    if (server.state === "ready") continue;
    drafts.push({
      name: `mcp__${server.name}`,
      description: `MCP server ${server.name}`,
      origin: { kind: "mcp", server: server.name },
      exposure: "direct",
      lockedReason: mcpServerLockReason(server),
      placeholder: true,
    });
  }

  const claimed = new Set<string>([
    "execute",
    ...builtInTools.map((tool) => tool.definition.name),
    ...mcpTools.map((tool) => tool.definition.name),
  ]);
  const extensionDrafts: Array<{
    draft: InventoryDraft;
    baseName: string;
    extensionId: string;
    eligible: boolean;
  }> = [];
  for (const loaded of options.extensionLoader?.list() ?? []) {
    const status = loaded.status ?? "loaded";
    const id = loaded.id ?? "extension";
    const active = loaded.registries.activeTools;
    for (const tool of loaded.registries.tools.values()) {
      const exposure = effectiveExposure(tool);
      const sourceReason =
        status === "loaded" ? undefined : `extension not loaded (${status})`;
      const inactive =
        status === "loaded" &&
        active !== null &&
        active !== undefined &&
        !active.has(tool.name);
      const eligible =
        !sourceReason &&
        exposure !== "hidden" &&
        !inactive &&
        tool.name !== "execute";
      extensionDrafts.push({
        baseName: tool.name,
        extensionId: id,
        eligible,
        draft: {
          name: "",
          description: tool.description,
          origin: { kind: "extension", id },
          exposure,
          sourceReason,
          inactive,
          ...(tool.name === "execute"
            ? { lockedReason: "reserved name (execute)" }
            : {}),
        },
      });
    }
  }
  // Eligible tools claim names first, exactly like collectExtensionTools, so
  // their final names match what the model is offered. Locked tools claim
  // afterwards and can never shadow an offered name.
  for (const entry of extensionDrafts) {
    if (!entry.eligible) continue;
    entry.draft.name = claimExtensionToolName(
      entry.baseName,
      entry.extensionId,
      claimed,
    );
  }
  for (const entry of extensionDrafts) {
    if (entry.eligible) continue;
    entry.draft.name = claimExtensionToolName(
      entry.baseName,
      entry.extensionId,
      claimed,
    );
  }
  for (const entry of extensionDrafts) drafts.push(entry.draft);

  const bashOnlyShell = options.bashOnly
    ? resolveShellToolName(drafts.map((draft) => draft.name))
    : undefined;

  const entries: ToolInventoryEntry[] = drafts.map((draft) => {
    const disabledByUser = disabled.has(draft.name);
    const base = {
      name: draft.name,
      description: draft.description,
      origin: draft.origin,
      exposure: draft.exposure,
    };
    const locked = (reason: string): ToolInventoryEntry => ({
      ...base,
      state: "locked",
      reason,
      disabledByUser,
    });
    if (!draft.placeholder && allowlist && !allowlist.has(draft.name)) {
      return locked("not in --tools allowlist");
    }
    if (draft.sourceReason) return locked(draft.sourceReason);
    if (draft.lockedReason) return locked(draft.lockedReason);
    if (draft.exposure === "hidden") return locked("hidden exposure");
    if (draft.inactive) return locked("inactive (setActiveTools)");
    if (options.bashOnly && draft.name !== bashOnlyShell) {
      return locked("bash-only mode");
    }
    if (!isToolAvailable(draft.name)) {
      return locked("unavailable in this client");
    }
    if (draft.needsBaseTool && resolvedNames.size === 0 && !disabledByUser) {
      return locked("no available tools");
    }
    return {
      ...base,
      state: disabledByUser ? "off" : "on",
      disabledByUser,
    };
  });

  entries.sort((a, b) => {
    const [rankA, keyA] = originOrder(a.origin);
    const [rankB, keyB] = originOrder(b.origin);
    if (rankA !== rankB) return rankA - rankB;
    const groupOrder = compareNames(keyA, keyB);
    if (groupOrder !== 0) return groupOrder;
    return compareNames(a.name, b.name);
  });

  return { entries, noTools: false };
}

export function resolveToolsAndInventory(options: ToolInventoryOptions): {
  tools: Tool[];
  inventory: ToolInventory;
} {
  const tools = resolveModelToolsForOptions(options);
  return { tools, inventory: buildToolInventory(options, tools) };
}

export function formatToolInventory(
  inventory: ToolInventory,
  query = "",
): string {
  if (inventory.noTools) return "tools are disabled (--no-tools)";
  if (inventory.entries.length === 0) return "no tools available";
  const trimmedQuery = query.trim();
  const needle = trimmedQuery.toLowerCase();
  const entries = needle
    ? inventory.entries.filter(
        (entry) =>
          entry.name.toLowerCase().includes(needle) ||
          entry.description.toLowerCase().includes(needle),
      )
    : inventory.entries;
  if (entries.length === 0) return `no tools match "${trimmedQuery}"`;

  const lines: string[] = [];
  let currentGroup = "";
  for (const entry of entries) {
    const group = toolOriginLabel(entry.origin);
    if (group !== currentGroup) {
      currentGroup = group;
      if (lines.length > 0) lines.push("");
      lines.push(`${group}:`);
    }
    const marker =
      entry.state === "on"
        ? "[on]"
        : entry.state === "off"
          ? "[off]"
          : `[locked: ${entry.reason ?? "unavailable"}]`;
    const exposure = entry.exposure === "direct" ? "" : ` [${entry.exposure}]`;
    const description = firstLine(entry.description);
    const suffix = description ? ` — ${description}` : "";
    lines.push(`  ${marker} ${entry.name}${exposure}${suffix}`);
  }
  return lines.join("\n");
}
