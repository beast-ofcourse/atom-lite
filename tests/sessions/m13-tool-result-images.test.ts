// Regression M13: tool-result images were dropped when a message was turned
// into a session event, so resumed sessions lost image tool results. The
// tool_result event must carry ImagePart[] both ways and tolerate old events.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlSessionStore } from "../../dist/sessions/store.js";
import { parseJsonlEvents } from "../../dist/sessions/recovery.js";
import { eventToMessage, messageToEvent } from "../../dist/sessions/events.js";

test("tool_result events roundtrip images with diff and error state", () => {
  const message = {
    role: "tool" as const,
    toolCallId: "t1",
    name: "read",
    content: "screenshot",
    images: [{ data: "AAAA", mime: "image/png" }],
    isError: true,
    diff: ["a", "b"],
  };
  const event = messageToEvent(message, "s1", 7);
  assert.deepEqual(event.images, message.images);
  assert.deepEqual(eventToMessage(event), message);
});

test("tool_result events without images stay image-free", () => {
  const event = messageToEvent(
    { role: "tool", toolCallId: "t1", name: "bash", content: "ok" },
    "s1",
    1,
  );
  assert.equal(event.images, undefined);
  assert.equal(eventToMessage(event)?.images, undefined);

  const legacy = eventToMessage({
    type: "tool_result",
    timestamp: "t",
    sessionId: "s1",
    seq: 2,
    toolCallId: "t2",
    name: "read",
    content: "old",
    isError: false,
    diff: ["d"],
  });
  assert.equal(legacy?.images, undefined);
  assert.deepEqual(legacy?.diff, ["d"]);
  assert.equal(legacy?.isError, false);
});

test("invalid persisted image shapes are dropped safely", () => {
  const base = {
    type: "tool_result",
    timestamp: "t",
    sessionId: "s1",
    seq: 3,
    toolCallId: "t3",
    name: "read",
    content: "x",
  };
  const restored = eventToMessage({
    ...base,
    images: [
      null,
      { data: 1, mime: "image/png" },
      { data: "ok", mime: "image/jpeg" },
      "nope",
    ],
  });
  assert.deepEqual(restored?.images, [{ data: "ok", mime: "image/jpeg" }]);

  assert.equal(eventToMessage({ ...base, images: "nope" })?.images, undefined);
  assert.equal(
    eventToMessage({ ...base, images: [{ mime: "image/png" }] })?.images,
    undefined,
  );
});

test("a tool message with images survives flush and resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m13-images-"));
  try {
    const store = new JsonlSessionStore({ rootDir: dir });
    const session = store.create({
      workspace: "/w",
      provider: "fake",
      id: "img",
    });
    const toolMessage = {
      role: "tool" as const,
      toolCallId: "t1",
      name: "read",
      content: "shot",
      images: [{ data: "QUJD", mime: "image/jpeg" }],
    };
    session.appendMessage(toolMessage);
    assert.deepEqual(session.messages.at(-1), toolMessage);
    await session.flush();
    session.releaseLock();

    const resumed = store.resume("img");
    assert.ok(resumed);
    try {
      const restored = resumed.messages.find(
        (message) => message.role === "tool",
      );
      assert.deepEqual(restored, {
        ...toolMessage,
        isError: false,
        diff: undefined,
      });
    } finally {
      resumed.releaseLock();
    }

    const resultEvent = parseJsonlEvents(join(dir, "img.jsonl")).find(
      (event) => event.type === "tool_result",
    );
    assert.deepEqual(resultEvent?.images, toolMessage.images);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
