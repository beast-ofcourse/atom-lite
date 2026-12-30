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
  bash: { "*": "allow" },
  webfetch: { "*": "allow" },
  websearch: { "*": "allow" },
};

export function filterReviewerTools(tools: Tool[]): Tool[] {
  const allowed = new Set<string>(REVIEWER_TOOL_NAMES);
  return tools
    .filter((tool) => allowed.has(tool.definition.name))
    .map((tool) =>
      tool.exposure === "deferred" || tool.exposure === "codemode"
        ? { ...tool, exposure: "direct" as const }
        : tool,
    );
}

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

const REVIEWER_BLOCKED_COMMANDS = new Set([
  "rm",
  "rmdir",
  "mv",
  "cp",
  "chmod",
  "chown",
  "chgrp",
  "dd",
  "tee",
  "touch",
  "truncate",
  "shred",
  "kill",
  "pkill",
  "killall",
  "sudo",
  "doas",
  "eval",
  "exec",
  "xargs",
  "sh",
  "bash",
  "zsh",
  "dash",
  "curl",
  "wget",
  "ssh",
  "scp",
  "rsync",
  "command",
  "builtin",
  "env",
  "time",
  "nice",
  "nohup",
  "setsid",
  "stdbuf",
  "busybox",
  "coproc",
]);

const REVIEWER_BLOCKED_SUBCOMMANDS = new Set([
  "i",
  "un",
  "up",
  "add",
  "remove",
  "install",
  "ci",
  "uninstall",
  "update",
  "publish",
  "pack",
  "link",
  "unlink",
  "clean",
  "format",
  "release",
  "deploy",
]);

/**
 * Persona permission globs match the whole command string, so a broad allow
 * cannot stop `npm test && rm -rf .`. The reviewer may run one verification
 * command without chaining, redirection, or substitution, and without
 * destructive or state-changing tools. Test and build scripts can still have
 * side effects, so this is a guard, not a sandbox.
 */
/**
 * Split a single command into dequoted shell words, or return null when it
 * contains quoting that does not close or shell syntax the reviewer must not
 * use (operators, substitutions, grouping, escapes).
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

export function reviewerBashAllowed(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  const tokens = reviewerShellWords(trimmed);
  if (!tokens || tokens.length === 0) return false;
  let index = 0;
  while (
    index < tokens.length &&
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])
  ) {
    index++;
  }
  if (index >= tokens.length) return false;
  const argv = tokens.slice(index);
  if (
    argv.some((token) =>
      /^--(output|ext-diff|textconv|pager|open-files-in-pager|write|fix)(=|$)/.test(
        token,
      ),
    )
  ) {
    return false;
  }
  const binary = argv[0].split("/").pop() ?? "";
  if (
    (binary === "sed" || binary === "perl") &&
    argv.slice(1).some((token) => /^-(i|--in-place)/.test(token))
  ) {
    return false;
  }
  if (binary === "git") {
    const rest = argv.slice(1);
    const action = rest[0] === "--no-pager" ? rest[1] : rest[0];
    return action === "status" || action === "diff" || action === "log";
  }
  if (REVIEWER_BLOCKED_COMMANDS.has(binary)) return false;

  const args = argv.slice(1).filter((token) => !token.startsWith("-"));
  const sub = args[0] ?? "";
  if (REVIEWER_BLOCKED_SUBCOMMANDS.has(sub)) return false;
  if (
    (sub === "run" || sub === "exec") &&
    REVIEWER_BLOCKED_SUBCOMMANDS.has(args[1] ?? "")
  ) {
    return false;
  }
  return true;
}

export function buildGoalReviewPrompt(packet: GoalReviewPacket): string {
  const criteria =
    packet.criteria.length > 0
      ? packet.criteria.map((criterion) => `- ${criterion}`).join("\n")
      : "(none declared)";

  const sections = [
    "You are an independent reviewer. Do not modify source files or git state.",
    "Inspect files with read/grep/glob and read-only git commands (status, diff, log).",
    "If the project has an existing test, typecheck, or build command, run the relevant one with bash and cite the command and its result as evidence. Otherwise proceed with reading and static verification.",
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
