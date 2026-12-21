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

export class SubagentWorktreeService {
  readonly baseDir: string;
  readonly registryPath: string;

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

  list(): SubagentWorktreeRecord[] {
    return this.readRegistry();
  }

  get(taskId: string): SubagentWorktreeRecord | undefined {
    return this.readRegistry().find((record) => record.taskId === taskId);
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
    if (this.get(taskId)) {
      throw new SubagentWorktreeError(
        "WORKTREE_EXISTS",
        `A worktree is already registered for task ${taskId}`,
      );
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
      this.remove(taskId);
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
      this.remove(record.taskId);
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

  async apply(
    taskId: string,
    parentWorkspace?: string,
  ): Promise<SubagentWorktreeRecord> {
    const record = this.get(taskId);
    if (
      !record ||
      record.state !== "pending" ||
      !existsSync(record.worktreePath)
    ) {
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
    let drifted: string[];
    try {
      top = await repoTopLevel(parent);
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
      await git(top, ["apply", "--check", "--binary", record.patchPath]);
      await git(top, [
        "apply",
        "--binary",
        "--whitespace=nowarn",
        record.patchPath,
      ]);
    } catch (error) {
      throw new SubagentWorktreeError(
        "APPLY_CONFLICT",
        `Patch does not apply cleanly to ${parent}`,
        { paths: changedFiles, error: errorDetails(error) },
      );
    }

    await this.removeWorktree(record);
    const updated: SubagentWorktreeRecord = {
      ...record,
      state: "applied",
      updatedAt: nowIso(),
    };
    this.save(updated);
    return updated;
  }

  async discard(taskId: string): Promise<SubagentWorktreeRecord | undefined> {
    const record = this.get(taskId);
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

  async reconcile(): Promise<SubagentWorktreeLost[]> {
    const kept: SubagentWorktreeRecord[] = [];
    const lost: SubagentWorktreeLost[] = [];

    for (const record of this.readRegistry()) {
      if (record.state === "applied" || record.state === "discarded") continue;

      if (!existsSync(record.worktreePath)) {
        await this.removeWorktree(record);
        continue;
      }

      let capture: SubagentWorktreeCapture;
      try {
        capture = await this.capture(record);
      } catch {
        kept.push(record);
        continue;
      }

      if (capture.changedFiles.length === 0) {
        await this.removeWorktree(record);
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
      kept.push(updated);
      lost.push({
        taskId: updated.taskId,
        workspaceRoot: updated.workspaceRoot,
        worktreePath: updated.worktreePath,
        changedFiles: capture.changedFiles,
        patchPath,
      });
    }

    this.writeRegistry(kept);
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
    const records = this.readRegistry().filter(
      (entry) => entry.taskId !== record.taskId,
    );
    records.push(record);
    this.writeRegistry(records);
  }

  private remove(taskId: string): void {
    const records = this.readRegistry();
    const kept = records.filter((record) => record.taskId !== taskId);
    if (kept.length !== records.length) this.writeRegistry(kept);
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
