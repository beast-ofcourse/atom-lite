import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeProvider, type FakeResponse } from "../providers/fake.js";
import type { ProviderAdapter } from "../providers/types.js";
import type { ModelRequest } from "../types.js";
import { runEval } from "./runner.js";
import type { EvalReport } from "./types.js";

export interface SubagentSmokeResult {
  ok: boolean;
  failures: string[];
  report: EvalReport;
  reportOnDisk: EvalReport | undefined;
  taskNames: string[];
}

const USAGE = { input: 5, output: 1, total: 6 };

function systemText(request: ModelRequest): string {
  return request.messages
    .filter((m) => m.role === "system")
    .map((m) => JSON.stringify(m.content ?? ""))
    .join("\n");
}

function userText(request: ModelRequest): string {
  return request.messages
    .filter((m) => m.role === "user")
    .map((m) => JSON.stringify(m.content ?? ""))
    .join("\n");
}

function toolResults(request: ModelRequest): Map<string, string> {
  const out = new Map<string, string>();
  for (const message of request.messages) {
    if (message.role !== "tool") continue;
    out.set(
      String(message.toolCallId),
      typeof message.content === "string"
        ? message.content
        : JSON.stringify(message.content ?? ""),
    );
  }
  return out;
}

function taskIdOf(content: string | undefined): string | undefined {
  if (!content) return undefined;
  try {
    const parsed = JSON.parse(content);
    return typeof parsed.task_id === "string" ? parsed.task_id : undefined;
  } catch {
    return undefined;
  }
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createSmokeProvider(): ProviderAdapter {
  const state = {
    contractParentCalls: 0,
    timeoutParentCalls: 0,
  };
  const respond = (request: ModelRequest): FakeResponse | undefined => {
    const isChild = systemText(request).includes("You are WORKER");
    const users = userText(request);
    const results = toolResults(request);

    if (isChild) {
      if (users.includes("SLOW-CHILD-SMOKE")) {
        return { text: "late", usage: USAGE };
      }
      return {
        toolCalls: [
          {
            id: "smoke-submit",
            name: "submit_result",
            arguments: { summary: "child-done" },
          },
        ],
        usage: USAGE,
      };
    }

    if (users.includes("SMOKE_CONTRACT")) {
      state.contractParentCalls++;
      if (state.contractParentCalls === 1) {
        return {
          toolCalls: [
            {
              id: "contract-start-1",
              name: "task",
              arguments: {
                action: "start",
                kind: "subagent",
                title: "Invalid persona",
                params: { prompt: "CHILD-SMOKE", agent: "ghost" },
              },
            },
          ],
          usage: USAGE,
        };
      }
      if (state.contractParentCalls === 2) {
        const error = results.get("contract-start-1") ?? "";
        if (!error.includes("AGENT_NOT_FOUND")) {
          return { text: `unexpected: ${error}`, usage: USAGE };
        }
        return {
          toolCalls: [
            {
              id: "contract-start-2",
              name: "task",
              arguments: {
                action: "start",
                kind: "subagent",
                title: "Valid worker",
                params: { prompt: "CHILD-SMOKE" },
              },
            },
          ],
          usage: USAGE,
        };
      }
      if (state.contractParentCalls === 3) {
        const id = taskIdOf(results.get("contract-start-2"));
        return {
          toolCalls: [
            {
              id: "contract-wait",
              name: "task",
              arguments: { action: "wait", id, timeoutMs: 5000 },
            },
          ],
          usage: USAGE,
        };
      }
      if (state.contractParentCalls === 4) {
        const waitRaw = results.get("contract-wait") ?? "";
        let isolation = "unknown";
        let summary = "unknown";
        try {
          const parsed = JSON.parse(waitRaw);
          isolation = parsed?.envelope?.isolation ?? "unknown";
          summary = parsed?.envelope?.summary ?? "unknown";
        } catch {
          // leave unknowns for the grader
        }
        return {
          toolCalls: [
            {
              id: "contract-write",
              name: "write",
              arguments: {
                path: "result.txt",
                content: `AGENT_NOT_FOUND:${isolation}:${summary}\n`,
              },
            },
          ],
          usage: USAGE,
        };
      }
      return { text: "done", usage: USAGE };
    }

    if (users.includes("SMOKE_TIMEOUT")) {
      state.timeoutParentCalls++;
      if (state.timeoutParentCalls === 1) {
        return {
          toolCalls: [
            {
              id: "timeout-start",
              name: "task",
              arguments: {
                action: "start",
                kind: "subagent",
                title: "Slow child",
                params: { prompt: "SLOW-CHILD-SMOKE" },
              },
            },
          ],
          usage: USAGE,
        };
      }
      if (state.timeoutParentCalls === 2) {
        const id = taskIdOf(results.get("timeout-start"));
        return {
          toolCalls: [
            {
              id: "timeout-wait",
              name: "task",
              arguments: { action: "wait", id, timeoutMs: 2000 },
            },
          ],
          usage: USAGE,
        };
      }
      if (state.timeoutParentCalls === 3) {
        const waitRaw = results.get("timeout-wait") ?? "";
        let status = "unknown";
        try {
          status = JSON.parse(waitRaw)?.status ?? "unknown";
        } catch {
          // leave unknown
        }
        return {
          toolCalls: [
            {
              id: "timeout-write",
              name: "write",
              arguments: {
                path: "result.json",
                content: JSON.stringify({ status }) + "\n",
              },
            },
          ],
          usage: USAGE,
        };
      }
      return { text: "done", usage: USAGE };
    }
    return { text: "done", usage: USAGE };
  };

  const base = new FakeProvider([], { respond });
  return {
    id: "fake",
    model: "subagent-smoke",
    generate: async (request: ModelRequest) => {
      if (
        systemText(request).includes("You are WORKER") &&
        userText(request).includes("SLOW-CHILD-SMOKE")
      ) {
        await wait(300, request.signal);
      }
      return base.generate(request);
    },
  };
}

const SMOKE_TASKS: Array<{
  name: string;
  prompt: string;
  manifest: Record<string, unknown>;
  solution: Record<string, string>;
}> = [
  {
    name: "smoke-subagent-contract-isolation",
    prompt: "SMOKE_CONTRACT: run the subagent contract smoke flow.\n",
    manifest: {
      suite: "subagent",
      runtime: { subagents: { isolation: "readonly" } },
      graders: [
        { name: "task used", type: "toolUsed", tool: "task" },
        {
          name: "result written",
          type: "fileContains",
          path: "result.txt",
          contains: "AGENT_NOT_FOUND:readonly:child-done",
        },
      ],
    },
    solution: {
      "result.txt": "AGENT_NOT_FOUND:readonly:child-done\n",
    },
  },
  {
    name: "smoke-subagent-timeout",
    prompt: "SMOKE_TIMEOUT: run the subagent timeout smoke flow.\n",
    manifest: {
      suite: "subagent",
      initGit: true,
      runtime: { subagents: { timeoutMs: 40 } },
      graders: [
        { name: "task used", type: "toolUsed", tool: "task" },
        {
          name: "timed out",
          type: "fileContains",
          path: "result.json",
          contains: '"status":"timed_out"',
        },
      ],
    },
    solution: {
      "result.json": '{"status":"timed_out"}\n',
    },
  },
];

export async function runSubagentsSmoke(): Promise<SubagentSmokeResult> {
  const baseDir = mkdtempSync(join(tmpdir(), "eval-subagents-smoke-"));
  const tasksDir = join(baseDir, "tasks");
  const outDir = join(baseDir, "out");
  mkdirSync(tasksDir, { recursive: true });

  try {
    for (const task of SMOKE_TASKS) {
      const dir = join(tasksDir, task.name);
      mkdirSync(join(dir, "workspace"), { recursive: true });
      mkdirSync(join(dir, "solution"), { recursive: true });
      writeFileSync(join(dir, "prompt.txt"), task.prompt);
      writeFileSync(
        join(dir, "manifest.json"),
        JSON.stringify(
          { ...task.manifest, referenceSolution: "solution" },
          null,
          2,
        ),
      );
      for (const [path, content] of Object.entries(task.solution)) {
        writeFileSync(join(dir, "solution", path), content);
      }
    }

    const report = await runEval({
      provider: createSmokeProvider(),
      tasksDir,
      outDir,
      suite: "subagent",
      trialTimeoutMs: 20_000,
    });

    const failures: string[] = [];
    const expectedNames = SMOKE_TASKS.map((t) => t.name).sort();
    const taskNames = report.tasks.map((t) => t.name);
    if (JSON.stringify(taskNames) !== JSON.stringify(expectedNames)) {
      failures.push(
        `task loading: expected ${expectedNames.join(", ")}, got ${taskNames.join(", ")}`,
      );
    }
    if (report.tasks.length === 0 || !report.tasks.every((t) => t.turns > 0)) {
      failures.push("execution: no task recorded a provider turn");
    }
    const failed = report.tasks.filter((t) => !t.pass);
    if (failed.length > 0) {
      failures.push(
        `grading: ${failed
          .map((t) => `${t.name} (${t.checkOutput ?? t.error ?? "failed"})`)
          .join(", ")}`,
      );
    }

    let reportOnDisk: EvalReport | undefined;
    try {
      reportOnDisk = JSON.parse(
        readFileSync(join(outDir, "report.json"), "utf8"),
      ) as EvalReport;
    } catch {
      reportOnDisk = undefined;
    }
    if (
      !reportOnDisk ||
      reportOnDisk.summary?.total !== report.summary.total ||
      reportOnDisk.summary?.passed !== report.summary.passed
    ) {
      failures.push("report creation: report.json missing or summary mismatch");
    }

    return {
      ok: failures.length === 0,
      failures,
      report,
      reportOnDisk,
      taskNames,
    };
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}
