import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Snapshot } from "../../dist/runtime/snapshot.js";
import {
  SubagentWorktreeError,
  SubagentWorktreeService,
} from "../../dist/runtime/subagent-worktree.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "atom-wt-parent-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  return dir;
}

function seedDirtyRepo(): string {
  const dir = initRepo();
  writeFileSync(join(dir, "tracked.txt"), "initial\n");
  writeFileSync(join(dir, "binary.dat"), Buffer.from([0, 1, 2, 3]));
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "initial"]);
  writeFileSync(join(dir, "tracked.txt"), "dirty tracked\n");
  writeFileSync(join(dir, "binary.dat"), Buffer.from([0, 255, 254, 1, 2]));
  writeFileSync(join(dir, "untracked.txt"), "untracked\n");
  return dir;
}

function makeService(): {
  parent: string;
  baseDir: string;
  service: SubagentWorktreeService;
} {
  const parent = seedDirtyRepo();
  const baseDir = mkdtempSync(join(tmpdir(), "atom-wt-base-"));
  return { parent, baseDir, service: new SubagentWorktreeService({ baseDir }) };
}

function cleanup(parent: string, baseDir: string): void {
  rmSync(parent, { recursive: true, force: true });
  rmSync(baseDir, { recursive: true, force: true });
}

function expireOwners(service: SubagentWorktreeService): void {
  const records = JSON.parse(readFileSync(service.registryPath, "utf8"));
  for (const record of records) record.ownerPid = 2_147_483_647;
  writeFileSync(service.registryPath, JSON.stringify(records));
}

async function baselineOf(workspace: string): Promise<string> {
  const tree = await Snapshot.capture(workspace);
  assert.ok(tree);
  return tree;
}

function errorCode(code: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof SubagentWorktreeError);
    assert.equal(error.code, code);
    return true;
  };
}

test("create seeds the worktree from the dirty baseline and leaves the parent untouched", async () => {
  const { parent, baseDir, service } = makeService();
  try {
    const head = git(parent, ["symbolic-ref", "HEAD"]);
    const branches = git(parent, ["branch", "--list"]);

    const record = await service.create(
      parent,
      "task-1",
      await baselineOf(parent),
    );

    assert.equal(record.state, "active");
    assert.equal(record.workspaceRoot, parent);
    assert.equal(record.taskId, "task-1");
    assert.match(record.baselineTreeId, /^[0-9a-f]{40,64}$/);
    assert.ok(record.worktreePath.startsWith(join(baseDir, "worktrees")));
    assert.equal(
      readFileSync(join(record.worktreePath, "tracked.txt"), "utf8"),
      "dirty tracked\n",
    );
    assert.equal(
      readFileSync(join(record.worktreePath, "untracked.txt"), "utf8"),
      "untracked\n",
    );
    assert.deepEqual(
      readFileSync(join(record.worktreePath, "binary.dat")),
      Buffer.from([0, 255, 254, 1, 2]),
    );

    writeFileSync(join(record.worktreePath, "tracked.txt"), "worker edit\n");
    assert.equal(
      readFileSync(join(parent, "tracked.txt"), "utf8"),
      "dirty tracked\n",
    );

    assert.equal(git(parent, ["symbolic-ref", "HEAD"]), head);
    assert.equal(git(parent, ["branch", "--list"]), branches);
    assert.equal(service.get("task-1")?.worktreePath, record.worktreePath);
  } finally {
    cleanup(parent, baseDir);
  }
});

test("capture reports changed files and a binary-safe patch", async () => {
  const { parent, baseDir, service } = makeService();
  try {
    const record = await service.create(
      parent,
      "task-2",
      await baselineOf(parent),
    );
    writeFileSync(join(record.worktreePath, "tracked.txt"), "worker edit\n");
    writeFileSync(
      join(record.worktreePath, "binary.dat"),
      Buffer.from([9, 0, 9, 8, 7]),
    );
    writeFileSync(join(record.worktreePath, "created.txt"), "created\n");

    const capture = await service.capture(record);

    assert.deepEqual(capture.changedFiles.sort(), [
      "binary.dat",
      "created.txt",
      "tracked.txt",
    ]);
    assert.match(capture.patch, /GIT binary patch/);
    assert.match(capture.patch, /\+worker edit/);
    assert.match(capture.patch, /\+created/);
  } finally {
    cleanup(parent, baseDir);
  }
});

test("finalize removes a clean worktree and its registry entry", async () => {
  const { parent, baseDir, service } = makeService();
  try {
    const record = await service.create(
      parent,
      "task-1",
      await baselineOf(parent),
    );

    const result = await service.finalize(record);

    assert.deepEqual(result.changedFiles, []);
    assert.equal(result.worktree, undefined);
    assert.equal(existsSync(record.worktreePath), false);
    assert.equal(service.get("task-1"), undefined);
    assert.ok(!git(parent, ["worktree", "list"]).includes(record.worktreePath));
  } finally {
    cleanup(parent, baseDir);
  }
});

test("finalize keeps a changed worktree pending with a patch artifact", async () => {
  const { parent, baseDir, service } = makeService();
  try {
    const record = await service.create(
      parent,
      "task-1",
      await baselineOf(parent),
    );
    writeFileSync(join(record.worktreePath, "tracked.txt"), "worker edit\n");

    const result = await service.finalize(record);

    assert.deepEqual(result.changedFiles, ["tracked.txt"]);
    assert.equal(result.worktree?.state, "pending");
    const patchPath = result.worktree?.patchPath;
    assert.ok(patchPath);
    assert.equal(existsSync(patchPath), true);
    assert.match(readFileSync(patchPath, "utf8"), /\+worker edit/);
    assert.equal(existsSync(record.worktreePath), true);
    assert.deepEqual(service.get("task-1")?.changedFiles, ["tracked.txt"]);
  } finally {
    cleanup(parent, baseDir);
  }
});

test("apply lands the patch in the parent and removes the worktree", async () => {
  const { parent, baseDir, service } = makeService();
  try {
    const record = await service.create(
      parent,
      "task-1",
      await baselineOf(parent),
    );
    writeFileSync(join(record.worktreePath, "tracked.txt"), "worker edit\n");
    writeFileSync(join(record.worktreePath, "created.txt"), "created\n");
    await service.finalize(record);

    const applied = await service.apply("task-1");

    assert.equal(applied.state, "applied");
    assert.equal(
      readFileSync(join(parent, "tracked.txt"), "utf8"),
      "worker edit\n",
    );
    assert.equal(
      readFileSync(join(parent, "created.txt"), "utf8"),
      "created\n",
    );
    assert.equal(existsSync(record.worktreePath), false);
    assert.equal(service.get("task-1")?.state, "applied");
  } finally {
    cleanup(parent, baseDir);
  }
});

test("apply refuses a drifted parent and preserves the worktree and patch", async () => {
  const { parent, baseDir, service } = makeService();
  try {
    const record = await service.create(
      parent,
      "task-1",
      await baselineOf(parent),
    );
    writeFileSync(join(record.worktreePath, "tracked.txt"), "worker edit\n");
    const finalized = await service.finalize(record);
    const patchPath = finalized.worktree?.patchPath;
    assert.ok(patchPath);
    writeFileSync(join(parent, "tracked.txt"), "parent drift\n");

    await assert.rejects(service.apply("task-1"), errorCode("APPLY_CONFLICT"));

    assert.equal(
      readFileSync(join(parent, "tracked.txt"), "utf8"),
      "parent drift\n",
    );
    assert.equal(existsSync(record.worktreePath), true);
    assert.equal(existsSync(patchPath), true);
    assert.equal(service.get("task-1")?.state, "pending");
  } finally {
    cleanup(parent, baseDir);
  }
});

test("discard removes a pending worktree and marks the record discarded", async () => {
  const { parent, baseDir, service } = makeService();
  try {
    const record = await service.create(
      parent,
      "task-1",
      await baselineOf(parent),
    );
    writeFileSync(join(record.worktreePath, "tracked.txt"), "worker edit\n");
    await service.finalize(record);

    const discarded = await service.discard("task-1");

    assert.equal(discarded?.state, "discarded");
    assert.equal(existsSync(record.worktreePath), false);
    assert.equal(
      readFileSync(join(parent, "tracked.txt"), "utf8"),
      "dirty tracked\n",
    );
  } finally {
    cleanup(parent, baseDir);
  }
});

test("apply and discard require a pending worktree", async () => {
  const { parent, baseDir, service } = makeService();
  try {
    await service.create(parent, "task-1", await baselineOf(parent));

    await assert.rejects(
      service.apply("task-1"),
      errorCode("WORKTREE_NOT_PENDING"),
    );
    await assert.rejects(
      service.discard("task-1"),
      errorCode("WORKTREE_NOT_PENDING"),
    );
    await assert.rejects(
      service.apply("missing"),
      errorCode("WORKTREE_NOT_PENDING"),
    );
    await assert.rejects(
      service.discard("missing"),
      errorCode("WORKTREE_NOT_PENDING"),
    );
  } finally {
    cleanup(parent, baseDir);
  }
});

test("reconcile removes clean orphans, preserves changed orphans, and drops missing worktrees", async () => {
  const { parent, baseDir, service } = makeService();
  try {
    const baseline = await baselineOf(parent);
    const clean = await service.create(parent, "clean", baseline);
    const changed = await service.create(parent, "changed", baseline);
    const missing = await service.create(parent, "missing", baseline);
    writeFileSync(join(changed.worktreePath, "tracked.txt"), "worker edit\n");
    rmSync(missing.worktreePath, { recursive: true, force: true });

    expireOwners(service);
    const lost = await service.reconcile();

    assert.deepEqual(
      lost.map((entry) => entry.taskId),
      ["changed"],
    );
    assert.equal(lost[0].workspaceRoot, parent);
    assert.equal(lost[0].worktreePath, changed.worktreePath);
    assert.deepEqual(lost[0].changedFiles, ["tracked.txt"]);
    assert.match(readFileSync(lost[0].patchPath, "utf8"), /\+worker edit/);

    assert.equal(existsSync(clean.worktreePath), false);
    assert.equal(service.get("clean"), undefined);
    assert.equal(service.get("missing"), undefined);
    assert.equal(service.get("changed")?.state, "pending");
    assert.equal(existsSync(changed.worktreePath), true);
  } finally {
    cleanup(parent, baseDir);
  }
});

test("reconcile leaves a pending candidate patch untouched", async () => {
  const { parent, baseDir, service } = makeService();
  try {
    const baseline = await baselineOf(parent);
    const record = await service.create(parent, "pending", baseline);
    writeFileSync(join(record.worktreePath, "tracked.txt"), "accepted\n");
    const finalized = await service.finalize(record);
    assert.ok(finalized.worktree?.patchPath);
    const patchBefore = readFileSync(finalized.worktree.patchPath, "utf8");

    writeFileSync(join(record.worktreePath, "check-artifact.txt"), "side\n");
    expireOwners(service);
    const lost = await service.reconcile();

    assert.deepEqual(lost, []);
    assert.equal(service.get("pending")?.state, "pending");
    assert.equal(
      readFileSync(finalized.worktree.patchPath, "utf8"),
      patchBefore,
    );
  } finally {
    cleanup(parent, baseDir);
  }
});

test("the same task id in two workspaces keeps separate registry entries", async () => {
  const parentA = initRepo();
  const parentB = initRepo();
  const baseDir = mkdtempSync(join(tmpdir(), "atom-wt-base-"));
  try {
    const service = new SubagentWorktreeService({ baseDir });
    const recordA = await service.create(
      parentA,
      "bg-1",
      await baselineOf(parentA),
    );
    const recordB = await service.create(
      parentB,
      "bg-1",
      await baselineOf(parentB),
    );
    assert.notEqual(recordA.worktreePath, recordB.worktreePath);
    assert.equal(
      service.get("bg-1", parentA)?.worktreePath,
      recordA.worktreePath,
    );
    assert.equal(
      service.get("bg-1", parentB)?.worktreePath,
      recordB.worktreePath,
    );

    writeFileSync(join(recordA.worktreePath, "from-a.txt"), "a\n");
    writeFileSync(join(recordB.worktreePath, "from-b.txt"), "b\n");
    await service.finalize(recordA);
    await service.finalize(recordB);

    await service.apply("bg-1", parentA);
    assert.equal(existsSync(join(parentA, "from-a.txt")), true);
    assert.equal(existsSync(join(parentA, "from-b.txt")), false);
    assert.equal(existsSync(join(parentB, "from-b.txt")), false);
    assert.equal(service.get("bg-1", parentB)?.state, "pending");
  } finally {
    cleanup(parentA, baseDir);
    rmSync(parentB, { recursive: true, force: true });
  }
});

test("reconcile skips live owners and other workspaces", async () => {
  const parentA = initRepo();
  const parentB = initRepo();
  const baseDir = mkdtempSync(join(tmpdir(), "atom-wt-base-"));
  try {
    const service = new SubagentWorktreeService({ baseDir });
    const recordA = await service.create(
      parentA,
      "bg-1",
      await baselineOf(parentA),
    );
    const recordB = await service.create(
      parentB,
      "bg-1",
      await baselineOf(parentB),
    );

    assert.deepEqual(await service.reconcile(parentA), []);
    assert.equal(existsSync(recordA.worktreePath), true);
    assert.equal(existsSync(recordB.worktreePath), true);

    expireOwners(service);
    assert.deepEqual(await service.reconcile(parentA), []);
    assert.equal(existsSync(recordA.worktreePath), false);
    assert.equal(existsSync(recordB.worktreePath), true);
    assert.ok(service.get("bg-1", parentB));
  } finally {
    cleanup(parentA, baseDir);
    rmSync(parentB, { recursive: true, force: true });
  }
});

test("isGitWorkspace distinguishes git work trees from plain directories", async () => {
  const repo = initRepo();
  const plain = mkdtempSync(join(tmpdir(), "atom-wt-plain-"));
  try {
    assert.equal(await SubagentWorktreeService.isGitWorkspace(repo), true);
    assert.equal(await SubagentWorktreeService.isGitWorkspace(plain), false);
    assert.equal(
      await SubagentWorktreeService.isGitWorkspace(join(plain, "missing")),
      false,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
  }
});

test("apply lands a worktree patch in a subdirectory workspace, not the repository root", async () => {
  const parent = initRepo();
  const sub = join(parent, "sub");
  mkdirSync(sub);
  writeFileSync(join(parent, "a.txt"), "base\n");
  writeFileSync(join(sub, "a.txt"), "base\n");
  git(parent, ["add", "-A"]);
  git(parent, ["commit", "-qm", "initial"]);
  const baseDir = mkdtempSync(join(tmpdir(), "atom-wt-subdir-base-"));
  const service = new SubagentWorktreeService({ baseDir });
  try {
    const record = await service.create(sub, "task-1", await baselineOf(sub));
    writeFileSync(join(record.worktreePath, "a.txt"), "worker edit\n");
    await service.finalize(record);

    const applied = await service.apply("task-1", sub);
    assert.equal(applied.state, "applied");
    assert.equal(readFileSync(join(sub, "a.txt"), "utf8"), "worker edit\n");
    assert.equal(readFileSync(join(parent, "a.txt"), "utf8"), "base\n");
  } finally {
    cleanup(parent, baseDir);
  }
});

test("a dirty subdirectory workspace seeds its worktree from the dirty baseline", async () => {
  const parent = initRepo();
  const sub = join(parent, "sub");
  mkdirSync(sub);
  writeFileSync(join(sub, "a.txt"), "committed\n");
  git(parent, ["add", "-A"]);
  git(parent, ["commit", "-qm", "initial"]);
  writeFileSync(join(sub, "a.txt"), "dirty\n");
  const baseDir = mkdtempSync(join(tmpdir(), "atom-wt-subdir-dirty-base-"));
  const service = new SubagentWorktreeService({ baseDir });
  try {
    const record = await service.create(sub, "task-1", await baselineOf(sub));
    assert.equal(
      readFileSync(join(record.worktreePath, "a.txt"), "utf8"),
      "dirty\n",
    );
  } finally {
    cleanup(parent, baseDir);
  }
});

test("create rejects non-git workspaces, invalid baselines, and existing paths", async () => {
  const { parent, baseDir, service } = makeService();
  const plain = mkdtempSync(join(tmpdir(), "atom-wt-plain-"));
  try {
    await assert.rejects(
      service.create(plain, "task-1", "not-a-tree"),
      errorCode("ISOLATION_UNAVAILABLE"),
    );
    await assert.rejects(
      service.create(parent, "task-1", "0".repeat(40)),
      errorCode("BASELINE_INVALID"),
    );
    assert.equal(service.get("task-1"), undefined);

    const baseline = await baselineOf(parent);
    await service.create(parent, "task-2", baseline);
    await assert.rejects(
      service.create(parent, "task-2", baseline),
      errorCode("WORKTREE_EXISTS"),
    );
  } finally {
    rmSync(plain, { recursive: true, force: true });
    cleanup(parent, baseDir);
  }
});
