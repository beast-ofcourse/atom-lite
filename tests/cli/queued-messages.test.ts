import { test } from "node:test";
import assert from "node:assert/strict";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import {
  recallLastQueued,
  trackQueued,
  type MessageQueueEntry,
  type RecallEntry,
} from "../../dist/cli/queued-messages.js";

function queues() {
  const messageQueue: MessageQueueEntry[] = [];
  const steeringQueue: string[] = [];
  const stack: RecallEntry[] = [];
  return { messageQueue, steeringQueue, stack };
}

// Contract: Alt+Space recalls the newest message still queued, across both
// the next-turn queue and the mid-turn steering queue.
test("recallLastQueued returns newest queued message across both queues", () => {
  const { messageQueue, steeringQueue, stack } = queues();
  messageQueue.push({ text: "first queued", submittedAt: 1 });
  trackQueued(stack, messageQueue, steeringQueue, "queued", "first queued");
  steeringQueue.push("steer now");
  trackQueued(stack, messageQueue, steeringQueue, "steer", "steer now");
  messageQueue.push({ text: "second queued", submittedAt: 2 });
  trackQueued(stack, messageQueue, steeringQueue, "queued", "second queued");

  assert.equal(
    recallLastQueued(stack, messageQueue, steeringQueue),
    "second queued",
  );
  assert.equal(
    recallLastQueued(stack, messageQueue, steeringQueue),
    "steer now",
  );
  assert.equal(
    recallLastQueued(stack, messageQueue, steeringQueue),
    "first queued",
  );
  assert.equal(recallLastQueued(stack, messageQueue, steeringQueue), undefined);
  assert.deepEqual(messageQueue, []);
  assert.deepEqual(steeringQueue, []);
});

// Contract: a steering message the loop already drained cannot be recalled;
// recall falls through to the next older message still queued.
test("recallLastQueued skips steering already delivered by the loop", () => {
  const { messageQueue, steeringQueue, stack } = queues();
  messageQueue.push({ text: "queued", submittedAt: 1 });
  trackQueued(stack, messageQueue, steeringQueue, "queued", "queued");
  steeringQueue.push("steered");
  trackQueued(stack, messageQueue, steeringQueue, "steer", "steered");

  steeringQueue.length = 0; // loop drained it between steps

  assert.equal(recallLastQueued(stack, messageQueue, steeringQueue), "queued");
});

// Contract: Alt+Space resolves from both legacy and Kitty-protocol sequences.
test("alt+space sequences match the recall binding", () => {
  assert.ok(matchesKey("\x1b ", Key.alt(Key.space)), "legacy ESC+space");
  assert.ok(matchesKey("\x1b[32;3u", Key.alt(Key.space)), "kitty CSI-u");
});
