import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadManifest } from "../../dist/eval/tasks.js";
import { runEval } from "../../dist/eval/runner.js";
import { parseBaseline, baselineForSuite } from "../../dist/eval/baseline.js";
import { FakeProvider } from "../../dist/providers/fake.js";

function writeTask(
  tasksDir: string,
  name: string,
  manifest: Record<string, unknown>,
): void {
  const dir = join(tasksDir, name);
  mkdirSync(join(dir, "workspace"), { recursive: true });
  writeFileSync(join(dir, "prompt.txt"), "Run the task.\n");
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
}

test("manifest runtime.subagents parses and validates values", () => {
  const root = mkdtempSync(join(tmpdir(), "eval-subagent-manifest-"));
  try {
    writeTask(root, "ok", {
      suite: "subagent",
      runtime: {
        subagents: { maxConcurrent: 3, timeoutMs: 1200, isolation: "shared" },
      },
      graders: [{ type: "finalTextContains", contains: "x" }],
    });
    const manifest = loadManifest(join(root, "ok"));
    assert.equal(manifest.suite, "subagent");
    assert.deepEqual(manifest.runtime?.subagents, {
      maxConcurrent: 3,
      timeoutMs: 1200,
      isolation: "shared",
    });

    writeTask(root, "extras", {
      suite: "subagent",
      runtime: {
        subagents: {
          modelRoles: { alias: { provider: "fake", model: "alias-model" } },
          persona: {
            name: "restricted-worker",
            body: "You are WORKER.",
            permissions: { bash: { "echo *": "deny" } },
          },
        },
      },
      graders: [{ type: "finalTextContains", contains: "x" }],
    });
    const extras = loadManifest(join(root, "extras"));
    assert.deepEqual(extras.runtime?.subagents?.modelRoles, {
      alias: { provider: "fake", model: "alias-model" },
    });
    assert.equal(extras.runtime?.subagents?.persona?.name, "restricted-worker");
    assert.deepEqual(extras.runtime?.subagents?.persona?.permissions, {
      bash: { "echo *": "deny" },
    });
    assert.equal(extras.runtime?.subagents?.maxConcurrent, undefined);

    for (const [index, subagents] of [
      { maxConcurrent: 0 },
      { timeoutMs: -1 },
      { isolation: "live" },
      { maxConcurrent: 1.5 },
      { unknown: true },
    ].entries()) {
      writeTask(root, `bad-${index}`, {
        suite: "subagent",
        runtime: { subagents },
        graders: [{ type: "finalTextContains", contains: "x" }],
      });
      assert.throws(
        () => loadManifest(join(root, `bad-${index}`)),
        /invalid manifest: runtime subagents/,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("subagent suite runs only subagent tasks and applies its manifest config", async () => {
  const root = mkdtempSync(join(tmpdir(), "eval-subagent-suite-"));
  const tasksDir = join(root, "tasks");
  const outDir = join(root, "out");
  try {
    writeTask(tasksDir, "subagent-cap", {
      suite: "subagent",
      runtime: { subagents: { maxConcurrent: 1, isolation: "readonly" } },
      graders: [
        {
          name: "rejected",
          type: "fileContains",
          path: "result.txt",
          contains: "rejected",
        },
      ],
    });
    writeTask(tasksDir, "regression-task", {
      suite: "regression",
      graders: [{ type: "finalTextContains", contains: "x" }],
    });

    let parentCalls = 0;
    let wrote = false;
    const provider = new FakeProvider([], {
      respond: (request) => {
        const system = request.messages
          .filter((m) => m.role === "system")
          .map((m) => JSON.stringify(m.content ?? ""))
          .join("\n");
        if (system.includes("You are WORKER")) {
          return {
            toolCalls: [
              {
                id: `submit-${Math.random()}`,
                name: "submit_result",
                arguments: { summary: "ok" },
              },
            ],
          };
        }
        parentCalls++;
        if (parentCalls === 1) {
          return {
            toolCalls: [
              {
                id: "start-1",
                name: "task",
                arguments: {
                  action: "start",
                  kind: "subagent",
                  params: { prompt: "child one" },
                },
              },
              {
                id: "start-2",
                name: "task",
                arguments: {
                  action: "start",
                  kind: "subagent",
                  params: { prompt: "child two" },
                },
              },
            ],
          };
        }
        if (!wrote) {
          wrote = true;
          const results = request.messages
            .filter((m) => m.role === "tool")
            .map((m) => String(m.content ?? ""));
          const rejected = results.some((content) =>
            content.includes("too many background tasks"),
          );
          return {
            toolCalls: [
              {
                id: "write-result",
                name: "write",
                arguments: {
                  path: "result.txt",
                  content: rejected ? "rejected\n" : "not-rejected\n",
                },
              },
            ],
          };
        }
        return { text: "done" };
      },
    });

    const report = await runEval({
      provider,
      tasksDir,
      outDir,
      suite: "subagent",
    });
    assert.deepEqual(
      report.tasks.map((t) => t.name),
      ["subagent-cap"],
    );
    assert.equal(report.tasks[0].pass, true, report.tasks[0].checkOutput);
    assert.equal(report.suite, "subagent");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("baseline parses and selects a subagent suite snapshot", () => {
  const data = parseBaseline({
    suites: {
      regression: {
        summary: { passRate: 1 },
        tasks: [{ name: "reg", pass: true, suite: "regression" }],
      },
      subagent: {
        summary: { passRate: 0.5 },
        tasks: [
          { name: "sub-a", pass: true, suite: "subagent" },
          { name: "sub-b", pass: false, suite: "subagent" },
        ],
      },
    },
  });
  assert.deepEqual(Object.keys(data.suites).sort(), ["regression", "subagent"]);
  const snapshot = baselineForSuite(data, "subagent");
  assert.equal(snapshot?.tasks.length, 2);
  assert.equal(snapshot?.summary.passRate, 0.5);
  assert.deepEqual(
    snapshot?.tasks.map((t) => t.name),
    ["sub-a", "sub-b"],
  );
});

test("whole-corpus baseline writes every suite including subagent", async () => {
  const { readFileSync } = await import("node:fs");
  const { writeBaselineSnapshot } =
    await import("../../dist/eval/artifacts.js");
  const root = mkdtempSync(join(tmpdir(), "eval-baseline-all-"));
  try {
    const baselinePath = join(root, "baseline.json");
    const makeTask = (
      name: string,
      suite: "regression" | "capability" | "subagent",
    ) => ({
      name,
      suite,
      pass: true,
      score: 1,
      graders: [],
      turns: 1,
      inputTokens: 1,
      outputTokens: 1,
      wallMs: 1,
    });
    const report = {
      runId: "run-1",
      suite: "all" as const,
      provider: "subq",
      model: "subq-savant-1.4",
      startedAt: "",
      finishedAt: "",
      gitCommit: "abc",
      gitDirty: false,
      version: "1.1.2",
      promptHash: "hash",
      trials: 3,
      tasks: [
        makeTask("reg-1", "regression"),
        makeTask("cap-1", "capability"),
        makeTask("sub-1", "subagent"),
      ],
      metrics: {} as any,
      summary: {
        total: 3,
        passed: 3,
        failed: 0,
        passRate: 1,
        totalTurns: 3,
        totalInputTokens: 3,
        totalOutputTokens: 3,
        wallMs: 3,
      },
    };
    writeBaselineSnapshot({
      baselinePath,
      baselineData: { suites: {} },
      report: report as any,
    });
    const written = JSON.parse(readFileSync(baselinePath, "utf8"));
    assert.deepEqual(Object.keys(written.suites).sort(), [
      "capability",
      "regression",
      "subagent",
    ]);
    assert.equal(written.suites.subagent.tasks[0].name, "sub-1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
