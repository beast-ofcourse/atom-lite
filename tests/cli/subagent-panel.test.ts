// Contract: the subagent side panel renders the shared subagent view, auto-hides
// when empty, and routes selection and stop keys to the shared control service.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { SubagentPanel } from "../../dist/cli/subagent-panel.js";
import { ansiTheme, darkTheme, nordTheme } from "../../dist/cli/theme.js";
import type { SubagentView } from "../../dist/runtime/subagent-view.js";

const views: SubagentView[] = [
  {
    id: "bg-1",
    title: "Refactor parser",
    agent: "worker",
    model: "cheap",
    status: "running",
    startedAt: 1000,
    elapsedMs: 4200,
  },
  {
    id: "bg-2",
    title: "Audit tests with a very long title that must be truncated safely",
    agent: "reviewer",
    model: "strong",
    status: "completed",
    startedAt: 2000,
    elapsedMs: 1200,
    summary: "all green",
  },
];

function plain(panel: SubagentPanel, width = 34): string {
  return panel.render(width).map(stripTerminalSequences).join("\n");
}

test("panel is hidden without views and appears with views, including count", () => {
  const panel = new SubagentPanel(ansiTheme);
  assert.equal(panel.isVisible, false);
  assert.deepEqual(panel.render(34), []);
  panel.setState(views);
  assert.equal(panel.isVisible, true);
  const output = plain(panel);
  assert.match(output, /Subagents/);
  assert.match(output, /1 running/);
  assert.match(output, /worker/);
  assert.match(output, /Refactor parser/);
  assert.match(output, /reviewer/);
  for (const row of panel.render(34)) {
    assert.equal(visibleWidth(row), 34);
  }
  panel.setState([]);
  assert.equal(panel.isVisible, false);
  assert.deepEqual(panel.render(34), []);
});

test("toggle hides and restores without losing state", () => {
  const panel = new SubagentPanel(ansiTheme);
  panel.setState(views);
  assert.equal(panel.toggle(), false);
  assert.deepEqual(panel.render(34), []);
  assert.equal(panel.toggle(), true);
  assert.match(plain(panel), /Refactor parser/);
});

test("focus selects rows and stop acts only on the selected running subagent", () => {
  const stopped: string[] = [];
  let allStops = 0;
  const notices: string[] = [];
  const panel = new SubagentPanel(ansiTheme);
  panel.setActions({
    stop: (id) => stopped.push(id),
    stopAll: () => allStops++,
    status: (message) => notices.push(message),
  });
  panel.setState(views);
  panel.focus();
  assert.equal(panel.isFocused, true);
  assert.equal(panel.selectedView?.id, "bg-1");
  assert.match(plain(panel), /stop/);

  assert.equal(panel.move(1), true);
  assert.equal(panel.selectedView?.id, "bg-2");
  assert.match(plain(panel).split("\n")[3], /›/);
  assert.equal(panel.stopSelected(), true);
  assert.deepEqual(stopped, [], "finished subagent cannot be stopped");
  assert.equal(allStops, 0);

  panel.move(-1);
  assert.equal(panel.selectedView?.id, "bg-1");
  assert.equal(panel.stopSelected(), true);
  assert.deepEqual(stopped, ["bg-1"]);
  assert.ok(notices[0].includes("bg-1"));

  assert.equal(panel.stopAll(), true);
  assert.equal(allStops, 1);
  panel.blur();
  assert.equal(panel.isFocused, false);
});

test("theme changes apply and ANSI theme emits no escape codes", () => {
  const panel = new SubagentPanel(darkTheme);
  panel.setState(views);
  assert.ok(panel.render(34).join("\n").includes(darkTheme.tokens.border("│")));
  panel.setTheme(nordTheme);
  assert.ok(panel.render(34).join("\n").includes(nordTheme.tokens.border("│")));
  panel.setTheme(ansiTheme);
  for (const row of panel.render(34)) {
    assert.equal(stripTerminalSequences(row), row);
  }
});

test("long titles are truncated cleanly within the panel width", () => {
  const panel = new SubagentPanel(ansiTheme);
  panel.setState([views[1]]);
  const rows = panel.render(20);
  assert.ok(rows.every((row) => visibleWidth(row) === 20));
  assert.doesNotMatch(plain(panel, 20), /must be truncated safely/);
});
