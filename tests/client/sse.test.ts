import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { parseSseStream, type SseFrame } from "../../dist/client/sse.js";

function streamFromChunks(
  chunks: Array<string | Uint8Array>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(
          typeof chunk === "string" ? encoder.encode(chunk) : chunk,
        );
      }
      controller.close();
    },
  });
}

async function collect(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<SseFrame[]> {
  const frames: SseFrame[] = [];
  for await (const frame of parseSseStream(stream, signal)) {
    frames.push(frame);
  }
  return frames;
}

describe("parseSseStream", () => {
  test("parses basic LF-delimited frames with optional id and event fields", async () => {
    const stream = streamFromChunks([
      "id: evt-1\nevent: message\ndata: hello\n\n" +
        "data: world\n\n" +
        "id: evt-3\ndata: third\n\n",
    ]);

    const frames = await collect(stream);
    assert.deepEqual(frames, [
      { id: "evt-1", event: "message", data: "hello" },
      { data: "world" },
      { id: "evt-3", data: "third" },
    ]);
  });

  test("handles CRLF, bare CR, and CRLF split across chunk boundaries", async () => {
    const stream = streamFromChunks([
      "event: update\r",
      "\ndata: line1\r",
      "\n\r",
      "\ndata: lone-cr\r\rdata: final\r\n\r\n",
    ]);

    const frames = await collect(stream);
    assert.deepEqual(frames, [
      { event: "update", data: "line1" },
      { data: "lone-cr" },
      { data: "final" },
    ]);
  });

  test("handles arbitrary UTF-8 chunk boundaries (1-byte chunks with multi-byte glyphs)", async () => {
    const payload = "data: Hello 世界 🚀 café\n\ndata: 日本語🎉\n\n";
    const bytes = new TextEncoder().encode(payload);
    const singleByteChunks = Array.from(bytes, (b) => new Uint8Array([b]));

    const frames = await collect(streamFromChunks(singleByteChunks));
    assert.deepEqual(frames, [
      { data: "Hello 世界 🚀 café" },
      { data: "日本語🎉" },
    ]);
  });

  test("strips a single leading UTF-8 BOM on the first chunk", async () => {
    const bytes = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode("data: after-bom\n\n"),
    ]);

    const frames = await collect(streamFromChunks([bytes]));
    assert.deepEqual(frames, [{ data: "after-bom" }]);
  });

  test("ignores comments and joins multi-line data with \\n while stripping at most one space", async () => {
    const stream = streamFromChunks([
      ": heartbeat\n" +
        ": another: comment\n" +
        "data: line 1\n" +
        "data:   indented\n" +
        "data:\n" +
        "data: \n" +
        "data:no-space\n" +
        "\n",
    ]);

    const frames = await collect(stream);
    assert.deepEqual(frames, [{ data: "line 1\n  indented\n\n\nno-space" }]);
  });

  test("does not dispatch empty frames without data and ignores NUL ids / unknown fields", async () => {
    const stream = streamFromChunks([
      ": only comment\n\n" +
        "event: orphan\nid: orphan-id\n\n" +
        "retry: 5000\nid: bad\0id\nunknown: ignored\ndata: valid\n\n",
    ]);

    const frames = await collect(stream);
    assert.deepEqual(frames, [{ data: "valid" }]);
  });

  test("dispatches buffered data on EOF without trailing blank line", async () => {
    const stream = streamFromChunks([
      "id: last\nevent: done\ndata: part1\ndata: part2",
    ]);

    const frames = await collect(stream);
    assert.deepEqual(frames, [
      { id: "last", event: "done", data: "part1\npart2" },
    ]);
  });

  test("dispatches buffered data on EOF when stream ends with trailing CR", async () => {
    const stream = streamFromChunks(["data: trailing-cr\r"]);

    const frames = await collect(stream);
    assert.deepEqual(frames, [{ data: "trailing-cr" }]);
  });

  test("stops cleanly when AbortSignal is already aborted", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: ignored\n\n"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const controller = new AbortController();
    controller.abort();

    const frames = await collect(stream, controller.signal);
    assert.deepEqual(frames, []);
    assert.equal(cancelled, true);
  });

  test("stops cleanly when AbortSignal aborts while awaiting the next chunk", async () => {
    let streamCancelled = false;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: first\n\n"));
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const abortController = new AbortController();
    const frames: SseFrame[] = [];

    const task = (async () => {
      for await (const frame of parseSseStream(
        stream,
        abortController.signal,
      )) {
        frames.push(frame);
        if (frames.length === 1) {
          setTimeout(() => abortController.abort(), 15);
        }
      }
    })();

    await task;
    assert.deepEqual(frames, [{ data: "first" }]);
    assert.equal(streamCancelled, true);
  });

  test("cancels underlying stream when consumer breaks early", async () => {
    let streamCancelled = false;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: one\n\ndata: two\n\n"));
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const seen: SseFrame[] = [];
    for await (const frame of parseSseStream(stream)) {
      seen.push(frame);
      break;
    }

    assert.deepEqual(seen, [{ data: "one" }]);
    assert.equal(streamCancelled, true);
  });
});
