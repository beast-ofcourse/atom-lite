import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isBroadWorkspace, Snapshot } from "../../dist/runtime/snapshot.js";

function gitTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "atom-snap-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

test("capture, files, diff and restore round-trip a tracked file", async () => {
  const dir = gitTempRepo();
  try {
    writeFileSync(join(dir, "file.txt"), "before\n");
    const before = await Snapshot.capture(dir);
    assert.ok(before);

    writeFileSync(join(dir, "file.txt"), "after\n");
    const after = await Snapshot.capture(dir);
    assert.ok(after);
    assert.notEqual(before, after);

    const files = await Snapshot.files({
      from: before!,
      to: after!,
      workspace: dir,
    });
    assert.deepEqual(files, ["file.txt"]);

    const diffs = await Snapshot.diff({
      from: before!,
      to: after!,
      workspace: dir,
    });
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0].path, "file.txt");
    assert.match(diffs[0].diff, /\+after/);

    await Snapshot.restore({
      files: new Map([["file.txt", before!]]),
      workspace: dir,
    });
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "before\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture detects a same-size edit matching the cached index mtime", async () => {
  const dir = gitTempRepo();
  try {
    execFileSync("git", ["config", "core.trustctime", "false"], { cwd: dir });
    const file = join(dir, "binary.dat");
    const fixedMtime = new Date(1700000000000);
    writeFileSync(file, Buffer.from([0, 1, 2, 3, 4]));
    utimesSync(file, fixedMtime, fixedMtime);
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "initial"], { cwd: dir });
    // A fresh worktree checkout writes files after its index, so entries look
    // "racy" to Git. Model that so the racy-git path is exercised deterministically.
    const indexRel = execFileSync("git", ["rev-parse", "--git-path", "index"], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
    const indexPath = isAbsolute(indexRel) ? indexRel : join(dir, indexRel);
    const olderIndex = new Date(fixedMtime.getTime() - 5000);
    utimesSync(indexPath, olderIndex, olderIndex);
    const before = await Snapshot.capture(dir);
    assert.ok(before);

    writeFileSync(file, Buffer.from([9, 0, 9, 8, 7]));
    utimesSync(file, fixedMtime, fixedMtime);

    const after = await Snapshot.capture(dir);
    assert.ok(after);
    const files = await Snapshot.files({
      from: before!,
      to: after!,
      workspace: dir,
    });
    assert.deepEqual(files, ["binary.dat"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore removes a file absent from the snapshot tree", async () => {
  const dir = gitTempRepo();
  try {
    const before = await Snapshot.capture(dir);
    assert.ok(before);
    writeFileSync(join(dir, "new.txt"), "created\n");
    const after = await Snapshot.capture(dir);
    assert.ok(after);
    const files = await Snapshot.files({
      from: before!,
      to: after!,
      workspace: dir,
    });
    assert.deepEqual(files, ["new.txt"]);
    await Snapshot.restore({
      files: new Map([["new.txt", before!]]),
      workspace: dir,
    });
    assert.equal(existsSync(join(dir, "new.txt")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("diff and patch include binary changes when requested", async () => {
  const dir = gitTempRepo();
  try {
    writeFileSync(join(dir, "file.txt"), "before\n");
    writeFileSync(join(dir, "binary.dat"), Buffer.from([0, 1, 2, 3]));
    const before = await Snapshot.capture(dir);
    assert.ok(before);

    writeFileSync(join(dir, "file.txt"), "after\n");
    writeFileSync(join(dir, "binary.dat"), Buffer.from([0, 9, 9, 9, 8]));
    const after = await Snapshot.capture(dir);
    assert.ok(after);

    const plainDiffs = await Snapshot.diff({
      from: before!,
      to: after!,
      workspace: dir,
    });
    assert.ok(plainDiffs.some((entry) => entry.path === "binary.dat"));
    assert.ok(
      plainDiffs.every((entry) => !entry.patch.includes("GIT binary patch")),
    );

    const binaryDiffs = await Snapshot.diff({
      from: before!,
      to: after!,
      workspace: dir,
      binary: true,
    });
    assert.ok(
      binaryDiffs.some((entry) => entry.patch.includes("GIT binary patch")),
    );

    const patch = await Snapshot.patch({
      from: before!,
      to: after!,
      workspace: dir,
      binary: true,
    });
    assert.match(patch, /GIT binary patch/);

    writeFileSync(join(dir, "file.txt"), "before\n");
    writeFileSync(join(dir, "binary.dat"), Buffer.from([0, 1, 2, 3]));
    execFileSync("git", ["apply", "--binary"], { cwd: dir, input: patch });

    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "after\n");
    assert.deepEqual(
      readFileSync(join(dir, "binary.dat")),
      Buffer.from([0, 9, 9, 9, 8]),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restoreToTree round-trips quoted paths and removes new files", async () => {
  const dir = gitTempRepo();
  try {
    writeFileSync(join(dir, "é.txt"), "v1\n");
    const before = await Snapshot.capture(dir);
    assert.ok(before);

    writeFileSync(join(dir, "é.txt"), "v2\n");
    writeFileSync(join(dir, "new.txt"), "new\n");
    await Snapshot.restoreToTree(before!, dir);

    assert.equal(readFileSync(join(dir, "é.txt"), "utf8"), "v1\n");
    assert.equal(existsSync(join(dir, "new.txt")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture includes tracked files under gitignored paths without adding untracked ignored files", async () => {
  const dir = gitTempRepo();
  try {
    writeFileSync(join(dir, ".gitignore"), "ignored/\n");
    mkdirSync(join(dir, "ignored"));
    writeFileSync(join(dir, "ignored/tracked.txt"), "v1\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: dir });
    execFileSync("git", ["add", "-f", "ignored/tracked.txt"], { cwd: dir });

    const before = await Snapshot.capture(dir);
    assert.ok(before);
    writeFileSync(join(dir, "ignored/tracked.txt"), "v2\n");
    writeFileSync(join(dir, "ignored/untracked.txt"), "new\n");
    const after = await Snapshot.capture(dir);
    assert.ok(after);
    assert.notEqual(before, after);

    const files = await Snapshot.files({
      from: before!,
      to: after!,
      workspace: dir,
    });
    assert.deepEqual(files, ["ignored/tracked.txt"]);

    await Snapshot.restore({
      files: new Map([["ignored/tracked.txt", before!]]),
      workspace: dir,
    });
    assert.equal(
      readFileSync(join(dir, "ignored/tracked.txt"), "utf8"),
      "v1\n",
    );
    assert.equal(existsSync(join(dir, "ignored/untracked.txt")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture detects changes to assume-unchanged and skip-worktree entries", async () => {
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

    const before = await Snapshot.capture(dir);
    assert.ok(before);
    writeFileSync(join(dir, "assume.txt"), "after\n");
    writeFileSync(join(dir, "skip.txt"), "after\n");
    const after = await Snapshot.capture(dir);
    assert.ok(after);
    assert.notEqual(before, after);
    assert.deepEqual(
      await Snapshot.files({ from: before!, to: after!, workspace: dir }),
      ["assume.txt", "skip.txt"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("snapshot inside a git repository subdirectory is scoped to that directory", async () => {
  const dir = gitTempRepo();
  const sub = join(dir, "sub");
  try {
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "file.txt"), "before\n");
    const snapshot = new Snapshot(sub);
    const before = await snapshot.capture();
    assert.ok(before);
    writeFileSync(join(sub, "file.txt"), "after\n");
    const after = await snapshot.capture();
    assert.ok(after);
    assert.deepEqual(await snapshot.files({ from: before!, to: after! }), [
      "file.txt",
    ]);
    await snapshot.restore({
      files: new Map([["file.txt", before!]]),
    });
    assert.equal(readFileSync(join(sub, "file.txt"), "utf8"), "before\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture returns undefined outside a git repository when synthetic repo disabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-nogit-"));
  try {
    assert.equal(
      await new Snapshot(dir, { allowSyntheticRepo: false }).capture(),
      undefined,
    );
    assert.ok(await Snapshot.capture(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("snapshot captures, diffs, restores and round-trips outside a git repository", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-nogit-snapshot-"));
  try {
    writeFileSync(join(dir, "file.txt"), "before\n");
    writeFileSync(join(dir, "gone.txt"), "soon deleted\n");
    const snapshot = new Snapshot(dir);

    const before = await snapshot.capture();
    assert.ok(before);
    assert.equal(existsSync(join(dir, ".git")), false);

    writeFileSync(join(dir, "file.txt"), "after\n");
    writeFileSync(join(dir, "new.txt"), "created\n");
    rmSync(join(dir, "gone.txt"), { force: true });
    const after = await snapshot.capture();
    assert.ok(after);
    assert.notEqual(before, after);

    assert.deepEqual(await snapshot.files({ from: before!, to: after! }), [
      "file.txt",
      "gone.txt",
      "new.txt",
    ]);
    const diffs = await snapshot.diff({ from: before!, to: after! });
    assert.ok(diffs.some((entry) => entry.path === "file.txt"));
    assert.match(
      diffs.find((entry) => entry.path === "file.txt")!.diff,
      /\+after/,
    );

    await snapshot.restore({
      files: new Map([
        ["file.txt", before!],
        ["gone.txt", before!],
        ["new.txt", before!],
      ]),
    });
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "before\n");
    assert.equal(readFileSync(join(dir, "gone.txt"), "utf8"), "soon deleted\n");
    assert.equal(existsSync(join(dir, "new.txt")), false);

    writeFileSync(join(dir, "file.txt"), "changed again\n");
    writeFileSync(join(dir, "new.txt"), "created again\n");
    await snapshot.restoreToTree(before!);
    assert.equal(readFileSync(join(dir, "file.txt"), "utf8"), "before\n");
    assert.equal(existsSync(join(dir, "new.txt")), false);
    assert.equal(existsSync(join(dir, ".git")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isBroadWorkspace excludes root, home and the temp root", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-broad-"));
  try {
    assert.equal(isBroadWorkspace("/", dir), true);
    assert.equal(isBroadWorkspace(dir, dir), true);
    assert.equal(isBroadWorkspace(tmpdir(), dir), true);
    assert.equal(isBroadWorkspace(dir, "/some/other/home"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture is disabled for a git repository at the home folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-broad-git-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, "file.txt"), "v1\n");
    assert.equal(await new Snapshot(dir, { home: dir }).capture(), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore never deletes a nested git repository behind a gitlink", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-nested-restore-"));
  const nested = join(dir, "nested");
  try {
    execFileSync("git", ["init", "-q", nested]);
    writeFileSync(join(nested, "keep.txt"), "keep\n");
    const snapshot = new Snapshot(dir);
    await snapshot.restore({
      files: new Map([["nested", undefined]]),
    });
    assert.equal(readFileSync(join(nested, "keep.txt"), "utf8"), "keep\n");
    assert.equal(existsSync(join(nested, ".git")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restoreToTree never deletes a nested git repository behind a gitlink", async () => {
  const dir = gitTempRepo();
  const nested = join(dir, "nested");
  try {
    writeFileSync(join(dir, "a.txt"), "v1\n");
    const before = await Snapshot.capture(dir);
    assert.ok(before);
    mkdirSync(nested);
    execFileSync("git", ["init", "-q"], { cwd: nested });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: nested,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: nested });
    writeFileSync(join(nested, "keep.txt"), "keep\n");
    execFileSync("git", ["add", "-A"], { cwd: nested });
    execFileSync("git", ["commit", "-qm", "nested"], { cwd: nested });

    await Snapshot.restoreToTree(before!, dir);
    assert.equal(readFileSync(join(nested, "keep.txt"), "utf8"), "keep\n");
    assert.equal(existsSync(join(nested, ".git")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subdirectory snapshots share the parent repository object store", async () => {
  const dir = gitTempRepo();
  const sub = join(dir, "sub");
  try {
    mkdirSync(sub);
    writeFileSync(join(sub, "file.txt"), "v1\n");
    const tree = await new Snapshot(sub).capture();
    assert.ok(tree);
    assert.equal(
      execFileSync("git", ["cat-file", "-t", tree], {
        cwd: dir,
        encoding: "utf8",
      }).trim(),
      "tree",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
