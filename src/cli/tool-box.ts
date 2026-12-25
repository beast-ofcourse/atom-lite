import type {
  Component,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { fillBackground } from "./panel.js";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { DiffView } from "./diff-view.js";
import { darkTheme, type Theme } from "./theme.js";

export type ToolStatus = "running" | "done" | "error";

export interface ToolBoxOptions {
  id: string;
  name: string;
  args?: Record<string, unknown>;
  theme?: Theme;
}

export interface ToolResultOptions {
  isError?: boolean;
  diff?: string[];
}

const LIVE_TAIL_LINES = 8;
const EXPANDED_LINE_LIMIT = 600;
const LIVE_BUFFER_CHARS = 60_000;

interface CompactToolSpec {
  label: string;
  symbol: string;
}

const COMPACT_TOOLS: Record<string, CompactToolSpec> = {
  read: { label: "Read", symbol: "→" },
  grep: { label: "Grep", symbol: "✱" },
  glob: { label: "Glob", symbol: "✱" },
  websearch: { label: "WebSearch", symbol: "✱" },
  webfetch: { label: "WebFetch", symbol: "%" },
};

/** Tools that render as a single transcript line instead of a panel. */
export function isCompactTool(name: string): boolean {
  return Object.hasOwn(COMPACT_TOOLS, name);
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function stringArg(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim()
    ? singleLine(value)
    : undefined;
}

function numberArg(
  args: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function readTarget(args: Record<string, unknown>): string {
  const path = stringArg(args, "path") ?? "";
  const offset = numberArg(args, "offset");
  const limit = numberArg(args, "limit");
  if (offset !== undefined && offset < 0) return `${path}:${offset}`;
  const start = offset === undefined || offset === 0 ? undefined : offset;
  if (start !== undefined && limit !== undefined)
    return `${path}:${start}-${start + limit - 1}`;
  if (start !== undefined) return `${path}:${start}`;
  if (limit !== undefined) return `${path}:1-${limit}`;
  return path;
}

function grepMatchCount(
  args: Record<string, unknown>,
  lines: readonly string[],
): number {
  if (lines.length === 0 || (lines.length === 1 && lines[0] === "(no matches)"))
    return 0;
  const mode = args.output_mode;
  if (mode === "files_with_matches")
    return lines.filter((line) => line.length > 0).length;
  if (mode === "count") {
    return lines.reduce((sum, line) => {
      const count = Number(line.slice(line.lastIndexOf(":") + 1).trim());
      return Number.isFinite(count) ? sum + count : sum;
    }, 0);
  }
  return lines.filter((line) => /^.+?:\d+:/.test(line)).length;
}

function globFileCount(lines: readonly string[]): number {
  return lines.filter((line) => line.length > 0 && line !== "(no matches)")
    .length;
}

export interface CompactToolLine {
  symbol: string;
  label: string;
  detail: string;
}

export interface CompactToolResult {
  lines: readonly string[];
  isError: boolean;
}

/**
 * Head line for a compact tool call: symbol, display label and the arguments
 * that identify the call. Counts are appended only once a successful result
 * is known, so a running call never shows a stale or made-up number.
 */
export function formatCompactToolLine(
  name: string,
  args: Record<string, unknown> | undefined,
  result?: CompactToolResult,
): CompactToolLine | undefined {
  const spec = COMPACT_TOOLS[name];
  if (!spec) return undefined;
  const a = args ?? {};
  let detail = "";
  switch (name) {
    case "read":
      detail = readTarget(a);
      break;
    case "grep": {
      const pattern = stringArg(a, "pattern");
      const path = stringArg(a, "path");
      detail = pattern === undefined ? "" : JSON.stringify(pattern);
      if (path) detail += ` in ${path}`;
      if (result && !result.isError) {
        const count = grepMatchCount(a, result.lines);
        detail += ` (${count} ${count === 1 ? "match" : "matches"})`;
      }
      break;
    }
    case "glob": {
      const pattern = stringArg(a, "pattern");
      const path = stringArg(a, "path");
      detail = pattern === undefined ? "" : JSON.stringify(pattern);
      if (path) detail += ` in ${path}`;
      if (result && !result.isError) {
        const count = globFileCount(result.lines);
        detail += ` (${count} ${count === 1 ? "file" : "files"})`;
      }
      break;
    }
    case "websearch": {
      const query = stringArg(a, "query");
      detail = query === undefined ? "" : JSON.stringify(query);
      break;
    }
    case "webfetch":
      detail = stringArg(a, "url") ?? "";
      break;
  }
  return { symbol: spec.symbol, label: spec.label, detail };
}

/** A short, human-friendly summary of a tool call's arguments. */
export function formatToolArgs(
  name: string,
  args: Record<string, unknown> | undefined,
): string {
  const a = args ?? {};
  if (name === "question") {
    const questions = Array.isArray(a.questions) ? (a.questions as any[]) : [];
    if (questions.length === 0) return "";
    const first = questions[0];
    const header =
      typeof first?.header === "string" ? singleLine(first.header) : "";
    const text =
      typeof first?.question === "string" ? singleLine(first.question) : "";
    const label = header || text;
    if (questions.length === 1) {
      return label ? `question: ${label}` : "question";
    }
    return label
      ? `${questions.length} questions: ${label}`
      : `${questions.length} questions`;
  }
  if (name === "bash" && typeof a.command === "string") {
    return `$ ${singleLine(a.command)}`;
  }
  for (const key of ["path", "file", "file_path", "url", "query", "pattern"]) {
    const value = a[key];
    if (typeof value === "string" && value.trim()) {
      return `${key}: ${singleLine(value)}`;
    }
  }
  const json = singleLine(JSON.stringify(a));
  return json === "{}" ? "" : json;
}

function diffPath(
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (typeof args?.path === "string") return args.path;
  if (typeof args?.file === "string") return args.file;
  if (typeof args?.file_path === "string") return args.file_path;
  return undefined;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function tail<T>(items: T[], count: number): T[] {
  return items.length <= count ? items : items.slice(items.length - count);
}

/**
 * A boxed tool call on pi's tool surface: neutral while running, dark green
 * when done, dark red on error. The title stays neutral and output is muted,
 * so status reads from the surface without a saturated wash over the text.
 */
export class ToolBox implements Component {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown> | undefined;
  private theme: Theme;
  status: ToolStatus = "running";
  private expanded = false;
  private outputLines: string[] = [];
  private diffLines: string[] | undefined;
  private diffView: DiffView | undefined;
  private liveBuffer = "";
  private subagentTaskId?: string;
  private startedAt = Date.now();
  private finishedAt: number | undefined;
  /**
   * Bumped on every in-place mutation (live output append, result set,
   * expansion toggle). Rendering is expensive on large transcripts — the
   * caller invalidates the whole container at streaming frequency — so the
   * rendered lines are cached per width and dropped when the version or the
   * width changes.
   */
  private renderVersion = 0;
  private cachedRender: {
    version: number;
    width: number;
    lines: string[];
  } | null = null;

  constructor(options: ToolBoxOptions) {
    this.id = options.id;
    this.name = options.name;
    this.args = options.args;
    this.theme = options.theme ?? darkTheme;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.diffView?.setTheme(theme);
    this.diffView?.setBackground(this.background());
    this.renderVersion++;
  }

  setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    this.renderVersion++;
  }

  toggleExpanded(): boolean {
    this.expanded = !this.expanded;
    this.renderVersion++;
    return this.expanded;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.button !== "left") return undefined;
    if (event.type === "press") return { handled: true, capture: true };
    if (event.type === "click") {
      this.toggleExpanded();
      return { handled: true };
    }
    return undefined;
  }

  get isExpanded(): boolean {
    return this.expanded;
  }

  setSubagentTaskId(taskId: string): void {
    this.subagentTaskId = taskId;
  }

  getSubagentTaskId(): string | undefined {
    return this.subagentTaskId;
  }

  setResult(content: string, options: ToolResultOptions = {}): void {
    this.status = options.isError ? "error" : "done";
    this.finishedAt = Date.now();
    this.liveBuffer = "";
    this.diffLines = Array.isArray(options.diff) ? options.diff : undefined;
    this.outputLines = this.diffLines ? [] : content.split("\n");
    if (this.diffLines) {
      this.diffView = new DiffView({
        lines: this.diffLines,
        theme: this.theme,
        background: this.background(),
        path: diffPath(this.args),
      });
    } else {
      this.diffView = undefined;
    }
    this.renderVersion++;
  }

  appendDiff(lines: readonly string[]): void {
    if (this.status !== "running" || lines.length === 0) return;
    if (!this.diffLines || !this.diffView) {
      this.diffLines = [];
      this.diffView = new DiffView({
        lines: [],
        theme: this.theme,
        background: this.background(),
        path: diffPath(this.args),
      });
    }
    this.diffLines.push(...lines);
    this.diffView.appendLines(lines);
    this.renderVersion++;
  }

  appendLive(text: string): void {
    this.liveBuffer += text;
    this.renderVersion++;
    // The completed result carries the full, capped output. Keep the live view
    // bounded so a chatty command cannot pin arbitrarily much text in memory.
    if (this.liveBuffer.length > LIVE_BUFFER_CHARS) {
      this.liveBuffer = this.liveBuffer.slice(-LIVE_BUFFER_CHARS);
    }
  }

  setLiveOutput(text: string): void {
    this.liveBuffer =
      text.length > LIVE_BUFFER_CHARS ? text.slice(-LIVE_BUFFER_CHARS) : text;
    this.renderVersion++;
  }

  setLiveDiff(lines: readonly string[]): void {
    if (this.status !== "running") return;
    this.diffLines = [...lines];
    this.diffView = new DiffView({
      lines: this.diffLines,
      theme: this.theme,
      background: this.background(),
      path: diffPath(this.args),
    });
    this.renderVersion++;
  }

  invalidate(): void {
    // The render cache is keyed by renderVersion + width; callers bump the
    // version through the mutation methods. Nothing else to clear here.
  }

  render(width: number): string[] {
    const cached = this.cachedRender;
    if (
      cached &&
      cached.version === this.renderVersion &&
      cached.width === width
    ) {
      return cached.lines;
    }
    const lines = this.renderUncached(width);
    this.cachedRender = { version: this.renderVersion, width, lines };
    return lines;
  }

  private renderUncached(width: number): string[] {
    const w = Math.max(8, Math.floor(width));
    const compact = formatCompactToolLine(
      this.name,
      this.args,
      this.status === "running"
        ? undefined
        : { lines: this.outputLines, isError: this.status === "error" },
    );
    if (compact) return this.renderCompact(compact, w);

    const tokens = this.theme.tokens;
    const bg = this.background();
    const fill = (line: string): string => fillBackground(line, w, bg);

    const lines: string[] = [];
    lines.push(fill(` ${tokens.text(this.title())}`));
    lines.push(fill(""));

    const preview = formatToolArgs(this.name, this.args);
    if (preview) {
      for (const line of wrapTextWithAnsi(preview, w - 2)) {
        lines.push(fill(` ${tokens.dim(line)}`));
      }
      lines.push(fill(""));
    }

    if (this.status === "running" && !this.liveBuffer && !this.diffLines) {
      lines.push(fill(` ${tokens.dim("waiting for output…")}`));
      lines.push(fill(""));
    }

    if (this.diffLines && this.diffView) {
      lines.push(...this.diffView.render(w));
    } else {
      const output = this.renderedOutput();
      if (output.length > 0) {
        lines.push(...this.renderOutput(output, w, fill));
      }
    }
    lines.push(fill(""));
    lines.push("");
    return lines;
  }

  private renderCompact(line: CompactToolLine, width: number): string[] {
    const tokens = this.theme.tokens;
    const statusStyle =
      this.status === "error"
        ? tokens.error
        : this.status === "running"
          ? tokens.accent
          : tokens.success;
    const head = statusStyle(`${line.symbol} ${line.label}`);
    const detail = line.detail ? ` ${tokens.dim(line.detail)}` : "";
    const lines = wrapTextWithAnsi(`${head}${detail}`, width);
    if (this.expanded) lines.push(...this.renderedOutput());
    return lines;
  }

  /** Background for the box body: pi's tool surface for the current status. */
  private background(): string {
    const backgrounds = this.theme.backgrounds;
    if (this.status === "error") return backgrounds.toolError;
    if (this.status === "running") return backgrounds.toolPending;
    return backgrounds.toolSuccess;
  }

  private title(): string {
    const tag = this.args?.background ? " · background" : "";
    if (this.status === "running") {
      return `◌ ${this.name}${tag} · running`;
    }
    const elapsed = formatDuration(
      (this.finishedAt ?? Date.now()) - this.startedAt,
    );
    return `${this.status === "error" ? "✗" : "✓"} ${this.name}${tag} · ${elapsed}`;
  }

  private renderedOutput(): string[] {
    if (this.status === "running") {
      if (!this.liveBuffer) return [];
      const live = this.liveBuffer.replace(/\r/g, "").split("\n");
      const visible = tail(live, LIVE_TAIL_LINES);
      if (live.length > visible.length) {
        return [
          this.theme.tokens.dim(
            `… ${live.length - visible.length} earlier lines`,
          ),
          ...visible,
        ];
      }
      return visible;
    }

    if (!this.expanded) {
      return [
        this.theme.tokens.dim(
          `(${this.outputLines.length} lines · ctrl+o or click to expand)`,
        ),
      ];
    }
    if (this.outputLines.length > EXPANDED_LINE_LIMIT) {
      const shown = this.outputLines.slice(0, EXPANDED_LINE_LIMIT);
      return [
        ...shown,
        this.theme.tokens.dim(
          `… ${this.outputLines.length - EXPANDED_LINE_LIMIT} more lines hidden`,
        ),
      ];
    }
    return this.outputLines;
  }

  private renderOutput(
    output: string[],
    width: number,
    fill: (line: string) => string,
  ): string[] {
    const w = Math.max(8, Math.floor(width));
    const tokens = this.theme.tokens;
    const label = this.status === "running" ? "output · live" : "output";
    const lines: string[] = [];
    lines.push(fill(` ${tokens.dim(label)}`));
    for (const raw of output) {
      const content = raw.length === 0 ? "" : raw;
      for (const line of wrapTextWithAnsi(content, w - 2)) {
        lines.push(fill(` ${tokens.dim(line)}`));
      }
    }
    return lines;
  }
}
