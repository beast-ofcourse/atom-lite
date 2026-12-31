import { spawn } from "node:child_process";
import {
  closeSync,
  createWriteStream,
  fstatSync,
  openSync,
  readSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { resolve } from "node:path";
import { isWithinWorkspace } from "../security/paths.js";
import {
  shellDisplayName,
  shellInvocation,
  terminateProcessTree,
  type ShellConfig,
} from "../security/process.js";
import {
  writeOutputFile,
  type BackgroundTask,
} from "../runtime/background-tasks.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";
import { z } from "zod";

const DEFAULT_BASH_TIMEOUT_MS = 120_000;

const bashDescription = (shellName: string) =>
  `Execute a shell command in the workspace (or the optional cwd) and return its output. Commands run in ${shellName}; use that shell's syntax rather than assuming bash. Each foreground command is limited to the runtime timeout (${DEFAULT_BASH_TIMEOUT_MS} ms by default); pass timeout_ms to request a different limit, up to the runtime cap. Set background:true to run asynchronously and return immediately; completion notifies the session automatically, so do not poll, and do not background with '&'. Commands run in the workspace root unless cwd is provided; a previous cd does not persist between calls.`;

const ArgsSchema = z
  .object({
    command: z.string(),
    cwd: z.string().optional(),
    timeout_ms: z.number().int().positive().optional(),
    background: z.boolean().optional(),
  })
  .strict();

/** Bytes of the end of an oversized output kept in the result itself. */
const OUTPUT_TAIL_BYTES = 8 * 1024;

/** Keep the text a terminal would show after carriage-return progress updates. */
function collapseCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const frames = line.split("\r");
      for (let i = frames.length - 1; i >= 0; i--) {
        if (frames[i] !== "") return frames[i];
      }
      return "";
    })
    .join("\n");
}

/**
 * Read the last bytes of a spilled output file. A failure's cause sits at the
 * end of a build or test log, so returning only the first cap bytes forces the
 * model to re-run the command or page through the artifact.
 */
function readOutputTail(path: string, maxBytes: number): string {
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(maxBytes, size);
      if (length <= 0) return "";
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, size - length);
      if (buf.includes(0)) return "";
      const text = buf.toString("utf8");
      // The window can start mid-line and mid-character; drop the partial head.
      return text.slice(Math.max(text.indexOf("\n") + 1, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

/** One approval decision for a shell run. Non-interactive runs and a
 * missing handler deny; `checkApproval` owns ask/trusted/deny semantics. */
async function shellApprovalAllowed(
  ctx: ToolContext,
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<boolean> {
  if (!ctx.approvals?.handler || ctx.approvals.nonInteractive) return false;
  const { checkApproval } = await import("../runtime/approvals.js");
  const decision = await checkApproval(ctx.approvals, {
    command,
    cwd,
    timeoutMs,
    sandboxed: false,
    tool: "bash",
  });
  return decision.allowed;
}

export function createBashTool(config?: ShellConfig): Tool {
  return {
    definition: {
      name: "bash",
      description: bashDescription(shellDisplayName(config)),
      parameters: bashTool.definition.parameters,
    },
    execute: (call, ctx) =>
      bashTool.execute(call, { ...ctx, shell: ctx.shell ?? config }),
  };
}

export const bashTool: Tool = {
  definition: {
    name: "bash",
    description: bashDescription(shellDisplayName()),
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run." },
        cwd: {
          type: "string",
          description: "Working directory, relative to the workspace.",
        },
        timeout_ms: {
          type: "integer",
          minimum: 1,
          description:
            "Requested command timeout in milliseconds, capped by runtime.maxBashTimeMs.",
        },
        background: {
          type: "boolean",
          description:
            "Run asynchronously and return a task id; completion notifies the session.",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const parsed = ArgsSchema.safeParse(call.arguments);
    if (!parsed.success) {
      return {
        toolCallId: call.id,
        name: "bash",
        content: "TOOL_ARGUMENT_INVALID: " + parsed.error.message,
        isError: true,
      };
    }
    const { command, cwd, timeout_ms, background } = parsed.data;
    const cancelled = (): ToolResult => ({
      toolCallId: call.id,
      name: "bash",
      content: "USER_CANCELLED",
      isError: true,
    });
    if (ctx.signal.aborted) return cancelled();
    if (background) {
      if (!ctx.backgroundTasks) {
        return {
          toolCallId: call.id,
          name: "bash",
          content: "BACKGROUND_TASKS_UNAVAILABLE",
          isError: true,
        };
      }
      const workdir = cwd ? resolve(ctx.workspace, cwd) : ctx.workspace;
      if (cwd && !isWithinWorkspace(ctx.workspace, cwd)) {
        return {
          toolCallId: call.id,
          name: "bash",
          content: "PATH_OUTSIDE_WORKSPACE",
          isError: true,
        };
      }
      let workdirStat;
      try {
        workdirStat = statSync(workdir);
      } catch {
        workdirStat = undefined;
      }
      if (!workdirStat?.isDirectory()) {
        return {
          toolCallId: call.id,
          name: "bash",
          content: `COMMAND_FAILED: working directory does not exist: ${workdir}`,
          isError: true,
        };
      }
      // Background runs take the same approval gate as foreground ones.
      // Without this, plan mode (shell admitted, approvals present) could
      // launch unapproved shell work simply by setting background:true.
      if (
        ctx.mode !== "yolo" &&
        ctx.approvals &&
        !(await shellApprovalAllowed(ctx, command, workdir, 0))
      ) {
        return {
          toolCallId: call.id,
          name: "bash",
          content: "COMMAND_APPROVAL_REQUIRED",
          isError: true,
        };
      }
      if (ctx.signal.aborted) return cancelled();
      try {
        const task = ctx.backgroundTasks.start(
          command,
          workdir,
          process.env,
          ctx.shell,
        );
        return {
          toolCallId: call.id,
          name: "bash",
          content: JSON.stringify({
            task_id: task.id,
            status: "started",
            command,
          }),
        };
      } catch (err) {
        return {
          toolCallId: call.id,
          name: "bash",
          content: `COMMAND_FAILED: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    }
    const capMs = ctx.maxBashTimeMs ?? DEFAULT_BASH_TIMEOUT_MS;
    const timeout = Math.min(timeout_ms ?? capMs, capMs);
    const workdir = cwd ? resolve(ctx.workspace, cwd) : ctx.workspace;
    const cwdOutside = !!cwd && !isWithinWorkspace(ctx.workspace, cwd);
    // One approval covers both reasons (outside-workspace cwd and mode
    // gating); prompting twice for the same command is a UX bug.
    const needsApproval =
      cwdOutside || (ctx.mode !== "yolo" && !!ctx.approvals);
    if (needsApproval) {
      // Non-interactive runs cannot approve. Outside-workspace cwd is a
      // hard path violation; mode gating is a policy refusal.
      const allowed = await shellApprovalAllowed(
        ctx,
        command,
        workdir,
        timeout,
      );
      if (!allowed) {
        return {
          toolCallId: call.id,
          name: "bash",
          content: cwdOutside
            ? "PATH_OUTSIDE_WORKSPACE"
            : "COMMAND_APPROVAL_REQUIRED",
          isError: true,
        };
      }
    }
    if (ctx.signal.aborted) return cancelled();
    let invocation: ReturnType<typeof shellInvocation>;
    try {
      invocation = shellInvocation(command, ctx.shell);
    } catch (err) {
      return {
        toolCallId: call.id,
        name: "bash",
        content: `COMMAND_FAILED: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      };
    }
    const { shell, args, options } = invocation;
    const start = Date.now();
    return new Promise<ToolResult>((resolvePromise) => {
      let settled = false;
      const child = spawn(shell, args, {
        cwd: workdir,
        env: process.env,
        detached: process.platform !== "win32",
        // stdin: "ignore" gives commands that read stdin an immediate EOF
        // instead of blocking forever on a pipe that never closes.
        stdio: ["ignore", "pipe", "pipe"],
        ...options,
      });
      const cap = ctx.maxToolOutputBytes ?? 30000;
      const decoder = {
        out: new StringDecoder("utf8"),
        err: new StringDecoder("utf8"),
      };
      let stdout = "";
      let stderr = "";
      const used = { out: 0, err: 0 };
      let truncated = false;
      let pipesDestroyed = false;
      let handedOff = false;
      // The artifact file is created only once output actually truncates:
      // raw chunks buffer (bounded by the display cap) until then, and
      // stream to disk afterwards so retained memory stays cap-bounded.
      let artifactPath: string | undefined;
      let artifact: ReturnType<typeof createWriteStream> | undefined;
      let artifactError: Error | undefined;
      let artifactBlocked = false;
      let keepArtifact = false;
      let artifactFailed = false;
      const bufferedChunks: Buffer[] = [];
      const writeArtifact = (chunk: Buffer): void => {
        if (!artifact || artifactError || artifact.destroyed) return;
        if (artifact.write(chunk) || artifactBlocked) return;
        artifactBlocked = true;
        child.stdout?.pause();
        child.stderr?.pause();
        artifact.once("drain", () => {
          artifactBlocked = false;
          child.stdout?.resume();
          child.stderr?.resume();
        });
      };
      const startArtifact = (): void => {
        if (artifact || artifactFailed) return;
        try {
          artifactPath = writeOutputFile("", "bash");
          artifact = createWriteStream(artifactPath, { flags: "a" });
        } catch (err) {
          artifactFailed = true;
          artifactError = err instanceof Error ? err : new Error(String(err));
          bufferedChunks.length = 0;
          return;
        }
        artifact.on("error", (err) => {
          artifactError = err;
          artifactBlocked = false;
          child.stdout?.resume();
          child.stderr?.resume();
        });
        artifact.on("close", () => {
          if (keepArtifact || !artifactPath) return;
          try {
            unlinkSync(artifactPath);
          } catch {
            // Already removed, or the platform holds it until the fd closes.
          }
        });
        for (const chunk of bufferedChunks.splice(0)) writeArtifact(chunk);
      };
      const remaining = (target: "out" | "err") =>
        Math.max(0, cap - used[target]);
      // Live-output forwarding is coalesced: one TUI event per stdout chunk
      // makes chatty commands flood the event pipeline and the renderer.
      // Forward at most every FORWARD_INTERVAL_MS, or immediately once a
      // batch exceeds FORWARD_FLUSH_BYTES. Delivery is not lossy: whatever
      // is pending is flushed before the tool result resolves.
      const FORWARD_INTERVAL_MS = 33;
      const FORWARD_FLUSH_BYTES = 8 * 1024;
      const pending = { out: "", err: "" };
      let flushTimer: NodeJS.Timeout | undefined;
      const flushNow = () => {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = undefined;
        }
        for (const target of ["out", "err"] as const) {
          if (!pending[target]) continue;
          const text = pending[target];
          pending[target] = "";
          ctx.onToolOutput?.(
            call,
            target === "out" ? "stdout" : "stderr",
            text,
          );
        }
      };
      const forward = (target: "out" | "err", accepted: string): void => {
        pending[target] += accepted;
        if (pending[target].length >= FORWARD_FLUSH_BYTES) {
          flushNow();
          return;
        }
        if (!flushTimer) {
          flushTimer = setTimeout(flushNow, FORWARD_INTERVAL_MS);
          flushTimer.unref?.();
        }
      };
      const consume = (target: "out" | "err", s: string): string => {
        if (handedOff || s === "") return "";
        let accepted = s;
        const rem = remaining(target);
        if (Buffer.byteLength(s, "utf8") > rem) {
          truncated = true;
          // Byte-accurate cut: may split a trailing multibyte character, which
          // surfaces as U+FFFD (at most 2 bytes of overshoot) — well within
          // the spirit of the cap.
          accepted = Buffer.from(s, "utf8").subarray(0, rem).toString("utf8");
        }
        used[target] += Buffer.byteLength(accepted, "utf8");
        if (target === "out") stdout += accepted;
        else stderr += accepted;
        if (accepted) forward(target, accepted);
        return accepted;
      };
      const append = (target: "out" | "err", chunk: Buffer) => {
        if (handedOff) return;
        if (artifact) writeArtifact(chunk);
        else if (!artifactFailed) bufferedChunks.push(Buffer.from(chunk));
        if (remaining(target) === 0) {
          truncated = true;
          startArtifact();
          return;
        }
        const s = decoder[target].write(chunk);
        consume(target, s);
        if (truncated) startArtifact();
      };
      const onStdoutData = (c: Buffer) => append("out", c);
      const onStderrData = (c: Buffer) => append("err", c);
      child.stdout?.on("data", onStdoutData);
      child.stderr?.on("data", onStderrData);
      let timedOut = false;
      let killedByAbort = false;
      let aborted = false;
      let unregisterForegroundShell: (() => void) | undefined;
      const timer = setTimeout(() => {
        if (aborted || settled) return;
        // Timeout auto-adoption stays limited to runtimes with a full background
        // manager; the foreground-shell host is for an explicit user handoff.
        if (ctx.backgroundTasks && handoffToBackground("timeout")) return;
        if (handedOff || settled) return;
        timedOut = true;
        terminateProcessTree(child, "SIGTERM");
        setTimeout(() => terminateProcessTree(child, "SIGKILL"), 1000).unref();
      }, timeout);
      const onAbort = () => {
        aborted = true;
        unregisterForegroundShell?.();
        unregisterForegroundShell = undefined;
        killedByAbort = true;
        terminateProcessTree(child, "SIGTERM");
        setTimeout(() => terminateProcessTree(child, "SIGKILL"), 1000).unref();
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      // The child 'close' event only fires once every stdio stream has
      // closed. If the command leaves a descendant (daemon, watcher, dev
      // server started with '&' or setsid) inheriting our pipes, 'close'
      // never fires and the agent would hang forever. Once the shell itself
      // has exited, stop waiting on stragglers: after a short grace period
      // destroy the pipes, which emits 'close' with the exit already
      // collected.
      let closeGuard: NodeJS.Timeout | undefined;
      // Commands that leave descendants holding our output pipes (dev
      // servers, watchers) would otherwise delay the result by this grace
      // period. 500 ms is ample for the kernel to flush the pipes of an
      // already-exited shell while still cutting the perceived hang from
      // 2s to half a second.
      const CLOSE_GRACE_MS = 500;
      const watchForClosedPipes = () => {
        if (closeGuard) return;
        closeGuard = setTimeout(() => {
          if (handedOff) return;
          pipesDestroyed = true;
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, CLOSE_GRACE_MS);
        closeGuard.unref();
      };
      const finish = (result: ToolResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (closeGuard) clearTimeout(closeGuard);
        unregisterForegroundShell?.();
        unregisterForegroundShell = undefined;
        ctx.signal.removeEventListener("abort", onAbort);
        resolvePromise(result);
      };
      const handoffToBackground = (reason: "timeout" | "user"): boolean => {
        if (aborted || handedOff || settled) return false;
        const adopt = ctx.adoptForegroundShell
          ? ctx.adoptForegroundShell
          : ctx.backgroundTasks
            ? (
                command: string,
                child: ReturnType<typeof spawn>,
                priorOutput: string,
                startedAt: number,
              ) =>
                ctx.backgroundTasks!.adopt(
                  command,
                  child,
                  priorOutput,
                  startedAt,
                )
            : undefined;
        if (!adopt) return false;
        child.stdout?.removeAllListeners("data");
        child.stderr?.removeAllListeners("data");
        let adopted: BackgroundTask;
        try {
          adopted = adopt(command, child, stdout + stderr, start);
        } catch (err) {
          child.stdout?.on("data", onStdoutData);
          child.stderr?.on("data", onStderrData);
          if (reason === "timeout") return false;
          throw err;
        }
        handedOff = true;
        child.stdout?.resume();
        child.stderr?.resume();
        artifact?.destroy();
        bufferedChunks.length = 0;
        flushNow();
        finish({
          toolCallId: call.id,
          name: "bash",
          content: JSON.stringify(
            reason === "timeout"
              ? {
                  task_id: adopted.id,
                  status: "running",
                  command,
                  timed_out: true,
                  timeout_ms: timeout,
                  outputPath: adopted.outputPath,
                  pid: child.pid,
                  notice: `Command exceeded its ${timeout} ms timeout and moved to the background. Do not start another copy. You will be notified when it finishes; do not poll.`,
                }
              : {
                  task_id: adopted.id,
                  status: "running",
                  command,
                  backgrounded: true,
                  backgrounded_by: "user",
                  outputPath: adopted.outputPath,
                  pid: child.pid,
                  notice:
                    "The user moved this command to the background. Do not start another copy. You will be notified when it finishes; do not poll.",
                },
          ),
        });
        return true;
      };
      unregisterForegroundShell = ctx.registerForegroundShell?.(() =>
        handoffToBackground("user"),
      );
      child.on("error", (err) => {
        flushNow();
        artifact?.destroy();
        bufferedChunks.length = 0;
        finish({
          toolCallId: call.id,
          name: "bash",
          content: `COMMAND_FAILED: ${err.message}`,
          isError: true,
        });
      });
      child.on("exit", () => {
        watchForClosedPipes();
      });
      child.on("close", (code, signal) => {
        if (handedOff || settled) return;
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
        // Flush any bytes remaining buffered in the decoder, through the same
        // cap accounting as live chunks, then deliver every coalesced but
        // unforwarded chunk: the live view must end with the same text the
        // result carries.
        try {
          consume("out", decoder.out.end());
          consume("err", decoder.err.end());
        } catch {
          // Ignore decoder errors at close.
        }
        flushNow();
        const duration = Date.now() - start;
        const parts: string[] = [];
        parts.push(`exit_code: ${code ?? "null"}`);
        if (signal) parts.push(`signal: ${signal}`);
        if (timedOut) {
          parts.push("timed_out: true");
          parts.push(`timeout_ms: ${timeout}`);
        }
        if (killedByAbort) parts.push("cancelled: true");
        if (pipesDestroyed)
          parts.push(
            "warning: descendant processes kept result output pipes open; remaining descendant output was not collected",
          );
        const complete = (outputPath?: string) => {
          if (outputPath) {
            parts.push("OUTPUT_TRUNCATED");
            parts.push(`outputPath: ${outputPath}`);
          }
          parts.push(`duration_ms: ${duration}`);
          parts.push(`cwd: ${workdir}`);
          parts.push(`shell: ${shellDisplayName(ctx.shell)}`);
          if (
            /(^|\s)(sed\s+-i|perl\s+-[a-z]*i|cat\s*>\s*\S+\.(ts|js|tsx|jsx|py|go|rs|md)|set-content|add-content|out-file|clear-content)/i.test(
              command,
            )
          ) {
            parts.push(
              "warning: shell-based file editing detected; prefer the edit/write tools for diffable changes",
            );
          }
          const tailBudget = Math.min(OUTPUT_TAIL_BYTES, Math.floor(cap / 3));
          const tail = outputPath
            ? collapseCarriageReturns(readOutputTail(outputPath, tailBudget))
            : "";
          const metadataReserve = 512;
          const headBudget = Math.max(0, cap - tail.length - metadataReserve);
          const displayStdout = collapseCarriageReturns(stdout);
          const displayStderr = collapseCarriageReturns(stderr);
          const stdoutHead =
            tail && displayStdout.length > headBudget
              ? displayStdout.slice(0, headBudget)
              : displayStdout;
          if (stdoutHead) parts.push(`stdout:\n${stdoutHead}`);
          if (displayStderr) parts.push(`stderr:\n${displayStderr}`);
          if (tail) parts.push(`output tail:\n${tail}`);
          const failed = code !== 0 || timedOut || killedByAbort;
          finish({
            toolCallId: call.id,
            name: "bash",
            content: parts.join("\n"),
            isError: failed,
          });
        };
        if (truncated) startArtifact();
        if (!truncated) {
          artifact?.destroy();
          complete();
          return;
        }
        const fallback = () => {
          keepArtifact = false;
          if (artifactPath) {
            try {
              unlinkSync(artifactPath);
            } catch {
              // Best effort; the artifact was unusable anyway.
            }
          }
          let fallbackPath: string | undefined;
          try {
            fallbackPath = writeOutputFile(stdout + stderr, "bash");
          } catch {
            fallbackPath = undefined;
          }
          complete(fallbackPath);
        };
        if (!artifact || artifactError || artifact.closed) {
          fallback();
          return;
        }
        const stream = artifact;
        keepArtifact = true;
        stream.once("close", () => {
          if (artifactError) fallback();
          else complete(artifactPath);
        });
        stream.end();
      });
    });
  },
};
