/** Tools hard-blocked in plan mode. `bash` is admitted deliberately: the
 * model needs a shell to inspect and verify, and every shell run still
 * passes the approval gate in the bash tool when approvals are present and
 * the mode is not yolo. */
export const PLAN_BLOCKED_TOOLS = new Set(["write", "edit"]);

/** Plan mode: built-ins admitted beyond read-only tools. `bash` is in, so
 * plan mode no longer guarantees no workspace mutation; the approval
 * prompt is the guardrail.
 * The todo ledger only changes session state, so it stays available too. */
export const PLAN_ALLOWED_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "webfetch",
  "websearch",
  "bash",
  "task",
  "todo",
  "question",
  // Code Mode `execute` is admitted; every inner call is gated per-tool.
  "execute",
  "lsp_diagnostics",
  "lsp_definition",
  "lsp_references",
  "lsp_symbols",
]);

export function isToolAllowed(
  mode: "plan" | "yolo",
  toolName: string,
): boolean {
  if (mode === "yolo") return true;
  return !PLAN_BLOCKED_TOOLS.has(toolName);
}

/**
 * Plan-mode gate for every tool, including MCP and extension tools the
 * hardcoded built-in set cannot know about: a tool runs in plan mode only if
 * it is a known read-only built-in or declares `readOnlyHint`.
 */
export function isPlanToolAllowed(
  toolName: string,
  readOnlyHint: boolean | undefined,
): boolean {
  if (readOnlyHint === true) return true;
  return PLAN_ALLOWED_TOOLS.has(toolName);
}

/**
 * Action-aware plan gate. `task` is read-only for status/output/wait/list,
 * but `start` launches producer jobs (subagent/image/codemode — image runs
 * a shell command) and `cancel` mutates job state, so name-level admission
 * alone would smuggle producer execution into plan mode. Direct `bash` is
 * admitted on purpose; producer launches are not.
 */
export function isPlanToolAllowedForCall(
  toolName: string,
  args: Record<string, unknown> | undefined,
  readOnlyHint: boolean | undefined,
): boolean {
  if (
    toolName === "task" &&
    (args?.action === "start" ||
      args?.action === "cancel" ||
      args?.action === "apply" ||
      args?.action === "discard")
  ) {
    return false;
  }
  return isPlanToolAllowed(toolName, readOnlyHint);
}

/** Tool result shown to the model when a mutating tool is blocked in plan mode. */
export function planModeBlockMessage(toolName: string): string {
  return `Plan mode is active. The "${toolName}" tool is disabled in plan mode. Press Tab to switch to yolo mode, then retry.`;
}

/** Registered shell tool name: `bash` wins over `shell` when both exist. */
export function resolveShellToolName(
  names: Iterable<string>,
): string | undefined {
  let fallback: string | undefined;
  for (const name of names) {
    if (name === "bash") return "bash";
    if (name === "shell") fallback = "shell";
  }
  return fallback;
}

/** Tool result shown to the model when a non-shell tool is blocked in bash-only mode. */
export function bashOnlyBlockMessage(toolName: string): string {
  return `Bash-only mode is active. The "${toolName}" tool is disabled in bash-only mode. Use the "bash" tool for all work.`;
}

/** Instruction injected into every request while bash-only mode is active. */
export const BASH_ONLY_INSTRUCTION =
  'Bash-only mode is active. The only tool available is "bash"; every other tool is blocked. Do all work through bash: read with cat, search with grep/rg, edit with sed/heredocs/python, fetch with curl, and verify by running build/test commands. Pass cwd explicitly; cd does not persist between calls.';
