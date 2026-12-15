import {
  Container,
  decodeKittyPrintable,
  isKeyRelease,
  Key,
  matchesKey,
  Text,
  truncateToWidth,
  visibleWidth,
  type Component,
} from "@earendil-works/pi-tui";
import type { SessionTreeNode } from "../sessions/tree.js";
import { extractPaste } from "./input.js";
import { copyToClipboard } from "./selection-editor.js";
import { darkTheme, type Theme } from "./theme.js";
import {
  buildTreeView,
  clipTreeViewLines,
  nextTreeFilterMode,
  treeEntryCopyText,
  windowTreeViewRows,
  type TreeFilterMode,
  type TreeLabelOverride,
  type TreeView,
  type TreeViewRow,
} from "./tree-view.js";

export type { TreeFilterMode } from "./tree-view.js";
export {
  buildTreeView,
  buildTreeViewRows,
  clipTreeViewLines,
  nextTreeFilterMode,
  treeEntryCopyText,
  treeEntrySummary,
  windowTreeViewRows,
} from "./tree-view.js";
export type {
  TreeLabelOverride,
  TreeView,
  TreeViewInput,
  TreeViewRow,
  TreeViewWindow,
} from "./tree-view.js";

export const TREE_SELECTOR_HELP =
  "↑↓ move · ←/→ page · ctrl/alt+←/→ branch · ctrl+x copy · shift+l label · shift+t label time · filters ctrl+d/t/u/l/a · ctrl+o/ctrl+shift+o cycle · type to search · enter select · esc close";

export const TREE_COPY_SUCCESS_MESSAGE = "Copied selected message to clipboard";
export const TREE_COPY_NO_TEXT_MESSAGE = "Selected entry has no text to copy";

export interface TreeSelectorOptions {
  tui: any;
  container: any;
  nodes: readonly SessionTreeNode[];
  currentLeafId?: string | null;
  initialSelectedId?: string | null;
  initialFilterMode?: TreeFilterMode;
  /** Terminal height used to derive maxVisible (max(5, floor(h/2))) when maxVisible is unset. */
  terminalHeight?: number;
  maxVisible?: number;
  showLabelTimestamps?: boolean;
  title?: string;
  onSelect(entryId: string): void;
  onCancel(): void;
  /** Called with `undefined` when the submitted label is empty (clears the label). */
  onLabelChange?(
    entryId: string,
    label: string | undefined,
  ): void | Promise<void>;
  /** Called only when the selected entry has extractable text; throwing reports a copy failure. */
  onCopy?(text: string): void | Promise<void>;
  /** Receives copy outcomes (success, no text, failure) alongside the internal status line. */
  onStatus?(message: string): void;
  onFilterModeChange?(mode: TreeFilterMode): void;
  restoreFocus?(): void;
  theme?: Theme;
}

export interface TreeSelector {
  close(): void;
  renderLines(width?: number): string[];
  getSelectedId(): string | null;
  getFilterMode(): TreeFilterMode;
  getSearchQuery(): string;
  setStatus(message: string): void;
  isLabelEditing(): boolean;
}

class TreeListView implements Component {
  constructor(private readonly renderFn: (width: number) => string[]) {}
  render(width: number): string[] {
    return this.renderFn(width);
  }
  invalidate(): void {}
}

function filterStatusLabel(mode: TreeFilterMode): string {
  switch (mode) {
    case "no-tools":
      return " [no-tools]";
    case "user-only":
      return " [user]";
    case "labeled-only":
      return " [labeled]";
    case "all":
      return " [all]";
    default:
      return "";
  }
}

export function openTreeSelector(options: TreeSelectorOptions): TreeSelector {
  const {
    tui,
    container,
    nodes,
    currentLeafId,
    initialSelectedId = null,
    onSelect,
    onCancel,
    onLabelChange,
    onCopy,
    onStatus,
    onFilterModeChange,
    restoreFocus,
    title = "Session Tree",
  } = options;
  const theme = options.theme ?? darkTheme;
  const maxVisible =
    options.maxVisible ??
    (options.terminalHeight !== undefined
      ? Math.max(5, Math.floor(options.terminalHeight / 2))
      : 15);

  let filterMode: TreeFilterMode = options.initialFilterMode ?? "default";
  let searchQuery = "";
  let showLabelTimestamps = options.showLabelTimestamps ?? false;
  const foldedIds = new Set<string>();
  const labelOverrides = new Map<string, TreeLabelOverride>();
  let selectedId: string | null = initialSelectedId ?? currentLeafId ?? null;
  let status = "";
  let labelEdit: { entryId: string; value: string } | null = null;
  let closed = false;
  let view: TreeView | undefined;

  const wrapper = new Container();
  const titleText = new Text(theme.tokens.accent(`  ${title}`));
  const searchText = new Text("");
  const helpText = new Text(theme.tokens.dim(`  ${TREE_SELECTOR_HELP}`));
  const listHost = new Container();
  const statusText = new Text("");
  wrapper.addChild(titleText);
  wrapper.addChild(searchText);
  wrapper.addChild(helpText);
  wrapper.addChild(listHost);
  wrapper.addChild(statusText);
  container.addChild(wrapper);

  function currentView(): TreeView {
    if (!view) refresh();
    return view as TreeView;
  }

  function refresh(): void {
    view = buildTreeView({
      nodes,
      currentLeafId,
      filterMode,
      searchQuery,
      foldedIds,
      selectedId,
      showLabelTimestamps,
      labelOverrides,
    });
    if (view.selectedId !== null) selectedId = view.selectedId;
    searchText.setText(searchLine());
    statusText.setText(status ? theme.tokens.dim(status) : "");
    tui.requestRender?.();
  }

  function searchLine(): string {
    const v = view as TreeView;
    const count = `(${v.rows.length ? v.selectedIndex + 1 : 0}/${v.rows.length})`;
    const suffix = `${count}${filterStatusLabel(filterMode)}${showLabelTimestamps ? " [+label time]" : ""}`;
    return searchQuery
      ? `${theme.tokens.dim("search:")} ${searchQuery}▏ ${theme.tokens.dim(suffix)}`
      : `${theme.tokens.dim("type to search…")} ${theme.tokens.dim(suffix)}`;
  }

  function setStatus(message: string): void {
    status = message;
    statusText.setText(message ? theme.tokens.dim(message) : "");
    onStatus?.(message);
    tui.requestRender?.();
  }

  function styledTreeLines(width: number): string[] {
    if (labelEdit) return labelPromptLines(width);
    const v = currentView();
    if (v.rows.length === 0) {
      return [
        truncateToWidth(theme.tokens.dim("  No entries found"), width, ""),
      ];
    }
    const window = windowTreeViewRows(v.rows, maxVisible, v.selectedIndex);
    const clipped = clipTreeViewLines(window.rows, width);
    const selectedOffset = v.selectedIndex - window.startIndex;
    return clipped.map((line, i) =>
      i === selectedOffset ? theme.tokens.selection(line) : line,
    );
  }

  function labelPromptLines(width: number): string[] {
    if (!labelEdit) return [];
    const lines = [
      theme.tokens.dim("Label (empty to remove):"),
      `> ${labelEdit.value}▏`,
      theme.tokens.dim("enter save · esc cancel"),
    ];
    return lines.map((line) => truncateToWidth(line, width, ""));
  }

  const listView = new TreeListView((width) => styledTreeLines(width));
  listHost.addChild(listView);

  function selectedRow(): TreeViewRow | undefined {
    return currentView().rows[currentView().selectedIndex];
  }

  function selectIndex(index: number): void {
    const rows = currentView().rows;
    if (rows.length === 0) return;
    const clamped = Math.min(Math.max(0, index), rows.length - 1);
    selectedId = rows[clamped].entryId;
    refresh();
  }

  function move(delta: number): void {
    const rows = currentView().rows;
    if (rows.length === 0) return;
    const next =
      (currentView().selectedIndex + delta + rows.length) % rows.length;
    selectIndex(next);
  }

  function page(delta: number): void {
    selectIndex(currentView().selectedIndex + delta * maxVisible);
  }

  function branchMaps(): {
    parentById: Map<string, string | null>;
    childrenById: Map<string | null, string[]>;
    indexById: Map<string, number>;
  } {
    const rows = currentView().rows;
    const childrenById = new Map<string | null, string[]>();
    const parentById = new Map<string, string | null>();
    const indexById = new Map<string, number>();
    rows.forEach((row, i) => {
      parentById.set(row.entryId, row.visibleParentId);
      indexById.set(row.entryId, i);
      const siblings = childrenById.get(row.visibleParentId) ?? [];
      siblings.push(row.entryId);
      childrenById.set(row.visibleParentId, siblings);
    });
    return { parentById, childrenById, indexById };
  }

  function findBranchSegmentStart(direction: "up" | "down"): number {
    const rows = currentView().rows;
    const selected = selectedRow();
    if (!selected || rows.length === 0) return currentView().selectedIndex;
    const { parentById, childrenById, indexById } = branchMaps();
    let currentId = selected.entryId;
    if (direction === "down") {
      const seen = new Set<string>();
      while (!seen.has(currentId)) {
        seen.add(currentId);
        const children = childrenById.get(currentId) ?? [];
        if (children.length === 0)
          return indexById.get(currentId) ?? currentView().selectedIndex;
        if (children.length > 1)
          return indexById.get(children[0]) ?? currentView().selectedIndex;
        currentId = children[0];
      }
      return currentView().selectedIndex;
    }
    const seen = new Set<string>();
    while (!seen.has(currentId)) {
      seen.add(currentId);
      const parentId = parentById.get(currentId) ?? null;
      if (parentId === null)
        return indexById.get(currentId) ?? currentView().selectedIndex;
      const siblings = childrenById.get(parentId) ?? [];
      if (siblings.length > 1) {
        const segmentStart =
          indexById.get(currentId) ?? currentView().selectedIndex;
        if (segmentStart < currentView().selectedIndex) return segmentStart;
      }
      currentId = parentId;
    }
    return currentView().selectedIndex;
  }

  function foldOrUp(): void {
    const row = selectedRow();
    if (!row) return;
    if (row.canFold && !row.isFolded) {
      foldedIds.add(row.entryId);
      refresh();
    } else {
      selectIndex(findBranchSegmentStart("up"));
    }
  }

  function unfoldOrDown(): void {
    const row = selectedRow();
    if (!row) return;
    if (row.isFolded) {
      foldedIds.delete(row.entryId);
      refresh();
    } else {
      selectIndex(findBranchSegmentStart("down"));
    }
  }

  function setFilterMode(mode: TreeFilterMode): void {
    foldedIds.clear();
    if (mode !== filterMode) {
      filterMode = mode;
      onFilterModeChange?.(mode);
    }
    refresh();
  }

  function toggleFilterMode(mode: TreeFilterMode): void {
    setFilterMode(filterMode === mode ? "default" : mode);
  }

  function appendSearch(text: string): void {
    if (!text) return;
    searchQuery += text;
    foldedIds.clear();
    refresh();
  }

  async function copySelected(): Promise<void> {
    const row = selectedRow();
    const text = row ? treeEntryCopyText(row.entry) : undefined;
    if (!text) {
      setStatus(TREE_COPY_NO_TEXT_MESSAGE);
      return;
    }
    try {
      const result: unknown = onCopy
        ? onCopy(text)
        : copyToClipboard(tui, text);
      if (result instanceof Promise) await result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus(`Copy failed: ${message}`);
      return;
    }
    setStatus(TREE_COPY_SUCCESS_MESSAGE);
  }

  function submitLabelEdit(): void {
    if (!labelEdit) return;
    const { entryId } = labelEdit;
    const trimmed = labelEdit.value.trim();
    const label = trimmed ? trimmed : undefined;
    labelEdit = null;
    labelOverrides.set(
      entryId,
      label
        ? { label, timestamp: new Date().toISOString() }
        : { label: undefined },
    );
    refresh();
    try {
      const result = onLabelChange?.(entryId, label);
      if (result instanceof Promise) {
        result.catch((error: unknown) => {
          const message =
            error instanceof Error ? error.message : String(error);
          setStatus(`Label update failed: ${message}`);
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus(`Label update failed: ${message}`);
    }
  }

  function handleLabelKey(data: string): void {
    if (!labelEdit) return;
    if (matchesKey(data, Key.enter)) {
      submitLabelEdit();
      return;
    }
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      labelEdit = null;
      refresh();
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      labelEdit.value = [...labelEdit.value].slice(0, -1).join("");
      refresh();
      return;
    }
    if (matchesKey(data, Key.ctrl("u"))) {
      labelEdit.value = "";
      refresh();
      return;
    }
    const paste = extractPaste(data);
    if (paste !== null) {
      labelEdit.value += paste;
      refresh();
      return;
    }
    const kitty = decodeKittyPrintable(data);
    if (kitty !== undefined) {
      labelEdit.value += kitty;
      refresh();
      return;
    }
    if (/^[\x20-\x7e]+$/.test(data)) {
      labelEdit.value += data;
      refresh();
    }
  }

  function confirm(): void {
    const id = selectedRow()?.entryId ?? currentView().selectedId;
    if (!id) return;
    close();
    onSelect(id);
  }

  function cancel(): void {
    close();
    onCancel();
  }

  function onKey(data: string): any {
    if (closed) return { consume: true };
    if (isKeyRelease(data)) return { consume: true };

    if (labelEdit) {
      handleLabelKey(data);
      return { consume: true };
    }

    if (matchesKey(data, Key.ctrl("c"))) {
      cancel();
      return { consume: true };
    }
    if (matchesKey(data, Key.escape)) {
      if (searchQuery) {
        searchQuery = "";
        foldedIds.clear();
        refresh();
      } else {
        cancel();
      }
      return { consume: true };
    }
    if (matchesKey(data, Key.enter)) {
      confirm();
      return { consume: true };
    }

    if (matchesKey(data, "shift+l")) {
      const row = selectedRow();
      if (row) {
        labelEdit = { entryId: row.entryId, value: row.label ?? "" };
        refresh();
      }
      return { consume: true };
    }
    if (matchesKey(data, "shift+t")) {
      showLabelTimestamps = !showLabelTimestamps;
      refresh();
      return { consume: true };
    }
    if (matchesKey(data, Key.ctrl("x"))) {
      void copySelected();
      return { consume: true };
    }

    if (matchesKey(data, "ctrl+shift+o")) {
      setFilterMode(nextTreeFilterMode(filterMode, -1));
      return { consume: true };
    }
    if (matchesKey(data, Key.ctrl("o"))) {
      setFilterMode(nextTreeFilterMode(filterMode, 1));
      return { consume: true };
    }
    if (matchesKey(data, Key.ctrl("d"))) {
      setFilterMode("default");
      return { consume: true };
    }
    if (matchesKey(data, Key.ctrl("t"))) {
      toggleFilterMode("no-tools");
      return { consume: true };
    }
    if (matchesKey(data, Key.ctrl("u"))) {
      toggleFilterMode("user-only");
      return { consume: true };
    }
    if (matchesKey(data, Key.ctrl("l"))) {
      toggleFilterMode("labeled-only");
      return { consume: true };
    }
    if (matchesKey(data, Key.ctrl("a"))) {
      toggleFilterMode("all");
      return { consume: true };
    }

    if (matchesKey(data, "ctrl+left") || matchesKey(data, "alt+left")) {
      foldOrUp();
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+right") || matchesKey(data, "alt+right")) {
      unfoldOrDown();
      return { consume: true };
    }

    if (matchesKey(data, Key.up)) {
      move(-1);
      return { consume: true };
    }
    if (matchesKey(data, Key.down)) {
      move(1);
      return { consume: true };
    }
    if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.left)) {
      page(-1);
      return { consume: true };
    }
    if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.right)) {
      page(1);
      return { consume: true };
    }

    if (matchesKey(data, Key.backspace)) {
      if (searchQuery) {
        searchQuery = [...searchQuery].slice(0, -1).join("");
        foldedIds.clear();
        refresh();
      }
      return { consume: true };
    }

    const paste = extractPaste(data);
    if (paste !== null) {
      appendSearch(paste);
      return { consume: true };
    }
    const kitty = decodeKittyPrintable(data);
    if (kitty !== undefined) {
      appendSearch(kitty);
      return { consume: true };
    }
    if (/^[\x20-\x7e]+$/.test(data)) {
      appendSearch(data);
    }
    return { consume: true };
  }

  const removeListener = tui.addInputListener(onKey);

  function close(): void {
    if (closed) return;
    closed = true;
    removeListener?.();
    container.removeChild(wrapper);
    wrapper.clear();
    restoreFocus?.();
    tui.requestRender?.();
  }

  refresh();

  return {
    close,
    renderLines(width = 80): string[] {
      currentView();
      const helpLines: string[] = [];
      let helpLine = "";
      for (const word of `  ${TREE_SELECTOR_HELP}`.split(" ")) {
        const candidate = helpLine ? `${helpLine} ${word}` : word;
        if (helpLine && visibleWidth(candidate) > width) {
          helpLines.push(helpLine);
          helpLine = `  ${word}`;
        } else {
          helpLine = candidate;
        }
      }
      if (helpLine) helpLines.push(helpLine);
      const lines = [
        truncateToWidth(theme.tokens.accent(`  ${title}`), width, ""),
        truncateToWidth(searchLine(), width, ""),
        ...helpLines.map((line) =>
          truncateToWidth(theme.tokens.dim(line), width, ""),
        ),
        ...styledTreeLines(width),
        ...(status
          ? [truncateToWidth(theme.tokens.dim(status), width, "")]
          : []),
      ];
      return lines;
    },
    getSelectedId(): string | null {
      return currentView().selectedId;
    },
    getFilterMode(): TreeFilterMode {
      return filterMode;
    },
    getSearchQuery(): string {
      return searchQuery;
    },
    setStatus,
    isLabelEditing(): boolean {
      return labelEdit !== null;
    },
  };
}
