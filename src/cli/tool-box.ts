import type {
  Component,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { fillBackground, panelBackground } from "./panel.js";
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

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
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
 * A boxed tool call on the shared neutral panel background. Status is carried
 * by the title's foreground colour, so running/done/error read at a glance
 * without a saturated wash over the whole box.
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
        path:
          typeof this.args?.path === "string"
            ? this.args.path
            : typeof this.args?.file === "string"
              ? this.args.file
              : typeof this.args?.file_path === "string"
                ? this.args.file_path
                : undefined,
      });
    } else {
      this.diffView = undefined;
    }
    this.renderVersion++;
  }

  appendLive(text: string): void {
    this.liveBuffer += text;
    this.renderVersion++;
    // The completed result carries the full, capped output. Keep the live view
    // bounded so a chatty command cannot pin arbitrarily much text in memory.
    if (this.liveBuffer.length > 60_000) {
      this.liveBuffer = this.liveBuffer.slice(-60_000);
    }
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
    const tokens = this.theme.tokens;
    const bg = panelBackground(this.theme);
    const fill = (line: string): string => fillBackground(line, w, bg);

    const lines: string[] = [];
    const titleStyle =
      this.status === "error"
        ? tokens.error
        : this.status === "running"
          ? tokens.accent
          : tokens.success;
    lines.push(fill(` ${titleStyle(this.title())}`));
    lines.push(fill(""));

    const preview = formatToolArgs(this.name, this.args);
    if (preview) {
      for (const line of wrapTextWithAnsi(preview, w - 2)) {
        lines.push(fill(` ${tokens.dim(line)}`));
      }
      lines.push(fill(""));
    }

    if (this.status === "running" && !this.liveBuffer) {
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
          this.theme.tokens.dim(`… ${live.length - visible.length} earlier lines`),
          ...visible,
        ];
      }
      return visible;
    }

    if (!this.expanded) {
      return [
        this.theme.tokens.dim(`(${this.outputLines.length} lines · ctrl+o or click to expand)`),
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
    const labelStyle =
      this.status === "error"
        ? tokens.error
        : this.status === "running"
          ? tokens.warning
          : tokens.success;
    const label = this.status === "running" ? "output · live" : "output";
    const lines: string[] = [];
    lines.push(fill(` ${labelStyle(label)}`));
    for (const raw of output) {
      const content = raw.length === 0 ? "" : raw;
      for (const line of wrapTextWithAnsi(content, w - 2)) {
        lines.push(fill(` ${line}`));
      }
    }
    return lines;
  }
}
