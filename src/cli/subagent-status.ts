import type { SubagentView } from "../runtime/subagent-view.js";

export const STATUS_GLYPH: Record<SubagentView["status"], string> = {
  running: "●",
  completed: "✓",
  failed: "!",
  cancelled: "×",
  timed_out: "!",
  lost: "?",
};
