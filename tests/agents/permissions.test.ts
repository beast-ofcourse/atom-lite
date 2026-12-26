import { test } from "node:test";
import assert from "node:assert/strict";
import {
  matchPermissionPattern,
  permissionInvocation,
  resolveToolPermission,
} from "../../dist/agents/permissions.js";
import { composePersonaSystemPrompt } from "../../dist/agents/persona.js";
import {
  DEFAULT_SYSTEM_PROMPT,
  runtimeEnvironmentPrompt,
  selfReferencePrompt,
  withRuntimeEnvironment,
} from "../../dist/agent/system-prompt.js";
import {
  packageDocsDir,
  packageExamplesDir,
  packageReadmePath,
} from "../../dist/config/paths.js";

test("permission patterns support exact matches and globs", () => {
  assert.equal(matchPermissionPattern("git log*", "git log --oneline"), true);
  assert.equal(matchPermissionPattern("git log*", "git status"), false);
  assert.equal(matchPermissionPattern("*", ""), true);
  assert.equal(matchPermissionPattern("echo a:b*", "echo a:b c"), true);
  assert.equal(matchPermissionPattern("file?.ts", "file1.ts"), true);
  assert.equal(matchPermissionPattern("file?.ts", "file10.ts"), false);
  assert.equal(matchPermissionPattern("a.b", "axb"), false);
});

// Regression (C-02): glob `.` must span newlines, or a multi-line bash
// invocation slips past every deny/ask rule.
test("permission globs match across newlines", () => {
  assert.equal(matchPermissionPattern("*", "echo ok\nrm -rf /"), true);
  assert.equal(matchPermissionPattern("git *", "git log\n--oneline"), true);
  assert.deepEqual(
    resolveToolPermission(
      { bash: { "*": "deny" } },
      "bash",
      "echo ok\nrm -rf /",
    ),
    { decision: "deny", pattern: "*" },
  );
});

test("the most specific permission rule wins regardless of declaration order", () => {
  const policy = {
    bash: { "git log*": "allow", "*": "ask" },
  };
  assert.deepEqual(resolveToolPermission(policy, "bash", "git log -1"), {
    decision: "allow",
    pattern: "git log*",
  });
  assert.deepEqual(resolveToolPermission(policy, "bash", "rm -rf build"), {
    decision: "ask",
    pattern: "*",
  });
  assert.equal(resolveToolPermission(policy, "edit", "src/a.ts"), undefined);
});

test("permission invocation picks the meaningful tool argument", () => {
  assert.equal(
    permissionInvocation("bash", { command: "git status" }),
    "git status",
  );
  assert.equal(
    permissionInvocation("webfetch", { url: "https://x.dev" }),
    "https://x.dev",
  );
  assert.equal(permissionInvocation("edit", { path: "src/a.ts" }), "src/a.ts");
  assert.equal(permissionInvocation("question", { questions: [] }), "");
});

test("persona body replaces default role instructions and keeps policy", () => {
  const base =
    "You are Atom-lite.\n\nDefault role: always explain first.\n\nTask discipline:\n- verify before claiming done\n\nTool policy:\n- use read before edit";
  const prompt = composePersonaSystemPrompt(base, {
    name: "reviewer",
    body: "Review for correctness.",
  });
  assert.equal(
    prompt,
    "You are Atom-lite.\n\nActive persona: reviewer\n\nReview for correctness.\n\nTask discipline:\n- verify before claiming done\n\nTool policy:\n- use read before edit",
  );
  assert.ok(!prompt.includes("Default role"));
  assert.equal(composePersonaSystemPrompt(base, undefined), base);
});

// Reason: spec — the default prompt must give a direct-answer path for general
// knowledge without tools, and keep the persona policy marker splittable.
test("default system prompt stays lean and keeps general answers tool-free", () => {
  assert.match(
    DEFAULT_SYSTEM_PROMPT,
    /Answer general-knowledge questions directly from your own knowledge without tools\./,
  );
  assert.match(DEFAULT_SYSTEM_PROMPT, /Tools:/);
  assert.match(DEFAULT_SYSTEM_PROMPT, /edits in one call/);
  assert.doesNotMatch(DEFAULT_SYSTEM_PROMPT, /```mermaid|\.atom-lite\/media\//);
  assert.doesNotMatch(DEFAULT_SYSTEM_PROMPT, /sha256|expected_hash/);
  assert.ok(
    Math.ceil(Buffer.byteLength(DEFAULT_SYSTEM_PROMPT, "utf8") / 4) <= 300,
  );
});

test("runtime environment names the real shell on Windows", () => {
  const windows = runtimeEnvironmentPrompt(
    "win32",
    "C:\\Windows\\System32\\cmd.exe",
  );
  assert.match(windows, /OS: Windows/);
  assert.match(windows, /runs commands in cmd\.exe, not bash/);
  assert.match(windows, /here-documents/);
});

test("withRuntimeEnvironment appends lazy docs and follows the workspace", () => {
  const prompt = withRuntimeEnvironment(DEFAULT_SYSTEM_PROMPT, "/tmp/ws2");
  assert.ok(prompt.startsWith(DEFAULT_SYSTEM_PROMPT));
  assert.match(prompt, /read only when the user asks about the harness/);
  assert.match(prompt, /Workspace: \/tmp\/ws2/);
});

test("self-reference prompt names workspace, docs, and examples lazily", () => {
  const prompt = selfReferencePrompt("/tmp/some-workspace");
  assert.match(prompt, /read only when the user asks about the harness/);
  assert.match(prompt, /Workspace: \/tmp\/some-workspace/);
  assert.match(prompt, /Main documentation: .*README\.md/);
  assert.match(prompt, /Additional docs: .*docs/);
  assert.match(prompt, /Examples: .*examples/);
  assert.match(
    prompt,
    /Use these absolute paths, not workspace-relative paths\./,
  );
  assert.doesNotMatch(prompt, /atom-lite extension new/);
  const fixedText = prompt
    .replaceAll(packageReadmePath(), "<README>")
    .replaceAll(packageDocsDir(), "<DOCS>")
    .replaceAll(packageExamplesDir(), "<EXAMPLES>")
    .replaceAll("/tmp/some-workspace", "<WORKSPACE>");
  assert.ok(Math.ceil(Buffer.byteLength(fixedText, "utf8") / 4) <= 120);
});

test("custom prompts without policy sections append the persona body", () => {
  const base = "Base tool policy.";
  const prompt = composePersonaSystemPrompt(base, {
    name: "reviewer",
    body: "Review for correctness.",
  });
  assert.equal(
    prompt,
    "Base tool policy.\n\nActive persona: reviewer\n\nReview for correctness.",
  );
  assert.equal(
    composePersonaSystemPrompt(base, { name: "empty", body: "  " }),
    base,
  );
});

test("default system prompt keeps the persona policy marker splittable", () => {
  // Reason: regression — composePersonaSystemPrompt replaces role instructions
  // with the active persona body by slicing on the "\n\nTools:" marker. If this
  // prompt loses the marker (e.g. a rewrite renames the section), persona
  // bodies stop replacing role instructions — a silent behavior regression.
  const prompt = composePersonaSystemPrompt(DEFAULT_SYSTEM_PROMPT, {
    name: "reviewer",
    body: "Review for correctness.",
  });
  assert.ok(prompt.includes("Review for correctness."));
  assert.ok(!prompt.includes("Task discipline:"));
  assert.ok(prompt.includes("Tools:"));
  assert.ok(prompt.includes("tool_search:"));
  assert.ok(
    prompt.indexOf("Active persona: reviewer") < prompt.indexOf("Tools:"),
  );
});
