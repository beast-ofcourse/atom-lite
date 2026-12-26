import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { userConfigDir } from "../config/paths.js";
import type { BackgroundTaskManager } from "./background-tasks.js";
import type {
  SubagentCoordinator,
  SubagentCoordinatorDeps,
  SubagentRunContext,
} from "./subagent-coordinator.js";
import type { SubagentWorktreeLost } from "./subagent-worktree.js";

export interface LazySubagents {
  reconcileWorktrees(workspaceRoot?: string): Promise<SubagentWorktreeLost[]>;
}

function hasPendingWorktrees(workspaceRoot?: string): boolean {
  const registryPath = join(
    userConfigDir(),
    "subagent-worktrees",
    "registry.json",
  );
  try {
    const raw: unknown = JSON.parse(readFileSync(registryPath, "utf8"));
    if (!Array.isArray(raw)) return false;
    const root = workspaceRoot ? resolve(workspaceRoot) : undefined;
    return raw.some((record) => {
      if (!record || typeof record !== "object") return false;
      const entry = record as { state?: unknown; workspaceRoot?: unknown };
      if (entry.state === "applied" || entry.state === "discarded")
        return false;
      return (
        root === undefined ||
        (typeof entry.workspaceRoot === "string" &&
          resolve(entry.workspaceRoot) === root)
      );
    });
  } catch {
    return false;
  }
}

/**
 * Defers the subagent coordinator (and its typebox/worktree/git imports) until
 * a subagent is started or a pending worktree needs reconciliation.
 */
export function registerLazySubagents(
  manager: BackgroundTaskManager,
  deps: SubagentCoordinatorDeps,
): LazySubagents {
  let coordinatorPromise: Promise<SubagentCoordinator> | undefined;
  let requireStartContext: ((value: unknown) => unknown) | undefined;

  const load = (): Promise<SubagentCoordinator> => {
    coordinatorPromise ??= (async () => {
      const [coordinatorModule, worktreeModule] = await Promise.all([
        import("./subagent-coordinator.js"),
        import("./subagent-worktree.js"),
      ]);
      requireStartContext = coordinatorModule.requireStartContext;
      const coordinator = new coordinatorModule.SubagentCoordinator({
        ...deps,
        worktreeService:
          deps.worktreeService ?? new worktreeModule.SubagentWorktreeService(),
      });
      coordinatorModule.registerSubagentCoordinator(manager, coordinator);
      return coordinator;
    })();
    return coordinatorPromise;
  };

  manager.registerProducer(
    "subagent",
    async (params, registerCancel, fields, context) => {
      const coordinator = await load();
      const start = requireStartContext!(context) as SubagentRunContext;
      if (typeof start.taskId !== "string") {
        throw Object.assign(new Error("Subagent task id is missing"), {
          code: "SUBAGENT_START_CONTEXT_MISSING",
        });
      }
      return coordinator.run(start, params, fields ?? {}, registerCancel);
    },
    async (params, fields, context) => {
      const coordinator = await load();
      await coordinator.preflight(
        requireStartContext!(context) as SubagentRunContext,
        params,
        fields ?? {},
      );
    },
  );
  manager.registerControl("subagent", {
    apply: async (id) => (await load()).applyWorktree(id),
    discard: async (id) => (await load()).discardWorktree(id),
    followup: async (id, input) =>
      (await load()).followup(id, {
        prompt: input.prompt,
        ...(input.agent !== undefined ? { agent: input.agent } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.context ? { context: input.context as never } : {}),
      }),
  });

  return {
    reconcileWorktrees(
      workspaceRoot?: string,
    ): Promise<SubagentWorktreeLost[]> {
      if (!hasPendingWorktrees(workspaceRoot)) return Promise.resolve([]);
      return load().then((coordinator) =>
        coordinator.reconcileWorktrees(workspaceRoot),
      );
    },
  };
}
