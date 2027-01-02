import type {
  AgentEvent,
  AgentRuntimeOptions,
  AgentSession,
  SessionEventLike,
} from "./types.js";
import type { ToolCall } from "../types.js";
import type {
  Tool,
  ToolContext,
  ToolResult,
  ToolSearchOutcome,
} from "../tools/types.js";
import { createCodeModeTool } from "../tools/codemode.js";
import {
  normalizeCodeModeSurface,
  selectBashOnlyTools,
  selectProviderTools,
  type CodeModeSurface,
} from "../codemode/selection.js";
import {
  rankEntries,
  searchWords,
  splitWords,
  type RankEntry,
} from "../codemode/ranking.js";
import { effectiveExposure, isLoadableExposure } from "../tools/exposure.js";
import {
  disabledToolsHint,
  enabledToolsHint,
  toolDisabledMessage,
} from "../tools/user-disabled.js";
import {
  firstInvalidParameterName,
  toolParameterEntries,
  type ToolParameterEntry,
} from "../tools/tool-parameters.js";
import { executeToolBatch } from "../runtime/scheduler.js";
import { resolveShellToolName } from "../runtime/modes.js";
import {
  matchDisabledAlias,
  repairToolInput,
  resolveToolAlias,
  withToolRepairNote,
} from "../runtime/tool-input-repair.js";
import type { LockManager } from "../runtime/locks.js";
import type { ToolVia } from "../telemetry/events.js";
import type { AtomEvent } from "../extensions/types.js";

/** Optional handler probe a dispatch function may carry so callers can skip
 * wrapping entirely when no extension handles an event. */
export interface ExtensionDispatchProbe {
  hasHandler?: (event: AtomEvent) => boolean;
}

export type ExtensionDispatchFn = ((
  event: AtomEvent,
  payload: unknown,
) => Promise<unknown[]> | unknown[]) &
  ExtensionDispatchProbe;

export type DispatchDecision = {
  continue?: unknown;
  block?: unknown;
  terminate?: unknown;
  input?: unknown;
};

/** Host surface required by `createCodeModeTool`. */
export interface CodeModeHost {
  getCodeModeContext(): ToolContext | null;
  runToolForCodeMode(
    name: string,
    input: unknown,
    cmContext: { key: string },
    atomContext: ToolContext,
    parentCallId?: string,
  ): Promise<unknown>;
  getDisabledTools(): string[];
  isToolDisabled(name: string): boolean;
  setCodeModeCatalog(text: string | null): void;
  codeModeSurface(): CodeModeSurface;
}

export interface ToolCatalogOptions {
  tools: Tool[];
  codeMode?: AgentRuntimeOptions["codeMode"];
  bashOnly?: boolean;
  disabledTools?: Iterable<string>;
  getDisabledTools?: () => readonly string[];
  hasQuestions: () => boolean;
  lockManager: LockManager;
  bashConcurrency: "serial" | "parallel";
  extensionDispatch?: ExtensionDispatchFn;
  emitEvent: (event: AgentEvent) => void;
  onToolTokenOverheadChanged?: (tokens: number) => void;
  onPromptSuffixChanged?: (suffix: string | null) => void;
  onToolRunTelemetry?: (
    name: string,
    isError: boolean | undefined,
    durationMs: number,
    via: ToolVia,
  ) => void;
  getCurrentSession?: () => Pick<AgentSession, "appendEvent"> | undefined;
  /** Optional Code Mode host override; defaults to this `ToolCatalog` instance. */
  codeModeHost?: CodeModeHost;
}

export class ToolCatalog implements CodeModeHost {
  private tools: Tool[];
  private toolMap: Map<string, Tool> = new Map();
  private codeModeOptionsValue: AgentRuntimeOptions["codeMode"];
  private bashOnly: boolean;
  private codeModeCatalog: string | null = null;
  private codeModeContext: ToolContext | null = null;
  private loadedToolNames = new Set<string>();
  private disabledToolNames: Set<string>;
  private previousDisabledTools: string[] | null = null;
  private pendingEnabledTools = new Set<string>();
  private getDisabledToolsExternal: (() => readonly string[]) | undefined;
  private hasQuestions: () => boolean;
  private lockManager: LockManager;
  private bashConcurrency: "serial" | "parallel";
  private extensionDispatch: ExtensionDispatchFn | undefined;
  private emitEvent: (event: AgentEvent) => void;
  private onToolTokenOverheadChanged: ((tokens: number) => void) | undefined;
  private onPromptSuffixChanged: ((suffix: string | null) => void) | undefined;
  private onToolRunTelemetry:
    | ((
        name: string,
        isError: boolean | undefined,
        durationMs: number,
        via: ToolVia,
      ) => void)
    | undefined;
  private getCurrentSession:
    (() => Pick<AgentSession, "appendEvent"> | undefined) | undefined;
  private codeModeHost: CodeModeHost;
  private pendingToolChangeDetail: string | undefined;
  private toolsetVersion = 0;
  private toolDefinitionTokens = 0;
  private providerToolsCache: {
    version: number;
    surface: CodeModeSurface;
    availability: string;
    source: Tool[];
    tools: Tool[];
  } | null = null;
  private dispatchToolMapCache: {
    version: number;
    toolMap: Map<string, Tool>;
    map: Map<string, Tool>;
  } | null = null;

  constructor(options: ToolCatalogOptions) {
    this.codeModeOptionsValue = options.codeMode;
    this.bashOnly = options.bashOnly === true;
    this.disabledToolNames = new Set(options.disabledTools ?? []);
    this.getDisabledToolsExternal = options.getDisabledTools;
    this.hasQuestions = options.hasQuestions;
    this.lockManager = options.lockManager;
    this.bashConcurrency = options.bashConcurrency;
    this.extensionDispatch = options.extensionDispatch;
    this.emitEvent = options.emitEvent;
    this.onToolTokenOverheadChanged = options.onToolTokenOverheadChanged;
    this.onPromptSuffixChanged = options.onPromptSuffixChanged;
    this.onToolRunTelemetry = options.onToolRunTelemetry;
    this.getCurrentSession = options.getCurrentSession;
    this.codeModeHost = options.codeModeHost ?? this;
    this.tools = options.tools;
    this.setTools(options.tools);
  }

  /** Replace the toolset, e.g. after MCP discovery or a list_changed refresh. */
  setTools(tools: Tool[]): void {
    const baseTools = tools.filter(
      (tool) => tool.definition.name !== "execute",
    );
    const scriptTools = baseTools.filter(
      (tool) => !this.isToolDisabled(tool.definition.name),
    );
    if (
      this.codeModeOptionsValue?.enabled !== false &&
      baseTools.length > 0 &&
      !this.isToolDisabled("execute")
    ) {
      const codeModeTool = createCodeModeTool(
        this.codeModeHost as unknown as Parameters<
          typeof createCodeModeTool
        >[0],
        scriptTools,
        this.codeModeOptionsValue,
        this.loadedToolNames,
      );
      this.tools = [...baseTools, codeModeTool];
      this.toolMap = new Map(this.tools.map((t) => [t.definition.name, t]));
    } else {
      this.tools = [...baseTools];
      this.toolMap = new Map(this.tools.map((t) => [t.definition.name, t]));
      this.setCodeModeCatalog(null);
    }
    this.refreshToolTokenOverhead();
  }

  getTools(): Tool[] {
    return this.tools;
  }

  getToolMap(): Map<string, Tool> {
    return this.toolMap;
  }

  getToolsetVersion(): number {
    return this.toolsetVersion;
  }

  getToolDefinitionTokens(): number {
    return this.toolDefinitionTokens;
  }

  /** Sorted snapshot of the user-disabled tool names. */
  getDisabledTools(): string[] {
    const names = this.getDisabledToolsExternal?.() ?? this.disabledToolNames;
    return [...new Set(names)].sort();
  }

  /** True when the user disabled this tool through /tools. */
  isToolDisabled(name: string): boolean {
    if (this.getDisabledToolsExternal) {
      return this.getDisabledToolsExternal().includes(name);
    }
    return this.disabledToolNames.has(name);
  }

  /** Replace the user-disabled set; rebuilds the toolset on the next request. */
  setDisabledTools(names: Iterable<string>): void {
    this.disabledToolNames = new Set(names);
    this.setTools(this.tools);
  }

  /**
   * Model-facing hint naming user-disabled tools plus a one-shot notice for
   * tools the user just re-enabled. Rendered per request from live state, never
   * persisted to the session or shown in the transcript.
   */
  computeDisabledToolHints(): {
    disabledTools: string | null;
    enabledTools: string | null;
  } {
    const disabled = this.getDisabledTools();
    if (this.previousDisabledTools !== null) {
      const current = new Set(disabled);
      for (const name of this.previousDisabledTools) {
        if (!current.has(name)) this.pendingEnabledTools.add(name);
      }
      for (const name of this.pendingEnabledTools) {
        if (current.has(name)) this.pendingEnabledTools.delete(name);
      }
    }
    this.previousDisabledTools = disabled;
    return {
      disabledTools: disabledToolsHint(disabled),
      enabledTools: enabledToolsHint(this.pendingEnabledTools),
    };
  }

  /** Clear the one-shot re-enabled tools hint after a build consumes it. */
  consumeEnabledToolsHint(): void {
    this.pendingEnabledTools.clear();
  }

  setBashOnly(enabled: boolean): void {
    const next = enabled === true;
    if (this.bashOnly === next) return;
    this.bashOnly = next;
    this.applyCodeModeCatalog();
    this.pendingToolChangeDetail = "bash-only";
    this.refreshToolTokenOverhead();
  }

  getBashOnly(): boolean {
    return this.bashOnly;
  }

  codeModeSurface(): CodeModeSurface {
    if (this.codeModeOptionsValue?.enabled === false) return "direct";
    return normalizeCodeModeSurface(this.codeModeOptionsValue?.mode);
  }

  /** Switch the Code Mode surface live; rebuilds the toolset so the
   * catalog suffix and provider tool list follow on the next turn. */
  setCodeModeMode(mode: CodeModeSurface): void {
    this.codeModeOptionsValue = {
      ...(this.codeModeOptionsValue ?? {}),
      enabled: true,
      mode,
    };
    this.setTools(this.tools);
  }

  /** Code Mode catalog block appended to the system prompt (null clears it). */
  setCodeModeCatalog(text: string | null): void {
    this.codeModeCatalog = text;
    this.applyCodeModeCatalog();
  }

  applyCodeModeCatalog(): void {
    this.onPromptSuffixChanged?.(this.bashOnly ? null : this.codeModeCatalog);
  }

  getCodeModeContext(): ToolContext | null {
    return this.codeModeContext;
  }

  setCodeModeContext(ctx: ToolContext | null): void {
    this.codeModeContext = ctx;
  }

  getLoadedTools(): ReadonlySet<string> {
    return this.loadedToolNames;
  }

  activateTools(names: readonly string[]): string[] {
    const added: string[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (this.loadedToolNames.has(name)) continue;
      if (this.isToolDisabled(name)) continue;
      const tool = this.toolMap.get(name);
      if (!tool) continue;
      if (!isLoadableExposure(effectiveExposure(tool))) continue;
      added.push(name);
    }
    if (added.length === 0) return [];
    for (const name of added) this.loadedToolNames.add(name);
    this.getCurrentSession?.()?.appendEvent?.({
      type: "tool_loaded",
      names: [...added],
    });
    this.pendingToolChangeDetail = "tool_search";
    // setTools rebuilds the Code Mode tool against the new loaded set and
    // bumps toolsetVersion, invalidating the provider and dispatch caches.
    this.setTools(this.tools);
    return added;
  }

  searchAndActivateTools(query: string, limit: number): ToolSearchOutcome {
    const providerToolNames = new Set(
      this.providerTools().map((tool) => tool.definition.name),
    );
    const candidates = this.tools.filter((tool) => {
      if (this.isToolDisabled(tool.definition.name)) return false;
      if (!isLoadableExposure(effectiveExposure(tool))) return false;
      return !providerToolNames.has(tool.definition.name);
    });
    const entries = candidates.map((tool, position) => {
      const name = tool.definition.name;
      const segments = name
        .split(/\.|__/)
        .filter((segment) => segment.length > 0);
      const localName = segments.at(-1) ?? name;
      const parameterEntries = toolParameterEntries(tool);
      const entry: RankEntry & {
        tool: Tool;
        parameterEntries: ToolParameterEntry[];
      } = {
        key: name,
        name: localName,
        position,
        nameLength: splitWords(localName).length,
        tool,
        parameterEntries,
        text: () => ({
          namespace: segments.slice(0, -1),
          name: [localName],
          description: [tool.definition.description],
          parameters: parameterEntries.flatMap((parameter) =>
            parameter.description === undefined
              ? [parameter.name]
              : [parameter.name, parameter.description],
          ),
          namespaceDescription: tool.mcpServer?.description
            ? [tool.mcpServer.description]
            : [],
        }),
      };
      return entry;
    });
    const trimmedQuery = query.trim();
    const hasTerms = searchWords(trimmedQuery).length > 0;
    let ranked: typeof entries;
    if (hasTerms) {
      ranked = rankEntries(entries, trimmedQuery, entries);
    } else {
      const normalized = trimmedQuery.toLowerCase();
      ranked = entries
        .filter(
          (entry) =>
            entry.name.toLowerCase() === normalized ||
            entry.key.toLowerCase() === normalized,
        )
        .sort((left, right) =>
          left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
        );
    }
    if (ranked.length === 0) return { loaded: [], skipped: [] };
    const skipped: ToolSearchOutcome["skipped"] = [];
    const selected: Array<{ name: string; description: string }> = [];
    for (const entry of ranked) {
      if (selected.length >= limit) break;
      const invalidParameter = firstInvalidParameterName(
        entry.parameterEntries,
      );
      if (invalidParameter !== undefined) {
        skipped.push({ name: entry.key, parameter: invalidParameter });
        continue;
      }
      selected.push({
        name: entry.key,
        description: entry.tool.definition.description,
      });
    }
    const added = new Set(
      this.activateTools(selected.map((entry) => entry.name)),
    );
    const loaded = selected
      .filter((entry) => added.has(entry.name))
      .map((entry) => ({
        name: entry.name,
        description: entry.description,
      }));
    return { loaded, skipped };
  }

  /**
   * Rebuild the loaded-tool set from `tool_loaded` events on the active path.
   * Sessions without an active-path projection keep the current set.
   */
  restoreLoadedTools(events: readonly SessionEventLike[] | undefined): void {
    if (!events) return;
    const next = new Set<string>();
    for (const event of events) {
      if (event?.type !== "tool_loaded") continue;
      const names = (event as { names?: unknown }).names;
      if (!Array.isArray(names)) continue;
      for (const name of names) {
        if (typeof name === "string" && name) next.add(name);
      }
    }
    if (
      next.size === this.loadedToolNames.size &&
      [...next].every((name) => this.loadedToolNames.has(name))
    ) {
      return;
    }
    this.loadedToolNames.clear();
    for (const name of next) this.loadedToolNames.add(name);
    this.setTools(this.tools);
  }

  /** Tools offered to the model directly; hidden tools stay callable from Code Mode scripts. */
  providerTools(): Tool[] {
    const surface = this.codeModeSurface();
    const availability = this.toolAvailabilityKey();
    const cache = this.providerToolsCache;
    if (
      cache &&
      cache.version === this.toolsetVersion &&
      cache.surface === surface &&
      cache.availability === availability &&
      cache.source === this.tools
    ) {
      return cache.tools;
    }
    const tools = this.selectOfferedTools(this.tools, surface).filter((tool) =>
      this.toolAvailable(tool.definition.name),
    );
    this.providerToolsCache = {
      version: this.toolsetVersion,
      surface,
      availability,
      source: this.tools,
      tools,
    };
    return tools;
  }

  selectOfferedTools(tools: Tool[], surface: CodeModeSurface): Tool[] {
    return this.bashOnly
      ? selectBashOnlyTools(tools)
      : selectProviderTools(tools, surface, this.loadedToolNames);
  }

  /**
   * The question bridge exists only in interactive clients. The goal tool
   * stays advertised for the whole session: hiding it until a goal exists
   * would rewrite the leading tool declaration mid-session and invalidate
   * the cached prefix. Calling it without a goal returns GOAL_NOT_SET.
   */
  toolAvailable(name: string): boolean {
    if (this.isToolDisabled(name)) return false;
    if (name === "question") return this.hasQuestions();
    return true;
  }

  private toolAvailabilityKey(): string {
    return `${this.hasQuestions() ? "ask" : ""}|${this.getDisabledTools().join(",")}`;
  }

  /** Raw extension dispatch function passed at construction, if any. */
  getExtensionDispatch(): ExtensionDispatchFn | undefined {
    return this.extensionDispatch;
  }

  /** Whether the configured dispatch has a handler for `event`. Absent a
   * handler probe on the dispatch function, assume yes and let the call
   * itself take the fast path. */
  extensionHasHandler(event: AtomEvent): boolean {
    const dispatch = this.extensionDispatch;
    if (!dispatch) return false;
    return dispatch.hasHandler ? dispatch.hasHandler(event) : true;
  }

  dispatchExtension(
    event: AtomEvent,
    payload: unknown,
  ): Promise<unknown[]> | unknown[] | undefined {
    if (!this.extensionDispatch || !this.extensionHasHandler(event)) {
      return undefined;
    }
    return this.extensionDispatch(event, payload);
  }

  /** Tool map emitting tool_execution_start/end, memoized per toolset
   * version. Returns the bare tool map when dispatch cannot observe
   * executions, so no wrappers are built in that case. */
  dispatchToolMap(): Map<string, Tool> {
    if (
      !this.extensionDispatch ||
      (!this.extensionHasHandler("tool_execution_start") &&
        !this.extensionHasHandler("tool_execution_end"))
    ) {
      return this.toolMap;
    }
    const cache = this.dispatchToolMapCache;
    if (
      cache &&
      cache.version === this.toolsetVersion &&
      cache.toolMap === this.toolMap
    ) {
      return cache.map;
    }
    const wrapped = new Map(this.toolMap);
    for (const [name, tool] of this.toolMap) {
      wrapped.set(name, {
        ...tool,
        execute: async (call: ToolCall, ctx2: ToolContext) => {
          await this.dispatchExtension("tool_execution_start", {
            type: "tool_execution_start",
            toolCallId: call.id,
            name: call.name,
            args: call.arguments,
          });
          let result: ToolResult;
          try {
            result = await tool.execute(call, ctx2);
          } catch (err) {
            result = {
              toolCallId: call.id,
              name: call.name,
              content: `COMMAND_FAILED: ${err instanceof Error ? err.message : String(err)}`,
              isError: true,
            };
          }
          await this.dispatchExtension("tool_execution_end", {
            type: "tool_execution_end",
            toolCallId: call.id,
            name: call.name,
            result,
            isError: result?.isError,
          });
          return result;
        },
      });
    }
    this.dispatchToolMapCache = {
      version: this.toolsetVersion,
      toolMap: this.toolMap,
      map: wrapped,
    };
    return wrapped;
  }

  directCallToolMap(): Map<string, Tool> {
    const wrapped = this.dispatchToolMap();
    const visible = new Map<string, Tool>();
    const bashOnlyShell = this.bashOnly
      ? resolveShellToolName(wrapped.keys())
      : undefined;
    for (const [name, tool] of wrapped) {
      if (name === bashOnlyShell) {
        visible.set(name, tool);
        continue;
      }
      const exposure = effectiveExposure(tool);
      if (exposure === "hidden") continue;
      if (isLoadableExposure(exposure) && !this.loadedToolNames.has(name)) {
        continue;
      }
      visible.set(name, tool);
    }
    return visible;
  }

  /**
   * MCP servers not fully direct, with the mechanism that reaches their tools.
   * Direct surface only: hybrid/execute cover hidden tools in the Code Mode catalog.
   */
  renderMcpServerList(): string | null {
    if (this.codeModeSurface() !== "direct") return null;
    const servers = new Map<
      string,
      { description?: string; deferred: boolean; codemode: boolean }
    >();
    for (const tool of this.tools) {
      const metadata = tool.mcpServer;
      if (!metadata || this.isToolDisabled(tool.definition.name)) continue;
      const exposure = effectiveExposure(tool);
      const server = servers.get(metadata.name) ?? {
        deferred: false,
        codemode: false,
      };
      if (server.description === undefined && metadata.description) {
        server.description = metadata.description;
      }
      if (exposure === "deferred") server.deferred = true;
      else if (exposure === "codemode") server.codemode = true;
      servers.set(metadata.name, server);
    }
    const lines: string[] = [];
    const ordered = [...servers.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const [name, server] of ordered) {
      const mechanisms: string[] = [];
      if (server.deferred) mechanisms.push("tool_search");
      if (server.codemode) mechanisms.push("codemode");
      if (mechanisms.length === 0) continue;
      const stripped = (server.description ?? "")
        .trim()
        .replace(/\.+$/, "")
        .trim();
      const description = stripped || `MCP server ${name}`;
      lines.push(`- mcp__${name} (${mechanisms.join(", ")}): ${description}.`);
    }
    return lines.length > 0 ? `MCP servers:\n${lines.join("\n")}` : null;
  }

  /**
   * Full MCP server instructions for servers with at least one reachable
   * tool, with the Code Mode path hint for script-reachable servers.
   */
  renderMcpInstructions(): string | null {
    const servers = new Map<
      string,
      { instructions: string; codeModePath?: string }
    >();
    for (const tool of this.tools) {
      const metadata = tool.mcpServer;
      if (!metadata?.instructions) continue;
      if (this.isToolDisabled(tool.definition.name)) continue;
      const exposure = effectiveExposure(tool);
      if (exposure === "hidden") continue;
      const entry = servers.get(metadata.name) ?? {
        instructions: metadata.instructions,
      };
      if (
        entry.codeModePath === undefined &&
        (exposure === "codemode" || exposure === "deferred")
      ) {
        const segments = tool.definition.name.split(/\.|__/).filter(Boolean);
        if (segments.length >= 3) {
          entry.codeModePath = `tools.${segments.join(".")}`;
        }
      }
      servers.set(metadata.name, entry);
    }
    if (servers.size === 0) return null;
    const ordered = [...servers.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const blocks = ordered.map(([name, entry]) => {
      const hint = entry.codeModePath
        ? `\nCall its tools through execute at ${entry.codeModePath}.`
        : "";
      return `<server name="${name}">\n<instructions>\n${entry.instructions}\n</instructions>${hint}\n</server>`;
    });
    return `<mcp_instructions>\n${blocks.join("\n")}\n</mcp_instructions>`;
  }

  getPendingToolChangeDetail(): string | undefined {
    return this.pendingToolChangeDetail;
  }

  clearPendingToolChangeDetail(): void {
    this.pendingToolChangeDetail = undefined;
  }

  setPendingToolChangeDetail(detail: string | undefined): void {
    this.pendingToolChangeDetail = detail;
  }

  async runToolForCodeMode(
    name: string,
    input: unknown,
    cmContext: { key: string },
    atomContext: ToolContext,
    parentCallId?: string,
  ): Promise<unknown> {
    const disabledName = matchDisabledAlias(name, (candidate) =>
      this.isToolDisabled(candidate),
    );
    if (disabledName) {
      throw new Error(toolDisabledMessage(disabledName));
    }
    let tool = this.toolMap.get(name);
    let resolvedName = name;
    let aliasedFrom: string | undefined;
    if (!tool) {
      const alias = resolveToolAlias(name, this.toolMap);
      if (!alias) {
        throw new Error(`TOOL_NOT_FOUND: ${name}`);
      }
      if (this.isToolDisabled(alias.name)) {
        throw new Error(toolDisabledMessage(alias.name));
      }
      tool = alias.tool;
      resolvedName = alias.name;
      aliasedFrom = name;
    }
    // Inner ids namespaced under the parent `execute` call; can never
    // collide with direct-call ids.
    const innerId = parentCallId
      ? `${parentCallId}::inner::${cmContext.key}`
      : cmContext.key;
    const call: ToolCall = {
      id: innerId,
      name: resolvedName,
      arguments: (input ?? {}) as Record<string, unknown>,
    };
    // Arguments exactly as the model supplied them (before any rewriting).
    const modelArgs = { ...call.arguments };
    const payload = {
      type: "tool_call",
      toolCallId: call.id,
      name,
      input: call.arguments,
    };
    const emitInnerStart = async () => {
      this.emitEvent({
        type: "tool_call",
        id: innerId,
        name,
        args: { ...modelArgs },
      });
      await this.dispatchExtension("tool_execution_start", {
        type: "tool_execution_start",
        toolCallId: innerId,
        name,
        args: { ...modelArgs },
      });
    };
    const emitInnerEnd = async (
      result: {
        content: string;
        isError?: boolean;
        diff?: string[];
        details?: unknown;
      },
      isError: boolean,
    ) => {
      this.emitEvent({
        type: "tool_result",
        toolCallId: innerId,
        name,
        content: result.content,
        isError,
        diff: result.diff,
        details: result.details,
      });
      await this.dispatchExtension("tool_execution_end", {
        type: "tool_execution_end",
        toolCallId: innerId,
        name,
        result,
        isError,
      });
    };
    await emitInnerStart();
    const dispatchResults = await this.dispatchExtension("tool_call", payload);
    // In-place payload mutation and returned `input` both rewrite the inner call.
    if (payload.input && payload.input !== call.arguments) {
      call.arguments = payload.input as Record<string, unknown>;
    }
    // An extension's block decision applies inside scripts too; the tool
    // never runs and the script fails with the block reason.
    let blocked = false;
    let blockReason = "blocked by extension";
    for (const r of dispatchResults ?? []) {
      if (r && typeof r === "object") {
        const decision = r as DispatchDecision;
        if (decision.block) {
          blocked = true;
          if (typeof decision.block === "string") blockReason = decision.block;
        }
        if (decision.input) {
          call.arguments = decision.input as Record<string, unknown>;
        }
      }
    }
    if (blocked) {
      await emitInnerEnd({ content: blockReason, isError: true }, true);
      throw new Error(blockReason);
    }
    const repairedArgs = repairToolInput(
      call.arguments,
      tool.definition.parameters,
    );
    if (
      repairedArgs !== null &&
      typeof repairedArgs === "object" &&
      !Array.isArray(repairedArgs)
    ) {
      call.arguments = repairedArgs as Record<string, unknown>;
    }
    const innerStartedAt = Date.now();
    const results = await executeToolBatch(
      [call],
      new Map([[resolvedName, tool]]),
      // The runtime flag is current state: a detached script started before a
      // toggle must still see the bash-only gate.
      {
        ...atomContext,
        bashOnly: atomContext.bashOnly === true || this.bashOnly,
      },
      1,
      atomContext.signal,
      this.lockManager,
      this.bashConcurrency,
    );
    const result = results[0];
    if (aliasedFrom) {
      result.content = withToolRepairNote(result.content, aliasedFrom, {
        codeMode: true,
      });
    }
    this.onToolRunTelemetry?.(
      result.name,
      result.isError,
      Date.now() - innerStartedAt,
      "codemode",
    );
    const resultPayload = {
      type: "tool_result",
      toolCallId: result.toolCallId,
      name: result.name,
      content: result.content,
      details: result.details,
      structuredContent: result.structuredContent,
      isError: result.isError,
      usage: result.usage,
    };
    await this.dispatchExtension("tool_result", resultPayload);
    result.content = resultPayload.content ?? result.content;
    result.isError = resultPayload.isError ?? result.isError;
    result.structuredContent =
      resultPayload.structuredContent ?? result.structuredContent;
    await emitInnerEnd(
      {
        content: result.content,
        isError: result.isError,
        diff: result.diff,
        details: result.details,
      },
      result.isError === true,
    );
    if (result.images && atomContext.codeModeImages) {
      atomContext.codeModeImages.push(...result.images);
    }
    if (result.isError) {
      throw new Error(result.content);
    }
    if (result.structuredContent !== undefined) {
      return result.structuredContent;
    }
    try {
      return JSON.parse(result.content);
    } catch {
      return result.content;
    }
  }

  private refreshToolTokenOverhead(): void {
    let overhead = 0;
    let definitionTokens = 0;
    const allCounted = this.bashOnly
      ? selectBashOnlyTools(this.tools ?? [])
      : (this.tools ?? []);
    const counted = allCounted.filter(
      (tool) => !this.isToolDisabled(tool.definition.name),
    );
    for (const tool of counted) {
      const definition = tool.definition;
      if (definition != null) {
        try {
          const tokens = Math.ceil(JSON.stringify(definition).length / 4);
          overhead += tokens;
          definitionTokens += tokens;
        } catch {
          // An unserializable definition contributes no overhead.
        }
      } else {
        try {
          overhead += Math.ceil(JSON.stringify(tool).length / 4);
        } catch {
          // As above.
        }
        try {
          definitionTokens += Math.ceil(JSON.stringify(definition).length / 4);
        } catch {
          // Timing attribution counted nothing for a missing definition.
        }
      }
    }
    this.toolDefinitionTokens = definitionTokens;
    this.toolsetVersion += 1;
    this.onToolTokenOverheadChanged?.(overhead);
  }
}
