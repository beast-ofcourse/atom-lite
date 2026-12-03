// parseJsonlEvents: crash-recovery contract for session replay. A torn
// (crash-in-progress) JSONL file must replay everything before the damage.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJsonlEvents, recoverTail } from "../../dist/sessions/recovery.js";
import { JsonlSessionStore } from "../../dist/sessions/store.js";

function tmpFile(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "recovery-"));
  const p = join(dir, "s.jsonl");
  writeFileSync(p, lines.join("\n") + (lines.length ? "\n" : ""));
  return p;
}

function tmpBuffer(content: Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), "recovery-"));
  const p = join(dir, "s.jsonl");
  writeFileSync(p, content);
  return p;
}

test("parses every valid line into an event", () => {
  const events = parseJsonlEvents(
    tmpFile([
      JSON.stringify({ type: "session_started", id: "s" }),
      JSON.stringify({ type: "message", role: "user" }),
    ]),
  );
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "session_started");
});

test("a torn tail keeps all earlier valid events", () => {
  const events = parseJsonlEvents(
    tmpFile([
      JSON.stringify({ type: "session_started", id: "s" }),
      JSON.stringify({ type: "message", role: "user" }),
      '{"type": "message", "role": "assista', // crash mid-write
    ]),
  );
  assert.equal(events.length, 2, "partial line dropped, prefix kept");
});

test("a corrupt line mid-file stops replay without discarding the prefix", () => {
  const events = parseJsonlEvents(
    tmpFile([
      JSON.stringify({ type: "a" }),
      "not json",
      JSON.stringify({ type: "c" }),
    ]),
  );
  // Documented behavior: break at the first bad line, keep the prefix.
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "a");
});

test("blank lines are ignored", () => {
  const events = parseJsonlEvents(
    tmpFile(["", JSON.stringify({ type: "a" }), "   "]),
  );
  assert.equal(events.length, 1);
});

test("non-object JSON lines are skipped, not fatal", () => {
  const events = parseJsonlEvents(
    tmpFile([JSON.stringify("just a string"), JSON.stringify({ type: "a" })]),
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "a");
});

test("missing and unreadable files return no events", () => {
  assert.deepEqual(parseJsonlEvents("/nonexistent/path/s.jsonl"), []);
});

test("empty file returns no events", () => {
  assert.deepEqual(parseJsonlEvents(tmpFile([])), []);
});

test("recoverTail reports the valid prefix byte length and dropped bytes", () => {
  const valid =
    [
      JSON.stringify({ type: "session_started", text: "héllo" }),
      JSON.stringify({ type: "message", text: "日本語" }),
    ].join("\n") + "\n";
  const torn = '{"type":"message","text":"torn';
  const result = recoverTail(tmpBuffer(Buffer.from(valid + torn, "utf8")));
  assert.equal(result.events.length, 2);
  assert.equal(result.validBytes, Buffer.byteLength(valid));
  assert.equal(result.dropped, Buffer.byteLength(torn));
  assert.equal(result.endsWithNewline, true);
});

test("recoverTail measures CRLF lines from the raw bytes", () => {
  const valid =
    JSON.stringify({ type: "a" }) +
    "\r\n" +
    JSON.stringify({ type: "b" }) +
    "\r\n";
  const torn = '{"type":"c"';
  const result = recoverTail(tmpBuffer(Buffer.from(valid + torn)));
  assert.equal(result.events.length, 2);
  assert.equal(result.validBytes, Buffer.byteLength(valid));
  assert.equal(result.dropped, Buffer.byteLength(torn));
});

test("recoverTail keeps an unterminated valid last line but flags the boundary", () => {
  const raw = Buffer.from(JSON.stringify({ type: "a" }));
  const result = recoverTail(tmpBuffer(raw));
  assert.equal(result.events.length, 1);
  assert.equal(result.validBytes, raw.length);
  assert.equal(result.dropped, 0);
  assert.equal(result.endsWithNewline, false);
});

// Regression C6: a torn tail used to be replayed but never repaired, so the
// next append merged with the partial line and every later event was lost.
test("resume truncates a torn tail before appending and keeps earlier events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recovery-repair-"));
  try {
    const store = new JsonlSessionStore({ rootDir: dir });
    const id = "repair-session";
    const file = join(dir, `${id}.jsonl`);
    const valid =
      [
        JSON.stringify({
          type: "session_started",
          timestamp: "t1",
          sessionId: id,
          seq: 1,
          workspace: "/w",
          provider: "fake",
        }),
        JSON.stringify({
          type: "user_message",
          timestamp: "t2",
          sessionId: id,
          seq: 2,
          message: { role: "user", content: "hello" },
        }),
      ].join("\n") + "\n";
    writeFileSync(
      file,
      valid + `{"type":"assistant_message","sessionId":"${id}`,
    );

    const resumed = store.resumeSession(id);
    assert.ok(resumed);
    try {
      assert.equal(
        statSync(file).size,
        Buffer.byteLength(valid),
        "torn tail truncated on resume",
      );
      resumed.appendEvent({ type: "after_repair" });
      await resumed.flush();
    } finally {
      resumed.releaseLock();
    }

    const reopened = store.resumeSession(id);
    assert.ok(reopened);
    try {
      const types = reopened.events.map((event) => event.type);
      assert.deepEqual(types.slice(0, 3), [
        "session_started",
        "user_message",
        "after_repair",
      ]);
      assert.equal(
        reopened.events.filter((event) => event.type === "user_message").length,
        1,
        "earlier valid events preserved",
      );
    } finally {
      reopened.releaseLock();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Regression C6: an unterminated but valid last line is kept, so resume must
// terminate it before the next append instead of merging the two lines.
test("resume terminates an unterminated valid last line before appending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recovery-boundary-"));
  try {
    const store = new JsonlSessionStore({ rootDir: dir });
    const id = "boundary-session";
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: "session_started",
          timestamp: "t1",
          sessionId: id,
          seq: 1,
          workspace: "/w",
        }),
        JSON.stringify({
          type: "user_message",
          timestamp: "t2",
          sessionId: id,
          seq: 2,
          message: { role: "user", content: "hello" },
        }),
      ].join("\n"),
    );

    const resumed = store.resumeSession(id);
    assert.ok(resumed);
    try {
      assert.equal(readFileSync(file, "utf8").endsWith("\n"), true);
      resumed.appendEvent({ type: "next" });
      await resumed.flush();
    } finally {
      resumed.releaseLock();
    }

    const reopened = store.resumeSession(id);
    assert.ok(reopened);
    try {
      assert.equal(
        reopened.events.filter((event) => event.type === "next").length,
        1,
      );
    } finally {
      reopened.releaseLock();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Regression C6: listing is read-only and must report the valid prefix of a
// torn log without repairing (truncating) it.
test("listSessions lists the valid prefix of a torn file without truncating", () => {
  const dir = mkdtempSync(join(tmpdir(), "recovery-list-"));
  try {
    const id = "torn-list";
    const file = join(dir, `${id}.jsonl`);
    const valid =
      JSON.stringify({
        type: "session_started",
        timestamp: "t1",
        sessionId: id,
        seq: 1,
        workspace: "/w",
      }) + "\n";
    writeFileSync(file, valid + '{"type":"user_message"');
    const before = statSync(file).size;

    const summaries = new JsonlSessionStore({ rootDir: dir }).listSessions();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].eventCount, 1);
    assert.equal(statSync(file).size, before, "listing does not truncate");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
