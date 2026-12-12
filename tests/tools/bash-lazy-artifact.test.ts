// Ticket 05: the bash truncation artifact file exists only when output
// actually truncates. TMPDIR is redirected before importing the compiled
// modules (the output dir is resolved from os.tmpdir() at module load) so
// artifact creation is observable in a private directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const realTmp = tmpdir();
const privateTmp = mkdtempSync(join(realTmp, "bash-lazy-"));
process.env.TMPDIR = privateTmp;
const { bashTool } = await import("../../dist/tools/index.js");
const { BackgroundTaskManager } =
  await import("../../dist/runtime/background-tasks.js");
import type { ToolContext } from "../../dist/tools/types.js";

const artifactDir = join(privateTmp, "atom-lite-task-output");

function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspace: privateTmp,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function artifactFiles(): string[] {
  if (!existsSync(artifactDir)) return [];
  return readdirSync(artifactDir);
}

test("small output creates no artifact file at any point", async () => {
  let sawArtifact = false;
  const poller = setInterval(() => {
    if (artifactFiles().length > 0) sawArtifact = true;
  }, 5);
  try {
    const r = await bashTool.execute(
      {
        id: "1",
        name: "bash",
        arguments: {
          command:
            "node -e \"process.stdout.write('hello-lazy'); setTimeout(()=>{},400)\"",
        },
      },
      ctx({ maxToolOutputBytes: 1000 }),
    );
    assert.match(r.content, /stdout:\nhello-lazy/);
    assert.doesNotMatch(r.content, /OUTPUT_TRUNCATED|outputPath:/);
  } finally {
    clearInterval(poller);
  }
  assert.equal(sawArtifact, false);
  assert.deepEqual(artifactFiles(), []);
});

test("truncated output still yields a complete readable artifact", async () => {
  const body = "a".repeat(5000);
  const tail = "TAILMARKER";
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: {
        command: `node -e "process.stdout.write('${body}${tail}')"`,
      },
    },
    ctx({ maxToolOutputBytes: 1024 }),
  );
  const path = r.content.match(/outputPath: (\S+)/)?.[1];
  assert.ok(path, r.content);
  try {
    assert.match(r.content, /OUTPUT_TRUNCATED/);
    assert.ok(path.startsWith(artifactDir), path);
    assert.equal(readFileSync(path, "utf8"), body + tail);
  } finally {
    unlinkSync(path);
  }
});

test("timeout adoption still works when no artifact was created", async () => {
  if (process.platform === "win32") return;
  const mgr = new BackgroundTaskManager();
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: {
        command:
          "node -e \"process.stdout.write('early-out'); setTimeout(()=>{},600)\"",
        timeout_ms: 200,
      },
    },
    ctx({
      backgroundTasks: mgr,
      maxBashTimeMs: 5000,
      maxToolOutputBytes: 1024,
    }),
  );
  const parsed = JSON.parse(r.content);
  assert.equal(parsed.status, "running");
  assert.equal(parsed.timed_out, true);
  const done = await mgr.wait(parsed.task_id, 5000);
  assert.equal(done?.status, "completed");
  assert.ok(done?.output.includes("early-out"), done?.output);
});
