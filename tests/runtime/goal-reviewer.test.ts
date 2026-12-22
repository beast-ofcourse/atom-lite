import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveToolPermission } from "../../dist/agents/permissions.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";
import {
  buildGoalReviewPrompt,
  createGoalReviewerSpawner,
  filterReviewerTools,
  forcedReviewerPersona,
  reviewerBashAllowed,
  REVIEWER_FORCED_PERMISSIONS,
} from "../../dist/runtime/goal-reviewer.js";
import {
  bashTool,
  globTool,
  grepTool,
  readTool,
  webfetchTool,
  websearchTool,
} from "../../dist/tools/index.js";

function fakeTool(name: string) {
  return { definition: { name } } as any;
}

function packet(overrides: Record<string, unknown> = {}) {
  return {
    statement: "Create a.txt containing hello",
    criteria: ["a.txt contains hello", "a.txt exists"],
    constraints: "Do not modify other files",
    finalClaim: "I created a.txt with hello in it.",
    todos: [
      {
        id: "1",
        content: "Create a.txt",
        status: "completed" as const,
        verification: "wrote hello",
      },
    ],
    changeEvidence: "a.txt | 1 +",
    ...overrides,
  } as any;
}

test("filterReviewerTools keeps only read-only reviewer tools", () => {
  const tools = [
    "read",
    "grep",
    "glob",
    "websearch",
    "webfetch",
    "bash",
    "write",
    "edit",
    "todo",
    "goal",
    "task",
    "execute",
    "question",
    "lsp_diagnostics",
    "lsp_definition",
  ].map(fakeTool);

  const kept = filterReviewerTools(tools).map((t) => t.definition.name);
  assert.deepEqual(kept, [
    "read",
    "grep",
    "glob",
    "websearch",
    "webfetch",
    "bash",
  ]);
});

test("REVIEWER_FORCED_PERMISSIONS allows only read-only git bash", () => {
  const decide = (command: string) =>
    resolveToolPermission(REVIEWER_FORCED_PERMISSIONS, "bash", command)
      ?.decision;

  assert.equal(decide("rm -rf /"), "deny");
  assert.equal(decide("git status --porcelain"), "allow");
  assert.equal(decide("git --no-pager diff HEAD"), "allow");
  assert.equal(decide("git log --oneline -3"), "allow");
  assert.equal(decide("git push"), "deny");
});

test("buildGoalReviewPrompt contains packet sections and verdict contract", () => {
  const prompt = buildGoalReviewPrompt(packet());

  assert.match(prompt, /Create a\.txt containing hello/);
  assert.match(prompt, /a\.txt contains hello/);
  assert.match(prompt, /a\.txt exists/);
  assert.match(prompt, /Do not modify other files/);
  assert.match(prompt, /UNTRUSTED/);
  assert.match(prompt, /PROMISE-DONE/);
  assert.match(prompt, /"verdict"/);
  assert.match(prompt, /Create a\.txt/);
  assert.match(prompt, /completed/);
  assert.match(prompt, /wrote hello/);
  assert.match(prompt, /a\.txt \| 1 \+/);
});

test("buildGoalReviewPrompt notes absent criteria", () => {
  const prompt = buildGoalReviewPrompt(packet({ criteria: [] }));
  assert.match(prompt, /\(none declared\)/);
});

test("spawner runs a scripted reviewer turn and leaves workspace unchanged", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "goal-reviewer-"));
  try {
    writeFileSync(join(workspace, "a.txt"), "hello");

    const verdict = JSON.stringify({
      verdict: "PROMISE-DONE",
      criteria: [
        {
          criterion: "a.txt contains hello",
          met: true,
          evidence: "a.txt:1 hello",
        },
      ],
      findings: [],
      summary: "a.txt contains hello",
    });
    const provider = new FakeProvider([{ text: verdict }]);
    const spawner = createGoalReviewerSpawner({
      provider,
      workspace,
      tools: [
        readTool,
        grepTool,
        globTool,
        bashTool,
        webfetchTool,
        websearchTool,
      ],
      backgroundTasks: new BackgroundTaskManager(),
    });

    const output = await spawner(
      packet({
        criteria: ["a.txt contains hello"],
        constraints: undefined,
      }),
      new AbortController().signal,
    );

    assert.match(output, /PROMISE-DONE/);
    assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "hello");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("spawner passes shell config to the reviewer runtime", async () => {
  if (process.platform === "win32") return;
  const workspace = mkdtempSync(join(tmpdir(), "goal-reviewer-shell-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    const marker = join(workspace, "marker.txt");
    const shell = join(workspace, "myshell");
    writeFileSync(
      shell,
      `#!/bin/sh\necho custom >> ${JSON.stringify(marker)}\nexec /bin/sh "$@"\n`,
    );
    chmodSync(shell, 0o755);
    const provider = new FakeProvider([
      {
        toolCalls: [
          { id: "b1", name: "bash", arguments: { command: "git status" } },
        ],
      },
      {
        text: JSON.stringify({
          verdict: "PROMISE-DONE",
          criteria: [],
          findings: [],
          summary: "ok",
        }),
      },
    ]);
    const spawner = createGoalReviewerSpawner({
      provider,
      workspace,
      tools: [bashTool],
      backgroundTasks: new BackgroundTaskManager(),
      shell: { shellPath: shell },
    });
    const output = await spawner(packet(), new AbortController().signal);
    assert.match(output, /PROMISE-DONE/);
    assert.match(readFileSync(marker, "utf8"), /custom/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("spawner cancellation aborts the reviewer run", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "goal-reviewer-"));
  try {
    writeFileSync(join(workspace, "a.txt"), "hello");

    // FakeProvider streaming stalls until its signal aborts.
    const provider = new FakeProvider([{ text: "never" }], {
      stream: true,
      stallMs: 60_000,
    });
    const spawner = createGoalReviewerSpawner({
      provider,
      workspace,
      tools: [readTool, grepTool, globTool, bashTool],
      backgroundTasks: new BackgroundTaskManager(),
    });

    const controller = new AbortController();
    const pending = spawner(packet(), controller.signal);
    setTimeout(() => controller.abort(), 50);

    await assert.rejects(pending, /USER_CANCELLED|AbortError|aborted/i);
    assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "hello");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("reviewerBashAllowed permits only single read-only git commands", () => {
  for (const ok of [
    "git status",
    "git status --porcelain",
    "git --no-pager diff HEAD",
    "git diff --stat HEAD",
    "git log --oneline -5",
  ]) {
    assert.equal(reviewerBashAllowed(ok), true, ok);
  }
  for (const bad of [
    "git status && rm -rf .",
    "git status; rm -rf .",
    "git diff --output=/tmp/x",
    "git --pager=evil log",
    "git -c core.pager=evil status",
    "git log $(rm -rf .)",
    "rm -rf .",
    "",
  ]) {
    assert.equal(reviewerBashAllowed(bad), false, bad);
  }
  assert.equal(reviewerBashAllowed(undefined), false);
});

test("forcedReviewerPersona never leaves bash unrestricted", () => {
  const fallback = forcedReviewerPersona(undefined);
  assert.equal(fallback.permissions, REVIEWER_FORCED_PERMISSIONS);
  const denied = resolveToolPermission(
    fallback.permissions,
    "bash",
    "rm -rf /",
  );
  assert.equal(denied?.decision, "deny");
});

test("a compound git command is blocked inside the reviewer run", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "goal-reviewer-"));
  try {
    writeFileSync(join(workspace, "a.txt"), "hello");
    const provider = new FakeProvider([
      {
        toolCalls: [
          {
            id: "b1",
            name: "bash",
            arguments: { command: "git status && rm a.txt", cwd: workspace },
          },
        ],
      },
      {
        text: JSON.stringify({
          verdict: "INCONCLUSIVE",
          criteria: [],
          findings: [],
          summary: "blocked",
        }),
      },
    ]);
    const spawner = createGoalReviewerSpawner({
      provider,
      workspace,
      tools: [
        readTool,
        grepTool,
        globTool,
        bashTool,
        webfetchTool,
        websearchTool,
      ],
      backgroundTasks: new BackgroundTaskManager(),
    });
    const output = await spawner(packet(), new AbortController().signal);
    assert.match(output, /blocked/);
    assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "hello");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
