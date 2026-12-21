// Fork/clone (ticket 02): new linked session files from the live tree after
// flushing, path-only copies with preserved entry ids and fresh seqs,
// materialized labels, remapped compaction references, lock ownership and
// failure cleanup, and in-memory parity.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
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
function entryByText(session: any, text: string): any {
  const entry = session
    .getEntries()
    .find((e: any) => e.message?.content?.[0]?.text === text);
  assert.ok(entry, `entry ${JSON.stringify(text)} exists`);
  return entry;
}
function makeStore(): { dir: string; store: JsonlSessionStore } {
  const dir = mkdtempSync(join(tmpdir(), "atom-lite-fork-"));
  return { dir, store: new JsonlSessionStore({ rootDir: dir }) };
}
function jsonlFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort();
}

test("fork before a middle user message copies only the root-to-parent path with lineage", async () => {
  const { dir, store } = makeStore();
  try {
    const source = store.create({
      workspace: "/proj",
      provider: "fake",
      id: "src1",
    });
    source.appendMessage(user("first prompt"));
    source.appendMessage(assistant("first answer"));
    source.appendMessage(user("second prompt"));
    source.appendMessage(assistant("second answer"));
    await source.flush?.();
    const sourceBytes = readFileSync(join(dir, "src1.jsonl"), "utf8");
    const secondPrompt = entryByText(source, "second prompt");
    const activePath = source.getActivePath();
    const keptIds = activePath
      .slice(0, activePath.indexOf(secondPrompt))
      .map((e) => e.id);

    const forked = await store.forkFrom(source, secondPrompt.id);
    assert.notEqual(forked.id, source.id);
    assert.equal(forked.parentSession, "src1");
    assert.equal(forked.header?.parentSession, "src1");
    assert.equal(forked.workspace, "/proj");
    assert.equal(forked.provider, "fake");
    assert.deepEqual(texts(forked), ["first prompt", "first answer"]);
    // Entry ids preserved for retained entries; seqs fresh in path order.
    assert.deepEqual(
      forked.getEntries().map((e) => e.id),
      keptIds,
      "retained entry ids preserved",
    );
    assert.deepEqual(
      forked.getEntries().map((e) => e.seq),
      forked.getEntries().map((_, i) => i + 1),
      "fresh monotonic seqs in path order",
    );
    assert.ok(
      forked.getEntries().every((e) => e.sessionId === forked.id),
      "session ids rewritten",
    );
    assert.equal(forked.getEntries()[0].parentId, null);

    // Source untouched and still owning its lock; fork owns its own.
    assert.equal(
      readFileSync(join(dir, "src1.jsonl"), "utf8"),
      sourceBytes,
      "source file unchanged",
    );
    assert.equal(existsSync(join(dir, "src1.jsonl.lock")), true);
    assert.equal(existsSync(join(dir, `${forked.id}.jsonl.lock`)), true);
    forked.releaseLock?.();
    source.releaseLock?.();

    const resumed = store.resume(forked.id);
    assert.ok(resumed);
    assert.deepEqual(texts(resumed), ["first prompt", "first answer"]);
    assert.equal(resumed.parentSession, "src1");
    resumed.releaseLock?.();

    const listing = store.list("/proj");
    const summary = listing.find((s) => s.id === forked.id);
    assert.equal(summary?.parentSession, "src1", "listing carries lineage");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fork before the first user message yields an empty linked session", async () => {
  const { dir, store } = makeStore();
  try {
    const source = store.create({
      workspace: "/w",
      provider: "fake",
      id: "src-first",
    });
    source.appendMessage(user("only prompt"));
    await source.flush?.();
    const first = entryByText(source, "only prompt");

    const forked = await store.forkFrom(source, first.id);
    assert.deepEqual(texts(forked), []);
    assert.equal(forked.parentSession, "src-first");
    forked.releaseLock?.();
    source.releaseLock?.();

    const resumed = store.resume(forked.id);
    assert.ok(resumed);
    assert.deepEqual(resumed.messages, []);
    resumed.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fork and clone drop a delegated role from the copied header", async () => {
  const { dir, store } = makeStore();
  try {
    const source = store.create({
      workspace: "/w",
      provider: "fake",
      id: "child-src",
      role: "subagent",
    });
    source.appendMessage(user("child prompt"));
    source.appendMessage(assistant("child answer"));
    await source.flush?.();
    const leaf = source.getLeafId();
    assert.ok(leaf);

    const forked = await store.forkFrom(source, leaf);
    const cloned = await store.cloneFrom(source);
    assert.equal(forked.header?.role, undefined);
    assert.equal(cloned.header?.role, undefined);
    const listed = store.listSessions("/w").map((entry) => entry.id);
    assert.equal(listed.includes("child-src"), false);
    assert.equal(listed.includes(forked.id), true);
    assert.equal(listed.includes(cloned.id), true);
    forked.releaseLock?.();
    cloned.releaseLock?.();
    source.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clone copies only the active path and materializes labels onto retained targets", async () => {
  const { dir, store } = makeStore();
  try {
    const s = store.create({ workspace: "/w", provider: "fake", id: "src2" });
    s.appendMessage(user("shared prompt"));
    s.appendMessage(assistant("abandoned answer"));
    const shared = entryByText(s, "shared prompt");
    const abandoned = entryByText(s, "abandoned answer");
    s.setLeafId(shared.id);
    s.appendMessage(assistant("active answer"));
    // Labels from the abandoned-side leaf: one target on the active path,
    // one only on the abandoned branch.
    s.setLabel(shared.id, "shared bookmark");
    s.setLabel(abandoned.id, "abandoned bookmark");
    await s.flush?.();

    const cloned = await store.cloneFrom(s);
    assert.equal(cloned.parentSession, "src2");
    assert.deepEqual(texts(cloned), ["shared prompt", "active answer"]);
    const clonedTexts = cloned
      .getEntries()
      .map((e) => e.message?.content?.[0]?.text)
      .filter(Boolean);
    assert.equal(
      clonedTexts.includes("abandoned answer"),
      false,
      "clone excludes abandoned branches",
    );
    assert.equal(cloned.getLabel(shared.id), "shared bookmark");
    assert.equal(
      cloned.getLabel(abandoned.id),
      undefined,
      "labels for non-retained targets are not materialized",
    );
    cloned.releaseLock?.();
    s.releaseLock?.();

    const resumed = store.resume(cloned.id);
    assert.ok(resumed);
    assert.equal(resumed.getLabel(shared.id), "shared bookmark");
    resumed.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clone and fork remap compaction coverage and kept-entry references onto the copied path", async () => {
  const { dir, store } = makeStore();
  try {
    const s = store.create({ workspace: "/w", provider: "fake", id: "src3" });
    s.appendMessage(user("m1"));
    s.appendMessage(assistant("m2"));
    const m1 = entryByText(s, "m1");
    const m2 = entryByText(s, "m2");
    s.appendEvent({
      type: "context_compacted",
      summary: "compacted summary",
      coveredCount: 2,
      keptCount: 2,
      keptEntryIds: [m1.id, m2.id, "not-on-path"],
    });
    s.appendMessage(user("m3"));
    s.appendMessage(assistant("m4"));
    await s.flush?.();

    const cloned = await store.cloneFrom(s);
    const cloneCompaction = cloned
      .getEntries()
      .find((e) => e.type === "context_compacted");
    assert.equal(cloneCompaction?.coveredCount, 2);
    assert.equal(cloneCompaction?.keptCount, 2);
    assert.deepEqual(cloneCompaction?.keptEntryIds, [m1.id, m2.id]);
    cloned.releaseLock?.();

    const m4 = entryByText(s, "m4");
    const forked = await store.forkFrom(s, m4.id);
    const forkCompaction = forked
      .getEntries()
      .find((e) => e.type === "context_compacted");
    assert.equal(forkCompaction?.coveredCount, 2);
    assert.equal(
      forkCompaction?.keptCount,
      1,
      "kept count recomputed against the copied path (only m3 retained)",
    );
    forked.releaseLock?.();
    s.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fork and clone flush pending source writes first", async () => {
  const { dir, store } = makeStore();
  try {
    const s = store.create({ workspace: "/w", provider: "fake", id: "src4" });
    s.appendMessage(user("pending one"));
    // No flush: the write is still queued in the async writer.
    const pending = entryByText(s, "pending one");
    const forked = await store.forkFrom(s, pending.id);
    // Fork before the pending message copies only its parent path...
    assert.deepEqual(texts(forked), []);
    forked.releaseLock?.();

    s.appendMessage(assistant("pending answer"));
    const cloned = await store.cloneFrom(s);
    assert.deepEqual(
      texts(cloned),
      ["pending one", "pending answer"],
      "clone includes the newest unflushed appends",
    );
    cloned.releaseLock?.();
    s.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clone with no leaf fails cleanly and unknown fork entries leave no stray files", async () => {
  const { dir, store } = makeStore();
  try {
    const mem = new InMemorySession("empty-mem", "/w");
    assert.throws(() => mem.clone(), /Nothing to clone yet/);

    const s = store.create({ workspace: "/w", provider: "fake", id: "src5" });
    s.appendMessage(user("hello"));
    await s.flush?.();
    const before = jsonlFiles(dir);
    await assert.rejects(store.forkFrom(s, "no-such-entry"), /unknown/);
    assert.deepEqual(
      jsonlFiles(dir),
      before,
      "no stray session file on failure",
    );
    assert.equal(
      readdirSync(dir).some(
        (f) => f.endsWith(".lock") && f !== "src5.jsonl.lock",
      ),
      false,
      "no stray lock files on failure",
    );
    assert.deepEqual(texts(s), ["hello"], "source still active after failure");
    s.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "a failed clone (unwritable store dir) leaves no stray new session file",
  { skip: process.getuid?.() === 0 },
  async () => {
    const { dir, store } = makeStore();
    try {
      const s = store.create({
        workspace: "/w",
        provider: "fake",
        id: "src6",
      });
      s.appendMessage(user("hello"));
      await s.flush?.();
      const before = jsonlFiles(dir);

      chmodSync(dir, 0o555);
      try {
        await assert.rejects(store.cloneFrom(s));
      } finally {
        chmodSync(dir, 0o755);
      }
      s.releaseLock?.();
      assert.deepEqual(
        jsonlFiles(dir),
        before,
        "partial clone file cleaned up",
      );
      assert.equal(
        readdirSync(dir).filter((f) => f.endsWith(".lock")).length,
        0,
        "no stray lock files after failed clone",
      );
    } finally {
      try {
        chmodSync(dir, 0o755);
      } catch {
        // already restored
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("session convenience forkBefore/clone delegate to the store", async () => {
  const { dir, store } = makeStore();
  try {
    const s = store.create({ workspace: "/w", provider: "fake", id: "src7" });
    s.appendMessage(user("one"));
    s.appendMessage(user("two"));
    await s.flush?.();

    const cloned = await s.clone();
    assert.deepEqual(texts(cloned), ["one", "two"]);
    assert.equal(cloned.parentSession, "src7");
    cloned.releaseLock?.();

    const two = entryByText(s, "two");
    const forked = await s.forkBefore(two.id);
    assert.deepEqual(texts(forked), ["one"]);
    forked.releaseLock?.();
    s.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fork after truncation reflects the truncated branch", async () => {
  const { dir, store } = makeStore();
  try {
    const s = store.create({ workspace: "/w", provider: "fake", id: "src8" });
    s.appendMessage(user("keep"));
    s.appendMessage(assistant("drop me"));
    s.appendMessage(user("after drop"));
    await s.truncateToMessageCount?.(1);
    s.appendMessage(assistant("replacement"));
    await s.flush?.();

    const replacement = entryByText(s, "replacement");
    const forked = await store.forkFrom(s, replacement.id);
    assert.deepEqual(texts(forked), ["keep"]);
    assert.equal(
      forked
        .getEntries()
        .some((e) => e.message?.content?.[0]?.text === "drop me"),
      false,
      "truncated turn absent from the fork",
    );
    forked.releaseLock?.();
    s.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in-memory fork and clone preserve ids, labels, lineage and leave the source untouched", () => {
  const s = new InMemorySession("mem-src", "/w", "fake");
  s.appendMessage(user("alpha"));
  s.appendMessage(assistant("beta"));
  s.appendMessage(user("gamma"));
  const alpha = entryByText(s, "alpha");
  const beta = entryByText(s, "beta");
  s.setLabel(beta.id, "mem label");
  const beforeEntries = s.getEntries().map((e) => ({ ...e }));
  const beforeLeaf = s.getLeafId();

  const cloned = s.clone();
  assert.notEqual(cloned.id, s.id);
  assert.equal(cloned.parentSession, "mem-src");
  assert.deepEqual(
    cloned
      .getEntries()
      .filter((e) => e.type !== "label")
      .map((e) => e.id),
    s
      .getEntries()
      .filter((e) => e.type !== "label")
      .map((e) => e.id),
    "entry ids preserved",
  );
  assert.deepEqual(
    cloned.getEntries().map((e) => e.seq),
    cloned.getEntries().map((_, i) => i + 1),
    "fresh seqs",
  );
  assert.equal(cloned.getLabel(beta.id), "mem label");

  const gamma = entryByText(s, "gamma");
  const forked = s.forkBefore(gamma.id);
  assert.deepEqual(texts(forked), ["alpha", "beta"]);
  assert.equal(forked.parentSession, "mem-src");
  assert.equal(forked.header?.parentSession, "mem-src");

  // Source untouched by both operations.
  assert.deepEqual(
    s.getEntries().map((e) => ({ ...e })),
    beforeEntries,
  );
  assert.equal(s.getLeafId(), beforeLeaf);
  void alpha;
});

test("in-memory fork before the first entry yields an empty linked session", () => {
  const s = new InMemorySession("mem-first", "/w");
  s.appendMessage(user("very first"));
  const first = entryByText(s, "very first");
  const forked = s.forkBefore(first.id);
  assert.deepEqual(forked.getEntries(), []);
  assert.deepEqual(forked.messages, []);
  assert.equal(forked.parentSession, "mem-first");
  assert.equal(forked.getLeafId(), null);
});
