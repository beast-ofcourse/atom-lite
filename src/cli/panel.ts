import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "./theme.js";

/** Shared ANSI helpers for the small hand-drawn panels in the TUI. */
export const RESET = "\x1b[0m";
export const BOLD = "\x1b[1m";
export const DIM = "\x1b[2m";

export const RED = "\x1b[31m";
export const GREEN = "\x1b[32m";
export const YELLOW = "\x1b[33m";
export const CYAN = "\x1b[36m";
export const GRAY = "\x1b[90m";

export type Color = (text: string) => string;

const PANEL_DARK_BG = "\x1b[48;5;236m";
const PANEL_LIGHT_BG = "\x1b[48;5;252m";

/** Shared neutral panel background for a theme; empty for the no-colour theme. */
export function panelBackground(theme: Theme): string {
  if (theme.mode === "ansi") return "";
  return theme.mode === "light" || theme.mode === "solarized"
    ? PANEL_LIGHT_BG
    : PANEL_DARK_BG;
}

/**
 * Fill a row with `bg`, re-applying it after every full reset inside the row
 * (bold text ends in RESET, which would otherwise punch a hole in the fill).
 */
export function withBackground(row: string, bg: string): string {
  if (!bg) return row;
  return `${bg}${row.replaceAll(RESET, `${RESET}${bg}`)}${RESET}`;
}

/** Pad a row to `width` and fill the padding with `bg`. No bg means no padding. */
export function fillBackground(row: string, width: number, bg: string): string {
  if (!bg) return row;
  const pad = Math.max(0, width - visibleWidth(row));
  return withBackground(row + " ".repeat(pad), bg);
}

export const dim: Color = (text) => `${DIM}${text}\x1b[22m`;
export const bold: Color = (text) => `${BOLD}${text}${RESET}`;
export const red: Color = (text) => `${RED}${text}\x1b[39m`;
export const green: Color = (text) => `${GREEN}${text}\x1b[39m`;
export const yellow: Color = (text) => `${YELLOW}${text}\x1b[39m`;
export const cyan: Color = (text) => `${CYAN}${text}\x1b[39m`;
export const gray: Color = (text) => `${GRAY}${text}\x1b[39m`;

/** Draw the top edge of a panel, embedding a title in the border. */
export function panelTop(label: string, width: number, color: Color): string {
  const inner = Math.max(0, Math.floor(width) - 2);
  const title = truncateToWidth(` ${label} `, inner, "…");
  const fill = Math.max(0, inner - visibleWidth(title));
  return color(`╭${title}${"─".repeat(fill)}╮`);
}

/** Draw the bottom edge of a panel. */
export function panelBottom(width: number, color: Color): string {
  const inner = Math.max(0, Math.floor(width) - 2);
  return color(`╰${"─".repeat(inner)}╯`);
}

/** Draw one body row, padding it to the panel's inner width. */
export function panelRow(content: string, width: number, color: Color): string {
  const inner = Math.max(0, Math.floor(width) - 2);
  const text = truncateToWidth(content, inner, "…", true);
  return `${color("│")}${text}${color("│")}`;
}
