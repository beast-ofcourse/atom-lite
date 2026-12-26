import { execFile, spawn } from "node:child_process";
import { copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface SnapshotDiff {
  path: string;
  file: string;
  diff: string;
  patch: string;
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
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(
        new Error(`git ${args.join(" ")} failed: ${stderr.trim() || code}`),
      );
    });
    child.stdin.end(input, "utf8");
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

async function tryGit(cwd: string, args: string[]): Promise<string> {
  try {
    return await runGit(cwd, args);
  } catch (error: unknown) {
    const stdout = (error as { stdout?: unknown })?.stdout;
    return typeof stdout === "string" ? stdout : "";
  }
}

function splitNul(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

const gitIndexPaths = new Map<string, string>();

async function resolveGitIndexPath(cwd: string): Promise<string> {
  const key = path.resolve(cwd);
  const cached = gitIndexPaths.get(key);
  if (cached !== undefined) return cached;
  const raw = (await runGit(cwd, ["rev-parse", "--git-path", "index"])).trim();
  if (!raw) throw new Error("git index path unavailable");
  const resolved = path.resolve(cwd, raw);
  gitIndexPaths.set(key, resolved);
  return resolved;
}

export class Snapshot {
  readonly workspace: string;

  constructor(workspace?: string) {
    this.workspace = workspace ?? process.cwd();
  }

  async capture(): Promise<string | undefined> {
    const cwd = this.workspace;
    const tmpIndex = path.join(
      tmpdir(),
      `atom-snapshot-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    try {
      const gitIndexPath = await resolveGitIndexPath(cwd);
      try {
        copyFileSync(gitIndexPath, tmpIndex);
      } catch {
        // A fresh repository has no index yet; git add creates one.
        rmSync(tmpIndex, { force: true });
      }
      await clearIndexFlags(cwd, env);
      await runGit(cwd, ["add", "-A"], env);
      const tree = (await runGit(cwd, ["write-tree"], env)).trim();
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
    for (const [relativePath, treeId] of input.files) {
      const rel = relativePath.replace(/^\.?\//, "");
      const absolute = path.resolve(cwd, rel);
      if (absolute !== root && !absolute.startsWith(root + path.sep)) continue;
      if (!treeId) {
        try {
          rmSync(absolute, { recursive: true, force: true });
        } catch {
          // best effort
        }
        continue;
      }
      try {
        await runGit(cwd, [
          "restore",
          "--source",
          treeId,
          "--worktree",
          "--",
          rel,
        ]);
      } catch {
        const tmpIndex = path.join(
          tmpdir(),
          `atom-restore-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        );
        const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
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
            await runGit(cwd, ["checkout", treeId, "--", rel]);
          } catch {
            try {
              rmSync(absolute, { recursive: true, force: true });
            } catch {
              // best effort
            }
          }
        }
      }
    }
  }

  async restoreToTree(targetTreeId: string): Promise<void> {
    const current = await this.capture();
    if (!current || current === targetTreeId) return;
    const changed = splitNul(
      await runGit(this.workspace, [
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        targetTreeId,
        current,
      ]),
    );
    if (changed.length === 0) return;
    const targetFiles = new Set(
      splitNul(
        await runGit(this.workspace, [
          "ls-tree",
          "-r",
          "-z",
          "--name-only",
          targetTreeId,
        ]),
      ),
    );
    const files = new Map<string, string | undefined>();
    for (const relativePath of changed) {
      files.set(
        relativePath,
        targetFiles.has(relativePath) ? targetTreeId : undefined,
      );
    }
    for (const [relativePath, treeId] of files) {
      if (!treeId) {
        rmSync(path.resolve(this.workspace, relativePath), {
          recursive: true,
          force: true,
        });
        continue;
      }
      await runGit(this.workspace, [
        "restore",
        "--source",
        treeId,
        "--worktree",
        "--",
        relativePath,
      ]);
    }
  }

  async diff(input: DiffInput): Promise<SnapshotDiff[]> {
    const args = ["diff", "--no-color"];
    if (input.binary) args.push("--binary");
    args.push(input.from, input.to);
    if (input.paths && input.paths.length > 0) args.push("--", ...input.paths);
    const output = await tryGit(this.workspace, args);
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
    return runGit(this.workspace, args);
  }

  async files(input: FilesInput): Promise<string[]> {
    return splitNul(
      await tryGit(this.workspace, [
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        input.from,
        input.to,
      ]),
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
