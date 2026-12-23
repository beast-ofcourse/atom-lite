import type { Tool, ToolExposure } from "./types.js";
import { effectiveExposure } from "./exposure.js";
import {
  claimExtensionToolName,
  resolveModelTools,
  type ToolSourceLoader,
} from "../extensions/tool-adapter.js";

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
  isToolAvailable?: (name: string) => boolean;
}

export const EXECUTE_TOOL_DESCRIPTION =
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

export function buildToolInventory(
  options: ToolInventoryOptions,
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
  const entries: ToolInventoryEntry[] = [];

  const stateFor = (
    name: string,
    exposure: ToolExposure,
    source: { reason?: string; inactive?: boolean } = {},
  ): Pick<ToolInventoryEntry, "state" | "reason" | "disabledByUser"> => {
    const disabledByUser = disabled.has(name);
    if (allowlist && !allowlist.has(name)) {
      return {
        state: "locked",
        reason: "not in --tools allowlist",
        disabledByUser,
      };
    }
    if (source.reason) {
      return { state: "locked", reason: source.reason, disabledByUser };
    }
    if (exposure === "hidden") {
      return { state: "locked", reason: "hidden exposure", disabledByUser };
    }
    if (source.inactive) {
      return {
        state: "locked",
        reason: "inactive (setActiveTools)",
        disabledByUser,
      };
    }
    if (!isToolAvailable(name)) {
      return {
        state: "locked",
        reason: "unavailable in this client",
        disabledByUser,
      };
    }
    if (disabledByUser) return { state: "off", disabledByUser };
    return { state: "on", disabledByUser };
  };

  for (const tool of builtInTools) {
    const name = tool.definition.name;
    const exposure = effectiveExposure(tool);
    entries.push({
      name,
      description: tool.definition.description,
      origin: { kind: "builtin" },
      exposure,
      ...stateFor(name, exposure),
    });
  }
  if (
    options.codeModeEnabled !== false &&
    !builtInTools.some((tool) => tool.definition.name === "execute")
  ) {
    const name = "execute";
    const exposure: ToolExposure = "direct";
    entries.push({
      name,
      description: EXECUTE_TOOL_DESCRIPTION,
      origin: { kind: "builtin" },
      exposure,
      ...stateFor(name, exposure),
    });
  }

  for (const tool of mcpTools) {
    const name = tool.definition.name;
    const exposure = effectiveExposure(tool);
    entries.push({
      name,
      description: tool.definition.description,
      origin: { kind: "mcp", server: tool.mcpServer?.name ?? "mcp" },
      exposure,
      ...stateFor(name, exposure),
    });
  }
  for (const server of mcpServers) {
    if (server.state === "ready") continue;
    const name = `mcp__${server.name}`;
    entries.push({
      name,
      description: `MCP server ${server.name}`,
      origin: { kind: "mcp", server: server.name },
      exposure: "direct",
      state: "locked",
      reason: mcpServerLockReason(server),
      disabledByUser: disabled.has(name),
    });
  }

  const claimed = new Set<string>([
    ...builtInTools.map((tool) => tool.definition.name),
    ...mcpTools.map((tool) => tool.definition.name),
  ]);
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
      const nameEligible = !sourceReason && exposure !== "hidden" && !inactive;
      const name = nameEligible
        ? claimExtensionToolName(tool.name, id, claimed)
        : tool.name;
      entries.push({
        name,
        description: tool.description,
        origin: { kind: "extension", id },
        exposure,
        ...stateFor(name, exposure, { reason: sourceReason, inactive }),
      });
    }
  }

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
  return {
    tools: resolveModelTools({
      builtInTools: options.builtInTools,
      mcpTools: options.mcpTools,
      loader: options.extensionLoader,
      useTools: options.useTools,
      allowlist: options.allowlist,
      disabledTools: options.disabledTools,
    }),
    inventory: buildToolInventory(options),
  };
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
