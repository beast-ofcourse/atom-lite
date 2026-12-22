import { readFile, writeFile, mkdir, rename, unlink } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { isWithinWorkspace } from "../security/paths.js";
import { renderAddedLines, renderDiff } from "./diff.js";
import { formatFileDetailed } from "./formatter.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";
import { z } from "zod";

const ArgsSchema = z
  .object({
    path: z.string(),
    content: z.string(),
  })
  .strict();

export const writeTool: Tool = {
  definition: {
    name: "write",
    description: "Create a new file or replace the full contents of a file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const parsed = ArgsSchema.safeParse(call.arguments);
    if (!parsed.success) {
      return {
        toolCallId: call.id,
        name: "write",
        content: "TOOL_ARGUMENT_INVALID: " + parsed.error.message,
        isError: true,
      };
    }
    const { path, content } = parsed.data;
    const resolved = resolve(ctx.workspace, path);
    const within = isWithinWorkspace(ctx.workspace, path);
    let full = resolved;
    if (!within) {
      // Outside the workspace requires interactive approval.
      if (ctx.approvals?.nonInteractive || !ctx.approvals?.handler) {
        return {
          toolCallId: call.id,
          name: "write",
          content: "PATH_OUTSIDE_WORKSPACE",
          isError: true,
        };
      }
      const { checkApproval } = await import("../runtime/approvals.js");
      const decision = await checkApproval(ctx.approvals, {
        command: `write ${path}`,
        cwd: ctx.workspace,
        timeoutMs: 0,
        sandboxed: false,
        tool: "write",
      });
      if (!decision.allowed) {
        return {
          toolCallId: call.id,
          name: "write",
          content: "WRITE_APPROVAL_REQUIRED",
          isError: true,
        };
      }
      full = resolved;
    }
    // Async read so parallel tool calls and the TUI keep running. ENOENT
    // means the file doesn't exist yet (creation path); an existing file is
    // read only to render the diff.
    let oldText: string | undefined;
    try {
      const buf = await readFile(full);
      oldText = buf.toString("utf8");
    } catch (err) {
      if (
        err instanceof Error &&
        (err as NodeJS.ErrnoException).code === "ENOENT"
      ) {
        // new file: fall through
      } else {
        throw err;
      }
    }
    // create parent dirs
    await mkdir(dirname(full), { recursive: true });
    const buf = Buffer.from(content, "utf8");
    // atomic write
    const tmp = full + ".tmp-" + process.pid;
    await writeFile(tmp, buf);
    try {
      await rename(tmp, full);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
    const formatted = await formatFileDetailed(full, {
      workspace: ctx.workspace,
      config: ctx.formatter ?? false,
    });
    let finalContent = content;
    let finalBytes = buf.length;
    if (formatted.status === "formatted") {
      try {
        const after = await readFile(full);
        finalContent = after.toString("utf8");
        finalBytes = after.length;
      } catch {
        // The write already committed; keep the pre-format result.
      }
    }
    const note =
      formatted.status === "formatted"
        ? ` Formatted with ${formatted.name}.`
        : formatted.status === "failed"
          ? ` Formatter ${formatted.name} failed; the file was left unformatted.`
          : "";
    return {
      toolCallId: call.id,
      name: "write",
      content: `Wrote ${finalBytes} bytes to ${path}.${note}`,
      diff:
        oldText === undefined
          ? renderAddedLines(finalContent)
          : renderDiff(oldText, finalContent),
    };
  },
};
