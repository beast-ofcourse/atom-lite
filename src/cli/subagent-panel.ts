import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { formatElapsed } from "./activity.js";
import { darkTheme, type Theme } from "./theme.js";
import {
  panelBackground,
  panelBottom,
  panelRow,
  panelTop,
  withBackground,
  type Color,
} from "./panel.js";
import type { SubagentView } from "../runtime/subagent-view.js";

export interface SubagentPanelActions {
  stop(id: string): void;
  stopAll(): void;
  status(message: string): void;
}

export const STATUS_GLYPH: Record<SubagentView["status"], string> = {
  running: "●",
  completed: "✓",
  failed: "!",
  cancelled: "×",
  timed_out: "!",
  lost: "?",
};

function statusColor(
  status: SubagentView["status"],
  tokens: Theme["tokens"],
): Color {
  switch (status) {
    case "running":
      return tokens.accent;
    case "completed":
      return tokens.success;
    case "failed":
    case "timed_out":
      return tokens.error;
    default:
      return tokens.dim;
  }
}

export class SubagentPanel implements Component {
  private views: SubagentView[] = [];
  private selected = 0;
  private focused = false;
  private visibleOverride: boolean | null = null;
  private theme: Theme = darkTheme;
  private actions?: SubagentPanelActions;
  private cachedWidth = -1;
  private cachedRows: string[] = [];

  constructor(theme: Theme = darkTheme) {
    this.theme = theme;
  }

  setActions(actions: SubagentPanelActions): void {
    this.actions = actions;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.invalidate();
  }

  setState(views: SubagentView[]): void {
    this.views = views;
    if (this.selected >= views.length) {
      this.selected = Math.max(0, views.length - 1);
    }
    this.invalidate();
  }

  toggle(): boolean {
    if (this.isVisible) {
      this.visibleOverride = false;
      this.blur();
    } else {
      this.focus();
    }
    this.invalidate();
    return this.isVisible;
  }

  focus(): void {
    this.visibleOverride = true;
    this.focused = this.views.length > 0;
    this.invalidate();
  }

  blur(): void {
    this.focused = false;
    this.invalidate();
  }

  get isVisible(): boolean {
    if (this.views.length === 0) return false;
    if (this.visibleOverride !== null) return this.visibleOverride;
    return this.views.some((view) => view.status === "running");
  }

  get isFocused(): boolean {
    return this.focused;
  }

  get selectedView(): SubagentView | undefined {
    return this.views[this.selected];
  }

  listViews(): SubagentView[] {
    return [...this.views];
  }

  getRunningCount(): number {
    return this.views.filter((view) => view.status === "running").length;
  }

  move(delta: number): boolean {
    if (this.views.length === 0) return false;
    const next = Math.min(
      this.views.length - 1,
      Math.max(0, this.selected + delta),
    );
    if (next === this.selected) return false;
    this.selected = next;
    this.invalidate();
    return true;
  }

  stopSelected(): boolean {
    const view = this.selectedView;
    if (!view) return false;
    if (view.status === "running") {
      this.actions?.stop(view.id);
      this.actions?.status(`stopped subagent ${view.id}`);
    }
    return true;
  }

  stopAll(): boolean {
    if (this.views.length === 0) return false;
    const running = this.views.filter((view) => view.status === "running");
    if (running.length > 0) {
      this.actions?.stopAll();
      this.actions?.status(`stopped ${running.length} subagent(s)`);
    }
    return true;
  }

  invalidate(): void {
    this.cachedWidth = -1;
    this.cachedRows = [];
  }

  render(width: number): string[] {
    if (!this.isVisible) return [];
    const w = Math.max(12, Math.floor(width));
    if (this.cachedWidth === w) return this.cachedRows;

    const tokens = this.theme.tokens;
    const border: Color = tokens.border;
    const running = this.views.filter(
      (view) => view.status === "running",
    ).length;
    const rows: string[] = [
      panelTop(`Subagents (${running} running)`, w, border),
    ];

    this.views.forEach((view, index) => {
      const selected = this.focused && index === this.selected;
      const marker = selected ? "›" : " ";
      const glyph = statusColor(view.status, tokens)(STATUS_GLYPH[view.status]);
      const name = view.agent ?? "agent";
      const elapsed = formatElapsed(
        view.status === "running"
          ? Math.max(view.elapsedMs, Date.now() - view.startedAt)
          : view.elapsedMs,
      );
      rows.push(
        panelRow(`${marker}${glyph} ${name} ${tokens.dim(elapsed)}`, w, border),
      );
      const detail = view.title ?? view.description ?? view.id;
      rows.push(panelRow(tokens.dim(`  ${detail}`), w, border));
      if (selected) {
        const meta = [view.model, view.status, view.errorCode]
          .filter(Boolean)
          .join(" · ");
        rows.push(panelRow(tokens.dim(`  ${meta}`), w, border));
      }
    });

    if (this.focused) {
      rows.push(
        panelRow(tokens.dim("↑↓ select · s stop · a all · esc"), w, border),
      );
    }
    rows.push(panelBottom(w, border));

    this.cachedWidth = w;
    const bg = panelBackground(this.theme);
    this.cachedRows = rows.map((row) =>
      this.theme.mode === "ansi"
        ? stripTerminalSequences(row)
        : withBackground(row, bg),
    );
    return this.cachedRows;
  }
}

export const SUBAGENT_PANEL_WIDTH = 34;
