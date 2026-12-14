/**
 * Pure shell-mode decisions for the prompt input. The caller passes the
 * trimmed submitted line; shell output never enters agent context.
 */

/** Command after a leading `!`, "" for bare `!`, or null when not a trigger. */
export function shellTriggerCommand(trimmed: string): string | null {
  if (!trimmed.startsWith("!")) return null;
  return trimmed.slice(1).trim();
}

/** True while the unsubmitted draft would enter shell mode. */
export function isShellDraft(text: string): boolean {
  return text.trimStart().startsWith("!");
}

export type BorderKind = "shell" | "warning" | "border" | "accent";

/**
 * Input border kind: active shell mode wins over variant colouring, so a
 * variant change cannot hide that the prompt is a shell.
 */
export function borderKind(
  shellActive: boolean,
  variantId: string | undefined,
): BorderKind {
  if (shellActive) return "shell";
  if (variantId === "high" || variantId === "xhigh" || variantId === "max") {
    return "warning";
  }
  if (variantId === "none") return "border";
  return "accent";
}
