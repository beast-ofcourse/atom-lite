import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UndoManager, type UndoRecord } from "../../dist/runtime/undo.js";
import { JsonlSessionStore } from "../../dist/sessions/store.js";
import type { Message } from "../../dist/types.js";

function gitTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "atom-undo-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

test("undo restores files and message pointer, redo restores both", async () => {
  const dir = gitTempRepo();
  try {
    writeFileSync(join(dir, "file.txt"), "original\n");
    const session = {
      workspace: dir,
      messages: [] as Message[],
    };
    const manager = new UndoManager();
    await manager.captureBefore(session);
    session.messages.push(
      { role: "user", content: [{ type: "text", text: "do it" }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    );
    writeFileSync(join(dir, "file.txt"), "edited\n");
    const record = await manager.commitTurn(session, {
      messageID: "m1",
      prompt: "do it",
    });
    assert.ok(record);
    assert.deepEqual(record!.files, ["file.txt"]);
    assert.equal(record!.prompt, "do it");
    assert.equal(manager.hasUndo(session), true);

    const undone = await manager.undo(session);
    assert.equal(undone?.prompt, "do it");
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "original\n");
    assert.equal(session.messages.length, 0);
    assert.equal(manager.hasRedo(session), true);

    const redone = await manager.redo(session);
    assert.equal(redone?.prompt, "do it");
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "edited\n");
    assert.equal(session.messages.length, 2);
    assert.equal(manager.hasUndo(session), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("undo and redo rewind conversation only outside a git repository", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-undo-nogit-"));
  try {
    const nested = join(dir, "nested-repo");
    execFileSync("git", ["init", "-q", nested]);
    writeFileSync(join(nested, "tracked.txt"), "nested original\n");
    writeFileSync(join(dir, "file.txt"), "original\n");
    const session = {
      workspace: dir,
      messages: [] as Message[],
    };
    const manager = new UndoManager();
    const started = Date.now();
    assert.equal(await manager.captureBefore(session), undefined);
    session.messages.push(user("do it"), assistant("done"));
    writeFileSync(join(dir, "file.txt"), "edited\n");
    writeFileSync(join(dir, "new.txt"), "created\n");
    writeFileSync(join(nested, "tracked.txt"), "nested edited\n");

    const record = await manager.commitTurn(session, {
      messageID: "m1",
      prompt: "do it",
    });
    assert.ok(record);
    assert.deepEqual(record.files, []);
    assert.deepEqual(record.diff, []);
    assert.equal(record.snapshot, undefined);
    assert.equal(record.afterSnapshot, undefined);
    assert.ok(Date.now() - started < 2_000, "no whole-workspace scan");
    assert.equal(existsSync(join(dir, ".git")), false);

    const undone = await manager.undo(session);
    assert.equal(undone?.prompt, "do it");
    assert.equal(session.messages.length, 0);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "edited\n");
    assert.equal(readFileSync(join(dir, "new.txt"), "utf8"), "created\n");
    assert.equal(
      readFileSync(join(nested, "tracked.txt"), "utf8"),
      "nested edited\n",
    );
    assert.equal(existsSync(join(nested, ".git")), true);
    assert.equal(manager.hasRedo(session), true);

    const redone = await manager.redo(session);
    assert.equal(redone?.prompt, "do it");
    assert.equal(session.messages.length, 2);
    assert.deepEqual(
      session.messages.map((m) => m.content[0]),
      [
        { type: "text", text: "do it" },
        { type: "text", text: "done" },
      ],
    );
    assert.equal(existsSync(join(dir, ".git")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed file restore keeps the undo record on the stack", async () => {
  const dir = gitTempRepo();
  const { Snapshot } = await import("../../dist/runtime/snapshot.js");
  const originalRestore = Snapshot.prototype.restore;
  try {
    writeFileSync(join(dir, "file.txt"), "original\n");
    const session = { workspace: dir, messages: [] as Message[] };
    const manager = new UndoManager();
    await manager.captureBefore(session);
    session.messages.push(user("do it"), assistant("done"));
    writeFileSync(join(dir, "file.txt"), "edited\n");
    await manager.commitTurn(session);

    Snapshot.prototype.restore = async () => {
      throw new Error("restore exploded");
    };
    await assert.rejects(() => manager.undo(session), /restore exploded/);
    assert.equal(manager.hasUndo(session), true);
    assert.equal(session.messages.length, 2);

    Snapshot.prototype.restore = originalRestore;
    const undone = await manager.undo(session);
    assert.ok(undone);
    assert.equal(session.messages.length, 0);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "original\n");
  } finally {
    Snapshot.prototype.restore = originalRestore;
    rmSync(dir, { recursive: true, force: true });
  }
});

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}
function assistant(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] };
}
function entryByText(session: any, text: string): any {
  const entry = session
    .getEntries()
    .find((e: any) => e.message?.content?.[0]?.text === text);
  assert.ok(entry, `entry with text ${JSON.stringify(text)} exists`);
  return entry;
}
function entryTexts(session: any): string[] {
  return session
    .getEntries()
    .map((e: any) => e.message?.content?.[0]?.text)
    .filter(Boolean);
}
function messageTexts(session: { messages: readonly Message[] }): string[] {
  return session.messages.map((m: any) => m.content?.[0]?.text ?? m.role);
}

// Ticket 04: undo must truncate the active branch through the durable
// store truncation (not just messages.length) so dropped turns cannot
// resurrect on reload, sibling branches survive, and sequencing continues.
test("undo truncates only the active branch durably and redo re-appends it", async () => {
  const dir = gitTempRepo();
  const storeDir = mkdtempSync(join(tmpdir(), "atom-undo-sessions-"));
  const store = new JsonlSessionStore({ rootDir: storeDir });
  try {
    writeFileSync(join(dir, "file.txt"), "original\n");
    const session: any = store.create({
      workspace: dir,
      provider: "fake",
      id: "undo-branch",
    });
    session.appendMessage(user("keep one"));
    session.appendMessage(assistant("keep two"));
    const forkPoint = entryByText(session, "keep two");

    const manager = new UndoManager();
    await manager.captureBefore(session);
    session.appendMessage(user("dropped tail user"));
    session.appendMessage(assistant("dropped tail answer"));
    const tailLeaf = entryByText(session, "dropped tail answer");
    writeFileSync(join(dir, "file.txt"), "edited\n");
    const record = await manager.commitTurn(session, { messageID: "m1" });
    assert.ok(record);

    // A sibling branch off the fork point, plus a descendant reachable
    // only through the doomed tail. Both are created after the commit;
    // undo must preserve the sibling and drop the tail descendant.
    session.setLeafId(forkPoint.id);
    session.appendMessage(user("sibling branch user"));
    session.setLeafId(tailLeaf.id);
    session.appendMessage(user("tail descendant"));
    await session.flush?.();

    await manager.undo(session);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "original\n");
    assert.deepEqual(messageTexts(session), ["keep one", "keep two"]);
    assert.equal(session.getLeafId(), forkPoint.id);
    assert.ok(entryTexts(session).includes("sibling branch user"));
    assert.equal(entryTexts(session).includes("dropped tail user"), false);
    assert.equal(entryTexts(session).includes("tail descendant"), false);
    assert.equal(manager.hasRedo(session), true);

    // Sequencing continues after the highest retained entry.
    const maxRetainedSeq = Math.max(
      ...session.getEntries().map((e: any) => e.seq),
    );
    await session.flush?.();
    session.releaseLock?.();

    // Reload cannot resurrect the dropped tail; the sibling is intact
    // and is the last file entry, hence the resumed leaf.
    const resumed: any = store.resume("undo-branch");
    assert.ok(resumed);
    assert.equal(entryTexts(resumed).includes("dropped tail user"), false);
    assert.equal(entryTexts(resumed).includes("tail descendant"), false);
    assert.ok(entryTexts(resumed).includes("sibling branch user"));
    assert.deepEqual(messageTexts(resumed), [
      "keep one",
      "keep two",
      "sibling branch user",
    ]);
    resumed.releaseLock?.();

    // Redo on the live session restores files and re-appends the dropped
    // messages as fresh entries continuing the sequence.
    await manager.redo(session);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "edited\n");
    assert.deepEqual(messageTexts(session), [
      "keep one",
      "keep two",
      "dropped tail user",
      "dropped tail answer",
      "tail descendant",
    ]);
    const seqs = session.getEntries().map((e: any) => e.seq);
    assert.equal(new Set(seqs).size, seqs.length, "seqs stay unique");
    assert.ok(Math.max(...seqs) > maxRetainedSeq);
    const redoEntry = entryByText(session, "dropped tail user");
    assert.equal(redoEntry.parentId, forkPoint.id);
    await session.flush?.();
    session.releaseLock?.();

    const afterRedo: any = store.resume("undo-branch");
    assert.ok(afterRedo);
    assert.deepEqual(messageTexts(afterRedo), [
      "keep one",
      "keep two",
      "dropped tail user",
      "dropped tail answer",
      "tail descendant",
    ]);
    afterRedo.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test("undo restores files marked assume-unchanged or skip-worktree", async () => {
  const dir = gitTempRepo();
  try {
    writeFileSync(join(dir, "assume.txt"), "before\n");
    writeFileSync(join(dir, "skip.txt"), "before\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "initial"], { cwd: dir });
    execFileSync("git", ["update-index", "--assume-unchanged", "assume.txt"], {
      cwd: dir,
    });
    execFileSync("git", ["update-index", "--skip-worktree", "skip.txt"], {
      cwd: dir,
    });
    const session = {
      workspace: dir,
      messages: [] as Message[],
    };
    const manager = new UndoManager();
    await manager.captureBefore(session);
    session.messages.push(user("edit both"), assistant("done"));
    writeFileSync(join(dir, "assume.txt"), "after\n");
    writeFileSync(join(dir, "skip.txt"), "after\n");
    const record = await manager.commitTurn(session, { prompt: "edit both" });
    assert.deepEqual(record?.files, ["assume.txt", "skip.txt"]);

    await manager.undo(session);
    assert.equal(readFileSync(join(dir, "assume.txt"), "utf8"), "before\n");
    assert.equal(readFileSync(join(dir, "skip.txt"), "utf8"), "before\n");
    assert.equal(session.messages.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Ticket 04: navigation/fork/clone clear undo+redo through UndoManager.clear
// so file snapshots from one branch are never applied to another.
test("clear empties undo and redo stacks", async () => {
  const dir = gitTempRepo();
  try {
    writeFileSync(join(dir, "file.txt"), "original\n");
    const session: any = { workspace: dir, messages: [] as Message[] };
    const manager = new UndoManager();
    await manager.captureBefore(session);
    session.messages.push(user("do it"), assistant("done"));
    writeFileSync(join(dir, "file.txt"), "edited\n");
    await manager.commitTurn(session, { messageID: "m1" });
    await manager.undo(session);
    assert.equal(manager.hasRedo(session), true);

    manager.clear(session);
    assert.equal(manager.hasUndo(session), false);
    assert.equal(manager.hasRedo(session), false);
    assert.equal(await manager.redo(session), undefined);
    assert.equal(await manager.undo(session), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nothing to undo or redo is reported by the predicates", () => {
  const session = { messages: [] as Message[] };
  const manager = new UndoManager();
  assert.equal(manager.hasUndo(session), false);
  assert.equal(manager.hasRedo(session), false);
});

async function threeTurnSession(dir: string) {
  writeFileSync(join(dir, "file.txt"), "v0\n");
  const session = { workspace: dir, messages: [] as Message[] };
  const manager = new UndoManager();
  const records: UndoRecord[] = [];
  const turns = [
    { prompt: "one", file: "v1\n" },
    { prompt: "two", file: "v2\n" },
    { prompt: "three", file: "v3\n" },
  ];
  for (const [index, turn] of turns.entries()) {
    await manager.captureBefore(session);
    session.messages.push(
      user(`${turn.prompt} user`),
      assistant(`${turn.prompt} answer`),
    );
    writeFileSync(join(dir, "file.txt"), turn.file);
    const record = await manager.commitTurn(session, {
      messageID: `m${index + 1}`,
      prompt: turn.prompt,
    });
    assert.ok(record);
    records.push(record);
  }
  return { session, manager, records };
}

test("undoTo the most recent record behaves like undo", async () => {
  const dir = gitTempRepo();
  try {
    const { session, manager, records } = await threeTurnSession(dir);

    const popped = await manager.undoTo(session, records[2]);
    assert.deepEqual(popped, [records[2]]);
    assert.deepEqual(messageTexts(session), [
      "one user",
      "one answer",
      "two user",
      "two answer",
    ]);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v2\n");
    assert.equal(manager.hasRedo(session), true);

    const redone = await manager.redo(session);
    assert.equal(redone, records[2]);
    assert.equal(session.messages.length, 6);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v3\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("undoTo an older record pops it and every later record, redo replays in order", async () => {
  const dir = gitTempRepo();
  try {
    const { session, manager, records } = await threeTurnSession(dir);

    const popped = await manager.undoTo(session, records[0]);
    assert.deepEqual(popped, [records[2], records[1], records[0]]);
    assert.equal(session.messages.length, records[0].messageCountBefore);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v0\n");
    assert.equal(manager.hasUndo(session), false);

    assert.equal(await manager.redo(session), records[0]);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v1\n");
    assert.deepEqual(messageTexts(session), ["one user", "one answer"]);

    assert.equal(await manager.redo(session), records[1]);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v2\n");
    assert.equal(session.messages.length, 4);

    assert.equal(await manager.redo(session), records[2]);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v3\n");
    assert.deepEqual(messageTexts(session), [
      "one user",
      "one answer",
      "two user",
      "two answer",
      "three user",
      "three answer",
    ]);
    assert.equal(await manager.redo(session), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("undoTo with restoreFiles false truncates messages but keeps modified files", async () => {
  const dir = gitTempRepo();
  try {
    const { session, manager, records } = await threeTurnSession(dir);

    const popped = await manager.undoTo(session, records[1], {
      restoreFiles: false,
    });
    assert.deepEqual(popped, [records[2], records[1]]);
    assert.deepEqual(messageTexts(session), ["one user", "one answer"]);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v3\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("undoTo restores files by default", async () => {
  const dir = gitTempRepo();
  try {
    const { session, manager, records } = await threeTurnSession(dir);

    await manager.undoTo(session, records[1]);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v1\n");
    assert.equal(session.messages.length, records[1].messageCountBefore);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("undoTo a record not in the stack changes nothing", async () => {
  const dir = gitTempRepo();
  try {
    const { session, manager, records } = await threeTurnSession(dir);
    await manager.undoTo(session, records[2]);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v2\n");

    const popped = await manager.undoTo(session, records[2]);
    assert.deepEqual(popped, []);
    assert.equal(session.messages.length, 4);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v2\n");
    assert.equal(manager.hasRedo(session), true);

    assert.equal(await manager.redo(session), records[2]);
    assert.equal(session.messages.length, 6);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v3\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hasRecord reports undo stack membership", async () => {
  const dir = gitTempRepo();
  try {
    const { session, manager, records } = await threeTurnSession(dir);
    const other = { messages: [] as Message[] };

    assert.equal(manager.hasRecord(session, records[0]), true);
    assert.equal(manager.hasRecord(session, records[2]), true);
    assert.equal(manager.hasRecord(other, records[0]), false);

    await manager.undo(session);
    assert.equal(manager.hasRecord(session, records[2]), false);
    assert.equal(manager.hasRecord(session, records[1]), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redo after a keep-files undo does not revert the kept files", async () => {
  const dir = gitTempRepo();
  try {
    const { session, manager, records } = await threeTurnSession(dir);

    await manager.undoTo(session, records[0], { restoreFiles: false });
    assert.equal(session.messages.length, 0);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v3\n");

    await manager.redo(session);
    assert.equal(session.messages.length, 2);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v3\n");
    await manager.redo(session);
    await manager.redo(session);
    assert.equal(session.messages.length, 6);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "v3\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed restore during undoTo leaves the stack and messages untouched", async () => {
  const dir = gitTempRepo();
  const { Snapshot } = await import("../../dist/runtime/snapshot.js");
  const originalRestore = Snapshot.prototype.restore;
  try {
    const { session, manager, records } = await threeTurnSession(dir);
    let calls = 0;
    Snapshot.prototype.restore = async function (
      this: InstanceType<typeof Snapshot>,
      ...args: Parameters<typeof originalRestore>
    ) {
      calls++;
      if (calls === 2) throw new Error("restore exploded");
      return originalRestore.apply(this, args);
    };
    await assert.rejects(
      () => manager.undoTo(session, records[0]),
      /restore exploded/,
    );
    assert.deepEqual(
      records.map((record) => manager.hasRecord(session, record)),
      [true, true, true],
    );
    assert.equal(session.messages.length, 6);
    assert.equal(manager.hasRedo(session), false);
  } finally {
    Snapshot.prototype.restore = originalRestore;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("undoTo moves each record to redo as it truncates and keeps a mutated failure consistent", async () => {
  const dir = gitTempRepo();
  try {
    const { session, manager, records } = await threeTurnSession(dir);
    let calls = 0;
    session.truncateToMessageCount = async (count: number) => {
      calls++;
      session.messages.length = count;
      if (calls === 2) throw new Error("disk full");
    };

    await assert.rejects(
      () => manager.undoTo(session, records[0]),
      /disk full/,
    );
    assert.deepEqual(
      records.map((record) => manager.hasRecord(session, record)),
      [true, false, false],
    );
    assert.equal(session.messages.length, records[1].messageCountBefore);
    assert.equal(manager.hasRedo(session), true);

    delete session.truncateToMessageCount;
    assert.equal(await manager.redo(session), records[1]);
    assert.equal(session.messages.length, records[1].messageCountAfter);
    assert.equal(await manager.redo(session), records[2]);
    assert.equal(session.messages.length, records[2].messageCountAfter);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed truncate before mutating keeps the failing record on the undo stack", async () => {
  const dir = gitTempRepo();
  try {
    const { session, manager, records } = await threeTurnSession(dir);
    let calls = 0;
    session.truncateToMessageCount = async (count: number) => {
      calls++;
      if (calls === 2) throw new Error("disk full");
      session.messages.length = count;
    };

    await assert.rejects(
      () => manager.undoTo(session, records[0]),
      /disk full/,
    );
    assert.deepEqual(
      records.map((record) => manager.hasRecord(session, record)),
      [true, true, false],
    );
    assert.equal(session.messages.length, records[1].messageCountAfter);
    assert.equal(manager.hasRedo(session), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
