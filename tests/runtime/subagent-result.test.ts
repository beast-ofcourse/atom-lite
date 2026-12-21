import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RESULT_OUTPUT_CAP,
  createSubmitResultTool,
  type SubagentResultState,
} from "../../dist/runtime/subagent-result.js";
import { parseSubagentContract } from "../../dist/runtime/subagent-contract.js";
import type { Tool, ToolContext } from "../../dist/tools/types.js";
import type { ToolCall } from "../../dist/types.js";

const ctx: ToolContext = {
  workspace: process.cwd(),
  signal: new AbortController().signal,
};

function freshState(): SubagentResultState {
  return { accepted: false, rejectedCount: 0 };
}

function call(args: Record<string, unknown>): ToolCall {
  return { id: "call-submit", name: "submit_result", arguments: args };
}

async function submit(
  tool: Tool,
  args: Record<string, unknown>,
): Promise<Awaited<ReturnType<Tool["execute"]>>> {
  return tool.execute(call(args), ctx);
}

const objectSchema = {
  type: "object",
  properties: { answer: { type: "integer" } },
  required: ["answer"],
  additionalProperties: false,
};

test("submit_result advertises summary and optional data", () => {
  const tool = createSubmitResultTool({ state: freshState() });
  assert.equal(tool.definition.name, "submit_result");
  assert.match(tool.definition.description, /submit/i);
  const parameters = tool.definition.parameters as {
    type: string;
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: boolean;
  };
  assert.equal(parameters.type, "object");
  assert.deepEqual(parameters.required, ["summary"]);
  assert.equal(parameters.additionalProperties, false);
  assert.equal(
    (parameters.properties.summary as { type: string }).type,
    "string",
  );
  assert.deepEqual(parameters.properties.data, {});
});

test("accepts a summary without data when no schema is declared", async () => {
  const state = freshState();
  const result = await submit(createSubmitResultTool({ state }), {
    summary: "done",
  });
  assert.equal(result.content, "RESULT_ACCEPTED");
  assert.equal(result.endTurn, true);
  assert.equal(result.isError, undefined);
  assert.equal(state.accepted, true);
  assert.deepEqual(state.submission, { summary: "done" });
});

test("accepts summary and data without a schema", async () => {
  const state = freshState();
  const data = { nested: [1, "two", null] };
  const result = await submit(createSubmitResultTool({ state }), {
    summary: "done",
    data,
  });
  assert.equal(result.content, "RESULT_ACCEPTED");
  assert.equal(result.endTurn, true);
  assert.deepEqual(state.submission, { summary: "done", data });
});

test("rejects a missing or empty summary", async () => {
  for (const args of [
    {},
    { summary: "" },
    { summary: "   " },
    { summary: 3 },
  ]) {
    const state = freshState();
    const result = await submit(createSubmitResultTool({ state }), args);
    assert.equal(result.isError, true);
    assert.equal(result.endTurn, false);
    assert.match(result.content, /^RESULT_INVALID:/);
    assert.equal(state.accepted, false);
    assert.equal(state.rejectedCount, 1);
    assert.equal(state.lastRejection?.code, "RESULT_INVALID");
  }
});

test("schema requires data", async () => {
  const state = freshState();
  const result = await submit(
    createSubmitResultTool({ state, outputSchema: objectSchema }),
    { summary: "done" },
  );
  assert.equal(result.isError, true);
  assert.equal(result.endTurn, false);
  assert.match(result.content, /RESULT_INVALID/);
  assert.equal(state.rejectedCount, 1);
});

test("schema validation errors are returned with paths and messages", async () => {
  const state = freshState();
  const tool = createSubmitResultTool({ state, outputSchema: objectSchema });
  const wrongType = await submit(tool, {
    summary: "done",
    data: { answer: "not an integer" },
  });
  assert.equal(wrongType.isError, true);
  assert.match(wrongType.content, /\/answer/);
  assert.match(wrongType.content, /must be integer/);
  assert.deepEqual(state.lastRejection?.details, [
    { path: "/answer", message: "must be integer" },
  ]);

  const missing = await submit(tool, { summary: "done", data: {} });
  assert.equal(missing.isError, true);
  assert.match(missing.content, /must have required properties answer/);
  assert.equal(state.rejectedCount, 2);
});

test("valid schema data is accepted", async () => {
  const state = freshState();
  const result = await submit(
    createSubmitResultTool({ state, outputSchema: objectSchema }),
    { summary: "done", data: { answer: 42 } },
  );
  assert.equal(result.content, "RESULT_ACCEPTED");
  assert.equal(result.endTurn, true);
  assert.equal(state.accepted, true);
  assert.deepEqual(state.submission, { summary: "done", data: { answer: 42 } });
});

test("three rejections can be corrected in the same turn", async () => {
  const state = freshState();
  const tool = createSubmitResultTool({ state, outputSchema: objectSchema });
  for (let i = 0; i < 3; i++) {
    const rejected = await submit(tool, { summary: "done", data: {} });
    assert.equal(rejected.isError, true);
    assert.equal(rejected.endTurn, false);
  }
  assert.equal(state.rejectedCount, 3);
  assert.equal(state.terminalError, undefined);
  const accepted = await submit(tool, {
    summary: "fixed",
    data: { answer: 1 },
  });
  assert.equal(accepted.content, "RESULT_ACCEPTED");
  assert.equal(accepted.endTurn, true);
  assert.equal(state.accepted, true);
  assert.equal(state.terminalError, undefined);
});

test("the fourth rejection is terminal", async () => {
  const state = freshState();
  const tool = createSubmitResultTool({ state, outputSchema: objectSchema });
  for (let i = 0; i < 3; i++) {
    await submit(tool, { summary: "done", data: {} });
  }
  const fourth = await submit(tool, { summary: "done", data: {} });
  assert.equal(fourth.isError, true);
  assert.equal(fourth.endTurn, true);
  assert.match(fourth.content, /RESULT_INVALID/);
  assert.equal(state.rejectedCount, 4);
  assert.equal(state.accepted, false);
  assert.equal(state.terminalError?.code, "RESULT_INVALID");
  assert.equal(
    state.terminalError?.message,
    "RESULT_INVALID: too many rejected submissions",
  );
});

test("a too-large summary is rejected with RESULT_TOO_LARGE", async () => {
  const state = freshState();
  const result = await submit(createSubmitResultTool({ state }), {
    summary: "x".repeat(RESULT_OUTPUT_CAP + 1),
  });
  assert.equal(result.isError, true);
  assert.match(result.content, /^RESULT_TOO_LARGE:/);
  assert.equal(state.lastRejection?.code, "RESULT_TOO_LARGE");
  assert.equal(state.accepted, false);
});

test("too-large serialized data is rejected with RESULT_TOO_LARGE", async () => {
  const state = freshState();
  const tool = createSubmitResultTool({ state, maxOutputBytes: 16 });
  const result = await submit(tool, {
    summary: "ok",
    data: "x".repeat(100),
  });
  assert.equal(result.isError, true);
  assert.match(result.content, /^RESULT_TOO_LARGE:/);
  assert.equal(state.rejectedCount, 1);
});

test("too-large submissions count toward the terminal limit", async () => {
  const state = freshState();
  const tool = createSubmitResultTool({ state, maxOutputBytes: 1 });
  for (let i = 0; i < 3; i++) {
    const result = await submit(tool, { summary: "too big" });
    assert.equal(result.endTurn, false);
  }
  const fourth = await submit(tool, { summary: "too big" });
  assert.equal(fourth.endTurn, true);
  assert.equal(state.terminalError?.code, "RESULT_INVALID");
});

test("non-serializable data is rejected as RESULT_INVALID", async () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  for (const data of [circular, 1n]) {
    const state = freshState();
    const result = await submit(createSubmitResultTool({ state }), {
      summary: "done",
      data,
    });
    assert.equal(result.isError, true);
    assert.equal(result.endTurn, false);
    assert.match(result.content, /^RESULT_INVALID:/);
    assert.equal(state.lastRejection?.code, "RESULT_INVALID");
  }
});

test("an accepted submission clears a previous terminal error", async () => {
  const state: SubagentResultState = {
    accepted: false,
    rejectedCount: 0,
    terminalError: { code: "RESULT_INVALID", message: "old" },
  };
  const result = await submit(createSubmitResultTool({ state }), {
    summary: "done",
  });
  assert.equal(result.content, "RESULT_ACCEPTED");
  assert.equal(state.terminalError, undefined);
});

test("a contract's outputSchema plugs into submit_result", async () => {
  const contract = parseSubagentContract({
    prompt: "x",
    outputSchema: objectSchema,
  });
  const state = freshState();
  const tool = createSubmitResultTool({
    state,
    outputSchema: contract.outputSchema,
  });
  const result = await submit(tool, { summary: "done", data: { answer: 7 } });
  assert.equal(result.content, "RESULT_ACCEPTED");
});
