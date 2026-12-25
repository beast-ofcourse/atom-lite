// Flow: pristine fixtures fail migrated graders; the whole corpus validates.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runGraders } from "../../dist/eval/graders.js";
import { loadManifest } from "../../dist/eval/tasks.js";
import { validateTasks } from "../../dist/eval/validate.js";

const tasksDir = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../evals/tasks",
);

const LEGACY = [
  "add-function",
  "create-file",
  "create-test",
  "edit-file",
  "fix-infinite-loop",
  "fix-null-check",
  "fix-off-by-one",
  "fix-syntax-error",
  "fix-typo-import",
  "git-commit",
  "multi-file-rename",
  "rename-function",
];

test("pristine fixtures fail migrated graders for every legacy task", async () => {
  for (const name of LEGACY) {
    const taskDir = join(tasksDir, name);
    const manifest = loadManifest(taskDir);
    assert.ok(manifest.graders.length > 0, `${name} declares graders`);
    const tmp = mkdtempSync(join(tmpdir(), "eval-pristine-"));
    try {
      // An empty workspace is not tracked by git, so a fresh checkout has no
      // directory to copy; that is the same pristine state as an empty one.
      const workspaceDir = join(taskDir, "workspace");
      if (existsSync(workspaceDir)) {
        cpSync(workspaceDir, tmp, {
          recursive: true,
          filter: (src: string) => basename(src) !== ".git",
        });
      }
      const results = await runGraders(manifest.graders, {
        workspace: tmp,
        toolNames: [],
        toolCallCount: 0,
        turns: 0,
        finalText: "",
      });
      assert.ok(
        results.some((r) => !r.pass),
        `${name} pristine fixture must fail at least one grader`,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("whole corpus validates through reference solutions", async () => {
  const result = await validateTasks({ tasksDir });
  assert.deepEqual(result.failures, []);
  assert.equal(result.checked.length, 51);
});
