import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { userConfigDir } from "../config/paths.js";
import { Snapshot } from "./snapshot.js";

export class SubagentWorktreeError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "SubagentWorktreeError";
    this.code = code;
    this.details = details;
  }
}

export type SubagentWorktreeState =
  "active" | "pending" | "applied" | "discarded";

export interface SubagentWorktreeRecord {
  workspaceRoot: string;
  taskId: string;
  worktreePath: string;
  baselineTreeId: string;
  state: SubagentWorktreeState;
  patchPath?: string;
  changedFiles?: string[];
  ownerPid?: number;
  ownerHost?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SubagentWorktreeCapture {
  changedFiles: string[];
  patch: string;
}

export interface SubagentWorktreeFinalizeResult {
  changedFiles: string[];
  worktree?: SubagentWorktreeRecord;
}

export interface SubagentWorktreeLost {
  taskId: string;
  workspaceRoot: string;
  worktreePath: string;
  changedFiles: string[];
  patchPath: string;
}

export interface SubagentWorktreeServiceOptions {
  baseDir?: string;
}

interface GitRunOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

function git(
  cwd: string,
  args: string[],
  options: GitRunOptions = {},
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env: options.env,
        encoding: "utf8",
        timeout: options.timeoutMs ?? 60_000,
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectPromise(Object.assign(error, { stdout, stderr }));
        } else {
          resolvePromise(stdout);
        }
      },
    );
  });
}

function nowIso(): string {
  return new Date().toISOString();
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function errorDetails(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const stderr = (error as { stderr?: unknown }).stderr;
  return {
    message: error.message,
    stderr: typeof stderr === "string" ? stderr.trim() : undefined,
  };
}

function workspaceHash(workspace: string): string {
  return createHash("sha256")
    .update(resolve(workspace))
    .digest("hex")
    .slice(0, 16);
}

function assertTaskId(taskId: string): void {
  if (
    !taskId ||
    taskId === "." ||
    taskId === ".." ||
    taskId.includes("/") ||
    taskId.includes("\\")
  ) {
    throw new SubagentWorktreeError(
      "TASK_ID_INVALID",
      `Invalid subagent task id: ${JSON.stringify(taskId)}`,
    );
  }
}

function isWorktreeRecord(value: unknown): value is SubagentWorktreeRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<SubagentWorktreeRecord>;
  return (
    typeof record.workspaceRoot === "string" &&
    typeof record.taskId === "string" &&
    typeof record.worktreePath === "string" &&
    typeof record.baselineTreeId === "string" &&
    (record.state === "active" ||
      record.state === "pending" ||
      record.state === "applied" ||
      record.state === "discarded") &&
    (record.patchPath === undefined || typeof record.patchPath === "string") &&
    (record.changedFiles === undefined || Array.isArray(record.changedFiles)) &&
    (record.ownerPid === undefined || typeof record.ownerPid === "number") &&
    (record.ownerHost === undefined || typeof record.ownerHost === "string") &&
    typeof record.createdAt === "string" &&
    typeof record.updatedAt === "string"
  );
}

function writeFileAtomic(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, contents, "utf8");
  renameSync(tmp, path);
}

async function repoTopLevel(workspace: string): Promise<string> {
  return (await git(workspace, ["rev-parse", "--show-toplevel"])).trim();
}

async function repoPrefix(workspace: string): Promise<string> {
  const prefix = (await git(workspace, ["rev-parse", "--show-prefix"])).trim();
  return prefix.replace(/\/+$/, "");
}

export class SubagentWorktreeService {
  readonly baseDir: string;
  readonly registryPath: string;
  private readonly transitions = new Map<string, Promise<void>>();

  constructor(options: SubagentWorktreeServiceOptions = {}) {
    this.baseDir =
      options.baseDir ?? join(userConfigDir(), "subagent-worktrees");
    this.registryPath = join(this.baseDir, "registry.json");
  }

  static async isGitWorkspace(workspace: string): Promise<boolean> {
    try {
      const output = await git(workspace, [
        "rev-parse",
        "--is-inside-work-tree",
      ]);
      return output.trim() === "true";
    } catch {
      return false;
    }
  }

  /**
   * Whether a focus directory has any tracked or non-ignored content. An
   * empty or ignored-only directory exists in the parent workspace but not
   * in a baseline-seeded worktree.
   */
  static async pathMaterialized(
    workspace: string,
    relativePath: string,
  ): Promise<boolean> {
    const [tracked, untracked] = await Promise.all([
      git(workspace, ["ls-files", "--", relativePath]),
      git(workspace, [
        "ls-files",
        "--others",
        "--exclude-standard",
        "--",
        relativePath,
      ]),
    ]);
    return tracked.trim() !== "" || untracked.trim() !== "";
  }

  list(): SubagentWorktreeRecord[] {
    return this.readRegistry();
  }

  get(
    taskId: string,
    workspaceRoot?: string,
  ): SubagentWorktreeRecord | undefined {
    const root = workspaceRoot ? resolve(workspaceRoot) : undefined;
    return this.readRegistry().find(
      (record) =>
        record.taskId === taskId &&
        (root === undefined || resolve(record.workspaceRoot) === root),
    );
  }

  async create(
    workspaceRoot: string,
    taskId: string,
    baselineTreeId: string,
  ): Promise<SubagentWorktreeRecord> {
    assertTaskId(taskId);
    const workspace = resolve(workspaceRoot);
    if (!(await SubagentWorktreeService.isGitWorkspace(workspace))) {
      throw new SubagentWorktreeError(
        "ISOLATION_UNAVAILABLE",
        `Workspace is not a git work tree: ${workspace}`,
      );
    }
    const baselineKind = (
      await git(workspace, ["cat-file", "-t", baselineTreeId]).catch(() => "")
    ).trim();
    if (baselineKind !== "tree") {
      throw new SubagentWorktreeError(
        "BASELINE_INVALID",
        `Baseline tree id is missing or not a tree: ${baselineTreeId}`,
      );
    }
    const existing = this.get(taskId, workspace);
    if (
      existing &&
      existing.state !== "applied" &&
      existing.state !== "discarded"
    ) {
      throw new SubagentWorktreeError(
        "WORKTREE_EXISTS",
        `A worktree is already registered for task ${taskId} in ${workspace}`,
      );
    }
    if (existing) {
      this.remove(existing.taskId, existing.workspaceRoot);
    }
    const worktreePath = this.worktreePathFor(workspace, taskId);
    if (existsSync(worktreePath)) {
      throw new SubagentWorktreeError(
        "WORKTREE_EXISTS",
        `Worktree path already exists: ${worktreePath}`,
        { path: worktreePath },
      );
    }

    const timestamp = nowIso();
    const record: SubagentWorktreeRecord = {
      workspaceRoot: workspace,
      taskId,
      worktreePath,
      baselineTreeId,
      state: "active",
      ownerPid: process.pid,
      ownerHost: hostname(),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.save(record);

    try {
      const commit = await this.seedCommit(workspace, baselineTreeId);
      mkdirSync(dirname(worktreePath), { recursive: true });
      await git(workspace, [
        "worktree",
        "add",
        "--detach",
        worktreePath,
        commit,
      ]);
    } catch (error) {
      this.remove(taskId, workspace);
      rmSync(worktreePath, { recursive: true, force: true });
      await this.pruneWorktrees(workspace);
      throw new SubagentWorktreeError(
        "WORKTREE_CREATE_FAILED",
        `Could not create worktree for task ${taskId}`,
        errorDetails(error),
      );
    }

    return record;
  }

  async capture(
    record: SubagentWorktreeRecord,
  ): Promise<SubagentWorktreeCapture> {
    const candidate = await Snapshot.capture(record.worktreePath);
    if (!candidate) {
      throw new SubagentWorktreeError(
        "PATCH_UNAVAILABLE",
        `Could not snapshot worktree ${record.worktreePath}`,
      );
    }
    return this.captureAt(record, candidate);
  }

  async captureAt(
    record: SubagentWorktreeRecord,
    candidateTreeId: string,
  ): Promise<SubagentWorktreeCapture> {
    try {
      const changedFiles = await Snapshot.files({
        from: record.baselineTreeId,
        to: candidateTreeId,
        workspace: record.worktreePath,
      });
      const patch = await Snapshot.patch({
        from: record.baselineTreeId,
        to: candidateTreeId,
        workspace: record.worktreePath,
        binary: true,
      });
      if (changedFiles.length > 0 !== (patch.trim() !== "")) {
        throw new Error("git reported inconsistent changed files and patch");
      }
      return { changedFiles, patch };
    } catch (error) {
      throw new SubagentWorktreeError(
        "PATCH_UNAVAILABLE",
        `Could not diff worktree ${record.worktreePath} against baseline ${record.baselineTreeId}`,
        errorDetails(error),
      );
    }
  }

  writePatchArtifact(
    workspaceRoot: string,
    taskId: string,
    patch: string,
  ): string {
    assertTaskId(taskId);
    const patchPath = this.patchPathFor(resolve(workspaceRoot), taskId);
    writeFileAtomic(patchPath, patch);
    return patchPath;
  }

  async finalize(
    record: SubagentWorktreeRecord,
    candidateTreeId?: string,
  ): Promise<SubagentWorktreeFinalizeResult> {
    const capture = candidateTreeId
      ? await this.captureAt(record, candidateTreeId)
      : await this.capture(record);
    if (capture.changedFiles.length === 0) {
      await this.removeWorktree(record);
      this.remove(record.taskId, record.workspaceRoot);
      return { changedFiles: [] };
    }

    const patchPath = this.patchPathFor(record.workspaceRoot, record.taskId);
    writeFileAtomic(patchPath, capture.patch);
    const updated: SubagentWorktreeRecord = {
      ...record,
      state: "pending",
      patchPath,
      changedFiles: capture.changedFiles,
      updatedAt: nowIso(),
    };
    this.save(updated);
    return { changedFiles: capture.changedFiles, worktree: updated };
  }

  /**
   * Keep a changed worktree reachable by `discard` when its patch could not
   * be captured. `apply` stays unavailable until a patch exists.
   */
  preservePending(record: SubagentWorktreeRecord): SubagentWorktreeRecord {
    const updated: SubagentWorktreeRecord = {
      ...record,
      state: "pending",
      updatedAt: nowIso(),
    };
    this.save(updated);
    return updated;
  }

  async apply(
    taskId: string,
    parentWorkspace?: string,
  ): Promise<SubagentWorktreeRecord> {
    return this.serialize(taskId, parentWorkspace, () =>
      this.applyLocked(taskId, parentWorkspace),
    );
  }

  private async applyLocked(
    taskId: string,
    parentWorkspace?: string,
  ): Promise<SubagentWorktreeRecord> {
    const record = this.get(taskId, parentWorkspace);
    if (!record) {
      throw new SubagentWorktreeError(
        "WORKTREE_NOT_PENDING",
        `Task ${taskId} has no pending worktree`,
      );
    }
    if (record.state === "applied") return record;
    if (record.state !== "pending") {
      throw new SubagentWorktreeError(
        "WORKTREE_NOT_PENDING",
        `Task ${taskId} has no pending worktree`,
      );
    }
    if (!record.patchPath || !existsSync(record.patchPath)) {
      throw new SubagentWorktreeError(
        "PATCH_UNAVAILABLE",
        `Patch artifact is missing for task ${taskId}`,
        { patchPath: record.patchPath },
      );
    }

    const parent = resolve(parentWorkspace ?? record.workspaceRoot);
    const changedFiles = record.changedFiles ?? [];
    const parentTree = await Snapshot.capture(parent);
    if (!parentTree) {
      throw new SubagentWorktreeError(
        "APPLY_CONFLICT",
        `Parent workspace is not a git work tree: ${parent}`,
        { paths: changedFiles },
      );
    }

    let top: string;
    let prefix: string;
    try {
      top = await repoTopLevel(parent);
      prefix = await repoPrefix(parent);
    } catch (error) {
      throw new SubagentWorktreeError(
        "APPLY_CONFLICT",
        `Could not resolve the parent workspace ${parent}`,
        { paths: changedFiles, error: errorDetails(error) },
      );
    }
    // Patch paths are relative to the parent workspace, which may be a
    // subdirectory of the repository root.
    const directoryArgs = prefix ? [`--directory=${prefix}`] : [];

    // A retry after a crash between `git apply` and the registry update
    // observes the patch already present; complete the receipt instead of
    // reporting a conflict or applying it twice.
    if (await patchAlreadyApplied(top, record.patchPath, directoryArgs)) {
      return this.markApplied(record);
    }
    if (!existsSync(record.worktreePath)) {
      throw new SubagentWorktreeError(
        "WORKTREE_NOT_PENDING",
        `Task ${taskId} has no pending worktree`,
      );
    }

    let drifted: string[];
    try {
      drifted = await changedPathsBetween(
        top,
        record.baselineTreeId,
        parentTree,
        changedFiles,
      );
    } catch (error) {
      throw new SubagentWorktreeError(
        "APPLY_CONFLICT",
        `Could not compare parent workspace ${parent} with the baseline`,
        { paths: changedFiles, error: errorDetails(error) },
      );
    }
    if (drifted.length > 0) {
      throw new SubagentWorktreeError(
        "APPLY_CONFLICT",
        `Parent workspace changed since the baseline for ${drifted.length} path(s)`,
        { paths: drifted },
      );
    }

    try {
      await git(top, [
        "apply",
        "--check",
        "--binary",
        ...directoryArgs,
        record.patchPath,
      ]);
      await git(top, [
        "apply",
        "--binary",
        "--whitespace=nowarn",
        ...directoryArgs,
        record.patchPath,
      ]);
    } catch (error) {
      throw new SubagentWorktreeError(
        "APPLY_CONFLICT",
        `Patch does not apply cleanly to ${parent}`,
        { paths: changedFiles, error: errorDetails(error) },
      );
    }

    return this.markApplied(record);
  }

  private async markApplied(
    record: SubagentWorktreeRecord,
  ): Promise<SubagentWorktreeRecord> {
    await this.removeWorktree(record);
    const updated: SubagentWorktreeRecord = {
      ...record,
      state: "applied",
      updatedAt: nowIso(),
    };
    this.save(updated);
    return updated;
  }

  async discard(
    taskId: string,
    workspaceRoot?: string,
  ): Promise<SubagentWorktreeRecord | undefined> {
    return this.serialize(taskId, workspaceRoot, () =>
      this.discardLocked(taskId, workspaceRoot),
    );
  }

  private async discardLocked(
    taskId: string,
    workspaceRoot?: string,
  ): Promise<SubagentWorktreeRecord | undefined> {
    const record = this.get(taskId, workspaceRoot);
    if (!record || record.state !== "pending") {
      throw new SubagentWorktreeError(
        "WORKTREE_NOT_PENDING",
        `Task ${taskId} has no pending worktree`,
      );
    }
    await this.removeWorktree(record);
    const updated: SubagentWorktreeRecord = {
      ...record,
      state: "discarded",
      updatedAt: nowIso(),
    };
    this.save(updated);
    return updated;
  }

  private async serialize<T>(
    taskId: string,
    workspaceRoot: string | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = `${workspaceRoot ? resolve(workspaceRoot) : "any"}:${taskId}`;
    const previous = this.transitions.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.transitions.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.transitions.get(key) === tail) this.transitions.delete(key);
    }
  }

  async reconcile(workspaceRoot?: string): Promise<SubagentWorktreeLost[]> {
    const root = workspaceRoot ? resolve(workspaceRoot) : undefined;
    const lost: SubagentWorktreeLost[] = [];

    for (const record of this.readRegistry()) {
      if (root !== undefined && resolve(record.workspaceRoot) !== root) {
        continue;
      }
      if (record.state === "applied" || record.state === "discarded") continue;
      // A live owner keeps its worktree, even when this process is only
      // starting up. Records from another host cannot be probed safely.
      if (record.ownerHost && record.ownerHost !== hostname()) continue;
      if (record.ownerPid && processAlive(record.ownerPid)) continue;

      if (!existsSync(record.worktreePath)) {
        await this.removeWorktree(record);
        this.remove(record.taskId, record.workspaceRoot);
        continue;
      }

      // A pending worktree already carries the reviewed candidate patch.
      // Recapturing it would fold check side effects into what the parent
      // applies, so only crash-orphaned active records are re-examined.
      if (record.state === "pending") continue;

      let capture: SubagentWorktreeCapture;
      try {
        capture = await this.capture(record);
      } catch {
        continue;
      }

      if (capture.changedFiles.length === 0) {
        await this.removeWorktree(record);
        this.remove(record.taskId, record.workspaceRoot);
        continue;
      }

      const patchPath = this.patchPathFor(record.workspaceRoot, record.taskId);
      writeFileAtomic(patchPath, capture.patch);
      const updated: SubagentWorktreeRecord = {
        ...record,
        state: "pending",
        patchPath,
        changedFiles: capture.changedFiles,
        updatedAt: nowIso(),
      };
      this.save(updated);
      lost.push({
        taskId: updated.taskId,
        workspaceRoot: updated.workspaceRoot,
        worktreePath: updated.worktreePath,
        changedFiles: capture.changedFiles,
        patchPath,
      });
    }

    return lost;
  }

  private async seedCommit(workspace: string, treeId: string): Promise<string> {
    const date = "2000-01-01T00:00:00Z";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Atom Subagent",
      GIT_AUTHOR_EMAIL: "subagent@atom-lite.local",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: "Atom Subagent",
      GIT_COMMITTER_EMAIL: "subagent@atom-lite.local",
      GIT_COMMITTER_DATE: date,
    };
    const commit = (
      await git(
        workspace,
        ["commit-tree", treeId, "-m", `subagent baseline ${treeId}`],
        { env },
      )
    ).trim();
    if (!commit) throw new Error("git commit-tree returned no commit id");
    return commit;
  }

  private async removeWorktree(record: SubagentWorktreeRecord): Promise<void> {
    if (existsSync(record.worktreePath)) {
      try {
        await git(record.workspaceRoot, [
          "worktree",
          "remove",
          "--force",
          record.worktreePath,
        ]);
        return;
      } catch {
        rmSync(record.worktreePath, { recursive: true, force: true });
      }
    }
    await this.pruneWorktrees(record.workspaceRoot);
  }

  private async pruneWorktrees(workspace: string): Promise<void> {
    try {
      await git(workspace, ["worktree", "prune"]);
    } catch {
      // The parent workspace may already be gone.
    }
  }

  private worktreePathFor(workspace: string, taskId: string): string {
    return join(this.baseDir, "worktrees", workspaceHash(workspace), taskId);
  }

  private patchPathFor(workspace: string, taskId: string): string {
    return join(
      this.baseDir,
      "patches",
      workspaceHash(workspace),
      `${taskId}.patch`,
    );
  }

  private readRegistry(): SubagentWorktreeRecord[] {
    if (!existsSync(this.registryPath)) return [];
    try {
      const parsed: unknown = JSON.parse(
        readFileSync(this.registryPath, "utf8"),
      );
      return Array.isArray(parsed) ? parsed.filter(isWorktreeRecord) : [];
    } catch {
      return [];
    }
  }

  private writeRegistry(records: SubagentWorktreeRecord[]): void {
    writeFileAtomic(this.registryPath, JSON.stringify(records, null, 2) + "\n");
  }

  private save(record: SubagentWorktreeRecord): void {
    const root = resolve(record.workspaceRoot);
    const records = this.readRegistry().filter(
      (entry) =>
        entry.taskId !== record.taskId || resolve(entry.workspaceRoot) !== root,
    );
    records.push(record);
    this.writeRegistry(records);
  }

  private remove(taskId: string, workspaceRoot: string): void {
    const root = resolve(workspaceRoot);
    const records = this.readRegistry();
    const kept = records.filter(
      (record) =>
        record.taskId !== taskId || resolve(record.workspaceRoot) !== root,
    );
    if (kept.length !== records.length) this.writeRegistry(kept);
  }
}

async function patchAlreadyApplied(
  workspace: string,
  patchPath: string,
  directoryArgs: string[] = [],
): Promise<boolean> {
  try {
    await git(workspace, [
      "apply",
      "--reverse",
      "--check",
      "--binary",
      ...directoryArgs,
      patchPath,
    ]);
    return true;
  } catch {
    return false;
  }
}

async function changedPathsBetween(
  workspace: string,
  from: string,
  to: string,
  paths: string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const output = await git(workspace, ["diff", "--name-only", from, to]);
  const changed = new Set(
    output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  return paths.filter((path) => changed.has(path));
}
