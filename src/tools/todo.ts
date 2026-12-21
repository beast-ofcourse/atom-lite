import { z } from "zod";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";
import { TODO_STATUSES, type TodoStatus } from "../runtime/todos.js";

const StatusSchema = z.enum(TODO_STATUSES);

const TodoInputSchema = z
  .object({
    id: z.string().optional(),
    content: z.string(),
    status: StatusSchema.optional(),
    verification: z.string().optional(),
  })
  .strict();

const ArgsSchema = z
  .object({
    action: z.enum([
      "read",
      "write",
      "update",
      "add",
      "complete",
      "clear",
      "remove",
    ]),
    todos: z.array(TodoInputSchema).optional(),
    id: z.string().optional(),
    content: z.string().optional(),
    status: StatusSchema.optional(),
    verification: z.string().optional(),
  })
  .strict();

/** A missing id is recoverable in one step when the message lists the ids. */
function notFoundMessage(
  store: NonNullable<ToolContext["todos"]>,
  id: string,
): string {
  const ids = store.list().map((item) => item.id);
  return `TODO_NOT_FOUND: no item "${id}". Ledger ids: ${ids.length ? ids.join(", ") : "(empty)"}`;
}

function snapshot(ctx: ToolContext): Record<string, unknown> {
  const store = ctx.todos;
  if (!store) return { available: false, todos: [] };
  return {
    available: true,
    todos: store.list(),
    counts: store.counts(),
    open: store.openCount(),
  };
}

export const todoTool: Tool = {
  definition: {
    name: "todo",
    description:
      "Maintain the session task ledger. 'read' inspects it; 'write' replaces the list; 'add' appends one item; 'update' edits one item by id; 'complete' marks one item completed by id; 'remove' deletes one item by id; 'clear' empties the list. Keep statuses current and mark a task completed only after its verification passes.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "read",
            "write",
            "update",
            "add",
            "complete",
            "clear",
            "remove",
          ],
        },
        todos: {
          type: "array",
          description: "Full replacement list for action 'write'.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              content: { type: "string" },
              status: {
                type: "string",
                enum: [...TODO_STATUSES],
              },
              verification: { type: "string" },
            },
            required: ["content"],
            additionalProperties: false,
          },
        },
        id: { type: "string" },
        content: { type: "string" },
        status: {
          type: "string",
          enum: [...TODO_STATUSES],
        },
        verification: { type: "string" },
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
        name: "todo",
        content: "TOOL_ARGUMENT_INVALID: " + parsed.error.message,
        isError: true,
      };
    }
    const store = ctx.todos;
    if (!store) {
      return {
        toolCallId: call.id,
        name: "todo",
        content: "TODO_STORE_UNAVAILABLE",
        isError: true,
      };
    }

    const { action, todos, id, content, status, verification } = parsed.data;
    if (action === "read") {
      return {
        toolCallId: call.id,
        name: "todo",
        content: JSON.stringify(snapshot(ctx)),
      };
    }

    if (action === "write") {
      const items = store.replace(
        (todos ?? []).map((item) => ({
          id: item.id,
          content: item.content,
          status: item.status as TodoStatus | undefined,
          verification: item.verification,
        })),
      );
      return {
        toolCallId: call.id,
        name: "todo",
        content: JSON.stringify({ available: true, todos: items }),
      };
    }

    if (action === "clear") {
      store.clear();
      return {
        toolCallId: call.id,
        name: "todo",
        content: JSON.stringify(snapshot(ctx)),
      };
    }

    if (action === "add") {
      if (!content || !content.trim()) {
        return {
          toolCallId: call.id,
          name: "todo",
          content: "TODO_CONTENT_REQUIRED",
          isError: true,
        };
      }
      try {
        store.add({
          id,
          content,
          status: status as TodoStatus | undefined,
          verification,
        });
      } catch (err) {
        return {
          toolCallId: call.id,
          name: "todo",
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
      return {
        toolCallId: call.id,
        name: "todo",
        content: JSON.stringify(snapshot(ctx)),
      };
    }

    if (!id) {
      return {
        toolCallId: call.id,
        name: "todo",
        content: "TODO_ID_REQUIRED",
        isError: true,
      };
    }

    if (action === "complete") {
      const completed = store.complete(id, verification);
      if (!completed) {
        return {
          toolCallId: call.id,
          name: "todo",
          content: notFoundMessage(store, id),
          isError: true,
        };
      }
      return {
        toolCallId: call.id,
        name: "todo",
        content: JSON.stringify(snapshot(ctx)),
      };
    }

    if (action === "remove") {
      const removed = store.remove(id);
      if (!removed) {
        return {
          toolCallId: call.id,
          name: "todo",
          content: notFoundMessage(store, id),
          isError: true,
        };
      }
      return {
        toolCallId: call.id,
        name: "todo",
        content: JSON.stringify(snapshot(ctx)),
      };
    }

    const updated = store.update(id, {
      content,
      status: status as TodoStatus | undefined,
      verification,
    });
    if (!updated) {
      return {
        toolCallId: call.id,
        name: "todo",
        content: notFoundMessage(store, id),
        isError: true,
      };
    }
    return {
      toolCallId: call.id,
      name: "todo",
      content: JSON.stringify(snapshot(ctx)),
    };
  },
};
