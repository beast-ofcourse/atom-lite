import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { isWithinWorkspace } from "../security/paths.js";
import { renderDiff, renderRegionDiff } from "./diff.js";
import { matchAndReplace, normalizeForMatch } from "./edit-match.js";
import { formatFileDetailed } from "./formatter.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";
import { z } from "zod";

const ArgsSchema = z
  .object({
    path: z.string(),
    old_string: z.string(),
    new_string: z.string(),
    replaceAll: z.boolean().optional(),
  })
  .strict();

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
    const { path, old_string, new_string, replaceAll } = parsed.data;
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
    const text = buf.toString("utf8");
    const matched = matchAndReplace(text, old_string, new_string);
    const { matches, tier } = matched;
    if (matches.length === 0) {
      let content = notFoundDiagnostic(text, old_string);
      const trimmedNew = new_string.trim();
      if (
        trimmedNew.length >= 20 &&
        normalizeForMatch(text).includes(normalizeForMatch(trimmedNew))
      ) {
        content +=
          "\nnew_string is already in the file, so this edit may already be applied.";
      }
      return {
        toolCallId: call.id,
        name: "edit",
        content,
        isError: true,
      };
    }
    if (matches.length > 1 && !replaceAll) {
      const matchLines = matches
        .slice(0, 5)
        .map((match) => lineAt(text, match.start));
      return {
        toolCallId: call.id,
        name: "edit",
        content: `EDIT_AMBIGUOUS_MATCH: ${matches.length} matches${matches.length > 5 ? " (first 5)" : ""} at lines ${matchLines.join(", ")}. Include surrounding lines to make old_string unique, or set replaceAll:true to replace every match.`,
        isError: true,
      };
    }
    const first = matches[0];
    const count = matches.length;
    const newText = matched.text;
    const newBuf = Buffer.from(newText, "utf8");
    const tmp = full + ".tmp-" + process.pid;
    await writeFile(tmp, newBuf);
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
    let finalText = newText;
    if (formatted.status === "formatted") {
      try {
        finalText = (await readFile(full)).toString("utf8");
      } catch {
        // The edit already committed; keep the pre-format result.
      }
    }
    const note =
      formatted.status === "formatted"
        ? ` Formatted with ${formatted.name}.`
        : formatted.status === "failed"
          ? ` Formatter ${formatted.name} failed; keeping the unformatted edit.`
          : "";
    return {
      toolCallId: call.id,
      name: "edit",
      content: `Edited ${path}${replaceAll ? `, ${count} occurrences` : ""}.${note}`,
      ...(tier !== null && tier > 1
        ? { details: { matchTier: tier, matchCount: count } }
        : {}),
      diff:
        count > 1 || finalText !== newText
          ? renderDiff(text, finalText)
          : renderRegionDiff(
              text,
              finalText,
              first.start,
              first.end - first.start,
              finalText.length - text.length + (first.end - first.start),
            ),
    };
  },
};
