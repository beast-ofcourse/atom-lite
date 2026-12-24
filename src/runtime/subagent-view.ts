import type { BackgroundTask } from "./background-tasks.js";

export interface SubagentView {
  id: string;
  title?: string;
  description?: string;
  agent?: string;
  model?: string;
  status: BackgroundTask["status"];
  startedAt: number;
  elapsedMs: number;
  childSessionID?: string;
  worktreeState?: "clean" | "pending" | "applied" | "discarded";
  summary?: string;
  errorCode?: string;
}

export const MAX_SUBAGENT_VIEWS = 8;

export function subagentView(
  task: BackgroundTask,
  now = Date.now(),
): SubagentView {
  const envelope = task.envelope;
  return {
    id: task.id,
    ...(task.title !== undefined ? { title: task.title } : {}),
    ...(task.description !== undefined
      ? { description: task.description }
      : {}),
    ...(task.agent !== undefined ? { agent: task.agent } : {}),
    ...(task.model !== undefined ? { model: task.model } : {}),
    status: task.status,
    startedAt: task.startedAt,
    elapsedMs: task.durationMs ?? Math.max(0, now - task.startedAt),
    ...(task.childSessionID !== undefined
      ? { childSessionID: task.childSessionID }
      : {}),
    ...(envelope?.worktree?.state !== undefined
      ? { worktreeState: envelope.worktree.state }
      : {}),
    ...(envelope?.summary ? { summary: envelope.summary } : {}),
    ...((envelope?.error?.code ?? task.error)
      ? { errorCode: envelope?.error?.code ?? task.error }
      : {}),
  };
}

export function subagentViews(
  tasks: BackgroundTask[],
  now = Date.now(),
): SubagentView[] {
  const running: BackgroundTask[] = [];
  const finished: BackgroundTask[] = [];
  for (const task of tasks) {
    if (task.type !== "subagent") continue;
    (task.status === "running" ? running : finished).push(task);
  }
  running.sort((a, b) => a.startedAt - b.startedAt);
  finished.sort((a, b) => b.startedAt - a.startedAt);
  return [...running, ...finished]
    .slice(0, MAX_SUBAGENT_VIEWS)
    .map((task) => subagentView(task, now));
}
