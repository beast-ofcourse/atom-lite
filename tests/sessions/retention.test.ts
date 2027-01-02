// sessions.enabled + retentionDays wiring (regression: these config fields
// were parsed but silently ignored).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  utimesSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlSessionStore } from "../../dist/sessions/store.js";

function makeStoreDir(): string {
  return mkdtempSync(join(tmpdir(), "retention-"));
}

function seedSession(dir: string, id: string, mtimeDaysAgo: number): void {
  const p = join(dir, `${id}.jsonl`);
  writeFileSync(
    p,
    JSON.stringify({
      type: "session_started",
      id,
      workspace: "/nowhere",
      provider: "fake",
      timestamp: new Date().toISOString(),
      seq: 0,
    }) + "\n",
  );
  const then = new Date(Date.now() - mtimeDaysAgo * 24 * 60 * 60 * 1000);
  utimesSync(p, then, then);
}

test("pruneOldSessions skips a live locked session and keeps its history", async () => {
  const dir = makeStoreDir();
  const live = new JsonlSessionStore({ rootDir: dir });
  const session = live.create({
    workspace: "/w",
    provider: "fake",
    id: "live",
  });
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "first" }],
  });
  await session.flush();
  const file = join(dir, "live.jsonl");
  const then = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  utimesSync(file, then, then);

  const other = new JsonlSessionStore({ rootDir: dir });
  assert.deepEqual(other.pruneOldSessions(30), []);
  assert.equal(existsSync(file), true);
  assert.equal(existsSync(`${file}.lock`), true);

  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "second" }],
  });
  await session.flush();
  const resumedText = readFileSync(file, "utf8");
  assert.match(resumedText, /first/);
  assert.match(resumedText, /second/);
  session.releaseLock?.();

  utimesSync(file, then, then);
  assert.deepEqual(other.pruneOldSessions(30), ["live"]);
});

test("pruneOldSessions leaves another live process's lock file untouched", () => {
  const dir = makeStoreDir();
  seedSession(dir, "remote", 40);
  const lockPath = join(dir, "remote.jsonl.lock");
  writeFileSync(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      host: "test",
      sessionId: "remote",
      startedAt: new Date().toISOString(),
    }),
  );
  const store = new JsonlSessionStore({ rootDir: dir });
  assert.deepEqual(store.pruneOldSessions(30), []);
  assert.equal(existsSync(join(dir, "remote.jsonl")), true);
  assert.equal(existsSync(lockPath), true);
});

test("pruneOldSessions deletes only files older than the retention window", () => {
  const dir = makeStoreDir();
  seedSession(dir, "old", 40);
  seedSession(dir, "recent", 2);
  const store = new JsonlSessionStore({ rootDir: dir });
  const removed = store.pruneOldSessions(30);
  assert.deepEqual(removed.sort(), ["old"]);
  assert.equal(existsSync(join(dir, "old.jsonl")), false);
  assert.equal(existsSync(join(dir, "recent.jsonl")), true);
});

test("pruneOldSessions with no old files removes nothing", () => {
  const dir = makeStoreDir();
  seedSession(dir, "a", 1);
  const store = new JsonlSessionStore({ rootDir: dir });
  assert.deepEqual(store.pruneOldSessions(30), []);
  assert.equal(readdirSync(dir).length, 1);
});

test("pruneOldSessions on an unreadable root is a no-op", () => {
  // Constructed directly (the constructor would mkdir and throw on an
  // impossible path); readdirSync fails and the prune must return no ids.
  const store = Object.create(JsonlSessionStore.prototype) as JsonlSessionStore;
  (store as unknown as { rootDir: string }).rootDir = "/nonexistent-root-xyz";
  assert.deepEqual(store.pruneOldSessions(30), []);
});

test("an impossible store root fails loudly at construction", () => {
  // A regular file cannot become a directory; the store must not swallow it.
  const file = join(makeStoreDir(), "blocker");
  writeFileSync(file, "x");
  assert.throws(
    () => new JsonlSessionStore({ rootDir: join(file, "sub") }),
    /ENOTDIR|EEXIST/,
  );
});

test("listed sessions include pruning-relevant metadata", () => {
  const dir = makeStoreDir();
  seedSession(dir, "s1", 0);
  const store = new JsonlSessionStore({ rootDir: dir });
  const list = store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "s1");
  assert.ok(list[0].updatedAt);
});
