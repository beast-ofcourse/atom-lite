import type { Tool as CodeModeTool } from "../codemode/index.js";
import type { ImagePart } from "../types.js";
import { resolveToolPermission } from "../agents/permissions.js";
import type {
  Result as CodeModeResult,
  Diagnostic as CodeModeDiagnostic,
} from "../codemode/codemode/codemode.js";
import type { AgentRuntime } from "../agent/loop.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import {
  renderCatalog,
  catalogCacheKey,
  type CatalogToolInput,
} from "../codemode/catalog.js";
import {
  hiddenTools,
  normalizeCodeModeSurface,
  type CodeModeSurface,
} from "../codemode/selection.js";
import { effectiveExposure, isScriptCallableExposure } from "./exposure.js";
import { toolDisabledMessage } from "./user-disabled.js";
import { TOOL_HASH_PARAM } from "../extensions/tool-adapter.js";

export interface CodeModeLimits {
  timeoutMs?: number;
  maxToolCalls?: number;
  maxOutputBytes?: number;
  /** Surface: `direct` lists direct, model-only, and loaded tools; `hybrid` keeps edit/write/bash direct; `execute` is catalog-first. Default `direct`. */
  mode?: CodeModeSurface;
}

type CodeModeModule = typeof import("../codemode/index.js") &
  Pick<typeof import("effect"), "Effect">;

type CmDiagnostic = CodeModeDiagnostic;

type CmResult = CodeModeResult;

// Code Mode pulls in the Effect runtime and its schema machinery. Loading it on
// first execution keeps that cost off every startup for the common case where
// the model never calls `execute`.
let codeModeModule: Promise<CodeModeModule> | undefined;

function loadCodeMode(): Promise<CodeModeModule> {
  codeModeModule ??= Promise.all([
    import("../codemode/index.js"),
    import("effect"),
  ]).then(([codeMode, effect]) => ({ ...codeMode, Effect: effect.Effect }));
  return codeModeModule;
}

interface AtomToolShape {
  definition: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
  readonly exposure?: string;
}

// Dots and `__` are namespace separators; canonical path is order-independent.
function canonicalToolKey(name: string): string {
  return name.split(/\.|__/).filter(Boolean).join(".");
}

/** Extension tools require echoing a definition hash on direct calls; scripts never see or must send it. */
function sanitizeParameters(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  if (!schema || typeof schema !== "object") return schema;
  const copy: Record<string, unknown> = { ...schema };
  if (
    copy.properties &&
    typeof copy.properties === "object" &&
    !Array.isArray(copy.properties)
  ) {
    const props = { ...(copy.properties as Record<string, unknown>) };
    delete props[TOOL_HASH_PARAM];
    copy.properties = props;
  }
  if (Array.isArray(copy.required)) {
    copy.required = copy.required.filter((key) => key !== TOOL_HASH_PARAM);
  }
  return copy;
}

function validateFetchUrl(raw: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    return undefined;
  if (parsed.username || parsed.password) return undefined;
  parsed.hash = "";
  return parsed.href;
}

function permissionErrorFor(
  ctx: ToolContext | null,
  url: string,
): string | undefined {
  const match = resolveToolPermission(ctx?.agentPermissions, "webfetch", url);
  if (!match || match.decision === "allow") return undefined;
  return `PERSONA_PERMISSION_DENIED: webfetch matched "${match.pattern}"`;
}

async function runFetch(
  mod: CodeModeModule,
  ctx: ToolContext | null,
  url: unknown,
  init: unknown,
): Promise<unknown> {
  const validated = validateFetchUrl(String(url ?? ""));
  if (!validated) {
    throw new Error(
      "FETCH_URL_INVALID: URL must be http(s) without credentials",
    );
  }
  const permErr = permissionErrorFor(ctx, validated);
  if (permErr) throw new Error(permErr);

  const opts = (init && typeof init === "object" ? init : {}) as Record<
    string,
    unknown
  >;
  const method = String(opts.method ?? "GET").toUpperCase();
  const headers = new Headers();
  const rawHeaders = opts.headers;
  if (rawHeaders && typeof rawHeaders === "object") {
    for (const [key, value] of Object.entries(
      rawHeaders as Record<string, unknown>,
    )) {
      if (value != null) headers.set(key, String(value));
    }
  }
  let body: any;
  if (opts.body != null) {
    body =
      typeof opts.body === "string" ||
      opts.body instanceof URLSearchParams ||
      opts.body instanceof ArrayBuffer ||
      ArrayBuffer.isView(opts.body)
        ? (opts.body as any)
        : JSON.stringify(opts.body);
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 30000);
  const onAbort = () => controller.abort();
  if (ctx?.signal?.aborted) controller.abort();
  else if (ctx?.signal)
    ctx.signal.addEventListener("abort", onAbort, { once: true });

  let current = validated;
  let currentMethod = method;
  let currentBody = body;
  let currentHeaders = new Headers(headers);
  let hops = 0;
  let response: Response;
  try {
    for (;;) {
      let res: Response;
      try {
        res = await fetch(current, {
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody,
          signal: controller.signal,
          redirect: "manual",
        });
      } catch (err) {
        if (timedOut) {
          throw new Error("FETCH_TIMEOUT: request exceeded 30000ms");
        }
        if (ctx?.signal?.aborted) {
          throw new Error("USER_CANCELLED");
        }
        throw new Error(
          `FETCH_FAILED: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const location = res.headers.get("location");
      if (location && [301, 302, 303, 307, 308].includes(res.status)) {
        await res.body?.cancel();
        if (hops >= 20) {
          throw new Error("FETCH_TOO_MANY_REDIRECTS: more than 20 redirects");
        }
        let nextHref: string;
        try {
          nextHref = new URL(location, current).href;
        } catch {
          throw new Error("FETCH_URL_INVALID: invalid redirect target");
        }
        const next = validateFetchUrl(nextHref);
        if (!next) {
          throw new Error(
            "FETCH_URL_INVALID: redirect target must be http(s) without credentials",
          );
        }
        const denied = permissionErrorFor(ctx, next);
        if (denied) throw new Error(denied);
        const crossOrigin = new URL(current).origin !== new URL(next).origin;
        if (crossOrigin) {
          currentHeaders.delete("authorization");
          currentHeaders.delete("cookie");
          currentHeaders.delete("proxy-authorization");
        }
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          currentMethod = "GET";
          currentBody = undefined;
          currentHeaders.delete("content-length");
        }
        current = next;
        hops++;
        continue;
      }
      response = res;
      break;
    }
  } finally {
    clearTimeout(timer);
    // The abort listener stays: the response body is read later by the
    // script, and aborting the controller is what cancels that read. The
    // listener is `once` and dies with the signal.
  }
  return new mod.Extension.StreamingResponse(response, hops > 0);
}

function renderDiagnostic(diagnostic: CmDiagnostic): string {
  const suggestions = diagnostic.suggestions ?? [];
  const base = `[${diagnostic.kind}] ${diagnostic.message}`;
  if (suggestions.length === 0) return base;
  return `${base}\nSuggestions:\n${suggestions.map((s) => `- ${s}`).join("\n")}`;
}

/** Honest rendering: failure message + suggestions, readable warnings, truncation notice, logs. */
export function formatCodeModeResult(
  result: CmResult,
  maxOutputBytes: number,
): string {
  const parts: string[] = [];

  if (result.ok === true) {
    const rendered = JSON.stringify(result.value);
    if (rendered !== undefined) parts.push(rendered);
  } else {
    const error = result.error ?? {
      kind: "ExecutionFailure",
      message: "Unknown error",
    };
    parts.push(`Code Mode failed (${error.kind}): ${error.message}`);
    const suggestions = error.suggestions ?? [];
    if (suggestions.length > 0) {
      parts.push(
        `Suggestions:\n${suggestions.map((s) => `- ${s}`).join("\n")}`,
      );
    }
  }

  const warnings = (result.ok === true ? result.warnings : undefined) ?? [];
  if (warnings.length > 0) {
    parts.push(
      `Warnings:\n${warnings.map((w) => `- ${renderDiagnostic(w)}`).join("\n")}`,
    );
  }

  if (result.truncated === true) {
    parts.push(`[output truncated; byte limit ${maxOutputBytes}]`);
  }

  const logs = Array.isArray(result.logs) ? result.logs.join("\n") : "";
  if (logs) parts.push(logs);

  return parts.filter(Boolean).join("\n\n");
}

export function createCodeModeTool(
  runtime: AgentRuntime,
  baseTools: readonly AtomToolShape[],
  limits: CodeModeLimits = {},
  loadedTools: ReadonlySet<string> = new Set(),
): Tool {
  const allBaseTools = baseTools.filter(
    (tool) => tool.definition.name !== "execute",
  );
  const atomTools = allBaseTools.filter((tool) =>
    isScriptCallableExposure(effectiveExposure(tool)),
  );
  const toolNames = atomTools.map((tool) => tool.definition.name).join(", ");
  const mode: CodeModeSurface = normalizeCodeModeSurface(limits.mode);
  // `timeoutMs` is the foreground wait budget; it never kills a script.
  const waitMs = limits.timeoutMs ?? 120000;
  const codeModeLimits = {
    maxToolCalls: limits.maxToolCalls ?? 500,
    maxOutputBytes: limits.maxOutputBytes ?? 100000,
  };
  const maxOutputBytes = codeModeLimits.maxOutputBytes;

  let prepared: Promise<CodeModeModule> | undefined;

  // Per-run context: inner calls use the job's signal, not the turn's;
  // a detached job is never cancelled by turn cancellation.
  interface RunContext {
    atomContext: ToolContext | null;
    parentCallId: string;
  }

  // Canonical paths; sorted so registration order cannot shadow. A tool and
  // a deeper path sharing its prefix coexist (vendored trie keeps both).
  const knownPaths: readonly string[] = [...atomTools]
    .map((tool) => canonicalToolKey(tool.definition.name))
    .filter(Boolean)
    .sort();

  function buildTools(
    mod: CodeModeModule,
    run: RunContext,
  ): Record<string, unknown> {
    const tools: Record<string, unknown> = {};
    const ordered = [...atomTools].sort((a, b) =>
      canonicalToolKey(a.definition.name).localeCompare(
        canonicalToolKey(b.definition.name),
      ),
    );
    for (const atomTool of ordered) {
      const name = atomTool.definition.name;
      const codeModeTool = mod.Tool.make({
        description: atomTool.definition.description,
        input: sanitizeParameters(
          atomTool.definition.parameters,
        ) as CodeModeTool.JsonSchema,
        output: {} as CodeModeTool.JsonSchema,
        execute: (input: unknown, context: { key: string }) =>
          mod.Effect.promise(async () => {
            const atomContext = run.atomContext ?? runtime.getCodeModeContext();
            if (!atomContext) {
              throw new Error("Code Mode has no active turn context.");
            }
            return runtime.runToolForCodeMode(
              name,
              input,
              context,
              atomContext,
              run.parentCallId,
            );
          }),
      });

      // Flat canonical key; vendored trie splits on `.` and keeps
      // tool + namespace at one node in any registration order.
      tools[canonicalToolKey(name)] = codeModeTool;
    }
    return tools;
  }

  async function prepare(): Promise<CodeModeModule> {
    prepared ??= loadCodeMode();
    try {
      return await prepared;
    } catch (error) {
      prepared = undefined;
      throw error;
    }
  }

  interface ScriptRun {
    content: string;
    isError: boolean;
    images: ImagePart[];
    details: {
      toolCalls: CmResult["toolCalls"];
      truncated: boolean | undefined;
      warnings: readonly CmDiagnostic[] | undefined;
    };
  }

  function preScan(
    mod: CodeModeModule,
    code: string,
  ): { disabledTool: string } | { diagnostic: CmDiagnostic } | undefined {
    const scanned = mod.CodeMode.scanTools(code) as
      | { _tag: "Success"; success: readonly string[] }
      | { _tag: "Failure"; failure: CmDiagnostic };
    if (scanned._tag === "Failure") return { diagnostic: scanned.failure };
    const known = new Set(knownPaths);
    const disabled = runtime
      .getDisabledTools()
      .map((name) => ({ name, key: canonicalToolKey(name) }));
    for (const raw of scanned.success) {
      const ref = canonicalToolKey(raw);
      // `search` (or `tools.search`) discovers tools; not an inventory path.
      if (ref === "search") continue;
      const disabledName =
        disabled.find((entry) => entry.key === ref)?.name ??
        (runtime.isToolDisabled(raw) ? raw : undefined);
      if (disabledName) return { disabledTool: disabledName };
      if (known.has(ref)) continue;
      const suggestionPath =
        knownPaths.find(
          (k) =>
            k.split(".")[0].toLowerCase() === ref.split(".")[0].toLowerCase(),
        ) ?? knownPaths[0];
      const suggestion = suggestionPath
        ? mod.CodeMode.toolExpression(suggestionPath)
        : undefined;
      return {
        diagnostic: {
          kind: "UnknownTool",
          message:
            `Unknown tool '${ref}'.` +
            (suggestion ? ` Did you mean ${suggestion}?` : ""),
          suggestions: suggestion ? [suggestion] : [],
        },
      };
    }
    return undefined;
  }

  // The script's lifetime is its own; no wall-clock kill, no restart replay.
  const runScript = async (
    code: string,
    signal: AbortSignal | undefined,
    parentCallId: string,
    baseContext: ToolContext | null,
  ): Promise<ScriptRun> => {
    const mod = await prepare();
    // Static pre-check: every referenced tool path must resolve before any
    // inner tool runs, so an unknown path fails with no side effects.
    const preError = preScan(mod, code);
    if (preError) {
      if ("disabledTool" in preError) {
        return {
          content: toolDisabledMessage(preError.disabledTool),
          isError: true,
          images: [],
          details: { toolCalls: [], truncated: false, warnings: undefined },
        };
      }
      return {
        content: formatCodeModeResult(
          { ok: false, error: preError.diagnostic, toolCalls: [] },
          maxOutputBytes,
        ),
        isError: true,
        images: [],
        details: { toolCalls: [], truncated: false, warnings: undefined },
      };
    }
    const runImages: ImagePart[] = [];
    const atomContext = baseContext
      ? {
          ...baseContext,
          signal: signal ?? baseContext.signal,
          codeModeImages: runImages,
        }
      : null;
    const tools = buildTools(mod, { atomContext, parentCallId });
    const fetchExtension = mod.Extension.make({
      name: "fetch",
      globals: {
        fetch: mod.Extension.async(async (url: unknown, init?: unknown) => {
          return runFetch(mod, atomContext, url, init);
        }),
      },
    }) as any;
    const result = await mod.Effect.runPromise(
      mod.CodeMode.execute({
        code,
        tools: tools as never,
        limits: codeModeLimits,
        extensions: [fetchExtension],
      }),
      signal ? { signal } : undefined,
    );
    const errorMessage =
      result.ok === true ? "" : (result.error?.message ?? "");
    if (errorMessage.startsWith("TOOL_DISABLED_BY_USER:")) {
      return {
        content: errorMessage,
        isError: true,
        images: runImages,
        details: {
          toolCalls: result.toolCalls,
          truncated: result.truncated,
          warnings: undefined,
        },
      };
    }
    return {
      content: formatCodeModeResult(result, maxOutputBytes),
      isError: result.ok !== true,
      images: runImages,
      details: {
        toolCalls: result.toolCalls,
        truncated: result.truncated,
        warnings: result.ok === true ? result.warnings : undefined,
      },
    };
  };

  // Catalog-first surface: render hidden-tool signatures into the system prompt.
  let catalogMemo: { key: string; text: string } | undefined;
  function applyCatalog(): void {
    if (mode === "direct") {
      catalogMemo = undefined;
      runtime.setCodeModeCatalog(null);
      return;
    }
    const hidden = hiddenTools(allBaseTools, mode, loadedTools);
    if (hidden.length === 0) {
      catalogMemo = undefined;
      runtime.setCodeModeCatalog(null);
      return;
    }
    const catalogTools: CatalogToolInput[] = hidden.map((tool) => ({
      name: tool.definition.name,
      description: tool.definition.description ?? "",
      parameters: sanitizeParameters(tool.definition.parameters ?? {}),
    }));
    const key = catalogCacheKey(catalogTools);
    if (catalogMemo?.key !== key) {
      catalogMemo = { key, text: renderCatalog(catalogTools) };
    }
    const intro =
      mode === "hybrid"
        ? "Hybrid Code Mode is active: `execute`, `edit`, `write`, `bash`, `question`, `task`, `goal`, `model-only` tools, and tools loaded by `tool_search` are offered directly; every tool below is callable only from a Code Mode script."
        : "Catalog-first Code Mode is active: `execute`, `question`, `task`, `goal`, `model-only` tools, and tools loaded by `tool_search` are offered directly; every tool below is callable only from a Code Mode script.";
    runtime.setCodeModeCatalog(`${intro}\n\n${catalogMemo.text}`);
  }
  applyCatalog();

  return {
    // Admitted in plan mode; every inner call is still gated per-tool.
    annotations: { readOnlyHint: true },
    definition: {
      name: "execute",
      description:
        "Run JavaScript in a confined Code Mode runtime to orchestrate multiple Atom Lite tools in one execution. " +
        "Use it when intermediate results can stay in-script: multi-file scans, filtered grep/glob hits, parallel independent calls, loops, pagination, aggregation, and verified batch edits. " +
        "Keep single calls direct when offered directly, and stay direct when each result decides the next step. " +
        "Write plain JavaScript; intermediate tool results stay inside the runtime and only the final result is returned. " +
        "Dotted or `__` tool names become nested namespaces. Call tools as `await tools.<name>({ ... })`, " +
        "in parallel with `Promise.allSettled`. " +
        "Unlisted tools: call `search('query')` (or `tools.search({ query })`) and copy a returned path verbatim; " +
        "do not build a path from a computed value. " +
        `Available tools: ${toolNames}.`,
      parameters: {
        type: "object",
        properties: {
          code: { type: "string" },
          background: { type: "boolean" },
          timeout: {
            type: "number",
            description:
              "Foreground wait budget in ms; overrides the configured wait. The script is not killed; it detaches as a job.",
          },
        },
        required: ["code"],
        additionalProperties: false,
      },
    },
    async execute(call, ctx): Promise<ToolResult> {
      const baseContext = runtime.getCodeModeContext();
      const args = call.arguments as {
        code?: unknown;
        background?: unknown;
        timeout?: unknown;
      };
      const code = String(args.code ?? "");
      const budgetMs =
        typeof args.timeout === "number" && Number.isFinite(args.timeout)
          ? Math.max(0, args.timeout)
          : waitMs;

      if (ctx.signal.aborted) {
        return {
          toolCallId: call.id,
          name: "execute",
          content: "USER_CANCELLED",
          isError: true,
        };
      }
      if (args.background === true) {
        if (!ctx.backgroundTasks) {
          return {
            toolCallId: call.id,
            name: "execute",
            content: "BACKGROUND_TASKS_UNAVAILABLE",
            isError: true,
          };
        }
        const controller = new AbortController();
        const job = ctx.backgroundTasks.startJob({
          kind: "codemode",
          title: "Code Mode script",
          command: "Code Mode script",
          enforceCapacity: true,
          recovery: { kind: "codemode", id: "pending", params: { code } },
          cancel: () => controller.abort(),
          run: async () =>
            (await runScript(code, controller.signal, call.id, baseContext))
              .content,
        });
        return {
          toolCallId: call.id,
          name: "execute",
          content: JSON.stringify({
            task_id: job.id,
            status: "running",
            outputPath: job.outputPath,
            notice:
              "Code Mode script started in the background. You will be notified when it finishes; do not poll.",
          }),
        };
      }

      const backgroundTasks = ctx.backgroundTasks;
      // No task manager: run to completion; only turn cancellation stops it.
      if (!backgroundTasks) {
        try {
          const run = await runScript(code, ctx.signal, call.id, baseContext);
          return {
            toolCallId: call.id,
            name: "execute",
            content: run.content,
            isError: run.isError,
            images: run.images,
            details: run.details,
          };
        } catch (err) {
          if (ctx.signal.aborted) {
            return {
              toolCallId: call.id,
              name: "execute",
              content: "USER_CANCELLED",
              isError: true,
            };
          }
          throw err;
        }
      }

      // Foreground wait with detach: never interrupts an inner tool call.
      const controller = new AbortController();
      let captured: ScriptRun | undefined;
      const job = backgroundTasks.startJob({
        kind: "codemode",
        title: "Code Mode script",
        command: "Code Mode script",
        recovery: { kind: "codemode", id: "pending", params: { code } },
        cancel: () => controller.abort(),
        run: async () => {
          const run = await runScript(
            code,
            controller.signal,
            call.id,
            baseContext,
          );
          captured = run;
          return run.content;
        },
      });

      let detached = false;
      const onAbort = () => {
        if (detached) return;
        controller.abort();
        backgroundTasks.cancel(job.id);
      };
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener("abort", onAbort, { once: true });

      try {
        const outcome = await backgroundTasks.waitDetailed(job.id, budgetMs);
        if (outcome?.timedOut) {
          // Script keeps running as a job; result arrives later.
          detached = true;
          return {
            toolCallId: call.id,
            name: "execute",
            content: JSON.stringify({
              task_id: job.id,
              status: "running",
              outputPath: job.outputPath,
              notice:
                "Code Mode script exceeded its foreground wait; it keeps running in the background. You will be notified when it finishes; do not poll.",
            }),
          };
        }
        if (ctx.signal.aborted) {
          return {
            toolCallId: call.id,
            name: "execute",
            content: "USER_CANCELLED",
            isError: true,
          };
        }
        if (captured) {
          return {
            toolCallId: call.id,
            name: "execute",
            content: captured.content,
            isError: captured.isError,
            images: captured.images,
            details: captured.details,
          };
        }
        const task = outcome?.task;
        return {
          toolCallId: call.id,
          name: "execute",
          content:
            task?.output ||
            task?.error ||
            "Code Mode failed (ExecutionFailure): Unknown error",
          isError: true,
        };
      } finally {
        ctx.signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
