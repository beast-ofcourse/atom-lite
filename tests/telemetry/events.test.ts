// Reason: spec Event model — buckets and builders are the privacy boundary;
// a wrong bucket edge or a builder that passes raw values through would leak
// exact durations/counts and break the documented taxonomy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUILT_IN_COMMANDS,
  BUILT_IN_TOOLS,
  EVENT_NAMES,
  buildAppInfo,
  buildBatch,
  buildEvent,
  classifyError,
  countBucket,
  durationBucket,
  sessionDurationBucket,
} from "../../dist/telemetry/events.js";
import {
  bashTool,
  editTool,
  globTool,
  goalTool,
  grepTool,
  lspDefinitionTool,
  lspDiagnosticsTool,
  lspReferencesTool,
  lspSymbolsTool,
  questionTool,
  readTool,
  taskTool,
  todoTool,
  toolSearchTool,
  webfetchTool,
  websearchTool,
  writeTool,
} from "../../dist/tools/index.js";
import { createCommandRegistry } from "../../dist/cli/commands.js";

const ctx = {
  installId: "11111111-1111-4111-8111-111111111111",
  sessionId: "22222222-2222-4222-8222-222222222222",
  ts: "2026-12-17T00:00:00.000Z",
  app: buildAppInfo({
    version: "1.2.3",
    surface: "cli",
    platform: "linux",
    arch: "x64",
    nodeMajor: 22,
  }),
};

// Reason: duration bucket edges are the documented contract for latency
// stats; an off-by-one edge silently moves traffic between buckets.
test("durationBucket maps boundary values to the documented buckets", () => {
  const cases: Array<[number, string]> = [
    [0, "<100ms"],
    [99, "<100ms"],
    [100, "100ms-1s"],
    [999, "100ms-1s"],
    [1_000, "1-5s"],
    [4_999, "1-5s"],
    [5_000, "5-30s"],
    [29_999, "5-30s"],
    [30_000, "30s-2m"],
    [119_999, "30s-2m"],
    [120_000, "2m-10m"],
    [599_999, "2m-10m"],
    [600_000, ">10m"],
    [3_600_000, ">10m"],
  ];
  for (const [ms, expected] of cases) {
    assert.equal(durationBucket(ms), expected, `durationBucket(${ms})`);
  }
});

// Reason: session durations use their own coarser buckets (spec); mixing
// them up with turn buckets would corrupt session-length stats.
test("sessionDurationBucket maps boundary values to the documented buckets", () => {
  const cases: Array<[number, string]> = [
    [0, "<1m"],
    [59_999, "<1m"],
    [60_000, "1-5m"],
    [299_999, "1-5m"],
    [300_000, "5-30m"],
    [1_799_999, "5-30m"],
    [1_800_000, "30m-2h"],
    [7_199_999, "30m-2h"],
    [7_200_000, ">2h"],
  ];
  for (const [ms, expected] of cases) {
    assert.equal(
      sessionDurationBucket(ms),
      expected,
      `sessionDurationBucket(${ms})`,
    );
  }
});

// Reason: count bucket edges (0/1/2, 5/6, 20/21, 100/101) are documented;
// builders must bucket raw counts so exact counts never leave the machine.
test("countBucket maps boundary values to the documented buckets", () => {
  const cases: Array<[number, string]> = [
    [0, "0"],
    [1, "1"],
    [2, "2-5"],
    [5, "2-5"],
    [6, "6-20"],
    [20, "6-20"],
    [21, "21-100"],
    [100, "21-100"],
    [101, ">100"],
  ];
  for (const [count, expected] of cases) {
    assert.equal(countBucket(count), expected, `countBucket(${count})`);
  }
});

// Reason: the app block is sent on every event; platform/arch must be
// bucketed to the documented values and a non-semver version must not be
// sent as-is (spec: version must match a semver pattern on the client).
test("buildAppInfo buckets platform/arch and sanitizes version", () => {
  assert.deepEqual(ctx.app, {
    version: "1.2.3",
    platform: "linux",
    arch: "x64",
    nodeMajor: 22,
    surface: "cli",
  });
  assert.equal(
    buildAppInfo({
      version: "1.2.3",
      surface: "web",
      platform: "aix",
      arch: "ppc64",
      nodeMajor: 20,
    }).platform,
    "other",
  );
  assert.equal(
    buildAppInfo({
      version: "1.2.3",
      surface: "web",
      platform: "darwin",
      arch: "ppc64",
      nodeMajor: 20,
    }).arch,
    "other",
  );
  assert.equal(
    buildAppInfo({
      version: "not-a-version /etc/passwd",
      surface: "cli",
      platform: "win32",
      arch: "arm64",
      nodeMajor: 22,
    }).version,
    "0.0.0",
  );
});

// Reason: the envelope shape is the wire contract shared with the Worker;
// builders must bucket raw ms/count inputs and emit only documented props.
test("buildEvent buckets raw values and emits documented props only", () => {
  const turn = buildEvent(ctx, {
    name: "turn_end",
    outcome: "completed",
    durationMs: 250,
    toolCallCount: 3,
  });
  assert.deepEqual(turn, {
    name: "turn_end",
    ts: "2026-12-17T00:00:00.000Z",
    installId: ctx.installId,
    sessionId: ctx.sessionId,
    app: ctx.app,
    props: {
      outcome: "completed",
      durationBucket: "100ms-1s",
      toolCallCountBucket: "2-5",
    },
  });

  const sessionEnd = buildEvent(ctx, {
    name: "session_end",
    durationMs: 90_000,
    endReason: "exit",
  });
  assert.deepEqual(sessionEnd.props, {
    durationBucket: "1-5m",
    endReason: "exit",
  });

  const install = buildEvent(ctx, { name: "install" });
  assert.deepEqual(install.props, {});

  const nonFinite = buildEvent(ctx, {
    name: "turn_end",
    outcome: "completed",
    durationMs: Number.NaN,
    toolCallCount: Number.POSITIVE_INFINITY,
  });
  assert.deepEqual(nonFinite.props, { outcome: "completed" });
  const fallbackMajor = buildAppInfo({
    version: "1.2.3",
    surface: "cli",
    platform: "linux",
    arch: "x64",
    nodeMajor: Number.NaN,
  });
  assert.ok(Number.isInteger(fallbackMajor.nodeMajor));
  assert.ok(fallbackMajor.nodeMajor > 0);
});

// Reason: built-in tool/command names are the only raw names allowed to
// leave the machine; anything else (extension, MCP, template, skill, path,
// URL, key-shaped strings) must collapse to `other` so user-defined strings
// can never be exfiltrated through telemetry.
test("builders preserve built-in tool/command names and collapse everything else to other", () => {
  const tool = buildEvent(ctx, {
    name: "tool_run",
    tool: "read",
    outcome: "ok",
    durationMs: 42,
    via: "direct",
  });
  assert.equal(tool.props.tool, "read");

  const command = buildEvent(ctx, {
    name: "command_run",
    command: "help",
    via: "tui",
  });
  assert.equal(command.props.command, "help");

  const hostiles = [
    "/home/user/secret-project/file.ts",
    "https://api.example.com/v1?key=sk-live-123",
    "my_extension_tool",
    "execute",
  ];
  for (const hostile of hostiles) {
    const collapsed = buildEvent(ctx, {
      name: "tool_run",
      tool: hostile,
      outcome: "error",
    });
    assert.equal(collapsed.props.tool, "other", hostile);
  }
  for (const hostile of [
    "my-prompt-template",
    "/home/user/.atom-lite/prompts/deploy.md",
    "some-user-skill",
    "q",
  ]) {
    const collapsed = buildEvent(ctx, {
      name: "command_run",
      command: hostile,
      via: "palette",
    });
    assert.equal(collapsed.props.command, "other", hostile);
  }
});

// Reason: the forbidden-content guarantee is the core privacy promise of
// the feature; serializing a batch built from hostile inputs and asserting
// none of those strings appear is the direct check of that promise.
test("no hostile input string survives into a serialized batch", () => {
  const secrets = [
    "prompt text with /home/user/private/notes.md",
    "sk-live-1234567890",
    "https://internal.example.com/repo.git",
    "workstation-secret-hostname",
  ];
  const events = [
    buildEvent(ctx, {
      name: "tool_run",
      tool: secrets[0],
      outcome: "error",
      via: "codemode",
    }),
    buildEvent(ctx, {
      name: "command_run",
      command: secrets[2],
      via: "web",
    }),
    buildEvent(ctx, {
      name: "turn_end",
      outcome: "error",
      errorClass: secrets[1] as never,
    }),
    buildEvent(ctx, {
      name: "error",
      errorClass: secrets[3] as never,
      source: "provider",
    }),
    buildEvent(ctx, {
      name: "turn_end",
      outcome: "completed",
      errorClass: secrets[0] as never,
    }),
  ];
  const serialized = JSON.stringify(buildBatch(events));
  for (const secret of secrets) {
    assert.ok(!serialized.includes(secret), `leaked: ${secret}`);
  }
  assert.equal(events[2].props.errorClass, "other");
  assert.equal(events[3].props.errorClass, "other");
  assert.ok(!("errorClass" in events[4].props));
});

// Reason: the allowlists are public taxonomy; if a tool or command is added
// to the app without a taxonomy review, CI must fail here rather than
// silently reporting the new surface as `other` forever (spec drift test).
test("tool allowlist equals the assembled built-in tools and command allowlist equals registry built-ins", () => {
  const assembledTools = [
    readTool,
    writeTool,
    editTool,
    bashTool,
    webfetchTool,
    websearchTool,
    grepTool,
    globTool,
    taskTool,
    todoTool,
    goalTool,
    questionTool,
    toolSearchTool,
    lspDiagnosticsTool,
    lspDefinitionTool,
    lspReferencesTool,
    lspSymbolsTool,
  ].map((tool) => tool.definition.name);
  assert.deepEqual([...BUILT_IN_TOOLS].sort(), [...assembledTools].sort());

  const registryNames = createCommandRegistry()
    .list()
    .map((command) => command.name);
  assert.deepEqual([...BUILT_IN_COMMANDS].sort(), [...registryNames].sort());
});

// Reason: error classes must come from structured signals (HTTP status,
// error code, failure stage) only; reading message text would leak paths
// and keys into the taxonomy and misclassify on wording changes.
test("classifyError maps structured signals to documented classes", () => {
  const secretMessage = "401 for sk-live-123 at /home/user/private/key.pem";
  assert.equal(
    classifyError({ status: 401, message: secretMessage }),
    "provider_auth",
  );
  assert.equal(classifyError({ statusCode: 403 }), "provider_auth");
  assert.equal(classifyError({ status: 429 }), "provider_rate_limit");
  assert.equal(classifyError({ code: 429 }), "provider_rate_limit");
  assert.equal(
    classifyError(new Error(secretMessage), { status: 503 }),
    "provider_unavailable",
  );
  assert.equal(classifyError({ code: "ENOTFOUND" }), "network");
  assert.equal(
    classifyError({ code: "ECONNREFUSED" }, { source: "provider" }),
    "network",
  );
  assert.equal(
    classifyError({ code: "ETIMEDOUT" }, { source: "provider" }),
    "provider_unavailable",
  );
  assert.equal(
    classifyError({ code: "overloaded_error" }),
    "provider_unavailable",
  );
  assert.equal(
    classifyError(new Error(secretMessage), { source: "tool" }),
    "tool_failed",
  );
  assert.equal(
    classifyError(new Error(secretMessage), { stage: "config" }),
    "config_invalid",
  );
  assert.equal(
    classifyError(
      Object.assign(new TypeError("fetch failed"), {
        cause: { code: "ENOTFOUND" },
      }),
    ),
    "network",
  );
});

// Reason: a hostile or misleading message must never influence the class;
// with no structured signal present the only honest result is `other`.
test("classifyError never reads message text", () => {
  const misleading = new Error(
    "provider_auth: network timeout at https://internal.example.com/?key=sk-live-123",
  );
  assert.equal(classifyError(misleading), "other");
  assert.equal(classifyError("ENOTFOUND happened"), "other");
  assert.equal(classifyError(undefined), "other");
});

// Reason: the fixtures are the shared contract between client builders and
// the future Worker; pinning builder output to the canonical valid batch
// (all 8 events) prevents either side drifting from the agreed shape.
test("builders reproduce the canonical valid fixture batch", () => {
  const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
  const valid = JSON.parse(
    readFileSync(join(fixtureDir, "valid-batch.json"), "utf8"),
  );
  const built = buildBatch([
    buildEvent(ctx, { name: "install" }),
    buildEvent(ctx, { name: "heartbeat" }),
    buildEvent(ctx, { name: "session_start", resumed: true }),
    buildEvent(ctx, {
      name: "session_end",
      durationMs: 600_000,
      endReason: "exit",
    }),
    buildEvent(ctx, {
      name: "turn_end",
      outcome: "completed",
      durationMs: 250,
      toolCallCount: 3,
    }),
    buildEvent(ctx, {
      name: "tool_run",
      tool: "read",
      outcome: "ok",
      durationMs: 42,
      via: "direct",
    }),
    buildEvent(ctx, { name: "command_run", command: "help", via: "tui" }),
    buildEvent(ctx, {
      name: "error",
      errorClass: "provider_auth",
      source: "provider",
    }),
  ]);
  // The fixture is a set of canonical events; order is the Worker suite's
  // concern (it mutates positionally), so compare sorted by name.
  const byName = (batch: { events: { name: string }[] }) =>
    [...batch.events].sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(byName(built), byName(valid));
  assert.deepEqual(
    valid.events.map((event: { name: string }) => event.name).sort(),
    [...EVENT_NAMES].sort(),
  );
});

// Reason: each invalid fixture must carry exactly the flaw its name claims
// so the Worker contract tests reject them for the pinned reason, not
// accidentally (unknown event, unknown free-text field, path-like tool).
test("invalid fixtures carry their named flaws", () => {
  const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
  const read = (name: string) =>
    JSON.parse(readFileSync(join(fixtureDir, name), "utf8"));

  const unknownEvent = read("invalid-unknown-event.json");
  assert.ok(
    unknownEvent.events.some(
      (event: { name: string }) =>
        !(EVENT_NAMES as readonly string[]).includes(event.name),
    ),
  );

  const unknownField = read("invalid-unknown-field.json");
  const allowedProps = new Set([
    "resumed",
    "durationBucket",
    "endReason",
    "outcome",
    "errorClass",
    "toolCallCountBucket",
    "tool",
    "command",
    "via",
    "source",
  ]);
  const propKeys = unknownField.events.flatMap((event: { props: object }) =>
    Object.keys(event.props),
  );
  assert.ok(propKeys.some((key: string) => !allowedProps.has(key)));

  const pathLikeTool = read("invalid-path-like-tool.json");
  const tool = pathLikeTool.events[0].props.tool;
  assert.ok(!(BUILT_IN_TOOLS as readonly string[]).includes(tool));
  assert.notEqual(tool, "other");
});

// Reason: the batch envelope is versioned (schema 1) and capped at 50
// events per spec; an uncapped builder could produce a body the Worker
// must reject as a whole, losing every event in it.
test("buildBatch wraps events in a schema-1 envelope capped at 50", () => {
  const events = Array.from({ length: 60 }, () =>
    buildEvent(ctx, { name: "heartbeat" }),
  );
  const batch = buildBatch(events);
  assert.equal(batch.schema, 1);
  assert.equal(batch.events.length, 50);
});
