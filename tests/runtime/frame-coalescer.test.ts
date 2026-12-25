import { test } from "node:test";
import assert from "node:assert/strict";
import { FrameCoalescer } from "../../dist/runtime/frame-coalescer.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("schedules many callbacks in one tick as one flush of the latest callback", async () => {
  const coalescer = new FrameCoalescer(10);
  const seen: number[] = [];
  for (let i = 0; i < 200; i++) {
    coalescer.schedule(() => seen.push(i));
  }
  assert.equal(coalescer.hasPending, true);
  assert.deepEqual(seen, []);
  await wait(30);
  assert.deepEqual(seen, [199]);
  assert.equal(coalescer.hasPending, false);
});

test("flush runs the pending callback immediately and cancels the timer", async () => {
  const coalescer = new FrameCoalescer(20);
  let runs = 0;
  coalescer.schedule(() => runs++);
  coalescer.flush();
  assert.equal(runs, 1);
  assert.equal(coalescer.hasPending, false);
  await wait(35);
  assert.equal(runs, 1);
});

test("clear drops the pending callback without running it", async () => {
  const coalescer = new FrameCoalescer(10);
  let runs = 0;
  coalescer.schedule(() => runs++);
  coalescer.clear();
  await wait(30);
  assert.equal(runs, 0);
  assert.equal(coalescer.hasPending, false);
});

test("flush with nothing pending is a no-op", () => {
  const coalescer = new FrameCoalescer();
  assert.doesNotThrow(() => coalescer.flush());
  assert.doesNotThrow(() => coalescer.clear());
});

test("separate coalescers keep independent timers", async () => {
  const first = new FrameCoalescer(10);
  const second = new FrameCoalescer(10);
  const seen: string[] = [];
  first.schedule(() => seen.push("first"));
  second.schedule(() => seen.push("second"));
  await wait(30);
  assert.deepEqual(seen.sort(), ["first", "second"]);
});
