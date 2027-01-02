/** Incremental Server-Sent Events (SSE) stream parser. */

export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
}

/**
 * Parse a `ReadableStream<Uint8Array>` containing an SSE event stream into
 * discrete `SseFrame` objects.
 *
 * Handles arbitrary UTF-8 chunk boundaries, LF / CRLF / CR line endings (even
 * when split across chunks), comment lines (`: ...`), multi-line `data:`
 * fields joined with `\n`, optional `id:` and `event:` fields, trailing EOF
 * dispatch when data is buffered, and clean cancellation via `AbortSignal`.
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseFrame> {
  if (signal?.aborted) {
    try {
      await stream.cancel();
    } catch {
      // Ignore cancellation errors on already-locked/closed streams.
    }
    return;
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");

  let onAbort: (() => void) | undefined;
  if (signal) {
    onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });
  }

  let buffer = "";
  let seenFirstChunk = false;
  let dataLines: string[] = [];
  let frameEvent: string | undefined;
  let frameId: string | undefined;
  let finished = false;

  const flushFrame = (): SseFrame | null => {
    if (dataLines.length === 0) {
      frameEvent = undefined;
      frameId = undefined;
      return null;
    }
    const frame: SseFrame = { data: dataLines.join("\n") };
    if (frameId !== undefined) frame.id = frameId;
    if (frameEvent !== undefined) frame.event = frameEvent;
    dataLines = [];
    frameEvent = undefined;
    frameId = undefined;
    return frame;
  };

  const processLine = (line: string): SseFrame | null => {
    if (line === "") {
      return flushFrame();
    }
    if (line.startsWith(":")) {
      return null;
    }
    const colon = line.indexOf(":");
    let field: string;
    let value: string;
    if (colon === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
    }

    switch (field) {
      case "data":
        dataLines.push(value);
        break;
      case "event":
        frameEvent = value.length > 0 ? value : undefined;
        break;
      case "id":
        if (!value.includes("\0")) {
          frameId = value;
        }
        break;
      default:
        // Ignore unknown fields (including `retry`) per SSE spec.
        break;
    }
    return null;
  };

  const consumeLines = (final: boolean): SseFrame[] => {
    const frames: SseFrame[] = [];
    let start = 0;
    const len = buffer.length;

    for (let i = 0; i < len; i++) {
      const ch = buffer.charCodeAt(i);
      if (ch === 0x0a /* \n */) {
        const frame = processLine(buffer.slice(start, i));
        if (frame) frames.push(frame);
        start = i + 1;
      } else if (ch === 0x0d /* \r */) {
        if (i + 1 < len) {
          const frame = processLine(buffer.slice(start, i));
          if (frame) frames.push(frame);
          if (buffer.charCodeAt(i + 1) === 0x0a /* \n */) {
            i += 1;
          }
          start = i + 1;
        } else if (final) {
          const frame = processLine(buffer.slice(start, i));
          if (frame) frames.push(frame);
          start = i + 1;
        } else {
          // Hold trailing CR until the next chunk reveals whether LF follows.
          break;
        }
      }
    }

    buffer = buffer.slice(start);

    if (final && buffer.length > 0) {
      const frame = processLine(buffer);
      if (frame) frames.push(frame);
      buffer = "";
    }

    return frames;
  };

  try {
    while (true) {
      if (signal?.aborted) break;

      let readResult: Awaited<ReturnType<typeof reader.read>>;
      try {
        readResult = await reader.read();
      } catch (err) {
        if (signal?.aborted) break;
        throw err;
      }

      if (signal?.aborted) break;

      if (readResult.done) {
        finished = true;
        const tail = decoder.decode();
        if (tail) {
          if (!seenFirstChunk) {
            seenFirstChunk = true;
            buffer += tail.startsWith("\uFEFF") ? tail.slice(1) : tail;
          } else {
            buffer += tail;
          }
        }
        for (const frame of consumeLines(true)) {
          if (signal?.aborted) return;
          yield frame;
        }
        const trailing = flushFrame();
        if (trailing && !signal?.aborted) {
          yield trailing;
        }
        break;
      }

      const chunk = readResult.value;
      if (chunk && chunk.byteLength > 0) {
        let text = decoder.decode(chunk, { stream: true });
        if (text.length > 0) {
          if (!seenFirstChunk) {
            seenFirstChunk = true;
            if (text.startsWith("\uFEFF")) {
              text = text.slice(1);
            }
          }
          if (text.length > 0) {
            buffer += text;
            for (const frame of consumeLines(false)) {
              if (signal?.aborted) return;
              yield frame;
            }
          }
        }
      }
    }
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    if (!finished) {
      try {
        await reader.cancel();
      } catch {
        // Ignore errors when cancelling an already-closed stream.
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors.
    }
  }
}
