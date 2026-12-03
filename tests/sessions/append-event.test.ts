// Regression C7: JsonlSessionStore.appendEvent used to resume a session
// (taking its ownership lock), discard it without releasing the lock, and
// return before the queued append reached disk.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlSessionStore } from "../../dist/sessions/store.js";
import { parseJsonlEvents } from "../../dist/sessions/recovery.js";

async function withStore(
  run: (store: JsonlSessionStore, dir: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "append-event-"));
  try {
    await run(new JsonlSessionStore({ rootDir: dir }), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function seed(store: JsonlSessionStore, id: string): Promise<void> {
  const session = store.create({ workspace: "/w", provider: "fake", id });
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "hello" }],
  });
  await session.flush();
  session.releaseLock();
}

test("appendEvent is durable when it resolves and releases its lock", async () => {
  await withStore(async (store, dir) => {
    await seed(store, "s1");
    const lockPath = join(dir, "s1.jsonl.lock");

    const event = await store.appendEvent("s1", {
      type: "todos_updated",
      todos: [],
    });
    assert.equal(event?.type, "todos_updated");
    assert.equal(existsSync(lockPath), false, "lock file drained");

    const onDisk = parseJsonlEvents(join(dir, "s1.jsonl"));
    assert.ok(
      onDisk.some((ev) => ev.type === "todos_updated"),
      "event on disk before appendEvent resolved",
    );

    const resumed = store.resumeSession("s1");
    assert.ok(resumed, "session can be resumed afterwards");
    resumed.releaseLock();
    assert.equal(store.deleteSession("s1"), true);
  });
});

test("appendEvent on a missing session returns undefined and leaves no lock", async () => {
  await withStore(async (store, dir) => {
    assert.equal(await store.appendEvent("missing", { type: "x" }), undefined);
    assert.equal(existsSync(join(dir, "missing.jsonl.lock")), false);
  });
});

test("appendEvent releases only its own lock share", async () => {
  await withStore(async (store, dir) => {
    const created = store.create({
      workspace: "/w",
      provider: "fake",
      id: "s1",
    });
    created.appendMessage({
      role: "user",
      content: [{ type: "text", text: "hello" }],
    });
    await created.flush();
    const lockPath = join(dir, "s1.jsonl.lock");
    assert.equal(existsSync(lockPath), true);

    await store.appendEvent("s1", { type: "note" });
    assert.equal(
      existsSync(lockPath),
      true,
      "the creating session still owns the lock",
    );

    created.releaseLock();
    assert.equal(existsSync(lockPath), false);
  });
});

test("the append alias is also durable and releases the lock", async () => {
  await withStore(async (store, dir) => {
    await seed(store, "s1");
    const event = await store.append("s1", { type: "alias_event" });
    assert.equal(event?.type, "alias_event");
    assert.equal(existsSync(join(dir, "s1.jsonl.lock")), false);
    assert.ok(
      parseJsonlEvents(join(dir, "s1.jsonl")).some(
        (ev) => ev.type === "alias_event",
      ),
    );
  });
});

test(
  "appendEvent rejects when the write fails",
  { skip: process.getuid?.() === 0 },
  async () => {
    await withStore(async (store, dir) => {
      const created = store.create({
        workspace: "/w",
        provider: "fake",
        id: "s1",
      });
      created.appendMessage({
        role: "user",
        content: [{ type: "text", text: "hello" }],
      });
      await created.flush();
      const file = join(dir, "s1.jsonl");
      chmodSync(file, 0o444);
      try {
        await assert.rejects(store.appendEvent("s1", { type: "will_fail" }));
      } finally {
        chmodSync(file, 0o644);
      }
      assert.equal(
        existsSync(join(dir, "s1.jsonl.lock")),
        true,
        "the creating session still owns the lock",
      );
      created.releaseLock();
      assert.equal(existsSync(join(dir, "s1.jsonl.lock")), false);
    });
  },
);
