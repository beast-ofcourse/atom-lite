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

test("a failed append stays queued for retry and is reported on every flush", async () => {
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
    assert.equal(session.degraded, true, "the failed batch is still pending");
    await assert.rejects(
      session.flush(),
      "a still-failing batch is retried, not silently dropped",
    );

    rmSync(filePath, { recursive: true });
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "recovered" }],
    });
    await session.flush();
    assert.equal(session.degraded, false);

    const persisted = parseJsonlEvents(filePath);
    const texts = persisted
      .filter((event) => event.type === "user_message")
      .map((event: any) => event.message.content[0].text);
    assert.deepEqual(texts, ["lost", "recovered"]);
  });
});

test("a healthy session flushes cleanly and replays its backlog in order", async () => {
  await withSession(async (session, filePath) => {
    session.appendEvent({ type: "goal_updated", goal: null });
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
      ["session_started", "goal_updated", "extension_entry"],
    );
  });
});
