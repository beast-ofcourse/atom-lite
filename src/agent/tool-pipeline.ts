import path from "node:path";
import type { AtomEvent } from "../extensions/types.js";
import {
  getDiagnostics as getLspDiagnostics,
  touchFile as touchLspFile,
} from "../lsp/index.js";
import type { LockManager } from "../runtime/locks.js";
import { executeToolBatch } from "../runtime/scheduler.js";
import type { Tool, ToolContext, ToolResult } from "../tools/types.js";
import type { ToolCall } from "../types.js";

export const LSP_DIAGNOSTICS_TOTAL_BUDGET_MS = 1000;

export interface ToolProgressEvent {
  readonly toolCallId: string;
  readonly name: string;
  readonly status: "started" | "completed" | "blocked";
  readonly step: number;
  readonly durationMs?: number;
  readonly isError?: boolean;
}

export interface ToolBatchRequest {
  step: number;
  toolCalls: ToolCall[];
  workspace: string;
  toolMap: Map<string, Tool>;
  toolContext: ToolContext;
  maxParallelToolCalls: number;
  maxToolOutputBytes: number;
  signal: AbortSignal;
  lockManager: LockManager;
  bashConcurrency: "serial" | "parallel";
  dispatchExtension?: ((
    event: AtomEvent,
    payload: unknown,
  ) => Promise<unknown[]> | unknown[]) & {
    hasHandler?: (event: AtomEvent) => boolean;
  };
  truncateOutput: (content: string, limit: number) => string;
  onProgress?: (event: ToolProgressEvent) => void;
  onToolRun?: (
    name: string,
    isError: boolean | undefined,
    durationMs: number | undefined,
  ) => void;
  onChangedPath?: (filePath: string) => void;
  onBashCommand?: (command: string) => void;
  /**
   * Optional pre-execution gate invoked after extension `tool_call` hooks
   * (mutation/blocking) and before running `execCalls` or touching LSP files.
   * Used by `LoopGuard` to short-circuit repeated/oscillating tool batches.
   */
  beforeExecute?: (execCalls: ToolCall[]) =>
    | {
        readonly skip: true;
        readonly toolErrorMessage: string;
        readonly stopTurn: boolean;
      }
    | undefined;
  touchFile?: (absPath: string) => Promise<unknown>;
  getDiagnostics?: (
    absPath: string,
  ) => Promise<Map<string, Array<{ message: string }>>>;
  lspBudgetMs?: number;
}

export interface ToolBatchOutcome {
  orderedResults: ToolResult[];
  blockedIds: ReadonlySet<string>;
  terminate: boolean;
  firstToolStartAt: number | null;
  batchDurationMs: number;
  hasEndTurn: boolean;
  hasQuestionDismissed: boolean;
  /** True when `beforeExecute` short-circuited the batch (e.g. doom-loop guard). */
  loopGuarded?: boolean;
  /** True when `beforeExecute` requested ending the turn after recording synthetic results. */
  stopTurn?: boolean;
}

interface DispatchDecision {
  block?: unknown;
  terminate?: unknown;
  input?: unknown;
}

interface DiagnosticFetch {
  result: ToolResult;
  promise: Promise<string>;
}

function hasExtensionHandler(
  dispatch: ToolBatchRequest["dispatchExtension"],
  event: AtomEvent,
): boolean {
  if (!dispatch) return false;
  return dispatch.hasHandler ? dispatch.hasHandler(event) : true;
}

async function dispatchExtensionEvent(
  dispatch: ToolBatchRequest["dispatchExtension"],
  event: AtomEvent,
  payload: unknown,
): Promise<unknown[] | undefined> {
  if (!dispatch || !hasExtensionHandler(dispatch, event)) {
    return undefined;
  }
  return await dispatch(event, payload);
}

function hasQuestionDismissedFlag(result: ToolResult): boolean {
  const details = result.details;
  return (
    typeof details === "object" &&
    details !== null &&
    (details as { questionDismissed?: unknown }).questionDismissed === true
  );
}

export async function executeToolBatchPipeline(
  req: ToolBatchRequest,
): Promise<ToolBatchOutcome> {
  const touchFile = req.touchFile ?? touchLspFile;
  const getDiagnostics = req.getDiagnostics ?? getLspDiagnostics;
  const lspBudgetMs = Math.max(
    0,
    req.lspBudgetMs ?? LSP_DIAGNOSTICS_TOTAL_BUDGET_MS,
  );

  const emitProgress = (event: ToolProgressEvent): void => {
    if (!req.onProgress) return;
    try {
      req.onProgress(event);
    } catch {
      // Progress listener errors must never break pipeline execution.
    }
  };

  // Phase 1: Pre-execution extension hook (`tool_call`) — mutation, block, terminate.
  const blocked = new Set<string>();
  let terminate = false;
  if (hasExtensionHandler(req.dispatchExtension, "tool_call")) {
    for (const call of req.toolCalls) {
      const payload: {
        type: "tool_call";
        toolCallId: string;
        name: string;
        input: Record<string, unknown>;
      } = {
        type: "tool_call",
        toolCallId: call.id,
        name: call.name,
        input: call.arguments,
      };
      const results = await dispatchExtensionEvent(
        req.dispatchExtension,
        "tool_call",
        payload,
      );
      if (payload.input && payload.input !== call.arguments) {
        call.arguments = payload.input;
      }
      for (const r of results ?? []) {
        if (r && typeof r === "object") {
          const decision = r as DispatchDecision;
          if (decision.block) blocked.add(call.id);
          if (decision.terminate) terminate = true;
          if (decision.input) {
            call.arguments = decision.input as Record<string, unknown>;
          }
        }
      }
    }
  }

  // Synthesize results and execution lifecycle hooks for blocked calls.
  const blockedResults = new Map<string, ToolResult>();
  for (const call of req.toolCalls) {
    if (!blocked.has(call.id)) continue;
    const r: ToolResult = {
      toolCallId: call.id,
      name: call.name,
      content: "blocked by extension",
      isError: true,
    };
    blockedResults.set(call.id, r);
    emitProgress({
      toolCallId: call.id,
      name: call.name,
      status: "blocked",
      step: req.step,
      isError: true,
    });
    await dispatchExtensionEvent(
      req.dispatchExtension,
      "tool_execution_start",
      {
        type: "tool_execution_start",
        toolCallId: call.id,
        name: call.name,
        args: call.arguments,
      },
    );
    await dispatchExtensionEvent(req.dispatchExtension, "tool_execution_end", {
      type: "tool_execution_end",
      toolCallId: call.id,
      name: call.name,
      result: r,
      isError: true,
    });
  }

  // Phase 2: Pre-execution gate (e.g. doom-loop guard) & LSP touch.
  const execCalls = req.toolCalls.filter((c) => !blocked.has(c.id));
  if (execCalls.length > 0 && req.beforeExecute) {
    const preDecision = req.beforeExecute(execCalls);
    if (preDecision?.skip) {
      const syntheticResults: ToolResult[] = req.toolCalls.map((call) => ({
        toolCallId: call.id,
        name: call.name,
        content: preDecision.toolErrorMessage,
        isError: true,
      }));
      return {
        orderedResults: syntheticResults,
        blockedIds: blocked,
        terminate,
        firstToolStartAt: null,
        batchDurationMs: 0,
        hasEndTurn: false,
        hasQuestionDismissed: false,
        loopGuarded: true,
        stopTurn: preDecision.stopTurn,
      };
    }
  }
  for (const call of execCalls) {
    if (call.name === "bash" && typeof call.arguments?.command === "string") {
      req.onBashCommand?.(call.arguments.command);
    }
    const pathArg = call.arguments?.path;
    if (typeof pathArg === "string") {
      if (call.name === "write" || call.name === "edit") {
        req.onChangedPath?.(pathArg);
      }
      try {
        void Promise.resolve(
          touchFile(path.resolve(req.workspace, pathArg)),
        ).catch(() => {});
      } catch {
        // Best effort.
      }
    }
  }

  // Phase 3: Progressive execution + overlapping LSP diagnostics.
  const durations = new Map<string, number>();
  const diagnosticFetches: DiagnosticFetch[] = [];
  let firstToolStartAt: number | null = null;
  let batchDurationMs = 0;
  let execResults: ToolResult[] = [];

  if (execCalls.length > 0) {
    const batchStartedAt = Date.now();
    firstToolStartAt = batchStartedAt;
    execResults = await executeToolBatch(
      execCalls,
      req.toolMap,
      req.toolContext,
      req.maxParallelToolCalls,
      req.signal,
      req.lockManager,
      req.bashConcurrency,
      {
        onToolStart: (call) => {
          emitProgress({
            toolCallId: call.id,
            name: call.name,
            status: "started",
            step: req.step,
          });
        },
        onToolComplete: (call, result, _index, durationMs) => {
          emitProgress({
            toolCallId: call.id,
            name: call.name,
            status: "completed",
            step: req.step,
            durationMs,
            isError: result.isError === true,
          });
          durations.set(result.toolCallId, durationMs);
          const callPath = call.arguments?.path;
          if (
            (call.name === "write" || call.name === "edit") &&
            typeof callPath === "string"
          ) {
            const filePath = path.resolve(req.workspace, callPath);
            const promise = (async (): Promise<string> => {
              try {
                const diags = await getDiagnostics(filePath);
                const messages = [...diags.values()]
                  .flat()
                  .map((d) => d.message);
                return messages.length === 0
                  ? ""
                  : `\nLSP diagnostics:\n${messages.join("\n")}`;
              } catch {
                return "";
              }
            })();
            diagnosticFetches.push({ result, promise });
          }
        },
      },
    );
    batchDurationMs = Math.max(0, Date.now() - batchStartedAt);
  }

  // Phase 4: Telemetry, `tool_result` extension patches, ordering, truncation,
  // and bounded settle of overlapping LSP diagnostics.
  if (req.onToolRun) {
    for (const r of execResults) {
      req.onToolRun(r.name, r.isError, durations.get(r.toolCallId));
    }
  }

  const resultMap = new Map<string, ToolResult>();
  for (const r of blockedResults.values()) {
    resultMap.set(r.toolCallId, r);
  }

  if (hasExtensionHandler(req.dispatchExtension, "tool_result")) {
    await Promise.all(
      execResults.map(async (r) => {
        const payload: {
          type: "tool_result";
          toolCallId: string;
          name: string;
          content: string;
          details: unknown;
          structuredContent: unknown;
          isError: boolean | undefined;
          usage: unknown;
        } = {
          type: "tool_result",
          toolCallId: r.toolCallId,
          name: r.name,
          content: r.content,
          details: r.details,
          structuredContent: r.structuredContent,
          isError: r.isError,
          usage: r.usage,
        };
        await dispatchExtensionEvent(
          req.dispatchExtension,
          "tool_result",
          payload,
        );
        r.content = payload.content ?? r.content;
        r.details = payload.details ?? r.details;
        r.structuredContent = payload.structuredContent ?? r.structuredContent;
        r.isError = payload.isError ?? r.isError;
        r.usage = payload.usage ?? r.usage;
        resultMap.set(r.toolCallId, r);
      }),
    );
  } else {
    for (const r of execResults) {
      resultMap.set(r.toolCallId, r);
    }
  }

  const orderedResults: ToolResult[] = [];
  for (const c of req.toolCalls) {
    const r = resultMap.get(c.id);
    if (r) orderedResults.push(r);
  }

  for (const r of orderedResults) {
    if (typeof r.content === "string") {
      r.content = req.truncateOutput(r.content, req.maxToolOutputBytes);
    }
  }

  if (diagnosticFetches.length > 0) {
    let sharedTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const sharedTimeout = new Promise<string>((resolve) => {
      sharedTimer = setTimeout(() => resolve(""), lspBudgetMs);
    });

    const all = Promise.all(
      diagnosticFetches.map(async ({ result, promise }) => {
        try {
          const addition = await Promise.race([promise, sharedTimeout]);
          if (!settled && addition) {
            result.content = `${result.content}${addition}`;
          }
        } catch {
          // Best effort.
        }
      }),
    ).finally(() => {
      settled = true;
      clearTimeout(sharedTimer);
    });
    await all;
  }

  const hasEndTurn = orderedResults.some((r) => r.endTurn === true);
  const hasQuestionDismissed =
    !req.signal.aborted &&
    orderedResults.some((r) => hasQuestionDismissedFlag(r));

  return {
    orderedResults,
    blockedIds: blocked,
    terminate,
    firstToolStartAt,
    batchDurationMs,
    hasEndTurn,
    hasQuestionDismissed,
  };
}
