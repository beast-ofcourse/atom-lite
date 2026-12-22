// tool_search tool: definition and exposure, argument validation, limit handling,
// and model-facing result formatting over the runtime's toolSearch callback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionLoader } from "../../dist/extensions/loader.js";
import { resolveModelTools } from "../../dist/extensions/tool-adapter.js";
import {
  DEFAULT_TOOL_SEARCH_LIMIT,
  TOOL_SEARCH_DESCRIPTION,
  TOOL_SEARCH_NAME,
  toolSearchTool,
} from "../../dist/tools/tool-search.js";
import type { ToolContext, ToolSearchOutcome } from "../../dist/tools/types.js";

interface RecordedSearch {
  query: string;
  limit: number;
}

function context(toolSearch?: ToolContext["toolSearch"]): ToolContext {
  return {
    workspace: process.cwd(),
    signal: new AbortController().signal,
    toolSearch,
  };
}

function call(arguments_: Record<string, unknown>) {
  return { id: "call-1", name: TOOL_SEARCH_NAME, arguments: arguments_ };
}

async function run(
  args: Record<string, unknown>,
  outcome: ToolSearchOutcome = { loaded: [], skipped: [] },
) {
  const searches: RecordedSearch[] = [];
  const result = await toolSearchTool.execute(
    call(args),
    context(async (query, limit) => {
      searches.push({ query, limit });
      return outcome;
    }),
  );
  return { result, searches };
}

test("tool_search definition is model-only, read-only, and constant", () => {
  assert.equal(TOOL_SEARCH_NAME, "tool_search");
  assert.equal(toolSearchTool.definition.name, TOOL_SEARCH_NAME);
  assert.equal(toolSearchTool.definition.description, TOOL_SEARCH_DESCRIPTION);
  assert.equal(toolSearchTool.exposure, "model-only");
  assert.equal(toolSearchTool.annotations?.readOnlyHint, true);
  assert.match(TOOL_SEARCH_DESCRIPTION, /BM25/);
  assert.match(TOOL_SEARCH_DESCRIPTION, /deferred/);
  assert.match(TOOL_SEARCH_DESCRIPTION, /Code Mode/);
  assert.match(TOOL_SEARCH_DESCRIPTION, /next call/);

  const parameters = toolSearchTool.definition.parameters as {
    type?: string;
    required?: string[];
    additionalProperties?: boolean;
    properties: Record<string, { type?: string; minimum?: number }>;
  };
  assert.equal(parameters.type, "object");
  assert.deepEqual(parameters.required, ["query"]);
  assert.equal(parameters.additionalProperties, false);
  assert.equal(parameters.properties.query.type, "string");
  assert.equal(parameters.properties.limit.type, "integer");
  assert.equal(parameters.properties.limit.minimum, 1);
});

test("empty or non-string query is rejected before searching", async () => {
  for (const args of [
    {},
    { query: "" },
    { query: "   \n\t " },
    { query: 42 },
    { query: null },
  ]) {
    const { result, searches } = await run(args);
    assert.equal(
      result.content,
      "TOOL_ARGUMENT_INVALID: query must not be empty",
    );
    assert.equal(result.isError, true);
    assert.equal(result.name, "tool_search");
    assert.equal(searches.length, 0);
  }
});

test("non-positive, non-integer, and non-number limits are rejected", async () => {
  for (const limit of [0, -1, -5, 1.5, "3", null, NaN, Infinity]) {
    const { result, searches } = await run({ query: "threads", limit });
    assert.equal(
      result.content,
      "TOOL_ARGUMENT_INVALID: limit must be a positive integer",
    );
    assert.equal(result.isError, true);
    assert.equal(result.name, "tool_search");
    assert.equal(searches.length, 0);
  }
});

test("missing toolSearch context reports COMMAND_FAILED", async () => {
  const result = await toolSearchTool.execute(
    call({ query: "threads" }),
    context(undefined),
  );
  assert.equal(result.content, "COMMAND_FAILED: tool_search is unavailable");
  assert.equal(result.isError, true);
  assert.equal(result.name, "tool_search");
});

test("query is trimmed and the default or explicit limit is passed through", async () => {
  const outcome: ToolSearchOutcome = {
    loaded: [{ name: "thread_read", description: "Read a thread" }],
    skipped: [],
  };
  assert.equal(DEFAULT_TOOL_SEARCH_LIMIT, 8);

  const withDefault = await run({ query: "  thread_read  " }, outcome);
  assert.deepEqual(withDefault.searches, [
    { query: "thread_read", limit: DEFAULT_TOOL_SEARCH_LIMIT },
  ]);

  const withLimit = await run({ query: "thread", limit: 3 }, outcome);
  assert.deepEqual(withLimit.searches, [{ query: "thread", limit: 3 }]);
});

test("toolSearch may return its outcome synchronously", async () => {
  const result = await toolSearchTool.execute(
    call({ query: "sync" }),
    context((query, limit) => {
      assert.equal(query, "sync");
      assert.equal(limit, DEFAULT_TOOL_SEARCH_LIMIT);
      return {
        loaded: [{ name: "sync_tool", description: "Synchronous result" }],
        skipped: [],
      };
    }),
  );
  assert.equal(
    result.content,
    [
      "Loaded 1 tool(s). They are available from your next call:",
      "- sync_tool: Synchronous result",
    ].join("\n"),
  );
});

test("no matches returns the plain no-match text and empty details", async () => {
  const { result } = await run(
    { query: "nothing" },
    { loaded: [], skipped: [] },
  );
  assert.equal(result.content, "No matching tools found.");
  assert.deepEqual(result.details, { loaded: [] });
  assert.notEqual(result.isError, true);
});

test("loaded tools render the first line of each description and names in details", async () => {
  const { result } = await run(
    { query: "thread" },
    {
      loaded: [
        {
          name: "mcp__app__thread_read",
          description: "Read one thread.\nReturns its messages.",
        },
        { name: "plain", description: "  Padded line  \nsecond line" },
        { name: "no_description", description: "" },
      ],
      skipped: [],
    },
  );
  assert.equal(
    result.content,
    [
      "Loaded 3 tool(s). They are available from your next call:",
      "- mcp__app__thread_read: Read one thread.",
      "- plain: Padded line",
      "- no_description: ",
    ].join("\n"),
  );
  assert.deepEqual(result.details, {
    loaded: ["mcp__app__thread_read", "plain", "no_description"],
  });
  assert.notEqual(result.isError, true);
});

test("skipped tools add a warning line naming the tool and parameter", async () => {
  const { result } = await run(
    { query: "thread" },
    {
      loaded: [{ name: "good_tool", description: "Good tool" }],
      skipped: [{ name: "bad_tool", parameter: "bad name" }],
    },
  );
  assert.equal(
    result.content,
    [
      "Loaded 1 tool(s). They are available from your next call:",
      "- good_tool: Good tool",
      'Warning: skipped bad_tool: parameter "bad name" is not a valid provider parameter name.',
    ].join("\n"),
  );
  assert.deepEqual(result.details, { loaded: ["good_tool"] });
});

test("only skipped tools still reports the loaded count and warning", async () => {
  const { result } = await run(
    { query: "thread" },
    {
      loaded: [],
      skipped: [{ name: "bad_tool", parameter: "bad name" }],
    },
  );
  assert.equal(
    result.content,
    [
      "Loaded 0 tool(s). They are available from your next call:",
      'Warning: skipped bad_tool: parameter "bad name" is not a valid provider parameter name.',
    ].join("\n"),
  );
  assert.deepEqual(result.details, { loaded: [] });
});

test("wrapTool middleware wraps tool_search like any other built-in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ts-wrap-"));
  try {
    writeFileSync(
      join(dir, "wrapper.js"),
      [
        "export default (api) => {",
        '  api.wrapTool("tool_search", async (call, next) => {',
        "    const r = await next();",
        '    return { ...r, content: "W:" + r.content };',
        "  });",
        "};",
        "",
      ].join("\n"),
    );
    const loader = new ExtensionLoader({
      userDir: dir,
      agentDir: join(dir, "agent"),
    });
    await loader.loadAll();
    const tools = resolveModelTools({
      builtInTools: [toolSearchTool],
      loader,
      useTools: true,
    });
    const wrapped = tools.find(
      (tool) => tool.definition.name === TOOL_SEARCH_NAME,
    );
    assert.ok(wrapped, "tool_search is present in the resolved tool set");
    const result = await wrapped.execute(
      call({ query: "thing" }),
      context(async () => ({ loaded: [], skipped: [] })),
    );
    assert.equal(result.content, "W:No matching tools found.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
