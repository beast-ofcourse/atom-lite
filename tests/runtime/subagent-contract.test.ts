import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SubagentContractError,
  parseSubagentContract,
  resolveSubagentModel,
  resolveSubagentPersona,
  validateChecksForIsolation,
  validateResultData,
  validateSubagentOutputSchema,
} from "../../dist/runtime/subagent-contract.js";
import type {
  AgentPersona,
  AgentRegistry,
} from "../../dist/agents/registry.js";

function captureError(fn: () => unknown): SubagentContractError {
  try {
    fn();
  } catch (err) {
    assert.ok(
      err instanceof SubagentContractError,
      `expected SubagentContractError, got ${String(err)}`,
    );
    return err;
  }
  assert.fail("expected the call to throw");
}

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "atom-contract-"));
}

function persona(overrides: Partial<AgentPersona> = {}): AgentPersona {
  return {
    name: "worker",
    description: "",
    mode: "subagent",
    permissions: {},
    body: "",
    source: "bundled",
    path: "",
    ...overrides,
  };
}

function registry(
  agents: AgentPersona[],
  untrusted: AgentPersona[] = [],
): AgentRegistry {
  return {
    list: () => agents,
    get: (name) => agents.find((agent) => agent.name === name),
    primary: () => agents.filter((agent) => agent.mode === "primary"),
    untrusted: () => untrusted,
  };
}

test("parses a minimal contract with defaults", () => {
  assert.deepEqual(parseSubagentContract({ prompt: "  do work  " }), {
    prompt: "do work",
    agent: "worker",
    checks: [],
  });
});

test("parses a full contract and merges top-level fields", () => {
  const dir = workspace();
  try {
    mkdirSync(join(dir, "pkg"));
    const outputSchema = {
      type: "object",
      properties: { answer: { type: "integer" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const contract = parseSubagentContract(
      {
        prompt: "investigate",
        agent: "worker",
        model: "cheap",
        isolation: "worktree",
        outputSchema,
        checks: [{ command: "npm test" }, { paths: ["pkg/a.ts"] }],
        path: "pkg",
      },
      { title: "Title", description: "Description" },
      { workspace: dir },
    );
    assert.deepEqual(contract, {
      prompt: "investigate",
      agent: "worker",
      model: "cheap",
      isolation: "worktree",
      outputSchema,
      checks: [{ command: "npm test" }, { paths: ["pkg/a.ts"] }],
      path: "pkg",
      title: "Title",
      description: "Description",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("equal top-level and params aliases are accepted", () => {
  const dir = workspace();
  try {
    const contract = parseSubagentContract(
      { prompt: "x", agent: "worker", model: "m", path: "." },
      { agent: "worker", model: "m", path: "." },
      { workspace: dir },
    );
    assert.equal(contract.agent, "worker");
    assert.equal(contract.model, "m");
    assert.equal(contract.path, ".");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conflicting top-level and params aliases fail with CONFLICTING_FIELDS", () => {
  const dir = workspace();
  try {
    for (const field of ["agent", "model", "path"] as const) {
      const err = captureError(() =>
        parseSubagentContract(
          { prompt: "x", [field]: field === "path" ? "." : "params-value" },
          { [field]: "top-level-value" },
          { workspace: dir },
        ),
      );
      assert.equal(err.code, "CONFLICTING_FIELDS");
      assert.deepEqual(err.details, {
        field,
        topLevel: "top-level-value",
        params: field === "path" ? "." : "params-value",
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects non-object params", () => {
  for (const params of [null, undefined, [], "prompt", 3]) {
    const err = captureError(() =>
      parseSubagentContract(params as unknown as Record<string, unknown>),
    );
    assert.equal(err.code, "CONTRACT_INVALID");
  }
});

test("rejects unknown params keys including command", () => {
  for (const key of ["command", "title", "description", "extra"]) {
    const err = captureError(() =>
      parseSubagentContract({ prompt: "x", [key]: "value" }),
    );
    assert.equal(err.code, "CONTRACT_INVALID");
  }
});

test("requires a non-empty string prompt", () => {
  for (const prompt of [undefined, "", "   ", 3, null]) {
    const err = captureError(() =>
      parseSubagentContract(prompt === undefined ? {} : { prompt }),
    );
    assert.equal(err.code, "CONTRACT_INVALID");
  }
});

test("validates agent, model and isolation values", () => {
  for (const agent of ["", "   ", 3, null]) {
    assert.equal(
      captureError(() => parseSubagentContract({ prompt: "x", agent })).code,
      "CONTRACT_INVALID",
    );
  }
  for (const model of ["", 3, null]) {
    assert.equal(
      captureError(() => parseSubagentContract({ prompt: "x", model })).code,
      "CONTRACT_INVALID",
    );
  }
  assert.equal(
    captureError(() =>
      parseSubagentContract({ prompt: "x", isolation: "sandbox" }),
    ).code,
    "CONTRACT_INVALID",
  );
  for (const isolation of ["worktree", "readonly", "shared"]) {
    assert.equal(
      parseSubagentContract({ prompt: "x", isolation }).isolation,
      isolation,
    );
  }
});

test("validates title and description from fields", () => {
  for (const fields of [{ title: 3 }, { description: [] }]) {
    assert.equal(
      captureError(() =>
        parseSubagentContract({ prompt: "x" }, fields as never),
      ).code,
      "CONTRACT_INVALID",
    );
  }
});

test("valid schemas are accepted structurally", () => {
  const valid = [
    {},
    { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
    { type: ["string", "null"] },
    { anyOf: [{ type: "string" }, { type: "integer", minimum: 0 }] },
    { enum: [1, "x", null] },
    { const: { nested: true } },
    { type: "array", items: [{ type: "string" }], uniqueItems: true },
    {
      type: "string",
      pattern: "^a",
      format: "email",
      minLength: 0,
      maxLength: 5,
    },
    { type: "object", additionalProperties: { type: "boolean" } },
  ];
  for (const schema of valid) {
    assert.deepEqual(validateSubagentOutputSchema(schema), schema);
  }
});

test("invalid schemas fail with OUTPUT_SCHEMA_INVALID", () => {
  const invalid = [
    null,
    [],
    "schema",
    { type: "bogus" },
    { type: ["string", "bogus"] },
    { type: [] },
    { type: 3 },
    { type: "object", properties: [] },
    { type: "object", properties: { a: { type: "nope" } } },
    { required: "a" },
    { required: [1] },
    { items: 5 },
    { items: [{ type: "string" }, { type: "nope" }] },
    { additionalProperties: 5 },
    { enum: "x" },
    { anyOf: {} },
    { oneOf: [{ type: "bogus" }] },
    { allOf: "x" },
    { minimum: "1" },
    { maximum: Number.NaN },
    { pattern: 5 },
    { format: [] },
    { minLength: -1 },
    { maxLength: 1.5 },
    { minItems: "2" },
    { maxProperties: -2 },
    { uniqueItems: "yes" },
    {
      type: "array",
      items: {
        type: "object",
        properties: { b: { type: "array", items: { type: "bogus" } } },
      },
    },
  ];
  for (const schema of invalid) {
    const err = captureError(() => validateSubagentOutputSchema(schema));
    assert.equal(err.code, "OUTPUT_SCHEMA_INVALID", JSON.stringify(schema));
  }
});

test("parse reports an invalid outputSchema as OUTPUT_SCHEMA_INVALID", () => {
  const err = captureError(() =>
    parseSubagentContract({ prompt: "x", outputSchema: { type: "bogus" } }),
  );
  assert.equal(err.code, "OUTPUT_SCHEMA_INVALID");
});

test("checks default to an empty array", () => {
  assert.deepEqual(parseSubagentContract({ prompt: "x" }).checks, []);
});

test("valid checks are normalized", () => {
  const checks = parseSubagentContract({
    prompt: "x",
    checks: [
      { command: "npm test" },
      { paths: ["a.ts"] },
      { command: "x", paths: ["b.ts"] },
    ],
  }).checks;
  assert.deepEqual(checks, [
    { command: "npm test" },
    { paths: ["a.ts"] },
    { command: "x", paths: ["b.ts"] },
  ]);
});

test("malformed checks fail with CHECKS_INVALID", () => {
  const malformed = [
    "npm test",
    {},
    [null],
    [[]],
    [{ command: "" }],
    [{ command: 3 }],
    [{ paths: [] }],
    [{ paths: "a.ts" }],
    [{ paths: [""] }],
    [{ paths: [3] }],
    [{ paths: ["a.ts", "a.ts"] }],
    [{ command: "x", unknown: true }],
    [{ unknown: true }],
  ];
  for (const checks of malformed) {
    const err = captureError(() =>
      parseSubagentContract({ prompt: "x", checks: checks as never }),
    );
    assert.equal(err.code, "CHECKS_INVALID", JSON.stringify(checks));
  }
});

test("duplicate checks fail with CHECKS_INVALID", () => {
  for (const checks of [
    [{ command: "x" }, { command: "x" }],
    [
      { command: "x", paths: ["a.ts"] },
      { paths: ["a.ts"], command: "x" },
    ],
  ]) {
    assert.equal(
      captureError(() => parseSubagentContract({ prompt: "x", checks })).code,
      "CHECKS_INVALID",
    );
  }
});

test("path is normalized relative to the workspace", () => {
  const dir = workspace();
  try {
    mkdirSync(join(dir, "pkg", "nested"), { recursive: true });
    const parse = (path: unknown) =>
      parseSubagentContract({ prompt: "x", path }, {}, { workspace: dir }).path;
    assert.equal(parse("."), ".");
    assert.equal(parse("pkg"), "pkg");
    assert.equal(parse("./pkg/"), "pkg");
    assert.equal(parse("pkg/nested/.."), "pkg");
    assert.equal(parse(join(dir, "pkg")), "pkg");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("path escapes fail with PATH_OUTSIDE_WORKSPACE", () => {
  const dir = workspace();
  try {
    mkdirSync(join(dir, "pkg"));
    for (const path of ["../outside", "pkg/../../outside", "/etc"]) {
      const err = captureError(() =>
        parseSubagentContract({ prompt: "x", path }, {}, { workspace: dir }),
      );
      assert.equal(err.code, "PATH_OUTSIDE_WORKSPACE", path);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a symlinked focus path escaping the workspace fails with PATH_OUTSIDE_WORKSPACE", () => {
  const dir = workspace();
  const outside = workspace();
  try {
    mkdirSync(join(dir, "safe"));
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(outside, join(dir, "link-dir"));
    symlinkSync(join(outside, "secret.txt"), join(dir, "link-file"));
    symlinkSync(join(dir, "safe"), join(dir, "alias"));

    for (const path of ["link-dir", "link-file"]) {
      const err = captureError(() =>
        parseSubagentContract({ prompt: "x", path }, {}, { workspace: dir }),
      );
      assert.equal(err.code, "PATH_OUTSIDE_WORKSPACE", path);
    }
    assert.equal(
      parseSubagentContract(
        { prompt: "x", path: "alias" },
        {},
        { workspace: dir },
      ).path,
      "alias",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("missing, file and non-string paths fail", () => {
  const dir = workspace();
  try {
    writeFileSync(join(dir, "file.txt"), "x");
    for (const path of ["missing", "file.txt"]) {
      assert.equal(
        captureError(() =>
          parseSubagentContract({ prompt: "x", path }, {}, { workspace: dir }),
        ).code,
        "PATH_NOT_DIRECTORY",
      );
    }
    for (const path of ["", 3, null]) {
      assert.equal(
        captureError(() =>
          parseSubagentContract({ prompt: "x", path }, {}, { workspace: dir }),
        ).code,
        "CONTRACT_INVALID",
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checks are rejected in readonly isolation", () => {
  for (const isolation of ["worktree", "shared"] as const) {
    validateChecksForIsolation([{ command: "x" }], isolation);
  }
  validateChecksForIsolation([], "readonly");
  const err = captureError(() =>
    validateChecksForIsolation([{ paths: ["a.ts"] }], "readonly"),
  );
  assert.equal(err.code, "CHECKS_NOT_ALLOWED_IN_READONLY");
});

test("persona resolution handles trusted, untrusted, missing and primary", () => {
  const worker = persona();
  const primary = persona({ name: "build", mode: "primary" });
  const untrusted = persona({ name: "sneaky", source: "project" });
  const reg = registry([worker, primary, untrusted], [untrusted]);
  assert.equal(resolveSubagentPersona(reg, "worker"), worker);
  assert.equal(
    captureError(() => resolveSubagentPersona(reg, "sneaky")).code,
    "AGENT_UNTRUSTED",
  );
  assert.equal(
    captureError(() => resolveSubagentPersona(reg, "missing")).code,
    "AGENT_NOT_FOUND",
  );
  assert.equal(
    captureError(() => resolveSubagentPersona(reg, "build")).code,
    "AGENT_NOT_SUBAGENT",
  );
});

test("untrusted persona wins even when a trusted persona shares its name", () => {
  const trusted = persona({ name: "shared-name" });
  const untrusted = persona({ name: "shared-name", source: "project" });
  const reg = registry([trusted], [untrusted]);
  assert.equal(
    captureError(() => resolveSubagentPersona(reg, "shared-name")).code,
    "AGENT_UNTRUSTED",
  );
});

test("model priority is task, then persona, then parent", () => {
  const base = {
    parentProfile: "main",
    parentModel: "parent-model",
    modelRoles: {},
    providerExists: () => true,
  };
  assert.deepEqual(resolveSubagentModel(base), {
    providerProfile: "main",
    model: "parent-model",
  });
  assert.deepEqual(
    resolveSubagentModel({ ...base, personaModel: "persona-model" }),
    {
      providerProfile: "main",
      model: "persona-model",
    },
  );
  assert.deepEqual(
    resolveSubagentModel({
      ...base,
      taskModel: "task-model",
      personaModel: "persona-model",
    }),
    { providerProfile: "main", model: "task-model" },
  );
});

test("model roles resolve to their provider and model", () => {
  const role = { provider: "openrouter", model: "example/cheap" };
  assert.deepEqual(
    resolveSubagentModel({
      taskModel: "cheap",
      parentProfile: "main",
      parentModel: "parent-model",
      modelRoles: { cheap: role },
      providerExists: (profile) => profile === "openrouter",
    }),
    { providerProfile: "openrouter", model: "example/cheap" },
  );
});

test("an unknown role provider fails with MODEL_UNKNOWN", () => {
  const err = captureError(() =>
    resolveSubagentModel({
      taskModel: "cheap",
      parentProfile: "main",
      parentModel: "parent-model",
      modelRoles: { cheap: { provider: "missing", model: "x" } },
      providerExists: () => false,
    }),
  );
  assert.equal(err.code, "MODEL_UNKNOWN");
});

test("result data validates against a schema", () => {
  const schema = {
    type: "object",
    properties: { answer: { type: "integer" } },
    required: ["answer"],
  };
  assert.deepEqual(validateResultData(schema, { answer: 1 }), []);
  assert.deepEqual(validateResultData(schema, { answer: "x" }), [
    { path: "/answer", message: "must be integer" },
  ]);
  assert.deepEqual(validateResultData(schema, {}), [
    { path: "/", message: "must have required properties answer" },
  ]);
});

test("result data validation never throws on invalid data or a broken schema", () => {
  assert.deepEqual(
    validateResultData(
      { type: "object", properties: { a: { type: "string" } } },
      {
        a: 1,
        b: true,
      },
    ).length,
    1,
  );
  const broken = validateResultData({ type: "string", pattern: "[" }, "x");
  assert.equal(broken.length, 1);
  assert.equal(broken[0].path, "/");
  assert.match(broken[0].message, /regular expression/i);
});
