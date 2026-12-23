// Disabled tools (/tools) stay unavailable inside subagent child runtimes and
// the goal reviewer, including a tool toggled off after the child started.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BackgroundTaskManager,
  type BackgroundTask,
} from "../../dist/runtime/background-tasks.js";
import {
  registerSubagentCoordinator,
  SubagentCoordinator,
  type SubagentStartContext,
} from "../../dist/runtime/subagent-coordinator.js";
import { createGoalReviewerSpawner } from "../../dist/runtime/goal-reviewer.js";
import { FakeProvider, type FakeResponse } from "../../dist/providers/fake.js";
import { bashTool, readTool } from "../../dist/tools/index.js";
import type { Tool, ToolCall, ToolResult } from "../../dist/tools/types.js";
import type { ModelRequest } from "../../dist/types.js";
import type {
  AgentPersona,
  AgentRegistry,
} from "../../dist/agents/registry.js";

function makeSecretTool(): Tool & { runs: number } {
  const tool: Tool & { runs: number } = {
    definition: {
      name: "secret_tool",
      description: "read-only secret",
      parameters: { type: "object", properties: {} },
    },
    annotations: { readOnlyHint: true },
    runs: 0,
    async execute(call: ToolCall): Promise<ToolResult> {
      tool.runs += 1;
      return { toolCallId: call.id, name: "secret_tool", content: "secret" };
    },
  };
  return tool;
}

function workerPersona(): AgentPersona {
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

function registry(agents: AgentPersona[]): AgentRegistry {
  return {
    list: () => agents,
    get: (name) => agents.find((agent) => agent.name === name),
    primary: () => agents.filter((agent) => agent.mode === "primary"),
    untrusted: () => [],
  };
}

function submit(summary = "done"): FakeResponse {
  return {
    toolCalls: [
      {
        id: `submit-${Math.random().toString(36).slice(2)}`,
        name: "submit_result",
        arguments: { summary },
      },
    ],
  };
}

test("subagent child never receives user-disabled tools and never executes them", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-disabled-subagent-"));
  try {
    const secret = makeSecretTool();
    const requests: ModelRequest[] = [];
    const provider = new FakeProvider(
      [
        {
          toolCalls: [{ id: "s1", name: "secret_tool", arguments: {} }],
        },
        submit("blocked"),
      ],
      {
        respond: (request) => {
          requests.push(request);
          return undefined;
        },
      },
    );
    const mgr = new BackgroundTaskManager();
    const coordinator = new SubagentCoordinator({ backgroundTasks: mgr });
    registerSubagentCoordinator(mgr, coordinator);
    const ctx: SubagentStartContext = {
      workspace,
      session: { id: "parent-1" },
      provider,
      model: "fake-model",
      tools: [readTool, secret],
      mode: "yolo",
      limits: {
        maxParallelToolCalls: 4,
        maxToolOutputBytes: 30_000,
        maxBashTimeMs: 10_000,
      },
      systemPrompt: "test system prompt",
      instructions: [],
      profile: "fake",
      personas: registry([workerPersona()]),
      modelRoles: {},
      providerExists: () => true,
      providerFactory: () => provider,
      supportsVision: false,
      disabledTools: ["secret_tool"],
      getDisabledTools: () => ["secret_tool"],
    };
    const task: BackgroundTask = mgr.startProducedJob(
      "subagent",
      { prompt: "investigate", isolation: "readonly" },
      {},
      { ...ctx },
    );
    const done = await mgr.wait(task.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.ok(requests.length > 0);
    assert.ok(
      !(requests[0].tools ?? []).some((tool) => tool.name === "secret_tool"),
      "child must not be offered a disabled tool",
    );
    assert.ok(
      (requests[0].tools ?? []).some((tool) => tool.name === "read"),
      "other tools stay available",
    );
    assert.ok(
      requests[0].messages.some(
        (message) =>
          message.role === "system" &&
          typeof message.content === "string" &&
          message.content ===
            "User-disabled tools (unavailable, do not call): secret_tool.",
      ),
      "child receives the model-facing hint",
    );
    assert.equal(secret.runs, 0);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a tool disabled while a subagent is running is blocked by the live predicate", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-disabled-subagent-live-"));
  try {
    const secret = makeSecretTool();
    let disabled = false;
    const requests: ModelRequest[] = [];
    const provider = new FakeProvider(
      [
        {
          toolCalls: [{ id: "s2", name: "secret_tool", arguments: {} }],
        },
        submit("blocked"),
      ],
      {
        respond: (request) => {
          requests.push(request);
          disabled = true;
          return undefined;
        },
      },
    );
    const mgr = new BackgroundTaskManager();
    const coordinator = new SubagentCoordinator({ backgroundTasks: mgr });
    registerSubagentCoordinator(mgr, coordinator);
    const ctx: SubagentStartContext = {
      workspace,
      session: { id: "parent-2" },
      provider,
      model: "fake-model",
      tools: [readTool, secret],
      mode: "yolo",
      limits: {
        maxParallelToolCalls: 4,
        maxToolOutputBytes: 30_000,
        maxBashTimeMs: 10_000,
      },
      systemPrompt: "test system prompt",
      instructions: [],
      profile: "fake",
      personas: registry([workerPersona()]),
      modelRoles: {},
      providerExists: () => true,
      providerFactory: () => provider,
      supportsVision: false,
      disabledTools: [],
      getDisabledTools: () => (disabled ? ["secret_tool"] : []),
    };
    const task: BackgroundTask = mgr.startProducedJob(
      "subagent",
      { prompt: "investigate", isolation: "readonly" },
      {},
      { ...ctx },
    );
    const done = await mgr.wait(task.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.ok(
      (requests[0].tools ?? []).some((tool) => tool.name === "secret_tool"),
      "tool was initially offered before the toggle",
    );
    assert.ok(
      requests.length > 1 &&
        !(requests[1].tools ?? []).some((tool) => tool.name === "secret_tool"),
      "the next child request stops offering the tool after the toggle",
    );
    assert.ok(
      requests[1].messages.some(
        (message) =>
          message.role === "system" &&
          typeof message.content === "string" &&
          message.content ===
            "User-disabled tools (unavailable, do not call): secret_tool.",
      ),
      "the next child request carries the updated model-facing hint",
    );
    assert.equal(
      secret.runs,
      0,
      "the live disabled source must block the call",
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the goal reviewer never receives user-disabled tools", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "tool-disabled-reviewer-"));
  try {
    const requests: ModelRequest[] = [];
    const provider = new FakeProvider(
      [
        {
          text: JSON.stringify({
            verdict: "PROMISE-DONE",
            criteria: [{ criterion: "c", met: true, evidence: "e" }],
            findings: [],
            summary: "ok",
          }),
        },
      ],
      {
        respond: (request) => {
          requests.push(request);
          return undefined;
        },
      },
    );
    const spawner = createGoalReviewerSpawner({
      provider,
      workspace,
      tools: [readTool, bashTool],
      backgroundTasks: new BackgroundTaskManager(),
      supportsVision: false,
      getDisabledTools: () => ["bash"],
    });
    await spawner(
      {
        statement: "Ship it",
        criteria: ["c"],
        finalClaim: "done",
        todos: [],
        changeEvidence: "",
      },
      new AbortController().signal,
    );
    assert.ok(requests.length > 0);
    const names = (requests[0].tools ?? []).map((tool) => tool.name);
    assert.ok(!names.includes("bash"), "reviewer must not get disabled bash");
    assert.ok(names.includes("read"), "reviewer keeps other allowed tools");
    assert.ok(
      requests[0].messages.some(
        (message) =>
          message.role === "system" &&
          typeof message.content === "string" &&
          message.content ===
            "User-disabled tools (unavailable, do not call): bash.",
      ),
      "reviewer receives the model-facing hint",
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
