// Reason: pin the spec identity contract — peek/status must stay read-only, an
// enabled run's install id must persist across processes in a 0600 state file,
// corrupt state must regenerate instead of wedging startup, reset must rotate
// the id while keeping noticeSeen, session ids must never be persisted, and
// unwritable state must degrade in-memory instead of throwing.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSessionId,
  TelemetryIdentityStore,
} from "../../dist/telemetry/identity.js";

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "atom-telemetry-identity-"));
}

test("peekInstallId creates nothing when no state exists", () => {
  const dir = tempDir();
  const store = new TelemetryIdentityStore(dir);
  assert.equal(store.peekInstallId(), null);
  assert.equal(store.loadState().noticeSeen, false);
  assert.equal(existsSync(store.statePath), false);
});

test("ensureInstallId persists a UUID v4 across instances with mode 0600", () => {
  const dir = tempDir();
  const first = new TelemetryIdentityStore(dir).ensureInstallId();
  assert.match(first, UUID_V4);
  assert.equal(new TelemetryIdentityStore(dir).peekInstallId(), first);
  assert.equal(new TelemetryIdentityStore(dir).ensureInstallId(), first);
  if (process.platform !== "win32") {
    const mode = statSync(join(dir, "telemetry-state.json")).mode & 0o777;
    assert.equal(mode, 0o600);
  }
});

test("peeking an absent state does not shadow an id created afterwards", () => {
  const dir = tempDir();
  const early = new TelemetryIdentityStore(dir);
  assert.equal(early.peekInstallId(), null);
  const created = new TelemetryIdentityStore(dir).ensureInstallId();
  assert.equal(early.ensureInstallId(), created);
});

test("corrupt state file is treated as absent and regenerates", () => {
  const dir = tempDir();
  const path = join(dir, "telemetry-state.json");
  writeFileSync(path, "not json{");
  const store = new TelemetryIdentityStore(dir);
  assert.equal(store.peekInstallId(), null);
  const id = store.ensureInstallId();
  assert.match(id, UUID_V4);
  assert.equal(new TelemetryIdentityStore(dir).peekInstallId(), id);
});

test("notice flag and heartbeat day persist; heartbeat is due once per UTC day", () => {
  const dir = tempDir();
  const day1 = new Date("2026-01-15T12:00:00.000Z");
  const day2 = new Date("2026-01-16T00:00:01.000Z");
  const store = new TelemetryIdentityStore(dir);
  store.ensureInstallId();
  assert.equal(store.heartbeatDue(day1), true);
  store.markNoticeSeen();
  store.markHeartbeatEnqueued(day1);
  assert.equal(store.heartbeatDue(day1), false);
  assert.equal(store.heartbeatDue(day2), true);

  const reloaded = new TelemetryIdentityStore(dir).loadState();
  assert.equal(reloaded.noticeSeen, true);
  assert.equal(reloaded.lastHeartbeatDay, "2026-01-15");
});

test("resetInstallId rotates the id, clears heartbeat day, preserves noticeSeen", () => {
  const dir = tempDir();
  const store = new TelemetryIdentityStore(dir);
  const before = store.ensureInstallId();
  store.markNoticeSeen();
  store.markHeartbeatEnqueued(new Date("2026-01-15T12:00:00.000Z"));

  const after = store.resetInstallId();
  assert.match(after, UUID_V4);
  assert.notEqual(after, before);

  const reloaded = new TelemetryIdentityStore(dir).loadState();
  assert.equal(reloaded.installId, after);
  assert.equal(reloaded.noticeSeen, true);
  assert.equal(reloaded.lastHeartbeatDay, null);
});

test("session ids differ per call and are never persisted", () => {
  const dir = tempDir();
  const store = new TelemetryIdentityStore(dir);
  store.ensureInstallId();
  const a = createSessionId();
  const b = createSessionId();
  assert.match(a, UUID_V4);
  assert.match(b, UUID_V4);
  assert.notEqual(a, b);
  const onDisk = readFileSync(store.statePath, "utf8");
  assert.equal(onDisk.includes(a), false);
  assert.equal(onDisk.includes(b), false);
});

test("unwritable state dir degrades to in-memory and never throws", () => {
  const dir = tempDir();
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "file, not a directory");
  const store = new TelemetryIdentityStore(join(blocker, "sub"));
  const id = store.ensureInstallId();
  assert.match(id, UUID_V4);
  assert.equal(store.ensureInstallId(), id);
  assert.equal(store.peekInstallId(), id);
  store.markNoticeSeen();
  assert.equal(store.loadState().noticeSeen, true);
});
