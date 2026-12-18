import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_READ_LINES,
  clampLine,
  readPage,
} from "../../dist/tools/paging.js";
import type { ByteSource } from "../../dist/tools/paging.js";
import { invokeRead } from "./read-test-helpers.ts";

const MIB = 1024 * 1024;
const MAX_REQUEST = 4 * MIB;

function tracked(source: ByteSource): {
  source: ByteSource;
  requests: number[];
} {
  const requests: number[] = [];
  return {
    requests,
    source: {
      size: source.size,
      read: (offset, length) => {
        requests.push(length);
        return source.read(offset, length);
      },
    },
  };
}

function bufferSource(content: string, maxChunk = Infinity): ByteSource {
  const bytes = Buffer.from(content, "utf8");
  return {
    size: bytes.length,
    read: async (offset, length) => {
      const count = Math.max(
        0,
        Math.min(length, maxChunk, bytes.length - offset),
      );
      return bytes.subarray(offset, offset + count);
    },
  };
}

// 64 KiB pattern of 32-byte lines, so offsets stay line-aligned for any size.
const pattern = Buffer.alloc(64 * 1024);
for (let i = 0; i < pattern.length; i++)
  pattern[i] = i % 32 === 31 ? 10 : 97 + (i % 32);

function virtualSource(size: number): ByteSource {
  return {
    size,
    read: async (offset, length) => {
      const count = Math.max(0, Math.min(length, size - offset));
      const out = Buffer.allocUnsafe(count);
      let filled = 0;
      while (filled < count) {
        const at = (offset + filled) % pattern.length;
        const take = Math.min(count - filled, pattern.length - at);
        pattern.copy(out, filled, at, at + take);
        filled += take;
      }
      return out;
    },
  };
}

// Contract: a page read stops once the page is full instead of consuming the file.
test("readPage stops after the first page of a 64 MiB file", async () => {
  const { source, requests } = tracked(virtualSource(64 * MIB));
  const page = await readPage(source, { offset: 1, limit: 5 }, 30000);
  assert.equal(page.kind, "text");
  assert.equal(page.entries.length, 5);
  assert.ok(
    requests.every((n) => n <= MAX_REQUEST),
    `${Math.max(...requests)}`,
  );
  const total = requests.reduce((sum, n) => sum + n, 0);
  assert.ok(total < 2 * MIB, `requested ${total} bytes`);
});

// Contract: a 1 GiB file pages with bounded memory at the start and after a long skip.
test("readPage pages a 1 GiB virtual file at the start and mid-file", async () => {
  const { source, requests } = tracked(virtualSource(1024 * MIB));
  const head = await readPage(source, { offset: 1, limit: 3 }, 30000);
  assert.equal(head.kind, "text");
  assert.equal(head.entries.length, 3);

  requests.length = 0;
  const mid = await readPage(source, { offset: 8_000_000, limit: 3 }, 30000);
  assert.equal(mid.kind, "text");
  assert.equal(mid.entries[0].lineNumber, 8_000_000);
  assert.ok(
    requests.every((n) => n <= MAX_REQUEST),
    `${Math.max(...requests)}`,
  );
});

// Contract: a past-end read returns the last lines and the real count.
test("readPage returns a tail for a past-end offset", async () => {
  const source = bufferSource("a\nb\nc\n");
  const page = await readPage(source, { offset: 99 }, 30000);
  assert.equal(page.kind, "text");
  assert.equal(page.pastEnd, true);
  assert.equal(page.totalLines, 3);
  assert.deepEqual(
    page.entries.map((entry) => `${entry.lineNumber}: ${entry.text}`),
    ["1: a", "2: b", "3: c"],
  );
});

// Contract: a negative offset starts that many lines before the end, then pages forward.
test("readPage reads from the end with a negative offset", async () => {
  const source = bufferSource("a\nb\nc\nd\ne\n");
  const tail = await readPage(source, { offset: -2 }, 30000);
  assert.equal(tail.kind, "text");
  assert.deepEqual(
    tail.entries.map((entry) => `${entry.lineNumber}: ${entry.text}`),
    ["4: d", "5: e"],
  );
  assert.equal(tail.next, undefined);

  const one = await readPage(source, { offset: -2, limit: 1 }, 30000);
  assert.equal(one.kind, "text");
  assert.equal(one.entries.length, 1);
  assert.equal(one.entries[0].lineNumber, 4);
  assert.equal(one.next, 5);
});

// Contract: offset 0 means the first line, and an empty file has no tail claim.
test("readPage normalizes offset 0 and reports empty files", async () => {
  const source = bufferSource("first\nsecond\n");
  const page = await readPage(source, { offset: 0 }, 30000);
  assert.equal(page.kind, "text");
  assert.equal(page.entries[0].lineNumber, 1);
  assert.equal(page.entries[0].text, "first");

  const empty = await readPage(bufferSource(""), { offset: 999 }, 30000);
  assert.equal(empty.kind, "text");
  assert.equal(empty.entries.length, 0);
  assert.equal(empty.pastEnd, false);
});

// Contract: short reads that split characters, CRLF pairs, and a long line decode like one buffer.
test("readPage decodes correctly across tiny chunk boundaries", async () => {
  const content = "\ufeffalpha\r\nβeta\n" + "😀".repeat(2500) + "\nlast";
  const source = bufferSource(content, 7);
  const page = await readPage(source, {}, 30000);
  assert.equal(page.kind, "text");
  const lines = page.entries.map((entry) => entry.text);
  assert.equal(lines[0], "alpha");
  assert.equal(lines[1], "βeta");
  assert.equal(
    lines[2],
    "😀".repeat(2000) + "... (line truncated to 2000 chars)",
  );
  assert.equal(lines[3], "last");
});

// Independent model of the documented line semantics: final separator ends the last
// line, a leading BOM and one trailing CR per line are not content.
function referenceLines(content: string): string[] {
  const lines = content.split("\n");
  const count = lines.at(-1) === "" ? lines.length - 1 : lines.length;
  return lines.slice(0, count).map((line, index) => {
    let text = line;
    if (index === 0 && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (text.endsWith("\r")) text = text.slice(0, -1);
    return text;
  });
}

// Contract: walking with the cursor visits every line exactly once, for every fixture shape.
test("readPage page walk covers the file exactly once", async () => {
  const corpus: Record<string, string> = {
    empty: "",
    newline: "\n",
    terminated: "a\nb\nc\n",
    unterminated: "a\nb\nc",
    crlf: "a\r\nb\r\nc\r\n",
    bom: "\ufeffa\nb\n",
    innerBom: "a\n\ufeffb\n",
    wide: "x".repeat(5000) + "\ny\n",
    emoji: "😀".repeat(1500) + "\n" + "😀".repeat(2500) + "\n",
    many: Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join("\n"),
  };
  for (const [name, content] of Object.entries(corpus)) {
    const expected = referenceLines(content);

    const seen: Array<{ lineNumber: number; text: string }> = [];
    let cursor: number | undefined = 1;
    let previous = 0;
    while (cursor !== undefined) {
      const page = await readPage(
        bufferSource(content),
        { offset: cursor, limit: 2 },
        50 * 1024,
      );
      assert.equal(page.kind, "text", name);
      seen.push(...page.entries);
      const pageBytes = page.entries.reduce(
        (sum, entry) =>
          sum + Buffer.byteLength(`${entry.lineNumber}: ${entry.text}`) + 1,
        0,
      );
      assert.ok(pageBytes <= 50 * 1024, `${name}: page ${pageBytes} bytes`);
      assert.ok(page.entries.length <= 2, `${name}: page too long`);
      if (page.next !== undefined) {
        assert.ok(page.next > previous, `${name}: cursor did not advance`);
        previous = page.next;
      }
      cursor = page.next;
    }
    assert.deepEqual(
      seen.map((entry) => entry.lineNumber),
      expected.map((_, index) => index + 1),
      name,
    );
    seen.forEach((entry, index) => {
      const wanted = expected[index];
      const points = Array.from(wanted);
      const clamped =
        points.length > 2000
          ? points.slice(0, 2000).join("") +
            "... (line truncated to 2000 chars)"
          : wanted;
      assert.equal(entry.text, clamped, `${name}:${index + 1}`);
    });
  }
});

// Contract: a NUL in the page is binary; a NUL outside the page is not.
test("readPage detects NUL only within the page", async () => {
  const source = bufferSource("clean\nNUL\0here\n");
  const clean = await readPage(source, { offset: 1, limit: 1 }, 30000);
  assert.equal(clean.kind, "text");
  const dirty = await readPage(source, { offset: 2, limit: 1 }, 30000);
  assert.deepEqual(dirty, { kind: "binary" });
  const tail = await readPage(source, { offset: 99 }, 30000);
  assert.deepEqual(tail, { kind: "binary" });
});

// Contract: a NUL past the 2000-character clamp still marks the page binary.
test("readPage detects NUL beyond the line clamp", async () => {
  const source = bufferSource("x".repeat(3000) + "\0y\n");
  const page = await readPage(source, { limit: 1 }, 30000);
  assert.deepEqual(page, { kind: "binary" });
});

// Contract: a multi-byte character straddling the 256 KiB chunk boundary decodes intact.
test("readPage keeps a character split across the first chunk boundary", async () => {
  const prefix = "a\n".repeat(131071) + "a";
  assert.equal(prefix.length, 256 * 1024 - 1);
  const content = prefix + "é\nb\n";
  const page = await readPage(
    bufferSource(content),
    { offset: 131072, limit: 1 },
    30000,
  );
  assert.equal(page.kind, "text");
  assert.equal(page.entries[0].text, "aé");
});

// Contract: the clamp counts code points, so emoji are not cut short.
test("clampLine counts code points", () => {
  assert.equal(clampLine("😀".repeat(1500)), "😀".repeat(1500));
  assert.equal(
    clampLine("😀".repeat(2500)),
    "😀".repeat(2000) + "... (line truncated to 2000 chars)",
  );
  assert.equal(
    clampLine("x".repeat(2001)),
    "x".repeat(2000) + "... (line truncated to 2000 chars)",
  );
});

// Contract: a negative offset is a file-only feature; offset 0 means the first entry.
test("read rejects a negative offset for a directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "read-dir-negative-"));
  writeFileSync(join(dir, "a.txt"), "a");
  writeFileSync(join(dir, "b.txt"), "b");
  const result = await invokeRead(dir, { path: ".", offset: -1 });
  assert.equal(result.isError, true);
  assert.match(result.content, /negative offset only works for files/);

  const zero = await invokeRead(dir, { path: ".", offset: 0 });
  assert.match(zero.content, /^Directory: \./);
  assert.match(zero.content, /a\.txt/);
});

// Contract: the default page is still 2000 lines.
test("readPage keeps the 2000-line default page", async () => {
  const content = Array.from({ length: 2500 }, (_, i) => `L${i + 1}`).join(
    "\n",
  );
  const page = await readPage(bufferSource(content), {}, 50 * 1024);
  assert.equal(page.kind, "text");
  assert.equal(page.entries.length, MAX_READ_LINES);
  assert.equal(page.next, 2001);
});
