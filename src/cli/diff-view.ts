import type { Component } from "@earendil-works/pi-tui";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { fillBackground, panelBackground } from "./panel.js";
import { darkTheme, type Theme } from "./theme.js";

/** Colorize a single unified-diff line with the theme's diff tokens. */
export function colorizeDiff(line: string, theme: Theme = darkTheme): string {
  const tokens = theme.tokens;
  if (line.startsWith("+++") || line.startsWith("---")) return tokens.dim(line);
  if (line.startsWith("+")) return tokens.diffAdded(line);
  if (line.startsWith("-")) return tokens.diffRemoved(line);
  if (line.startsWith("@@")) return tokens.accent(line);
  return tokens.diffContext(line);
}

export interface DiffViewOptions {
  lines: string[];
  path?: string;
  /** Maximum number of diff lines to render before truncating. */
  maxLines?: number;
  theme?: Theme;
  /** Base background for header and context rows; defaults to the shared panel. */
  background?: string;
}

const DEFAULT_MAX_LINES = 401;

export class DiffView implements Component {
  private lines: string[];
  private path: string | undefined;
  private maxLines: number;
  private theme: Theme;
  private background: string | undefined;
  private added = 0;
  private removed = 0;
  private cachedWidth = -1;
  private cachedLines: string[] | null = null;

  constructor(options: DiffViewOptions) {
    this.lines = [...(options.lines ?? [])];
    this.path = options.path;
    this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
    this.theme = options.theme ?? darkTheme;
    this.background = options.background;
    this.recomputeStats();
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.invalidate();
  }

  setBackground(background: string | undefined): void {
    this.background = background;
    this.invalidate();
  }

  setLines(lines: string[]): void {
    this.lines = [...lines];
    this.recomputeStats();
    this.invalidate();
  }

  appendLines(lines: readonly string[]): void {
    if (lines.length === 0) return;
    this.lines.push(...lines);
    this.recomputeStats();
    this.invalidate();
  }

  private recomputeStats(): void {
    let added = 0;
    let removed = 0;
    for (const l of this.lines) {
      if (l.startsWith("+") && !l.startsWith("+++")) added++;
      else if (l.startsWith("-") && !l.startsWith("---")) removed++;
    }
    this.added = added;
    this.removed = removed;
  }

  invalidate(): void {
    this.cachedLines = null;
    this.cachedWidth = -1;
  }

  private lineBg(line: string, base: string): string {
    if (line.startsWith("+") && !line.startsWith("+++"))
      return this.theme.backgrounds.diffAdded;
    if (line.startsWith("-") && !line.startsWith("---"))
      return this.theme.backgrounds.diffRemoved;
    return base;
  }

  render(width: number): string[] {
    const w = Math.max(8, Math.floor(width));
    if (this.cachedLines && this.cachedWidth === w) return this.cachedLines;

    const tokens = this.theme.tokens;
    const baseBg = this.background ?? panelBackground(this.theme);
    const fill = (line: string, bg: string = baseBg): string =>
      fillBackground(line, w, bg);

    const out: string[] = [];
    const label = this.path ? `diff · ${this.path}` : "diff";
    const header = ` ${tokens.heading(label)}  ${tokens.success(`+${this.added}`)} ${tokens.error(`-${this.removed}`)}`;
    out.push(fill(header));
    out.push(fill(""));

    if (this.lines.length === 0) {
      out.push(fill(` ${tokens.dim("(no changes)")}`));
      this.cachedLines = out;
      this.cachedWidth = w;
      return out;
    }

    const cap = Math.min(this.maxLines, this.lines.length);
    for (let i = 0; i < cap; i++) {
      const colored = colorizeDiff(this.lines[i], this.theme);
      const bg = this.lineBg(this.lines[i], baseBg);
      const wrapped = wrapTextWithAnsi(colored, Math.max(2, w - 2));
      for (let j = 0; j < wrapped.length; j++) {
        const prefix = j === 0 ? " " : "  ";
        out.push(fill(`${prefix}${wrapped[j]}`, bg));
      }
    }
    if (this.lines.length > cap) {
      out.push(
        fill(
          ` ${tokens.dim(`… ${this.lines.length - cap} more lines truncated`)}`,
        ),
      );
    }
    this.cachedLines = out;
    this.cachedWidth = w;
    return out;
  }
}
