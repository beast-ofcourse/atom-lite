import type { Tool as CodeModeTool } from "../codemode/index.js";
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
import { hiddenTools, type CodeModeSurface } from "../codemode/selection.js";
import { TOOL_HASH_PARAM } from "../extensions/tool-adapter.js";

export interface CodeModeLimits {
  timeoutMs?: number;
  maxToolCalls?: number;
  maxOutputBytes?: number;
  /** Catalog-first surface (`execute` + session tools) vs `direct`. Default `direct`. */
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
): Tool {
  const atomTools = baseTools.filter(
    (tool) => tool.definition.name !== "execute",
  );
  const toolNames = atomTools.map((tool) => tool.definition.name).join(", ");
  const mode: CodeModeSurface = limits.mode ?? "direct";
  const resolvedLimits = {
    timeoutMs: limits.timeoutMs ?? 30000,
    maxToolCalls: limits.maxToolCalls ?? 100,
    maxOutputBytes: limits.maxOutputBytes ?? 100000,
  };

  let prepared:
    | Promise<{ mod: CodeModeModule; tools: Record<string, unknown> }>
    | undefined;

  function buildTools(mod: CodeModeModule): Record<string, unknown> {
    const tools: Record<string, unknown> = {};
    for (const atomTool of atomTools) {
      const name = atomTool.definition.name;
      const codeModeTool = mod.Tool.make({
        description: atomTool.definition.description,
        input: sanitizeParameters(
          atomTool.definition.parameters,
        ) as CodeModeTool.JsonSchema,
        output: {} as CodeModeTool.JsonSchema,
        execute: (input: unknown, context: { key: string }) =>
          mod.Effect.promise(async () => {
            const atomContext = runtime.getCodeModeContext();
            if (!atomContext) {
              throw new Error("Code Mode has no active turn context.");
            }
            return runtime.runToolForCodeMode(
              name,
              input,
              context,
              atomContext,
            );
          }),
      });

      // Tool names using dots or MCP's `__` separator become nested namespaces,
      // so `mcp__server__tool` is callable as `tools.mcp.server.tool(...)`.
      const segments = name.split(/\.|__/).filter(Boolean);
      let current: Record<string, unknown> = tools;
      for (let i = 0; i < segments.length - 1; i++) {
        const segment = segments[i];
        if (
          typeof current[segment] !== "object" ||
          current[segment] === null ||
          Array.isArray(current[segment])
        ) {
          current[segment] = {};
        }
        current = current[segment] as Record<string, unknown>;
      }
      current[segments[segments.length - 1]] = codeModeTool;
    }
    return tools;
  }

  async function prepare(): Promise<{
    mod: CodeModeModule;
    tools: Record<string, unknown>;
  }> {
    prepared ??= loadCodeMode().then((mod) => ({
      mod,
      tools: buildTools(mod),
    }));
    try {
      return await prepared;
    } catch (error) {
      prepared = undefined;
      throw error;
    }
  }

  const runCode = async (
    code: string,
    signal?: AbortSignal,
  ): Promise<string> => {
    const { mod, tools } = await prepare();
    const result = await mod.Effect.runPromise(
      mod.CodeMode.execute({
        code,
        tools: tools as never,
        limits: resolvedLimits,
      }),
      signal ? { signal } : undefined,
    );
    return formatCodeModeResult(
      result as unknown as CmResult,
      resolvedLimits.maxOutputBytes,
    );
  };

  // Catalog-first surface: render hidden-tool signatures into the system prompt.
  let catalogMemo: { key: string; text: string } | undefined;
  function applyCatalog(): void {
    if (mode !== "execute") {
      catalogMemo = undefined;
      runtime.setCodeModeCatalog(null);
      return;
    }
    const hidden = hiddenTools(atomTools, mode);
    const catalogTools: CatalogToolInput[] = hidden.map((tool) => ({
      name: tool.definition.name,
      description: tool.definition.description ?? "",
      parameters: sanitizeParameters(tool.definition.parameters ?? {}),
    }));
    const key = catalogCacheKey(catalogTools);
    if (catalogMemo?.key !== key) {
      catalogMemo = { key, text: renderCatalog(catalogTools) };
    }
    runtime.setCodeModeCatalog(
      `Catalog-first Code Mode is active: only \`execute\`, \`question\`, \`task\`, \`todo\`, and \`goal\` are offered directly; every tool below is callable only from a Code Mode script.\n\n${catalogMemo.text}`,
    );
  }
  applyCatalog();

  runtime.registerJobRecovery("codemode", async (descriptor) =>
    runCode(String(descriptor.params?.code ?? "")),
  );

  return {
    // Admitted in plan mode; every inner call is still gated per-tool.
    annotations: { readOnlyHint: true },
    definition: {
      name: "execute",
      description:
        "Run JavaScript in a confined Code Mode runtime to orchestrate multiple Atom Lite tools in one execution. " +
        "Write plain JavaScript; intermediate tool results stay inside the runtime and only the final result is returned. " +
        "Dotted or `__` tool names become nested namespaces. Call tools as `await tools.<name>({ ... })`, " +
        "in parallel with `Promise.allSettled`. " +
        `Available tools: ${toolNames}.`,
      parameters: {
        type: "object",
        properties: {
          code: { type: "string" },
          background: { type: "boolean" },
        },
        required: ["code"],
        additionalProperties: false,
      },
    },
    async execute(call, ctx): Promise<ToolResult> {
      const args = call.arguments as { code?: unknown; background?: unknown };
      const code = String(args.code ?? "");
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
          recovery: { kind: "codemode", id: "pending", params: { code } },
          cancel: () => controller.abort(),
          run: () => runCode(code, controller.signal),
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
      const { mod, tools } = await prepare();
      const result = await mod.Effect.runPromise(
        mod.CodeMode.execute({
          code,
          tools: tools as never,
          limits: resolvedLimits,
        }),
        { signal: ctx.signal },
      );
      return {
        toolCallId: call.id,
        name: "execute",
        content: formatCodeModeResult(result, resolvedLimits.maxOutputBytes),
        isError: result.ok !== true,
        details: {
          toolCalls: result.toolCalls,
          truncated: result.truncated,
          warnings: result.ok === true ? result.warnings : undefined,
        },
      };
    },
  };
}
