// Regression M12: a failed JSONL append was swallowed, so flush() resolved
// and callers believed the session was durable. A failure must reach flush()
// and the exposed lastError/degraded state, without breaking the write queue
// for later events.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlSession } from "../../dist/sessions/store.js";
import { parseJsonlEvents } from "../../dist/sessions/recovery.js";

async function withSession(
  run: (session: JsonlSession, filePath: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "m12-persist-"));
  const filePath = join(dir, "session.jsonl");
  const session = new JsonlSession({
    id: "s1",
    workspace: "/w",
    provider: "fake",
    filePath,
  });
  const consoleError = console.error;
  console.error = () => {};
  try {
    await run(session, filePath);
  } finally {
    console.error = consoleError;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a failed append rejects flush once and the queue keeps running", async () => {
  await withSession(async (session, filePath) => {
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "first" }],
    });
    await session.flush();
    assert.equal(session.lastError, undefined);
    assert.equal(session.degraded, false);

    // A directory where the log file should be makes appendFile fail (EISDIR).
    rmSync(filePath);
    mkdirSync(filePath);
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "lost" }],
    });
    await assert.rejects(session.flush());
    assert.ok(
      session.lastError instanceof Error,
      "the failure stays visible after flush reports it",
    );
    assert.equal(session.degraded, false, "flush drained the pending failure");
    await session.flush();

    rmSync(filePath, { recursive: true });
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "recovered" }],
    });
    await session.flush();
    assert.equal(session.degraded, false);

    const persisted = parseJsonlEvents(filePath);
    const last = persisted.at(-1) as any;
    assert.equal(last?.type, "user_message");
    assert.deepEqual(last?.message.content, [
      { type: "text", text: "recovered" },
    ]);
  });
});

test("a healthy session flushes cleanly and replays its backlog in order", async () => {
  await withSession(async (session, filePath) => {
    session.appendEvent({ type: "todos_updated", todos: [] });
    session.appendDurableEvent({
      type: "extension_entry",
      entry: { id: "e1" },
    });
    await session.flush();
    assert.equal(session.degraded, false);
    assert.equal(session.lastError, undefined);

    const events = parseJsonlEvents(filePath);
    assert.deepEqual(
      events.map((event) => event.type),
      ["session_started", "todos_updated", "extension_entry"],
    );
  });
});
