import type { Component } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { darkTheme, type Theme } from "./theme.js";

/** Minimal "atom" symbol mark. */
export const BANNER_LINES = ["█▄  ▄█", "  ██", "█▀  ▀█"].map((line) =>
  line.trimEnd(),
);

/** Top-left startup banner, coloured through the banner theme token. */
export class Banner implements Component {
  private theme: Theme;
  private updateHint: string | null = null;
  private tip: string | null = null;
  private cachedWidth = -1;
  private cachedLines: string[] = [];

  constructor(theme: Theme = darkTheme) {
    this.theme = theme;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.invalidate();
  }

  /** Shown beside the mark, e.g. when a newer release is on npm. */
  setUpdateHint(hint: string | null): void {
    if (hint === this.updateHint) return;
    this.updateHint = hint;
    this.invalidate();
  }

  /** One-line startup tip shown beside the mark. */
  setTip(tip: string | null): void {
    if (tip === this.tip) return;
    this.tip = tip;
    this.invalidate();
  }

  invalidate(): void {
    this.cachedWidth = -1;
    this.cachedLines = [];
  }

  render(width: number): string[] {
    if (this.cachedWidth === width) return this.cachedLines;
    const w = Math.max(1, width);
    const logoWidth = Math.max(
      ...BANNER_LINES.map((line) => visibleWidth(line)),
    );
    const hintRow = Math.floor(BANNER_LINES.length / 2);
    const tipRow = BANNER_LINES.length - 1;
    const hint = this.updateHint;
    const tip = this.tip;
    this.cachedWidth = width;
    this.cachedLines = BANNER_LINES.map((line, index) => {
      const padded = line + " ".repeat(logoWidth - visibleWidth(line));
      const suffixes: string[] = [];
      if (hint && index === hintRow) suffixes.push(hint);
      if (tip && index === tipRow) suffixes.push(`Tip: ${tip}`);
      const suffix = suffixes.length > 0 ? `  ${suffixes.join("  ")}` : "";
      const styled =
        this.theme.tokens.banner(padded) +
        (suffix ? this.theme.tokens.dim(suffix) : "");
      return truncateToWidth(styled, w);
    });
    return this.cachedLines;
  }
}
