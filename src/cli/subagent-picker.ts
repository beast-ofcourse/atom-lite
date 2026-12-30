import type { SubagentView } from "../runtime/subagent-view.js";
import { formatElapsed } from "./activity.js";
import type { PickerItem } from "./picker.js";
import { STATUS_GLYPH } from "./subagent-status.js";

export function subagentPickerItems(
  views: readonly SubagentView[],
  now = Date.now(),
): PickerItem[] {
  return views.map((view) => {
    const elapsed = formatElapsed(
      view.status === "running"
        ? Math.max(view.elapsedMs, now - view.startedAt)
        : view.elapsedMs,
    );
    const label = `${STATUS_GLYPH[view.status] ?? "·"} ${
      view.title ?? view.description ?? view.id
    }`;
    const description = [
      view.agent ?? "agent",
      view.model,
      view.status,
      elapsed,
      view.id,
    ]
      .filter((part): part is string => Boolean(part))
      .join(" · ");
    return {
      value: view.id,
      label,
      description,
    };
  });
}
