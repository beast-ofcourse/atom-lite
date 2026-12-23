import type { Component } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { darkTheme, type Theme } from "./theme.js";

export interface StatusLineParts {
  left: string;
  tokens?: string;
  variant?: string;
  /** Current agent mode, rendered as "mode:<value>" in the top row. */
  mode?: string;
  /** True while bash-only mode is active; rendered as "bash-only". */
  bashOnly?: boolean;
  /** Active persona name, rendered as "agent:<value>" in the top row. */
  agent?: string;
  /** Animated agent state, rendered inline on the status row. Already styled. */
  activity?: string;
  /** Workspace path and branch, rendered dim beside the model. */
  cwd?: string;
  /** Number of open todos. Zero is hidden to keep the row short. */
  openTodos?: number;
}

/**
 * Lay out the top status row: provider/model on the left and the active variant
 * hard against the right edge. Context tokens get their own row underneath.
 */
export function formatStatusLine(
  left: string,
  right: string,
  width: number,
): string {
  const w = Math.max(1, Math.floor(width));
  const free = w - visibleWidth(left) - visibleWidth(right);
  if (free < 4) {
    return truncateToWidth(`${left} ${right}`, w, "…");
  }
  return `${left}${" ".repeat(free)}${right}`;
}

/** Two-row status bar: provider/model + variant, then context tokens. */
export class StatusLine implements Component {
  private parts: StatusLineParts = { left: "", tokens: "" };
  private theme: Theme;

  constructor(theme: Theme = darkTheme) {
    this.theme = theme;
  }

  setParts(parts: StatusLineParts): void {
    this.parts = parts;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
  }

  invalidate(): void {
    // No cached state.
  }

  render(width: number): string[] {
    const tokens = this.theme.tokens;
    const contentWidth = Math.max(1, width - 2);
    const modePart = this.parts.mode
      ? this.parts.mode === "yolo"
        ? tokens.warning(`mode:${this.parts.mode}`)
        : tokens.accent(`mode:${this.parts.mode}`)
      : "";
    const agentPart = this.parts.agent
      ? tokens.accent(`agent:${this.parts.agent}`)
      : "";
    const todoPart =
      this.parts.openTodos === undefined || this.parts.openTodos === 0
        ? ""
        : tokens.accent(`todos:${this.parts.openTodos}`);
    const bashOnlyPart = this.parts.bashOnly ? tokens.accent("bash-only") : "";
    const right = [
      agentPart,
      modePart,
      bashOnlyPart,
      todoPart,
      this.parts.activity,
      this.parts.variant ? tokens.dim(this.parts.variant) : "",
    ]
      .filter(Boolean)
      .join("  ");
    const left = this.parts.cwd
      ? `${tokens.status(this.parts.left)} ${tokens.dim("|")} ${tokens.dim(this.parts.cwd)}`
      : tokens.status(this.parts.left);
    const top = formatStatusLine(left, right, contentWidth);
    const rows = [
      " " + top + " ".repeat(Math.max(0, width - visibleWidth(top) - 1)),
    ];
    if (this.parts.tokens) {
      const bottom = truncateToWidth(
        tokens.dim(this.parts.tokens),
        contentWidth,
      );
      rows.push(
        " " +
          bottom +
          " ".repeat(Math.max(0, width - visibleWidth(bottom) - 1)),
      );
    }
    return rows;
  }
}
