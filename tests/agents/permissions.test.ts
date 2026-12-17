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
  assert.equal(permissionInvocation("todo", { items: [] }), "");
});

test("persona body replaces default role instructions and keeps policy", () => {
  const base =
    "You are Atom-lite.\n\nDefault role: always explain first.\n\nTask discipline:\n- keep the ledger\n\nTool policy:\n- use read before edit";
  const prompt = composePersonaSystemPrompt(base, {
    name: "reviewer",
    body: "Review for correctness.",
  });
  assert.equal(
    prompt,
    "You are Atom-lite.\n\nActive persona: reviewer\n\nReview for correctness.\n\nTask discipline:\n- keep the ledger\n\nTool policy:\n- use read before edit",
  );
  assert.ok(!prompt.includes("Default role"));
  assert.equal(composePersonaSystemPrompt(base, undefined), base);
});

// Reason: spec — the default prompt must give a direct-answer path for general
// knowledge, prefer Mermaid fences for concept diagrams, and keep image paths
// inside the workspace so the web UI can serve them.
test("default system prompt keeps general answers tool-free and images workspace-relative", () => {
  assert.match(
    DEFAULT_SYSTEM_PROMPT,
    /answer directly from your own knowledge/,
  );
  assert.match(
    DEFAULT_SYSTEM_PROMPT,
    /do not call tools or read workspace files/,
  );
  assert.match(DEFAULT_SYSTEM_PROMPT, /```mermaid/);
  assert.match(
    DEFAULT_SYSTEM_PROMPT,
    /Never generate diagrams as PNG files with Python/,
  );
  assert.match(DEFAULT_SYSTEM_PROMPT, /\.atom-lite\/media\//);
  assert.match(DEFAULT_SYSTEM_PROMPT, /workspace-relative path/);
  assert.match(DEFAULT_SYSTEM_PROMPT, /Never use the system temp directory/);
  assert.match(DEFAULT_SYSTEM_PROMPT, /returns the file's sha256/);
  assert.match(DEFAULT_SYSTEM_PROMPT, /never recompute it with the bash tool/);
});

test("runtime environment names the real shell per platform", () => {
  const windows = runtimeEnvironmentPrompt(
    "win32",
    "C:\\Windows\\System32\\cmd.exe",
  );
  assert.match(windows, /OS: Windows/);
  assert.match(windows, /runs commands in cmd\.exe, not bash/);
  assert.match(windows, /here-documents/);

  const posix = runtimeEnvironmentPrompt("linux", "/bin/bash");
  assert.match(posix, /OS: Linux/);
  assert.match(posix, /runs commands in bash/);
  assert.match(posix, /POSIX shell syntax/);
});

test("withRuntimeEnvironment appends the host contract", () => {
  const prompt = withRuntimeEnvironment(DEFAULT_SYSTEM_PROMPT);
  assert.ok(prompt.startsWith(DEFAULT_SYSTEM_PROMPT));
  assert.match(prompt, /Runtime environment:/);
});

test("self-reference prompt names version, workspace, docs, examples, and extension workflow", () => {
  const prompt = selfReferencePrompt("/tmp/some-workspace");
  assert.match(prompt, /Atom-lite version: \d+\.\d+\.\d+/);
  assert.match(prompt, /Workspace: \/tmp\/some-workspace/);
  assert.match(prompt, /User config directory:/);
  assert.match(prompt, /Main documentation: .*README\.md/);
  assert.match(prompt, /Additional docs: .*docs/);
  assert.match(prompt, /Examples: .*examples/);
  assert.match(prompt, /docs\/extensions\.md/);
  assert.match(prompt, /atom-lite extension new/);
  assert.match(prompt, /atom-lite extension test/);
  assert.match(prompt, /\/reload/);
  assert.match(
    prompt,
    /Do not resolve docs\/\.\.\. or examples\/\.\.\. against the workspace/,
  );
  const combined = withRuntimeEnvironment(DEFAULT_SYSTEM_PROMPT, "/tmp/ws2");
  assert.match(combined, /Workspace: \/tmp\/ws2/);
});

test("default system prompt routes multi-step work through Code Mode", () => {
  assert.match(DEFAULT_SYSTEM_PROMPT, /one script replaces several/);
  assert.match(
    DEFAULT_SYSTEM_PROMPT,
    /Keep single calls direct when the tool is offered directly/,
  );
  assert.match(DEFAULT_SYSTEM_PROMPT, /Promise\.allSettled/);
  assert.match(DEFAULT_SYSTEM_PROMPT, /background:true.*do not poll/);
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
  assert.ok(!prompt.includes("Read context before editing"));
  assert.ok(!prompt.includes("Task discipline:"));
  assert.ok(prompt.includes("Tools:"));
  assert.ok(prompt.includes("Code Mode:"));
});
