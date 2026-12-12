import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { existsSyncSafe } from "./tasks.js";

/** A deterministic grader declared in a task's manifest.json. */
export interface GraderDeclaration {
  name: string;
  type:
    | "fileExists"
    | "fileContains"
    | "command"
    | "toolUsed"
    | "toolNotUsed"
    | "maxTurns"
    | "maxToolCalls"
    | "fileNotContains"
    | "finalTextContains"
    | "finalTextNotContains";
  path?: string;
  contains?: string;
  command?: string;
  tool?: string;
  max?: number;
}

/** The observable outcome of one grader for one task run. */
export interface GraderResult {
  name: string;
  pass: boolean;
  reason: string;
}

/** One compact grader line, shared by reports, logs, and review output. */
export function formatGraderLine(g: GraderResult): string {
  return `${g.pass ? "PASS" : "FAIL"} ${g.name}: ${g.reason}`;
}

export function runCheck(
  checkPath: string,
  cwd: string,
  timeoutMs = 30000,
): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("node", [checkPath], {
      cwd,
      env: { ...process.env, WORKSPACE: cwd },
    });
    let out = "";
    let err = "";
    child.stdout?.on("data", (c: Buffer) => {
      out += c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer) => {
      err += c.toString("utf8");
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output: (out + err).trim() });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: 1, output: String(e) });
    });
  });
}

/** Run a shell command in the workspace; used by `command` graders. */
function runCommand(
  command: string,
  cwd: string,
  timeoutMs = 30000,
): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      env: { ...process.env, WORKSPACE: cwd },
    });
    let out = "";
    let err = "";
    child.stdout?.on("data", (c: Buffer) => {
      out += c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer) => {
      err += c.toString("utf8");
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output: (out + err).trim() });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: 1, output: String(e) });
    });
  });
}

interface GraderContext {
  workspace: string;
  toolNames: string[];
  toolCallCount: number;
  turns: number;
  finalText: string;
}

/** Execute declared graders deterministically and return named results. */
export async function runGraders(
  graders: GraderDeclaration[],
  ctx: GraderContext,
): Promise<GraderResult[]> {
  const results: GraderResult[] = [];
  for (const g of graders) {
    const name = typeof g.name === "string" && g.name ? g.name : g.type;
    let pass = false;
    let reason: string;
    switch (g.type) {
      case "fileExists": {
        const p = String(g.path ?? "");
        pass = existsSyncSafe(join(ctx.workspace, p));
        reason = pass ? `file exists: ${p}` : `file missing: ${p}`;
        break;
      }
      case "fileContains": {
        const p = String(g.path ?? "");
        const needle = String(g.contains ?? "");
        try {
          const content = readFileSync(join(ctx.workspace, p), "utf8");
          pass = content.includes(needle);
          reason = pass
            ? `file contains expected text: ${p}`
            : `file missing expected text: ${p}`;
        } catch {
          reason = `file missing: ${p}`;
        }
        break;
      }
      case "fileNotContains": {
        const p = String(g.path ?? "");
        const needle = String(g.contains ?? "");
        try {
          const content = readFileSync(join(ctx.workspace, p), "utf8");
          pass = !content.includes(needle);
          reason = pass
            ? `file lacks forbidden text: ${p}`
            : `file contains forbidden text: ${p}`;
        } catch {
          reason = `file missing: ${p}`;
        }
        break;
      }
      case "finalTextContains": {
        const needle = String(g.contains ?? "");
        pass = ctx.finalText.includes(needle);
        reason = pass
          ? `answer contains: ${needle}`
          : `answer missing: ${needle} (got: ${ctx.finalText.slice(0, 120)})`;
        break;
      }
      case "finalTextNotContains": {
        const needle = String(g.contains ?? "");
        pass = !ctx.finalText.includes(needle);
        reason = pass
          ? `answer lacks: ${needle}`
          : `answer contains forbidden text: ${needle}`;
        break;
      }
      case "command": {
        const command = String(g.command ?? "");
        const r = await runCommand(command, ctx.workspace);
        pass = r.code === 0;
        reason = pass
          ? `command exited 0: ${command}`
          : `command exited ${r.code}: ${r.output || command}`;
        break;
      }
      case "toolUsed": {
        const tool = String(g.tool ?? "");
        pass = ctx.toolNames.includes(tool);
        reason = pass ? `tool used: ${tool}` : `tool not used: ${tool}`;
        break;
      }
      case "toolNotUsed": {
        const tool = String(g.tool ?? "");
        pass = !ctx.toolNames.includes(tool);
        reason = pass ? `tool not used: ${tool}` : `tool used: ${tool}`;
        break;
      }
      case "maxTurns": {
        const max = Number(g.max);
        pass = ctx.turns <= max;
        reason = pass
          ? `turns ${ctx.turns} <= ${max}`
          : `turns ${ctx.turns} > ${max}`;
        break;
      }
      case "maxToolCalls": {
        const max = Number(g.max);
        pass = ctx.toolCallCount <= max;
        reason = pass
          ? `tool calls ${ctx.toolCallCount} <= ${max}`
          : `tool calls ${ctx.toolCallCount} > ${max}`;
        break;
      }
      default:
        reason = `unknown grader type: ${(g as GraderDeclaration).type}`;
    }
    results.push({ name, pass, reason });
  }
  return results;
}
