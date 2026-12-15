import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { darkTheme } from "../../dist/cli/theme.js";
import {
  StartupSummary,
  formatStartupSummary,
  type StartupSummaryData,
} from "../../dist/cli/startup-summary.js";

const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

const HOME = homedir();
const WS = join(HOME, "proj");

function sampleData(): StartupSummaryData {
  return {
    workspace: WS,
    contextFiles: [
      join(WS, "AGENTS.md"),
      join(HOME, ".config/atom-lite/AGENTS.md"),
    ],
    skills: [
      {
        name: "tdd",
        path: join(HOME, ".agents/skills/tdd/SKILL.md"),
        scope: "global",
      },
      {
        name: "caveman",
        path: join(WS, ".agents/skills/caveman/SKILL.md"),
        scope: "project",
      },
    ],
    prompts: [
      {
        name: "review",
        path: join(WS, ".atom-lite/prompts/review.md"),
        source: "project",
      },
    ],
    extensions: [
      {
        id: "foo",
        origin: "project",
        entryPath: join(WS, ".atom-lite/extensions/foo/index.ts"),
      },
    ],
    mcpServers: [
      {
        name: "fs",
        state: "ready",
        enabled: true,
        requiresApproval: false,
        toolCount: 2,
        tools: ["read", "write"],
      },
    ],
    issues: [
      {
        path: join(WS, ".atom-lite/extensions/bad/index.ts"),
        message: "boom",
        level: "error",
      },
    ],
  };
}

const plain = (
  data: StartupSummaryData,
  mode: "compact" | "expanded" | "off",
) =>
  formatStartupSummary(data, darkTheme, {
    mode,
    expanded: mode === "expanded",
  }).map(strip);

test("compact mode lists every section as one dim line, context relativized", () => {
  const lines = plain(sampleData(), "compact");
  assert.deepEqual(lines, [
    "[Context]",
    "  AGENTS.md, ~/.config/atom-lite/AGENTS.md",
    "[Skills]",
    "  caveman, tdd",
    "[Prompts]",
    "  /review",
    "[Extensions]",
    "  foo",
    "[MCP]",
    "  fs · ready · 2 tools",
    "[Extension issues]",
    `  ${join(WS, ".atom-lite/extensions/bad/index.ts")}`,
    "    boom",
  ]);
});

test("expanded mode groups skills, prompts, and extensions by scope with paths", () => {
  const lines = plain(sampleData(), "expanded");
  assert.ok(lines.includes("  project"));
  assert.ok(lines.includes("  global"));
  assert.ok(lines.includes("    .agents/skills/caveman/SKILL.md"));
  assert.ok(lines.includes("    ~/.agents/skills/tdd/SKILL.md"));
  assert.ok(lines.includes("    .atom-lite/prompts/review.md"));
  assert.ok(lines.includes("    .atom-lite/extensions/foo/index.ts"));
  assert.ok(lines.includes("    read, write"));
  assert.ok(
    lines.indexOf("  project") < lines.indexOf("  global"),
    "project scope sorts before global",
  );
});

test("off mode renders only the issues section", () => {
  const lines = plain(sampleData(), "off");
  assert.deepEqual(lines, [
    "[Extension issues]",
    `  ${join(WS, ".atom-lite/extensions/bad/index.ts")}`,
    "    boom",
  ]);
});

test("empty data renders nothing in any mode", () => {
  const empty: StartupSummaryData = {
    workspace: WS,
    contextFiles: [],
    skills: [],
    prompts: [],
    extensions: [],
    mcpServers: [],
    issues: [],
  };
  for (const mode of ["compact", "expanded", "off"] as const) {
    assert.deepEqual(plain(empty, mode), [], mode);
  }
});

test("failed MCP servers show their error in the section", () => {
  const data = sampleData();
  data.mcpServers = [
    {
      name: "bad",
      state: "failed",
      enabled: true,
      requiresApproval: false,
      toolCount: 0,
      tools: [],
      lastError: "connection refused",
    },
  ];
  const lines = plain(data, "compact");
  assert.ok(lines.includes("  bad · failed · connection refused"));
});

test("component renders, caches, and reacts to mode/expansion changes", () => {
  const summary = new StartupSummary(darkTheme);
  assert.deepEqual(summary.render(80), []);
  summary.setData(sampleData());
  const compact = summary.render(80).map(strip);
  assert.ok(compact.includes("[Context]"));
  assert.deepEqual(summary.render(80).map(strip), compact);
  summary.setExpanded(true);
  const expanded = summary.render(80).map(strip);
  assert.ok(expanded.includes("    .agents/skills/caveman/SKILL.md"));
  summary.setMode("off");
  assert.deepEqual(summary.render(80).map(strip), [
    "[Extension issues]",
    `  ${join(WS, ".atom-lite/extensions/bad/index.ts")}`,
    "    boom",
  ]);
});
