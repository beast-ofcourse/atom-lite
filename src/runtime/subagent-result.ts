import type { Tool, ToolResult } from "../tools/types.js";
import type { ToolCall } from "../types.js";
import { validateResultData } from "./subagent-contract.js";

export interface SubagentSubmission {
  summary: string;
  data?: unknown;
}

export interface SubagentResultState {
  submission?: SubagentSubmission;
  accepted: boolean;
  rejectedCount: number;
  lastRejection?: { code: string; message: string; details?: unknown };
  terminalError?: { code: string; message: string; details?: unknown };
}

export const RESULT_OUTPUT_CAP = 30_000;

const MAX_REJECTED_SUBMISSIONS = 3;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createSubmitResultTool(options: {
  outputSchema?: Record<string, unknown>;
  state: SubagentResultState;
  maxOutputBytes?: number;
}): Tool {
  const { outputSchema, state, maxOutputBytes = RESULT_OUTPUT_CAP } = options;

  const reject = (
    call: ToolCall,
    code: string,
    message: string,
    details?: unknown,
  ): ToolResult => {
    state.rejectedCount += 1;
    state.lastRejection = {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    };
    if (state.rejectedCount > MAX_REJECTED_SUBMISSIONS) {
      state.terminalError = {
        code: "RESULT_INVALID",
        message: "RESULT_INVALID: too many rejected submissions",
        ...(details === undefined ? {} : { details }),
      };
      return {
        toolCallId: call.id,
        name: call.name,
        content: `${code}: ${message}\nRESULT_INVALID: too many rejected submissions`,
        isError: true,
        endTurn: true,
      };
    }
    return {
      toolCallId: call.id,
      name: call.name,
      content: `${code}: ${message}`,
      isError: true,
      endTurn: false,
    };
  };

  return {
    definition: {
      name: "submit_result",
      description:
        "Submit the final result for this task: a concise summary and optional structured data. Submitting ends the turn.",
      parameters: {
        type: "object",
        properties: {
          summary: {
            type: "string",
            description: "Concise summary of the completed work.",
          },
          data: {},
        },
        required: ["summary"],
        additionalProperties: false,
      },
    },
    async execute(call: ToolCall): Promise<ToolResult> {
      const args = call.arguments ?? {};
      const summary = args.summary;
      if (typeof summary !== "string" || summary.trim() === "") {
        return reject(
          call,
          "RESULT_INVALID",
          "summary must be a non-empty string",
        );
      }

      const data = args.data;
      let serialized: string;
      try {
        serialized = JSON.stringify(
          data === undefined ? { summary } : { summary, data },
        );
      } catch (error) {
        return reject(
          call,
          "RESULT_INVALID",
          `result is not JSON-serializable: ${errorMessage(error)}`,
        );
      }

      if (
        Buffer.byteLength(summary, "utf8") > maxOutputBytes ||
        Buffer.byteLength(serialized, "utf8") > maxOutputBytes
      ) {
        return reject(
          call,
          "RESULT_TOO_LARGE",
          `result exceeds the ${maxOutputBytes}-byte output cap`,
          { limit: maxOutputBytes },
        );
      }

      if (outputSchema) {
        if (data === undefined) {
          return reject(
            call,
            "RESULT_INVALID",
            "data is required by the task output schema",
          );
        }
        const errors = validateResultData(outputSchema, data);
        if (errors.length > 0) {
          return reject(
            call,
            "RESULT_INVALID",
            `data does not match the output schema: ${errors
              .map((error) => `${error.path}: ${error.message}`)
              .join("; ")}`,
            errors,
          );
        }
      }

      state.submission = data === undefined ? { summary } : { summary, data };
      state.accepted = true;
      state.terminalError = undefined;
      return {
        toolCallId: call.id,
        name: call.name,
        content: "RESULT_ACCEPTED",
        endTurn: true,
      };
    },
  };
}
