// Regression (session tree, ticket 05): the extension session manager is
// backed by the shared session tree store — extension entries are ordinary
// tree entries with store-assigned stable ids/parents/seqs, labels resolve
// through the tree (latest wins, persisted), and branch/context/projection
// views follow the active root-to-leaf path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemorySession,
  JsonlSessionStore,
} from "../../dist/sessions/store.js";
import {
  EXTENSION_ENTRY_EVENT,
  PiSessionManager,
} from "../../dist/extensions/session-manager.js";

function user(text: string) {
  return { role: "user" as const, content: [{ type: "text" as const, text }] };
}

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), "atom-lite-ext-tree-"));
  return { dir, store: new JsonlSessionStore({ rootDir: join(dir, "s") }) };
}

function sessionEntryByText(session: any, text: string): any {
  const entry = session
    .getEntries()
    .find((e: any) => e.message?.content?.[0]?.text === text);
  assert.ok(entry, `session entry ${JSON.stringify(text)} exists`);
  return entry;
}

test("extension entry ids are stable across repeated reads and resume", async () => {
  const { dir, store } = makeStore();
  try {
    const session = store.create({
      workspace: dir,
      provider: "fake",
      id: "ext-stable",
    });
    const manager = new PiSessionManager({ session });
    const entryId = manager.appendEntry("mark", { v: 1 });
    const messageId = manager.appendCustomMessage("note", "hello");

    const first = manager.getEntries();
    const second = manager.getEntries();
    assert.deepEqual(
      second.map((e: any) => e.id),
      first.map((e: any) => e.id),
      "ids must not churn between reads",
    );
    assert.deepEqual(
      first.map((e: any) => e.id),
      [entryId, messageId],
    );
    assert.equal(first[1].parentId, entryId);
    assert.equal(manager.getEntry(messageId)?.customType, "note");
    assert.equal(manager.getLeafEntry()?.id, messageId);
    assert.deepEqual(manager.buildContextEntries(), [
      { role: "user", content: "hello", customType: "note" },
    ]);

    await session.flush();
    const resumed = store.resume("ext-stable");
    assert.ok(resumed);
    const restored = new PiSessionManager({ session: resumed! });
    assert.deepEqual(
      restored.getEntries().map((e: any) => e.id),
      [entryId, messageId],
      "ids survive resume",
    );
    assert.equal(restored.getEntries()[1].parentId, entryId);
    assert.deepEqual(restored.buildContextEntries(), [
      { role: "user", content: "hello", customType: "note" },
    ]);
    resumed!.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("id-less legacy extension events get deterministic ids, not per-read random ids", () => {
  const events: Record<string, unknown>[] = [
    {
      type: EXTENSION_ENTRY_EVENT,
      customType: "old",
      data: { v: 1 },
    },
    {
      type: EXTENSION_ENTRY_EVENT,
      entryType: "custom_message",
      customType: "note",
      content: "hi",
    },
  ];
  const session = {
    id: "legacy-ext",
    events,
    appendDurableEvent(event: Record<string, unknown>) {
      events.push(event);
      return event;
    },
  };
  const manager = new PiSessionManager({ session: session as any });

  const first = manager.getEntries();
  const second = manager.getEntries();
  assert.equal(first.length, 2);
  assert.deepEqual(
    second.map((e: any) => e.id),
    first.map((e: any) => e.id),
    "legacy entries keep the same id on every read",
  );
  assert.notEqual(first[0].id, first[1].id, "legacy ids are distinct");
  assert.equal(manager.getEntry(first[1].id)?.content, "hi");
  assert.deepEqual(manager.buildContextEntries(), [
    { role: "user", content: "hi", customType: "note" },
  ]);

  const reread = new PiSessionManager({ session: session as any });
  assert.deepEqual(
    reread.getEntries().map((e: any) => e.id),
    first.map((e: any) => e.id),
    "a fresh manager derives the same legacy ids",
  );
});

test("appends parent to the actual session leaf and branch after navigation", async () => {
  const { dir, store } = makeStore();
  try {
    const session = store.create({
      workspace: dir,
      provider: "fake",
      id: "ext-parent",
    });
    const manager = new PiSessionManager({ session });

    session.appendMessage(user("one"));
    const one = sessionEntryByText(session, "one");
    const e1 = manager.appendEntry("first", { n: 1 });
    assert.equal(
      manager.getEntry(e1)?.parentId,
      one.id,
      "extension entry is a child of the current session leaf, not a stale local leaf",
    );
    assert.equal(session.getEntry(e1)?.parentId, one.id);
    assert.equal(typeof (manager.getEntry(e1) as any)?.seq, "number");

    session.appendMessage(user("two"));
    const two = sessionEntryByText(session, "two");
    const cm = manager.appendCustomMessage("note", "branch me not");
    assert.equal(manager.getEntry(cm)?.parentId, two.id);
    const e2seq = (manager.getEntry(cm) as any)?.seq;
    assert.ok(
      typeof e2seq === "number" &&
        e2seq > ((manager.getEntry(e1) as any)?.seq ?? 0),
      "store assigns increasing seqs",
    );

    // Navigate back to "one": the next append branches from there.
    session.setLeafId(one.id);
    const branched = manager.appendEntry("fork-point", { n: 2 });
    assert.equal(session.getEntry(branched)?.parentId, one.id);
    assert.equal(manager.getEntry(branched)?.parentId, one.id);
    assert.equal(manager.getLeafId(), branched);
    assert.equal(manager.getLeafEntry()?.id, branched);

    await session.flush();
    const resumed = store.resume("ext-parent");
    assert.ok(resumed);
    assert.equal(resumed!.getEntry(branched)?.parentId, one.id);
    resumed!.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("branch, context, and projection follow the active path including extension entries", async () => {
  const { dir, store } = makeStore();
  try {
    const session = store.create({
      workspace: dir,
      provider: "fake",
      id: "ext-branch",
    });
    const manager = new PiSessionManager({ session });

    session.appendMessage(user("root prompt"));
    const e1 = manager.appendEntry("kept", { n: 1 });
    const cm1 = manager.appendCustomMessage("note", "on path");
    session.appendMessage(user("second prompt"));
    const e2 = manager.appendEntry("abandoned", { n: 2 });
    const cm2 = manager.appendCustomMessage("note", "off path");

    session.setLeafId(cm1);

    assert.deepEqual(
      manager.getBranch().map((e: any) => e.id),
      [e1, cm1],
      "getBranch returns extension entries on the active path",
    );
    assert.deepEqual(
      manager.getEntries().map((e: any) => e.id),
      [e1, cm1],
      "getEntries reflects the active branch",
    );
    assert.deepEqual(manager.buildContextEntries(), [
      { role: "user", content: "on path", customType: "note" },
    ]);
    const projection = manager.buildSessionProjection() as any;
    assert.deepEqual(
      projection.entries.map((e: any) => e.id),
      [e1, cm1],
    );
    assert.equal(projection.leafId, cm1);
    assert.equal(manager.getLeafId(), cm1);

    // Abandoned entries stay reachable through tree semantics.
    assert.equal(manager.getEntry(e2)?.customType, "abandoned");
    assert.equal(manager.getEntry(cm2)?.content, "off path");
    assert.deepEqual(
      manager.getBranch(cm2).map((e: any) => e.id),
      [e1, cm1, e2, cm2],
    );

    // Leaf reflects the actual tree when the session grows by messages.
    session.appendMessage(user("after nav"));
    assert.equal(manager.getLeafId(), session.getLeafId());
    assert.equal(manager.getLeafEntry(), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("labels resolve latest-wins through the tree and survive resume", async () => {
  const { dir, store } = makeStore();
  try {
    const session = store.create({
      workspace: dir,
      provider: "fake",
      id: "ext-labels",
    });
    const manager = new PiSessionManager({ session });
    session.appendMessage(user("prompt"));
    const entryId = manager.appendEntry("mark", { v: 1 });

    manager.setLabel(entryId, "first");
    assert.equal(manager.getLabel(entryId), "first");
    assert.equal(
      session.getLabel(entryId),
      "first",
      "manager label is a store label entry",
    );

    manager.setLabel(entryId, "second");
    assert.equal(manager.getLabel(entryId), "second", "latest label wins");
    assert.equal(session.getLabel(entryId), "second");

    await session.flush();
    const resumed = store.resume("ext-labels");
    assert.ok(resumed);
    const restored = new PiSessionManager({ session: resumed! });
    assert.equal(restored.getLabel(entryId), "second", "label survives resume");

    restored.setLabel(entryId, undefined);
    assert.equal(restored.getLabel(entryId), undefined);
    assert.equal(resumed!.getLabel(entryId), undefined);
    restored.setLabel(entryId, "again");
    assert.equal(restored.getLabel(entryId), "again");
    restored.setLabel(entryId, "");
    assert.equal(restored.getLabel(entryId), undefined, "empty clears");
    assert.equal(resumed!.getLabel(entryId), undefined);
    resumed!.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in-memory sessions give the manager the same tree-backed behavior", () => {
  const session = new InMemorySession("ext-mem", "/w");
  const manager = new PiSessionManager({ session: session as any });

  session.appendMessage(user("memo prompt"));
  const prompt = sessionEntryByText(session, "memo prompt");
  const e1 = manager.appendEntry("mark", { v: 1 });
  assert.equal(
    session.getEntry(e1)?.parentId,
    prompt.id,
    "extension entry parents to the current leaf",
  );
  const cm = manager.appendCustomMessage("note", "memo");
  assert.equal(manager.getEntry(cm)?.parentId, e1);
  assert.deepEqual(
    manager.getEntries().map((e: any) => e.id),
    [e1, cm],
  );

  manager.setLabel(e1, "kept");
  assert.equal(manager.getLabel(e1), "kept");
  assert.equal(session.getLabel(e1), "kept");

  session.setLeafId(e1);
  assert.deepEqual(
    manager.getBranch().map((e: any) => e.id),
    [e1],
  );
  assert.deepEqual(manager.buildContextEntries(), []);
  const branched = manager.appendEntry("branch", { v: 2 });
  assert.equal(session.getEntry(branched)?.parentId, e1);
});
