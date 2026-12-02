import { test } from "node:test";
import assert from "node:assert/strict";
import { renderCatalog } from "../../dist/codemode/catalog.js";

const tool = (
  name: string,
  description = "",
  parameters: Record<string, unknown> = { type: "object", properties: {} },
) => ({ name, description, parameters });

test("renders a TypeScript signature per tool, grouped by namespace", () => {
  const out = renderCatalog([
    tool("read", "Read a file", {
      type: "object",
      properties: { path: { type: "string" }, offset: { type: "integer" } },
      required: ["path"],
    }),
    tool("mcp__github__create_issue", "Open an issue", {
      type: "object",
      properties: { title: { type: "string" }, body: { type: "string" } },
      required: ["title"],
    }),
  ]);
  assert.ok(
    out.includes("tools.read(input: { offset?: number; path: string })"),
    out,
  );
  assert.ok(
    out.includes(
      "tools.mcp.github.create_issue(input: { body?: string; title: string })",
    ),
    out,
  );
  assert.ok(out.includes("namespace tools (1 tool)"), out);
  assert.ok(out.includes("namespace tools.mcp.github (1 tool)"), out);
  assert.ok(out.includes("Read a file"), out);
});

test("header tells the model to use one short script and how to find tools", () => {
  const out = renderCatalog([tool("read", "Read a file")]);
  assert.match(out, /one short script/);
  assert.match(out, /prefer one script over many calls/);
  assert.match(out, /`search` finds tools/);
});

test("output is deterministic regardless of input order", () => {
  const tools = [tool("b", "B"), tool("a", "A"), tool("mcp__x__y", "Y")];
  assert.equal(renderCatalog(tools), renderCatalog([...tools].reverse()));
});

test("dotted names produce nested namespace paths", () => {
  const out = renderCatalog([tool("a.b.c", "nested")]);
  assert.ok(out.includes("tools.a.b.c()"), out);
  assert.ok(out.includes("namespace tools.a.b (1 tool)"), out);
});

test("empty inventory renders an empty catalog", () => {
  const out = renderCatalog([]);
  assert.equal(typeof out, "string");
  assert.ok(!out.includes("namespace"), out);
});

test("respects the token budget, lists every namespace, and counts shown vs total", () => {
  const tools = [];
  for (let ns = 0; ns < 4; ns++) {
    for (let i = 0; i < 30; i++) {
      tools.push(
        tool(
          `ns${ns}__tool_${i}`,
          `A fairly verbose description for tool number ${i} in namespace ${ns} that pads out the rendering with words.`,
          {
            type: "object",
            properties: { arg: { type: "string" } },
            required: ["arg"],
          },
        ),
      );
    }
  }
  const out = renderCatalog(tools, { maxTokens: 400 });
  const estTokens = Math.ceil(out.length / 4);
  assert.ok(estTokens <= 400 + 50, `estimated ${estTokens} tokens`);
  for (let ns = 0; ns < 4; ns++)
    assert.ok(out.includes(`namespace tools.ns${ns} (30 tools)`), out);
  assert.ok(/\d+ shown, \d+ more not shown/.test(out), out);
  assert.ok(/120 tools/.test(out), out);
  assert.ok(/use `search`/.test(out), out);
});

test("counts per namespace say shown vs total", () => {
  const out = renderCatalog(
    [tool("a__x", "x"), tool("a__y", "y"), tool("b__z", "z")],
    { maxTokens: 400 },
  );
  assert.ok(out.includes("namespace tools.a (2 tools)"), out);
  assert.ok(out.includes("namespace tools.b (1 tool)"), out);
});

test("renders arrays, unions, enums, nested objects and required flags", () => {
  const out = renderCatalog([
    tool("t", "t", {
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string" } },
        mode: { enum: ["fast", "slow"] },
        opts: {
          type: "object",
          properties: { deep: { type: "boolean" } },
          required: ["deep"],
        },
        either: { anyOf: [{ type: "string" }, { type: "number" }] },
      },
      required: ["tags"],
    }),
  ]);
  assert.ok(out.includes("tags: string[]"), out);
  assert.ok(out.includes('mode?: "fast" | "slow"'), out);
  assert.ok(out.includes("opts?: { deep: boolean }"), out);
  assert.ok(out.includes("either?: string | number"), out);
});

test("renders nullable, defaults, and null types", () => {
  const out = renderCatalog([
    tool("t", "t", {
      type: "object",
      properties: {
        a: { type: ["string", "null"] },
        b: { type: "number", default: 3 },
      },
    }),
  ]);
  assert.ok(out.includes("a?: string | null"), out);
  assert.ok(out.includes("b?: number"), out);
});
