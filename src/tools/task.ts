import { z } from "zod";
import { planModeBlockMessage } from "../runtime/modes.js";
import { errorCode, errorMessage } from "../runtime/error-info.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";

const TASK_ACTIONS = [
  "status",
  "output",
  "wait",
  "cancel",
  "list",
  "start",
  "apply",
  "discard",
  "followup",
] as const;

const ArgsSchema = z
  .object({
    action: z.enum(TASK_ACTIONS),
    id: z.string().optional(),
    timeoutMs: z.number().int().positive().nullable().optional(),
    kind: z.enum(["subagent", "image"]).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    title: z.string().optional(),
    description: z.string().optional(),
    path: z.string().optional(),
    model: z.string().optional(),
    agent: z.string().optional(),
    prompt: z.string().optional(),
  })
  .strict();

const IMAGE_PARAM_KEYS = new Set(["command", "path"]);

function errorResult(call: ToolCall, error: unknown): ToolResult {
  const message = errorMessage(error);
  const code = errorCode(error);
  return {
    toolCallId: call.id,
    name: "task",
    content:
      code !== undefined ? `${code}: ${message}` : `COMMAND_FAILED: ${message}`,
    isError: true,
  };
}

function invalid(call: ToolCall, message: string): ToolResult {
  return {
    toolCallId: call.id,
    name: "task",
    content: `TOOL_ARGUMENT_INVALID: ${message}`,
    isError: true,
  };
}

/**
 * A produced job consumes only its own fields. Shared top-level labels are
 * generic, but a producer-specific alias on the wrong kind is a typo the
 * caller must see rather than an ignored value.
 */
function kindFieldError(
  call: ToolCall,
  kind: "subagent" | "image",
  fields: { agent?: string; model?: string; path?: string },
  params: Record<string, unknown>,
): ToolResult | undefined {
  if (kind === "image") {
    for (const field of ["agent", "model", "path"] as const) {
      if (fields[field] !== undefined) {
        return invalid(call, `"${field}" is not consumed by kind "image"`);
      }
    }
    const extra = Object.keys(params).filter(
      (key) => !IMAGE_PARAM_KEYS.has(key),
    );
    if (extra.length > 0) {
      return invalid(
        call,
        `kind "image" does not consume params.${extra.join(", params.")}`,
      );
    }
  }
  return undefined;
}

export const taskTool: Tool = {
  definition: {
    name: "task",
    description:
      "Start, query, or control background jobs. Completion notifies the session automatically, so do not poll. Use start with a kind (subagent, image), params, and optional timeoutMs (positive int, or null for no timeout) to launch work; shell jobs start through the bash tool with background:true and Code Mode scripts through execute with background:true — both are controlled here like any other job. status/output inspect, wait blocks with a timeout, cancel stops, apply/discard land or drop a pending subagent worktree, followup sends another prompt to a subagent by task id or child session id (queued while it runs, otherwise starts a new round with the same conversation), and list enumerates. Each subagent round notifies the session with its result. A wait result includes timed_out when the deadline expired.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...TASK_ACTIONS],
        },
        id: { type: "string" },
        timeoutMs: {
          anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }],
          description:
            "start: job wall-clock timeout in ms, or null for no timeout; wait: wait budget in ms",
        },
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
        prompt: {
          type: "string",
          description: "followup: follow-up prompt for the subagent",
        },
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
      prompt,
    } = parsed.data;
    // Defense in depth behind the executor's plan gate: direct execute()
    // callers must not launch or land mutating producers from plan mode.
    if (
      ctx.mode === "plan" &&
      (action === "start" ||
        action === "cancel" ||
        action === "apply" ||
        action === "discard" ||
        action === "followup")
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
    if (action === "start") {
      if (!kind) return invalid(call, "kind is required for start");
      if (!mgr.hasProducer(kind)) {
        return {
          toolCallId: call.id,
          name: "task",
          content: `NO_PRODUCER_FOR_${kind}`,
          isError: true,
        };
      }
      const jobParams = params ?? {};
      const kindError = kindFieldError(
        call,
        kind,
        { agent, model, path },
        jobParams,
      );
      if (kindError) return kindError;
      const fields: Record<string, unknown> = {};
      if (title !== undefined) fields.title = title;
      if (description !== undefined) fields.description = description;
      if (path !== undefined) fields.path = path;
      if (model !== undefined) fields.model = model;
      if (agent !== undefined) fields.agent = agent;
      // Captured at call time: a later session or model switch must not
      // retarget the job.
      const context = ctx.captureProducerContext?.();
      try {
        await mgr.preflightProducedJob(kind, jobParams, fields, context);
        const job = mgr.startProducedJob(kind, jobParams, fields, context, {
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return {
          toolCallId: call.id,
          name: "task",
          content: JSON.stringify({
            task_id: job.id,
            status: "running",
            outputPath: job.outputPath,
            timeoutMs: job.timeoutMs ?? null,
            notice:
              "Job started in the background. You will be notified when it finishes; do not poll.",
          }),
        };
      } catch (err) {
        return errorResult(call, err);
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
    if (action === "followup") {
      if (!id) return invalid(call, "id is required for followup");
      if (!prompt || !prompt.trim()) {
        return invalid(call, "prompt is required for followup");
      }
      const control = mgr.controlFor("subagent");
      const handler = control?.followup;
      if (!handler) {
        return {
          toolCallId: call.id,
          name: "task",
          content: "JOB_CONTROL_UNAVAILABLE",
          isError: true,
        };
      }
      const context = ctx.captureProducerContext?.();
      try {
        const updated = await handler(id, {
          prompt,
          ...(agent !== undefined ? { agent } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(context ? { context } : {}),
        });
        return {
          toolCallId: call.id,
          name: "task",
          content: JSON.stringify(updated),
        };
      } catch (err) {
        return errorResult(call, err);
      }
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
      return invalid(call, "id is required for this action");
    }
    if (action === "apply" || action === "discard") {
      const task = mgr.get(id);
      if (!task) return notFound();
      const control = mgr.controlFor("subagent");
      const handler = control?.[action];
      if (!handler) {
        return {
          toolCallId: call.id,
          name: "task",
          content: "JOB_CONTROL_UNAVAILABLE",
          isError: true,
        };
      }
      try {
        const updated = await handler(id);
        return {
          toolCallId: call.id,
          name: "task",
          content: JSON.stringify(updated),
        };
      } catch (err) {
        return errorResult(call, err);
      }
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
    if (timeoutMs === null) {
      return invalid(call, '"timeoutMs" for wait must be a positive integer');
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
