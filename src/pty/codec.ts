import type { Writable } from "node:stream";
import { PTY_MAX_FRAME_BYTES } from "../service/protocol.js";

const HEADER_BYTES = 4;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Encode a JSON-serializable payload into a length-prefixed binary frame:
 * 4-byte unsigned big-endian byte length followed by UTF-8 JSON bytes.
 */
export function encodeFrame(
  payload: unknown,
  maxBytes: number = PTY_MAX_FRAME_BYTES,
): Buffer {
  const json = JSON.stringify(payload);
  if (typeof json !== "string") {
    throw new Error("frame payload is not JSON-serializable");
  }
  const body = Buffer.from(json, "utf8");
  if (body.length === 0 || body.length > maxBytes) {
    throw new Error("frame exceeds max size");
  }
  const frame = Buffer.allocUnsafe(HEADER_BYTES + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, HEADER_BYTES);
  return frame;
}

/**
 * Incremental parser for length-prefixed binary JSON frames.
 * Handles split headers, split payloads, and multiple frames per chunk.
 */
export class FrameDecoder {
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private expectedLength: number | null = null;
  private readonly maxBytes: number;

  constructor(maxBytes: number = PTY_MAX_FRAME_BYTES) {
    this.maxBytes = maxBytes;
  }

  get bufferedBytes(): number {
    return this.totalBytes;
  }

  reset(): void {
    this.chunks = [];
    this.totalBytes = 0;
    this.expectedLength = null;
  }

  push(chunk: Buffer | Uint8Array): unknown[] {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (buf.length > 0) {
      this.chunks.push(buf);
      this.totalBytes += buf.length;
    }

    const decoded: unknown[] = [];
    while (true) {
      if (this.expectedLength === null) {
        if (this.totalBytes < HEADER_BYTES) break;
        const header = this.consume(HEADER_BYTES);
        const length = header.readUInt32BE(0);
        if (length === 0 || length > this.maxBytes) {
          this.reset();
          throw new Error("frame exceeds max size");
        }
        this.expectedLength = length;
      }

      if (this.totalBytes < this.expectedLength) break;
      const body = this.consume(this.expectedLength);
      this.expectedLength = null;

      let text: string;
      try {
        text = utf8Decoder.decode(body);
      } catch {
        this.reset();
        throw new Error("invalid UTF-8 frame payload");
      }

      try {
        decoded.push(JSON.parse(text));
      } catch {
        this.reset();
        throw new Error("invalid JSON frame payload");
      }
    }
    return decoded;
  }

  private consume(byteCount: number): Buffer {
    this.totalBytes -= byteCount;
    const first = this.chunks[0];
    if (first && first.length === byteCount) {
      this.chunks.shift();
      return first;
    }
    if (first && first.length > byteCount) {
      const slice = first.subarray(0, byteCount);
      this.chunks[0] = first.subarray(byteCount);
      return slice;
    }

    const out = Buffer.allocUnsafe(byteCount);
    let offset = 0;
    while (offset < byteCount) {
      const next = this.chunks[0]!;
      const needed = byteCount - offset;
      if (next.length <= needed) {
        next.copy(out, offset);
        offset += next.length;
        this.chunks.shift();
      } else {
        next.copy(out, offset, 0, needed);
        this.chunks[0] = next.subarray(needed);
        offset += needed;
      }
    }
    return out;
  }
}

/** Encode and write one length-prefixed frame to a writable socket/stream. */
export async function writeFrame(
  socket: Writable,
  payload: unknown,
  maxBytes: number = PTY_MAX_FRAME_BYTES,
): Promise<void> {
  const frame = encodeFrame(payload, maxBytes);
  if (socket.destroyed || !socket.writable) {
    throw new Error("socket is not writable");
  }
  await new Promise<void>((resolve, reject) => {
    try {
      socket.write(frame, (err) => {
        if (err) reject(err);
        else resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
}
