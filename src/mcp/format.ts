import type { McpServerStatus } from "./types.js";

function transportLabel(status: McpServerStatus): string {
  return status.transport ?? (status.state === "disabled" ? "" : "");
}

export function formatMcpStatus(statuses: McpServerStatus[]): string {
  if (statuses.length === 0) {
    return "MCP servers: none configured";
  }
  const lines = ["MCP servers:"];
  for (const status of statuses) {
    const state = status.enabled ? status.state : "disabled";
    let suffix = "";
    const transport = transportLabel(status);
    const details = [
      transport ? `[${transport}]` : "",
      status.protocolVersion ? `[${status.protocolVersion}]` : "",
    ]
      .filter(Boolean)
      .join(" ");
    if (status.state === "needs_auth") {
      suffix = status.lastError ? `: ${status.lastError}` : " (needs auth)";
    } else if (status.state === "failed" && status.lastError) {
      suffix = `: ${status.lastError}`;
    } else if (status.state === "ready") {
      suffix = ` (${status.toolCount} tool${status.toolCount === 1 ? "" : "s"})`;
      if (status.requiresApproval) suffix += " [requires approval]";
    } else if (status.state === "disabled") {
      suffix = " (disabled)";
    }
    lines.push(
      `  ${status.name}: ${state}${suffix}${details ? ` ${details}` : ""}`,
    );
  }
  return lines.join("\n");
}

export function formatMcpDoctor(statuses: McpServerStatus[]): string[] {
  const lines: string[] = ["  mcp:"];
  if (statuses.length === 0) {
    lines.push("    none configured");
    return lines;
  }
  for (const status of statuses) {
    const transport = transportLabel(status);
    const protocol = status.protocolVersion ? ` ${status.protocolVersion}` : "";
    const tools =
      status.state === "ready"
        ? ` ${status.toolCount} tool${status.toolCount === 1 ? "" : "s"}`
        : "";
    const error = status.lastError ? ` lastError=${status.lastError}` : "";
    const transportPart = transport ? ` ${transport}` : "";
    lines.push(
      `    ${status.name}: ${status.state}${transportPart}${protocol}${tools}${error}`,
    );
  }
  return lines;
}
