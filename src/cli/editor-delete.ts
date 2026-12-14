/**
 * Pure decisions behind alt+d in the prompt editor: one press deletes the
 * current line, a fast second press escalates to clearing the whole prompt.
 */

export const ALT_D_CLEAR_WINDOW_MS = 750;

export type AltDAction = "line" | "clearAll";

/** Second alt+d within the window (and no other key between) clears all. */
export function altDAction(lastAltDAt: number | null, now: number): AltDAction {
  if (lastAltDAt === null) return "line";
  const elapsed = now - lastAltDAt;
  return elapsed >= 0 && elapsed <= ALT_D_CLEAR_WINDOW_MS ? "clearAll" : "line";
}

export interface LineRemoval {
  lines: string[];
  cursorLine: number;
}

/** Remove the logical line at `cursorLine`; cursor lands at its start. */
export function removeCurrentLine(
  lines: readonly string[],
  cursorLine: number,
): LineRemoval {
  if (lines.length === 0) return { lines: [""], cursorLine: 0 };
  const index = Math.min(Math.max(cursorLine, 0), lines.length - 1);
  const next = [...lines];
  next.splice(index, 1);
  if (next.length === 0) next.push("");
  return { lines: next, cursorLine: Math.min(index, next.length - 1) };
}
