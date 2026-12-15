import {
  Editor,
  type EditorTheme,
  type TUI,
  type KeyId,
  getKeybindings,
  isKeyRelease,
  matchesKey,
  sliceByColumn,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { wordWrapLine } from "@earendil-works/pi-tui/dist/components/editor.js";
import { decodePrintableKey } from "@earendil-works/pi-tui/dist/keys.js";
import { removeCurrentLine } from "./editor-delete.js";

export interface CursorPosition {
  line: number;
  col: number;
}

export interface SelectionRange {
  start: CursorPosition;
  end: CursorPosition;
}

const SHIFT_ARROWS: ReadonlyArray<readonly [KeyId, number, number]> = [
  ["shift+left", 0, -1],
  ["shift+right", 0, 1],
  ["shift+up", -1, 0],
  ["shift+down", 1, 0],
];

const CLEAR_SELECTION_KEYS = [
  "tui.editor.cursorLeft",
  "tui.editor.cursorRight",
  "tui.editor.cursorUp",
  "tui.editor.cursorDown",
  "tui.editor.cursorWordLeft",
  "tui.editor.cursorWordRight",
  "tui.editor.cursorLineStart",
  "tui.editor.cursorLineEnd",
  "tui.editor.pageUp",
  "tui.editor.pageDown",
] as const;

const INVERSE_ON = "\x1b[7m";
const INVERSE_OFF = "\x1b[27m";

function comparePositions(a: CursorPosition, b: CursorPosition): number {
  return a.line - b.line || a.col - b.col;
}

export function orderSelection(selection: SelectionRange): SelectionRange {
  return comparePositions(selection.start, selection.end) <= 0
    ? selection
    : { start: selection.end, end: selection.start };
}

export function selectionText(
  lines: readonly string[],
  selection: SelectionRange,
): string {
  const { start, end } = orderSelection(selection);
  if (start.line === end.line) {
    return (lines[start.line] ?? "").slice(start.col, end.col);
  }
  const first = (lines[start.line] ?? "").slice(start.col);
  const middle = lines.slice(start.line + 1, end.line);
  const last = (lines[end.line] ?? "").slice(0, end.col);
  return [first, ...middle, last].join("\n");
}

function removeSelectionText(
  lines: string[],
  selection: SelectionRange,
): CursorPosition {
  const { start, end } = orderSelection(selection);
  if (start.line === end.line) {
    const line = lines[start.line] ?? "";
    lines[start.line] = line.slice(0, start.col) + line.slice(end.col);
  } else {
    const merged =
      (lines[start.line] ?? "").slice(0, start.col) +
      (lines[end.line] ?? "").slice(end.col);
    lines.splice(start.line, end.line - start.line + 1, merged);
  }
  if (lines.length === 0) lines.push("");
  return { line: start.line, col: start.col };
}

/** Wrap `text` in inverse video; any inverse reset inside re-emits inverse. */
export function inverse(text: string): string {
  const protectedBody = text
    .replaceAll(INVERSE_OFF, INVERSE_OFF + INVERSE_ON)
    .replaceAll("\x1b[0m", "\x1b[0m" + INVERSE_ON)
    .replaceAll("\x1b[m", "\x1b[m" + INVERSE_ON)
    .replaceAll("\x1b_pi:/fc\x07", "\x1b_pi:/fc\x07" + INVERSE_ON);
  return INVERSE_ON + protectedBody + INVERSE_OFF;
}

/**
 * Insert `inverse(span)` at visible columns [fromCol, toCol). `sliceByColumn`
 * is ANSI/width aware, so existing cursor marks inside the span are preserved.
 */
export function injectInverse(
  row: string,
  fromCol: number,
  toCol: number,
): string {
  if (toCol <= fromCol) return row;
  const before = sliceByColumn(row, 0, fromCol);
  const middle = sliceByColumn(row, fromCol, toCol - fromCol);
  const after = sliceByColumn(row, toCol, Number.MAX_SAFE_INTEGER);
  return before + inverse(middle) + after;
}

interface EditorInternals {
  state: { lines: string[]; cursorLine: number; cursorCol: number };
  paddingX: number;
  scrollOffset: number;
  renderedVisibleLineCount: number;
  autocompleteState: unknown;
  lastAction: string | null;
  preferredVisualCol: number | null;
  moveCursor(deltaLine: number, deltaCol: number): void;
  setCursorCol(col: number): void;
  pushUndoSnapshot(): void;
  exitHistoryBrowsing(): void;
  updateAutocomplete(): void;
  invalidate(): void;
  segment(text: string, mode: "grapheme"): Intl.SegmentData[];
  onChange?: (text: string) => void;
}

interface WrappedRow {
  text: string;
  logicalLine: number;
  startCol: number;
}

function wrappedRows(editor: EditorInternals, width: number): WrappedRow[] {
  const lines = editor.state.lines;
  if (lines.length === 0 || (lines.length === 1 && lines[0] === "")) {
    return [{ text: "", logicalLine: 0, startCol: 0 }];
  }
  const rows: WrappedRow[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (visibleWidth(line) <= width) {
      rows.push({ text: line, logicalLine: i, startCol: 0 });
      continue;
    }
    const chunks = wordWrapLine(line, width, [
      ...editor.segment(line, "grapheme"),
    ]);
    for (const chunk of chunks) {
      if (!chunk) continue;
      rows.push({
        text: chunk.text,
        logicalLine: i,
        startCol: chunk.startIndex,
      });
    }
  }
  return rows;
}

/** string-index range within a row's raw text, or null if row unselected */
function rowSelectionRange(
  row: WrappedRow,
  selection: SelectionRange,
): { start: number; end: number } | null {
  const { start, end } = selection;
  const len = row.text.length;
  if (row.logicalLine === start.line && row.logicalLine === end.line) {
    const a = clamp(start.col - row.startCol, 0, len);
    const b = clamp(end.col - row.startCol, 0, len);
    return a === b ? null : { start: a, end: b };
  }
  if (row.logicalLine === start.line) {
    const a = clamp(start.col - row.startCol, 0, len);
    return a === len ? null : { start: a, end: len };
  }
  if (row.logicalLine === end.line) {
    const b = clamp(end.col - row.startCol, 0, len);
    return b === 0 ? null : { start: 0, end: b };
  }
  if (row.logicalLine > start.line && row.logicalLine < end.line) {
    return { start: 0, end: len };
  }
  return null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * pi-tui `Editor` has no text selection. This subclass adds shift+arrow
 * selection. pi-tui marks its `private` fields `private` in TypeScript only
 * (shipped JS exposes them); pinned by tests, re-check on pi-tui upgrades.
 */
export class SelectionEditor extends Editor {
  private selectionAnchor: CursorPosition | null = null;

  private get editor(): EditorInternals {
    return this as unknown as EditorInternals;
  }

  hasSelection(): boolean {
    return (
      this.selectionAnchor !== null &&
      comparePositions(this.selectionAnchor, this.cursorPosition()) !== 0
    );
  }

  getSelection(): SelectionRange | null {
    if (!this.hasSelection() || this.selectionAnchor === null) return null;
    return orderSelection({
      start: { ...this.selectionAnchor },
      end: this.cursorPosition(),
    });
  }

  getSelectedText(): string {
    const selection = this.getSelection();
    return selection ? selectionText(this.editor.state.lines, selection) : "";
  }

  clearSelection(): void {
    if (this.selectionAnchor === null) return;
    this.selectionAnchor = null;
    this.rerender();
  }

  /** Delete the logical line under the cursor (alt+d). False when a no-op. */
  deleteCurrentLine(): boolean {
    const removed = removeCurrentLine(
      this.editor.state.lines,
      this.editor.state.cursorLine,
    );
    const current = this.editor.state.lines;
    const unchanged =
      removed.lines.length === current.length &&
      removed.lines.every((line, index) => line === current[index]);
    if (unchanged) return false;
    this.replaceLines(removed.lines, removed.cursorLine);
    return true;
  }

  /** Delete the entire prompt (fast second alt+d). False when already empty. */
  deleteAllText(): boolean {
    const { lines } = this.editor.state;
    if (lines.length === 1 && lines[0] === "") return false;
    this.replaceLines([""], 0);
    return true;
  }

  private replaceLines(lines: string[], cursorLine: number): void {
    const editor = this.editor;
    editor.pushUndoSnapshot();
    editor.state.lines = lines;
    editor.state.cursorLine = cursorLine;
    editor.setCursorCol(0);
    this.selectionAnchor = null;
    editor.lastAction = null;
    editor.preferredVisualCol = null;
    editor.exitHistoryBrowsing();
    editor.onChange?.(this.getText());
    editor.updateAutocomplete();
    this.rerender();
  }

  private cursorPosition(): CursorPosition {
    const { cursorLine, cursorCol } = this.editor.state;
    return { line: cursorLine, col: cursorCol };
  }

  private rerender(): void {
    this.editor.invalidate();
    this.tui.requestRender();
  }

  override handleInput(data: string): void {
    const kb = getKeybindings();

    if (isKeyRelease(data)) {
      super.handleInput(data);
      return;
    }

    if (kb.matches(data, "tui.input.copy") && this.hasSelection()) {
      copyToClipboard(this.tui, this.getSelectedText());
      return;
    }

    const autocompleteOpen =
      this.editor.autocompleteState !== null &&
      this.editor.autocompleteState !== undefined;

    for (const [key, dLine, dCol] of SHIFT_ARROWS) {
      if (!matchesKey(data, key)) continue;
      if (autocompleteOpen) return; // policy: no selection while picker open
      this.selectionAnchor ??= this.cursorPosition();
      this.editor.moveCursor(dLine, dCol);
      this.rerender();
      return;
    }

    const selection = this.getSelection();
    if (selection === null) {
      super.handleInput(data);
      return;
    }

    if (kb.matches(data, "tui.editor.cursorLeft")) {
      this.setCursor(selection.start);
      return;
    }
    if (kb.matches(data, "tui.editor.cursorRight")) {
      this.setCursor(selection.end);
      return;
    }

    const removes =
      kb.matches(data, "tui.editor.deleteCharBackward") ||
      kb.matches(data, "tui.editor.deleteCharForward") ||
      kb.matches(data, "tui.editor.deleteWordBackward") ||
      kb.matches(data, "tui.editor.deleteWordForward") ||
      kb.matches(data, "tui.editor.deleteToLineStart") ||
      kb.matches(data, "tui.editor.deleteToLineEnd") ||
      matchesKey(data, "shift+backspace") ||
      matchesKey(data, "shift+delete");
    if (removes) {
      this.deleteSelection(selection);
      return;
    }

    if (insertsContent(data, kb)) {
      // remove selection, then let pi-tui insert this key
      this.deleteSelection(selection);
      super.handleInput(data);
      this.rerender();
      return;
    }

    for (const action of CLEAR_SELECTION_KEYS) {
      if (kb.matches(data, action)) {
        this.clearSelection();
        super.handleInput(data);
        return;
      }
    }

    this.clearSelection();
    super.handleInput(data);
  }

  private setCursor(position: CursorPosition): void {
    const state = this.editor.state;
    state.cursorLine = position.line;
    this.editor.setCursorCol(position.col);
    this.editor.lastAction = null;
    this.editor.preferredVisualCol = null;
    this.clearSelection();
  }

  private deleteSelection(selection: SelectionRange): void {
    const state = this.editor.state;
    this.editor.pushUndoSnapshot();
    const cursor = removeSelectionText(state.lines, selection);
    state.cursorLine = cursor.line;
    this.editor.setCursorCol(cursor.col);
    this.selectionAnchor = null;
    this.editor.lastAction = null;
    this.editor.preferredVisualCol = null;
    this.editor.exitHistoryBrowsing();
    this.editor.onChange?.(this.getText());
    this.editor.updateAutocomplete();
    this.rerender();
  }

  override render(width: number): string[] {
    const result = super.render(width);
    const selection = this.getSelection();
    if (selection === null) return result;

    const editor = this.editor;
    const maxPadding = Math.max(0, Math.floor((width - 1) / 2));
    const paddingX = Math.min(editor.paddingX, maxPadding);
    const contentWidth = Math.max(1, width - paddingX * 2);
    const layoutWidth = Math.max(1, contentWidth - (paddingX ? 0 : 1));
    const rows = wrappedRows(editor, layoutWidth);

    const scrollOffset = editor.scrollOffset;
    const visibleCount = editor.renderedVisibleLineCount;
    for (let i = 0; i < visibleCount; i++) {
      const row = rows[scrollOffset + i];
      if (!row) continue;
      const range = rowSelectionRange(row, selection);
      if (range === null) continue;
      const resultIndex = 1 + i; // skip top border
      const rendered = result[resultIndex];
      if (rendered === undefined) continue;
      const fromCol = paddingX + visibleWidth(row.text.slice(0, range.start));
      const toCol = paddingX + visibleWidth(row.text.slice(0, range.end));
      result[resultIndex] = injectInverse(rendered, fromCol, toCol);
    }
    return result;
  }
}

function insertsContent(
  data: string,
  kb: { matches(data: string, keybinding: string): boolean },
): boolean {
  const printable = decodePrintableKey(data);
  if (printable !== undefined && printable !== "") return true;
  if (matchesKey(data, "shift+space")) return true;
  if (kb.matches(data, "tui.input.newLine")) return true;
  if (data.includes("\x1b[200~")) return true; // bracketed paste
  // pi-tui fallback: any run starting >= 0x20 with no escape inserts
  return data.length > 0 && data.charCodeAt(0) >= 32 && !data.includes("\x1b");
}

export function copyToClipboard(tui: TUI, text: string): void {
  // OSC52, matching pi-tui's own screen-selection copy.
  const terminal = (tui as unknown as { terminal?: { write(s: string): void } })
    .terminal;
  const osc52 = `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;
  if (terminal?.write) terminal.write(osc52);
  else process.stdout.write(osc52);
}
