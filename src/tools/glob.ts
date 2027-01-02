import { existsSync, statSync } from "node:fs";
import * as fs from "node:fs";
import { isAbsolute, resolve, relative, sep } from "node:path";
import { spawn } from "node:child_process";
import { packageDocsDir, packageExamplesDir } from "../config/paths.js";
import { isWithinAnyRoot } from "../security/paths.js";
import {
  searchGlobEscapesRoot,
  searchHasExcludedDir,
  searchRgExcludeArgs,
} from "./grep.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";
import { z } from "zod";

const ArgsSchema = z
  .object({
    pattern: z.string(),
    path: z.string().optional(),
    max_results: z.number().int().positive().optional(),
  })
  .strict();

const MAX_RESULTS = 100;

let rgUnavailablePath: string | null = null;

interface RipgrepFilesResult {
  stdout: string;
  stderr: string;
  code: number | null;
  error?: Error;
  unavailable?: boolean;
}

function runRipgrepFiles(
  args: string[],
  cwd?: string,
): Promise<RipgrepFilesResult> {
  return new Promise<RipgrepFilesResult>((resolvePromise) => {
    const child = spawn("rg", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    let killed = false;
    let settled = false;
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
    child.stdout?.on("data", (c: string) => {
      if (outLen < 10 * 1024 * 1024) {
        outChunks.push(c);
        outLen += c.length;
      }
    });
    child.stderr?.on("data", (c: string) => {
      if (errLen < 1024 * 1024) {
        errChunks.push(c);
        errLen += c.length;
      }
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        stdout: outChunks.join(""),
        stderr: errChunks.join(""),
        code: null,
        error: err,
        unavailable: (err as NodeJS.ErrnoException).code === "ENOENT",
      });
    });
    child.on("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killed) {
        resolvePromise({
          stdout: outChunks.join(""),
          stderr: errChunks.join(""),
          code: null,
          error: new Error("rg timed out"),
        });
      } else {
        resolvePromise({
          stdout: outChunks.join(""),
          stderr: errChunks.join(""),
          code: child.exitCode,
        });
      }
    });
  });
}

export const globTool: Tool = {
  definition: {
    name: "glob",
    description: "Find files matching a glob pattern.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        max_results: { type: "integer", minimum: 1, maximum: MAX_RESULTS },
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
        name: "glob",
        content: "TOOL_ARGUMENT_INVALID: " + parsed.error.message,
        isError: true,
      };
    }
    const {
      pattern,
      path: searchPath,
      max_results = MAX_RESULTS,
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
        name: "glob",
        content: "PATH_OUTSIDE_WORKSPACE",
        isError: true,
      };
    }
    if (!existsSync(root)) {
      return {
        toolCallId: call.id,
        name: "glob",
        content: "PATH_NOT_FOUND",
        isError: true,
      };
    }

    // Try ripgrep --files for speed. A missing ripgrep is probed once per
    // PATH value: after one ENOENT the spawn is skipped for this process.
    const pathEnv = process.env.PATH ?? "";
    const rgMissing =
      rgUnavailablePath !== null && rgUnavailablePath === pathEnv;
    // Anchored globs match relative to the process cwd, so list files from
    // the root itself when it is a directory. Exclusions come after the
    // pattern glob so they win over broad whitelists like **/*.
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
    const rgArgs = [
      "--hidden",
      "--files",
      "-g",
      pattern,
      ...searchRgExcludeArgs(pattern),
      searchArg,
    ];
    const rgResult = rgMissing
      ? undefined
      : await runRipgrepFiles(rgArgs, spawnCwd);

    if (rgResult?.unavailable) rgUnavailablePath = pathEnv;
    const res = rgResult ?? {
      stdout: "",
      stderr: "",
      code: null,
      error: new Error("rg unavailable"),
    };

    let matches: string[];
    if (res.error || (res.code !== null && res.code !== 0 && res.code !== 1)) {
      // Fallback to Node fs.globSync.
      if (searchGlobEscapesRoot(pattern)) {
        matches = [];
      } else {
        try {
          matches = (fs as any).globSync(pattern, { cwd: root }) as string[];
          matches = matches
            .map((m: string) => resolve(root, m))
            .filter(
              (m: string) =>
                isWithinAnyRoot(allowedRoots, m) &&
                !searchHasExcludedDir(relative(root, m), pattern),
            );
        } catch (err) {
          return {
            toolCallId: call.id,
            name: "glob",
            content:
              "INVALID_GLOB: " +
              (err instanceof Error ? err.message : String(err)),
            isError: true,
          };
        }
      }
    } else {
      matches = (res.stdout || "").split("\n").filter((l) => l.length > 0);
    }

    const out = matches
      .map((m) => resolve(root, m))
      .filter((abs) => isWithinAnyRoot(allowedRoots, abs))
      .map((abs) => {
        const rel = relative(ctx.workspace, abs);
        return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)
          ? abs
          : rel;
      })
      .sort()
      .slice(0, Math.min(max_results, MAX_RESULTS));
    return {
      toolCallId: call.id,
      name: "glob",
      content: out.join("\n") || "(no matches)",
    };
  },
};
