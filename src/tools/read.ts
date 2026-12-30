import { open, opendir, readFile, stat as statAsync } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import { packageDocsDir, packageExamplesDir } from "../config/paths.js";
import { isWithinAnyRoot, isWithinWorkspace } from "../security/paths.js";
import { recoverReadPath, rerootReadPath } from "./read-recovery.js";
import {
  MAX_READ_BYTES,
  MAX_READ_LINES,
  TAIL_LINES,
  readPage,
} from "./paging.js";
import type { ByteSource } from "./paging.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";
import { z } from "zod";

const SNIFF_BYTES = 64;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MEDIA_LIMIT_LABEL = `${MAX_MEDIA_BYTES / (1024 * 1024)} MiB`;
const DEFAULT_OUTPUT_CAP = 30000;

/** Detect media from bytes alone, so an extension cannot turn text into an attachment. */
function detectMediaMime(buf: Uint8Array): string | null {
  const b = buf as Buffer;
  if (
    buf.length >= 4 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47
  )
    return "image/png";
  if (buf.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
    return "image/jpeg";
  if (
    buf.length >= 6 &&
    (b.subarray(0, 6).toString() === "GIF87a" ||
      b.subarray(0, 6).toString() === "GIF89a")
  )
    return "image/gif";
  if (
    buf.length >= 12 &&
    b.subarray(0, 4).toString() === "RIFF" &&
    b.subarray(8, 12).toString() === "WEBP"
  )
    return "image/webp";
  if (buf.length >= 5 && b.subarray(0, 5).toString() === "%PDF-")
    return "application/pdf";
  return null;
}

const ArgsSchema = z
  .object({
    path: z.string(),
    offset: z.number().int().optional(),
    limit: z.number().int().positive().optional(),
  })
  .strict();

const continuationHint = (line: number): string =>
  `[Output truncated. Continue reading with offset: ${line}]`;

interface PageLabels {
  empty: string;
  clipped: string;
}

interface PageWindow {
  requested: number;
  maxLines: number;
  end: number;
}

function pageWindow(
  offset: number | undefined,
  limit: number | undefined,
): PageWindow {
  const requested = offset || 1;
  const maxLines = Math.min(limit ?? MAX_READ_LINES, MAX_READ_LINES);
  return { requested, maxLines, end: requested - 1 + maxLines };
}

const pageBudget = (outputCap: number): number =>
  Math.min(MAX_READ_BYTES, outputCap);

/** Assemble a bounded page from a header and one string per item. */
function renderPaged(
  headerFor: (count: number) => string,
  items: string[],
  firstItem: number,
  next: number | undefined,
  budget: number,
  labels: PageLabels,
): string {
  const itemBytes = items.map((item) => Buffer.byteLength(item));
  let count = items.length;
  let itemsBytes = itemBytes.reduce((sum, n) => sum + n, 0);
  let cursor = next;
  while (count > 0) {
    const hintBytes =
      cursor === undefined ? 0 : Buffer.byteLength(continuationHint(cursor));
    const total =
      Buffer.byteLength(headerFor(count)) +
      itemsBytes +
      hintBytes +
      count +
      (cursor === undefined ? 0 : 1);
    if (total <= budget) break;
    count--;
    itemsBytes -= itemBytes[count];
    cursor = firstItem + count;
  }
  const rendered = items.slice(0, count);
  const header = headerFor(count);
  if (count === 0 && cursor === undefined) return `${header}\n${labels.empty}`;
  const body = count > 0 ? rendered.join("\n") : labels.clipped;
  return cursor === undefined
    ? `${header}\n${body}`
    : `${header}\n${body}\n${continuationHint(cursor)}`;
}

interface DirectoryInput {
  displayPath: string;
  directoryPath: string;
  offset: number | undefined;
  limit: number | undefined;
  outputCap: number;
}

interface PageResult {
  content: string;
  error?: boolean;
}

interface TailEntry {
  name: string;
  directory: boolean;
}

/** Stream a directory and retain only the requested slice. Symlinks are shown but never followed. */
async function pageDirectory(input: DirectoryInput): Promise<PageResult> {
  const { displayPath, directoryPath, offset, limit, outputCap } = input;
  const { requested, end } = pageWindow(offset, limit);
  const budget = pageBudget(outputCap);
  const directories: string[] = [];
  const files: string[] = [];
  const tail: TailEntry[] = [];
  const tailSize = Math.min(limit ?? TAIL_LINES, TAIL_LINES);
  const compare = (a: TailEntry, b: TailEntry): number =>
    Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name);
  const keep = (names: string[], name: string): void => {
    const index = names.findIndex((current) => current.localeCompare(name) > 0);
    names.splice(index === -1 ? names.length : index, 0, name);
    if (names.length > end) names.pop();
  };
  const keepTail = (entry: TailEntry): void => {
    const index = tail.findIndex((current) => compare(current, entry) > 0);
    tail.splice(index === -1 ? tail.length : index, 0, entry);
    if (tail.length > tailSize) tail.shift();
  };
  let total = 0;
  let dir;
  try {
    dir = await opendir(directoryPath);
  } catch {
    return { content: "FILE_NOT_FOUND", error: true };
  }
  // `for await` closes the directory handle when iteration ends. Keep only the
  // smallest names needed for this page, plus one bounded tail for past-end reads.
  for await (const entry of dir) {
    total++;
    const name = entry.name;
    const directory = entry.isDirectory();
    keep(directory ? directories : files, name);
    keepTail({ name, directory });
  }
  const pastEnd = requested > total && total > 0;
  const firstItem = pastEnd ? Math.max(1, total - tailSize + 1) : requested;
  const visible = pastEnd
    ? tail.map((entry) => `${entry.name}${entry.directory ? "/" : ""}`)
    : [...directories.map((name) => `${name}/`), ...files].slice(
        requested - 1,
        end,
      );
  const next = pastEnd || end >= total ? undefined : end + 1;
  const headerFor = (count: number): string => {
    const base =
      count === 0
        ? `Directory: ${displayPath} (0 entries)`
        : `Directory: ${displayPath} (entries ${firstItem}-${firstItem + count - 1})`;
    return pastEnd
      ? `${base} (offset ${requested} is past the end; the directory has ${total} ${
          total === 1 ? "entry" : "entries"
        })`
      : base;
  };
  return {
    content: renderPaged(headerFor, visible, firstItem, next, budget, {
      empty: "(empty)",
      clipped: "(no entries fit the output cap)",
    }),
  };
}

export const readTool: Tool = {
  // Read-only: reads never mutate workspace paths, so the executor takes a
  // read lock instead of serializing on a write lock.
  annotations: { readOnlyHint: true },
  definition: {
    name: "read",
    description:
      "Read a file, directory listing, image, or PDF. Use offset and limit to page large files or directories; a truncated result names the next offset. A negative offset reads from the end of a file. Text lines are prefixed with their 1-based line number as <line>: <content>; the prefix is for reference and is not part of the file content.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "integer" },
        limit: { type: "integer", minimum: 1 },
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
        name: "read",
        content: "TOOL_ARGUMENT_INVALID: " + parsed.error.message,
        isError: true,
      };
    }
    const { path, offset, limit } = parsed.data;
    const resolved = resolve(ctx.workspace, path);
    let full = resolved;
    let displayPath = path;
    const withinWorkspace = isWithinWorkspace(ctx.workspace, resolved);
    // The installed package ships its docs and examples; the agent may read
    // them by absolute path even outside the workspace. Writes stay workspace-only.
    let within =
      withinWorkspace ||
      isWithinAnyRoot([packageDocsDir(), packageExamplesDir()], resolved);
    if (!within) {
      const rerooted = rerootReadPath(ctx.workspace, path);
      if (rerooted) {
        full = rerooted.path;
        displayPath = rerooted.displayPath;
        within = true;
      }
    }
    if (!within) {
      if (ctx.approvals?.nonInteractive || !ctx.approvals?.handler) {
        return {
          toolCallId: call.id,
          name: "read",
          content: "PATH_OUTSIDE_WORKSPACE",
          isError: true,
        };
      }
      const { checkApproval } = await import("../runtime/approvals.js");
      const decision = await checkApproval(ctx.approvals, {
        command: `read ${path}`,
        cwd: ctx.workspace,
        timeoutMs: 0,
        sandboxed: false,
        tool: "read",
      });
      if (!decision.allowed) {
        return {
          toolCallId: call.id,
          name: "read",
          content: "READ_APPROVAL_REQUIRED",
          isError: true,
        };
      }
    }
    // One async stat replaces the old existsSync+statSync pair: non-blocking
    // (keeps the event loop free for the TUI and parallel tool calls) and a
    // single syscall instead of two.
    let st;
    try {
      st = await statAsync(full);
    } catch {
      if (withinWorkspace) {
        const recovered = await recoverReadPath(ctx.workspace, path, full);
        if (recovered && "path" in recovered) {
          full = recovered.path;
          displayPath = recovered.displayPath;
          try {
            st = await statAsync(full);
          } catch {
            return {
              toolCallId: call.id,
              name: "read",
              content: "FILE_NOT_FOUND",
              isError: true,
            };
          }
        } else if (recovered) {
          return {
            toolCallId: call.id,
            name: "read",
            content: recovered.message,
            isError: true,
          };
        }
      }
      if (!st) {
        return {
          toolCallId: call.id,
          name: "read",
          content: "FILE_NOT_FOUND",
          isError: true,
        };
      }
    }
    const noteRead = (): void => {
      if (!ctx.onReadPath) return;
      try {
        ctx.onReadPath(full);
      } catch {
        // Instruction discovery must never fail an otherwise successful read.
      }
    };
    if (st.isDirectory()) {
      if (offset !== undefined && offset < 0) {
        return {
          toolCallId: call.id,
          name: "read",
          content: `TOOL_ARGUMENT_INVALID: a negative offset only works for files; ${displayPath} is a directory`,
          isError: true,
        };
      }
      const page = await pageDirectory({
        displayPath,
        directoryPath: full,
        offset,
        limit,
        outputCap: ctx.maxToolOutputBytes ?? DEFAULT_OUTPUT_CAP,
      });
      if (!page.error) noteRead();
      return {
        toolCallId: call.id,
        name: "read",
        content: page.content,
        ...(page.error ? { isError: true as const } : {}),
      };
    }
    let handle: FileHandle;
    try {
      handle = await open(full, "r");
    } catch {
      return {
        toolCallId: call.id,
        name: "read",
        content: "FILE_NOT_FOUND",
        isError: true,
      };
    }
    try {
      const sniff = Buffer.allocUnsafe(Math.min(SNIFF_BYTES, st.size || 1));
      const { bytesRead } = await handle.read(sniff, 0, sniff.length, 0);
      const mime = detectMediaMime(sniff.subarray(0, bytesRead));
      if (mime) {
        // Unknown capability must not block media: most providers decide for
        // themselves, and a false negative here makes every image unreadable.
        if (ctx.supportsVision === false) {
          return {
            toolCallId: call.id,
            name: "read",
            content: `UNSUPPORTED_MEDIA: ${displayPath} is ${mime} and the current model has no vision support.`,
            isError: true,
          };
        }
        if (st.size > MAX_MEDIA_BYTES) {
          return {
            toolCallId: call.id,
            name: "read",
            content: `MEDIA_TOO_LARGE: ${displayPath} exceeds the ${MEDIA_LIMIT_LABEL} ingestion limit`,
            isError: true,
          };
        }
        const buf = await readFile(full);
        const kind = mime === "application/pdf" ? "PDF" : "Image";
        noteRead();
        return {
          toolCallId: call.id,
          name: "read",
          content: `${kind} file: ${displayPath} (${buf.length} bytes, ${mime})`,
          images: [{ data: buf.toString("base64"), mime }],
        };
      }
      const cap = ctx.maxToolOutputBytes ?? DEFAULT_OUTPUT_CAP;
      const budget = pageBudget(cap);
      const source: ByteSource = {
        size: st.size,
        read: async (position, length) => {
          const buffer = Buffer.allocUnsafe(length);
          let filled = 0;
          while (filled < length) {
            const { bytesRead: count } = await handle.read(
              buffer,
              filled,
              length - filled,
              position + filled,
            );
            if (count === 0) break;
            filled += count;
          }
          return buffer.subarray(0, filled);
        },
      };
      const page = await readPage(source, { offset, limit }, budget);
      noteRead();
      if (page.kind === "binary") {
        return {
          toolCallId: call.id,
          name: "read",
          content: `Binary file detected (${st.size} bytes).`,
        };
      }
      const requested = offset ?? 1;
      const headerFor = (count: number): string => {
        let header = `File: ${displayPath} (${st.size} bytes)`;
        if (page.pastEnd) {
          const totalLines = page.totalLines ?? 0;
          header += ` (offset ${requested} is past the end; the file has ${totalLines} ${
            totalLines === 1 ? "line" : "lines"
          })`;
        } else if (st.size === 0) {
          header += " (0 lines)";
        } else if (count > 0) {
          header += ` (lines ${page.firstLine}-${page.firstLine + count - 1})`;
        }
        return header;
      };
      const content = renderPaged(
        headerFor,
        page.entries.map((entry) => `${entry.lineNumber}: ${entry.text}`),
        page.firstLine,
        page.next,
        budget,
        { empty: "(empty)", clipped: "(no lines fit the output cap)" },
      );
      return { toolCallId: call.id, name: "read", content };
    } finally {
      await handle.close();
    }
  },
};
