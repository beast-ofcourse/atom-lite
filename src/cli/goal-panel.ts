import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import { darkTheme, type Theme } from "./theme.js";
import {
  panelBackground,
  panelBottom,
  panelRow,
  panelTop,
  withBackground,
  type Color,
} from "./panel.js";
import {
  formatGoalReviewLine,
  type GoalCriterion,
  type GoalState,
} from "../runtime/goal.js";

function wrap(text: string, width: number): string[] {
  if (width <= 0) return [];
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (visibleWidth(candidate) > width && current) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function panelCriterionMark(
  item: GoalCriterion,
  goalComplete: boolean,
): string {
  if (item.status === "passed" || goalComplete) return "x";
  if (item.status === "failed") return "!";
  if (item.status === "running") return "~";
  return " ";
}

/** Side panel showing the durable goal, per-criterion status, and review findings. */
export class GoalPanel implements Component {
  private goal: GoalState | null = null;
  private theme: Theme = darkTheme;
  private userVisible = true;
  private cachedWidth = -1;
  private cachedRows: string[] = [];

  constructor(theme: Theme = darkTheme) {
    this.theme = theme;
  }

  setState(goal: GoalState | null): void {
    this.goal = goal;
    this.invalidate();
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.invalidate();
  }

  /** Toggle user visibility; hidden state never discards goal data. */
  toggle(): boolean {
    this.userVisible = !this.userVisible;
    this.invalidate();
    return this.isVisible;
  }

  get isVisible(): boolean {
    return this.userVisible && this.goal !== null;
  }

  invalidate(): void {
    this.cachedWidth = -1;
    this.cachedRows = [];
  }

  render(width: number): string[] {
    if (!this.isVisible) return [];
    const w = Math.max(8, Math.floor(width));
    if (this.cachedWidth === w) return this.cachedRows;

    const tokens = this.theme.tokens;
    const border: Color = tokens.border;
    const inner = Math.max(1, w - 2);
    const rows: string[] = [panelTop("Goal", w, border)];
    const push = (text: string, style?: Color): void => {
      for (const line of wrap(text, inner)) {
        rows.push(panelRow(style ? style(line) : line, w, border));
      }
    };

    if (this.goal) {
      const phase = this.goal.phase ?? this.goal.status;
      const statusLabel =
        phase === "needs_attention"
          ? "needs_attention"
          : phase === "draft"
            ? "draft"
            : phase === "verifying"
              ? "verifying"
              : this.goal.status;
      const statusStyle =
        phase === "paused" || phase === "needs_attention" || phase === "draft"
          ? tokens.warning
          : phase === "complete"
            ? tokens.success
            : tokens.accent;

      push(`Statement: ${this.goal.statement || "(draft)"}`);
      rows.push(panelRow(statusStyle(`Status: ${statusLabel}`), w, border));

      if (this.goal.review) {
        push(`Review: ${formatGoalReviewLine(this.goal.review)}`);
        if (this.goal.review.lastSummary) {
          push(this.goal.review.lastSummary, tokens.dim);
        }
      }

      const items: GoalCriterion[] =
        Array.isArray(this.goal.items) && this.goal.items.length > 0
          ? this.goal.items
          : (this.goal.criteria ?? []).map((text, idx) => ({
              id: `c${idx + 1}`,
              text,
              status: "pending" as const,
            }));

      if (items.length > 0) {
        const goalComplete =
          this.goal.phase === "complete" || this.goal.status === "complete";
        push("Success criteria:");
        for (const item of items) {
          const mark = panelCriterionMark(item, goalComplete);
          const checkTag = item.check ? " [cmd]" : "";
          const rowStyle =
            mark === "x"
              ? tokens.success
              : mark === "!"
                ? tokens.error
                : mark === "~"
                  ? tokens.accent
                  : undefined;
          push(`  [${mark}] ${item.text}${checkTag}`, rowStyle);
        }
      }

      const lastRound = this.goal.review?.rounds?.at(-1);
      if (
        lastRound &&
        lastRound.verdict !== "PROMISE-DONE" &&
        lastRound.findings &&
        lastRound.findings.length > 0
      ) {
        push("Open findings:", tokens.warning);
        for (const f of lastRound.findings.slice(0, 4)) {
          const where = f.file
            ? `${f.file}${f.line ? `:${f.line}` : ""}`
            : "workspace";
          const style =
            f.severity === "P0" || f.severity === "P1"
              ? tokens.error
              : tokens.warning;
          push(`  [${f.severity}] ${where}: ${f.issue}`, style);
        }
      }

      if (this.goal.constraints) {
        push(`Constraints: ${this.goal.constraints}`);
      }

      if (this.goal.history && this.goal.history.length > 0) {
        push(
          `History: ${this.goal.history.length} completed (/goal history)`,
          tokens.dim,
        );
      }
    }

    rows.push(panelBottom(w, border));
    this.cachedWidth = w;
    const bg = panelBackground(this.theme);
    this.cachedRows = rows.map((row) =>
      withBackground(truncateToWidth(row, w, "…"), bg),
    );
    return this.cachedRows;
  }
}
