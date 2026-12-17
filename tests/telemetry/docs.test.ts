// Reason: spec Data retention/documentation ticket 08 — the published promise
// must stay identical to the taxonomy in code: every event name, tool, command
// and error class in events.ts must appear on the telemetry page, and the
// safety page must no longer claim Atom-lite has no telemetry. A taxonomy
// change without a docs change fails here instead of shipping a lie.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BUILT_IN_COMMANDS,
  BUILT_IN_TOOLS,
  ERROR_CLASSES,
  EVENT_NAMES,
} from "../../dist/telemetry/events.js";

const repo = process.cwd();

test("every taxonomy value is documented on the telemetry page", () => {
  const page = readFileSync(join(repo, "docs", "telemetry.md"), "utf8");
  for (const name of EVENT_NAMES)
    assert.ok(page.includes(`\`${name}\``), `event ${name}`);
  for (const tool of BUILT_IN_TOOLS)
    assert.ok(page.includes(`\`${tool}\``), `tool ${tool}`);
  for (const command of BUILT_IN_COMMANDS)
    assert.ok(page.includes(`\`${command}\``), `command ${command}`);
  for (const errorClass of ERROR_CLASSES)
    assert.ok(page.includes(`\`${errorClass}\``), `error class ${errorClass}`);
});

test("the safety page no longer claims there is no telemetry", () => {
  const safety = readFileSync(join(repo, "docs", "safety.md"), "utf8");
  assert.doesNotMatch(safety, /needs no cloud account, telemetry/);
  assert.match(safety, /\[Telemetry\]\(\.\/telemetry\.md\)/);
});
