import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHILD_EXCLUDED_TOOL_NAMES,
  filterSubagentTools,
  personaDeniesToolOutright,
  toolIsReadOnly,
} from "../../dist/runtime/subagent-tools.js";
import type { Tool } from "../../dist/tools/types.js";
import type { ToolDefinition } from "../../dist/types.js";
import type {
  AgentPermissionPolicy,
  AgentPersona,
} from "../../dist/agents/registry.js";

function fakeTool(
  name: string,
  options: {
    annotations?: Record<string, unknown>;
    definitionAnnotations?: Record<string, unknown>;
  } = {},
): Tool {
  const definition: ToolDefinition & {
    annotations?: Record<string, unknown>;
  } = { name, description: name, parameters: {} };
  if (options.definitionAnnotations) {
    definition.annotations = options.definitionAnnotations;
  }
  return {
    definition,
    annotations: options.annotations,
    execute: async (call) => ({
      toolCallId: call.id,
      name,
      content: `${name} ok`,
    }),
  };
}

function persona(permissions: AgentPermissionPolicy = {}): AgentPersona {
  return {
    name: "worker",
    description: "",
    mode: "subagent",
    permissions,
    body: "",
    source: "bundled",
    path: "",
  };
}

function names(tools: Tool[]): string[] {
  return tools.map((tool) => tool.definition.name);
}

const excludedTools: Tool[] = [
  fakeTool("question", { annotations: { readOnlyHint: true } }),
  fakeTool("goal"),
  fakeTool("task"),
  fakeTool("execute"),
  fakeTool("tool_search", { annotations: { readOnlyHint: true } }),
];

test("the excluded set is exactly the child-forbidden tools", () => {
  assert.deepEqual([...CHILD_EXCLUDED_TOOL_NAMES].sort(), [
    "execute",
    "goal",
    "question",
    "task",
    "tool_search",
  ]);
});

test("every excluded tool is filtered in every isolation mode", () => {
  for (const isolation of ["worktree", "shared", "readonly"] as const) {
    const filtered = filterSubagentTools([...excludedTools, fakeTool("read")], {
      isolation,
    });
    assert.deepEqual(names(filtered), ["read"]);
  }
});

test("permitted deferred tools are declared directly to subagents", () => {
  const names = ["read", "glob", "grep", "webfetch", "websearch"];
  const deferred = [...names, ...CHILD_EXCLUDED_TOOL_NAMES].map((name) => ({
    ...fakeTool(name, { annotations: { readOnlyHint: true } }),
    exposure: "deferred" as const,
  }));
  const filtered = filterSubagentTools(deferred, { isolation: "readonly" });
  assert.deepEqual(
    filtered.map((t) => t.definition.name),
    names,
  );
  for (const tool of filtered) assert.equal(tool.exposure, "direct");
});

test("worktree and shared keep non-excluded tools", () => {
  const tools = [
    fakeTool("read"),
    fakeTool("write"),
    fakeTool("edit"),
    fakeTool("bash"),
    fakeTool("mcp__custom"),
  ];
  for (const isolation of ["worktree", "shared"] as const) {
    assert.deepEqual(
      names(filterSubagentTools(tools, { isolation })),
      names(tools),
    );
  }
});

test("readonly keeps the explicit allowlist even without annotations", () => {
  const allowlisted = ["read", "glob", "grep", "webfetch", "websearch"].map(
    (name) => fakeTool(name),
  );
  const filtered = filterSubagentTools(allowlisted, { isolation: "readonly" });
  assert.deepEqual(names(filtered), [
    "read",
    "glob",
    "grep",
    "webfetch",
    "websearch",
  ]);
});

test("readonly drops mutating and unannotated tools", () => {
  const tools = [
    fakeTool("write"),
    fakeTool("edit"),
    fakeTool("bash"),
    fakeTool("mcp__mutating"),
  ];
  assert.deepEqual(
    names(filterSubagentTools(tools, { isolation: "readonly" })),
    [],
  );
});

test("readonly keeps tools annotated read-only on the tool", () => {
  const tools = [
    fakeTool("lsp_diagnostics", { annotations: { readOnlyHint: true } }),
    fakeTool("mcp__read", { annotations: { readOnlyHint: true } }),
    fakeTool("mcp__write", { annotations: { readOnlyHint: false } }),
  ];
  assert.deepEqual(
    names(filterSubagentTools(tools, { isolation: "readonly" })),
    ["lsp_diagnostics", "mcp__read"],
  );
});

test("readonly keeps tools annotated read-only on the definition", () => {
  const tools = [
    fakeTool("extension_read", {
      definitionAnnotations: { readOnlyHint: true },
    }),
    fakeTool("extension_write", {
      definitionAnnotations: { readOnlyHint: false },
    }),
  ];
  assert.deepEqual(
    names(filterSubagentTools(tools, { isolation: "readonly" })),
    ["extension_read"],
  );
});

test("toolIsReadOnly reads both annotation locations", () => {
  assert.equal(
    toolIsReadOnly(fakeTool("a", { annotations: { readOnlyHint: true } })),
    true,
  );
  assert.equal(
    toolIsReadOnly(
      fakeTool("b", { definitionAnnotations: { readOnlyHint: true } }),
    ),
    true,
  );
  assert.equal(toolIsReadOnly(fakeTool("c")), false);
  assert.equal(
    toolIsReadOnly(fakeTool("d", { annotations: { readOnlyHint: false } })),
    false,
  );
});

test("personaDeniesToolOutright requires every rule to deny", () => {
  assert.equal(personaDeniesToolOutright(undefined, "bash"), false);
  assert.equal(personaDeniesToolOutright(persona(), "bash"), false);
  assert.equal(
    personaDeniesToolOutright(persona({ bash: { "*": "deny" } }), "bash"),
    true,
  );
  assert.equal(
    personaDeniesToolOutright(
      persona({ bash: { "rm *": "deny", "git *": "deny" } }),
      "bash",
    ),
    true,
  );
  assert.equal(
    personaDeniesToolOutright(
      persona({ bash: { "*": "deny", "git *": "allow" } }),
      "bash",
    ),
    false,
  );
  assert.equal(
    personaDeniesToolOutright(persona({ bash: { "*": "ask" } }), "bash"),
    false,
  );
});

test("filter removes tools a persona denies outright", () => {
  const tools = [fakeTool("bash"), fakeTool("write"), fakeTool("read")];
  const filtered = filterSubagentTools(tools, {
    isolation: "shared",
    persona: persona({ bash: { "*": "deny" } }),
  });
  assert.deepEqual(names(filtered), ["write", "read"]);
});

test("filter does not mutate the input array", () => {
  const tools = [fakeTool("read"), fakeTool("task"), fakeTool("write")];
  const before = [...tools];
  const filtered = filterSubagentTools(tools, { isolation: "readonly" });
  assert.deepEqual(tools, before);
  assert.notEqual(filtered, tools);
});
