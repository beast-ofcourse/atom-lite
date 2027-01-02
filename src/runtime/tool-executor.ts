import type { ToolCall } from "../types.js";
import type { Tool, ToolContext } from "../tools/types.js";
import type { ToolResult } from "../tools/types.js";
import { resolve } from "node:path";
import { LockManager, type Release } from "./locks.js";
import {
  matchDisabledAlias,
  repairToolInput,
  resolveToolAlias,
  withToolRepairNote,
} from "./tool-input-repair.js";
import {
  bashOnlyBlockMessage,
  isPlanToolAllowedForCall,
  planModeBlockMessage,
  resolveShellToolName,
} from "./modes.js";
import { checkApproval } from "./approvals.js";
import { toolDisabledMessage } from "../tools/user-disabled.js";
import {
  permissionInvocation,
  resolveToolPermission,
} from "../agents/permissions.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resourceKey(call: ToolCall, workspace: string): string {
  const args = call.arguments ?? {};
  if (call.name === "bash") return "__bash__";
  const p = (args as any).path ?? (args as any).cwd ?? "";
  const key = String(p);
  return key === "" ? "" : resolve(workspace, key);
}

function isMutation(call: ToolCall): boolean {
  return call.name === "write" || call.name === "edit";
}

function isBash(call: ToolCall): boolean {
  return call.name === "bash";
}

function isRemote(call: ToolCall): boolean {
  return call.name.startsWith("mcp__");
}

export interface ToolExecutorOptions {
  maxParallelToolCalls?: number;
  bashConcurrency?: "serial" | "parallel";
  limits?: unknown;
}

export interface ToolExecutorCallbacks {
  onToolStart?: (call: ToolCall, index: number) => void;
  onToolComplete?: (
    call: ToolCall,
    result: ToolResult,
    index: number,
    durationMs: number,
  ) => void;
}

/**
 * Enforce the active persona's tool policy before a tool runs. `allow` and
 * `deny` are absolute; `ask` reuses the existing approval handler.
 */
async function personaPermissionResult(
  call: ToolCall,
  ctx: ToolContext,
  signal?: AbortSignal,
): Promise<ToolResult | undefined> {
  const invocation = permissionInvocation(call.name, call.arguments);
  const match = resolveToolPermission(
    ctx.agentPermissions,
    call.name,
    invocation,
  );
  if (!match || match.decision === "allow") return undefined;

  if (match.decision === "deny") {
    return {
      toolCallId: call.id,
      name: call.name,
      content: `PERSONA_PERMISSION_DENIED: ${call.name} matched "${match.pattern}"`,
      isError: true,
    };
  }

  if (!ctx.approvals) {
    return {
      toolCallId: call.id,
      name: call.name,
      content: `PERSONA_PERMISSION_REQUIRED: ${call.name} matched "${match.pattern}"`,
      isError: true,
    };
  }
  const decision = await checkApproval(
    ctx.approvals,
    {
      command: invocation
        ? `${call.name}: ${invocation}`
        : `${call.name} (no arguments)`,
      cwd: ctx.workspace,
      timeoutMs: 0,
      sandboxed: false,
      tool: call.name,
    },
    signal,
  );
  if (decision.allowed) return undefined;
  return {
    toolCallId: call.id,
    name: call.name,
    content: `PERSONA_PERMISSION_REQUIRED: ${call.name} matched "${match.pattern}"`,
    isError: true,
  };
}

export class ToolExecutor {
  private maxParallel: number;
  private bashConcurrency: "serial" | "parallel";

  constructor(options: ToolExecutorOptions = {}) {
    this.maxParallel = Math.max(1, options.maxParallelToolCalls ?? 4);
    this.bashConcurrency = options.bashConcurrency ?? "parallel";
  }

  async run(
    calls: ToolCall[],
    context: ToolContext & {
      toolMap: Map<string, Tool>;
      lockManager?: LockManager;
    } & ToolExecutorCallbacks,
    signal: AbortSignal,
  ): Promise<ToolResult[]> {
    const toolMap = context.toolMap;
    const lockManager = context.lockManager;
    const ctx = context;
    const lm = lockManager ?? new LockManager();
    const n = calls.length;
    const results: ToolResult[] = new Array(n);
    const maxParallel = this.maxParallel;
    const bashConcurrency = this.bashConcurrency;
    const bashOnlyShellTool =
      ctx.bashOnly === true ? resolveShellToolName(toolMap.keys()) : undefined;
    const onToolStart = context.onToolStart;
    const onToolComplete = context.onToolComplete;

    const notifyStart = (call: ToolCall, index: number): void => {
      if (!onToolStart) return;
      try {
        onToolStart(call, index);
      } catch {
        // Callback errors must never break tool execution.
      }
    };

    const notifyComplete = (
      call: ToolCall,
      result: ToolResult,
      index: number,
      durationMs: number,
    ): void => {
      if (!onToolComplete) return;
      try {
        onToolComplete(call, result, index, durationMs);
      } catch {
        // Callback errors must never break tool execution.
      }
    };

    const acquire = async (call: ToolCall): Promise<Release> => {
      if (isBash(call)) {
        return bashConcurrency === "parallel"
          ? lm.acquireGlobalBarrier(signal)
          : lm.acquireGlobal(signal);
      }
      if (call.name === "webfetch" || call.name === "websearch") {
        return () => {};
      }
      if (isRemote(call)) {
        return () => {};
      }
      if (call.name === "question") {
        // A turn may request several questions at once. Only one prompt can
        // own the UI, so queue them like OpenCode's pending-form list.
        return lm.acquireWrite("__question__", signal);
      }
      const key = resourceKey(call, ctx.workspace);
      if (key === "") return () => {};
      const tool = toolMap.get(call.name);
      const readOnly = tool?.annotations?.readOnlyHint === true;
      if (isMutation(call)) return lm.acquireWrite(key, signal);
      // Default unclassified path-bearing tools (including those without
      // annotations) to a write lock to avoid concurrent writes.
      if (readOnly !== true) {
        return lm.acquireWrite(key, signal);
      }
      return lm.acquireRead(key, signal);
    };

    let active = 0;
    const queue: Array<() => void> = [];
    function acquireSlot(signal: AbortSignal): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        const onAbort = () => {
          const idx = queue.indexOf(resolveWrapped);
          if (idx >= 0) queue.splice(idx, 1);
          reject(new DOMException("aborted", "AbortError"));
        };
        const resolveWrapped = () => {
          signal.removeEventListener("abort", onAbort);
          active++;
          resolve();
        };
        if (active < maxParallel) {
          active++;
          resolve();
          return;
        }
        const wrapped = resolveWrapped;
        queue.push(wrapped);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    function releaseSlot() {
      if (queue.length > 0) {
        const next = queue.shift()!;
        next();
      } else {
        active--;
      }
    }

    const tasks = calls.map((call, i) => {
      return (async () => {
        let execStartedAt: number | undefined;
        try {
          const alias = resolveToolAlias(call.name, toolMap);
          const aliasedFrom = alias ? call.name : undefined;
          const targetCall: ToolCall = alias
            ? { ...call, name: alias.name }
            : call;
          const tool = alias?.tool ?? toolMap.get(call.name);
          const disabledName = ctx.isToolDisabled
            ? (matchDisabledAlias(call.name, ctx.isToolDisabled) ??
              matchDisabledAlias(targetCall.name, ctx.isToolDisabled))
            : undefined;
          if (disabledName) {
            results[i] = {
              toolCallId: call.id,
              name: call.name,
              content: toolDisabledMessage(disabledName),
              isError: true,
            };
            return;
          }
          if (ctx.bashOnly === true && targetCall.name !== bashOnlyShellTool) {
            results[i] = {
              toolCallId: call.id,
              name: call.name,
              content: bashOnlyBlockMessage(targetCall.name),
              isError: true,
            };
            return;
          }
          if (
            (ctx.mode as "plan" | "yolo" | undefined) === "plan" &&
            !isPlanToolAllowedForCall(
              targetCall.name,
              targetCall.arguments,
              tool?.annotations?.readOnlyHint === true,
            )
          ) {
            // Plan mode blocks the mutating built-ins. MCP and extension tools
            // are not built-ins, so they must either declare `readOnlyHint` or
            // are treated as mutating and blocked until the mode is lifted.
            results[i] = {
              toolCallId: call.id,
              name: call.name,
              content: planModeBlockMessage(targetCall.name),
              isError: true,
            };
            return;
          }
          if (signal.aborted) {
            results[i] = {
              toolCallId: call.id,
              name: call.name,
              content: "USER_CANCELLED",
              isError: true,
            };
            return;
          }
          let release: Release | undefined;
          try {
            await acquireSlot(signal);
          } catch {
            results[i] = {
              toolCallId: call.id,
              name: call.name,
              content: "USER_CANCELLED",
              isError: true,
            };
            return;
          }
          try {
            const permissionResult = await personaPermissionResult(
              targetCall,
              ctx,
              signal,
            );
            if (permissionResult) {
              results[i] = permissionResult;
              return;
            }
            release = await acquire(targetCall);
            if (signal.aborted) {
              results[i] = {
                toolCallId: call.id,
                name: call.name,
                content: "USER_CANCELLED",
                isError: true,
              };
              return;
            }
            if (!tool) {
              results[i] = {
                toolCallId: call.id,
                name: call.name,
                content: `TOOL_NOT_FOUND: ${call.name}`,
                isError: true,
              };
            } else {
              const repaired = repairToolInput(
                targetCall.arguments,
                tool.definition.parameters,
              );
              const args = isRecord(repaired) ? repaired : targetCall.arguments;
              const deliveryCall: ToolCall =
                aliasedFrom !== undefined || args !== targetCall.arguments
                  ? { ...targetCall, arguments: args }
                  : targetCall;
              notifyStart(call, i);
              execStartedAt = Date.now();
              const r = await tool.execute(deliveryCall, ctx);
              results[i] = aliasedFrom
                ? { ...r, content: withToolRepairNote(r.content, aliasedFrom) }
                : r;
            }
          } catch (err) {
            results[i] = {
              toolCallId: call.id,
              name: call.name,
              content: `COMMAND_FAILED: ${err instanceof Error ? err.message : String(err)}`,
              isError: true,
            };
          } finally {
            if (release) release();
            releaseSlot();
          }
        } finally {
          const durationMs =
            execStartedAt === undefined
              ? 0
              : Math.max(0, Date.now() - execStartedAt);
          if (results[i] !== undefined) {
            notifyComplete(call, results[i], i, durationMs);
          }
        }
      })();
    });

    await Promise.all(tasks);
    return results;
  }
}
