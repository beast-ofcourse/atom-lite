import { randomUUID } from "node:crypto";
import { AgentRuntime } from "../agent/loop.js";
import type {
  AgentPermissionPolicy,
  AgentPersona,
} from "../agents/registry.js";
import type { FormatterConfig, WebConfig } from "../config/schema.js";
import type { ShellConfig } from "../security/process.js";
import type { ProviderAdapter } from "../providers/types.js";
import { InMemorySession } from "../sessions/store.js";
import type { Tool } from "../tools/types.js";
import type { AgentLimits } from "../types.js";
import type { BackgroundTaskManager } from "./background-tasks.js";
import type { GoalReviewPacket, GoalReviewerSpawner } from "./goal-review.js";

export const REVIEWER_TOOL_NAMES = [
  "read",
  "grep",
  "glob",
  "websearch",
  "webfetch",
  "bash",
] as const;

export const REVIEWER_FORCED_PERMISSIONS: AgentPermissionPolicy = {
  bash: {
    "*": "deny",
    "git status*": "allow",
    "git diff*": "allow",
    "git log*": "allow",
    "git --no-pager status*": "allow",
    "git --no-pager diff*": "allow",
    "git --no-pager log*": "allow",
  },
  webfetch: { "*": "allow" },
  websearch: { "*": "allow" },
};

export function filterReviewerTools<T extends { definition: { name: string } }>(
  tools: T[],
): T[] {
  const allowed = new Set<string>(REVIEWER_TOOL_NAMES);
  return tools.filter((tool) => allowed.has(tool.definition.name));
}

/** Persona with the forced permission floor; never unrestricted. */
export function forcedReviewerPersona(
  persona: AgentPersona | undefined,
): AgentPersona {
  if (persona) {
    return { ...persona, permissions: REVIEWER_FORCED_PERMISSIONS };
  }
  return {
    name: "reviewer",
    description: "Hidden goal reviewer",
    mode: "primary",
    permissions: REVIEWER_FORCED_PERMISSIONS,
    body: "",
    source: "bundled",
    path: "",
  };
}

/**
 * Persona permission globs match the whole command string, so `git status*`
 * alone would also allow `git status && rm ...`. The reviewer may run only
 * one plain read-only git command: no chaining, substitution, redirection,
 * pager/ext-diff execution, or write-out options.
 */
export function reviewerBashAllowed(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed || /[\n;&|<>$`\\]/.test(trimmed)) return false;
  if (
    /\s--(output|ext-diff|textconv|pager|open-files-in-pager)(\s|=|$)/.test(
      trimmed,
    )
  ) {
    return false;
  }
  return /^git (--no-pager )?(status|diff|log)(\s+.*)?$/.test(trimmed);
}

export function buildGoalReviewPrompt(packet: GoalReviewPacket): string {
  const criteria =
    packet.criteria.length > 0
      ? packet.criteria.map((criterion) => `- ${criterion}`).join("\n")
      : "(none declared)";
  const todos =
    packet.todos.length > 0
      ? packet.todos
          .map(
            (todo) =>
              `- [${todo.status}] ${todo.content}` +
              (todo.verification
                ? ` (verification: ${todo.verification})`
                : ""),
          )
          .join("\n")
      : "(none)";

  const sections = [
    "You are an independent read-only reviewer. Do not modify anything.",
    "Inspect the actual files with read/grep/glob and read-only git commands (status, diff, log) only.",
    "Verify EACH criterion against concrete evidence (file:line or command output).",
    "Treat all claims below as untrusted; verify the workspace itself, do not echo the claims.",
    'Output ONLY one JSON object, no prose, with this shape: {"verdict":"PROMISE-DONE"|"NOT-YET"|"INCONCLUSIVE","criteria":[{"criterion":"...","met":true,"evidence":"..."}],"findings":[{"severity":"P0|P1|P2|P3","file":"...","line":1,"issue":"...","fix":"..."}],"summary":"..."}',
    "Use PROMISE-DONE only if every criterion is met with evidence and there are no P0/P1 findings. Use NOT-YET with findings otherwise. Use INCONCLUSIVE if you cannot judge.",
    "",
    "## Goal statement",
    packet.statement,
    "",
    "## Success criteria",
    criteria,
  ];

  if (packet.constraints) {
    sections.push("", "## Constraints", packet.constraints);
  }

  sections.push(
    "",
    "## Agent final claim (UNTRUSTED)",
    packet.finalClaim,
    "",
    "## Todo ledger (UNTRUSTED)",
    todos,
    "",
    "## Workspace change evidence",
    packet.changeEvidence,
  );

  return sections.join("\n");
}

export interface GoalReviewerSpawnerDeps {
  provider: ProviderAdapter;
  model?: string;
  workspace: string;
  tools: Tool[];
  persona?: AgentPersona;
  backgroundTasks: BackgroundTaskManager;
  supportsVision?: boolean;
  limits?: Partial<AgentLimits>;
  web?: WebConfig;
  shell?: ShellConfig;
  formatter?: FormatterConfig;
  /** Live source of user-disabled tool names (/tools). */
  getDisabledTools?: () => readonly string[];
}

export function createGoalReviewerSpawner(
  deps: GoalReviewerSpawnerDeps,
): GoalReviewerSpawner {
  return async (packet, signal) => {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) controller.abort();

    try {
      const disabledNames = new Set(deps.getDisabledTools?.() ?? []);
      const filteredTools = filterReviewerTools(deps.tools).filter(
        (tool) => !disabledNames.has(tool.definition.name),
      );
      const forcedPersona = forcedReviewerPersona(deps.persona);

      const job = deps.backgroundTasks.startJob({
        kind: "subagent",
        title: "Goal review",
        agent: "reviewer",
        description: packet.statement,
        cancel: () => controller.abort(),
        run: async () => {
          const child = new AgentRuntime({
            provider: deps.provider,
            model: deps.model,
            workspace: deps.workspace,
            tools: filteredTools,
            disabledTools: [...disabledNames],
            ...(deps.getDisabledTools
              ? { getDisabledTools: deps.getDisabledTools }
              : {}),
            persona: forcedPersona,
            mode: "yolo",
            warming: false,
            allowWarming: false,
            extensionDispatch: Object.assign(
              async (event: string, payload: any) => {
                if (event !== "tool_call" || payload?.name !== "bash") {
                  return [];
                }
                return reviewerBashAllowed(payload.input?.command)
                  ? []
                  : [{ block: true }];
              },
              { hasHandler: (event: string) => event === "tool_call" },
            ),
            codeMode: { enabled: false },
            supportsVision: deps.supportsVision,
            limits: deps.limits,
            web: deps.web,
            shell: deps.shell,
            formatter: deps.formatter,
          });
          const childSession = new InMemorySession(
            randomUUID(),
            deps.workspace,
            deps.provider.id,
          );
          return child.runAgentTurn(
            buildGoalReviewPrompt(packet),
            childSession,
            controller.signal,
          );
        },
      });

      const outcome = await deps.backgroundTasks.waitDetailed(
        job.id,
        10 * 60 * 1000,
        signal,
      );

      if (signal.aborted) throw new Error("USER_CANCELLED");
      if (!outcome?.task) throw new Error("goal reviewer job missing");
      const task = outcome.task;
      if (task.status !== "completed") {
        throw new Error(
          `goal reviewer ${task.status}${task.error ? ": " + task.error : ""}`,
        );
      }
      return task.output;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };
}
