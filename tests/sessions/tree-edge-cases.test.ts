// Regression coverage for session-tree edge cases: legacy logs without a
// header are never rewritten on load, foreign versioned header lines are
// understood by resume/listing, copies of paths without a session_started
// entry still persist a versioned header, and header-only sessions are not
// cloneable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  InMemorySession,
  JsonlSessionStore,
} from "../../dist/sessions/store.js";

function user(text: string) {
  return { role: "user" as const, content: [{ type: "text" as const, text }] };
}
function assistant(text: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
  };
}
function texts(session: { messages: readonly any[] }): string[] {
  return session.messages.map((m) =>
    m.content?.[0]?.type === "text" ? m.content[0].text : m.role,
  );
}
function makeStore(): { dir: string; store: JsonlSessionStore } {
  const dir = mkdtempSync(join(tmpdir(), "atom-lite-tree-edge-"));
  return { dir, store: new JsonlSessionStore({ rootDir: dir }) };
}
function rawLines(dir: string, id: string): any[] {
  return readFileSync(join(dir, `${id}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

test("legacy log without session_started loads in place without rewriting", async () => {
  const { dir, store } = makeStore();
  try {
    const original = [
      {
        type: "user_message",
        timestamp: "2026-01-01T00:00:00.000Z",
        sessionId: "legacy-no-header",
        seq: 1,
        message: user("legacy question"),
      },
      {
        type: "assistant_message",
        timestamp: "2026-01-01T00:01:00.000Z",
        sessionId: "legacy-no-header",
        seq: 2,
        message: assistant("legacy answer"),
      },
    ];
    const filePath = join(dir, "legacy-no-header.jsonl");
    const originalText =
      original.map((e) => JSON.stringify(e)).join("\n") + "\n";
    writeFileSync(filePath, originalText);

    const first = store.resume("legacy-no-header");
    assert.ok(first);
    assert.equal(first.header, undefined);
    assert.deepEqual(texts(first), ["legacy question", "legacy answer"]);
    assert.deepEqual(
      first.getEntries().map((e) => [e.id, e.parentId, e.seq]),
      [
        ["legacy-1", null, 1],
        ["legacy-2", "legacy-1", 2],
      ],
    );
    assert.equal(first.getLeafId(), "legacy-2");
    assert.deepEqual(
      first.events.map((e) => e.type),
      ["user_message", "assistant_message"],
    );
    await first.flush?.();
    assert.equal(
      readFileSync(filePath, "utf8"),
      originalText,
      "resuming legacy log must not append header or rewrite lines",
    );

    first.appendMessage(user("legacy followup"));
    await first.flush?.();
    const lines = rawLines(dir, "legacy-no-header");
    assert.equal(lines.length, 3);
    assert.deepEqual(lines[0], original[0], "legacy line untouched");
    assert.deepEqual(lines[1], original[1], "legacy line untouched");
    assert.equal(lines[2].type, "user_message");
    assert.equal(lines[2].parentId, "legacy-2");
    assert.equal(lines[2].seq, 3);
    assert.equal(typeof lines[2].id, "string");
    first.releaseLock?.();

    const resumed = store.resume("legacy-no-header");
    assert.ok(resumed);
    assert.deepEqual(texts(resumed), [
      "legacy question",
      "legacy answer",
      "legacy followup",
    ]);
    assert.equal(resumed.messages.length, 3);
    resumed.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("foreign versioned header log is read by resume, listing, and search", async () => {
  const { dir, store } = makeStore();
  try {
    const header = {
      type: "session",
      version: 1,
      id: "foreign-header",
      timestamp: "2026-02-02T00:00:00.000Z",
      createdAt: "2026-02-02T00:00:00.000Z",
      workspace: "/foreign-proj",
      provider: "openai",
      parentSession: "origin-session",
      cwd: "/foreign-proj",
    };
    const lines = [
      header,
      {
        type: "user_message",
        id: "f1",
        parentId: null,
        timestamp: "2026-02-02T00:01:00.000Z",
        sessionId: "foreign-header",
        seq: 2,
        message: user("foreign question"),
      },
      {
        type: "assistant_message",
        id: "f2",
        parentId: "f1",
        timestamp: "2026-02-02T00:02:00.000Z",
        sessionId: "foreign-header",
        seq: 3,
        message: assistant("foreign answer"),
      },
    ];
    const filePath = join(dir, "foreign-header.jsonl");
    writeFileSync(
      filePath,
      lines.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );

    const resumed = store.resume("foreign-header");
    assert.ok(resumed);
    assert.equal(resumed.header?.id, "foreign-header");
    assert.equal(resumed.header?.version, 1);
    assert.equal(resumed.workspace, "/foreign-proj");
    assert.equal(resumed.provider, "openai");
    assert.equal(resumed.parentSession, "origin-session");
    assert.deepEqual(
      resumed.getEntries().map((e) => e.id),
      ["f1", "f2"],
    );
    assert.deepEqual(texts(resumed), ["foreign question", "foreign answer"]);
    await resumed.flush?.();

    const summary = store.list().find((s) => s.id === "foreign-header");
    assert.ok(summary);
    assert.equal(summary?.workspace, "/foreign-proj");
    assert.equal(summary?.provider, "openai");
    assert.equal(summary?.createdAt, header.createdAt);
    assert.equal(summary?.parentSession, "origin-session");
    assert.equal(summary?.messageCount, 2);
    assert.match(summary?.searchText ?? "", /foreign question/);

    const latest = store.resumeLatest("/foreign-proj");
    assert.ok(latest);
    assert.equal(latest.id, "foreign-header");
    latest.releaseLock?.();
    resumed.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fork and clone of a path without session_started persist a versioned header", async () => {
  const { dir, store } = makeStore();
  try {
    const header = {
      type: "session",
      version: 1,
      id: "legacy-root",
      timestamp: "2026-03-01T00:00:00.000Z",
      createdAt: "2026-03-01T00:00:00.000Z",
      workspace: "/proj",
      provider: "openai",
      cwd: "/proj",
    };
    const lines = [
      header,
      {
        type: "user_message",
        id: "u1",
        parentId: null,
        timestamp: "2026-03-01T00:01:00.000Z",
        sessionId: "legacy-root",
        seq: 2,
        message: user("one"),
      },
      {
        type: "assistant_message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-03-01T00:02:00.000Z",
        sessionId: "legacy-root",
        seq: 3,
        message: assistant("two"),
      },
      {
        type: "user_message",
        id: "u2",
        parentId: "a1",
        timestamp: "2026-03-01T00:03:00.000Z",
        sessionId: "legacy-root",
        seq: 4,
        message: user("three"),
      },
    ];
    writeFileSync(
      join(dir, "legacy-root.jsonl"),
      lines.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
    const source = store.resume("legacy-root");
    assert.ok(source);

    const forked = await store.forkFrom(source, "u2");
    const forkedLines = rawLines(dir, forked.id);
    assert.equal(forkedLines[0].type, "session_started");
    assert.equal(forkedLines[0].version, 1);
    assert.equal(forkedLines[0].workspace, "/proj");
    assert.equal(forkedLines[0].provider, "openai");
    assert.equal(forkedLines[0].parentSession, "legacy-root");
    assert.deepEqual(
      forked.getEntries().map((e) => e.id),
      [forkedLines[0].id, "u1", "a1"],
    );
    assert.deepEqual(
      forkedLines.map((e) => e.seq),
      forkedLines.map((_, i) => i + 1),
    );
    forked.releaseLock?.();

    const reloadedFork = store.resume(forked.id);
    assert.ok(reloadedFork);
    assert.equal(reloadedFork.workspace, "/proj");
    assert.equal(reloadedFork.provider, "openai");
    assert.equal(reloadedFork.parentSession, "legacy-root");
    assert.equal(reloadedFork.header?.workspace, "/proj");
    assert.equal(reloadedFork.header?.provider, "openai");
    assert.deepEqual(texts(reloadedFork), ["one", "two"]);
    reloadedFork.releaseLock?.();

    const cloned = await store.cloneFrom(source);
    const clonedFirst = rawLines(dir, cloned.id)[0];
    assert.equal(clonedFirst.type, "session_started");
    assert.equal(clonedFirst.parentSession, "legacy-root");
    assert.equal(cloned.parentSession, "legacy-root");
    assert.deepEqual(texts(cloned), ["one", "two", "three"]);
    cloned.releaseLock?.();
    source.releaseLock?.();

    const summary = store.list().find((s) => s.id === cloned.id);
    assert.equal(summary?.workspace, "/proj");
    assert.equal(summary?.provider, "openai");
    assert.equal(summary?.parentSession, "legacy-root");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("header-only sessions are not cloneable until a conversation entry exists", async () => {
  const { dir, store } = makeStore();
  try {
    const fresh = store.create({
      workspace: "/w",
      provider: "fake",
      id: "fresh-empty",
    });
    assert.equal(fresh.getLeafId(), fresh.getEntries()[0]?.id);
    await assert.rejects(() => store.cloneFrom(fresh), /Nothing to clone yet/);
    await assert.rejects(() => fresh.clone(), /Nothing to clone yet/);

    fresh.appendMessage(user("only"));
    await fresh.flush?.();
    const first = fresh.getEntries().find((e) => e.type === "user_message");
    assert.ok(first);
    const forked = await store.forkFrom(fresh, first.id);
    await assert.rejects(() => store.cloneFrom(forked), /Nothing to clone yet/);
    await assert.rejects(() => forked.clone(), /Nothing to clone yet/);
    forked.releaseLock?.();

    fresh.appendMessage(assistant("answer"));
    await fresh.flush?.();
    await fresh.truncateToMessageCount?.(0);
    assert.deepEqual(fresh.messages, []);
    await assert.rejects(() => store.cloneFrom(fresh), /Nothing to clone yet/);

    fresh.appendMessage(user("restart"));
    await fresh.flush?.();
    const cloned = await store.cloneFrom(fresh);
    assert.deepEqual(texts(cloned), ["restart"]);
    assert.equal(cloned.parentSession, "fresh-empty");
    cloned.releaseLock?.();
    fresh.releaseLock?.();

    const emptyMem = new InMemorySession("mem-empty", "/w");
    assert.throws(() => emptyMem.clone(), /Nothing to clone yet/);
    emptyMem.appendMessage(user("mem message"));
    const clonedMem = emptyMem.clone();
    assert.deepEqual(texts(clonedMem), ["mem message"]);
    clonedMem.appendMessage(assistant("mem answer"));
    assert.deepEqual(texts(clonedMem), ["mem message", "mem answer"]);
    assert.deepEqual(texts(emptyMem), ["mem message"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Regression (ticket 09): interactive startup records provider/model/
// variant selection, and /rename records a title, before any message
// exists. Those bookkeeping entries alone must not make the session
// cloneable — cloning an empty session stays a clear no-op (spec story 62).
test("startup and rename metadata alone do not make a session cloneable", async () => {
  const { dir, store } = makeStore();
  try {
    const fresh = store.create({
      workspace: "/w",
      provider: "fake",
      id: "meta-empty",
    });
    fresh.appendEvent({
      type: "provider_selected",
      provider: "fake",
      model: "test-model",
      variant: "medium",
    });
    await assert.rejects(() => store.cloneFrom(fresh), /Nothing to clone yet/);
    await assert.rejects(() => fresh.clone(), /Nothing to clone yet/);

    fresh.appendEvent({
      type: "model_switched",
      provider: "fake",
      model: "other-model",
    });
    fresh.appendEvent({ type: "variant_selected", variant: "high" });
    await assert.rejects(() => store.cloneFrom(fresh), /Nothing to clone yet/);

    const renamed = store.create({
      workspace: "/w",
      provider: "fake",
      id: "renamed-empty",
    });
    renamed.appendEvent({ type: "session_renamed", title: "Notes" });
    await assert.rejects(
      () => store.cloneFrom(renamed),
      /Nothing to clone yet/,
    );
    await assert.rejects(() => renamed.clone(), /Nothing to clone yet/);
    renamed.releaseLock?.();

    const mem = new InMemorySession("mem-meta-empty", "/w");
    mem.appendEvent?.({ type: "provider_selected", provider: "fake" });
    assert.throws(() => mem.clone(), /Nothing to clone yet/);

    // Once a real message exists the same path clones normally.
    fresh.appendMessage(user("real prompt"));
    await fresh.flush?.();
    const cloned = await store.cloneFrom(fresh);
    assert.deepEqual(texts(cloned), ["real prompt"]);
    cloned.releaseLock?.();
    fresh.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A branch summary attached at the header is substantive context on the
// active path, so a session carrying only header + summary still clones.
test("a branch summary on the header path is cloneable", async () => {
  const { dir, store } = makeStore();
  try {
    const session = store.create({
      workspace: "/w",
      provider: "fake",
      id: "summary-clone",
    });
    session.appendMessage(user("abandoned attempt"));
    const abandonedLeaf = session.getLeafId() as string;
    const header = session.getEntries()[0];
    assert.equal(header.type, "session_started");
    session.setLeafId(header.id as string);
    session.appendBranchSummary({
      summary: "tried the abandoned route",
      targetId: header.id as string,
      fromLeafId: abandonedLeaf,
    });
    await session.flush?.();

    const cloned = await store.cloneFrom(session);
    assert.deepEqual(texts(cloned), []);
    assert.ok(
      cloned
        .getEntries()
        .some(
          (e) =>
            e.type === "branch_summary" &&
            e.summary === "tried the abandoned route",
        ),
      "the branch summary is copied into the clone",
    );
    cloned.releaseLock?.();
    session.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Regression: an orphan user message (parent missing from the log) is a
// root target — navigating to it moves the leaf to null instead of a
// dangling parent id that setLeafId would reject.
test("orphan user and custom messages resolve to a null root leaf", () => {
  const session = new InMemorySession("orphan", "/w", "fake", {
    entries: [
      {
        type: "user_message",
        id: "orphan-u",
        parentId: "missing-parent",
        timestamp: "2026-05-01T00:00:00.000Z",
        sessionId: "orphan",
        seq: 1,
        message: user("orphaned prompt"),
      },
      {
        type: "custom_message",
        id: "orphan-c",
        parentId: "also-missing",
        timestamp: "2026-05-01T00:01:00.000Z",
        sessionId: "orphan",
        seq: 2,
        content: "orphaned note",
      },
    ],
  });
  const userTarget = session.resolveNavigationTarget("orphan-u");
  assert.ok(userTarget);
  assert.equal(userTarget.newLeafId, null);
  assert.equal(userTarget.editorText, "orphaned prompt");
  assert.doesNotThrow(() => session.setLeafId(userTarget.newLeafId));

  const customTarget = session.resolveNavigationTarget("orphan-c");
  assert.ok(customTarget);
  assert.equal(customTarget.newLeafId, null);
});

// Regression: /new records goal state before any conversation, so a fresh
// session carrying only that bookkeeping must not be cloneable.
test("goal bookkeeping alone does not make a session cloneable", async () => {
  const { dir, store } = makeStore();
  try {
    const fresh = store.create({
      workspace: "/w",
      provider: "fake",
      id: "goal-empty",
    });
    fresh.appendEvent({ type: "goal_updated", goal: null });
    await assert.rejects(() => store.cloneFrom(fresh), /Nothing to clone yet/);
    await assert.rejects(() => fresh.clone(), /Nothing to clone yet/);

    const mem = new InMemorySession("mem-goal-empty", "/w");
    mem.appendEvent?.({ type: "goal_updated", goal: null });
    assert.throws(() => mem.clone(), /Nothing to clone yet/);

    fresh.appendMessage(user("real prompt"));
    await fresh.flush?.();
    const cloned = await store.cloneFrom(fresh);
    assert.deepEqual(texts(cloned), ["real prompt"]);
    cloned.releaseLock?.();
    fresh.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy todo ledger events remain hidden as bookkeeping", () => {
  const mem = new InMemorySession("mem-legacy-todo", "/w");
  mem.appendEvent?.({ type: "todos_updated", todos: [] });
  assert.throws(() => mem.clone(), /Nothing to clone yet/);
});

test("large foreign-header logs list the active-branch count and lineage", () => {
  const { dir, store } = makeStore();
  try {
    const big = "x".repeat(300 * 1024);
    const header = {
      type: "session",
      version: 1,
      id: "big-header",
      timestamp: "2026-04-01T00:00:00.000Z",
      createdAt: "2026-04-01T00:00:00.000Z",
      workspace: "/big-proj",
      provider: "openai",
      parentSession: "big-origin",
      cwd: "/big-proj",
    };
    const entries = [
      {
        type: "user_message",
        id: "b1",
        parentId: null,
        timestamp: "2026-04-01T00:01:00.000Z",
        sessionId: "big-header",
        seq: 2,
        message: user(big),
      },
      {
        type: "assistant_message",
        id: "b2",
        parentId: "b1",
        timestamp: "2026-04-01T00:02:00.000Z",
        sessionId: "big-header",
        seq: 3,
        message: assistant("answer"),
      },
    ];
    writeFileSync(
      join(dir, "big-header.jsonl"),
      [header, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
    const summary = store.list().find((s) => s.id === "big-header");
    assert.ok(summary);
    assert.equal(summary?.workspace, "/big-proj");
    assert.equal(summary?.provider, "openai");
    assert.equal(summary?.parentSession, "big-origin");
    assert.equal(summary?.messageCount, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
