/**
 * Line diff used by write/edit so the CLI can render a diff without re-reading
 * files or diffing during a TUI frame.
 */
import type { ToolCall } from "../types.js";
import type { ToolContext } from "./types.js";

const MAX_DIFF_CHARS = 200_000;
const MAX_DIFF_LINES = 400;
const TOO_LARGE = "(diff too large to display)";
const DIFF_STREAM_MAX_CHUNKS = 8;
const DIFF_STREAM_FRAME_MS = 16;

function renderMid(oldMid: string[], newMid: string[]): string[] {
  if (oldMid.length === 0 && newMid.length === 0) {
    return ["(no changes)"];
  }
  const out: string[] = [];
  const total = oldMid.length + newMid.length;
  if (total > MAX_DIFF_LINES) {
    const keep = Math.floor(MAX_DIFF_LINES / 2);
    for (const l of oldMid.slice(0, keep)) out.push(`- ${l}`);
    for (const l of newMid.slice(0, keep)) out.push(`+ ${l}`);
    out.push(`... (${total - keep * 2} more lines truncated)`);
    return out;
  }
  for (const l of oldMid) out.push(`- ${l}`);
  for (const l of newMid) out.push(`+ ${l}`);
  return out;
}

export function renderDiff(oldText: string, newText: string): string[] {
  if (oldText === newText) return ["(no changes)"];
  if (oldText.length > MAX_DIFF_CHARS || newText.length > MAX_DIFF_CHARS) {
    return [TOO_LARGE];
  }
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  return renderMid(
    oldLines.slice(prefix, oldLines.length - suffix),
    newLines.slice(prefix, newLines.length - suffix),
  );
}

function windowLines(
  text: string,
  lineStart: number,
  changeEnd: number,
): string[] {
  const nl = text.indexOf("\n", changeEnd);
  const segmentEnd = nl === -1 ? text.length : nl;
  let segment = text.slice(lineStart, segmentEnd);
  if (nl !== -1 && segment.endsWith("\r")) segment = segment.slice(0, -1);
  return segment.split(/\r?\n/);
}

export function renderRegionDiff(
  oldText: string,
  newText: string,
  at: number,
  oldLength: number,
  newLength: number,
): string[] {
  if (oldText === newText) return ["(no changes)"];
  if (oldText.length > MAX_DIFF_CHARS || newText.length > MAX_DIFF_CHARS) {
    return [TOO_LARGE];
  }
  const lineStart = at === 0 ? 0 : oldText.lastIndexOf("\n", at - 1) + 1;
  const oldWin = windowLines(oldText, lineStart, at + oldLength);
  const newWin = windowLines(newText, lineStart, at + newLength);
  let prefix = 0;
  while (
    prefix < oldWin.length &&
    prefix < newWin.length &&
    oldWin[prefix] === newWin[prefix]
  ) {
    prefix++;
  }
  if (
    prefix === Math.min(oldWin.length, newWin.length) &&
    oldWin.length !== newWin.length
  ) {
    return renderDiff(oldText, newText);
  }
  let suffix = 0;
  while (
    suffix < oldWin.length - prefix &&
    suffix < newWin.length - prefix &&
    oldWin[oldWin.length - 1 - suffix] === newWin[newWin.length - 1 - suffix]
  ) {
    suffix++;
  }
  if (
    suffix === Math.min(oldWin.length - prefix, newWin.length - prefix) &&
    oldWin.length - prefix !== newWin.length - prefix
  ) {
    return renderDiff(oldText, newText);
  }
  return renderMid(
    oldWin.slice(prefix, oldWin.length - suffix),
    newWin.slice(prefix, newWin.length - suffix),
  );
}

/** Diff for a newly created file: every line is an addition. */
export function renderAddedLines(newText: string): string[] {
  if (newText.length > MAX_DIFF_CHARS) return [TOO_LARGE];
  const lines = newText.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length > MAX_DIFF_LINES) {
    const out = lines.slice(0, MAX_DIFF_LINES).map((l) => `+ ${l}`);
    out.push(`... (${lines.length - MAX_DIFF_LINES} more lines truncated)`);
    return out;
  }
  return lines.map((l) => `+ ${l}`);
}

/** Emit a computed diff in bounded chunks so the TUI can paint it live. */
export async function emitDiff(
  ctx: Pick<ToolContext, "signal" | "onToolDiff">,
  call: ToolCall,
  lines: readonly string[],
): Promise<void> {
  const onToolDiff = ctx.onToolDiff;
  if (!onToolDiff || lines.length === 0) return;
  const chunkSize = Math.max(
    1,
    Math.ceil(lines.length / DIFF_STREAM_MAX_CHUNKS),
  );
  for (let i = 0; i < lines.length; i += chunkSize) {
    if (ctx.signal?.aborted) return;
    onToolDiff(call, lines.slice(i, i + chunkSize));
    if (i + chunkSize < lines.length) {
      await new Promise<void>((resolve) =>
        setTimeout(resolve, DIFF_STREAM_FRAME_MS),
      );
    }
  }
}
