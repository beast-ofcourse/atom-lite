import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { isWithinWorkspace } from "../security/paths.js";
import { emitDiff, renderDiff, renderRegionDiff } from "./diff.js";
import {
  createReplacementContext,
  matchAndReplace,
  normalizeForMatch,
  replacementForMatch,
  type ReplacementContext,
} from "./edit-match.js";
import { formatCommittedFile } from "./formatter.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";
import { z } from "zod";

const EDIT_DIFF_SNIPPET_CHARS = 3_000;

const EditItemSchema = z
  .object({
    old_string: z.string(),
    new_string: z.string(),
    replaceAll: z.boolean().optional(),
  })
  .strict();

const ArgsSchema = z.union([
  z
    .object({
      path: z.string(),
      edits: z.array(EditItemSchema).min(1),
    })
    .strict(),
  z
    .object({
      path: z.string(),
      old_string: z.string(),
      new_string: z.string(),
      replaceAll: z.boolean().optional(),
    })
    .strict(),
]);

type EditItem = z.infer<typeof EditItemSchema>;

interface EditSpan {
  start: number;
  end: number;
  replacement: string;
}

/** 1-based line number of a byte offset, for diagnostics the model can act on. */
function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function renderDiffSnippet(diff: readonly string[], path: string): string {
  const text = diff.join("\n");
  if (!text) return "";
  const snippet =
    text.length > EDIT_DIFF_SNIPPET_CHARS
      ? `${text.slice(0, EDIT_DIFF_SNIPPET_CHARS)}\n[... diff cut; read ${path} to see the rest]`
      : text;
  return `\nChanged lines (- old, + new):\n${snippet}`;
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

function resolveSpans(
  text: string,
  edits: readonly EditItem[],
):
  | { spans: EditSpan[]; tier: number | null; count: number }
  | { error: string } {
  const spans: EditSpan[] = [];
  let context: ReplacementContext | undefined;
  let tier: number | null = null;
  let count = 0;
  for (const edit of edits) {
    if (edit.old_string === "") {
      return {
        error: "TOOL_ARGUMENT_INVALID: old_string must not be empty",
      };
    }
    const matched = matchAndReplace(text, edit.old_string, edit.new_string);
    const { matches } = matched;
    if (matches.length === 0) {
      let error = notFoundDiagnostic(text, edit.old_string);
      const trimmedNew = edit.new_string.trim();
      if (
        trimmedNew.length >= 20 &&
        normalizeForMatch(text).includes(normalizeForMatch(trimmedNew))
      ) {
        error +=
          "\nnew_string is already in the file, so this edit may already be applied.";
      }
      return { error };
    }
    if (matches.length > 1 && !edit.replaceAll) {
      const matchLines = matches
        .slice(0, 5)
        .map((match) => lineAt(text, match.start));
      return {
        error: `EDIT_AMBIGUOUS_MATCH: ${matches.length} matches${matches.length > 5 ? " (first 5)" : ""} at lines ${matchLines.join(", ")}. Include surrounding lines to make old_string unique, or set replaceAll:true to replace every match.`,
      };
    }
    if (matched.tier !== null && matched.tier > (tier ?? 0)) {
      tier = matched.tier;
    }
    count += matches.length;
    if (edit.new_string.includes("\n")) {
      context ??= createReplacementContext(text);
    }
    for (const match of matches) {
      spans.push({
        start: match.start,
        end: match.end,
        replacement: context
          ? replacementForMatch(text, match, edit.new_string, context)
          : edit.new_string,
      });
    }
  }
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].start < spans[i - 1].end) {
      return {
        error:
          "EDIT_OVERLAPPING_EDITS: replacements overlap in the original file",
      };
    }
  }
  return { spans, tier, count };
}

export const editTool: Tool = {
  definition: {
    name: "edit",
    description:
      "Replace exact text in an existing file. Pass edits[] for multiple disjoint replacements in one call, or old_string/new_string for one; set replaceAll:true to replace every occurrence.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              old_string: { type: "string" },
              new_string: { type: "string" },
              replaceAll: { type: "boolean" },
            },
            required: ["old_string", "new_string"],
            additionalProperties: false,
          },
        },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replaceAll: { type: "boolean" },
      },
      required: ["path"],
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
    const args = parsed.data;
    const { path } = args;
    const edits: EditItem[] =
      "edits" in args
        ? args.edits
        : [
            {
              old_string: args.old_string,
              new_string: args.new_string,
              replaceAll: args.replaceAll,
            },
          ];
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
    const outcome = resolveSpans(text, edits);
    if ("error" in outcome) {
      return {
        toolCallId: call.id,
        name: "edit",
        content: outcome.error,
        isError: true,
      };
    }
    const { spans, tier, count } = outcome;
    let newText = "";
    let cursor = 0;
    for (const span of spans) {
      newText += text.slice(cursor, span.start) + span.replacement;
      cursor = span.end;
    }
    newText += text.slice(cursor);
    const newBuf = Buffer.from(newText, "utf8");
    const tmp = full + ".tmp-" + process.pid;
    await writeFile(tmp, newBuf);
    try {
      await rename(tmp, full);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
    const formatted = await formatCommittedFile(full, {
      workspace: ctx.workspace,
      config: ctx.formatter ?? false,
      failureNote: (name) =>
        ` Formatter ${name} failed; keeping the unformatted edit.`,
    });
    const finalText = formatted.content
      ? formatted.content.toString("utf8")
      : newText;
    const first = spans[0];
    const diff =
      count > 1 || edits.length > 1 || finalText !== newText
        ? renderDiff(text, finalText)
        : renderRegionDiff(
            text,
            finalText,
            first.start,
            first.end - first.start,
            finalText.length - text.length + (first.end - first.start),
          );
    await emitDiff(ctx, call, diff);
    const replaceAll = edits.some((e) => e.replaceAll);
    const summary =
      edits.length > 1
        ? `Edited ${path}, ${edits.length} edits.${formatted.note}`
        : `Edited ${path}${replaceAll ? `, ${count} occurrences` : ""}.${formatted.note}`;
    return {
      toolCallId: call.id,
      name: "edit",
      content: `${summary}${renderDiffSnippet(diff, path)}`,
      ...(tier !== null && tier > 1
        ? { details: { matchTier: tier, matchCount: count } }
        : {}),
      diff,
    };
  },
};
