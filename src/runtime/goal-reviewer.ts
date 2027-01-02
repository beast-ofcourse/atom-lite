import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AgentRuntime } from "../agent/loop.js";
import type {
  AgentPermissionPolicy,
  AgentPersona,
} from "../agents/registry.js";
import type { FormatterConfig, WebConfig } from "../config/schema.js";
import type { ShellConfig } from "../security/process.js";
import type { ProviderAdapter } from "../providers/types.js";
import { InMemorySession } from "../sessions/store.js";
import type { Tool, ToolContext, ToolResult } from "../tools/types.js";
import type { AgentLimits, ToolCall } from "../types.js";
import type { BackgroundTaskManager } from "./background-tasks.js";
import type { GoalReviewPacket, GoalReviewerSpawner } from "./goal-review.js";

export const REVIEWER_TOOL_NAMES = ["read", "grep", "glob", "bash"] as const;
export const REVIEWER_WEB_TOOL_NAMES = ["websearch", "webfetch"] as const;
export const SUBMIT_VERDICT_TOOL_NAME = "submit_verdict";
export const DEFAULT_REVIEWER_TIMEOUT_SEC = 300;

export const REVIEWER_FORCED_PERMISSIONS: AgentPermissionPolicy = {
  bash: { "*": "allow" },
  webfetch: { "*": "allow" },
  websearch: { "*": "allow" },
};

export const REVIEWER_SYSTEM_INSTRUCTIONS = [
  "You are an independent, read-only goal verification reviewer operating in a fresh context.",
  "Use CodeMode (`execute`) to batch workspace exploration — read multiple files, search symbols with `grep`/`glob`, and inspect read-only git state (`bash` allows ONLY `git status`, `git diff`, `git log`, `git show`, `git rev-parse`) in compact scripts rather than slow one-by-one tool calls.",
  "Treat the main agent's final claim and criteria notes as UNTRUSTED; treat Tier-1 runtime check outputs (when included) as TRUSTED evidence.",
  "Verify every declared success criterion against concrete workspace evidence (file:line or trusted check output). Check constraints and look for P0/P1 regressions.",
  `When finished, call the \`${SUBMIT_VERDICT_TOOL_NAME}\` tool exactly once with your structured verdict (use each criterion's \`id\` when provided).`,
].join("\n");

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
]);

const FORBIDDEN_GIT_FLAGS = new Set([
  "-c",
  "-C",
  "-p",
  "--paginate",
  "--bare",
  "--config-env",
  "--exec-path",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--no-index",
  "--output",
  "--ext-diff",
  "--textconv",
  "--pager",
  "--open-files-in-pager",
  "--write",
  "--fix",
]);

/**
 * Split a single command into dequoted shell words, or return null when it
 * contains unclosed quotes or shell syntax the reviewer must not use
 * (operators, redirection, substitutions, grouping, escapes, newlines).
 */
function reviewerShellWords(command: string): string[] | null {
  const words: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (const char of command) {
    if (
      char === "\n" ||
      char === "\r" ||
      char === "\0" ||
      char === "\\" ||
      char === "$" ||
      char === "`"
    ) {
      return null;
    }
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      inToken = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      inToken = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (inToken) {
        words.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if ("!;&|<>(){}".includes(char)) return null;
    current += char;
    inToken = true;
  }
  if (quote) return null;
  if (inToken) words.push(current);
  return words;
}

/**
 * Strict read-only git allowlist for the independent goal reviewer.
 * Only `git [--no-pager] (status|diff|log|show|rev-parse) ...` with no shell
 * chaining, redirection, substitutions, env prefixes, or config/output flags is
 * permitted. Executable project tests/builds run in Tier-1 deterministic checks.
 */
export function reviewerBashAllowed(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  const tokens = reviewerShellWords(trimmed);
  if (!tokens || tokens.length < 2) return false;

  // Reject inline environment overrides (e.g. GIT_PAGER=... or FOO=1 git ...).
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!)) return false;

  const binary = (tokens[0]!.split("/").pop() ?? "").toLowerCase();
  if (binary !== "git" && binary !== "git.exe") return false;

  let index = 1;
  while (index < tokens.length && tokens[index] === "--no-pager") {
    index++;
  }
  const subcommand = tokens[index];
  if (!subcommand || !ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    return false;
  }

  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    const lower = token.toLowerCase();
    if (FORBIDDEN_GIT_FLAGS.has(token) || FORBIDDEN_GIT_FLAGS.has(lower)) {
      return false;
    }
    const eqIdx = token.indexOf("=");
    if (
      eqIdx > 0 &&
      (FORBIDDEN_GIT_FLAGS.has(token.slice(0, eqIdx)) ||
        FORBIDDEN_GIT_FLAGS.has(lower.slice(0, eqIdx)))
    ) {
      return false;
    }
    // Reject short-flag bundled -c<key>=<val>, -C<dir>, or pre-subcommand -p.
    if (/^-[cC].+/.test(token)) return false;
  }

  return true;
}

/**
 * Wrap the `bash` tool directly so the strict read-only git allowlist is
 * enforced identically for BOTH direct tool calls AND CodeMode `execute` calls,
 * and sanitize pager/external-diff environment variables before execution.
 */
function wrapReviewerBashTool(bashTool: Tool): Tool {
  return {
    ...bashTool,
    exposure: "direct",
    definition: {
      ...bashTool.definition,
      description:
        "Read-only git inspection for goal review. Only `git [--no-pager] status|diff|log|show|rev-parse` is permitted.",
    },
    async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
      const args = (call.arguments ?? {}) as Record<string, unknown>;
      const cmd = args.command;
      if (!reviewerBashAllowed(cmd)) {
        return {
          toolCallId: call.id,
          name: call.name,
          content:
            "REVIEWER_BASH_BLOCKED: only read-only git commands (status, diff, log, show, rev-parse) without shell operators or config/output flags are allowed.",
          isError: true,
        };
      }
      // Neutralize any repo-local or inherited pager / external diff helpers.
      const sanitizedCommand =
        process.platform === "win32"
          ? String(cmd).trim()
          : `GIT_PAGER=cat PAGER=cat GIT_EXTERNAL_DIFF= GIT_CONFIG_NOSYSTEM=1 ${String(cmd).trim()}`;
      return bashTool.execute(
        {
          ...call,
          arguments: { ...args, command: sanitizedCommand },
        },
        ctx,
      );
    },
  };
}

export function filterReviewerTools(
  tools: Tool[],
  opts?: { allowWeb?: boolean },
): Tool[] {
  const allowed = new Set<string>(REVIEWER_TOOL_NAMES);
  if (opts?.allowWeb) {
    for (const name of REVIEWER_WEB_TOOL_NAMES) allowed.add(name);
  }
  return tools
    .filter((tool) => allowed.has(tool.definition.name))
    .map((tool) => {
      if (tool.definition.name === "bash") {
        return wrapReviewerBashTool(tool);
      }
      return tool.exposure === "deferred" || tool.exposure === "codemode"
        ? { ...tool, exposure: "direct" as const }
        : tool;
    });
}

export function forcedReviewerPersona(
  persona: AgentPersona | undefined,
): AgentPersona {
  if (persona) {
    const body = persona.body
      ? `${REVIEWER_SYSTEM_INSTRUCTIONS}\n\n${persona.body}`
      : REVIEWER_SYSTEM_INSTRUCTIONS;
    return { ...persona, permissions: REVIEWER_FORCED_PERMISSIONS, body };
  }
  return {
    name: "reviewer",
    description:
      "Independent read-only goal reviewer with CodeMode exploration",
    mode: "primary",
    permissions: REVIEWER_FORCED_PERMISSIONS,
    body: REVIEWER_SYSTEM_INSTRUCTIONS,
    source: "bundled",
    path: "",
  };
}

const VerdictToolArgsSchema = z
  .object({
    verdict: z.enum(["PROMISE-DONE", "NOT-YET", "INCONCLUSIVE"]),
    criteria: z
      .array(
        z.object({
          id: z.string().optional(),
          criterion: z.string().optional(),
          met: z.boolean(),
          evidence: z.string(),
        }),
      )
      .default([]),
    findings: z
      .array(
        z.object({
          severity: z.enum(["P0", "P1", "P2", "P3"]),
          file: z.string().optional(),
          line: z.number().int().positive().optional(),
          issue: z.string(),
          fix: z.string().optional(),
        }),
      )
      .default([]),
    summary: z.string(),
  })
  .strict();

function createSubmitVerdictTool(
  onSubmit: (verdict: z.infer<typeof VerdictToolArgsSchema>) => void,
): Tool {
  return {
    exposure: "model-only",
    definition: {
      name: SUBMIT_VERDICT_TOOL_NAME,
      description:
        "Submit the final structured goal verification verdict. Call once after inspecting the workspace.",
      parameters: {
        type: "object",
        properties: {
          verdict: {
            type: "string",
            enum: ["PROMISE-DONE", "NOT-YET", "INCONCLUSIVE"],
          },
          criteria: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                criterion: { type: "string" },
                met: { type: "boolean" },
                evidence: { type: "string" },
              },
              required: ["met", "evidence"],
            },
          },
          findings: {
            type: "array",
            items: {
              type: "object",
              properties: {
                severity: {
                  type: "string",
                  enum: ["P0", "P1", "P2", "P3"],
                },
                file: { type: "string" },
                line: { type: "number" },
                issue: { type: "string" },
                fix: { type: "string" },
              },
              required: ["severity", "issue"],
            },
          },
          summary: { type: "string" },
        },
        required: ["verdict", "criteria", "findings", "summary"],
        additionalProperties: false,
      },
    },
    async execute(call: ToolCall): Promise<ToolResult> {
      const parsed = VerdictToolArgsSchema.safeParse(call.arguments);
      if (!parsed.success) {
        return {
          toolCallId: call.id,
          name: SUBMIT_VERDICT_TOOL_NAME,
          content: `VERDICT_SCHEMA_INVALID: ${parsed.error.message}`,
          isError: true,
        };
      }
      onSubmit(parsed.data);
      return {
        toolCallId: call.id,
        name: SUBMIT_VERDICT_TOOL_NAME,
        content: JSON.stringify({
          recorded: true,
          verdict: parsed.data.verdict,
        }),
      };
    },
  };
}

export function buildGoalReviewPrompt(packet: GoalReviewPacket): string {
  const criteria =
    packet.criteriaItems && packet.criteriaItems.length > 0
      ? packet.criteriaItems
          .map(
            (item) =>
              `- [${item.id}] ${item.text}${item.check ? ` (deterministic check: \`${item.check}\`, status: ${item.status ?? "pending"})` : ""}`,
          )
          .join("\n")
      : packet.criteria.length > 0
        ? packet.criteria.map((criterion) => `- ${criterion}`).join("\n")
        : "(none declared)";

  const sections = [
    "You are an independent read-only reviewer. Do not modify source files or git state.",
    "Use CodeMode (`execute`) to batch file reads, grep/glob searches, and read-only git inspection (`git status`, `git diff`, `git log`, `git show`, `git rev-parse`) efficiently.",
    "Verify EACH criterion against concrete workspace evidence (file:line or trusted runtime check output).",
    "Treat the agent's final claim and criteria notes below as UNTRUSTED; verify the workspace itself.",
    `Submit your verdict by calling the \`${SUBMIT_VERDICT_TOOL_NAME}\` tool (or, if unavailable, output ONLY one JSON object with no prose): {"verdict":"PROMISE-DONE"|"NOT-YET"|"INCONCLUSIVE","criteria":[{"id":"c1","criterion":"...","met":true,"evidence":"..."}],"findings":[{"severity":"P0|P1|P2|P3","file":"...","line":1,"issue":"...","fix":"..."}],"summary":"..."}`,
    "Use PROMISE-DONE only if every criterion is met with concrete evidence and there are no P0/P1 findings. Use NOT-YET with actionable findings otherwise. Use INCONCLUSIVE if you cannot judge.",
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

  if (packet.checkResults && packet.checkResults.length > 0) {
    sections.push(
      "",
      "## Deterministic runtime checks (TRUSTED)",
      ...packet.checkResults.map((c) => {
        const status = c.passed
          ? `PASS (exit 0, ${c.durationMs}ms)`
          : `FAIL (exit ${c.exitCode ?? "null"}${c.timedOut ? ", timed out" : ""}, ${c.durationMs}ms)`;
        return `- [${c.criterionId}] ${c.criterionText} — \`${c.command}\`: ${status}${c.outputTail ? `\n  Output tail: ${c.outputTail.slice(0, 600)}` : ""}`;
      }),
    );
  }

  if (packet.previousFindings && packet.previousFindings.length > 0) {
    sections.push(
      "",
      `## Prior round findings to verify resolved (round ${(packet.round ?? 2) - 1})`,
      ...packet.previousFindings.map((f) => {
        const where = f.file
          ? `${f.file}${f.line ? `:${f.line}` : ""}`
          : "workspace";
        return `- [${f.severity}] ${where}: ${f.issue}${f.fix ? ` (expected fix: ${f.fix})` : ""}`;
      }),
    );
  }

  sections.push("", "## Agent final claim (UNTRUSTED)", packet.finalClaim);

  if (
    packet.criteriaEvidence &&
    Object.keys(packet.criteriaEvidence).length > 0
  ) {
    sections.push(
      "",
      "## Agent per-criterion notes (UNTRUSTED)",
      ...Object.entries(packet.criteriaEvidence).map(
        ([k, v]) => `- ${k}: ${v}`,
      ),
    );
  }

  sections.push("", "## Workspace change evidence", packet.changeEvidence);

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
  /** Reviewer timeout in seconds (default 300). */
  timeoutSec?: number;
  /** Allow websearch/webfetch for reviewer (default false). */
  allowWeb?: boolean;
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
      // Ensure reviewer can always use CodeMode `execute` even if user toggled it off.
      disabledNames.delete("execute");
      disabledNames.delete(SUBMIT_VERDICT_TOOL_NAME);

      let submittedVerdict: z.infer<typeof VerdictToolArgsSchema> | null = null;
      const submitVerdictTool = createSubmitVerdictTool((verdict) => {
        submittedVerdict = verdict;
      });

      const filteredTools = [
        ...filterReviewerTools(deps.tools, { allowWeb: deps.allowWeb }).filter(
          (tool) => !disabledNames.has(tool.definition.name),
        ),
        submitVerdictTool,
      ];
      const forcedPersona = forcedReviewerPersona(deps.persona);
      const timeoutMs =
        Math.max(15, deps.timeoutSec ?? DEFAULT_REVIEWER_TIMEOUT_SEC) * 1000;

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
            // Enable CodeMode over the filtered read-only toolset for fast batch exploration,
            // while keeping direct read-only tools and submit_verdict accessible.
            codeMode: { enabled: true, mode: "direct" },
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
        timeoutMs,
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
      // Prefer structured submit_verdict tool capture; fall back to raw text output.
      if (submittedVerdict) {
        return JSON.stringify(submittedVerdict);
      }
      return task.output;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };
}
