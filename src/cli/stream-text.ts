import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";
import type { Transcript } from "./transcript.js";
import { renderMermaidBlocks } from "./mermaid.js";

/** Lines kept live while streaming; older lines are sealed into cached Markdown. */
export const STREAM_LIVE_LINES = 40;
/** Extra live lines tolerated before a batch is sealed. */
export const STREAM_SEAL_BATCH = 40;
/**
 * Largest live buffer kept for rendering. A single long line (minified JSON,
 * base64, generated code) would otherwise grow the markdown re-wrap and
 * re-highlight cost without bound.
 */
const STREAM_LIVE_CHARS = 16 * 1024;
const FENCE_PATTERN = /^(\s*)(`{3,}|~{3,})/;
const DEFAULT_MARKDOWN_THEME: MarkdownTheme = {
  heading: (t) => t,
  link: (t) => t,
  linkUrl: (t) => t,
  code: (t) => t,
  codeBlock: (t) => t,
  codeBlockBorder: (t) => t,
  quote: (t) => t,
  quoteBorder: (t) => t,
  hr: (t) => t,
  listBullet: (t) => t,
  bold: (t) => t,
  italic: (t) => t,
  strikethrough: (t) => t,
  underline: (t) => t,
  codeBlockIndent: "  ",
};

interface SealSplit {
  sealed: string;
  rest: string;
}

interface FenceState {
  opener: string;
  close: string;
}

/** Fence open immediately before `cut`, so a split can close and reopen it. */
function fenceStateAt(text: string, cut: number): FenceState | null {
  let opener: string | undefined;
  let token = "";
  let offset = 0;
  const limit = Math.min(cut, text.length);
  while (offset < limit) {
    let end = text.indexOf("\n", offset);
    if (end === -1 || end > limit) end = limit;
    const line = text.slice(offset, end);
    const match = FENCE_PATTERN.exec(line);
    if (match) {
      if (!opener) {
        opener = line;
        token = match[2];
      } else if (match[2][0] === token[0] && match[2].length >= token.length) {
        opener = undefined;
        token = "";
      }
    }
    if (end === limit) break;
    offset = end + 1;
  }
  if (opener === undefined) return null;
  const match = FENCE_PATTERN.exec(opener);
  return match ? { opener, close: match[1] + token } : null;
}

function lineAlignedCut(text: string, cut: number): number {
  const newline = text.lastIndexOf("\n", cut - 1);
  if (newline >= 0) return newline + 1;
  const space = text.lastIndexOf(" ", cut - 1);
  return space > 0 ? space + 1 : cut;
}

/** Cut at a blank line outside a fence, or at the line budget inside one. */
function preferredLineCut(
  text: string,
  maxLines: number,
  sealBatch: number,
): number {
  const lines = text.split("\n");
  const budgetIndex =
    lines.length > maxLines + sealBatch
      ? Math.max(0, lines.length - Math.max(1, maxLines) - 1)
      : -1;
  let fence: string | undefined;
  let offset = 0;
  let boundary = 0;
  let budget = 0;
  for (let index = 0; index < lines.length - 1; index++) {
    const line = lines[index];
    const match = FENCE_PATTERN.exec(line);
    if (match) {
      if (!fence) fence = match[2];
      else if (match[2][0] === fence[0] && match[2].length >= fence.length)
        fence = undefined;
    }
    offset += line.length + 1;
    if (index === budgetIndex) budget = offset;
    if (fence) continue;
    if (line.trim() === "") boundary = offset;
  }
  return Math.max(boundary, budget);
}

function takeSeal(
  text: string,
  maxLines: number,
  sealBatch: number,
): SealSplit | null {
  let cut = preferredLineCut(text, maxLines, sealBatch);
  // A single burst can far exceed the live cap; cut near the end so one seal
  // bounds the buffer instead of walking it a boundary at a time.
  if (text.length > STREAM_LIVE_CHARS) {
    cut = Math.max(cut, lineAlignedCut(text, text.length - STREAM_LIVE_CHARS));
  }
  if (cut <= 0 || cut >= text.length) return null;

  const fence = fenceStateAt(text, cut);
  if (!fence) {
    return { sealed: text.slice(0, cut), rest: text.slice(cut) };
  }
  const sealed = `${text.slice(0, cut)}${text[cut - 1] === "\n" ? "" : "\n"}${fence.close}\n`;
  return { sealed, rest: `${fence.opener}\n${text.slice(cut)}` };
}

export class StreamText {
  private buffer = "";
  /** Pre-created once; reusing it avoids a layout rebuild on the first token. */
  private readonly live: Markdown;
  private readonly markdownTheme: MarkdownTheme;
  private active = false;

  constructor(
    private readonly transcript: Transcript,
    private readonly maxLines = STREAM_LIVE_LINES,
    private readonly sealBatch = STREAM_SEAL_BATCH,
    markdownTheme?: MarkdownTheme,
  ) {
    this.markdownTheme = markdownTheme ?? DEFAULT_MARKDOWN_THEME;
    this.live = new Markdown("", 0, 0, this.markdownTheme);
    // Warm the markdown lexer at common widths. The first real token otherwise
    // pays a ~40 ms JIT/parse cost that shows up as visible jank.
    this.live.setText("answer line 0 content token 123 padding\n");
    for (const warmWidth of [60, 80, 100, 120, 160, 200]) {
      this.live.render(warmWidth);
    }
    this.live.setText("");
  }

  /** Place the live block after the current turn's chrome before streaming. */
  private begin(): void {
    if (this.buffer) {
      this.seal(this.buffer);
      this.buffer = "";
    }
    const children = this.transcript.container.children;
    const index = children.indexOf(this.live);
    if (index >= 0) children.splice(index, 1);
    children.push(this.live);
    this.transcript.markStructureChanged();
    this.active = true;
  }

  append(delta: string): void {
    if (!this.active) this.begin();
    this.buffer += delta;
    for (;;) {
      const split = takeSeal(this.buffer, this.maxLines, this.sealBatch);
      if (!split) break;
      // A fence close/reopen can offset a tiny cut; stop rather than spin.
      if (split.rest.length >= this.buffer.length) break;
      this.buffer = split.rest;
      this.seal(split.sealed);
    }
    this.live.setText(this.buffer);
  }

  /** Insert a sealed block immediately before the live block, keeping order. */
  private seal(text: string): void {
    if (!text) return;
    const markdown = new Markdown(
      renderMermaidBlocks(text),
      0,
      0,
      this.markdownTheme,
    );
    const children = this.transcript.container.children;
    const index = children.indexOf(this.live);
    if (index >= 0) children.splice(index, 0, markdown);
    else children.push(markdown);
    this.transcript.markStructureChanged();
  }

  finalize(): void {
    if (this.buffer) {
      try {
        this.seal(renderMermaidBlocks(this.buffer));
      } catch {
        // Keep the raw text if mermaid rendering fails.
        this.seal(this.buffer);
      }
    }
    this.buffer = "";
    this.live.setText("");
    this.active = false;
    // The live block is streaming furniture, not history: keep it out of the
    // transcript between turns so rewind marks anchor to real rows.
    const children = this.transcript.container.children;
    const index = children.indexOf(this.live);
    if (index >= 0) {
      children.splice(index, 1);
      this.transcript.markStructureChanged();
    }
  }
}
