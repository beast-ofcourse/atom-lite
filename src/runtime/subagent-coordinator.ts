import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readlinkSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { AgentRuntime } from "../agent/loop.js";
import type { AgentEvent, SubagentStartInfo } from "../agent/types.js";
import type { AgentPersona, AgentRegistry } from "../agents/registry.js";
import { resolveToolPermission } from "../agents/permissions.js";
import type { WebConfig } from "../config/schema.js";
import type { AtomEvent } from "../extensions/types.js";
import type { ProviderAdapter } from "../providers/types.js";
import {
  InMemorySession,
  JsonlSessionStore,
  type Session,
} from "../sessions/store.js";
import {
  shellInvocation,
  terminateProcessTree,
  type ShellConfig,
} from "../security/process.js";
import { errorCode, errorDetails, errorMessage } from "./error-info.js";
import { subagentTelemetryEmitter } from "../telemetry/client.js";
import type { TelemetryEmitter } from "../telemetry/client.js";
import type { Tool } from "../tools/types.js";
import { DEFAULT_LIMITS, type AgentLimits } from "../types.js";
import type { UsageLedger } from "../usage/ledger.js";
import {
  type BackgroundTask,
  type BackgroundTaskManager,
} from "./background-tasks.js";
import {
  formatSubagentTaskOutput,
  type SubagentCheckResult,
  type SubagentCommandEvidence,
  type SubagentEnvelope,
  type SubagentUsageSummary,
} from "./subagent-envelope.js";
import {
  parseSubagentContract,
  resolveSubagentModel,
  resolveSubagentPersona,
  SubagentContractError,
  validateChecksForIsolation,
  type SubagentCheck,
  type SubagentContract,
  type SubagentIsolation,
} from "./subagent-contract.js";
import {
  createSubmitResultTool,
  type SubagentResultState,
} from "./subagent-result.js";
import {
  filterSubagentTools,
  personaDeniesToolOutright,
  toolIsReadOnly,
} from "./subagent-tools.js";
import {
  SubagentWorktreeError,
  SubagentWorktreeService,
  type SubagentWorktreeRecord,
} from "./subagent-worktree.js";
import { Snapshot } from "./snapshot.js";
import type { SubagentTranscriptService } from "./subagent-transcript.js";
import { contentPartsText } from "../sessions/events.js";

const EVIDENCE_EXCERPT_BYTES = 2048;
const MAX_EVIDENCE_COMMANDS = 50;
const CHECK_OUTPUT_BUFFER_BYTES = 64 * 1024;
const MAX_CHANGED_FILES_IN_ENVELOPE = 200;

type ExtensionDispatch = ((
  event: AtomEvent,
  payload: unknown,
) => Promise<unknown[]> | unknown[]) & {
  hasHandler?: (event: AtomEvent) => boolean;
};

/**
 * Per-call start context captured from the parent runtime and host. Every
 * field is read when the `task` call executes, so later session or model
 * switches cannot retarget a running job.
 */
export interface SubagentStartContext extends SubagentStartInfo {
  profile: string;
  personas: AgentRegistry;
  modelRoles: Record<string, { provider: string; model: string }>;
  providerExists: (profile: string) => boolean;
  providerFactory: (profile: string, model: string) => ProviderAdapter;
  extensionDispatch?: ExtensionDispatch;
  /** User-configured default isolation when the task does not set params.isolation. */
  isolation?: SubagentIsolation;
}

export type SubagentRunContext = SubagentStartContext & { taskId: string };

export interface SubagentCoordinatorDeps {
  backgroundTasks: BackgroundTaskManager;
  worktreeService?: SubagentWorktreeService;
  sessionStore?: JsonlSessionStore;
  usageLedger?: UsageLedger;
  telemetry?: TelemetryEmitter;
  transcript?: SubagentTranscriptService;
}

interface PreparedSubagent {
  contract: SubagentContract;
  persona: AgentPersona;
  model: { providerProfile: string; model: string };
  isolation: SubagentIsolation;
}

export interface SubagentFollowupInput {
  prompt: string;
  agent?: string;
  model?: string;
  context?: SubagentStartContext;
}

export interface SubagentFollowupResult {
  task_id: string;
  child_session_id: string;
  status: "queued" | "running";
  round: number;
  outputPath?: string;
}

interface PersistedSubagentState {
  contract: SubagentContract;
  persona: string;
  providerProfile: string;
  model: string;
  isolation: SubagentIsolation;
  parentSessionId?: string;
}

interface LiveSubagentRound {
  steering: string[];
  childSessionId?: string;
  parentSessionId?: string;
  ready: Promise<void>;
  markReady: () => void;
  done: Promise<void>;
}

interface SubagentErrorShape {
  code: string;
  message: string;
  details?: unknown;
}

/** Events a child may dispatch: tool guards only, never turn lifecycle. */
const CHILD_EXTENSION_EVENTS: ReadonlySet<AtomEvent> = new Set([
  "tool_call",
  "tool_result",
  "tool_execution_start",
  "tool_execution_end",
  "tool_execution_update",
]);

export function childExtensionDispatch(
  base: ExtensionDispatch | undefined,
): ExtensionDispatch | undefined {
  if (!base) return undefined;
  const dispatch = (
    event: AtomEvent,
    payload: unknown,
  ): Promise<unknown[]> | unknown[] =>
    CHILD_EXTENSION_EVENTS.has(event) ? base(event, payload) : [];
  return Object.assign(dispatch, {
    hasHandler: (event: AtomEvent): boolean =>
      CHILD_EXTENSION_EVENTS.has(event) &&
      (typeof base.hasHandler === "function" ? base.hasHandler(event) : true),
  });
}

export function requireStartContext(value: unknown): SubagentStartContext {
  if (
    !value ||
    typeof value !== "object" ||
    typeof (value as { workspace?: unknown }).workspace !== "string" ||
    !(value as { provider?: unknown }).provider ||
    !(value as { personas?: unknown }).personas ||
    typeof (value as { providerFactory?: unknown }).providerFactory !==
      "function"
  ) {
    throw Object.assign(new Error("Subagent start context is missing"), {
      code: "SUBAGENT_START_CONTEXT_MISSING",
    });
  }
  return value as SubagentStartContext;
}

/**
 * Register the subagent producer, its preflight, and its post-completion
 * controls on a task manager. Hosts share this wiring so an action added to
 * one cannot silently lag in another.
 */
export function registerSubagentCoordinator(
  manager: BackgroundTaskManager,
  coordinator: SubagentCoordinator,
): void {
  manager.registerProducer(
    "subagent",
    async (params, registerCancel, fields, context) => {
      const start = requireStartContext(context);
      if (typeof (start as { taskId?: unknown }).taskId !== "string") {
        throw Object.assign(new Error("Subagent task id is missing"), {
          code: "SUBAGENT_START_CONTEXT_MISSING",
        });
      }
      return coordinator.run(
        start as SubagentRunContext,
        params,
        fields ?? {},
        registerCancel,
      );
    },
    async (params, fields, context) => {
      await coordinator.preflight(
        requireStartContext(context),
        params,
        fields ?? {},
      );
    },
  );
  manager.registerControl("subagent", {
    apply: (id) => coordinator.applyWorktree(id),
    discard: (id) => coordinator.discardWorktree(id),
    followup: (id, input) =>
      coordinator.followup(id, {
        prompt: input.prompt,
        ...(input.agent !== undefined ? { agent: input.agent } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.context
          ? { context: input.context as unknown as SubagentStartContext }
          : {}),
      }),
  });
}

function failureFrom(error: unknown): SubagentErrorShape {
  const code = errorCode(error);
  if (code) {
    const details = errorDetails(error);
    return {
      code,
      message: errorMessage(error),
      ...(details !== undefined ? { details } : {}),
    };
  }
  if (
    error instanceof Error &&
    (error.name === "AbortError" || error.message === "USER_CANCELLED")
  ) {
    return { code: "USER_CANCELLED", message: "Subagent was cancelled" };
  }
  return { code: "SUBAGENT_RUN_FAILED", message: errorMessage(error) };
}

function boundText(text: string, cap: number): string {
  if (Buffer.byteLength(text, "utf8") <= cap) return text;
  return `${Buffer.from(text, "utf8").subarray(0, cap).toString("utf8")}\n[excerpt truncated]`;
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw Object.assign(new Error("USER_CANCELLED"), {
    code: "USER_CANCELLED",
  });
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function checkPathInside(workspace: string, focus: string): boolean {
  const rel = relative(resolve(workspace), resolve(focus));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function excerpt(bytes: string): string {
  return boundText(bytes, EVIDENCE_EXCERPT_BYTES);
}

const CHILD_LAST_TEXT_CAP = 4000;

function lastAssistantText(session: Session): string | undefined {
  for (let index = session.messages.length - 1; index >= 0; index--) {
    const message = session.messages[index];
    if (message.role !== "assistant") continue;
    const text = contentPartsText(message.content).trim();
    if (text) return boundText(text, CHILD_LAST_TEXT_CAP);
  }
  return undefined;
}

type WorkspaceManifest = Map<string, string>;

/**
 * Metadata manifest for workspaces without git. Snapshot-based isolation
 * would silently skip detection there, so non-git runs compare this instead.
 * Size, nanosecond timestamps, inode and mode detect a write without reading
 * every file; ctime changes even when a tool restores mtime.
 */
function captureWorkspaceManifest(root: string): WorkspaceManifest {
  const manifest: WorkspaceManifest = new Map();
  const walk = (dir: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const absolute = join(dir, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        manifest.set(`${relativePath}/`, "directory");
        walk(absolute, relativePath);
      } else if (entry.isSymbolicLink()) {
        try {
          manifest.set(relativePath, `symlink:${readlinkSync(absolute)}`);
        } catch {
          manifest.set(relativePath, "symlink:unreadable");
        }
      } else if (entry.isFile()) {
        try {
          const stat = statSync(absolute, { bigint: true });
          manifest.set(
            relativePath,
            `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}:${stat.mode}`,
          );
        } catch {
          manifest.set(relativePath, "unreadable");
        }
      }
    }
  };
  walk(root, "");
  return manifest;
}

function manifestChanges(
  before: WorkspaceManifest,
  after: WorkspaceManifest,
): string[] {
  const changed: string[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(path) !== after.get(path)) changed.push(path);
  }
  return changed.sort();
}

function parseExitCode(content: string): number | null {
  const match = /^exit_code: (\S+)/m.exec(content);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

/** Record every foreground bash run the child makes, from what it returned. */
function withBashEvidence(
  tools: Tool[],
  evidence: SubagentCommandEvidence[],
): Tool[] {
  return tools.map((tool) => {
    if (tool.definition.name !== "bash") return tool;
    return {
      ...tool,
      execute: async (call, toolCtx) => {
        const startedAt = Date.now();
        const result = await tool.execute(call, toolCtx);
        evidence.push({
          command:
            typeof call.arguments?.command === "string"
              ? call.arguments.command
              : "",
          exitCode:
            typeof result.content === "string"
              ? parseExitCode(result.content)
              : null,
          durationMs: Date.now() - startedAt,
          output:
            typeof result.content === "string" ? excerpt(result.content) : "",
        });
        if (evidence.length > MAX_EVIDENCE_COMMANDS) evidence.shift();
        return result;
      },
    };
  });
}

function personaHasMutatingTool(persona: AgentPersona, tools: Tool[]): boolean {
  return tools.some((tool) => {
    const name = tool.definition.name;
    if (name === "question" || name === "goal") return false;
    if (name === "task" || name === "execute") return false;
    if (toolIsReadOnly(tool)) return false;
    return !personaDeniesToolOutright(persona, name);
  });
}

function readOnlyPath(taskRoot: string, focusPath: string | undefined): string {
  if (!focusPath || focusPath === ".") return taskRoot;
  return join(taskRoot, focusPath);
}

function buildTaskPacket(
  plan: PreparedSubagent,
  ctx: SubagentStartContext,
): string {
  const { contract, persona, isolation, model } = plan;
  const sections: string[] = [
    "# Delegated task",
    contract.prompt,
    `You are ${persona.name}${persona.description ? `: ${persona.description}` : ""}, working on one delegated task in ${isolation} isolation on model ${model.model}.`,
    "Work only on this task, inspect before changing, and never ask the user questions.",
  ];
  if (contract.title) sections.push(`Title: ${contract.title}`);
  if (contract.description)
    sections.push(`Description: ${contract.description}`);
  if (contract.path) {
    sections.push(
      `Focus directory: ${contract.path} (relative to the task workspace; file tools and bash start there).`,
    );
  }
  if (contract.outputSchema) {
    sections.push(
      "## Expected output schema",
      "The `data` field of your submission must validate against this JSON Schema:",
      "```json",
      JSON.stringify(contract.outputSchema, null, 2),
      "```",
    );
  }
  if (contract.checks.length > 0) {
    sections.push(
      "## Declared checks",
      "The runtime (not you) runs these checks after your submission:",
      ...contract.checks.map((check) =>
        check.command
          ? `- command: ${check.command}${check.paths ? ` (and paths: ${check.paths.join(", ")})` : ""}`
          : `- paths changed: ${check.paths?.join(", ")}`,
      ),
    );
  }
  sections.push(
    "## Submission",
    contract.outputSchema
      ? "Finish by calling `submit_result` with a concise `summary` and `data` matching the schema. Submitting ends your turn."
      : "Finish by calling `submit_result` with a concise `summary` and optional `data`. Submitting ends your turn.",
  );
  if (ctx.instructions.length > 0) {
    sections.push("## Project instructions", ctx.instructions.join("\n\n"));
  }
  if (ctx.goal) {
    const criteria = ctx.goal.criteria ?? [];
    sections.push(
      "## Active goal",
      ctx.goal.statement,
      ...(criteria.length > 0
        ? ["Success criteria:", ...criteria.map((entry) => `- ${entry}`)]
        : []),
    );
  }
  return sections.join("\n\n");
}

function correctionPrompt(checks: SubagentCheckResult[]): string {
  const failed = checks.filter((check) => !check.passed);
  const lines = [
    "Your submission was accepted, but the runtime-run checks failed. Fix the work and submit again with `submit_result`.",
    "",
    ...failed.flatMap((check) => {
      const label = check.command
        ? `command: ${check.command}`
        : `paths: ${(check.paths ?? []).join(", ")}`;
      const parts = [`- ${label} (exit ${check.exitCode ?? "null"})`];
      if (check.missingPaths?.length) {
        parts.push(`  missing changed paths: ${check.missingPaths.join(", ")}`);
      }
      if (check.output) {
        parts.push(
          "  output excerpt:",
          ...check.output.split("\n").map((line) => `    ${line}`),
        );
      }
      return parts;
    }),
  ];
  return lines.join("\n");
}

function taskWorkspace(task: BackgroundTask): string | undefined {
  const workspace = task.metadata?.workspaceRoot;
  return typeof workspace === "string" ? workspace : undefined;
}

function terminalSubmissionError(
  state: SubagentResultState,
): Error | undefined {
  const terminal = state.terminalError;
  if (!terminal) return undefined;
  return Object.assign(new Error(terminal.message), {
    code: terminal.code,
    details: terminal.details,
  });
}

// Reads through a call so TypeScript does not keep the pre-correction
// narrowing of state.submission after the child turn mutates it.
function submittedResult(
  state: SubagentResultState,
): { summary: string; data?: unknown } | undefined {
  return state.submission;
}

const MISSING_SUBMISSION_REMINDER =
  "You ended your turn without calling `submit_result`. Submit now with a concise summary" +
  " and, when the task declared a schema, matching data. This is your last chance: an" +
  " unsubmitted task fails with RESULT_NOT_SUBMITTED.";

export class SubagentCoordinator {
  private readonly backgroundTasks: BackgroundTaskManager;
  private readonly worktreeService?: SubagentWorktreeService;
  private readonly sessionStore?: JsonlSessionStore;
  private readonly usageLedger?: UsageLedger;
  private readonly telemetry?: TelemetryEmitter;
  private readonly transcript?: SubagentTranscriptService;
  private readonly liveRounds = new Map<string, LiveSubagentRound>();
  private readonly pendingSteering = new Map<string, string[]>();
  private readonly inMemorySessions = new Map<string, Session>();
  private readonly startContexts = new Map<string, SubagentStartContext>();
  private readonly followupRuns = new Map<string, Promise<void>>();

  constructor(deps: SubagentCoordinatorDeps) {
    this.backgroundTasks = deps.backgroundTasks;
    this.worktreeService = deps.worktreeService;
    this.sessionStore = deps.sessionStore;
    this.usageLedger = deps.usageLedger;
    this.telemetry = deps.telemetry;
    this.transcript = deps.transcript;
  }

  async prepare(
    ctx: SubagentStartContext,
    params: Record<string, unknown>,
    fields: Record<string, unknown>,
  ): Promise<PreparedSubagent> {
    const contract = parseSubagentContract(params, fields, {
      workspace: ctx.workspace,
    });
    const persona = resolveSubagentPersona(ctx.personas, contract.agent);
    const model = resolveSubagentModel({
      taskModel: contract.model,
      personaModel: persona.model,
      parentProfile: ctx.profile,
      parentModel: ctx.model,
      modelRoles: ctx.modelRoles,
      providerExists: ctx.providerExists,
    });
    const isolation: SubagentIsolation =
      contract.isolation ??
      ctx.isolation ??
      (personaHasMutatingTool(persona, ctx.tools) ? "worktree" : "readonly");
    validateChecksForIsolation(contract.checks, isolation);
    this.validateCheckPermissions(persona, contract.checks);
    if (isolation === "worktree") {
      const available = this.worktreeService
        ? await SubagentWorktreeService.isGitWorkspace(ctx.workspace)
        : false;
      if (!available) {
        throw new SubagentWorktreeError(
          "ISOLATION_UNAVAILABLE",
          `Workspace ${ctx.workspace} is not a git work tree; pass isolation "shared" to run without isolation`,
          { workspace: ctx.workspace, isolation },
        );
      }
      if (
        contract.path &&
        contract.path !== "." &&
        !(await SubagentWorktreeService.pathMaterialized(
          ctx.workspace,
          contract.path,
        ))
      ) {
        throw new SubagentWorktreeError(
          "PATH_NOT_DIRECTORY",
          `Focus path "${contract.path}" has no tracked or non-ignored files and would not exist in an isolated worktree`,
          { path: contract.path, workspace: ctx.workspace },
        );
      }
    }
    return { contract, persona, model, isolation };
  }

  async preflight(
    ctx: SubagentStartContext,
    params: Record<string, unknown>,
    fields: Record<string, unknown>,
  ): Promise<void> {
    await this.prepare(ctx, params, fields);
  }

  async run(
    ctx: SubagentRunContext,
    params: Record<string, unknown>,
    fields: Record<string, unknown>,
    registerCancel: (cancel: (reason?: "timeout") => void) => void,
  ): Promise<string> {
    const controller = new AbortController();
    registerCancel((reason) => controller.abort(reason));
    const taskTimeout = this.backgroundTasks.get(ctx.taskId)?.timeoutMs;
    const deadline =
      taskTimeout === null
        ? Number.POSITIVE_INFINITY
        : Date.now() + (taskTimeout ?? this.backgroundTasks.jobTimeoutMs);
    const steering = this.pendingSteering.get(ctx.taskId) ?? [];
    this.pendingSteering.delete(ctx.taskId);
    let finishLive!: () => void;
    let markLiveReady!: () => void;
    const live: LiveSubagentRound = {
      steering,
      childSessionId: this.backgroundTasks.get(ctx.taskId)?.childSessionID,
      ...(ctx.session.id ? { parentSessionId: ctx.session.id } : {}),
      ready: new Promise<void>((resolve) => {
        markLiveReady = resolve;
      }),
      markReady: () => markLiveReady(),
      done: new Promise<void>((resolve) => {
        finishLive = resolve;
      }),
    };
    this.liveRounds.set(ctx.taskId, live);
    try {
      const plan = await this.prepare(ctx, params, fields);
      throwIfAborted(controller.signal);
      this.startContexts.set(ctx.taskId, ctx);
      return await this.executeRound({
        ctx,
        plan,
        controller,
        deadline,
        taskId: ctx.taskId,
        prompt: buildTaskPacket(plan, ctx),
        steering,
        initial: true,
      });
    } finally {
      live.markReady();
      finishLive();
      if (this.liveRounds.get(ctx.taskId) === live) {
        this.liveRounds.delete(ctx.taskId);
      }
    }
  }

  async followup(
    target: string,
    input: SubagentFollowupInput,
  ): Promise<SubagentFollowupResult> {
    const prompt = typeof input.prompt === "string" ? input.prompt : "";
    if (!prompt.trim()) {
      throw Object.assign(new Error("prompt is required for followup"), {
        code: "TOOL_ARGUMENT_INVALID",
      });
    }
    const task = this.resolveSubagentTask(target);
    if (!task) throw this.followupNotFound(target);
    return this.serializeFollowup(task.id, () =>
      this.followupTask(task.id, input, prompt),
    );
  }

  private async followupTask(
    taskId: string,
    input: SubagentFollowupInput,
    prompt: string,
  ): Promise<SubagentFollowupResult> {
    const task = this.backgroundTasks.get(taskId);
    if (!task) throw this.followupNotFound(taskId);
    if (task.type !== "subagent") {
      throw Object.assign(new Error(`Task ${taskId} is not a subagent task`), {
        code: "NOT_SUBAGENT_TASK",
      });
    }
    if (task.status === "lost") {
      throw Object.assign(
        new Error(`Subagent task ${taskId} was lost on restart`),
        { code: "TASK_LOST" },
      );
    }
    if (task.envelope?.worktree?.state === "pending") {
      throw new SubagentWorktreeError(
        "WORKTREE_NOT_APPLIED",
        `Task ${taskId} has an unapplied worktree; run task apply or task discard before following up`,
        { taskId },
      );
    }
    const round = task.round ?? task.envelope?.round ?? 1;
    const ctx = this.startContexts.get(taskId) ?? input.context;
    const live = this.liveRounds.get(taskId);
    if (live && task.status !== "running") {
      await live.done;
      return this.followupTask(taskId, input, prompt);
    }
    if (live) {
      if (!live.childSessionId) await live.ready;
      const current = this.backgroundTasks.get(taskId);
      if (!current || current.status !== "running") {
        await live.done;
        return this.followupTask(taskId, input, prompt);
      }
      this.assertChildParent(ctx, live.parentSessionId, live.childSessionId);
      live.steering.push(prompt);
      return {
        task_id: taskId,
        child_session_id:
          live.childSessionId ??
          current.childSessionID ??
          current.envelope?.childSessionId ??
          "",
        status: "queued",
        round,
      };
    }
    if (task.status === "running") {
      this.assertChildParent(
        ctx,
        typeof task.metadata?.parentSessionId === "string"
          ? task.metadata.parentSessionId
          : undefined,
        task.childSessionID ?? task.envelope?.childSessionId,
      );
      const queue = this.pendingSteering.get(taskId) ?? [];
      queue.push(prompt);
      this.pendingSteering.set(taskId, queue);
      return {
        task_id: taskId,
        child_session_id:
          task.childSessionID ?? task.envelope?.childSessionId ?? "",
        status: "queued",
        round,
      };
    }
    const childSessionId = task.childSessionID ?? task.envelope?.childSessionId;
    if (!childSessionId) {
      throw Object.assign(
        new Error(`Subagent task ${taskId} has no child session to resume`),
        { code: "SUBAGENT_SESSION_UNAVAILABLE" },
      );
    }
    if (!ctx) {
      throw Object.assign(new Error("Subagent start context is missing"), {
        code: "SUBAGENT_START_CONTEXT_MISSING",
      });
    }
    const persisted = this.readPersistedState(task);
    this.assertChildParent(
      ctx,
      persisted?.parentSessionId ??
        (typeof task.metadata?.parentSessionId === "string"
          ? task.metadata.parentSessionId
          : undefined),
      childSessionId,
    );
    const plan = this.followupPlan(ctx, task, persisted, input, prompt);
    const childSession = this.acquireChildSession(ctx, taskId, childSessionId);
    const steering: string[] = [];
    let finishLive!: () => void;
    let markLiveReady!: () => void;
    const liveHandle: LiveSubagentRound = {
      steering,
      childSessionId,
      ...(ctx.session.id ? { parentSessionId: ctx.session.id } : {}),
      ready: new Promise<void>((resolve) => {
        markLiveReady = resolve;
      }),
      markReady: () => markLiveReady(),
      done: new Promise<void>((resolve) => {
        finishLive = resolve;
      }),
    };
    let snapshot: BackgroundTask;
    try {
      snapshot = this.backgroundTasks.reopenProducedJob(
        taskId,
        (registerCancel) => {
          const controller = new AbortController();
          registerCancel((reason) => controller.abort(reason));
          this.liveRounds.set(taskId, liveHandle);
          const taskTimeout = this.backgroundTasks.get(taskId)?.timeoutMs;
          const deadline =
            taskTimeout === null
              ? Number.POSITIVE_INFINITY
              : Date.now() + (taskTimeout ?? this.backgroundTasks.jobTimeoutMs);
          return this.executeRound({
            ctx: ctx as SubagentRunContext,
            plan,
            controller,
            deadline,
            taskId,
            prompt,
            steering,
            initial: false,
            childSession,
          }).finally(() => {
            liveHandle.markReady();
            finishLive();
            if (this.liveRounds.get(taskId) === liveHandle) {
              this.liveRounds.delete(taskId);
            }
          });
        },
      );
    } catch (error) {
      liveHandle.markReady();
      finishLive();
      childSession.releaseLock?.();
      throw error;
    }
    return {
      task_id: taskId,
      child_session_id: childSessionId,
      status: "running",
      round: snapshot.round ?? round + 1,
      outputPath: snapshot.outputPath,
    };
  }

  private resolveSubagentTask(target: string): BackgroundTask | undefined {
    const direct = this.backgroundTasks.get(target);
    if (direct) return direct;
    return this.backgroundTasks
      .list()
      .find(
        (task) =>
          task.type === "subagent" &&
          (task.childSessionID === target ||
            task.envelope?.childSessionId === target),
      );
  }

  private followupNotFound(target: string): Error {
    const known = this.backgroundTasks
      .list()
      .filter((task) => task.type === "subagent")
      .map((task) => task.id);
    return Object.assign(
      new Error(
        `No subagent task "${target}". Subagent task ids: ${
          known.join(", ") || "(none)"
        }`,
      ),
      { code: "TASK_NOT_FOUND" },
    );
  }

  private assertChildParent(
    ctx: SubagentStartContext | undefined,
    expectedParentId: string | undefined,
    childSessionId: string | undefined,
  ): void {
    if (!ctx?.session.id || !expectedParentId) return;
    if (ctx.session.id === expectedParentId) return;
    throw Object.assign(
      new Error(
        `Child session ${childSessionId ?? ""} is not a child of the current parent session ${ctx.session.id}`,
      ),
      { code: "SUBAGENT_SESSION_UNAVAILABLE" },
    );
  }

  private acquireChildSession(
    ctx: SubagentStartContext,
    taskId: string,
    childSessionId: string,
  ): Session {
    const cached = this.inMemorySessions.get(taskId);
    if (cached && !cached.filePath) return cached;
    const resumed = this.sessionStore?.resume(childSessionId);
    if (!resumed) {
      throw Object.assign(
        new Error(
          `Could not resume child session ${childSessionId} for task ${taskId}`,
        ),
        { code: "SUBAGENT_SESSION_UNAVAILABLE" },
      );
    }
    if (
      resumed.parentSession &&
      ctx.session.id &&
      resumed.parentSession !== ctx.session.id
    ) {
      resumed.releaseLock?.();
      throw Object.assign(
        new Error(
          `Child session ${childSessionId} is not a child of the current parent session ${ctx.session.id}`,
        ),
        { code: "SUBAGENT_SESSION_UNAVAILABLE" },
      );
    }
    return resumed;
  }

  private readPersistedState(
    task: BackgroundTask,
  ): PersistedSubagentState | undefined {
    const raw = task.metadata?.subagent;
    if (!raw || typeof raw !== "object") return undefined;
    const candidate = raw as Partial<PersistedSubagentState>;
    if (
      !candidate.contract ||
      typeof candidate.contract !== "object" ||
      typeof candidate.persona !== "string" ||
      typeof candidate.providerProfile !== "string" ||
      typeof candidate.model !== "string" ||
      (candidate.isolation !== "worktree" &&
        candidate.isolation !== "readonly" &&
        candidate.isolation !== "shared")
    ) {
      return undefined;
    }
    return candidate as PersistedSubagentState;
  }

  private followupPlan(
    ctx: SubagentStartContext,
    task: BackgroundTask,
    persisted: PersistedSubagentState | undefined,
    input: SubagentFollowupInput,
    prompt: string,
  ): PreparedSubagent {
    const agentName =
      input.agent ?? persisted?.persona ?? task.agent ?? task.envelope?.agent;
    if (!agentName) {
      throw Object.assign(
        new Error(`Subagent task ${task.id} has no recorded persona`),
        { code: "SUBAGENT_SESSION_UNAVAILABLE" },
      );
    }
    const persona = resolveSubagentPersona(ctx.personas, agentName);
    const model =
      input.model !== undefined
        ? resolveSubagentModel({
            taskModel: input.model,
            parentProfile: ctx.profile,
            parentModel: ctx.model,
            modelRoles: ctx.modelRoles,
            providerExists: ctx.providerExists,
          })
        : persisted
          ? {
              providerProfile: persisted.providerProfile,
              model: persisted.model,
            }
          : task.envelope
            ? { providerProfile: ctx.profile, model: task.envelope.model }
            : task.model
              ? { providerProfile: ctx.profile, model: task.model }
              : { providerProfile: ctx.profile, model: ctx.model };
    const isolation =
      persisted?.isolation ??
      task.envelope?.isolation ??
      (task.metadata?.isolation === "worktree" ||
      task.metadata?.isolation === "readonly" ||
      task.metadata?.isolation === "shared"
        ? task.metadata.isolation
        : "readonly");
    const contract: SubagentContract = persisted?.contract
      ? {
          ...persisted.contract,
          prompt,
          agent: persona.name,
          isolation,
        }
      : {
          prompt,
          agent: persona.name,
          ...(task.envelope?.model ? { model: task.envelope.model } : {}),
          isolation,
          checks: (task.envelope?.checks ?? [])
            .map((check) => ({
              ...(check.command !== undefined
                ? { command: check.command }
                : {}),
              ...(check.paths !== undefined ? { paths: check.paths } : {}),
            }))
            .filter(
              (check) =>
                check.command !== undefined || check.paths !== undefined,
            ),
        };
    validateChecksForIsolation(contract.checks, isolation);
    this.validateCheckPermissions(persona, contract.checks);
    if (isolation === "worktree" && !this.worktreeService) {
      throw new SubagentWorktreeError(
        "ISOLATION_UNAVAILABLE",
        "No subagent worktree service is configured",
      );
    }
    return { contract, persona, model, isolation };
  }

  private validateCheckPermissions(
    persona: AgentPersona,
    checks: SubagentCheck[],
  ): void {
    for (const check of checks) {
      if (!check.command) continue;
      const match = resolveToolPermission(
        persona.permissions,
        "bash",
        check.command,
      );
      if (match && match.decision !== "allow") {
        throw new SubagentContractError(
          "CHECKS_NOT_ALLOWED",
          `check command matches the persona's ${match.decision} rule "${match.pattern}" for bash`,
          { command: check.command, decision: match.decision },
        );
      }
    }
  }

  private serializeFollowup<T>(
    taskId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.followupRuns.get(taskId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(fn);
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.followupRuns.set(taskId, tail);
    return current.finally(() => {
      if (this.followupRuns.get(taskId) === tail) {
        this.followupRuns.delete(taskId);
      }
    });
  }

  private async executeRound(input: {
    ctx: SubagentRunContext;
    plan: PreparedSubagent;
    controller: AbortController;
    deadline: number;
    taskId: string;
    prompt: string;
    steering: string[];
    initial: boolean;
    childSession?: Session;
  }): Promise<string> {
    const {
      ctx,
      plan,
      controller,
      deadline,
      taskId,
      prompt,
      steering,
      initial,
    } = input;
    const { contract, persona, model, isolation } = plan;
    let childSession = input.childSession;

    const state: SubagentResultState = { accepted: false, rejectedCount: 0 };
    const commands: SubagentCommandEvidence[] = [];
    const warnings: string[] = [];
    let checks: SubagentCheckResult[] = [];
    let changedFiles: string[] = [];
    let diffPath: string | undefined;
    let worktree:
      | {
          state: "clean" | "pending" | "applied" | "discarded";
          path: string;
          patchPath?: string;
        }
      | undefined;
    let candidateTreeId: string | undefined;
    let candidateForFinalize: string | undefined;
    let baselineManifest: WorkspaceManifest | undefined;
    let terminalError: SubagentErrorShape | undefined;
    let verified = false;
    let summary = "";
    let data: unknown;

    try {
      // The baseline is the parent's current workspace state, including
      // uncommitted and untracked (non-ignored) files.
      const baselineTreeId = await Snapshot.capture(ctx.workspace);
      throwIfAborted(controller.signal);
      if (!baselineTreeId)
        baselineManifest = captureWorkspaceManifest(ctx.workspace);
      if (!baselineTreeId && isolation === "worktree") {
        throw new SubagentWorktreeError(
          "ISOLATION_UNAVAILABLE",
          `Workspace ${ctx.workspace} is not a git work tree`,
        );
      }

      let record: SubagentWorktreeRecord | undefined;
      let taskRoot = ctx.workspace;
      if (isolation === "worktree") {
        try {
          record = await this.worktreeService!.create(
            ctx.workspace,
            taskId,
            baselineTreeId!,
          );
        } catch (error) {
          if (errorCode(error) === "WORKTREE_EXISTS") {
            throw new SubagentWorktreeError(
              "WORKTREE_NOT_APPLIED",
              `Task ${taskId} has an unapplied worktree; run task apply or task discard before following up`,
              { taskId },
            );
          }
          throw error;
        }
        taskRoot = record.worktreePath;
      }

      let completed = false;
      try {
        throwIfAborted(controller.signal);
        const focusPath = contract.path;
        const childWorkspace = readOnlyPath(taskRoot, focusPath);
        if (!isDirectory(childWorkspace)) {
          throw new SubagentWorktreeError(
            "PATH_NOT_DIRECTORY",
            `Focus path "${focusPath}" does not exist in the task workspace`,
            { path: focusPath, workspace: taskRoot },
          );
        }
        if (!checkPathInside(taskRoot, childWorkspace)) {
          throw new SubagentWorktreeError(
            "PATH_OUTSIDE_WORKSPACE",
            `Focus path "${focusPath}" escapes the task workspace`,
          );
        }

        throwIfAborted(controller.signal);
        if (!childSession) {
          childSession = await this.createChildSession(ctx, plan, taskRoot);
        }
        const live = this.liveRounds.get(taskId);
        if (live) {
          live.childSessionId = childSession.id;
          live.markReady();
        }
        if (!childSession.filePath) {
          this.inMemorySessions.set(taskId, childSession);
        }
        const transcript = this.transcript;
        if (transcript) {
          transcript.ensurePrompt(
            taskId,
            initial ? contract.prompt : prompt,
            childSession.id,
          );
          transcript.attachSession(taskId, childSession);
          transcript.setStatus(taskId, "running", childSession.id);
        }
        const round = this.backgroundTasks.get(taskId)?.round ?? 1;
        const persistedState: PersistedSubagentState = {
          contract,
          persona: persona.name,
          providerProfile: model.providerProfile,
          model: model.model,
          isolation,
          ...(ctx.session.id ? { parentSessionId: ctx.session.id } : {}),
        };
        this.backgroundTasks.patchTask(taskId, {
          agent: persona.name,
          model: model.model,
          round,
          ...(childSession.id ? { childSessionID: childSession.id } : {}),
          metadata: {
            isolation,
            workspaceRoot: ctx.workspace,
            taskWorkspace: taskRoot,
            ...(record ? { worktreePath: record.worktreePath } : {}),
            subagent: persistedState,
          },
        });

        const provider = ctx.providerFactory(
          model.providerProfile,
          model.model,
        );
        const submitTool = createSubmitResultTool({
          outputSchema: contract.outputSchema,
          state,
          maxOutputBytes: this.limits(ctx).maxToolOutputBytes,
        });
        const disabledNames = new Set(
          ctx.getDisabledTools?.() ?? ctx.disabledTools ?? [],
        );
        const availableTools = (ctx.tools ?? []).filter(
          (tool) => !disabledNames.has(tool.definition.name),
        );
        const childTools = withBashEvidence(
          [
            ...filterSubagentTools(availableTools, {
              isolation,
              persona,
            }),
            submitTool,
          ],
          commands,
        );
        const childTelemetry = this.telemetry
          ? subagentTelemetryEmitter(this.telemetry)
          : undefined;
        const child = new AgentRuntime({
          provider,
          model: model.model,
          workspace: childWorkspace,
          tools: childTools,
          disabledTools: [...disabledNames],
          ...(ctx.getDisabledTools
            ? { getDisabledTools: ctx.getDisabledTools }
            : {}),
          persona,
          mode: "yolo",
          codeMode: { enabled: false },
          warming: false,
          allowWarming: false,
          backgroundTasks: null,
          foregroundShellHost: this.backgroundTasks,
          steeringQueue: steering,
          telemetry: childTelemetry,
          extensionDispatch: childExtensionDispatch(
            ctx.extensionDispatch,
          ) as any,
          limits: ctx.limits,
          web: ctx.web,
          shell: ctx.shell,
          formatter: ctx.formatter,
          supportsVision: ctx.supportsVision,
          systemPrompt: ctx.systemPrompt,
          maxTokensPerTurn: ctx.maxTokensPerTurn,
          usageLedger: this.usageLedger,
          usageSessionId: childSession.id,
          usageAttribution: {
            subagentTaskId: taskId,
            ...(ctx.session.id ? { parentSessionId: ctx.session.id } : {}),
          },
          ...(transcript
            ? {
                onEvent: (event: AgentEvent) => {
                  transcript.record(taskId, event, childSession?.id);
                },
              }
            : {}),
        });

        const runChildTurn = async (text: string): Promise<void> => {
          let next: string | undefined = text;
          while (next !== undefined) {
            await child.runAgentTurn(next, childSession!, controller.signal);
            if (controller.signal.aborted) {
              throw Object.assign(new Error("USER_CANCELLED"), {
                code: "USER_CANCELLED",
              });
            }
            const terminal = terminalSubmissionError(state);
            if (terminal) throw terminal;
            next = steering.length > 0 ? steering.shift() : undefined;
          }
        };

        throwIfAborted(controller.signal);
        await runChildTurn(prompt);
        if (!state.accepted) {
          await runChildTurn(MISSING_SUBMISSION_REMINDER);
          if (!state.accepted) {
            throw Object.assign(
              new Error("The worker did not submit a result"),
              { code: "RESULT_NOT_SUBMITTED" },
            );
          }
        }

        summary = state.submission?.summary ?? "";
        data = state.submission?.data;

        const captureCandidate = async (): Promise<void> => {
          if (baselineTreeId) {
            candidateTreeId = await this.captureTree(taskRoot);
            changedFiles = await Snapshot.files({
              from: baselineTreeId,
              to: candidateTreeId,
              workspace: taskRoot,
            });
          }
        };
        await captureCandidate();

        checks = await this.runChecks(contract.checks, {
          taskRoot,
          changedFiles,
          signal: controller.signal,
          deadline,
          maxBashTimeMs: this.limits(ctx).maxBashTimeMs,
          extensionDispatch: ctx.extensionDispatch,
          shell: ctx.shell,
        });
        if (checks.length === 0) {
          verified = false;
        } else if (checks.every((check) => check.passed)) {
          verified = true;
        } else {
          if (isolation === "worktree" && candidateTreeId) {
            await Snapshot.restoreToTree(candidateTreeId, taskRoot);
          }
          state.submission = undefined;
          state.accepted = false;
          state.rejectedCount = 0;
          state.lastRejection = undefined;
          state.terminalError = undefined;
          await runChildTurn(correctionPrompt(checks));
          if (!state.accepted) {
            throw Object.assign(
              new Error(
                "The worker did not submit a result after the correction turn",
              ),
              { code: "RESULT_NOT_SUBMITTED" },
            );
          }
          const correctedSubmission = submittedResult(state);
          summary = correctedSubmission?.summary ?? "";
          data = correctedSubmission?.data;
          await captureCandidate();
          checks = await this.runChecks(contract.checks, {
            taskRoot,
            changedFiles,
            signal: controller.signal,
            deadline,
            maxBashTimeMs: this.limits(ctx).maxBashTimeMs,
            extensionDispatch: ctx.extensionDispatch,
            shell: ctx.shell,
          });
          if (!checks.every((check) => check.passed)) {
            if (isolation === "worktree" && candidateTreeId) {
              candidateForFinalize = candidateTreeId;
              await Snapshot.restoreToTree(candidateTreeId, taskRoot);
            }
            throw Object.assign(new Error("Declared checks failed"), {
              code: "CHECKS_FAILED",
              details: { checks },
            });
          }
          verified = true;
        }

        if (steering.length > 0) {
          const next = steering.shift()!;
          await runChildTurn(next);
          const latest = submittedResult(state);
          if (latest) {
            summary = latest.summary;
            data = latest.data;
          }
          await captureCandidate();
          checks = await this.runChecks(contract.checks, {
            taskRoot,
            changedFiles,
            signal: controller.signal,
            deadline,
            maxBashTimeMs: this.limits(ctx).maxBashTimeMs,
            extensionDispatch: ctx.extensionDispatch,
            shell: ctx.shell,
          });
          verified = checks.length > 0 && checks.every((check) => check.passed);
          if (checks.length > 0 && !verified) {
            throw Object.assign(new Error("Declared checks failed"), {
              code: "CHECKS_FAILED",
              details: { checks },
            });
          }
        }

        if (isolation === "readonly") {
          const changed = baselineTreeId
            ? await Snapshot.files({
                from: baselineTreeId,
                to: await this.captureTree(ctx.workspace),
                workspace: ctx.workspace,
              })
            : manifestChanges(
                baselineManifest ?? new Map(),
                captureWorkspaceManifest(ctx.workspace),
              );
          if (changed.length > 0) {
            throw Object.assign(
              new Error(
                `Read-only subagent changed the workspace: ${changed.join(", ")}`,
              ),
              { code: "ISOLATION_VIOLATION", details: { paths: changed } },
            );
          }
        }
        completed = true;
      } finally {
        const settled = await this.settleWorkspace({
          ctx,
          plan,
          taskRoot,
          record,
          // A failed run finalizes from a fresh snapshot so partial work is
          // not lost; only an accepted candidate is the reviewed patch.
          candidateTreeId: completed ? candidateTreeId : candidateForFinalize,
          baselineTreeId,
          baselineManifest,
          changedFiles,
          verifiedUnchanged: completed && isolation === "readonly",
        });
        changedFiles = settled.changedFiles;
        diffPath = settled.diffPath;
        worktree = settled.worktree;
        warnings.push(...(settled.warnings ?? []));
      }
    } catch (error) {
      const failure = failureOf(error, {
        aborted: controller.signal.aborted,
        abortReason: controller.signal.reason,
        taskStatus: this.backgroundTasks.get(taskId)?.status,
      });
      terminalError = failure;
    } finally {
      if (childSession) {
        try {
          await childSession.flush?.();
        } catch {
          // Durability is best effort; the task record still carries lineage.
        }
        if (childSession.filePath) {
          childSession.releaseLock?.();
        } else {
          this.inMemorySessions.set(taskId, childSession);
        }
      }
    }

    const record = this.backgroundTasks.get(taskId);
    const status = this.envelopeStatus(record, terminalError);
    const usage = this.usageSummary(taskId, childSession?.id);
    const round = record?.round ?? 1;
    const lastText = childSession ? lastAssistantText(childSession) : undefined;
    const envelope: SubagentEnvelope = {
      taskId,
      status,
      round,
      agent: persona.name,
      model: model.model,
      isolation,
      summary,
      ...(data !== undefined ? { data } : {}),
      verified,
      checks,
      evidence: {
        commands,
        changedFiles: changedFiles.slice(0, MAX_CHANGED_FILES_IN_ENVELOPE),
        ...(diffPath ? { diffPath } : {}),
      },
      ...(worktree ? { worktree } : {}),
      usage,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(childSession?.id ? { childSessionId: childSession.id } : {}),
      ...(childSession?.filePath
        ? { childSessionPath: childSession.filePath }
        : {}),
      ...(lastText ? { childLastText: lastText } : {}),
      ...(terminalError ? { error: terminalError } : {}),
    };
    this.backgroundTasks.patchTask(taskId, { envelope });
    this.transcript?.setStatus(
      taskId,
      record?.status && record.status !== "running" ? record.status : status,
      childSession?.id,
    );
    const output = formatSubagentTaskOutput(envelope);
    if (terminalError) {
      throw Object.assign(new Error(terminalError.message), {
        code: terminalError.code,
        details: terminalError.details,
        output,
      });
    }
    return output;
  }

  async applyWorktree(taskId: string): Promise<BackgroundTask> {
    const task = this.backgroundTasks.get(taskId);
    if (!task || task.type !== "subagent") {
      throw new SubagentWorktreeError(
        "WORKTREE_NOT_PENDING",
        `Task ${taskId} is not a subagent task`,
      );
    }
    if (!this.worktreeService) {
      throw new SubagentWorktreeError(
        "WORKTREE_NOT_PENDING",
        "No subagent worktree service is configured",
      );
    }
    const workspaceRoot = taskWorkspace(task);
    const record = await this.worktreeService.apply(taskId, workspaceRoot);
    return this.patchWorktreeState(task, record, "applied");
  }

  async discardWorktree(taskId: string): Promise<BackgroundTask> {
    const task = this.backgroundTasks.get(taskId);
    if (!task || task.type !== "subagent") {
      throw new SubagentWorktreeError(
        "WORKTREE_NOT_PENDING",
        `Task ${taskId} is not a subagent task`,
      );
    }
    if (!this.worktreeService) {
      throw new SubagentWorktreeError(
        "WORKTREE_NOT_PENDING",
        "No subagent worktree service is configured",
      );
    }
    const record = await this.worktreeService.discard(
      taskId,
      taskWorkspace(task),
    );
    if (!record) {
      throw new SubagentWorktreeError(
        "WORKTREE_NOT_PENDING",
        `Task ${taskId} has no pending worktree`,
      );
    }
    return this.patchWorktreeState(task, record, "discarded");
  }

  /** Startup reconciliation: clean orphans go, changed ones stay pending. */
  async reconcileWorktrees(
    workspaceRoot?: string,
  ): Promise<Awaited<ReturnType<SubagentWorktreeService["reconcile"]>>> {
    return this.worktreeService
      ? this.worktreeService.reconcile(workspaceRoot)
      : [];
  }

  private patchWorktreeState(
    task: BackgroundTask,
    record: SubagentWorktreeRecord,
    state: "applied" | "discarded",
  ): BackgroundTask {
    const envelope = task.envelope
      ? {
          ...task.envelope,
          worktree: {
            state,
            path: record.worktreePath,
            ...(record.patchPath ? { patchPath: record.patchPath } : {}),
          },
        }
      : undefined;
    return (
      this.backgroundTasks.patchTask(task.id, {
        ...(envelope ? { envelope } : {}),
        metadata: { worktreeState: state },
      }) ?? task
    );
  }

  private limits(ctx: SubagentStartContext): AgentLimits {
    return { ...DEFAULT_LIMITS, ...(ctx.limits ?? {}) };
  }

  private envelopeStatus(
    record: BackgroundTask | undefined,
    terminalError: SubagentErrorShape | undefined,
  ): SubagentEnvelope["status"] {
    if (record?.status === "lost") return "lost";
    if (record?.status === "cancelled") return "cancelled";
    if (terminalError?.code === "USER_CANCELLED") return "cancelled";
    if (record?.status === "timed_out") return "failed";
    return terminalError ? "failed" : "completed";
  }

  private async captureTree(workspace: string): Promise<string> {
    const tree = await Snapshot.capture(workspace);
    if (!tree) {
      throw new SubagentWorktreeError(
        "PATCH_UNAVAILABLE",
        `Could not snapshot workspace ${workspace}`,
      );
    }
    return tree;
  }

  private async createChildSession(
    ctx: SubagentRunContext,
    plan: PreparedSubagent,
    taskRoot: string,
  ): Promise<Session> {
    const parentSession = ctx.session.id;
    if (this.sessionStore && ctx.session.filePath) {
      return this.sessionStore.create({
        id: randomUUID(),
        workspace: taskRoot,
        provider: plan.model.providerProfile,
        ...(parentSession ? { parentSession } : {}),
        role: "subagent",
      });
    }
    return new InMemorySession(
      randomUUID(),
      taskRoot,
      plan.model.providerProfile,
      {
        ...(parentSession ? { parentSession } : {}),
        role: "subagent",
      },
    );
  }

  private async runChecks(
    declared: SubagentCheck[],
    input: {
      taskRoot: string;
      changedFiles: string[];
      signal: AbortSignal;
      deadline: number;
      maxBashTimeMs: number;
      extensionDispatch?: ExtensionDispatch;
      shell?: ShellConfig;
    },
  ): Promise<SubagentCheckResult[]> {
    const results: SubagentCheckResult[] = [];
    const normalize = (path: string): string =>
      path.replace(/\\/g, "/").replace(/^\.?\//, "");
    const changed = new Set(input.changedFiles.map(normalize));
    for (const check of declared) {
      if (input.signal.aborted) {
        throw Object.assign(new Error("USER_CANCELLED"), {
          code: "USER_CANCELLED",
        });
      }
      const remaining = input.deadline - Date.now();
      if (remaining <= 0) {
        throw Object.assign(new Error("Subagent job timed out"), {
          code: "TIMEOUT",
        });
      }
      const missingPaths = (check.paths ?? []).filter(
        (path) => !changed.has(normalize(path)),
      );
      if (!check.command) {
        results.push({
          paths: check.paths,
          passed: missingPaths.length === 0,
          durationMs: 0,
          ...(missingPaths.length > 0 ? { missingPaths } : {}),
        });
        continue;
      }
      const guardPayload: {
        type: string;
        toolCallId: string;
        name: string;
        input: Record<string, unknown>;
      } = {
        type: "tool_call",
        toolCallId: `check-${results.length}`,
        name: "bash",
        input: { command: check.command },
      };
      const decisions =
        (await input.extensionDispatch?.("tool_call", guardPayload)) ?? [];
      let command =
        typeof guardPayload.input.command === "string"
          ? guardPayload.input.command
          : check.command;
      let blocked = false;
      for (const decision of decisions) {
        if (!decision || typeof decision !== "object") continue;
        const action = decision as {
          block?: unknown;
          input?: Record<string, unknown>;
        };
        if (action.block) blocked = true;
        if (action.input && typeof action.input.command === "string") {
          command = action.input.command;
        }
      }
      if (blocked) {
        results.push({
          command,
          ...(check.paths ? { paths: check.paths } : {}),
          passed: false,
          exitCode: null,
          durationMs: 0,
          output: "blocked by an extension tool_call guard",
          ...(missingPaths.length > 0 ? { missingPaths } : {}),
        });
        continue;
      }
      const outcome = await runCheckCommand(command, {
        cwd: input.taskRoot,
        signal: input.signal,
        timeoutMs: Math.min(remaining, input.maxBashTimeMs),
        shell: input.shell,
      });
      if (input.signal.aborted) {
        throw Object.assign(new Error("USER_CANCELLED"), {
          code: "USER_CANCELLED",
        });
      }
      results.push({
        command: check.command,
        ...(check.paths ? { paths: check.paths } : {}),
        passed:
          !outcome.timedOut &&
          outcome.exitCode === 0 &&
          missingPaths.length === 0,
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        output: outcome.output,
        ...(outcome.timedOut ? { timedOut: true } : {}),
        ...(missingPaths.length > 0 ? { missingPaths } : {}),
      });
    }
    return results;
  }

  private async settleWorkspace(input: {
    ctx: SubagentRunContext;
    plan: PreparedSubagent;
    taskRoot: string;
    record?: SubagentWorktreeRecord;
    candidateTreeId?: string;
    baselineTreeId?: string;
    baselineManifest?: WorkspaceManifest;
    changedFiles: string[];
    /** Readonly isolation already verified the workspace is byte-for-byte unchanged. */
    verifiedUnchanged?: boolean;
  }): Promise<{
    changedFiles: string[];
    diffPath?: string;
    worktree?: { state: "clean" | "pending"; path: string; patchPath?: string };
    warnings?: string[];
  }> {
    const { ctx, plan, taskRoot, record } = input;
    if (input.verifiedUnchanged) return { changedFiles: input.changedFiles };
    if (plan.isolation === "worktree" && record && this.worktreeService) {
      try {
        const finalized = await this.worktreeService.finalize(
          record,
          input.candidateTreeId,
        );
        if (finalized.worktree) {
          return {
            changedFiles: finalized.changedFiles,
            diffPath: finalized.worktree.patchPath,
            worktree: {
              state: "pending",
              path: finalized.worktree.worktreePath,
              ...(finalized.worktree.patchPath
                ? { patchPath: finalized.worktree.patchPath }
                : {}),
            },
          };
        }
        return {
          changedFiles: [],
          worktree: { state: "clean", path: record.worktreePath },
        };
      } catch (error) {
        if (errorCode(error) === "PATCH_UNAVAILABLE") {
          const preserved = this.worktreeService.preservePending(record);
          return {
            changedFiles: input.changedFiles,
            worktree: {
              state: "pending",
              path: preserved.worktreePath,
              ...(preserved.patchPath
                ? { patchPath: preserved.patchPath }
                : {}),
            },
            warnings: [
              `Could not capture the worktree patch: ${errorMessage(error)}`,
            ],
          };
        }
        throw error;
      }
    }

    // shared / readonly: capture the final state and keep a patch artifact.
    if (!input.baselineTreeId) {
      if (!input.baselineManifest) return { changedFiles: [] };
      const changedFiles = manifestChanges(
        input.baselineManifest,
        captureWorkspaceManifest(taskRoot),
      );
      return {
        changedFiles,
        ...(changedFiles.length > 0
          ? {
              warnings: [
                "Workspace is not a git repository; no patch artifact was written.",
              ],
            }
          : {}),
      };
    }
    const finalTree = await this.captureTree(taskRoot);
    const changedFiles = await Snapshot.files({
      from: input.baselineTreeId,
      to: finalTree,
      workspace: taskRoot,
    });
    let diffPath: string | undefined;
    const warnings: string[] = [];
    if (changedFiles.length > 0 && this.worktreeService && ctx.taskId) {
      const patch = await Snapshot.patch({
        from: input.baselineTreeId,
        to: finalTree,
        workspace: taskRoot,
        binary: true,
      });
      try {
        diffPath = this.worktreeService.writePatchArtifact(
          ctx.workspace,
          ctx.taskId,
          patch,
        );
      } catch (error) {
        warnings.push(
          `Could not write the patch artifact: ${errorMessage(error)}`,
        );
      }
    }
    return {
      changedFiles,
      ...(diffPath ? { diffPath } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  private usageSummary(
    taskId: string,
    childSessionId: string | undefined,
  ): SubagentUsageSummary {
    const records = this.usageLedger?.records ?? [];
    const summary: SubagentUsageSummary = {
      input: 0,
      output: 0,
      total: 0,
    };
    let cacheRead = 0;
    let cacheWrite = 0;
    let cost = 0;
    let priced = false;
    for (const record of records) {
      if (
        record.subagentTaskId !== taskId &&
        (!childSessionId || record.sessionId !== childSessionId)
      ) {
        continue;
      }
      summary.input += record.usage.input ?? 0;
      summary.output += record.usage.output ?? 0;
      summary.total +=
        record.usage.total ??
        (record.usage.input ?? 0) + (record.usage.output ?? 0);
      cacheRead += record.usage.cacheRead ?? 0;
      cacheWrite += record.usage.cacheWrite ?? 0;
      if (record.costUsd !== undefined) {
        priced = true;
        cost += record.costUsd;
      }
    }
    if (cacheRead > 0) summary.cacheRead = cacheRead;
    if (cacheWrite > 0) summary.cacheWrite = cacheWrite;
    if (priced) summary.costUsd = cost;
    return summary;
  }
}

function failureOf(
  error: unknown,
  state: { aborted: boolean; abortReason?: unknown; taskStatus?: string },
): SubagentErrorShape {
  if (state.aborted) {
    if (state.taskStatus === "timed_out" || state.abortReason === "timeout") {
      return { code: "TIMEOUT", message: "Subagent job timed out" };
    }
    return { code: "USER_CANCELLED", message: "Subagent was cancelled" };
  }
  return failureFrom(error);
}

async function runCheckCommand(
  command: string,
  options: {
    cwd: string;
    signal: AbortSignal;
    timeoutMs: number;
    shell?: ShellConfig;
  },
): Promise<{
  exitCode: number | null;
  durationMs: number;
  output: string;
  timedOut: boolean;
}> {
  const startedAt = Date.now();
  return new Promise((resolvePromise) => {
    const {
      shell,
      args,
      options: spawnOptions,
    } = shellInvocation(command, options.shell);
    const child = spawn(shell, args, {
      cwd: options.cwd,
      env: process.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      ...spawnOptions,
    });
    let output = "";
    let settled = false;
    let timedOut = false;
    const append = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
      if (output.length > CHECK_OUTPUT_BUFFER_BYTES) {
        output = output.slice(-CHECK_OUTPUT_BUFFER_BYTES);
      }
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const kill = (): void => {
      terminateProcessTree(child, "SIGTERM");
      setTimeout(() => terminateProcessTree(child, "SIGKILL"), 1000).unref();
    };
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      resolvePromise({
        exitCode,
        durationMs: Date.now() - startedAt,
        output: timedOut
          ? `${excerpt(output)}\n[check timed out]`.trim()
          : excerpt(output),
        timedOut,
      });
    };
    const timer = setTimeout(
      () => {
        timedOut = true;
        kill();
      },
      Math.max(1, options.timeoutMs),
    );
    const onAbort = (): void => kill();
    options.signal.addEventListener("abort", onAbort, { once: true });
    if (options.signal.aborted) kill();
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}
