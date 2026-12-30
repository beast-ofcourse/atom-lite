import {
  Container,
  Key,
  Markdown,
  Text,
  matchesKey,
  truncateToWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { formatElapsed } from "./activity.js";
import { markdownThemeFor, darkTheme, type Theme } from "./theme.js";
import { ToolBox } from "./tool-box.js";
import { STATUS_GLYPH } from "./subagent-status.js";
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
  onClose?: (taskId?: string) => void;
}

interface ToolRenderState {
  component: ToolBox;
  output: string;
  diff: string[];
  status: SubagentToolStatus;
}

type TextComponent = Text | Markdown;

function isTextComponent(component: Component): component is TextComponent {
  return component instanceof Text || component instanceof Markdown;
}

function formatEntryText(
  entry: SubagentTranscriptEntry,
  tokens: Theme["tokens"],
): string {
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
    case "tool":
      return "";
  }
}

export class SubagentTranscriptView implements Component {
  private options: SubagentTranscriptViewOptions;
  private theme: Theme;
  private activeId?: string;
  private transcript?: SubagentTranscript;
  private notice?: string;
  private body = new Container();
  private renderedIds: string[] = [];
  private textById = new Map<string, string>();
  private rawById = new Map<string, string>();
  private textComponents = new Map<string, TextComponent>();
  private entryIndexById = new Map<string, number>();
  private tools = new Map<string, ToolRenderState>();
  private runningTools = new Set<string>();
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

  setNotice(message: string): void {
    this.notice = message;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    if (this.transcript) {
      this.resetBody();
      this.applyTranscript(this.transcript);
    }
  }

  private listViews(): SubagentView[] {
    return this.options.getViews?.() ?? [];
  }

  open(taskId: string): boolean {
    this.activeId = taskId;
    this.following = true;
    this.scrollTop = 0;
    this.notice = undefined;
    this.transcript = undefined;
    this.resetBody();
    const view = this.listViews().find((item) => item.id === taskId);
    const transcript = this.options.getTranscript(taskId, view?.childSessionID);
    this.applyTranscript(transcript);
    return true;
  }

  close(): void {
    if (!this.isOpen) return;
    const taskId = this.activeId;
    this.activeId = undefined;
    this.transcript = undefined;
    this.notice = undefined;
    this.resetBody();
    this.options.onClose?.(taskId);
  }

  private resetBody(): void {
    this.body.clear();
    this.renderedIds = [];
    this.textById.clear();
    this.rawById.clear();
    this.textComponents.clear();
    this.entryIndexById.clear();
    this.tools.clear();
    this.runningTools.clear();
  }

  setTranscript(transcript: SubagentTranscript): void {
    if (!this.activeId || transcript.taskId !== this.activeId) return;
    this.applyTranscript(transcript);
  }

  private applyTranscript(transcript: SubagentTranscript): void {
    this.transcript = transcript;
    const entries = transcript.entries;
    // Snapshots are append-only with in-place updates to the last text entry
    // and to running tool entries. Any prefix change forces a rebuild.
    const isPrefix =
      this.renderedIds.length <= entries.length &&
      (this.renderedIds.length === 0 ||
        (entries[0]?.id === this.renderedIds[0] &&
          entries[this.renderedIds.length - 1]?.id ===
            this.renderedIds[this.renderedIds.length - 1]));
    if (!isPrefix) {
      this.resetBody();
    }
    const changed = new Set<string>();
    for (let index = this.renderedIds.length; index < entries.length; index++) {
      const entry = entries[index];
      this.addEntry(entry);
      this.renderedIds.push(entry.id);
      this.entryIndexById.set(entry.id, index);
      changed.add(entry.id);
    }
    if (transcript.changedIds && transcript.changedIds.length > 0) {
      for (const id of transcript.changedIds) changed.add(id);
    } else {
      for (const entry of entries) changed.add(entry.id);
    }
    for (const id of this.runningTools) changed.add(id);
    for (const id of changed) {
      const index = this.entryIndexById.get(id);
      if (index === undefined || index >= entries.length) continue;
      this.updateEntry(entries[index]);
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
        output: "",
        diff: [],
        status: "running",
      });
      return;
    }
    this.rawById.set(entry.id, this.rawEntryText(entry));
    const component =
      entry.kind === "assistant" || entry.kind === "final"
        ? new Markdown(entry.text, 0, 0, markdownThemeFor(this.theme))
        : new Text(formatEntryText(entry, this.theme.tokens));
    this.body.addChild(component);
    this.textComponents.set(entry.id, component);
  }

  private rawEntryText(
    entry: Exclude<SubagentTranscriptEntry, { kind: "tool" }>,
  ): string {
    return entry.kind === "truncated"
      ? `truncated:${entry.dropped}`
      : entry.text;
  }

  private updateEntry(entry: SubagentTranscriptEntry): void {
    if (entry.kind === "tool") {
      this.updateTool(entry);
      return;
    }
    const component = this.textComponents.get(entry.id);
    if (!component) return;
    const raw = this.rawEntryText(entry);
    if (this.rawById.get(entry.id) === raw) return;
    this.rawById.set(entry.id, raw);
    const text = formatEntryText(entry, this.theme.tokens);
    if (this.textById.get(entry.id) === text) return;
    if (isTextComponent(component)) component.setText(text);
    this.textById.set(entry.id, text);
  }

  private updateTool(entry: SubagentToolEntry): void {
    const state = this.tools.get(entry.id);
    if (!state) return;
    if (entry.status === "running") this.runningTools.add(entry.id);
    else this.runningTools.delete(entry.id);
    if (entry.output !== state.output) {
      if (entry.output.startsWith(state.output)) {
        state.component.appendLive(entry.output.slice(state.output.length));
      } else {
        state.component.setLiveOutput(entry.output);
      }
      state.output = entry.output;
    }
    const diff = entry.diff ?? [];
    if (
      diff.length > state.diff.length &&
      diff
        .slice(0, state.diff.length)
        .every((line, i) => line === state.diff[i])
    ) {
      state.component.appendDiff(diff.slice(state.diff.length));
    } else if (
      diff.length !== state.diff.length ||
      diff.some((line, i) => line !== state.diff[i])
    ) {
      state.component.setLiveDiff(diff);
    }
    state.diff = [...diff];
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

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.isOpen || event.type !== "wheel" || !event.wheelDelta) {
      return undefined;
    }
    this.scrollBy(event.wheelDelta);
    return { handled: true, render: true };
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
        ? Math.max(view.elapsedMs ?? 0, Date.now() - view.startedAt)
        : (view?.elapsedMs ?? 0),
    );
    const views = this.listViews();
    const index = views.findIndex((item) => item.id === this.activeId);
    const position = `${index + 1}/${views.length || 1}`;
    const tokens = this.theme.tokens;
    const statusLine =
      tokens.accent(`${glyph} ${agent}: ${title}`) +
      tokens.dim(` · ${model} · ${status} · ${elapsed} · ${position}`);
    const hint = this.notice
      ? tokens.accent(this.notice)
      : tokens.dim(
          "↑↓ scroll · f follow:" +
            `${this.following ? "on" : "off"} · ctrl+o tools · ←→ switch · s stop · a all · esc back`,
        );
    return [
      ...visible.map((line) => truncateToWidth(line, w, "…")),
      truncateToWidth(statusLine, w, "…"),
      truncateToWidth(hint, w, "…"),
    ];
  }
}
