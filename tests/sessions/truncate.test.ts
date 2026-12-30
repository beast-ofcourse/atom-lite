// Spec: .scratch/web-edit-rerun-voice-dictation/spec.md — truncation primitive.
// Pins the contract edit-and-rerun depends on: truncating a session cuts
// messages AND events to the kept prefix, seq numbering continues cleanly,
// and a durable reload cannot resurrect the dropped turn.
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

test("durable truncate cuts messages and events, reload shows only kept prefix plus later appends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-lite-truncate-"));
  try {
    const store = new JsonlSessionStore(dir);
    const created = store.create({
      workspace: "/w",
      provider: "fake",
      id: "t1",
    });
    created.appendMessage(user("keep me"));
    created.appendMessage(assistant("answer one"));
    created.appendMessage(user("drop me"));
    created.appendMessage(assistant("answer two"));
    await created.flush?.();

    await created.truncateToMessageCount?.(2);
    assert.deepEqual(texts(created), ["keep me", "answer one"]);

    created.appendMessage(user("replacement"));
    await created.flush?.();

    const resumed = store.resume("t1");
    assert.ok(resumed);
    assert.deepEqual(texts(resumed), ["keep me", "answer one", "replacement"]);
    const seqs = resumed.events.map((e) => e.seq);
    assert.equal(new Set(seqs).size, seqs.length, "seqs must be unique");
    assert.ok(
      seqs.every((s, i) => s === undefined || i === 0 || s > seqs[i - 1]!),
      "seqs must increase",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("truncate to zero keeps only pre-message events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-lite-truncate-"));
  try {
    const store = new JsonlSessionStore(dir);
    const created = store.create({
      workspace: "/w",
      provider: "fake",
      id: "t0",
    });
    created.appendMessage(user("drop everything"));
    await created.flush?.();
    await created.truncateToMessageCount?.(0);
    assert.equal(created.messages.length, 0);
    assert.ok(created.events.every((e) => e.type === "session_started"));
    const resumed = store.resume("t0");
    assert.ok(resumed);
    assert.equal(resumed.messages.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("truncate beyond current length is a no-op", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-lite-truncate-"));
  try {
    const store = new JsonlSessionStore(dir);
    const created = store.create({
      workspace: "/w",
      provider: "fake",
      id: "tn",
    });
    created.appendMessage(user("only"));
    await created.flush?.();
    const before = created.events.length;
    await created.truncateToMessageCount?.(99);
    assert.equal(created.messages.length, 1);
    assert.equal(created.events.length, before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("truncate still cuts events when messages were already shortened (undo order)", async () => {
  const session = new InMemorySession("m2", "/w");
  session.appendMessage(user("keep"));
  session.appendMessage(user("drop"));
  // UndoManager truncates messages in place before the store truncation runs.
  session.messages.length = 1;
  await session.truncateToMessageCount?.(1);
  assert.deepEqual(texts(session), ["keep"]);
  assert.deepEqual(
    session.events.filter((e) => e.type === "user_message").length,
    1,
  );
});

test("truncating a foreign-header session preserves its leading header", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-lite-truncate-foreign-"));
  try {
    const file = join(dir, "foreign.jsonl");
    const header = {
      type: "session",
      version: 1,
      id: "foreign",
      timestamp: "2026-02-02T00:00:00.000Z",
      createdAt: "2026-02-02T00:00:00.000Z",
      workspace: "/foreign-proj",
      provider: "openai",
      parentSession: "origin-session",
      cwd: "/foreign-proj",
    };
    writeFileSync(
      file,
      [
        header,
        {
          type: "user_message",
          id: "f1",
          parentId: null,
          timestamp: "2026-02-02T00:01:00.000Z",
          sessionId: "foreign",
          seq: 2,
          message: user("one"),
        },
        {
          type: "assistant_message",
          id: "f2",
          parentId: "f1",
          timestamp: "2026-02-02T00:02:00.000Z",
          sessionId: "foreign",
          seq: 3,
          message: assistant("two"),
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    const store = new JsonlSessionStore({ rootDir: dir });
    const resumed = store.resume("foreign");
    assert.ok(resumed);
    await resumed.truncateToMessageCount?.(1);
    resumed.releaseLock?.();

    const firstLine = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
    assert.equal(firstLine.type, "session");
    const reopened = store.resume("foreign");
    assert.ok(reopened);
    assert.equal(reopened.workspace, "/foreign-proj");
    assert.equal(reopened.provider, "openai");
    assert.equal(reopened.parentSession, "origin-session");
    reopened.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in-memory truncate mirrors durable semantics", async () => {
  const session = new InMemorySession("m1", "/w");
  session.appendMessage(user("keep"));
  session.appendMessage(user("drop"));
  session.appendMessage(assistant("gone"));
  await session.truncateToMessageCount?.(1);
  assert.deepEqual(texts(session), ["keep"]);
  session.appendMessage(assistant("after"));
  assert.deepEqual(texts(session), ["keep", "after"]);
  const seqs = session.events.map((e) => e.seq);
  assert.equal(new Set(seqs).size, seqs.length);
});
