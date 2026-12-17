// Reason: pin the spec queue contract — JSONL appends must survive corrupt tail
// lines and concurrent-process writers, dropSent must leave the unsent
// remainder intact, an unwritable cache dir must fail closed (false) instead
// of throwing into the app, and the 500-event/7-day caps must drop tool_run
// before turn_end before command_run/error, sparing install/heartbeat.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelemetryQueue } from "../../dist/telemetry/queue.js";
import type { QueuedTelemetryEvent } from "../../dist/telemetry/queue.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "atom-telemetry-queue-"));
}

function ev(
  name: string,
  marker: number,
  ts: string = new Date().toISOString(),
): QueuedTelemetryEvent {
  return { name, ts, props: { marker } };
}

function markers(events: QueuedTelemetryEvent[]): number[] {
  return events.map((e) => (e.props as { marker: number }).marker);
}

test("append then readAll round-trips events in order", () => {
  const queue = new TelemetryQueue(tempDir());
  assert.equal(queue.append([ev("heartbeat", 1), ev("tool_run", 2)]), true);
  assert.equal(queue.append([ev("turn_end", 3)]), true);
  assert.deepEqual(markers(queue.readAll()), [1, 2, 3]);
  assert.deepEqual(
    queue.readAll().map((e) => e.name),
    ["heartbeat", "tool_run", "turn_end"],
  );
});

test("readAll skips corrupt lines including a corrupt tail", () => {
  const dir = tempDir();
  const queue = new TelemetryQueue(dir);
  queue.append([ev("heartbeat", 1)]);
  appendFileSync(queue.filePath, "not json{\n");
  appendFileSync(queue.filePath, JSON.stringify({ nope: true }) + "\n");
  appendFileSync(queue.filePath, JSON.stringify(ev("tool_run", 2)) + "\n");
  appendFileSync(queue.filePath, "{truncated");
  assert.deepEqual(markers(queue.readAll()), [1, 2]);
});

test("append after a truncated final line preserves the new event", () => {
  const queue = new TelemetryQueue(tempDir());
  queue.append([ev("heartbeat", 1)]);
  appendFileSync(queue.filePath, "{truncated");
  assert.equal(queue.append([ev("tool_run", 2)]), true);
  assert.deepEqual(markers(queue.readAll()), [1, 2]);
});

test("append from two queue instances loses no lines", () => {
  const dir = tempDir();
  const a = new TelemetryQueue(dir);
  const b = new TelemetryQueue(dir);
  a.append([ev("tool_run", 1)]);
  b.append([ev("tool_run", 2)]);
  a.append([ev("tool_run", 3)]);
  b.append([ev("tool_run", 4)]);
  assert.deepEqual(markers(new TelemetryQueue(dir).readAll()), [1, 2, 3, 4]);
});

test("dropSent leaves the unsent remainder intact", () => {
  const queue = new TelemetryQueue(tempDir());
  queue.append([ev("heartbeat", 1), ev("tool_run", 2), ev("tool_run", 3)]);
  assert.equal(queue.dropSent(2), true);
  assert.deepEqual(markers(queue.readAll()), [3]);
  assert.equal(queue.dropSent(99), true);
  assert.deepEqual(queue.readAll(), []);
});

test("clear removes the queue file and readAll on a missing file is empty", () => {
  const queue = new TelemetryQueue(tempDir());
  assert.deepEqual(queue.readAll(), []);
  queue.append([ev("heartbeat", 1)]);
  assert.equal(existsSync(queue.filePath), true);
  assert.equal(queue.clear(), true);
  assert.equal(existsSync(queue.filePath), false);
  assert.deepEqual(queue.readAll(), []);
});

test("count cap drops tool_run oldest-first, sparing heartbeat, before other tiers", () => {
  const dir = tempDir();
  const queue = new TelemetryQueue(dir);
  const base = Date.now();
  const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
  const lines: QueuedTelemetryEvent[] = [ev("heartbeat", 1000, at(0))];
  for (let i = 1; i <= 200; i++) lines.push(ev("tool_run", i, at(i)));
  for (let i = 201; i <= 400; i++) lines.push(ev("turn_end", i, at(i)));
  for (let i = 401; i <= 450; i++) lines.push(ev("command_run", i, at(i)));
  for (let i = 451; i <= 500; i++) lines.push(ev("error", i, at(i)));
  writeFileSync(
    queue.filePath,
    lines.map((e) => JSON.stringify(e)).join("\n") + "\n",
  );

  const extra: QueuedTelemetryEvent[] = [];
  for (let i = 501; i <= 700; i++) extra.push(ev("tool_run", i, at(1000 + i)));
  assert.equal(queue.append(extra), true);

  const remaining = queue.readAll();
  assert.equal(remaining.length, 500);
  const got = markers(remaining);
  assert.equal(got.includes(1000), true);
  assert.equal(got.includes(1), false);
  assert.equal(got.includes(200), false);
  assert.equal(got.includes(201), true);
  assert.equal(got.includes(500), true);
  assert.equal(got.includes(501), false);
  assert.equal(got.includes(502), true);
  assert.equal(got.includes(700), true);
});

test("age cap drops events older than 7 days on append and read", () => {
  const dir = tempDir();
  const queue = new TelemetryQueue(dir);
  const day = 24 * 60 * 60 * 1000;
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
  assert.equal(
    queue.append([
      ev("heartbeat", 1, iso(8 * day)),
      ev("tool_run", 2, iso(8 * day)),
      ev("install", 0, iso(30 * day)),
      ev("tool_run", 3, iso(6 * day)),
      ev("heartbeat", 4, iso(0)),
    ]),
    true,
  );
  assert.deepEqual(markers(queue.readAll()), [3, 4]);

  appendFileSync(
    queue.filePath,
    JSON.stringify(ev("tool_run", 5, iso(9 * day))) + "\n",
  );
  assert.deepEqual(markers(queue.readAll()), [3, 4]);
});

test("unwritable queue dir returns false and never throws", () => {
  const dir = tempDir();
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "file, not a directory");
  const queue = new TelemetryQueue(join(blocker, "sub"));
  assert.equal(queue.append([ev("heartbeat", 1)]), false);
  assert.deepEqual(queue.readAll(), []);
  assert.equal(queue.dropSent(1), true);
  assert.equal(queue.clear(), true);
  assert.equal(existsSync(join(dir, "telemetry-events.jsonl")), false);
});
