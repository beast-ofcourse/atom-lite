// Regression tests for M9: an extension tool's declared JSON Schema is a
// contract, not a suggestion. Calls must be rejected before execute when the
// definition hash is stale/missing on a direct call, or when required, type,
// enum, minimum/maximum, or additionalProperties constraints fail. Code Mode
// inner calls never see the hash token, so they are exempt from presenting it.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extensionToolToAgentTool,
  TOOL_HASH_PARAM,
} from "../../dist/extensions/tool-adapter.js";
import { validateExtensionTool } from "../../dist/extensions/tool-validation.js";

const PARAMETERS = {
  type: "object",
  properties: {
    count: { type: "number", minimum: 1, maximum: 10 },
    mode: { type: "string", enum: ["fast", "safe"] },
    slug: { type: "string", pattern: "^[a-z]+(-[a-z]+)*$" },
    tags: { type: "array", items: { type: "string" } },
    nested: {
      type: "object",
      properties: { flag: { type: "boolean" } },
      required: ["flag"],
      additionalProperties: false,
    },
  },
  required: ["count", "mode"],
  additionalProperties: false,
};

function makeTool(
  parameters: Record<string, unknown> | undefined,
  calls: Array<Record<string, unknown>>,
) {
  return extensionToolToAgentTool(
    {
      name: "demo",
      label: "Demo",
      description: "demo tool",
      parameters,
      execute: async (_id: string, args: Record<string, unknown>) => {
        calls.push(args);
        return "ok";
      },
    } as any,
    {} as any,
    "demo-ext",
  );
}

function hashFor(tool: ReturnType<typeof makeTool>): string {
  const properties = tool.definition.parameters.properties as
    Record<string, { enum?: string[] }> | undefined;
  const hash = properties?.[TOOL_HASH_PARAM]?.enum?.[0];
  assert.ok(hash, "the tool definition advertises a definition hash");
  return hash;
}

function context(overrides: Record<string, unknown> = {}) {
  return {
    workspace: process.cwd(),
    signal: new AbortController().signal,
    ...overrides,
  } as any;
}

test("a direct call without the definition hash is rejected before execute", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = makeTool(PARAMETERS, calls);
  const result = await tool.execute(
    { id: "1", name: "demo", arguments: { count: 1, mode: "fast" } } as any,
    context(),
  );
  assert.equal(result.isError, true);
  assert.match(result.content, /definition token/);
  assert.equal(calls.length, 0);
});

test("a stale definition hash is rejected before execute", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = makeTool(PARAMETERS, calls);
  const result = await tool.execute(
    {
      id: "2",
      name: "demo",
      arguments: { [TOOL_HASH_PARAM]: "stale", count: 1, mode: "fast" },
    } as any,
    context(),
  );
  assert.equal(result.isError, true);
  assert.match(result.content, /definition changed/);
  assert.equal(calls.length, 0);
});

test("missing required arguments are rejected before execute", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = makeTool(PARAMETERS, calls);
  const result = await tool.execute(
    {
      id: "3",
      name: "demo",
      arguments: { [TOOL_HASH_PARAM]: hashFor(tool), mode: "fast" },
    } as any,
    context(),
  );
  assert.equal(result.isError, true);
  assert.match(result.content, /arguments\.count: required/);
  assert.equal(calls.length, 0);
});

test("a value outside the declared enum is rejected before execute", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = makeTool(PARAMETERS, calls);
  const result = await tool.execute(
    {
      id: "4",
      name: "demo",
      arguments: {
        [TOOL_HASH_PARAM]: hashFor(tool),
        count: 1,
        mode: "turbo",
      },
    } as any,
    context(),
  );
  assert.equal(result.isError, true);
  assert.match(result.content, /arguments\.mode: expected one of/);
  assert.equal(calls.length, 0);
});

test("a value that coercion cannot fix is rejected for its type", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = makeTool(PARAMETERS, calls);
  const result = await tool.execute(
    {
      id: "5",
      name: "demo",
      arguments: {
        [TOOL_HASH_PARAM]: hashFor(tool),
        count: "not-a-number",
        mode: "fast",
      },
    } as any,
    context(),
  );
  assert.equal(result.isError, true);
  assert.match(result.content, /arguments\.count: expected number/);
  assert.equal(calls.length, 0);
});

test("minimum and maximum bounds are rejected before execute", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = makeTool(PARAMETERS, calls);
  const hash = hashFor(tool);
  const below = await tool.execute(
    {
      id: "6",
      name: "demo",
      arguments: { [TOOL_HASH_PARAM]: hash, count: 0, mode: "fast" },
    } as any,
    context(),
  );
  assert.equal(below.isError, true);
  assert.match(below.content, /arguments\.count: must be >= 1/);

  const above = await tool.execute(
    {
      id: "7",
      name: "demo",
      arguments: { [TOOL_HASH_PARAM]: hash, count: 11, mode: "fast" },
    } as any,
    context(),
  );
  assert.equal(above.isError, true);
  assert.match(above.content, /arguments\.count: must be <= 10/);
  assert.equal(calls.length, 0);
});

test("additional properties are rejected when the schema closes the object", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = makeTool(PARAMETERS, calls);
  const result = await tool.execute(
    {
      id: "8",
      name: "demo",
      arguments: {
        [TOOL_HASH_PARAM]: hashFor(tool),
        count: 1,
        mode: "fast",
        extra: true,
      },
    } as any,
    context(),
  );
  assert.equal(result.isError, true);
  assert.match(result.content, /arguments\.extra: unexpected property/);
  assert.equal(calls.length, 0);
});

test("nested required and additionalProperties are enforced", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = makeTool(PARAMETERS, calls);
  const hash = hashFor(tool);
  const missing = await tool.execute(
    {
      id: "9",
      name: "demo",
      arguments: {
        [TOOL_HASH_PARAM]: hash,
        count: 1,
        mode: "fast",
        nested: {},
      },
    } as any,
    context(),
  );
  assert.equal(missing.isError, true);
  assert.match(missing.content, /arguments\.nested\.flag: required/);

  const extra = await tool.execute(
    {
      id: "10",
      name: "demo",
      arguments: {
        [TOOL_HASH_PARAM]: hash,
        count: 1,
        mode: "fast",
        nested: { flag: true, extra: 1 },
      },
    } as any,
    context(),
  );
  assert.equal(extra.isError, true);
  assert.match(extra.content, /arguments\.nested\.extra: unexpected property/);
  assert.equal(calls.length, 0);
});

test("a string that violates the declared pattern is rejected before execute", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = makeTool(PARAMETERS, calls);
  const hash = hashFor(tool);
  const rejected = await tool.execute(
    {
      id: "13",
      name: "demo",
      arguments: {
        [TOOL_HASH_PARAM]: hash,
        count: 1,
        mode: "fast",
        slug: "Not A Slug",
      },
    } as any,
    context(),
  );
  assert.equal(rejected.isError, true);
  assert.match(rejected.content, /arguments\.slug: must match/);
  assert.equal(calls.length, 0);

  const accepted = await tool.execute(
    {
      id: "14",
      name: "demo",
      arguments: {
        [TOOL_HASH_PARAM]: hash,
        count: 1,
        mode: "fast",
        slug: "good-slug",
      },
    } as any,
    context(),
  );
  assert.notEqual(accepted.isError, true);
  assert.equal(calls.length, 1);
});

test("a valid call executes with coerced arguments and no hash forwarded", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = makeTool(PARAMETERS, calls);
  const result = await tool.execute(
    {
      id: "11",
      name: "demo",
      arguments: {
        [TOOL_HASH_PARAM]: hashFor(tool),
        count: "3",
        mode: "fast",
        tags: "solo",
      },
    } as any,
    context(),
  );
  assert.notEqual(result.isError, true);
  assert.equal(result.content, "ok");
  assert.deepEqual(calls, [{ count: 3, mode: "fast", tags: ["solo"] }]);
});

test("an inner Code Mode call is exempt from presenting the hash", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = makeTool(PARAMETERS, calls);
  const result = await tool.execute(
    {
      id: "parent::inner::1",
      name: "demo",
      arguments: { count: 1, mode: "fast" },
    } as any,
    context({ codeModeImages: [] }),
  );
  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 1);
});

test("a tool without a parameter schema still runs without a hash", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const tool = makeTool(undefined, calls);
  assert.equal(
    (tool.definition.parameters.properties as object | undefined)?.[
      TOOL_HASH_PARAM
    ],
    undefined,
  );
  const result = await tool.execute(
    { id: "12", name: "demo", arguments: {} } as any,
    context(),
  );
  assert.notEqual(result.isError, true);
  assert.equal(calls.length, 1);
});

test("Object.prototype names are not treated as supplied arguments", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const requiredTool = makeTool(
    {
      type: "object",
      properties: { toString: { type: "string" } },
      required: ["toString"],
    },
    calls,
  );
  const missing = await requiredTool.execute(
    {
      id: "proto-required",
      name: "demo",
      arguments: { [TOOL_HASH_PARAM]: hashFor(requiredTool) },
    } as any,
    context(),
  );
  assert.equal(missing.isError, true, "missing required toString was accepted");
  assert.match(missing.content, /arguments\.toString: required/);
  assert.equal(calls.length, 0);

  const closedTool = makeTool(
    {
      type: "object",
      properties: { count: { type: "number" } },
      additionalProperties: false,
    },
    calls,
  );
  const extra = await closedTool.execute(
    {
      id: "proto-extra",
      name: "demo",
      arguments: {
        [TOOL_HASH_PARAM]: hashFor(closedTool),
        toString: "not-allowed",
      },
    } as any,
    context(),
  );
  assert.equal(extra.isError, true, "extra toString was accepted");
  assert.match(extra.content, /arguments\.toString: unexpected property/);
  assert.equal(calls.length, 0);

  const errors = validateExtensionTool({
    name: "proto-schema",
    label: "p",
    description: "d",
    parameters: {
      type: "object",
      properties: { count: { type: "number" } },
      required: ["toString"],
    },
    execute: async () => "ok",
  });
  assert.match(errors.join("\n"), /unknown properties: toString/);
});
