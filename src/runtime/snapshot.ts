import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

export interface SnapshotDiff {
  path: string;
  file: string;
  diff: string;
  patch: string;
}

export interface SnapshotOptions {
  allowSyntheticRepo?: boolean;
  home?: string;
}

interface RepoContext {
  env?: NodeJS.ProcessEnv;
  gitDir?: string;
}

interface DiffInput {
  from: string;
  to: string;
  paths?: string[];
  workspace?: string;
  binary?: boolean;
}

interface FilesInput {
  from: string;
  to: string;
  workspace?: string;
}

interface RestoreInput {
  files: Map<string, string | undefined>;
  workspace?: string;
}

function runGit(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env,
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 64 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error) {
          (error as { stdout?: unknown }).stdout = stdout;
          reject(error);
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

function runGitInput(
  cwd: string,
  args: string[],
  input: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env });
    let stdout = "";
    let stderr = "";
    let stdinError: Error | undefined;
    child.stdin.on("error", (error) => {
      stdinError = error instanceof Error ? error : new Error(String(error));
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (stdinError) {
        reject(stdinError);
        return;
      }
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(
        new Error(`git ${args.join(" ")} failed: ${stderr.trim() || code}`),
      );
    });
    try {
      child.stdin.end(input, "utf8");
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function clearIndexFlags(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const listing = await runGit(cwd, ["ls-files", "-v", "-z"], env);
  const paths: string[] = [];
  for (const entry of listing.split("\0")) {
    if (entry.length < 3 || entry[1] !== " ") continue;
    const tag = entry[0];
    // Uppercase H is a clean cached entry; lowercase means assume-unchanged
    // and S/s means skip-worktree. Both flags make `git add -A` trust the
    // copied index instead of hashing the working tree.
    if (tag === "H") continue;
    if (tag !== "S" && tag === tag.toUpperCase()) continue;
    paths.push(entry.slice(2));
  }
  if (paths.length === 0) return;
  const input = `${paths.join("\0")}\0`;
  await runGitInput(
    cwd,
    ["update-index", "--no-assume-unchanged", "-z", "--stdin"],
    input,
    env,
  );
  await runGitInput(
    cwd,
    ["update-index", "--no-skip-worktree", "-z", "--stdin"],
    input,
    env,
  );
}

async function tryGit(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  try {
    return await runGit(cwd, args, env);
  } catch (error: unknown) {
    const stdout = (error as { stdout?: unknown })?.stdout;
    return typeof stdout === "string" ? stdout : "";
  }
}

function splitNul(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

function removeRestoredPath(absolute: string): void {
  try {
    rmSync(absolute, { force: true });
  } catch {
    // Recursive removal could wipe a nested git repository behind a gitlink.
  }
}

function isProtectedRestorePath(root: string, relativePath: string): boolean {
  const absolute = path.resolve(root, relativePath);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (absolute !== root && !absolute.startsWith(prefix)) {
    return true;
  }
  return (
    relativePath.split(/[\\/]/).includes(".git") ||
    existsSync(path.join(absolute, ".git"))
  );
}

const gitIndexPaths = new Map<string, string>();

async function resolveGitIndexPath(
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const key = `${path.resolve(cwd)}\0${env?.GIT_DIR ?? ""}`;
  const cached = gitIndexPaths.get(key);
  if (cached !== undefined) return cached;
  const raw = (
    await runGit(cwd, ["rev-parse", "--git-path", "index"], env)
  ).trim();
  if (!raw) throw new Error("git index path unavailable");
  const resolved = path.resolve(cwd, raw);
  gitIndexPaths.set(key, resolved);
  return resolved;
}

let syntheticRoot: string | undefined;
const syntheticRepos = new Map<string, Promise<string>>();

function realPathOf(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

export function isBroadWorkspace(
  workspace: string,
  home: string = homedir(),
): boolean {
  const directory = realPathOf(workspace);
  const resolvedHome = realPathOf(home);
  const temp = realPathOf(tmpdir());
  if (
    directory === path.parse(directory).root ||
    directory === resolvedHome ||
    directory === temp
  ) {
    return true;
  }
  if (syntheticRoot) {
    const root = realPathOf(syntheticRoot);
    if (directory === root || directory.startsWith(root + path.sep))
      return true;
  }
  return false;
}

function ensureSyntheticRoot(): string {
  if (!syntheticRoot) {
    syntheticRoot = mkdtempSync(path.join(tmpdir(), "atom-lite-snapshots-"));
    const root = syntheticRoot;
    process.once("exit", () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // best effort
      }
    });
  }
  return syntheticRoot;
}

function syntheticRepoFor(workspace: string): Promise<string> {
  const key = path.resolve(workspace);
  const existing = syntheticRepos.get(key);
  if (existing) return existing;
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  const gitDir = path.join(ensureSyntheticRoot(), hash);
  const pending = runGit(workspace, [
    "init",
    "--bare",
    "--template=",
    "-q",
    gitDir,
  ]).then(() => gitDir);
  pending.catch(() => {
    if (syntheticRepos.get(key) === pending) syntheticRepos.delete(key);
  });
  syntheticRepos.set(key, pending);
  return pending;
}

export class Snapshot {
  readonly workspace: string;
  private readonly allowSyntheticRepo: boolean;
  private readonly home?: string;

  constructor(workspace?: string, options: SnapshotOptions = {}) {
    this.workspace = workspace ?? process.cwd();
    this.allowSyntheticRepo = options.allowSyntheticRepo !== false;
    this.home = options.home;
  }

  private isBroad(): boolean {
    return isBroadWorkspace(this.workspace, this.home);
  }

  private async repoContext(): Promise<RepoContext> {
    const cwd = this.workspace;
    if (this.isBroad()) return {};
    const inside = (
      await tryGit(cwd, ["rev-parse", "--is-inside-work-tree"])
    ).trim();
    if (inside === "true") {
      const top = (await tryGit(cwd, ["rev-parse", "--show-toplevel"])).trim();
      const atTop = !top || path.resolve(top) === path.resolve(cwd);
      if (atTop || !this.allowSyntheticRepo) return {};
      const commonDir = (
        await runGit(cwd, ["rev-parse", "--git-common-dir"])
      ).trim();
      const objectsDir = path.resolve(cwd, commonDir, "objects");
      const gitDir = await syntheticRepoFor(cwd);
      return {
        gitDir,
        env: {
          ...process.env,
          GIT_DIR: gitDir,
          GIT_WORK_TREE: path.resolve(cwd),
          GIT_OBJECT_DIRECTORY: objectsDir,
        },
      };
    } else if (!this.allowSyntheticRepo) {
      return {};
    }
    const gitDir = await syntheticRepoFor(cwd);
    return {
      gitDir,
      env: {
        ...process.env,
        GIT_DIR: gitDir,
        GIT_WORK_TREE: path.resolve(cwd),
      },
    };
  }

  async capture(): Promise<string | undefined> {
    if (this.isBroad()) return undefined;
    const cwd = this.workspace;
    const tmpIndex = path.join(
      tmpdir(),
      `atom-snapshot-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    try {
      const context = await this.repoContext();
      const env = { ...(context.env ?? process.env), GIT_INDEX_FILE: tmpIndex };
      const gitIndexPath = await resolveGitIndexPath(cwd, context.env);
      let sourceIndexTimes: { atime: Date; mtime: Date } | undefined;
      try {
        const sourceIndex = statSync(gitIndexPath);
        copyFileSync(gitIndexPath, tmpIndex);
        sourceIndexTimes = {
          atime: sourceIndex.atime,
          mtime: sourceIndex.mtime,
        };
      } catch {
        // A fresh repository has no index yet; git add creates one.
        rmSync(tmpIndex, { force: true });
      }
      await clearIndexFlags(cwd, env);
      if (sourceIndexTimes) {
        try {
          // Git only re-hashes entries at least as new as the index. Copying
          // resets the temp index mtime to now, which hides same-size edits
          // made within the filesystem's timestamp tick.
          utimesSync(tmpIndex, sourceIndexTimes.atime, sourceIndexTimes.mtime);
        } catch {
          // Keeping the copy's current mtime is still correct, only less racy-safe.
        }
      }
      await runGit(cwd, ["add", "-A"], env);
      const tree = (await runGit(cwd, ["write-tree"], env)).trim();
      if (context.gitDir && tree) {
        try {
          renameSync(tmpIndex, gitIndexPath);
        } catch {
          try {
            copyFileSync(tmpIndex, gitIndexPath);
          } catch {
            // Next capture just rehashes the workspace.
          }
        }
      }
      return tree || undefined;
    } catch {
      return undefined;
    } finally {
      rmSync(tmpIndex, { force: true });
      rmSync(`${tmpIndex}.lock`, { force: true });
    }
  }

  async restore(input: RestoreInput): Promise<void> {
    const cwd = this.workspace;
    const root = path.resolve(cwd);
    const context = await this.repoContext();
    for (const [relativePath, treeId] of input.files) {
      const rel = relativePath.replace(/^\.?\//, "");
      const absolute = path.resolve(cwd, rel);
      if (isProtectedRestorePath(root, rel)) continue;
      if (!treeId) {
        removeRestoredPath(absolute);
        continue;
      }
      try {
        await runGit(
          cwd,
          ["restore", "--source", treeId, "--worktree", "--", rel],
          context.env,
        );
      } catch {
        const tmpIndex = path.join(
          tmpdir(),
          `atom-restore-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        );
        const env = {
          ...(context.env ?? process.env),
          GIT_INDEX_FILE: tmpIndex,
        };
        let restored = false;
        try {
          await runGit(cwd, ["read-tree", treeId], env);
          await clearIndexFlags(cwd, env);
          await runGit(cwd, ["checkout-index", "-f", "--", rel], env);
          restored = true;
        } catch {
          // Fall through to the legacy fallback below.
        } finally {
          rmSync(tmpIndex, { force: true });
          rmSync(`${tmpIndex}.lock`, { force: true });
        }
        if (!restored) {
          try {
            await runGit(cwd, ["checkout", treeId, "--", rel], context.env);
          } catch {
            removeRestoredPath(absolute);
          }
        }
      }
    }
  }

  async restoreToTree(targetTreeId: string): Promise<void> {
    const current = await this.capture();
    if (!current || current === targetTreeId) return;
    const context = await this.repoContext();
    const changed = splitNul(
      await runGit(
        this.workspace,
        ["diff", "--name-only", "-z", "--no-renames", targetTreeId, current],
        context.env,
      ),
    );
    if (changed.length === 0) return;
    const targetFiles = new Set(
      splitNul(
        await runGit(
          this.workspace,
          ["ls-tree", "-r", "-z", "--name-only", targetTreeId],
          context.env,
        ),
      ),
    );
    const files = new Map<string, string | undefined>();
    for (const relativePath of changed) {
      files.set(
        relativePath,
        targetFiles.has(relativePath) ? targetTreeId : undefined,
      );
    }
    const root = path.resolve(this.workspace);
    for (const [relativePath, treeId] of files) {
      if (isProtectedRestorePath(root, relativePath)) continue;
      if (!treeId) {
        rmSync(path.resolve(this.workspace, relativePath), {
          recursive: true,
          force: true,
        });
        continue;
      }
      await runGit(
        this.workspace,
        ["restore", "--source", treeId, "--worktree", "--", relativePath],
        context.env,
      );
    }
  }

  async diff(input: DiffInput): Promise<SnapshotDiff[]> {
    const args = ["diff", "--no-color"];
    if (input.binary) args.push("--binary");
    args.push(input.from, input.to);
    if (input.paths && input.paths.length > 0) args.push("--", ...input.paths);
    const context = await this.repoContext();
    const output = await tryGit(this.workspace, args, context.env);
    const diffs: SnapshotDiff[] = [];
    for (const chunk of output.split(/(?=^diff --git )/m)) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
      const filePath = match?.[2] ?? match?.[1];
      if (!filePath) continue;
      const text = chunk.trimEnd();
      diffs.push({ path: filePath, file: filePath, diff: text, patch: text });
    }
    return diffs;
  }

  async patch(input: DiffInput): Promise<string> {
    const args = ["diff", "--no-color"];
    if (input.binary) args.push("--binary");
    args.push(input.from, input.to);
    if (input.paths && input.paths.length > 0) args.push("--", ...input.paths);
    const context = await this.repoContext();
    return runGit(this.workspace, args, context.env);
  }

  async files(input: FilesInput): Promise<string[]> {
    const context = await this.repoContext();
    return splitNul(
      await tryGit(
        this.workspace,
        ["diff", "--name-only", "-z", "--no-renames", input.from, input.to],
        context.env,
      ),
    );
  }

  static capture(workspace?: string): Promise<string | undefined> {
    return new Snapshot(workspace).capture();
  }

  static restore(input: RestoreInput): Promise<void> {
    return new Snapshot(input.workspace).restore(input);
  }

  static diff(input: DiffInput): Promise<SnapshotDiff[]> {
    return new Snapshot(input.workspace).diff(input);
  }

  static files(input: FilesInput): Promise<string[]> {
    return new Snapshot(input.workspace).files(input);
  }

  static patch(input: DiffInput): Promise<string> {
    return new Snapshot(input.workspace).patch(input);
  }

  static restoreToTree(
    targetTreeId: string,
    workspace?: string,
  ): Promise<void> {
    return new Snapshot(workspace).restoreToTree(targetTreeId);
  }
}
