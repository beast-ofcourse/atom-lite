import { z } from "zod";
import { planModeBlockMessage } from "../runtime/modes.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";

const ArgsSchema = z
  .object({
    action: z.enum(["status", "output", "wait", "cancel", "list", "start"]),
    id: z.string().optional(),
    timeoutMs: z.number().int().positive().optional(),
    kind: z.enum(["subagent", "image"]).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    title: z.string().optional(),
    description: z.string().optional(),
    path: z.string().optional(),
    model: z.string().optional(),
    agent: z.string().optional(),
  })
  .strict();

export const taskTool: Tool = {
  definition: {
    name: "task",
    description:
      "Start, query, or control background jobs. Completion notifies the session automatically, so do not poll. Use start with a kind (subagent, image) and params to launch work; shell jobs start through the bash tool with background:true and Code Mode scripts through execute with background:true — both are controlled here like any other job. status/output inspect, wait blocks with a timeout, cancel stops, and list enumerates. A wait result includes timed_out when the deadline expired.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "output", "wait", "cancel", "list", "start"],
        },
        id: { type: "string" },
        timeoutMs: { type: "integer", minimum: 1 },
        kind: {
          type: "string",
          enum: ["subagent", "image"],
        },
        params: { type: "object" },
        title: { type: "string" },
        description: { type: "string" },
        path: { type: "string" },
        model: { type: "string" },
        agent: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const parsed = ArgsSchema.safeParse(call.arguments);
    if (!parsed.success) {
      return {
        toolCallId: call.id,
        name: "task",
        content: "TOOL_ARGUMENT_INVALID: " + parsed.error.message,
        isError: true,
      };
    }
    // Defense in depth behind the executor's plan gate: direct execute()
    // callers must not launch mutating producers from plan mode either.
    if (
      ctx.mode === "plan" &&
      (parsed.data.action === "start" || parsed.data.action === "cancel")
    ) {
      return {
        toolCallId: call.id,
        name: "task",
        content: planModeBlockMessage("task"),
        isError: true,
      };
    }
    const mgr = ctx.backgroundTasks;
    if (!mgr) {
      return {
        toolCallId: call.id,
        name: "task",
        content: "BACKGROUND_TASKS_UNAVAILABLE",
        isError: true,
      };
    }
    const {
      action,
      id,
      timeoutMs,
      kind,
      params,
      title,
      description,
      path,
      model,
      agent,
    } = parsed.data;
    if (action === "start") {
      if (!kind)
        return {
          toolCallId: call.id,
          name: "task",
          content: "TOOL_ARGUMENT_INVALID: kind is required for start",
          isError: true,
        };
      if (!mgr.hasProducer(kind))
        return {
          toolCallId: call.id,
          name: "task",
          content: `NO_PRODUCER_FOR_${kind}`,
          isError: true,
        };
      const fields: Record<string, unknown> = {};
      if (title !== undefined) fields.title = title;
      if (description !== undefined) fields.description = description;
      if (path !== undefined) fields.path = path;
      if (model !== undefined) fields.model = model;
      if (agent !== undefined) fields.agent = agent;
      try {
        const job = mgr.startProducedJob(kind, params ?? {}, fields);
        return {
          toolCallId: call.id,
          name: "task",
          content: JSON.stringify({
            task_id: job.id,
            status: "running",
            outputPath: job.outputPath,
            notice:
              "Job started in the background. You will be notified when it finishes; do not poll.",
          }),
        };
      } catch (err) {
        return {
          toolCallId: call.id,
          name: "task",
          content: `COMMAND_FAILED: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    }
    if (action === "list") {
      return {
        toolCallId: call.id,
        name: "task",
        content: JSON.stringify(
          // Recovery descriptors embed launch params (Code Mode source,
          // supervised paths/tokens); list is a summary, not a replay log.
          mgr.list().map(({ output: _o, recovery: _r, ...t }) => t),
        ),
      };
    }
    const notFound = (): ToolResult => ({
      toolCallId: call.id,
      name: "task",
      content: `TASK_NOT_FOUND: no job "${id}". Jobs: ${
        mgr
          .list()
          .map((t) => t.id)
          .join(", ") || "(none)"
      }`,
      isError: true,
    });
    if (!id) {
      return {
        toolCallId: call.id,
        name: "task",
        content: "TOOL_ARGUMENT_INVALID: id is required for this action",
        isError: true,
      };
    }
    if (action === "status" || action === "output") {
      const t = mgr.get(id);
      if (!t) return notFound();
      // A running job's output changes every poll; the output action is the
      // one that asks for it. A finished job's output is final and included.
      const running = t.status === "running";
      const view =
        action === "status" && running ? { ...t, output: undefined } : t;
      return {
        toolCallId: call.id,
        name: "task",
        content: JSON.stringify(view),
      };
    }
    if (action === "cancel") {
      const t = mgr.cancel(id);
      if (!t) return notFound();
      return { toolCallId: call.id, name: "task", content: JSON.stringify(t) };
    }
    const outcome = await mgr.waitDetailed(id, timeoutMs ?? 30_000, ctx.signal);
    if (!outcome?.task) return notFound();
    const failed =
      outcome.task.status === "failed" ||
      outcome.task.status === "timed_out" ||
      outcome.task.status === "cancelled" ||
      outcome.task.status === "lost";
    return {
      toolCallId: call.id,
      name: "task",
      content: JSON.stringify({ ...outcome.task, timed_out: outcome.timedOut }),
      ...(failed ? { isError: true } : {}),
    };
  },
};
