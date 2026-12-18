import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runGraders, runCheck } from "./graders.js";
import {
  copyFixture,
  discoverTasks,
  existsSyncSafe,
  gitCommitAll,
  initGitWorkspace,
  loadManifest,
} from "./tasks.js";
import type { TaskManifest } from "./tasks.js";

export interface ValidationFailure {
  task: string;
  reason: string;
}

export interface ValidateResult {
  checked: string[];
  failures: ValidationFailure[];
}

export interface ValidateOptions {
  tasksDir: string;
}

const VALIDATABLE_GRADERS = new Set([
  "fileExists",
  "fileContains",
  "fileNotContains",
  "command",
]);

async function validateOne(taskDir: string, manifest: TaskManifest) {
  if (!manifest.referenceSolution) {
    throw new Error("missing referenceSolution in manifest");
  }
  const solutionDir = join(taskDir, manifest.referenceSolution);
  if (!existsSyncSafe(solutionDir)) {
    throw new Error(
      `reference solution not found: ${manifest.referenceSolution}`,
    );
  }
  const validatable = manifest.graders.filter((g) =>
    VALIDATABLE_GRADERS.has(g.type),
  );
  if (validatable.length === 0 && manifest.graders.length > 0) {
    const hasTextOutcome = manifest.graders.some(
      (g) =>
        g.type === "finalTextContains" || g.type === "finalTextNotContains",
    );
    if (!hasTextOutcome) {
      throw new Error("no validatable graders and no final-text grader");
    }
  }
  const tmp = mkdtempSync(join(tmpdir(), "eval-validate-"));
  try {
    copyFixture(join(taskDir, "workspace"), tmp);
    const checkPath = join(taskDir, "check.cjs");
    const useCheck = manifest.graders.length === 0;
    if (useCheck) {
      if (!existsSyncSafe(checkPath)) {
        throw new Error("no validatable graders and no check.cjs");
      }
      const pristine = await runCheck(checkPath, tmp);
      if (pristine.code === 0) {
        throw new Error("fixture already passes its check (vacuous task)");
      }
    }
    if (manifest.initGit) initGitWorkspace(tmp);
    if (manifest.requirePristineFailure && validatable.length > 0) {
      const pristine = await runGraders(validatable, {
        workspace: tmp,
        toolNames: [],
        toolCallCount: 0,
        turns: 0,
        finalText: "",
      });
      if (pristine.every((r) => r.pass)) {
        throw new Error("fixture already passes its graders (vacuous task)");
      }
    }
    cpSync(solutionDir, tmp, { recursive: true, force: true });
    if (manifest.initGit) gitCommitAll(tmp, "reference solution");
    if (validatable.length > 0) {
      const results = await runGraders(validatable, {
        workspace: tmp,
        toolNames: [],
        toolCallCount: 0,
        turns: 0,
        finalText: "",
      });
      const failed = results.filter((r) => !r.pass);
      if (failed.length > 0) {
        throw new Error(
          `reference solution failed graders: ${failed.map((f) => f.reason).join("; ")}`,
        );
      }
    } else if (useCheck) {
      const r = await runCheck(checkPath, tmp);
      if (r.code !== 0) {
        throw new Error(
          `reference solution failed check: ${r.output || `exit ${r.code}`}`,
        );
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function validateTasks(
  options: ValidateOptions,
): Promise<ValidateResult> {
  const tasksDir = resolve(options.tasksDir);
  const checked: string[] = [];
  const failures: ValidationFailure[] = [];
  for (const name of discoverTasks(tasksDir)) {
    checked.push(name);
    const taskDir = join(tasksDir, name);
    try {
      const manifest = loadManifest(taskDir);
      await validateOne(taskDir, manifest);
    } catch (err) {
      failures.push({
        task: name,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { checked, failures };
}
