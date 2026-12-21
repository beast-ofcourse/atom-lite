import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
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

async function tryGit(cwd: string, args: string[]): Promise<string> {
  try {
    return await runGit(cwd, args);
  } catch (error: unknown) {
    const stdout = (error as { stdout?: unknown })?.stdout;
    return typeof stdout === "string" ? stdout : "";
  }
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
      await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
      try {
        rmSync(tmpIndex, { force: true });
      } catch {
        // tmp file may not exist yet
      }
      await runGit(cwd, ["read-tree", "--empty"], env);
      await runGit(cwd, ["add", "-A"], env);
      const tree = (await runGit(cwd, ["write-tree"], env)).trim();
      return tree || undefined;
    } catch {
      return undefined;
    } finally {
      try {
        rmSync(tmpIndex, { force: true });
      } catch {
        // tmp file may already be gone
      }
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

  async restoreToTree(targetTreeId: string): Promise<void> {
    const current = await this.capture();
    if (!current || current === targetTreeId) return;
    const changed = await this.files({
      from: targetTreeId,
      to: current,
      workspace: this.workspace,
    });
    if (changed.length === 0) return;
    const targetFiles = new Set(
      (
        await tryGit(this.workspace, [
          "ls-tree",
          "-r",
          "--name-only",
          targetTreeId,
        ])
      )
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    const files = new Map<string, string | undefined>();
    for (const relativePath of changed) {
      files.set(
        relativePath,
        targetFiles.has(relativePath) ? targetTreeId : undefined,
      );
    }
    await this.restore({ files, workspace: this.workspace });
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
    return (
      await tryGit(this.workspace, [
        "diff",
        "--name-only",
        input.from,
        input.to,
      ])
    )
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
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
