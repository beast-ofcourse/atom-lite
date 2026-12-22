import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { repairToolInput } from "../../dist/runtime/tool-input-repair.js";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { readTool } from "../../dist/tools/index.js";
import { ToolExecutor } from "../../dist/runtime/tool-executor.js";

test("repairs stringified numbers and booleans", () => {
  const schema = {
    type: "object",
    properties: {
      offset: { type: "integer" },
      limit: { type: "integer" },
      ratio: { type: "number" },
      replaceAll: { type: "boolean" },
      enabled: { type: "boolean" },
    },
    required: ["offset"],
    additionalProperties: false,
  };
  const input = {
    offset: "20",
    limit: "10",
    ratio: "1.5",
    replaceAll: "true",
    enabled: "false",
  };
  assert.deepEqual(repairToolInput(input, schema), {
    offset: 20,
    limit: 10,
    ratio: 1.5,
    replaceAll: true,
    enabled: false,
  });
});

test("does not coerce empty, non-finite, fractional-integer, or unsafe strings", () => {
  const schema = {
    type: "object",
    properties: {
      count: { type: "integer" },
      amount: { type: "number" },
      blank: { type: "number" },
      infinite: { type: "number" },
      fraction: { type: "integer" },
      flag: { type: "boolean" },
    },
  };
  const input = {
    count: "9007199254740993",
    amount: "not-a-number",
    blank: "",
    infinite: "Infinity",
    fraction: "1.5",
    flag: "yes",
  };
  assert.deepEqual(repairToolInput(input, schema), {
    count: "9007199254740993",
    amount: "not-a-number",
    blank: "",
    infinite: "Infinity",
    fraction: "1.5",
    flag: "yes",
  });
});

test("parses stringified objects and arrays recursively", () => {
  const schema = {
    type: "object",
    properties: {
      nested: {
        type: "object",
        properties: {
          count: { type: "integer" },
          flags: { type: "array", items: { type: "boolean" } },
        },
        additionalProperties: false,
      },
      tags: { type: "array", items: { type: "integer" } },
    },
  };
  const input = {
    nested: '{"count":"3","flags":["true","false"]}',
    tags: '["1","2"]',
  };
  assert.deepEqual(repairToolInput(input, schema), {
    nested: { count: 3, flags: [true, false] },
    tags: [1, 2],
  });
  assert.deepEqual(repairToolInput({ tags: "not json" }, schema), {
    tags: "not json",
  });
});

test("drops optional placeholders only for plain non-nullable non-object properties", () => {
  const schema = {
    type: "object",
    properties: {
      keep: { type: "string" },
      nullString: { type: "string" },
      emptyObjectString: { type: "string" },
      nullInt: { type: "integer" },
      nullable: { type: ["string", "null"] },
      nullableFlag: { type: "string", nullable: true },
      untyped: {},
      enumValue: { type: "string", enum: ["a", "b"] },
      refValue: { $ref: "#/$defs/MaybeString" },
      requiredValue: { type: "string" },
      emptyObjectValue: {
        type: "object",
        properties: { x: { type: "number" } },
      },
    },
    required: ["keep", "requiredValue"],
    $defs: { MaybeString: { type: "string" } },
  };
  const input = {
    keep: "v",
    nullString: null,
    emptyObjectString: {},
    nullInt: null,
    nullable: null,
    nullableFlag: null,
    untyped: null,
    enumValue: null,
    refValue: null,
    requiredValue: null,
    emptyObjectValue: {},
  };
  assert.deepEqual(repairToolInput(input, schema), {
    keep: "v",
    nullable: null,
    nullableFlag: null,
    untyped: null,
    enumValue: null,
    refValue: null,
    requiredValue: null,
    emptyObjectValue: {},
  });
});

test("drops undeclared keys only for closed objects", () => {
  const closed = {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  };
  assert.deepEqual(
    repairToolInput({ path: "a.txt", extra: 1, other: "x" }, closed),
    { path: "a.txt" },
  );

  const open = {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  };
  const openInput = { path: "a.txt", extra: 1 };
  const openResult = repairToolInput(openInput, open) as Record<
    string,
    unknown
  >;
  assert.deepEqual(openResult, { path: "a.txt", extra: 1 });

  const patterned = {
    ...closed,
    patternProperties: { "^x-": { type: "string" } },
  };
  assert.deepEqual(repairToolInput({ path: "a.txt", extra: 1 }, patterned), {
    path: "a.txt",
    extra: 1,
  });
});

test("preserves identity for valid input and never mutates the original", () => {
  const schema = {
    type: "object",
    properties: {
      path: { type: "string" },
      nested: {
        type: "object",
        properties: { count: { type: "integer" } },
        additionalProperties: false,
      },
    },
    required: ["path"],
    additionalProperties: false,
  };
  const valid = { path: "a.txt", nested: { count: 3 } };
  assert.equal(repairToolInput(valid, schema), valid);

  const invalid = { path: "a.txt", nested: { count: "3", extra: true } };
  const repaired = repairToolInput(invalid, schema) as Record<string, any>;
  assert.deepEqual(repaired, { path: "a.txt", nested: { count: 3 } });
  assert.deepEqual(invalid, {
    path: "a.txt",
    nested: { count: "3", extra: true },
  });
  assert.notEqual(repaired.nested, invalid.nested);
});

test("resolves local refs, type arrays, and single-candidate compositions", () => {
  const schema = {
    type: "object",
    properties: {
      fromDefs: { $ref: "#/$defs/Count" },
      fromDefinitions: { $ref: "#/definitions/Flag" },
      escapedSlash: { $ref: "#/$defs/a~1b" },
      escapedTilde: { $ref: "#/$defs/a~0b" },
      nullableInt: { type: ["integer", "null"] },
      singleAnyOf: { anyOf: [{ type: "integer" }] },
      singleOneOf: {
        oneOf: [
          {
            type: "object",
            properties: { count: { type: "integer" } },
            additionalProperties: false,
          },
        ],
      },
      multiAnyOf: { anyOf: [{ type: "integer" }, { type: "boolean" }] },
    },
    $defs: {
      Count: { type: "integer" },
      "a/b": { type: "integer" },
      "a~b": { type: "boolean" },
    },
    definitions: {
      Flag: { type: "boolean" },
    },
  };
  const input = {
    fromDefs: "7",
    fromDefinitions: "true",
    escapedSlash: "8",
    escapedTilde: "false",
    nullableInt: "9",
    singleAnyOf: "10",
    singleOneOf: { count: "11", drop: 1 },
    multiAnyOf: "12",
  };
  assert.deepEqual(repairToolInput(input, schema), {
    fromDefs: 7,
    fromDefinitions: true,
    escapedSlash: 8,
    escapedTilde: false,
    nullableInt: 9,
    singleAnyOf: 10,
    singleOneOf: { count: 11 },
    multiAnyOf: "12",
  });
});

test("repairs through recursive refs at every nesting level", () => {
  const schema = {
    type: "object",
    properties: {
      count: { type: "integer" },
      child: { $ref: "#/$defs/Node" },
    },
    additionalProperties: false,
    $defs: {
      Node: {
        type: "object",
        properties: {
          count: { type: "integer" },
          child: { $ref: "#/$defs/Node" },
        },
        additionalProperties: false,
      },
    },
  };
  assert.deepEqual(
    repairToolInput(
      { count: "1", child: { count: "2", child: { count: "3" } } },
      schema,
    ),
    { count: 1, child: { count: 2, child: { count: 3 } } },
  );
});

test("repairs tuples, arrays, and typed dictionaries", () => {
  const schema = {
    type: "object",
    properties: {
      pair: {
        type: "array",
        prefixItems: [{ type: "integer" }, { type: "boolean" }],
        items: { type: "string" },
      },
      scores: {
        type: "object",
        additionalProperties: { type: "integer" },
      },
    },
  };
  assert.deepEqual(
    repairToolInput(
      { pair: ["1", "true", "keep"], scores: { a: "2", b: "3" } },
      schema,
    ),
    { pair: [1, true, "keep"], scores: { a: 2, b: 3 } },
  );
});

test("repairs nullable unions, both compositions, and scalar-to-array values", () => {
  const schema = {
    type: "object",
    properties: {
      nullableUnion: { anyOf: [{ type: "integer" }, { type: "null" }] },
      nullableOneOf: { oneOf: [{ type: "boolean" }, { type: "null" }] },
      bothCompositions: {
        anyOf: [{ type: "integer" }],
        oneOf: [{ type: "integer" }],
      },
      tags: { type: "array", items: { type: "string" } },
      counts: { type: "array", items: { type: "integer" } },
      objects: {
        type: "array",
        items: {
          type: "object",
          properties: { count: { type: "integer" } },
          additionalProperties: false,
        },
      },
    },
  };
  assert.deepEqual(
    repairToolInput(
      {
        nullableUnion: "5",
        nullableOneOf: "true",
        bothCompositions: "6",
        tags: "one",
        counts: "42",
        objects: '{"count":"2","drop":true}',
      },
      schema,
    ),
    {
      nullableUnion: 5,
      nullableOneOf: true,
      bothCompositions: "6",
      tags: ["one"],
      counts: [42],
      objects: [{ count: 2 }],
    },
  );
  assert.deepEqual(repairToolInput({ nullableUnion: null }, schema), {
    nullableUnion: null,
  });
});

test("stops at the depth cap and never throws on malformed input", () => {
  const deepSchema = {
    type: "object",
    properties: {
      a: {
        type: "object",
        properties: {
          a: {
            type: "object",
            properties: {
              a: {
                type: "object",
                properties: {
                  a: {
                    type: "object",
                    properties: {
                      a: {
                        type: "object",
                        properties: {
                          a: {
                            type: "object",
                            properties: {
                              a: {
                                type: "object",
                                properties: { count: { type: "integer" } },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
  let deepInput: any = { count: "5" };
  for (let i = 0; i < 8; i++) deepInput = { a: deepInput };
  assert.equal(repairToolInput(deepInput, deepSchema), deepInput);

  assert.equal(repairToolInput(null, { type: "object" }), null);
  const plain = { x: 1 };
  assert.equal(repairToolInput(plain, undefined), plain);
  assert.equal(repairToolInput(plain, null as any), plain);
  const loopSchema = {
    $ref: "#/$defs/Loop",
    $defs: { Loop: { $ref: "#/$defs/Loop" } },
  };
  assert.equal(repairToolInput(plain, loopSchema as any), plain);
});

test("executor repairs args before execute and leaves the recorded call unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "repair-exec-"));
  writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n");
  const seen: Array<Record<string, unknown>> = [];
  const recordingRead = {
    ...readTool,
    execute: async (call: any, ctx: any) => {
      seen.push(call.arguments);
      return readTool.execute(call, ctx);
    },
  };
  const call = {
    id: "c1",
    name: "read",
    arguments: { path: "a.txt", offset: "2", extra: true },
  };
  const executor = new ToolExecutor();
  const results = await executor.run(
    [call],
    {
      workspace: dir,
      signal: new AbortController().signal,
      toolMap: new Map([["read", recordingRead]]),
    } as any,
    new AbortController().signal,
  );
  assert.deepEqual(seen, [{ path: "a.txt", offset: 2 }]);
  assert.deepEqual(call.arguments, { path: "a.txt", offset: "2", extra: true });
  assert.equal(results[0].isError, undefined);
  assert.match(results[0].content, /2: two/);
});

test("executor aliases Bash to shell with a repair note", async () => {
  const seen: string[] = [];
  const shellTool: any = {
    definition: {
      name: "shell",
      description: "fake shell",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
        additionalProperties: false,
      },
    },
    async execute(call: any) {
      seen.push(call.name);
      return { toolCallId: call.id, name: call.name, content: "ran" };
    },
  };
  const executor = new ToolExecutor();
  const results = await executor.run(
    [{ id: "c1", name: "Bash", arguments: { command: "echo hi" } }],
    {
      workspace: "/tmp",
      signal: new AbortController().signal,
      toolMap: new Map([["shell", shellTool]]),
    } as any,
    new AbortController().signal,
  );
  assert.deepEqual(seen, ["shell"]);
  assert.match(
    results[0].content,
    /^<tool-repair>There is no "Bash" tool, so this ran as "shell"\. Call "shell" next time\.<\/tool-repair>\nran$/,
  );
});

test("runtime aliases bash to shell with a repair note", async () => {
  const dir = mkdtempSync(join(tmpdir(), "repair-alias-"));
  const shellTool: any = {
    definition: {
      name: "shell",
      description: "fake shell",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
        additionalProperties: false,
      },
    },
    async execute(call: any) {
      return {
        toolCallId: call.id,
        name: call.name,
        content: `ran:${call.arguments.command}`,
      };
    },
  };
  const provider = new FakeProvider([
    {
      toolCalls: [
        { id: "c1", name: "bash", arguments: { command: "echo hi" } },
      ],
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [shellTool],
  });
  const session = new InMemorySession("s1", dir);
  const answer = await runtime.runAgentTurn(
    "go",
    session,
    new AbortController().signal,
  );
  assert.equal(answer, "done");
  const toolMessage = session.messages.find((m) => m.role === "tool");
  assert.equal(toolMessage?.role, "tool");
  if (toolMessage?.role === "tool") {
    assert.match(
      toolMessage.content,
      /^<tool-repair>There is no "bash" tool, so this ran as "shell"\. Call "shell" next time\.<\/tool-repair>\nran:echo hi$/,
    );
  }
  const assistant = session.messages.find((m) => m.role === "assistant");
  assert.equal(
    assistant?.role === "assistant"
      ? assistant.toolCalls?.[0]?.name
      : undefined,
    "bash",
  );
});

test("code mode inner calls are repaired and alias notes use the execute wording", async () => {
  const dir = mkdtempSync(join(tmpdir(), "repair-codemode-"));
  writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n");
  const shellTool: any = {
    definition: {
      name: "shell",
      description: "fake shell",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
        additionalProperties: false,
      },
    },
    async execute(call: any) {
      return {
        toolCallId: call.id,
        name: call.name,
        content: `ran:${call.arguments.command}`,
      };
    },
  };
  const provider = new FakeProvider([{ text: "x" }]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool, shellTool],
  });
  const ctx: any = {
    workspace: dir,
    signal: new AbortController().signal,
    codeModeImages: [],
  };
  const readResult = await runtime.runToolForCodeMode(
    "read",
    { path: "a.txt", offset: "2" },
    { key: "inner-read" },
    ctx,
  );
  assert.match(String(readResult), /2: two/);

  const shellResult = await runtime.runToolForCodeMode(
    "bash",
    { command: "echo hi" },
    { key: "inner-shell" },
    ctx,
  );
  assert.match(
    String(shellResult),
    /^<tool-repair>There is no "bash" tool, so this ran inside execute as tools\.shell\(input\)\. Call it there next time\.<\/tool-repair>\nran:echo hi$/,
  );
});
