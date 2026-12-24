import { HStack, type Component } from "@earendil-works/pi-tui";
import type { GoalPanel } from "./goal-panel.js";
import {
  SUBAGENT_PANEL_WIDTH,
  type SubagentPanel,
} from "./subagent-panel.js";

/** Fixed width for the goal panel in the main horizontal split. */
export const GOAL_PANEL_WIDTH = 34;

/**
 * Build the row that holds the transcript and the optional side panels.
 *
 * Panels need an explicit basis: a component without one reports the full
 * viewport as its intrinsic width, which squeezes the transcript to zero
 * columns and hides every assistant answer after a tool call.
 */
export function createMainRow(
  output: Component,
  panel: GoalPanel,
  subagents?: SubagentPanel,
): HStack {
  const row = new HStack([], { gap: 1 });
  // An explicit basis skips intrinsic width measurement, which would scan every
  // line of the scrollable transcript on every frame (O(document), not O(viewport)).
  row.addChild(output, { basis: 0, grow: 1, shrink: 1, minSize: 0 });
  row.addChild(panel, {
    basis: GOAL_PANEL_WIDTH,
    minSize: GOAL_PANEL_WIDTH,
    maxSize: GOAL_PANEL_WIDTH,
    grow: 0,
    shrink: 0,
    visible: () => panel.isVisible,
  });
  if (subagents) {
    row.addChild(subagents, {
      basis: SUBAGENT_PANEL_WIDTH,
      minSize: SUBAGENT_PANEL_WIDTH,
      maxSize: SUBAGENT_PANEL_WIDTH,
      grow: 0,
      shrink: 0,
      visible: () => subagents.isVisible,
    });
  }
  return row;
}
