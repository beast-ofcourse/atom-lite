// Regression for M10: appendEntry dropped async writer rejections (an
// unhandled rejection at process level) and appendCustomMessage never reached
// the session log, so getEntries/buildContextEntries/buildSessionProjection
// lost custom messages once the session could persist.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EXTENSION_ENTRY_EVENT,
  PiSessionManager,
} from "../../dist/extensions/session-manager.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

function recordingSession() {
  const events: Record<string, unknown>[] = [];
  const writes: Record<string, unknown>[] = [];
  const session = {
    id: "s-m10",
    cwd: "/workspace",
    events,
    appendDurableEvent(event: Record<string, unknown>) {
      writes.push(event);
      events.push(event);
      return Promise.resolve(event);
    },
  };
  return { session, events, writes };
}

test("custom messages and entries round-trip after the writer persists them", async () => {
  const { session, writes } = recordingSession();
  const manager = new PiSessionManager({ session });

  const entryId = manager.appendEntry("mark", { v: 1 });
  const messageId = manager.appendCustomMessage("note", "hello", false, {
    source: "test",
  });
  await settle();

  assert.equal(writes.length, 2);
  assert.equal(writes[0].type, EXTENSION_ENTRY_EVENT);
  assert.equal(writes[0].entryType, undefined, "entry shape stays compatible");
  assert.deepEqual(Object.keys(writes[0]).sort(), [
    "customType",
    "data",
    "id",
    "parentId",
    "timestamp",
    "type",
  ]);

  const entries = manager.getEntries();
  assert.deepEqual(
    entries.map((entry) => entry.type),
    ["custom", "custom_message"],
  );
  const message = entries.find((entry) => entry.id === messageId)!;
  assert.equal(message.customType, "note");
  assert.equal(message.content, "hello");
  assert.equal(message.display, false);
  assert.deepEqual(message.details, { source: "test" });
  assert.equal(message.parentId, entryId);

  const context = [{ role: "user", content: "hello", customType: "note" }];
  assert.deepEqual(manager.buildContextEntries(), context);
  assert.deepEqual(manager.buildSessionProjection().entries, entries);

  const restored = new PiSessionManager({ session });
  assert.deepEqual(
    restored.getEntries().map((entry) => entry.type),
    ["custom", "custom_message"],
  );
  assert.deepEqual(restored.buildContextEntries(), context);
});

test("a rejecting async writer is handled instead of becoming an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  const surfaced: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => surfaced.push(args);
  process.on("unhandledRejection", onUnhandled);
  try {
    const session = {
      id: "s-reject",
      events: [] as Record<string, unknown>[],
      appendDurableEvent: () => Promise.reject(new Error("disk full")),
    };
    const manager = new PiSessionManager({ session });

    manager.appendEntry("mark", { v: 1 });
    const messageId = manager.appendCustomMessage("note", "hello");
    await settle();
    await settle();

    assert.deepEqual(unhandled, []);
    assert.equal(surfaced.length, 2, "each failed write is surfaced");
    assert.match(String(surfaced[0][1]), /disk full/);

    assert.ok(manager.getEntries().some((entry) => entry.id === messageId));
    manager.appendEntry("after", { ok: true });
    assert.ok(
      manager.getEntries().some((entry) => entry.customType === "after"),
    );
  } finally {
    console.error = originalError;
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a synchronously throwing writer does not break the turn", () => {
  const surfaced: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => surfaced.push(args);
  try {
    const session = {
      id: "s-throw",
      events: [] as Record<string, unknown>[],
      appendDurableEvent(): never {
        throw new Error("sync boom");
      },
    };
    const manager = new PiSessionManager({ session });

    assert.doesNotThrow(() => manager.appendEntry("mark", { v: 1 }));
    assert.doesNotThrow(() => manager.appendCustomMessage("note", "hello"));

    assert.equal(surfaced.length, 2);
    assert.match(String(surfaced[0][1]), /sync boom/);
    assert.deepEqual(
      manager.getEntries().map((entry) => entry.type),
      ["custom", "custom_message"],
    );
    assert.equal(manager.getLeafEntry()?.type, "custom_message");
  } finally {
    console.error = originalError;
  }
});

test("an appendEvent-only host keeps custom messages visible in-process", () => {
  const events: Record<string, unknown>[] = [];
  const session = {
    id: "s-append",
    events,
    appendEvent(event: Record<string, unknown>) {
      events.push(event);
      return event;
    },
  };
  const manager = new PiSessionManager({ session });

  manager.appendEntry("mark", { v: 1 });
  manager.appendCustomMessage("note", "hello");

  assert.deepEqual(
    manager.getEntries().map((entry) => entry.type),
    ["custom", "custom_message"],
  );
  assert.deepEqual(manager.buildContextEntries(), [
    { role: "user", content: "hello", customType: "note" },
  ]);
});
