// Contract: the goal panel renders runtime state, follows visibility/toggle
// rules, shows paused and completed states, and applies theme changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { GoalPanel } from "../../dist/cli/goal-panel.js";
import {
  ansiTheme,
  darkTheme,
  lightTheme,
  nordTheme,
} from "../../dist/cli/theme.js";
import type { GoalState } from "../../dist/runtime/goal.js";

const goal: GoalState = {
  statement: "Ship the feature",
  criteria: ["tests pass", "docs updated"],
  status: "active",
  constraints: "no new dependencies",
};

function plain(panel: GoalPanel, width = 50): string {
  return panel.render(width).map(stripTerminalSequences).join("\n");
}

test("panel renders goal, status, criteria, and constraints", () => {
  const panel = new GoalPanel(ansiTheme);
  panel.setState(goal);
  const output = plain(panel);
  assert.match(output, /Goal/);
  assert.match(output, /Statement: Ship the feature/);
  assert.match(output, /Status: active/);
  assert.match(output, /\[ \] tests pass/);
  assert.match(output, /\[ \] docs updated/);
  assert.match(output, /Constraints: no new dependencies/);
});

test("panel is hidden without state and appears when state exists", () => {
  const panel = new GoalPanel(ansiTheme);
  assert.equal(panel.isVisible, false);
  assert.deepEqual(panel.render(40), []);
  panel.setState(goal);
  assert.equal(panel.isVisible, true);
  assert.match(plain(panel), /Ship the feature/);
});

test("panel shows paused state and updates on new state", () => {
  const panel = new GoalPanel(ansiTheme);
  panel.setState(goal);
  panel.setState({ ...goal, status: "paused" });
  assert.match(plain(panel), /Status: paused/);
});

test("toggle hides and restores without losing state", () => {
  const panel = new GoalPanel(ansiTheme);
  panel.setState(goal);
  assert.equal(panel.toggle(), false);
  assert.deepEqual(panel.render(40), []);
  assert.equal(panel.toggle(), true);
  assert.match(plain(panel), /Ship the feature/);
});

test("theme changes apply to the panel", () => {
  const panel = new GoalPanel(darkTheme);
  panel.setState(goal);
  const themed = panel.render(50).join("\n");
  assert.ok(themed.includes(darkTheme.tokens.border("│")));
  panel.setTheme(nordTheme);
  const nord = panel.render(50).join("\n");
  assert.ok(nord.includes(nordTheme.tokens.border("│")));
  panel.setTheme(ansiTheme);
  for (const row of panel.render(50)) {
    assert.equal(stripTerminalSequences(row), row);
  }
});

test("a completed goal ticks every criterion", () => {
  const panel = new GoalPanel(ansiTheme);
  panel.setState({ ...goal, status: "complete" });
  const output = plain(panel);
  assert.match(output, /\[x\] tests pass/);
  assert.match(output, /\[x\] docs updated/);
});

// Contract: the sidebar fills its allocated columns with a theme-appropriate
// background. The fill must survive nested style resets and must stay empty for
// the no-colour theme, while leaving visible width unchanged.
test("coloured themes paint the sidebar background across every row", () => {
  const dark = new GoalPanel(darkTheme);
  dark.setState(goal);
  for (const row of dark.render(50)) {
    assert.ok(row.includes("\x1b[48;5;236m"), "dark background missing");
    assert.ok(row.startsWith("\x1b[48;5;236m"), "row does not start filled");
  }

  const light = new GoalPanel(lightTheme);
  light.setState(goal);
  for (const row of light.render(50)) {
    assert.ok(row.includes("\x1b[48;5;252m"), "light background missing");
  }
});

test("background fill survives inner style resets", () => {
  const panel = new GoalPanel(darkTheme);
  panel.setState({ ...goal, status: "paused" });
  const rendered = panel.render(50).join("\n");
  assert.ok(
    rendered.includes("\x1b[0m\x1b[48;5;236m"),
    "background lost after a style reset",
  );
});

test("background fill does not change visible width", () => {
  const panel = new GoalPanel(darkTheme);
  panel.setState(goal);
  for (const row of panel.render(40)) {
    assert.equal(visibleWidth(row), 40);
  }
});

test("panel renders each review state distinctly", () => {
  const cases: Array<{
    review: NonNullable<GoalState["review"]>;
    expected: string;
    summary?: string;
  }> = [
    { review: { state: "armed", attempts: 0 }, expected: "Review: armed" },
    {
      review: { state: "armed", attempts: 1, lastVerdict: "NOT-YET" },
      expected: "Review: failed (NOT-YET) · attempts 1",
    },
    {
      review: { state: "verifying", attempts: 1 },
      expected: "Review: verifying · attempts 1",
    },
    {
      review: {
        state: "passed",
        attempts: 1,
        lastVerdict: "PROMISE-DONE",
        lastSummary: "all criteria verified",
      },
      expected: "Review: passed · PROMISE-DONE · attempts 1",
      summary: "all criteria verified",
    },
    {
      review: {
        state: "exhausted",
        attempts: 2,
        lastVerdict: "NOT-YET",
      },
      expected: "Review: exhausted · NOT-YET · attempts 2",
    },
    {
      review: { state: "user-completed", attempts: 0 },
      expected: "Review: user-completed",
    },
    { review: { state: "forced", attempts: 0 }, expected: "Review: forced" },
  ];
  for (const { review, expected, summary } of cases) {
    const panel = new GoalPanel(ansiTheme);
    panel.setState({ ...goal, review });
    const output = plain(panel);
    assert.ok(
      output.includes(expected),
      `missing "${expected}" in:\n${output}`,
    );
    if (summary) assert.ok(output.includes(summary));
  }
});

test("panel rows never exceed the allocated width", () => {
  const panel = new GoalPanel(ansiTheme);
  panel.setState({ ...goal, statement: "A very long statement ".repeat(10) });
  for (const row of panel.render(30)) {
    assert.ok(visibleWidth(row) <= 30);
  }
});

test("panel renders per-criterion live badges ([x]/[!] /[~]/[cmd]), open findings, draft phase, and history count", () => {
  const panel = new GoalPanel(ansiTheme);
  panel.setState({
    id: "g_test",
    revision: 3,
    statement: "Harden auth",
    criteria: ["typecheck", "unit tests", "docs"],
    items: [
      {
        id: "c1",
        text: "typecheck",
        check: { kind: "command", command: "npm run typecheck" },
        status: "passed",
      },
      {
        id: "c2",
        text: "unit tests",
        check: { kind: "command", command: "npm test" },
        status: "failed",
      },
      {
        id: "c3",
        text: "docs",
        status: "running",
      },
    ],
    phase: "needs_attention",
    status: "active",
    review: {
      state: "exhausted",
      attempts: 2,
      lastVerdict: "NOT-YET",
      rounds: [
        {
          round: 2,
          verdict: "NOT-YET",
          findings: [
            {
              severity: "P1",
              file: "src/auth.ts",
              line: 42,
              issue: "missing null check",
            },
          ],
          at: new Date().toISOString(),
        },
      ],
    },
    history: [
      {
        id: "g_prev",
        statement: "Prior goal",
        criteriaCount: 1,
        provenance: "deterministic",
        completedAt: new Date().toISOString(),
      },
    ],
  });
  const output = plain(panel, 60);
  assert.match(output, /Status: needs_attention/);
  assert.match(output, /\[x\] typecheck \[cmd\]/);
  assert.match(output, /\[!\] unit tests \[cmd\]/);
  assert.match(output, /\[~\] docs/);
  assert.match(output, /Open findings:/);
  assert.match(output, /\[P1\] src\/auth\.ts:42: missing null check/);
  assert.match(output, /History: 1 completed/);
});
