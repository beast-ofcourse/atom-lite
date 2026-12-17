// Reason: spec Seams 5 and the shipped-drift incident where `/telemetry` entered
// the client command allowlist but not the Worker's, so every batch containing
// it was rejected with a generic 400 and dropped. The Worker duplicates the
// taxonomy by design (separate deploy unit); this test pins both copies
// together for tools, commands and event names.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BUILT_IN_COMMANDS,
  BUILT_IN_TOOLS,
  EVENT_NAMES,
} from "../../dist/telemetry/events.js";
import {
  COMMANDS,
  EVENT_NAMES as WORKER_EVENT_NAMES,
  TOOLS,
} from "../../infra/telemetry/src/schema.ts";

const stripOther = (values: readonly string[]): string[] =>
  values.filter((value) => value !== "other").sort();

test("Worker allowlists match the client taxonomy", () => {
  assert.deepEqual(stripOther(TOOLS), stripOther(BUILT_IN_TOOLS));
  assert.deepEqual(stripOther(COMMANDS), stripOther(BUILT_IN_COMMANDS));
  assert.deepEqual([...WORKER_EVENT_NAMES].sort(), [...EVENT_NAMES].sort());
});
