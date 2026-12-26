import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";
import { registerLazySubagents } from "../../dist/runtime/lazy-subagents.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { readTool } from "../../dist/tools/index.js";
import type { SubagentStartContext } from "../../dist/runtime/subagent-coordinator.js";
import type {
  AgentPersona,
  AgentRegistry,
} from "../../dist/agents/registry.js";

function persona(): AgentPersona {
  return {
    name: "worker",
    description: "test worker",
    mode: "subagent",
    permissions: { read: { "*": "allow" } },
    body: "worker body",
    source: "bundled",
    path: "",
  };
}

test("registerLazySubagents registers a working producer and reconciles lazily", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "lazy-subagents-"));
  const mgr = new BackgroundTaskManager({
    maxConcurrent: 4,
    jobTimeoutMs: 30_000,
  });
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "submit-1",
          name: "submit_result",
          arguments: { summary: "done" },
        },
      ],
    },
  ]);
  const agents = [persona()];
  const personas: AgentRegistry = {
    list: () => agents,
    get: (name) => agents.find((agent) => agent.name === name),
    primary: () => [],
    untrusted: () => [],
  };
  const lazy = registerLazySubagents(mgr, { backgroundTasks: mgr });
  try {
    assert.equal(mgr.hasProducer("subagent"), true);
    assert.deepEqual(await lazy.reconcileWorktrees(workspace), []);
    const ctx: SubagentStartContext = {
      workspace,
      session: { id: "parent" },
      provider,
      model: "fake-model",
      tools: [readTool],
      mode: "yolo",
      limits: {
        maxParallelToolCalls: 2,
        maxToolOutputBytes: 30_000,
        maxBashTimeMs: 10_000,
      },
      systemPrompt: "test",
      instructions: [],
      profile: "fake",
      personas,
      modelRoles: {},
      providerExists: () => true,
      providerFactory: () => provider,
      supportsVision: false,
      isolation: "shared",
    };
    const job = mgr.startProducedJob(
      "subagent",
      { prompt: "look around" },
      {},
      { ...ctx },
    );
    const done = await mgr.wait(job.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.equal(done?.envelope?.isolation, "shared");
    assert.equal(done?.envelope?.summary, "done");
  } finally {
    mgr.cancelAll();
    rmSync(workspace, { recursive: true, force: true });
  }
});
