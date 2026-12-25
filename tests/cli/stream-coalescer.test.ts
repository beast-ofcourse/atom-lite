import { test } from "node:test";
import assert from "node:assert/strict";
import { StreamCoalescer } from "../../dist/cli/stream-coalescer.js";
import { StreamText } from "../../dist/cli/stream-text.js";
import { Transcript } from "../../dist/cli/transcript.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a burst of deltas flushes once with the exact concatenated text", async () => {
  const flushed: string[] = [];
  const coalescer = new StreamCoalescer((text) => flushed.push(text), 10);
  const expected = Array.from({ length: 200 }, (_, i) => `d${i} `).join("");
  for (let i = 0; i < 200; i++) coalescer.append(`d${i} `);
  assert.deepEqual(flushed, []);
  await wait(30);
  assert.deepEqual(flushed, [expected]);
  assert.equal(coalescer.hasPending, false);
});

test("explicit flush delivers pending text immediately and cancels the timer", async () => {
  const flushed: string[] = [];
  const coalescer = new StreamCoalescer((text) => flushed.push(text), 30);
  coalescer.append("a");
  coalescer.append("b");
  coalescer.flush();
  assert.deepEqual(flushed, ["ab"]);
  await wait(50);
  assert.deepEqual(flushed, ["ab"]);
});

test("schedule with no text still triggers one frame flush", async () => {
  const flushed: string[] = [];
  const coalescer = new StreamCoalescer((text) => flushed.push(text), 10);
  coalescer.schedule();
  coalescer.schedule();
  await wait(30);
  assert.deepEqual(flushed, [""]);
});

test("text after a flush starts a new frame", async () => {
  const flushed: string[] = [];
  const coalescer = new StreamCoalescer((text) => flushed.push(text), 10);
  coalescer.append("one");
  await wait(30);
  coalescer.append("two");
  await wait(30);
  assert.deepEqual(flushed, ["one", "two"]);
});

test("coalesced deltas render through StreamText with one flush and full text", async () => {
  const transcript = new Transcript();
  const stream = new StreamText(transcript, 200, 200);
  let flushes = 0;
  const coalescer = new StreamCoalescer((text) => {
    flushes++;
    stream.append(text);
  }, 10);
  for (let i = 0; i < 200; i++) coalescer.append(`d${i} `);
  await wait(30);
  assert.equal(flushes, 1);
  const rendered = transcript.container
    .render(200)
    .join("\n")
    .replace(/\s+/g, "");
  assert.ok(
    rendered.includes(Array.from({ length: 200 }, (_, i) => `d${i}`).join("")),
  );
});
