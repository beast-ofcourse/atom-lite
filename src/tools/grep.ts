import {
  readdir as readdirAsync,
  stat as statAsync,
  readFile as readFileAsync,
  glob as globAsync,
} from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve, relative, join, dirname, sep } from "node:path";
import { spawn } from "node:child_process";
import { packageDocsDir, packageExamplesDir } from "../config/paths.js";
import { isWithinAnyRoot } from "../security/paths.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";
import { z } from "zod";

const ArgsSchema = z
  .object({
    pattern: z.string(),
    path: z.string().optional(),
    glob: z.string().optional(),
    case_sensitive: z.boolean().optional(),
    context: z.number().int().min(0).optional(),
    max_results: z.number().int().positive().optional(),
    output_mode: z.enum(["content", "files_with_matches", "count"]).optional(),
  })
  .strict();

const MAX_FILE_BYTES = 1_000_000;
const DEFAULT_MAX = 100;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".next"]);

export function patternMentionsDir(
  pattern: string | undefined,
  dir: string,
): boolean {
  if (!pattern) return false;
  return pattern
    .replace(/\\/g, "/")
    .split("/")
    .some((seg) => seg.includes(dir));
}

export function searchRgExcludeArgs(pattern: string | undefined): string[] {
  const args: string[] = [];
  for (const dir of SKIP_DIRS) {
    if (!patternMentionsDir(pattern, dir)) args.push("-g", `!${dir}/`);
  }
  return args;
}

export function searchHasExcludedDir(
  relPath: string,
  pattern: string | undefined,
): boolean {
  return relPath
    .split(/[\\/]/)
    .some((seg) => SKIP_DIRS.has(seg) && !patternMentionsDir(pattern, seg));
}

let rgUnavailablePath: string | null = null;

export function searchGlobEscapesRoot(pattern: string): boolean {
  if (isAbsolute(pattern)) return true;
  return pattern.replace(/\\/g, "/").split("/").includes("..");
}

async function collectFiles(
  root: string,
  globPattern: string | undefined,
  allowedRoots: string[],
): Promise<string[]> {
  try {
    if ((await statAsync(root)).isFile()) return [root];
  } catch {
    // fall through
  }
  if (globPattern) {
    if (searchGlobEscapesRoot(globPattern)) return [];
    // Node 22+ async glob keeps the event loop free while walking. The
    // AsyncIterable form lives on fs/promises, not on the callback-based fs.
    try {
      const out: string[] = [];
      for await (const m of globAsync(globPattern, { cwd: root })) {
        const abs = resolve(root, m);
        if (!isWithinAnyRoot(allowedRoots, abs)) continue;
        if (searchHasExcludedDir(relative(root, abs), globPattern)) continue;
        // Match the old globSync contract: files only.
        try {
          if ((await statAsync(abs)).isFile()) out.push(abs);
        } catch {
          // vanished mid-walk; skip
        }
      }
      return out;
    } catch {
      // fall through to walk
    }
  }
  const walk = async (dir: string): Promise<string[]> => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdirAsync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    // Entries resolve in place so the file order matches the sequential walk.
    const parts = await Promise.all(
      entries.map(async (e): Promise<string[]> => {
        if (SKIP_DIRS.has(e.name)) return [];
        const full = join(dir, e.name);
        if (e.isDirectory() && !e.isSymbolicLink()) return walk(full);
        if (e.isFile()) return [full];
        return [];
      }),
    );
    return parts.flat();
  };
  return walk(root);
}

function isBinary(buf: Buffer): boolean {
  for (let i = 0; i < Math.min(buf.length, 8000); i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function grepJs(
  root: string,
  ctx: ToolContext,
  pattern: string,
  caseSensitive: boolean,
  globPattern: string | undefined,
  context: number,
  maxResults: number,
  outputMode: string,
  cap: number,
  allowedRoots: string[],
): Promise<string> {
  const files = await collectFiles(root, globPattern, allowedRoots);
  let output = "";
  let matchCount = 0;
  const filesWithMatches = new Set<string>();
  const counts = new Map<string, number>();

  let regex: RegExp;
  try {
    regex = new RegExp(pattern, caseSensitive ? "g" : "gi");
  } catch (err) {
    return (
      "INVALID_REGEX: " + (err instanceof Error ? err.message : String(err))
    );
  }

  interface FileScan {
    rel: string;
    lines: string[];
    matched: number[];
  }
  const scanFile = async (file: string): Promise<FileScan | null> => {
    let buf: Buffer;
    try {
      const st = await statAsync(file);
      if (st.size > MAX_FILE_BYTES) return null;
      buf = await readFileAsync(file);
    } catch {
      return null;
    }
    if (isBinary(buf)) return null;
    const lines = buf.toString("utf8").split(/\r?\n/);
    const matched: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      regex.lastIndex = 0;
      if (regex.test(lines[i])) matched.push(i);
    }
    return {
      rel: toRelative(file, ctx.workspace, ctx.workspace),
      lines,
      matched,
    };
  };

  // Bounded batches: emission stays in walk order while reads overlap.
  const SCAN_CONCURRENCY = 8;
  for (let start = 0; start < files.length; start += SCAN_CONCURRENCY) {
    if (matchCount >= maxResults && outputMode === "content") break;
    const scans = await Promise.all(
      files.slice(start, start + SCAN_CONCURRENCY).map(scanFile),
    );
    for (const scan of scans) {
      if (!scan || scan.matched.length === 0) continue;
      const { rel, lines } = scan;
      const matchedSet = new Set(scan.matched);
      let lastEmitted = -1;
      for (const i of scan.matched) {
        counts.set(rel, (counts.get(rel) ?? 0) + 1);
        if (outputMode === "content") {
          if (matchCount >= maxResults) continue;
          if (context > 0) {
            const ctxStart = Math.max(0, i - context);
            const ctxEnd = Math.min(lines.length - 1, i + context);
            // Adjacent matches share context lines; emit each line once and
            // mark a shared line as a match when it is one.
            for (
              let j = Math.max(ctxStart, lastEmitted + 1);
              j <= ctxEnd;
              j++
            ) {
              const prefix = matchedSet.has(j)
                ? `${rel}:${j + 1}:`
                : `${rel}-${j + 1}-`;
              const line = `${prefix} ${lines[j]}`;
              if (output.length + line.length + 1 > cap) break;
              output += line + "\n";
              lastEmitted = j;
            }
          } else {
            const line = `${rel}:${i + 1}: ${lines[i]}`;
            if (output.length + line.length + 1 > cap) break;
            output += line + "\n";
          }
          matchCount++;
        }
      }
      filesWithMatches.add(rel);
    }
  }

  if (outputMode === "files_with_matches") {
    return (
      [...filesWithMatches].slice(0, maxResults).join("\n") || "(no matches)"
    );
  }
  if (outputMode === "count") {
    return (
      [...counts.entries()]
        .map(([f, n]) => `${f}: ${n}`)
        .slice(0, maxResults)
        .join("\n") || "(no matches)"
    );
  }
  return output.trimEnd() || "(no matches)";
}

function toRelative(p: string, root: string, workspace: string): string {
  const abs = resolve(root, p);
  const rel = relative(workspace, abs);
  if (!rel) return p;
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)
    ? abs
    : rel;
}

interface RipgrepResult {
  stdout: string;
  stderr: string;
  status: number | null;
  error?: Error;
  unavailable?: boolean;
}

function runRipgrep(args: string[], cwd?: string): Promise<RipgrepResult> {
  return new Promise<RipgrepResult>((resolve) => {
    const child = spawn("rg", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 30000);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    let outLen = 0;
    let errLen = 0;
    let capped = false;
    child.stdout?.on("data", (c: string) => {
      if (outLen < 10 * 1024 * 1024) {
        outChunks.push(c);
        outLen += c.length;
        if (outLen >= 10 * 1024 * 1024) {
          capped = true;
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    });
    child.stderr?.on("data", (c: string) => {
      if (errLen < 1024 * 1024) {
        errChunks.push(c);
        errLen += c.length;
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        stdout: outChunks.join(""),
        stderr: errChunks.join(""),
        status: null,
        error: err,
        unavailable: (err as NodeJS.ErrnoException).code === "ENOENT",
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        stdout: outChunks.join(""),
        stderr: errChunks.join(""),
        status: killed ? 124 : capped ? 0 : code,
      });
    });
  });
}

export const grepTool: Tool = {
  definition: {
    name: "grep",
    description: "Search file contents by regular expression.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        case_sensitive: { type: "boolean" },
        context: { type: "integer", minimum: 0 },
        max_results: { type: "integer", minimum: 1 },
        output_mode: {
          type: "string",
          enum: ["content", "files_with_matches", "count"],
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  annotations: { readOnlyHint: true },
  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const parsed = ArgsSchema.safeParse(call.arguments);
    if (!parsed.success) {
      return {
        toolCallId: call.id,
        name: "grep",
        content: "TOOL_ARGUMENT_INVALID: " + parsed.error.message,
        isError: true,
      };
    }
    const {
      pattern,
      path: searchPath,
      glob: globPattern,
      case_sensitive = true,
      context = 0,
      max_results = DEFAULT_MAX,
      output_mode = "content",
    } = parsed.data;

    const root = searchPath
      ? resolve(ctx.workspace, searchPath)
      : ctx.workspace;
    const allowedRoots = [
      ctx.workspace,
      packageDocsDir(),
      packageExamplesDir(),
    ];
    if (searchPath && !isWithinAnyRoot(allowedRoots, root)) {
      return {
        toolCallId: call.id,
        name: "grep",
        content: "PATH_OUTSIDE_WORKSPACE",
        isError: true,
      };
    }
    if (!existsSync(root)) {
      return {
        toolCallId: call.id,
        name: "grep",
        content: "PATH_NOT_FOUND",
        isError: true,
      };
    }

    // Try ripgrep first for speed. A missing ripgrep is probed once per
    // PATH value: after one ENOENT the spawn is skipped for this process.
    const pathEnv = process.env.PATH ?? "";
    const rgMissing =
      rgUnavailablePath !== null && rgUnavailablePath === pathEnv;
    const rgArgs: string[] = [];
    if (!case_sensitive) rgArgs.push("-i");
    if (globPattern) rgArgs.push("-g", globPattern);
    rgArgs.push(...searchRgExcludeArgs(globPattern));
    if (context > 0) rgArgs.push("-C", String(context));
    if (output_mode === "files_with_matches") rgArgs.push("-l", "-m", "1");
    else if (output_mode === "content") rgArgs.push("-m", String(max_results));
    // Count mode omits -m: per-file counts must stay exact.
    else if (output_mode === "count") rgArgs.push("-c");
    rgArgs.push("--hidden", "--color=never", "-H", "-n");
    rgArgs.push("--");
    rgArgs.push(pattern);
    // Anchored globs (e.g. node_modules/**) match relative to the process
    // cwd, so search from the root itself when it is a directory.
    let spawnCwd: string | undefined;
    let searchArg = root;
    try {
      if (statSync(root).isDirectory()) {
        spawnCwd = root;
        searchArg = ".";
      }
    } catch {
      // fall through with the absolute root
    }
    rgArgs.push(searchArg);

    const rgResult = rgMissing ? undefined : await runRipgrep(rgArgs, spawnCwd);

    if (rgResult?.unavailable) rgUnavailablePath = pathEnv;
    const res = rgResult ?? {
      stdout: "",
      stderr: "",
      status: null,
      error: new Error("rg unavailable"),
    };

    if (res.error || (res.status !== 0 && res.status !== 1)) {
      // Fallback to JS implementation.
      const content = await grepJs(
        root,
        ctx,
        pattern,
        case_sensitive,
        globPattern,
        context,
        max_results,
        output_mode,
        ctx.maxToolOutputBytes ?? 30000,
        allowedRoots,
      );
      if (content.startsWith("INVALID_REGEX")) {
        return {
          toolCallId: call.id,
          name: "grep",
          content,
          isError: true,
        };
      }
      return { toolCallId: call.id, name: "grep", content };
    }

    const cap = ctx.maxToolOutputBytes ?? 30000;
    let output = "";
    const filesWithMatches = new Set<string>();
    const counts: string[] = [];
    const lines = (res.stdout || "").split("\n").filter((l) => l.length > 0);
    const allowedFile = (file: string): boolean =>
      isWithinAnyRoot(allowedRoots, resolve(root, file));

    if (output_mode === "files_with_matches") {
      const list = lines
        .filter((l) => allowedFile(l))
        .map((l) => toRelative(l, root, ctx.workspace))
        .slice(0, max_results);
      return {
        toolCallId: call.id,
        name: "grep",
        content: list.join("\n") || "(no matches)",
      };
    }
    if (output_mode === "count") {
      const list = lines
        .map((l) => {
          const idx = l.lastIndexOf(":");
          const file = l.slice(0, idx);
          const n = l.slice(idx + 1);
          return { file, n };
        })
        .filter(({ file }) => allowedFile(file))
        .map(({ file, n }) => `${toRelative(file, root, ctx.workspace)}: ${n}`)
        .slice(0, max_results);
      return {
        toolCallId: call.id,
        name: "grep",
        content: list.join("\n") || "(no matches)",
      };
    }

    let matchCount = 0;
    for (const line of lines) {
      if (matchCount >= max_results) break;
      // content or context lines
      const m = line.match(/^(.+?):(\d+):(.*)$/);
      const ctxm = line.match(/^(.+?)-(\d+)-(.*)$/);
      if (m) {
        if (!allowedFile(m[1])) continue;
        const file = toRelative(m[1], root, ctx.workspace);
        const outLine = `${file}:${m[2]}: ${m[3]}`;
        if (output.length + outLine.length + 1 > cap) break;
        output += outLine + "\n";
        matchCount++;
      } else if (ctxm) {
        if (!allowedFile(ctxm[1])) continue;
        const file = toRelative(ctxm[1], root, ctx.workspace);
        const outLine = `${file}-${ctxm[2]}- ${ctxm[3]}`;
        if (output.length + outLine.length + 1 > cap) break;
        output += outLine + "\n";
      }
    }

    return {
      toolCallId: call.id,
      name: "grep",
      content: output.trimEnd() || "(no matches)",
    };
  },
};
