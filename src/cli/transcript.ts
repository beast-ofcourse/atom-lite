import {
  Container,
  Text,
  type Component,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { darkTheme, type Theme } from "./theme.js";

/** Soft cap on rendered transcript children before the oldest are collapsed. */
export const TRANSCRIPT_MAX_CHILDREN = 400;
/** How many children to collapse when the child cap is exceeded. */
export const TRANSCRIPT_PRUNE_COUNT = 25;
/**
 * Soft cap on the total rendered lines. A single tool result or answer can hold
 * thousands of lines, so the child cap alone cannot keep layout cost bounded.
 */
export const TRANSCRIPT_MAX_LINES = 6000;

type ChildEntry =
  | { kind: "lines"; lines: readonly string[] }
  | { kind: "nested"; childLines: { height: number } };

interface ChildLines {
  width: number;
  children: readonly Component[];
  entries: readonly ChildEntry[];
}

class TranscriptBody extends Container {
  private swallowClick = false;

  constructor(private readonly owner: Transcript) {
    super();
  }

  private consume(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
    return {
      handled: true,
      target: {
        component: this,
        originX: event.screenX - event.x,
        originY: event.screenY - event.y,
        width: event.width,
        height: event.height,
      },
    };
  }

  override handleMouse(
    event: TuiMouseEvent,
  ): ReturnType<Container["handleMouse"]> {
    if (event.type === "click" && this.swallowClick) {
      this.swallowClick = false;
      return this.consume(event);
    }
    if (event.type === "press") this.swallowClick = false;
    if (this.owner.onBeforeMouseEvent?.(event)) {
      this.swallowClick = event.type === "press";
      return this.consume(event);
    }
    return super.handleMouse(event);
  }

  override render(width: number): string[] {
    this.owner.beforeRender(width);
    let lines = super.render(width) as string[];
    const layout = (this as unknown as { childLines?: ChildLines }).childLines;
    if (layout && this.owner.afterRender(layout.children, layout.entries)) {
      lines = super.render(width) as string[];
    }
    return lines;
  }
}

export class Transcript {
  /**
   * Called before a mouse event reaches transcript children; true = consumed.
   * A consumed press also swallows the click that follows it.
   */
  onBeforeMouseEvent?: (event: TuiMouseEvent) => boolean;
  readonly container: Container;
  private readonly body: TranscriptBody;
  private hidden = 0;
  private marker: Text | null = null;
  private theme: Theme;
  private readonly heights = new Map<Component, number>();
  private pruned = new WeakSet<Component>();
  private lastWidth = -1;
  /** Called for each child removed from the visible transcript by pruning. */
  onPrune?: (child: Component) => void;

  constructor(theme: Theme = darkTheme) {
    this.theme = theme;
    this.body = new TranscriptBody(this);
    this.container = this.body;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    for (const child of this.container.children) child.invalidate?.();
    if (this.marker) this.marker.setText(this.markerLabel());
  }

  reset(): void {
    this.container.clear();
    this.hidden = 0;
    this.marker = null;
    this.heights.clear();
    this.pruned = new WeakSet<Component>();
    this.markStructureChanged();
  }

  invalidate(): void {
    for (const child of this.container.children) child.invalidate?.();
    this.markStructureChanged();
  }

  /** Drop the child-height layout after a structural change. */
  markStructureChanged(): void {
    const container = this.container as unknown as {
      childLines?: unknown;
      mouseLayout?: unknown;
    };
    container.childLines = undefined;
    container.mouseLayout = undefined;
  }

  get hiddenCount(): number {
    return this.hidden;
  }

  add(child: Component): void {
    this.container.addChild(child);
    this.pruneChildren();
    this.trimLines();
    this.markStructureChanged();
  }

  /** Capture the current end of the transcript as a rewind boundary. */
  mark(): Component | undefined {
    const children = this.container.children;
    return children[children.length - 1];
  }

  /** True when `child` was dropped from the visible transcript by trimming. */
  wasPruned(child: Component): boolean {
    return this.pruned.has(child);
  }

  /** Remove every child added after `mark` and return the removed rows. */
  rewindTo(mark: Component | undefined): Component[] {
    const children = this.container.children;
    let start = this.marker ? 1 : 0;
    if (mark) {
      const index = children.indexOf(mark);
      if (index >= 0) start = index + 1;
    }
    const removed = children.splice(start) as Component[];
    for (const child of removed) this.heights.delete(child);
    this.markStructureChanged();
    return removed;
  }

  /** Re-insert rows removed by `rewindTo` right after `mark`. */
  restoreAfter(
    mark: Component | undefined,
    children: readonly Component[],
  ): void {
    if (children.length === 0) return;
    const existing = this.container.children;
    let index = this.marker ? 1 : 0;
    if (mark) {
      const found = existing.indexOf(mark);
      if (found >= 0) index = found + 1;
    }
    for (const child of children) {
      child.invalidate?.();
      this.heights.delete(child);
    }
    existing.splice(index, 0, ...children);
    this.markStructureChanged();
  }

  addLine(text: string): void {
    this.add(new Text(this.theme.tokens.text(text)));
  }

  /** @internal Called at the start of a render by the transcript container. */
  beforeRender(width: number): void {
    if (width !== this.lastWidth) {
      // Heights are width-dependent; stale ones would trim entries that fit.
      this.lastWidth = width;
      this.heights.clear();
    }
    if (this.heights.size === 0) {
      this.trimCold(width);
      return;
    }
    if (this.estimatedLines() > TRANSCRIPT_MAX_LINES) this.trimLines();
  }

  /**
   * @internal Record exact rendered heights and trim when a child grew past
   * the budget without passing through `add` (tool output, live markdown).
   * Returns true when the caller must render again with the trimmed children.
   */
  afterRender(
    children: readonly Component[],
    entries: readonly ChildEntry[],
  ): boolean {
    let total = 0;
    for (let index = 0; index < children.length; index++) {
      const entry = entries[index];
      const height =
        entry.kind === "lines" ? entry.lines.length : entry.childLines.height;
      this.heights.set(children[index], height);
      total += height;
    }
    if (total <= TRANSCRIPT_MAX_LINES) return false;
    return this.trimLines(total);
  }

  private markerLabel(): string {
    return this.theme.tokens.dim(
      `… ${this.hidden} earlier entries hidden (session retains full history)`,
    );
  }

  /**
   * First render after a restore: measure newest entries only and drop older
   * ones before they are ever wrapped. Rendering the whole history just to hide
   * most of it is the slow part of resuming a very large session.
   */
  private trimCold(width: number): void {
    const start = this.marker ? 1 : 0;
    const count = this.container.children.length - start;
    if (count <= 1) return;
    let total = 0;
    let keep = 0;
    for (
      let index = this.container.children.length - 1;
      index >= start;
      index--
    ) {
      const child = this.container.children[index];
      const height = child.render(width).length;
      this.heights.set(child, height);
      total += height;
      keep++;
      if (total >= TRANSCRIPT_MAX_LINES) break;
    }
    if (total > TRANSCRIPT_MAX_LINES && keep > 1) keep--;
    const remove = count - keep;
    if (remove > 0) this.removeOldest(remove);
  }

  private estimatedLines(): number {
    let total = 0;
    for (const child of this.container.children) {
      total += this.heights.get(child) ?? 1;
    }
    return total;
  }

  private updateMarker(): void {
    const label = this.markerLabel();
    if (this.marker) {
      this.marker.setText(label);
      return;
    }
    this.marker = new Text(label);
    this.container.children.unshift(this.marker);
  }

  private removeOldest(count: number): number {
    const start = this.marker ? 1 : 0;
    const removable = Math.min(
      count,
      this.container.children.length - start - 1,
    );
    if (removable <= 0) return 0;
    for (const child of this.container.children.splice(start, removable)) {
      this.heights.delete(child);
      this.pruned.add(child);
      this.onPrune?.(child);
    }
    this.hidden += removable;
    this.updateMarker();
    this.markStructureChanged();
    return removable;
  }

  private pruneChildren(): void {
    const start = this.marker ? 1 : 0;
    if (this.container.children.length - start <= TRANSCRIPT_MAX_CHILDREN)
      return;
    this.removeOldest(TRANSCRIPT_PRUNE_COUNT);
  }

  private trimLines(total = this.estimatedLines()): boolean {
    if (total <= TRANSCRIPT_MAX_LINES) return false;
    const start = this.marker ? 1 : 0;
    let removed = 0;
    while (
      total > TRANSCRIPT_MAX_LINES &&
      this.container.children.length - start - removed > 1
    ) {
      const child = this.container.children[start + removed];
      total -= this.heights.get(child) ?? 1;
      removed++;
    }
    return this.removeOldest(removed) > 0;
  }
}
