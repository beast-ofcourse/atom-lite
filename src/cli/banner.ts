import type { Component } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { darkTheme, type Theme } from "./theme.js";

/** Minimal "atom" symbol mark. */
export const BANNER_LINES = [
  "█▄  ▄█",
  "  ██",
  "█▀  ▀█",
].map((line) => line.trimEnd());

/** Top-left startup banner, coloured through the banner theme token. */
export class Banner implements Component {
  private theme: Theme;

  constructor(theme: Theme = darkTheme) {
    this.theme = theme;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
  }

  invalidate(): void {
    // No cached state.
  }

  render(width: number): string[] {
    const w = Math.max(1, width);
    // Keep block top-left; shorter rows keep relative shape.
    return BANNER_LINES.map((line) => this.theme.tokens.banner(truncateToWidth(line, w)));
  }
}
