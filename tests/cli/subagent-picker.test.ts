import { test } from "node:test";
import assert from "node:assert/strict";
import { subagentPickerItems } from "../../dist/cli/subagent-picker.js";
import type { SubagentView } from "../../dist/runtime/subagent-view.js";

const views: SubagentView[] = [
  {
    id: "bg-1",
    title: "Refactor parser",
    agent: "worker",
    model: "cheap",
    status: "running",
    startedAt: 1000,
    elapsedMs: 0,
  },
  {
    id: "bg-2",
    description: "Audit tests",
    agent: "reviewer",
    status: "completed",
    startedAt: 2000,
    elapsedMs: 1200,
    summary: "all green",
  },
  {
    id: "bg-3",
    status: "failed",
    startedAt: 3000,
    elapsedMs: 4000,
    errorCode: "TIMEOUT",
  },
];

test("picker items include running and finished subagents with live elapsed time", () => {
  const items = subagentPickerItems(views, 6000);
  assert.deepEqual(
    items.map((item) => item.value),
    ["bg-1", "bg-2", "bg-3"],
  );
  assert.equal(items[0].label, "● Refactor parser");
  assert.equal(items[0].description, "worker · cheap · running · 5s · bg-1");
  assert.equal(items[1].label, "✓ Audit tests");
  assert.equal(items[1].description, "reviewer · completed · 1s · bg-2");
  assert.equal(items[2].label, "! bg-3");
  assert.equal(items[2].description, "agent · failed · 4s · bg-3");
});

test("picker items preserve empty roster", () => {
  assert.deepEqual(subagentPickerItems([], 6000), []);
});
