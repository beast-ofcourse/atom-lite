import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { JsonlSessionStore } from "../../dist/sessions/store.js";
import {
  providerSwitchNotice,
  sessionHistoryLines,
  sessionSelectionFromEvents,
} from "../../dist/sessions/history.js";

async function withStore(
  run: (store: JsonlSessionStore) => void | Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "atom-lite-sessions-"));
  try {
    await run(new JsonlSessionStore(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("resuming restores retained messages and the event log", async () => {
  await withStore(async (store) => {
    const created = store.create({
      workspace: "/w",
      provider: "fake",
      id: "s1",
    });
    created.appendMessage({
      role: "user",
      content: [{ type: "text", text: "hello" }],
    });
    created.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "hi there" }],
    });
    created.appendMessage({
      role: "tool",
      toolCallId: "t1",
      name: "read",
      content: "file contents",
    });
    await created.flush();

    const resumed = store.resume("s1");
    assert.ok(resumed);
    assert.equal(resumed.messages.length, 3);
    assert.equal(resumed.messages[0].role, "user");

    resumed.appendEvent({ type: "session_resumed", from: "s0" });
    await resumed.flush();
    const reopened = store.resume("s1");
    assert.ok(reopened);
    const resumeEvent = reopened.events.find(
      (event) => event.type === "session_resumed",
    );
    assert.equal(resumeEvent?.from, "s0");
    assert.equal(reopened.messages.length, 3);
  });
});

test("resuming preserves system messages", async () => {
  await withStore(async (store) => {
    const created = store.create({
      workspace: "/w",
      provider: "fake",
      id: "sys1",
    });
    created.appendMessage({ role: "system", content: "system note" });
    await created.flush();

    const resumed = store.resume("sys1");
    assert.ok(resumed);
    assert.equal(resumed.messages.length, 1);
    assert.equal(resumed.messages[0].role, "system");
    assert.equal(resumed.messages[0].content, "system note");
  });
});

test("session index derives titles, message counts, and search text", async () => {
  await withStore(async (store) => {
    const created = store.create({
      workspace: "/w",
      provider: "fake",
      id: "s1",
    });
    created.appendMessage({
      role: "user",
      content: [{ type: "text", text: "first user message" }],
    });
    created.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "assistant reply" }],
    });
    await created.flush();

    let [summary] = store.list("/w");
    assert.equal(summary.title, "first user message");
    assert.equal(summary.messageCount, 2);
    assert.match(summary.searchText ?? "", /assistant reply/);

    created.appendEvent({ type: "session_renamed", title: "renamed session" });
    await created.flush();
    [summary] = store.list("/w");
    assert.equal(summary.title, "renamed session");
  });
});

// Regression: creating a session and quitting used to leave an empty JSONL
// log. A new session must stay in memory until its first message.
test("a new session stays in memory until its first message", async () => {
  await withStore(async (store) => {
    const created = store.create({
      workspace: "/w",
      provider: "fake",
      id: "lazy",
    });
    created.appendEvent({ type: "todos_updated", todos: [] });
    await created.flush();

    assert.equal(store.resume("lazy"), undefined);
    assert.deepEqual(store.list(), []);

    created.appendMessage({
      role: "user",
      content: [{ type: "text", text: "hello" }],
    });
    await created.flush();

    const resumed = store.resume("lazy");
    assert.ok(resumed);
    assert.deepEqual(
      resumed.events.map((event) => event.type),
      ["session_started", "todos_updated", "user_message"],
    );
    assert.equal(store.list().length, 1);
  });
});

test("listing is scoped by workspace", async () => {
  await withStore(async (store) => {
    const sa = store.create({ workspace: "/a", provider: "fake", id: "a" });
    const sb = store.create({ workspace: "/b", provider: "fake", id: "b" });
    sa.appendMessage({ role: "user", content: [{ type: "text", text: "a" }] });
    sb.appendMessage({ role: "user", content: [{ type: "text", text: "b" }] });
    await sa.flush();
    await sb.flush();
    assert.deepEqual(
      store.list("/a").map((summary) => summary.id),
      ["a"],
    );
    assert.equal(store.list().length, 2);
  });
});

test("resuming restores the newest directory change", async () => {
  await withStore(async (store) => {
    const created = store.create({
      workspace: "/w",
      provider: "fake",
      id: "cd1",
    });
    created.appendMessage({
      role: "user",
      content: [{ type: "text", text: "move" }],
    });
    created.appendDurableEvent?.({
      type: "session_directory_changed",
      directory: "/new/project",
    });
    await created.flush();

    const resumed = store.resume("cd1");
    assert.ok(resumed);
    assert.equal(resumed.workspace, "/new/project");
    assert.deepEqual(
      store.list("/new/project").map((summary) => summary.id),
      ["cd1"],
    );
    assert.equal(store.list("/w").length, 0);
  });
});

test("history lines render retained messages without system prompts", () => {
  const lines = sessionHistoryLines([
    { role: "system", content: "prompt scaffolding" },
    { role: "user", content: [{ type: "text", text: "find the bug" }] },
    {
      role: "assistant",
      content: [{ type: "text", text: "looking" }],
      toolCalls: [{ id: "t1", name: "read", arguments: { path: "a.ts" } }],
    },
    { role: "tool", toolCallId: "t1", name: "read", content: "file body" },
  ]);
  assert.deepEqual(lines, [
    "> find the bug",
    "looking",
    '⚙ read {"path":"a.ts"}',
    "[read] file body",
  ]);
  assert.ok(!lines.some((line) => line.includes("prompt scaffolding")));
});

test("selection follows the newest provider/model event", () => {
  const selection = sessionSelectionFromEvents([
    {
      type: "session_started",
      timestamp: "t",
      sessionId: "s",
      seq: 1,
      provider: "fake",
    },
    {
      type: "model_switched",
      timestamp: "t",
      sessionId: "s",
      seq: 2,
      provider: "openai",
      model: "gpt-4o",
    },
  ]);
  assert.deepEqual(selection, { provider: "openai", model: "gpt-4o" });
});

test("selection follows the newest variant event without erasing older fields", () => {
  const selection = sessionSelectionFromEvents([
    {
      type: "provider_selected",
      timestamp: "t",
      sessionId: "s",
      seq: 1,
      provider: "openai",
      model: "gpt-4o",
      variant: "low",
    },
    {
      type: "variant_selected",
      timestamp: "t",
      sessionId: "s",
      seq: 2,
      provider: "openai",
      model: "gpt-4o",
      variant: "high",
    },
  ]);
  assert.deepEqual(selection, {
    provider: "openai",
    model: "gpt-4o",
    variant: "high",
  });

  const legacy = sessionSelectionFromEvents([
    {
      type: "model_switched",
      timestamp: "t",
      sessionId: "s",
      seq: 1,
      provider: "openai",
      model: "gpt-4o",
      variant: "medium",
    },
    {
      type: "model_switched",
      timestamp: "t",
      sessionId: "s",
      seq: 2,
      provider: "openai",
      model: "gpt-4o",
    },
  ]);
  assert.equal(legacy.variant, "medium");
});

test("a differing variant produces a notice only when provider and model match", () => {
  const notice = providerSwitchNotice(
    { provider: "openai", model: "gpt-4o", variant: "default" },
    { provider: "openai", model: "gpt-4o", variant: "high" },
  );
  assert.match(notice ?? "", /variant high.*Run \/variants/);

  assert.equal(
    providerSwitchNotice(
      { provider: "openai", model: "gpt-4o", variant: "high" },
      { provider: "openai", model: "gpt-4o", variant: "high" },
    ),
    undefined,
  );
  assert.equal(
    providerSwitchNotice(
      { provider: "openai", model: "gpt-4o", variant: "default" },
      { provider: "openai", model: "gpt-4o" },
    ),
    undefined,
  );
  assert.match(
    providerSwitchNotice(
      { provider: "openai", model: "gpt-4o", variant: "default" },
      { provider: "openai", model: "gpt-4o-mini", variant: "high" },
    ) ?? "",
    /Run \/model to switch/,
  );
});

test("provider or model differences produce a switch offer", () => {
  assert.match(
    providerSwitchNotice(
      { provider: "openai", model: "gpt-4o" },
      { provider: "fake", model: "fake-model" },
    ) ?? "",
    /used fake\/fake-model.*Run \/model or \/provider/,
  );
  assert.match(
    providerSwitchNotice(
      { provider: "openai", model: "gpt-4o" },
      { provider: "openai", model: "gpt-4o-mini" },
    ) ?? "",
    /Run \/model to switch/,
  );
  assert.equal(
    providerSwitchNotice(
      { provider: "openai", model: "gpt-4o" },
      { provider: "openai", model: "gpt-4o" },
    ),
    undefined,
  );
});

// Regression (C-06): a crafted session id must not escape the store root on
// create/resume/delete.
test("session ids cannot traverse outside the store root", async () => {
  await withStore(async (store) => {
    const root = dirname(
      store.create({ workspace: "/w", provider: "fake", id: "ok-1" }).filePath!,
    );
    const outsideDir = join(root, "..", "outside-victim");
    mkdirSync(outsideDir, { recursive: true });
    const victim = join(outsideDir, "victim.jsonl");
    writeFileSync(victim, "{}\n");

    assert.throws(
      () =>
        store.create({
          workspace: "/w",
          provider: "fake",
          id: "../outside-victim/pwned",
        }),
      /invalid session id/,
    );
    assert.equal(existsSync(join(outsideDir, "pwned.jsonl")), false);
    assert.throws(
      () => store.resumeSession("../outside-victim/victim"),
      /invalid session id/,
    );
    assert.throws(
      () => store.deleteSession("../outside-victim/victim"),
      /invalid session id/,
    );
    assert.equal(existsSync(victim), true, "outside victim file was deleted");
    assert.throws(() => store.resumeSession("sub/dir"), /invalid session id/);
  });
});
