// Reason: spec — verify TurnJournalStore atomic 0600 writes, CRUD, ascending
// startedAt sorting, corrupt-file tolerance, and path traversal protection.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { userStateDir } from "../../dist/config/paths.js";
import { TurnJournalStore } from "../../dist/server/turn-journal.js";

test("TurnJournalStore defaults to <userStateDir>/turns", () => {
  const store = new TurnJournalStore();
  assert.equal(store.dir, join(userStateDir(), "turns"));
});

test("TurnJournalStore performs atomic 0600 CRUD and cleans up temp files", () => {
  const root = mkdtempSync(join(tmpdir(), "turn-journal-crud-"));
  const dir = join(root, "turns");
  try {
    const store = new TurnJournalStore({ dir });

    // Missing directory / missing entry behave cleanly.
    assert.deepEqual(store.list(), []);
    assert.equal(store.read("s-missing"), undefined);
    store.remove("s-missing"); // safe no-op

    const first = {
      sessionId: "session_01",
      turnId: "turn-1",
      workspace: "/tmp/ws",
      startedAt: "2027-01-01T10:00:00.000Z",
      attempts: 0,
    };
    store.write(first);
    assert.deepEqual(store.read("session_01"), first);

    if (process.platform !== "win32") {
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.equal(statSync(join(dir, "session_01.json")).mode & 0o777, 0o600);
    }

    // Overwrite atomically updates entry with no leftover temp files.
    const updated = { ...first, attempts: 2, turnId: "turn-2" };
    store.write(updated);
    assert.deepEqual(store.read("session_01"), updated);
    assert.deepEqual(readdirSync(dir), ["session_01.json"]);

    store.remove("session_01");
    assert.equal(store.read("session_01"), undefined);
    assert.equal(existsSync(join(dir, "session_01.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TurnJournalStore.list sorts ascending by startedAt and ignores corrupt files", () => {
  const root = mkdtempSync(join(tmpdir(), "turn-journal-list-"));
  try {
    const store = new TurnJournalStore({ dir: root });

    const late = {
      sessionId: "s-late",
      turnId: "t3",
      workspace: "/ws",
      startedAt: "2027-01-01T12:00:00.000Z",
      attempts: 1,
    };
    const early = {
      sessionId: "s-early",
      turnId: "t1",
      workspace: "/ws",
      startedAt: "2027-01-01T08:00:00.000Z",
      attempts: 0,
    };
    // 11:00+02:00 === 09:00Z, which sorts between 08:00Z and 12:00Z.
    const middle = {
      sessionId: "s-middle",
      turnId: "t2",
      workspace: "/ws",
      startedAt: "2027-01-01T11:00:00.000+02:00",
      attempts: 3,
    };

    store.write(late);
    store.write(early);
    store.write(middle);

    // Drop corrupt JSON, wrong-shape JSON, non-JSON, and hidden temp files.
    writeFileSync(join(root, "corrupt.json"), "{broken json", "utf8");
    writeFileSync(
      join(root, "incomplete.json"),
      JSON.stringify({ sessionId: "bad" }),
      "utf8",
    );
    writeFileSync(join(root, ".partial.tmp"), JSON.stringify(early), "utf8");
    writeFileSync(join(root, "notes.txt"), "ignored", "utf8");

    assert.equal(store.read("corrupt"), undefined);
    assert.equal(store.read("incomplete"), undefined);

    assert.deepEqual(store.list(), [early, middle, late]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TurnJournalStore rejects path traversal and invalid session IDs", () => {
  const root = mkdtempSync(join(tmpdir(), "turn-journal-sec-"));
  const dir = join(root, "turns");
  const outsideFile = join(root, "outside.json");
  writeFileSync(
    outsideFile,
    JSON.stringify({
      sessionId: "outside",
      turnId: "t0",
      workspace: "/ws",
      startedAt: "2027-01-01T00:00:00.000Z",
      attempts: 0,
    }),
    "utf8",
  );

  try {
    const store = new TurnJournalStore({ dir });
    const badIds = [
      "../outside",
      "..\\outside",
      "sub/session",
      "..",
      ".",
      ".hidden",
      "",
      "bad\0id",
    ];

    for (const badId of badIds) {
      assert.throws(() =>
        store.write({
          sessionId: badId,
          turnId: "t1",
          workspace: "/ws",
          startedAt: "2027-01-01T00:00:00.000Z",
          attempts: 0,
        }),
      );
      assert.throws(() => store.read(badId));
      assert.throws(() => store.remove(badId));
    }

    // Outside file must remain untouched.
    assert.equal(existsSync(outsideFile), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
