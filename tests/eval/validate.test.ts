// Contract: reference solutions must satisfy graders/checks; vacuous fixtures fail.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FakeProvider } from "../../dist/providers/fake.js";
import { runEval } from "../../dist/eval/runner.js";
import { validateTasks } from "../../dist/eval/validate.js";

function taskDir(
  tasksDir: string,
  manifest: unknown,
  files: Record<string, string>,
  solution?: Record<string, string>,
): void {
  const dir = join(tasksDir, "sample");
  mkdirSync(join(dir, "workspace"), { recursive: true });
  writeFileSync(join(dir, "prompt.txt"), "do it\n");
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, "workspace", rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
  }
  if (manifest !== null) {
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  }
  if (solution) {
    mkdirSync(join(dir, "solution"), { recursive: true });
    for (const [rel, content] of Object.entries(solution)) {
      const p = join(dir, "solution", rel);
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, content);
    }
  }
}

const exitCheck = `process.exit(require("node:fs").existsSync("out.txt") ? 0 : 1);\n`;

test("validation passes task whose reference solution satisfies its check", async () => {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  try {
    taskDir(
      tasksDir,
      { suite: "regression", referenceSolution: "solution" },
      { "seed.txt": "s" },
      { "out.txt": "done" },
    );
    writeFileSync(join(tasksDir, "sample", "check.cjs"), exitCheck);
    const result = await validateTasks({ tasksDir });
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.checked, ["sample"]);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});

test("validation fails when reference solution does not satisfy check", async () => {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  try {
    taskDir(
      tasksDir,
      { suite: "regression", referenceSolution: "solution" },
      { "seed.txt": "s" },
      { "other.txt": "nope" },
    );
    writeFileSync(join(tasksDir, "sample", "check.cjs"), exitCheck);
    const result = await validateTasks({ tasksDir });
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].task, "sample");
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});

test("validation fails when fixture already passes its check", async () => {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  try {
    taskDir(
      tasksDir,
      { suite: "regression", referenceSolution: "solution" },
      { "out.txt": "done" },
      { "out.txt": "done" },
    );
    writeFileSync(join(tasksDir, "sample", "check.cjs"), exitCheck);
    const result = await validateTasks({ tasksDir });
    assert.match(result.failures[0]?.reason ?? "", /already passes/);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});

test("validation fails when referenceSolution is missing", async () => {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  try {
    taskDir(tasksDir, { suite: "regression" }, { "seed.txt": "s" });
    writeFileSync(join(tasksDir, "sample", "check.cjs"), exitCheck);
    const result = await validateTasks({ tasksDir });
    assert.match(result.failures[0]?.reason ?? "", /referenceSolution/);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});

test("validation passes grader task via reference overlay", async () => {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  try {
    taskDir(
      tasksDir,
      {
        suite: "regression",
        referenceSolution: "solution",
        graders: [{ name: "made", type: "fileExists", path: "out.txt" }],
      },
      { "seed.txt": "s" },
      { "out.txt": "done" },
    );
    const result = await validateTasks({ tasksDir });
    assert.deepEqual(result.failures, []);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});

test("initGit trial starts with a commit the agent can build on", async () => {
  const tasksDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  try {
    taskDir(
      tasksDir,
      { suite: "regression", initGit: true, referenceSolution: "solution" },
      { "README.md": "# Project\n" },
      { "README.md": "# Project\nupdated\n" },
    );
    writeFileSync(
      join(tasksDir, "sample", "check.cjs"),
      `const { execSync } = require("node:child_process");\nconst n = execSync("git log --oneline", { encoding: "utf8" }).trim().split("\\n").length;\nprocess.exit(n >= 2 ? 0 : 1);\n`,
    );
    const validated = await validateTasks({ tasksDir });
    assert.deepEqual(validated.failures, []);

    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "e1",
            name: "edit",
            arguments: {
              path: "README.md",
              old_string: "# Project\n",
              new_string: "# Project\nupdated\n",
            },
          },
        ],
        usage: { input: 5, output: 1, total: 6 },
      },
      {
        toolCalls: [
          {
            id: "b1",
            name: "bash",
            arguments: {
              command:
                "git -c user.name=eval -c user.email=eval@localhost commit -qam update",
            },
          },
        ],
        usage: { input: 5, output: 1, total: 6 },
      },
      { text: "done", usage: { input: 5, output: 1, total: 6 } },
    ]);
    const report = await runEval({ provider, tasksDir, taskFilter: "sample" });
    assert.equal(report.summary.passed, 1);
  } finally {
    rmSync(tasksDir, { recursive: true, force: true });
  }
});

test("text-only task validates on declaration; tool-only task does not", async () => {
  const textDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  try {
    taskDir(
      textDir,
      {
        suite: "capability",
        referenceSolution: "solution",
        graders: [
          { name: "answers", type: "finalTextContains", contains: "Paris" },
        ],
      },
      { "seed.txt": "s" },
      { "seed.txt": "s" },
    );
    const ok = await validateTasks({ tasksDir: textDir });
    assert.deepEqual(ok.failures, []);
  } finally {
    rmSync(textDir, { recursive: true, force: true });
  }
  const toolDir = mkdtempSync(join(tmpdir(), "evaltasks-"));
  try {
    taskDir(
      toolDir,
      {
        suite: "capability",
        referenceSolution: "solution",
        graders: [{ name: "no-read", type: "toolNotUsed", tool: "read" }],
      },
      { "seed.txt": "s" },
      { "seed.txt": "s" },
    );
    const bad = await validateTasks({ tasksDir: toolDir });
    assert.match(bad.failures[0]?.reason ?? "", /no validatable graders/);
  } finally {
    rmSync(toolDir, { recursive: true, force: true });
  }
});
