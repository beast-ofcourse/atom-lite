import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { isWithinWorkspace } from "../security/paths.js";
import { renderDiff, renderRegionDiff } from "./diff.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";
import { z } from "zod";

const ArgsSchema = z
  .object({
    path: z.string(),
    old_string: z.string(),
    new_string: z.string(),
    replaceAll: z.boolean().optional(),
    expected_hash: z.string().optional(),
  })
  .strict();

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** 1-based line number of a byte offset, for diagnostics the model can act on. */
function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/**
 * A failed match must not cost a re-read of the whole file. When the first
 * line of `old_string` does appear, show the file's actual text there so the
 * model can correct whitespace or surrounding lines in one step.
 */
function notFoundDiagnostic(text: string, oldString: string): string {
  const firstLine = oldString.split("\n").find((l) => l.trim().length >= 3);
  const needle = firstLine?.trim();
  if (needle) {
    const at = text.indexOf(needle);
    if (at !== -1) {
      const line = lineAt(text, at);
      const lines = text.split("\n");
      const actual = lines
        .slice(line - 1, line + 2)
        .map((l, i) => `${line + i}: ${l}`)
        .join("\n");
      return `EDIT_NOT_FOUND: old_string does not match; its first line appears at line ${line} as:\n${actual}`;
    }
  }
  return `EDIT_NOT_FOUND: old_string does not appear in the file (${text.split("\n").length} lines)`;
}

export const editTool: Tool = {
  definition: {
    name: "edit",
    description:
      "Make a precise find-and-replace modification to an existing file. old_string must match once; set replaceAll:true to replace every occurrence.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replaceAll: { type: "boolean" },
        expected_hash: { type: "string" },
      },
      required: ["path", "old_string", "new_string"],
      additionalProperties: false,
    },
  },
  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const parsed = ArgsSchema.safeParse(call.arguments);
    if (!parsed.success) {
      return {
        toolCallId: call.id,
        name: "edit",
        content: "TOOL_ARGUMENT_INVALID: " + parsed.error.message,
        isError: true,
      };
    }
    const { path, old_string, new_string, replaceAll, expected_hash } =
      parsed.data;
    if (old_string === "") {
      return {
        toolCallId: call.id,
        name: "edit",
        content: "TOOL_ARGUMENT_INVALID: old_string must not be empty",
        isError: true,
      };
    }
    const resolved = resolve(ctx.workspace, path);
    const within = isWithinWorkspace(ctx.workspace, path);
    let full = resolved;
    if (!within) {
      if (ctx.approvals?.nonInteractive || !ctx.approvals?.handler) {
        return {
          toolCallId: call.id,
          name: "edit",
          content: "PATH_OUTSIDE_WORKSPACE",
          isError: true,
        };
      }
      const { checkApproval } = await import("../runtime/approvals.js");
      const decision = await checkApproval(ctx.approvals, {
        command: `edit ${path}`,
        cwd: ctx.workspace,
        timeoutMs: 0,
        sandboxed: false,
        tool: "edit",
      });
      if (!decision.allowed) {
        return {
          toolCallId: call.id,
          name: "edit",
          content: "EDIT_APPROVAL_REQUIRED",
          isError: true,
        };
      }
      full = resolved;
    }
    let buf: Buffer;
    try {
      buf = await readFile(full);
    } catch {
      return {
        toolCallId: call.id,
        name: "edit",
        content: "FILE_NOT_FOUND",
        isError: true,
      };
    }
    const currentHash = sha256(buf);
    if (expected_hash && expected_hash !== currentHash) {
      return {
        toolCallId: call.id,
        name: "edit",
        content:
          "FILE_CHANGED_SINCE_READ: the file changed since it was read. Read it again for the current sha256, then retry.",
        isError: true,
      };
    }
    const text = buf.toString("utf8");
    // Single pass: locate the unique match and count occurrences together
    // instead of scanning the whole text twice.
    const matchLines: number[] = [];
    let matchIndex = -1;
    let count = 0;
    let idx = text.indexOf(old_string);
    while (idx !== -1) {
      if (matchIndex === -1) matchIndex = idx;
      count++;
      if (matchLines.length < 5) matchLines.push(lineAt(text, idx));
      if (!replaceAll && count > 1) break;
      idx = text.indexOf(old_string, idx + old_string.length);
    }
    if (count === 0) {
      return {
        toolCallId: call.id,
        name: "edit",
        content: notFoundDiagnostic(text, old_string),
        isError: true,
      };
    }
    if (count > 1 && !replaceAll) {
      return {
        toolCallId: call.id,
        name: "edit",
        content: `EDIT_AMBIGUOUS_MATCH: ${count} matches${count > 5 ? " (first 5)" : ""} at lines ${matchLines.join(", ")}. Include surrounding lines to make old_string unique, or set replaceAll:true to replace every match.`,
        isError: true,
      };
    }
    const newText = replaceAll
      ? text.split(old_string).join(new_string)
      : text.slice(0, matchIndex) +
        new_string +
        text.slice(matchIndex + old_string.length);
    const newBuf = Buffer.from(newText, "utf8");
    const tmp = full + ".tmp-" + process.pid;
    await writeFile(tmp, newBuf);
    try {
      await rename(tmp, full);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
    const newHash = sha256(newBuf);
    return {
      toolCallId: call.id,
      name: "edit",
      content: `Edited ${path} (sha256:${newHash})${
        replaceAll ? `, ${count} occurrences` : ""
      }.`,
      diff:
        count > 1
          ? renderDiff(text, newText)
          : renderRegionDiff(
              text,
              newText,
              matchIndex,
              old_string.length,
              new_string.length,
            ),
    };
  },
};
