// web: real context details, compact protocol, and redesigned composer/subagent UI
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseClientMessage } from "../../dist/web/protocol.js";
import {
  buildRuntime,
  start,
  Client,
  tempWorkspace,
} from "./protocol-harness.ts";
import { JsonlSessionStore } from "../../dist/sessions/store.js";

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
    assert.equal(
      typeof hello.contextDetails.compaction.inputBudgetTokens,
      "number",
    );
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

test("compaction locks mutations, flushes the captured session, and survives reconnect", async () => {
  const built = buildRuntime([{ text: "queued reply" }]);
  let release!: () => void;
  let started!: () => void;
  const startedGate = new Promise<void>((resolve) => (started = resolve));
  const releasedGate = new Promise<void>((resolve) => (release = resolve));
  let flushed = 0;
  const session = built.session as any;
  const originalFlush = session.flush?.bind(session);
  session.flush = async () => {
    flushed += 1;
    await originalFlush?.();
  };
  built.runtime.compactSession = async () => {
    started();
    await releasedGate;
    return "valid deterministic summary";
  };
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    const hello = await client.waitFor("hello");
    assert.equal(hello.compacting, false);
    client.send({ type: "compact" });
    await startedGate;

    for (const message of [
      { type: "compact" },
      { type: "new_session" },
      { type: "set_mode", mode: "plan" },
      { type: "edit_last_prompt", text: "no rewind during compaction" },
      { type: "goal_action", action: "resume" },
      { type: "set_mcp_enabled", name: "fs", enabled: false },
      { type: "set_tool_enabled", name: "bash", enabled: false },
      { type: "recall_input", text: "old prompt" },
    ]) {
      client.send(message as any);
      const rejected = await client.waitForNext(
        message.type === "compact" ? "notice" : "error",
      );
      assert.match(rejected.message, /compaction/i);
    }
    const reconnect = new Client(server.wsUrl);
    await reconnect.open();
    assert.equal((await reconnect.waitFor("hello")).compacting, true);
    reconnect.close();

    release();
    const notice = await client.waitForNext("notice");
    assert.equal(notice.message, "Context compacted.");
    assert.equal(flushed, 1);
    assert.equal(
      client.messages.some((m) => m.type === "session_changed"),
      false,
    );
    assert.equal(
      client.messages.some((m) => m.type === "turn_start"),
      false,
    );
  } finally {
    release();
    client.close();
    await server.close();
  }
});

test("failed compaction reports an error and re-enables the next compaction", async () => {
  const built = buildRuntime([{ text: "unused" }]);
  built.runtime.compactSession = async () => null;
  built.runtime.getLastCompactionOutcome = () => ({
    status: "failed",
    reason: "deterministic summarizer failure",
  });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    assert.equal((await client.waitFor("hello")).compacting, false);
    client.send({ type: "compact" });
    assert.match((await client.waitForNext("error")).message, /deterministic/);
    const reconnect = new Client(server.wsUrl);
    await reconnect.open();
    assert.equal((await reconnect.waitFor("hello")).compacting, false);
    reconnect.close();
  } finally {
    client.close();
    await server.close();
  }
});

test("workspace switches and active session deletion rebind session-specific state", async () => {
  const built = buildRuntime();
  const store = new JsonlSessionStore(
    tempWorkspace("composer-adoption-store-"),
  );
  built.session = store.create(built.workspace, "fake", "adopt-a") as any;
  const boundSessions: string[] = [];
  const subagents = {
    setSession: (id: string) => boundSessions.push(id),
    list: () => [],
    subscribe: () => () => {},
  };
  let contextResets = 0;
  const reset = built.runtime.resetContextUsage.bind(built.runtime);
  built.runtime.resetContextUsage = () => {
    contextResets++;
    reset();
  };
  const server = await start(built, { store, subagents });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");
    const nextWorkspace = tempWorkspace("composer-adoption-workspace-");
    client.send({ type: "switch_workspace", path: nextWorkspace });
    const workspace = await client.waitForNext("workspace_changed");
    const activeDelete = workspace.sessionId;
    client.send({ type: "input", text: "seed durable history for deletion" });
    await client.waitForNext("turn_end");
    client.send({ type: "delete_session", id: activeDelete });
    const deleted = await client.waitForNext("session_changed");
    assert.deepEqual(boundSessions, [workspace.sessionId, deleted.sessionId]);
    assert.notEqual(deleted.sessionId, activeDelete);
    assert.equal(contextResets, 2);
  } finally {
    client.close();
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
