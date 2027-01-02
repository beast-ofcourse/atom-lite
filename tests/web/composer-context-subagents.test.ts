// web: real context details, compact protocol, and redesigned composer/subagent UI
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseClientMessage } from "../../dist/web/protocol.js";
import { buildRuntime, start, Client } from "./protocol-harness.ts";

const readWeb = (rel: string) =>
  readFileSync(new URL(`../../web/${rel}`, import.meta.url), "utf8");

test("compact client message parses with optional focus and rejects non-string focus", () => {
  assert.deepEqual(parseClientMessage('{"type":"compact"}'), {
    message: { type: "compact" },
  });
  assert.deepEqual(
    parseClientMessage('{"type":"compact","focus":" keep api notes "}'),
    { message: { type: "compact", focus: "keep api notes" } },
  );
  assert.deepEqual(parseClientMessage('{"type":"compact","focus":"   "}'), {
    message: { type: "compact" },
  });
  assert.equal(
    "error" in parseClientMessage('{"type":"compact","focus":42}'),
    true,
  );
});

test("hello and context_usage carry real ContextDetails breakdown and cumulative stats", async () => {
  const built = buildRuntime([
    {
      text: "done",
      usage: { input: 120, output: 45, cacheRead: 80, cacheWrite: 10 },
    },
  ]);
  built.runtime.setContextWindow(200_000);
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    const hello = await client.waitFor("hello");
    assert.ok(hello.contextDetails, "hello includes contextDetails");
    assert.equal(hello.contextDetails.window, 200_000);
    assert.equal(typeof hello.contextDetails.compactAtPercent, "number");
    assert.equal(typeof hello.contextDetails.reserveOutputTokens, "number");
    assert.equal(hello.contextDetails.breakdown, null);

    client.send({ type: "input", text: "inspect context details" });
    await client.waitFor("turn_end");

    const usageEvent = client.messages.find(
      (m) =>
        m.type === "event" &&
        m.event?.type === "context_usage" &&
        m.event?.details?.breakdown !== null,
    );
    assert.ok(usageEvent, "context_usage event carries real breakdown");
    const details = usageEvent.event.details;
    assert.equal(details.window, 200_000);
    assert.ok(details.used > 0);
    assert.ok(details.breakdown.systemPrompt > 0);
    assert.ok(details.breakdown.history > 0);
    assert.equal(details.breakdown.reserveOutput, details.reserveOutputTokens);
    assert.equal(details.cumulative.input, 120);
    assert.equal(details.cumulative.output, 45);
    assert.equal(details.cumulative.cacheRead, 80);

    // A reconnecting client receives the same live contextDetails snapshot.
    const second = new Client(server.wsUrl);
    await second.open();
    const hello2 = await second.waitFor("hello");
    assert.ok(hello2.contextDetails?.breakdown);
    assert.equal(hello2.contextDetails.cumulative.output, 45);
    second.close();
  } finally {
    client.close();
    await server.close();
  }
});

test("compact message is controller-gated and emits a notice when idle", async () => {
  const built = buildRuntime([{ text: "short reply" }]);
  const server = await start(built);
  const controller = new Client(server.wsUrl);
  const viewer = new Client(server.wsUrl);
  try {
    await controller.open();
    await controller.waitFor("hello");
    await viewer.open();
    await viewer.waitFor("hello");

    viewer.send({ type: "compact" });
    const denied = await viewer.waitForNext("error");
    assert.match(denied.message, /read-only viewer/i);

    controller.send({ type: "compact" });
    const notice = await controller.waitFor("notice");
    assert.match(notice.message, /Nothing to compact yet|Context compacted/);
  } finally {
    viewer.close();
    controller.close();
    await server.close();
  }
});

test("web UI wires composer context ring, removes focus outline & @/ buttons, and filters running subagents", () => {
  const html = readWeb("index.html");
  const css = readWeb("styles.css");
  const app = readWeb("app.js");
  const subagents = readWeb("subagents.js");

  // Sidebar context panel moved cleanly into composer circular gauge + popover.
  assert.doesNotMatch(html, /id="context-panel"/);
  assert.doesNotMatch(html, /id="mention-button"|id="slash-button"/);
  assert.doesNotMatch(css, /\.composer:has\(\.input:focus-visible\)/);
  assert.match(html, /id="context-button"/);
  assert.match(html, /id="context-ring-arc"/);
  assert.match(html, /id="context-pct"/);
  assert.match(html, /id="context-popover"/);

  // Main-pane subagent viewer strip + stage exist and wire ephemeral live-only filtering.
  assert.match(html, /id="subagent-strip"/);
  assert.match(html, /id="subagent-stage"/);
  assert.match(html, /id="subagent-composer-hint"/);
  assert.match(subagents, /export function getRunningSubagentViews/);
  assert.match(subagents, /view\.status === "running"/);
  assert.match(app, /function openSubagentThread/);
  assert.match(app, /function exitSubagentThread/);
  assert.match(app, /function renderContextPopover/);
});
