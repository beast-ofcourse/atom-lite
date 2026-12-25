import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { VERSION } from "../version.js";
import { AgentRuntime } from "../agent/loop.js";
import { resolveModelCapabilities } from "../providers/model-catalog.js";
import type { ApprovalContext } from "../runtime/approvals.js";
import { InMemorySession } from "../sessions/store.js";
import { DefaultAgentRegistry } from "../agents/registry.js";
import { BackgroundTaskManager } from "../runtime/background-tasks.js";
import {
  registerSubagentCoordinator,
  SubagentCoordinator,
} from "../runtime/subagent-coordinator.js";
import { SubagentWorktreeService } from "../runtime/subagent-worktree.js";
import type { UsageLedger, UsageRecord } from "../usage/ledger.js";
import {
  readTool,
  writeTool,
  editTool,
  bashTool,
  grepTool,
  globTool,
  webfetchTool,
  websearchTool,
  taskTool,
  goalTool,
} from "../tools/index.js";
import {
  discoverTasks,
  loadManifest,
  copyFixture,
  existsSyncSafe,
  initGitWorkspace,
} from "./tasks.js";
import { runGraders, runCheck, formatGraderLine } from "./graders.js";
import type { GraderResult } from "./graders.js";
import type { BaselineData } from "./baseline.js";
import type { TaskManifest, EvalRuntimeDeclaration } from "./tasks.js";
import { computeMetrics } from "./metrics.js";
import {
  parseBaseline,
  baselineForSuite,
  compareBaseline,
  PINNED_PROVIDER,
  PINNED_MODEL,
} from "./baseline.js";
import { writeRunArtifacts, writeBaselineSnapshot } from "./artifacts.js";
import type {
  EvalReport,
  EvalSuite,
  EvalTaskResult,
  RunEvalOptions,
} from "./types.js";

export { computeMetrics } from "./metrics.js";
export { compareBaseline, resolveEvalPin } from "./baseline.js";
export { reviewEval } from "./review.js";
export type {
  EvalSuite,
  EvalTaskResult,
  EvalReport,
  RunEvalOptions,
} from "./types.js";
export type { Distribution, EvalMetrics } from "./metrics.js";
export type { GraderDeclaration, GraderResult } from "./graders.js";
export type { ReviewedFailure, ReviewResult, ReviewOptions } from "./review.js";

const BUILTIN_TOOLS = [
  readTool,
  writeTool,
  editTool,
  bashTool,
  grepTool,
  globTool,
  webfetchTool,
  websearchTool,
  taskTool,
  goalTool,
];

function gitStamp(): { gitCommit: string | null; gitDirty: boolean | null } {
  try {
    const commit = spawnSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (commit.status !== 0) return { gitCommit: null, gitDirty: null };
    const status = spawnSync("git", ["status", "--porcelain"], {
      encoding: "utf8",
      timeout: 5000,
    });
    return {
      gitCommit: commit.stdout.trim(),
      gitDirty: status.status === 0 ? status.stdout.trim().length > 0 : null,
    };
  } catch {
    return { gitCommit: null, gitDirty: null };
  }
}

function lastAssistantText(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
        .join("");
    }
    return "";
  }
  return "";
}

export function exitCodeForReport(
  report: Pick<EvalReport, "summary" | "baselineComparison">,
  options: { allowFail?: boolean } = {},
): number {
  if (report.baselineComparison && !report.baselineComparison.comparable) {
    return 2;
  }
  if (options.allowFail) return 0;
  return report.summary.failed > 0 ? 1 : 0;
}

function approvalContextFor(
  decl: NonNullable<EvalRuntimeDeclaration["approvals"]>,
): ApprovalContext {
  const decision = decl.decision ?? "deny";
  return {
    mode: decl.mode,
    handler: async () => decision,
    isTrusted: () => decl.mode === "trusted",
    trustSession: () => {},
    nonInteractive: false,
  };
}

export const DEFAULT_TRIAL_TIMEOUT_MS = 300000;

export async function runEval(options: RunEvalOptions): Promise<EvalReport> {
  const model = options.model ?? (options.provider as any)?.model ?? "default";
  const tasksDir = resolve(options.tasksDir);
  const startedAt = new Date().toISOString();
  const runId = `run-${Date.now()}`;
  const discovered = discoverTasks(tasksDir);
  const manifests = new Map<string, TaskManifest>(
    discovered.map((n) => [n, loadManifest(join(tasksDir, n))]),
  );
  const suites = new Map<string, EvalSuite>(
    discovered.map((n) => [n, manifests.get(n)?.suite ?? "regression"]),
  );
  const names = discovered.filter(
    (n) =>
      (!options.taskFilter || n === options.taskFilter) &&
      (!options.suite || suites.get(n) === options.suite),
  );

  const trials = Math.max(1, Math.floor(options.trials ?? 1));
  if (options.writeBaseline && options.baselineFile) {
    const refuse = (reason: string): never => {
      throw new Error(`refusing to write baseline: ${reason}`);
    };
    if (trials < 3) refuse(`trials must be at least 3 (got ${trials})`);
    if (options.taskFilter) refuse("filtered runs cannot write the baseline");
    const expected = discovered.filter(
      (n) => !options.suite || suites.get(n) === options.suite,
    ).length;
    if (names.length !== expected) {
      refuse("partial suite run cannot write the baseline");
    }
    const providerId = options.provider.id ?? "unknown";
    if (providerId !== PINNED_PROVIDER || model !== PINNED_MODEL) {
      refuse(
        `resolved ${providerId}/${model} does not match pinned ${PINNED_PROVIDER}/${PINNED_MODEL}`,
      );
    }
  }
  const trialTimeoutMs = Math.max(
    1,
    Math.floor(options.trialTimeoutMs ?? DEFAULT_TRIAL_TIMEOUT_MS),
  );
  const jobs = Math.max(1, Math.floor(options.jobs ?? 1));
  const worklist = names.flatMap((name) =>
    Array.from({ length: trials }, (_, i) => ({ name, trial: i + 1 })),
  );
  const results: EvalTaskResult[] = new Array(worklist.length);
  const messagesByIndex: any[][] = new Array(worklist.length);
  const runStart = Date.now();

  async function runOne(
    name: string,
    trial: number,
    index: number,
  ): Promise<void> {
    const taskDir = join(tasksDir, name);
    const prompt = readFileSync(join(taskDir, "prompt.txt"), "utf8").trim();
    const workspaceSrc = join(taskDir, "workspace");
    const checkPath = join(taskDir, "check.cjs");
    options.onProgress?.(
      trials > 1 ? `task: ${name} (trial ${trial}/${trials})` : `task: ${name}`,
    );
    // Each trial gets its own fresh workspace copied from the fixture, with
    // shared state and stale git history stripped from the copy.
    const tmp = mkdtempSync(join(tmpdir(), `eval-${name}-`));
    const subagentBaseDir = mkdtempSync(join(tmpdir(), "eval-subagent-wt-"));
    try {
      copyFixture(workspaceSrc, tmp);
    } catch {
      // ignore
    }
    if (manifests.get(name)?.initGit) {
      try {
        initGitWorkspace(tmp);
      } catch {
        // ignore
      }
    }

    let turns = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    const subagentUsage: UsageRecord[] = [];
    const subagentUsageLedger: UsageLedger = {
      records: subagentUsage,
      record: (record) => subagentUsage.push(record),
    };
    let toolCallCount = 0;
    const toolNames: string[] = [];
    const seenToolCalls = new Set<string>();
    let error: string | undefined;
    let session: any = null;
    const t0 = Date.now();
    const rt = manifests.get(name)?.runtime;
    try {
      const taskManager = new BackgroundTaskManager({
        ...(rt?.subagents?.maxConcurrent !== undefined
          ? { maxConcurrent: rt.subagents.maxConcurrent }
          : {}),
        ...(rt?.subagents?.timeoutMs !== undefined
          ? { jobTimeoutMs: rt.subagents.timeoutMs }
          : {}),
      });
      const subagentCoordinator = new SubagentCoordinator({
        backgroundTasks: taskManager,
        worktreeService: new SubagentWorktreeService({
          baseDir: subagentBaseDir,
        }),
        usageLedger: subagentUsageLedger,
      });
      registerSubagentCoordinator(taskManager, subagentCoordinator);
      const baseAgents = new DefaultAgentRegistry(tmp);
      const subagentPersonaDecl = rt?.subagents?.persona;
      const customSubagentPersona = subagentPersonaDecl
        ? {
            name: subagentPersonaDecl.name,
            description: "",
            mode: "subagent" as const,
            permissions: subagentPersonaDecl.permissions ?? {},
            body: subagentPersonaDecl.body,
            source: "bundled" as const,
            path: "",
            temperature: subagentPersonaDecl.temperature,
          }
        : undefined;
      const evalAgents = customSubagentPersona
        ? {
            list: () => [...baseAgents.list(), customSubagentPersona],
            get: (agentName: string) =>
              agentName === customSubagentPersona.name
                ? customSubagentPersona
                : baseAgents.get(agentName),
            primary: () => baseAgents.primary(),
            untrusted: () => baseAgents.untrusted(),
          }
        : baseAgents;
      const runtime = new AgentRuntime({
        provider: options.provider,
        model,
        workspace: tmp,
        tools: BUILTIN_TOOLS,
        mode: rt?.mode ?? "yolo",
        persona: rt?.persona
          ? {
              name: rt.persona.name,
              description: "",
              mode: "primary" as const,
              permissions: rt.persona.permissions ?? {},
              body: rt.persona.body,
              source: "bundled" as const,
              path: "",
              temperature: rt.persona.temperature,
            }
          : undefined,
        approvals: rt?.approvals ? approvalContextFor(rt.approvals) : undefined,
        supportsVision: resolveModelCapabilities(options.provider.id, model)
          .supportsVision,
        codeMode: options.codeModeMode
          ? { enabled: true, mode: options.codeModeMode }
          : undefined,
        compactionStrategy: rt?.compaction?.strategy,
        keepTokens: rt?.compaction?.keepTokens,
        buffer: rt?.compaction?.buffer,
        limits: { ...(options.limits ?? {}), ...(rt?.limits ?? {}) },
        systemPrompt: options.systemPrompt,
        formatter: options.formatter,
        backgroundTasks: taskManager,
        subagentStartContext: (info) => {
          const modelRoles = rt?.subagents?.modelRoles ?? {};
          const profile = options.provider.id ?? "fake";
          return {
            ...info,
            profile,
            personas: evalAgents,
            modelRoles,
            ...(rt?.subagents?.isolation
              ? { isolation: rt.subagents.isolation }
              : {}),
            providerExists: (name: string) => name === profile,
            providerFactory: () => options.provider,
          };
        },
        onEvent: (e: any) => {
          if (e?.type === "usage") {
            turns += 1;
            inputTokens += e.input ?? 0;
            outputTokens += e.output ?? 0;
          }
          if (e?.type === "tool_call") {
            // The runtime and its turn recorder both emit tool_call for one
            // call; dedupe by id so tool-usage graders count calls once.
            const callId = e.toolCallId ?? e.id;
            const key =
              callId != null ? String(callId) : `anon-${toolNames.length}`;
            if (!seenToolCalls.has(key)) {
              seenToolCalls.add(key);
              toolNames.push(e.name);
              toolCallCount += 1;
            }
          }
        },
      });
      session = new InMemorySession(
        trials > 1 ? `eval-${name}-trial-${trial}` : `eval-${name}`,
        tmp,
        options.provider.id ?? "fake",
      );
      const controller = new AbortController();
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, rejectPromise) => {
        timeoutId = setTimeout(() => {
          controller.abort();
          rejectPromise(new Error(`trial timeout after ${trialTimeoutMs}ms`));
        }, trialTimeoutMs);
      });
      const runAllTurns = async () => {
        const first = await runtime.runAgentTurn(
          prompt,
          session,
          controller.signal,
        );
        if (typeof first === "string" && first === "TOKEN_BUDGET_REACHED") {
          error = "TOKEN_BUDGET_REACHED";
          return;
        }
        for (const followUp of manifests.get(name)?.conversation ?? []) {
          const result = await runtime.runAgentTurn(
            followUp,
            session,
            controller.signal,
          );
          if (typeof result === "string" && result === "TOKEN_BUDGET_REACHED") {
            error = "TOKEN_BUDGET_REACHED";
            return;
          }
        }
      };
      try {
        await Promise.race([runAllTurns(), timeoutPromise]);
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    for (const record of subagentUsage) {
      inputTokens += record.usage.input ?? 0;
      outputTokens += record.usage.output ?? 0;
    }
    const wallMs = Date.now() - t0;

    const declaredGraders = manifests.get(name)?.graders ?? [];
    let graders: GraderResult[] = [];
    let score: number;
    let pass: boolean;
    let checkOutput = "";
    if (declaredGraders.length > 0) {
      graders = await runGraders(declaredGraders, {
        workspace: tmp,
        toolNames,
        toolCallCount,
        turns,
        finalText: lastAssistantText(session ? session.messages : []),
      });
      score = graders.filter((g) => g.pass).length / graders.length;
      pass = score === 1 && !error;
      checkOutput = graders.map(formatGraderLine).join("\n");
    } else if (!error) {
      const r = await runCheck(checkPath, tmp);
      pass = r.code === 0;
      score = pass ? 1 : 0;
      checkOutput = r.output;
      if (!pass && !checkOutput) checkOutput = `check exited ${r.code}`;
    } else {
      pass = false;
      score = 0;
      checkOutput = error;
    }

    results[index] = {
      name,
      suite: suites.get(name) ?? "regression",
      pass,
      score,
      graders,
      turns,
      inputTokens,
      outputTokens,
      wallMs,
      error,
      checkOutput,
      ...(trials > 1 ? { trialIndex: trial, trialCount: trials } : {}),
    };
    messagesByIndex[index] = session ? session.messages : [];

    for (const dir of [tmp, subagentBaseDir]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (nextIndex < worklist.length) {
      const index = nextIndex++;
      const item = worklist[index];
      await runOne(item.name, item.trial, index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(jobs, worklist.length) }, () => worker()),
  );
  const tasks = results;
  const taskMessages = messagesByIndex;
  const totalTurns = tasks.reduce((sum, t) => sum + t.turns, 0);
  const totalInput = tasks.reduce((sum, t) => sum + t.inputTokens, 0);
  const totalOutput = tasks.reduce((sum, t) => sum + t.outputTokens, 0);

  const finishedAt = new Date().toISOString();
  const report: EvalReport = {
    runId,
    suite: options.suite ?? "all",
    provider: options.provider.id ?? "unknown",
    model,
    promptName: options.promptName,
    startedAt,
    finishedAt,
    ...gitStamp(),
    version: VERSION,
    promptHash: createHash("sha256")
      .update(options.systemPrompt ?? "atom-lite:builtin")
      .digest("hex"),
    trials,
    tasks,
    metrics: computeMetrics(tasks),
    summary: {
      total: tasks.length,
      passed: tasks.filter((t) => t.pass).length,
      failed: tasks.filter((t) => !t.pass).length,
      passRate: tasks.length
        ? tasks.filter((t) => t.pass).length / tasks.length
        : 0,
      totalTurns,
      totalInputTokens: totalInput,
      totalOutputTokens: totalOutput,
      wallMs: Date.now() - runStart,
    },
  };

  // Baseline comparison is scoped to the selected suite. A baseline file may
  // hold one snapshot per suite; a legacy flat report is read as a shared
  // fallback so existing baseline files remain readable.
  const baselinePath = options.baselineFile
    ? resolve(options.baselineFile)
    : options.outDir
      ? join(options.outDir, "baseline.json")
      : null;
  let baselineData: BaselineData = { suites: {} };
  if (baselinePath && existsSyncSafe(baselinePath)) {
    try {
      baselineData = parseBaseline(
        JSON.parse(readFileSync(baselinePath, "utf8")),
      );
    } catch (err) {
      throw new Error(
        `invalid baseline file ${baselinePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const suiteFlag = options.suite as EvalSuite | "all" | undefined;
  const selectedSuite =
    suiteFlag && suiteFlag !== "all" ? suiteFlag : undefined;
  const previousBaseline = baselineForSuite(baselineData, selectedSuite);
  if (previousBaseline) {
    report.baselineComparison = {
      ...compareBaseline(report, previousBaseline),
      suite: selectedSuite ?? "all",
    };
  }

  if (options.writeBaseline && baselinePath) {
    const providerErrored = tasks.filter(
      (t) => t.error && /RATE_LIMIT|PROVIDER_/i.test(t.error),
    ).length;
    const allErrored = tasks.length > 0 && tasks.every((t) => t.error);
    if (providerErrored > 0 || allErrored) {
      throw new Error(
        `refusing to write baseline: ${providerErrored} trial(s) errored at the provider`,
      );
    }
  }

  if (options.outDir) {
    writeRunArtifacts({
      report,
      taskMessages,
      outDir: options.outDir,
      baselineData,
      selectedSuite,
      writeBaseline: options.writeBaseline,
      baselinePath: baselinePath ?? join(options.outDir, "baseline.json"),
    });
  } else if (options.writeBaseline && baselinePath) {
    writeBaselineSnapshot({
      baselinePath,
      baselineData,
      report,
      selectedSuite,
    });
  }

  options.onProgress?.(
    `done: ${report.summary.passed}/${report.summary.total} passed`,
  );
  return report;
}
