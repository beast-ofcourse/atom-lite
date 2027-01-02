import { z } from "zod";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";
import { checkGoalCompletion } from "../runtime/goal.js";

const ArgsSchema = z
  .object({
    action: z.enum(["read", "complete"]),
    evidence: z.string().optional(),
    criteriaEvidence: z.record(z.string(), z.string()).optional(),
  })
  .strict();

function unavailable(call: ToolCall, code: string): ToolResult {
  return {
    toolCallId: call.id,
    name: "goal",
    content: code,
    isError: true,
  };
}

export const goalTool: Tool = {
  definition: {
    name: "goal",
    description:
      "Read the session goal (including criterion IDs, live check statuses, and review findings) or request completion with evidence. The statement, criteria, status, and constraints are user-owned; this tool cannot change them. Supply per-criterion evidence via `criteriaEvidence` (keyed by criterion id like `c1`) or `evidence`. Completion is approved only after deterministic checks and — when configured — independent review return PROMISE-DONE.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["read", "complete"],
        },
        evidence: {
          type: "string",
          description:
            "Summary text showing how each remaining success criterion was met.",
        },
        criteriaEvidence: {
          type: "object",
          description:
            "Map of criterion id (e.g. 'c1') or text to concrete evidence showing how it was satisfied.",
          additionalProperties: { type: "string" },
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
        name: "goal",
        content: "TOOL_ARGUMENT_INVALID: " + parsed.error.message,
        isError: true,
      };
    }
    const store = ctx.goal;
    if (!store) return unavailable(call, "GOAL_STORE_UNAVAILABLE");
    const goal = store.get();
    if (!goal) return unavailable(call, "GOAL_NOT_SET");

    if (parsed.data.action === "read") {
      return {
        toolCallId: call.id,
        name: "goal",
        content: JSON.stringify({
          available: true,
          goal,
          history: store.getHistory(),
        }),
      };
    }

    const hasChecks = goal.items.some((i) => i.check?.kind === "command");
    const requiresGate = Boolean(ctx.goalReviewConfigured) || hasChecks;
    const check = checkGoalCompletion(goal, parsed.data.evidence, {
      criteriaEvidence: parsed.data.criteriaEvidence,
      skipCommandChecks: hasChecks,
    });
    if (!check.complete) {
      return {
        toolCallId: call.id,
        name: "goal",
        content:
          "GOAL_CRITERIA_UNMET: " +
          (check.unmet.length
            ? check.unmet.join("; ")
            : "completion not verified"),
        isError: true,
      };
    }
    if (requiresGate) {
      return {
        toolCallId: call.id,
        name: "goal",
        content: JSON.stringify({
          available: true,
          completed: false,
          pendingReview: true,
          goal: store.requestCompletion(
            parsed.data.evidence,
            parsed.data.criteriaEvidence,
          ),
        }),
      };
    }
    return {
      toolCallId: call.id,
      name: "goal",
      content: JSON.stringify({
        available: true,
        completed: true,
        goal: store.complete(),
      }),
    };
  },
};
