import type { Component } from "@earendil-works/pi-tui";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { isAbsolute, relative } from "node:path";
import type { McpServerStatus } from "../mcp/types.js";
import type { Theme } from "./theme.js";

export type StartupSummaryMode = "compact" | "expanded" | "off";

export interface StartupSkillEntry {
  name: string;
  path: string;
  scope: "global" | "project";
}

export interface StartupPromptEntry {
  name: string;
  path?: string;
  source: "user" | "project";
}

export interface StartupExtensionEntry {
  id: string;
  origin?: string;
  entryPath: string;
}

export interface StartupIssue {
  /** Display path (or MCP server name) the issue belongs to. */
  path: string;
  message: string;
  level: "error" | "warning";
}

export interface StartupSummaryData {
  workspace: string;
  contextFiles: string[];
  skills: StartupSkillEntry[];
  prompts: StartupPromptEntry[];
  extensions: StartupExtensionEntry[];
  mcpServers: McpServerStatus[];
  issues: StartupIssue[];
}

function displayPath(path: string, workspace: string): string {
  if (workspace) {
    const rel = relative(workspace, path);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
  }
  const home = process.env.HOME ?? "";
  if (home && path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  return path;
}

function mcpStateLabel(status: McpServerStatus): string {
  return status.enabled ? status.state : "disabled";
}

function mcpLine(status: McpServerStatus): string {
  const label =
    status.state === "needs_auth" ? "needs auth" : mcpStateLabel(status);
  let line = `${status.name} · ${label}`;
  if (status.transport) line += ` · ${status.transport}`;
  if (status.protocolVersion) line += ` · ${status.protocolVersion}`;
  if (status.state === "needs_auth") {
    line += status.lastError ? ` · ${status.lastError}` : " · run /mcp auth";
  } else if (status.state === "failed" && status.lastError) {
    line += ` · ${status.lastError}`;
  } else if (status.state === "ready") {
    line += ` · ${status.toolCount} tool${status.toolCount === 1 ? "" : "s"}`;
    if (status.requiresApproval) line += " · requires approval";
  }
  return line;
}

function groupBy<T>(
  items: T[],
  key: (item: T) => string,
): Array<[string, T[]]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const label = key(item);
    const list = groups.get(label) ?? [];
    list.push(item);
    groups.set(label, list);
  }
  return [...groups.entries()];
}

/** Render the startup summary lines (unwrapped) for the given mode/expansion. */
export function formatStartupSummary(
  data: StartupSummaryData,
  theme: Theme,
  options: { mode: StartupSummaryMode; expanded: boolean },
): string[] {
  const { mode, expanded } = options;
  const lines: string[] = [];
  const section = (name: string): void => {
    lines.push(theme.tokens.heading(`[${name}]`));
  };
  const pushIssues = (): void => {
    if (data.issues.length === 0) return;
    section("Extension issues");
    for (const issue of data.issues) {
      const stamp =
        issue.level === "error"
          ? theme.tokens.error(issue.path)
          : theme.tokens.warning(issue.path);
      lines.push(`  ${stamp}`);
      for (const part of issue.message.split("\n")) {
        lines.push(theme.tokens.dim(`    ${part}`));
      }
    }
  };

  if (mode === "off") {
    pushIssues();
    return lines;
  }

  if (data.contextFiles.length > 0) {
    section("Context");
    const shown = data.contextFiles.map((p) => displayPath(p, data.workspace));
    if (expanded) {
      for (const p of shown) lines.push(theme.tokens.dim(`  ${p}`));
    } else {
      lines.push(theme.tokens.dim(`  ${shown.join(", ")}`));
    }
  }

  if (data.skills.length > 0) {
    section("Skills");
    if (expanded) {
      const ordered = [
        ...data.skills.filter((s) => s.scope === "project"),
        ...data.skills.filter((s) => s.scope === "global"),
      ];
      for (const [scope, items] of groupBy(ordered, (s) => s.scope)) {
        lines.push(`  ${theme.tokens.accent(scope)}`);
        const sorted = [...items].sort((a, b) => a.path.localeCompare(b.path));
        for (const item of sorted) {
          lines.push(
            theme.tokens.dim(`    ${displayPath(item.path, data.workspace)}`),
          );
        }
      }
    } else {
      const names = data.skills
        .map((s) => s.name)
        .sort((a, b) => a.localeCompare(b));
      lines.push(theme.tokens.dim(`  ${names.join(", ")}`));
    }
  }

  if (data.prompts.length > 0) {
    section("Prompts");
    if (expanded) {
      const ordered = [
        ...data.prompts.filter((p) => p.source === "project"),
        ...data.prompts.filter((p) => p.source === "user"),
      ];
      for (const [source, items] of groupBy(ordered, (p) => p.source)) {
        lines.push(`  ${theme.tokens.accent(source)}`);
        const sorted = [...items].sort((a, b) => a.name.localeCompare(b.name));
        for (const item of sorted) {
          const shown = item.path
            ? displayPath(item.path, data.workspace)
            : `/${item.name}`;
          lines.push(theme.tokens.dim(`    ${shown}`));
        }
      }
    } else {
      const names = data.prompts
        .map((p) => `/${p.name}`)
        .sort((a, b) => a.localeCompare(b));
      lines.push(theme.tokens.dim(`  ${names.join(", ")}`));
    }
  }

  if (data.extensions.length > 0) {
    section("Extensions");
    if (expanded) {
      const sorted = [...data.extensions].sort((a, b) =>
        a.entryPath.localeCompare(b.entryPath),
      );
      for (const [origin, items] of groupBy(
        sorted,
        (e) => e.origin ?? "local",
      )) {
        lines.push(`  ${theme.tokens.accent(origin)}`);
        for (const item of items) {
          lines.push(
            theme.tokens.dim(
              `    ${displayPath(item.entryPath, data.workspace)}`,
            ),
          );
        }
      }
    } else {
      const ids = data.extensions
        .map((e) => e.id)
        .sort((a, b) => a.localeCompare(b));
      lines.push(theme.tokens.dim(`  ${ids.join(", ")}`));
    }
  }

  if (data.mcpServers.length > 0) {
    section("MCP");
    const sorted = [...data.mcpServers].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const status of sorted) {
      const line = mcpLine(status);
      lines.push(
        status.state === "failed"
          ? theme.tokens.error(`  ${line}`)
          : status.state === "needs_auth"
            ? theme.tokens.warning(`  ${line}`)
            : theme.tokens.dim(`  ${line}`),
      );
      if (expanded && status.tools.length > 0) {
        lines.push(theme.tokens.dim(`    ${status.tools.join(", ")}`));
      }
    }
  }

  pushIssues();
  return lines;
}

/** Startup block under the banner: what context, skills, prompts, extensions, and MCP servers loaded. */
export class StartupSummary implements Component {
  private theme: Theme;
  private data: StartupSummaryData | undefined;
  private mode: StartupSummaryMode = "compact";
  private expanded = false;
  private cachedWidth = -1;
  private cachedLines: string[] = [];

  constructor(theme: Theme) {
    this.theme = theme;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.invalidate();
  }

  setData(data: StartupSummaryData): void {
    this.data = data;
    this.invalidate();
  }

  setMode(mode: StartupSummaryMode): void {
    this.mode = mode;
    this.invalidate();
  }

  setExpanded(expanded: boolean): void {
    if (this.expanded === expanded) return;
    this.expanded = expanded;
    this.invalidate();
  }

  invalidate(): void {
    this.cachedWidth = -1;
    this.cachedLines = [];
  }

  render(width: number): string[] {
    if (!this.data || this.cachedWidth === width) return this.cachedLines;
    const w = Math.max(1, Math.floor(width));
    const raw = formatStartupSummary(this.data, this.theme, {
      mode: this.mode,
      expanded: this.expanded,
    });
    const lines: string[] = [];
    for (const line of raw) {
      for (const wrapped of wrapTextWithAnsi(line, w)) lines.push(wrapped);
    }
    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }
}
