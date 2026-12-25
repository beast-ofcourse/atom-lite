import {
  Container,
  Key,
  Markdown,
  Text,
  matchesKey,
  truncateToWidth,
  type Component,
} from "@earendil-works/pi-tui";
import { formatElapsed } from "./activity.js";
import { markdownThemeFor, darkTheme, type Theme } from "./theme.js";
import { ToolBox } from "./tool-box.js";
import type {
  SubagentTranscript,
  SubagentTranscriptEntry,
  SubagentToolEntry,
  SubagentToolStatus,
} from "../runtime/subagent-transcript.js";
import type { SubagentView } from "../runtime/subagent-view.js";

export interface SubagentTranscriptViewOptions {
  theme?: Theme;
  getRows?: () => number;
  getViews?: () => SubagentView[];
  getTranscript: (
    taskId: string,
    childSessionId?: string,
  ) => SubagentTranscript;
  stop?: (taskId: string) => void;
  stopAll?: () => void;
  status?: (message: string) => void;
  onClose?: () => void;
}

interface ToolRenderState {
  component: ToolBox;
  outputLength: number;
  diffLength: number;
  status: SubagentToolStatus;
}

const STATUS_GLYPH: Record<string, string> = {
  running: "●",
  completed: "✓",
  failed: "!",
  timed_out: "!",
  cancelled: "×",
  lost: "?",
};

function isTextEntry(
  entry: SubagentTranscriptEntry,
): entry is Extract<
  SubagentTranscriptEntry,
  { kind: "user" | "assistant" | "thinking" | "final" | "error" | "truncated" }
> {
  return entry.kind !== "tool";
}

/**
 * Full-screen interactive view of one subagent's live transcript. Rendered as
 * a TUI overlay; keys are routed through handleKey while isOpen is true.
 */
export class SubagentTranscriptView implements Component {
  private options: SubagentTranscriptViewOptions;
  private theme: Theme;
  private activeId?: string;
  private transcript?: SubagentTranscript;
  private body = new Container();
  private renderedIds: string[] = [];
  private textById = new Map<string, string>();
  private tools = new Map<string, ToolRenderState>();
  private scrollTop = 0;
  private maxScroll = 0;
  private viewport = 10;
  private following = true;
  private expandTools = false;

  constructor(options: SubagentTranscriptViewOptions) {
    this.options = options;
    this.theme = options.theme ?? darkTheme;
  }

  get isOpen(): boolean {
    return this.activeId !== undefined;
  }

  get activeTaskId(): string | undefined {
    return this.activeId;
  }

  get follow(): boolean {
    return this.following;
  }

  get currentScrollTop(): number {
    return this.scrollTop;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    if (this.transcript) {
      this.resetBody();
      this.applyTranscript(this.transcript);
    }
  }

  setOptions(options: Partial<SubagentTranscriptViewOptions>): void {
    this.options = { ...this.options, ...options };
    if (options.theme) this.setTheme(options.theme);
  }

  private listViews(): SubagentView[] {
    return this.options.getViews?.() ?? [];
  }

  open(taskId: string): boolean {
    this.activeId = taskId;
    this.following = true;
    this.scrollTop = 0;
    this.transcript = undefined;
    this.resetBody();
    const view = this.listViews().find((item) => item.id === taskId);
    const transcript = this.options.getTranscript(taskId, view?.childSessionID);
    this.applyTranscript(transcript);
    return true;
  }

  close(): void {
    if (!this.isOpen) return;
    this.activeId = undefined;
    this.transcript = undefined;
    this.resetBody();
    this.options.onClose?.();
  }

  private resetBody(): void {
    this.body.clear();
    this.renderedIds = [];
    this.textById.clear();
    this.tools.clear();
  }

  setTranscript(transcript: SubagentTranscript): void {
    if (!this.activeId || transcript.taskId !== this.activeId) return;
    this.applyTranscript(transcript);
  }

  private applyTranscript(transcript: SubagentTranscript): void {
    this.transcript = transcript;
    const ids = transcript.entries.map((entry) => entry.id);
    const isPrefix =
      this.renderedIds.length <= ids.length &&
      this.renderedIds.every((id, index) => ids[index] === id);
    if (!isPrefix) {
      this.resetBody();
    }
    for (
      let index = this.renderedIds.length;
      index < transcript.entries.length;
      index++
    ) {
      const entry = transcript.entries[index];
      this.addEntry(entry);
      this.renderedIds.push(entry.id);
    }
    for (const entry of transcript.entries) {
      this.updateEntry(entry);
    }
  }

  private addEntry(entry: SubagentTranscriptEntry): void {
    if (entry.kind === "tool") {
      const box = new ToolBox({
        id: entry.toolCallId,
        name: entry.name,
        args: entry.args,
        theme: this.theme,
      });
      box.setExpanded(this.expandTools);
      this.body.addChild(box);
      this.tools.set(entry.id, {
        component: box,
        outputLength: 0,
        diffLength: 0,
        status: "running",
      });
      return;
    }
    const component = this.createTextComponent(entry);
    this.body.addChild(component);
  }

  private createTextComponent(
    entry: SubagentTranscriptEntry,
  ): Component & { setText?: (text: string) => void } {
    const tokens = this.theme.tokens;
    switch (entry.kind) {
      case "user":
        return new Text(tokens.accent(`▶ ${entry.text}`));
      case "assistant":
      case "final":
        return new Markdown(entry.text, 0, 0, markdownThemeFor(this.theme));
      case "thinking":
        return new Text(tokens.dim(`Thinking: ${entry.text}`));
      case "error":
        return new Text(tokens.error(`Error: ${entry.text}`));
      case "truncated":
        return new Text(
          tokens.dim(`… ${entry.dropped} earlier entries truncated`),
        );
      default:
        return new Text("");
    }
  }

  private updateEntry(entry: SubagentTranscriptEntry): void {
    if (entry.kind === "tool") {
      this.updateTool(entry);
      return;
    }
    if (!isTextEntry(entry)) return;
    const component = this.body.children[this.renderedIds.indexOf(entry.id)] as
      (Component & { setText?: (text: string) => void }) | undefined;
    if (!component) return;
    const text = this.entryText(entry);
    if (this.textById.get(entry.id) === text) return;
    component.setText?.(text);
    this.textById.set(entry.id, text);
  }

  private entryText(entry: SubagentTranscriptEntry): string {
    const tokens = this.theme.tokens;
    switch (entry.kind) {
      case "user":
        return tokens.accent(`▶ ${entry.text}`);
      case "assistant":
      case "final":
        return entry.text;
      case "thinking":
        return tokens.dim(`Thinking: ${entry.text}`);
      case "error":
        return tokens.error(`Error: ${entry.text}`);
      case "truncated":
        return tokens.dim(`… ${entry.dropped} earlier entries truncated`);
      default:
        return "";
    }
  }

  private updateTool(entry: SubagentToolEntry): void {
    const state = this.tools.get(entry.id);
    if (!state) return;
    if (entry.output.length > state.outputLength) {
      state.component.appendLive(entry.output.slice(state.outputLength));
      state.outputLength = entry.output.length;
    }
    const diffLength = entry.diff?.length ?? 0;
    if (diffLength > state.diffLength) {
      state.component.appendDiff(entry.diff!.slice(state.diffLength));
      state.diffLength = diffLength;
    }
    if (entry.status !== "running" && state.status === "running") {
      state.component.setResult(entry.content || entry.output, {
        isError: entry.status === "error",
        diff: entry.diff,
      });
      state.status = entry.status;
    }
  }

  private scrollBy(delta: number): void {
    this.following = false;
    this.scrollTop = Math.max(
      0,
      Math.min(this.maxScroll, this.scrollTop + delta),
    );
  }

  toggleToolExpansion(): void {
    this.expandTools = !this.expandTools;
    for (const state of this.tools.values()) {
      state.component.setExpanded(this.expandTools);
    }
  }

  private switchTask(delta: number): void {
    const views = this.listViews();
    if (views.length === 0) return;
    const index = views.findIndex((view) => view.id === this.activeId);
    const next =
      index === -1 ? 0 : (index + delta + views.length) % views.length;
    this.open(views[next].id);
  }

  private activeView(): SubagentView | undefined {
    return this.listViews().find((view) => view.id === this.activeId);
  }

  private stopActive(): void {
    if (!this.activeId) return;
    const view = this.activeView();
    const running = view
      ? view.status === "running"
      : this.transcript?.status === "running";
    if (!running) return;
    this.options.stop?.(this.activeId);
    this.options.status?.(`stopped subagent ${this.activeId}`);
  }

  private stopAllRunning(): void {
    const running = this.listViews().filter(
      (view) => view.status === "running",
    );
    if (running.length === 0) return;
    this.options.stopAll?.();
    this.options.status?.(`stopped ${running.length} subagent(s)`);
  }

  handleKey(data: string): boolean {
    if (!this.isOpen) return false;
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.close();
      return true;
    }
    if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
      this.scrollBy(-1);
      return true;
    }
    if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
      this.scrollBy(1);
      return true;
    }
    if (matchesKey(data, Key.pageUp)) {
      this.scrollBy(-this.viewport);
      return true;
    }
    if (matchesKey(data, Key.pageDown)) {
      this.scrollBy(this.viewport);
      return true;
    }
    if (matchesKey(data, Key.home)) {
      this.following = false;
      this.scrollTop = 0;
      return true;
    }
    if (matchesKey(data, Key.end)) {
      this.following = true;
      return true;
    }
    if (matchesKey(data, "f")) {
      this.following = !this.following;
      return true;
    }
    if (matchesKey(data, Key.ctrl("o"))) {
      this.toggleToolExpansion();
      return true;
    }
    if (matchesKey(data, Key.left) || matchesKey(data, "[")) {
      this.switchTask(-1);
      return true;
    }
    if (matchesKey(data, Key.right) || matchesKey(data, "]")) {
      this.switchTask(1);
      return true;
    }
    if (matchesKey(data, "s") || matchesKey(data, "x")) {
      this.stopActive();
      return true;
    }
    if (matchesKey(data, "a")) {
      this.stopAllRunning();
      return true;
    }
    return true;
  }

  invalidate(): void {
    this.body.invalidate();
  }

  render(width: number): string[] {
    if (!this.isOpen) return [];
    const w = Math.max(20, Math.floor(width));
    const rows = Math.max(6, Math.floor(this.options.getRows?.() ?? 24));
    this.viewport = Math.max(1, rows - 2);

    let lines = this.body.render(w) as string[];
    if (lines.length === 0) {
      lines = [this.theme.tokens.dim("No subagent activity yet")];
    }
    this.maxScroll = Math.max(0, lines.length - this.viewport);
    if (this.following) this.scrollTop = this.maxScroll;
    else this.scrollTop = Math.min(this.scrollTop, this.maxScroll);
    const visible = lines.slice(this.scrollTop, this.scrollTop + this.viewport);
    while (visible.length < this.viewport) visible.push("");

    const view = this.activeView();
    const status = view?.status ?? this.transcript?.status ?? "running";
    const glyph = STATUS_GLYPH[status] ?? "·";
    const title = view?.title ?? view?.description ?? this.activeId ?? "";
    const agent = view?.agent ?? "agent";
    const model = view?.model ?? "-";
    const elapsed = formatElapsed(
      view?.status === "running"
        ? Date.now() - view.startedAt
        : (view?.elapsedMs ?? 0),
    );
    const views = this.listViews();
    const index = views.findIndex((item) => item.id === this.activeId);
    const position = `${index + 1}/${views.length || 1}`;
    const tokens = this.theme.tokens;
    const statusLine =
      tokens.accent(`${glyph} ${agent}: ${title}`) +
      tokens.dim(` · ${model} · ${status} · ${elapsed} · ${position}`);
    const hint = tokens.dim(
      `↑↓ scroll · f follow:${this.following ? "on" : "off"} · ctrl+o tools · ←→ switch · s stop · a all · esc back`,
    );
    return [
      ...visible.map((line) => truncateToWidth(line, w, "…")),
      truncateToWidth(statusLine, w, "…"),
      truncateToWidth(hint, w, "…"),
    ];
  }
}
