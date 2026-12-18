const FIRST_CHUNK = 256 * 1024;
const MAX_SCAN_CHUNK = 4 * 1024 * 1024;

export const MAX_READ_LINES = 2000;
export const MAX_READ_BYTES = 50 * 1024;
export const TAIL_LINES = 100;
const MAX_LINE_CHARS = 2000;
const LINE_TRUNCATED = `... (line truncated to ${MAX_LINE_CHARS} chars)`;
// Enough UTF-8 bytes for a clamped line: 4 per code point, plus a BOM and a partial trailing one.
const LINE_BYTES = 4 * (MAX_LINE_CHARS + 1);

export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface PageRequest {
  offset?: number;
  limit?: number;
}

export interface LineEntry {
  lineNumber: number;
  text: string;
}

export interface TextPage {
  kind: "text";
  entries: LineEntry[];
  firstLine: number;
  next?: number;
  /** Exact only when the scan reached EOF, which is always true for a past-end tail. */
  totalLines?: number;
  pastEnd: boolean;
}

export type PageResult = TextPage | { kind: "binary" };

const lineCost = (text: string, lineNumber: number): number =>
  Buffer.byteLength(text) + String(lineNumber).length + 3;

/** Keep a readable prefix of a very long line, counting code points not UTF-16 units. */
export function clampLine(line: string): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  let index = 0;
  let count = 0;
  while (index < line.length && count < MAX_LINE_CHARS) {
    index += (line.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
    count++;
  }
  return index >= line.length ? line : line.slice(0, index) + LINE_TRUNCATED;
}

function decodeLine(raw: string, first: boolean): string {
  let line = raw;
  if (first && line.charCodeAt(0) === 0xfeff) line = line.slice(1);
  if (line.endsWith("\r")) line = line.slice(0, -1);
  return line;
}

function wholeFile(bytes: Uint8Array, budget: number): PageResult | null {
  if (bytes.includes(0)) return { kind: "binary" };
  const raw = new TextDecoder("utf-8", { ignoreBOM: true })
    .decode(bytes)
    .split("\n");
  const count = raw.at(-1) === "" ? raw.length - 1 : raw.length;
  if (count > MAX_READ_LINES) return null;
  const entries: LineEntry[] = [];
  let used = 0;
  for (let index = 0; index < count; index++) {
    const lineNumber = index + 1;
    const text = decodeLine(raw[index], index === 0);
    used += lineCost(text, lineNumber);
    if (used > budget) return null;
    entries.push({ lineNumber, text: clampLine(text) });
  }
  return {
    kind: "text",
    entries,
    firstLine: 1,
    totalLines: count,
    pastEnd: false,
  };
}

// The first line ending in a chunk may have started many chunks earlier.
interface Checkpoint {
  byte: number;
  length: number;
  firstLine: number;
  start: number;
  lastLine: number;
}

interface StreamInput {
  requested: number;
  limit: number;
  first: Uint8Array;
  budget: number;
}

export async function readPage(
  source: ByteSource,
  request: PageRequest,
  budget: number,
): Promise<PageResult> {
  const requested =
    request.offset === undefined || request.offset === 0 ? 1 : request.offset;
  const limit = Math.min(request.limit ?? MAX_READ_LINES, MAX_READ_LINES);
  const firstLength = Math.min(FIRST_CHUNK, source.size);
  const first =
    firstLength === 0 ? new Uint8Array(0) : await source.read(0, firstLength);
  if (
    request.offset === undefined &&
    request.limit === undefined &&
    source.size <= MAX_READ_BYTES &&
    first.length === source.size
  ) {
    const whole = wholeFile(first, budget);
    if (whole) return whole;
  }
  return streamPage(source, { requested, limit, first, budget });
}

async function streamPage(
  source: ByteSource,
  input: StreamInput,
): Promise<PageResult> {
  const { requested, limit, first, budget } = input;
  const checkpoints: Checkpoint[] = [];
  const entries: LineEntry[] = [];
  let used = 0;
  let from = requested;
  let tail = false;
  let pageEnd = 0;
  let binary = false;
  let next: number | undefined;
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

  const reread = async (
    offset: number,
    length: number,
  ): Promise<Uint8Array> => {
    const head = await source.read(offset, length);
    if (head.length === length) return head;
    const result = new Uint8Array(length);
    result.set(head);
    let filled = head.length;
    while (filled < length) {
      const more = await source.read(offset + filled, length - filled);
      if (more.length === 0) break;
      result.set(more, filled);
      filled += more.length;
    }
    return result.subarray(0, filled);
  };

  // Full decoded byte length of a line, or null once it exceeds the cap. Bounded by the cap.
  const fits = async (start: number, cap: number): Promise<number | null> => {
    const stream = new TextDecoder("utf-8", { ignoreBOM: true });
    let position = start;
    let counted = 0;
    while (position < source.size) {
      const want = Math.min(
        FIRST_CHUNK,
        source.size - position,
        cap - counted + 4,
      );
      if (want <= 0) return null;
      const chunk = await source.read(position, want);
      if (chunk.length === 0) break;
      const newline = chunk.indexOf(10);
      const end = newline === -1 ? chunk.length : newline;
      const text = stream.decode(chunk.subarray(0, end), {
        stream: newline === -1,
      });
      counted += Buffer.byteLength(text);
      if (start === 0 && position === start && text.charCodeAt(0) === 0xfeff)
        counted -= 3;
      if (counted > cap) return null;
      if (newline !== -1) return counted - (text.endsWith("\r") ? 1 : 0);
      position += chunk.length;
    }
    return counted;
  };

  const collect = async (
    point: Checkpoint,
    chunk: Uint8Array,
  ): Promise<void> => {
    let start = point.start;
    let local = Math.max(0, start - point.byte);
    for (
      let line = point.firstLine;
      line < from && local < chunk.length;
      local++
    ) {
      if (chunk[local] !== 10) continue;
      line++;
      start = point.byte + local + 1;
    }
    for (
      let line = Math.max(point.firstLine, from);
      line <= point.lastLine;
      line++
    ) {
      if (!tail && (entries.length >= limit || used >= budget)) {
        next = line;
        return;
      }
      const lf = chunk.indexOf(10, local);
      const end = point.byte + (lf < 0 ? chunk.length : lf);
      const available = end - start;
      const length = Math.min(LINE_BYTES, available);
      const bytes =
        start >= point.byte
          ? chunk.subarray(start - point.byte, start - point.byte + length)
          : start + length <= first.length
            ? first.subarray(start, start + length)
            : await reread(start, length);
      let text = decoder.decode(bytes);
      if (line === 1 && start === 0 && text.charCodeAt(0) === 0xfeff)
        text = text.slice(1);
      // Check the decoded line before clamping so a NUL past the clamp still counts.
      if (text.includes("\0")) binary = true;
      const complete =
        (lf >= 0 || point.byte + chunk.length >= source.size) &&
        length === available;
      if (complete && text.endsWith("\r")) text = text.slice(0, -1);
      let cost = lineCost(text, line);
      if (!complete) {
        const cap = budget - used - (String(line).length + 3);
        const measured = cap > 0 ? await fits(start, cap) : null;
        if (!tail && measured === null) {
          next = line;
          return;
        }
        cost = (measured ?? 0) + String(line).length + 3;
      }
      entries.push({ lineNumber: line, text: clampLine(text) });
      used += cost;
      pageEnd = end + Number(lf >= 0);
      local = lf + 1;
      start = end + 1;
    }
  };

  let byte = 0;
  let total = 0;
  let start = 0;
  let chunk = first;
  let lastByte = 0;
  while (chunk.length > 0) {
    lastByte = byte;
    let count = 0;
    for (let i = 0; i < chunk.length; i++) if (chunk[i] === 10) count++;
    if (count > 0) {
      const point: Checkpoint = {
        byte,
        length: chunk.length,
        firstLine: total + 1,
        start,
        lastLine: total + count,
      };
      checkpoints.push(point);
      total += count;
      if (requested > 0 && total >= requested) await collect(point, chunk);
      start = byte + chunk.lastIndexOf(10) + 1;
    }
    byte += chunk.length;
    // Any byte after a full page starts another line, even without a newline for megabytes.
    if (
      next === undefined &&
      (entries.length >= limit || used >= budget) &&
      pageEnd < byte
    )
      next = requested + entries.length;
    if (next !== undefined || byte >= source.size) break;
    // Grow only while skipping lines; keep page reads small.
    const length =
      entries.length > 0 || (requested > 0 && total >= requested - 1)
        ? FIRST_CHUNK
        : Math.max(FIRST_CHUNK, Math.min(chunk.length * 4, MAX_SCAN_CHUNK));
    const more = await source.read(byte, Math.min(length, source.size - byte));
    if (more.length === 0) break;
    chunk = more;
  }

  // EOF ends an unterminated line. A trailing newline already ended the last one.
  if (next === undefined && start < byte) {
    total++;
    const point: Checkpoint = {
      byte: lastByte,
      length: chunk.length,
      firstLine: total,
      start,
      lastLine: total,
    };
    checkpoints.push(point);
    if (requested > 0 && total >= requested) await collect(point, chunk);
  }

  if (requested < 0 || requested > total) {
    tail = requested > total;
    from = Math.max(
      1,
      total +
        1 +
        (tail ? -Math.min(input.limit || TAIL_LINES, TAIL_LINES) : requested),
    );
    for (const point of checkpoints) {
      if (point.lastLine < from) continue;
      const bytes =
        point.byte === 0
          ? first
          : point.byte === lastByte
            ? chunk
            : await reread(point.byte, point.length);
      await collect(point, bytes);
      if (next !== undefined) break;
    }
  }

  if (binary || entries.some((entry) => entry.text.includes("\0")))
    return { kind: "binary" };
  return {
    kind: "text",
    entries,
    firstLine: Math.max(1, from),
    ...(next === undefined ? {} : { next }),
    ...(next === undefined ? { totalLines: total } : {}),
    pastEnd: tail && total > 0,
  };
}
