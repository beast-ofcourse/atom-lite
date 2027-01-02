import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import { encodeFrame, FrameDecoder, writeFrame } from "../../dist/pty/codec.js";
import { PTY_MAX_FRAME_BYTES } from "../../dist/service/protocol.js";

describe("PTY binary framing codec", () => {
  test("round-trips structured JSON frames including multibyte UTF-8", () => {
    const payload = {
      token: "secret-token",
      request: {
        op: "write",
        id: "term-1",
        data: "héllo 🌍 日本語\r\n",
        cols: 120,
        rows: 40,
      },
    };
    const encoded = encodeFrame(payload);
    const bodyBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    assert.equal(encoded.readUInt32BE(0), bodyBytes);
    assert.equal(encoded.length, 4 + bodyBytes);

    const decoder = new FrameDecoder();
    const frames = decoder.push(encoded);
    assert.deepEqual(frames, [payload]);
    assert.equal(decoder.bufferedBytes, 0);
  });

  test("handles headers and multibyte payloads split across arbitrary chunks", () => {
    const payload = {
      type: "output",
      id: "t1",
      data: "emoji 🚀 and accents café — split byte by byte",
      cursor: 42,
    };
    const encoded = encodeFrame(payload);
    const decoder = new FrameDecoder();
    const received: unknown[] = [];

    // Feed 1 byte at a time so header and UTF-8 codepoints are split across pushes.
    for (let i = 0; i < encoded.length; i += 1) {
      const out = decoder.push(encoded.subarray(i, i + 1));
      if (i < encoded.length - 1) {
        assert.deepEqual(out, []);
      }
      received.push(...out);
    }

    assert.deepEqual(received, [payload]);
    assert.equal(decoder.bufferedBytes, 0);
  });

  test("handles multiple frames in one chunk with a trailing partial frame", () => {
    const first = {
      type: "pong",
      instanceId: "a",
      pid: 1,
      protocol: 1,
      features: [],
    };
    const second = { type: "owned" };
    const third = { type: "output", id: "t1", data: "hello world", cursor: 7 };

    const b1 = encodeFrame(first);
    const b2 = encodeFrame(second);
    const b3 = encodeFrame(third);

    // Split the third frame across two chunks (2 header bytes + rest).
    const chunkA = Buffer.concat([b1, b2, b3.subarray(0, 2)]);
    const chunkB = b3.subarray(2);

    const decoder = new FrameDecoder();
    assert.deepEqual(decoder.push(chunkA), [first, second]);
    assert.equal(decoder.bufferedBytes, 2);
    assert.deepEqual(decoder.push(chunkB), [third]);
    assert.equal(decoder.bufferedBytes, 0);
  });

  test("accepts payload at exact PTY_MAX_FRAME_BYTES boundary and rejects +1 byte", () => {
    // JSON string `"..."` adds 2 bytes for quotes.
    const exactPayload = "a".repeat(PTY_MAX_FRAME_BYTES - 2);
    const exactFrame = encodeFrame(exactPayload);
    assert.equal(exactFrame.readUInt32BE(0), PTY_MAX_FRAME_BYTES);
    assert.equal(exactFrame.length, 4 + PTY_MAX_FRAME_BYTES);

    const decoder = new FrameDecoder();
    const decoded = decoder.push(exactFrame);
    assert.equal(decoded.length, 1);
    assert.equal(decoded[0], exactPayload);

    const oversizedPayload = "a".repeat(PTY_MAX_FRAME_BYTES - 1);
    assert.throws(
      () => encodeFrame(oversizedPayload),
      /frame exceeds max size/,
    );
  });

  test("rejects zero-length and oversized frame headers immediately", () => {
    const decoder = new FrameDecoder();

    const zeroHeader = Buffer.alloc(4);
    zeroHeader.writeUInt32BE(0, 0);
    assert.throws(() => decoder.push(zeroHeader), /frame exceeds max size/);
    assert.equal(decoder.bufferedBytes, 0);

    const hugeHeader = Buffer.alloc(4);
    hugeHeader.writeUInt32BE(PTY_MAX_FRAME_BYTES + 1, 0);
    assert.throws(() => decoder.push(hugeHeader), /frame exceeds max size/);
    assert.equal(decoder.bufferedBytes, 0);

    // Custom smaller limit also rejects immediately on header.
    const smallDecoder = new FrameDecoder(16);
    const overSmall = Buffer.alloc(4);
    overSmall.writeUInt32BE(17, 0);
    assert.throws(() => smallDecoder.push(overSmall), /frame exceeds max size/);
  });

  test("rejects invalid UTF-8 bytes and invalid JSON payloads", () => {
    const decoder = new FrameDecoder();

    // Quoted invalid UTF-8 sequence: `"\xff\xfe"`
    const invalidUtf8Body = Buffer.from([0x22, 0xff, 0xfe, 0x22]);
    const invalidUtf8Frame = Buffer.alloc(4 + invalidUtf8Body.length);
    invalidUtf8Frame.writeUInt32BE(invalidUtf8Body.length, 0);
    invalidUtf8Body.copy(invalidUtf8Frame, 4);
    assert.throws(() => decoder.push(invalidUtf8Frame), /UTF-8/i);
    assert.equal(decoder.bufferedBytes, 0);

    // Valid UTF-8 but malformed JSON
    const badJsonBody = Buffer.from("{not-valid-json", "utf8");
    const badJsonFrame = Buffer.alloc(4 + badJsonBody.length);
    badJsonFrame.writeUInt32BE(badJsonBody.length, 0);
    badJsonBody.copy(badJsonFrame, 4);
    assert.throws(() => decoder.push(badJsonFrame), /JSON/i);
    assert.equal(decoder.bufferedBytes, 0);

    // Non-JSON-serializable top-level value
    assert.throws(() => encodeFrame(undefined), /JSON-serializable/);
  });

  test("writeFrame writes length-prefixed payload and rejects unwritable streams", async () => {
    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));

    const msg = { op: "ping" };
    await writeFrame(stream, msg);

    const decoder = new FrameDecoder();
    assert.deepEqual(decoder.push(Buffer.concat(chunks)), [msg]);

    // Oversized payload rejects.
    await assert.rejects(
      () => writeFrame(stream, "x".repeat(32), 16),
      /frame exceeds max size/,
    );

    // Destroyed stream rejects.
    stream.destroy();
    await assert.rejects(() => writeFrame(stream, msg), /not writable/);
  });
});
