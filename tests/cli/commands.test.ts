import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bareCommandName,
  CommandRegistry,
  createCommandRegistry,
  expandDirectoryPath,
  parseCommandInput,
  type CommandContext,
} from "../../dist/cli/commands.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const AGENTS = [
  {
    name: "default",
    description: "general coding agent",
    mode: "primary" as const,
    active: true,
  },
  {
    name: "reviewer",
    description: "review code",
    mode: "primary" as const,
  },
  {
    name: "helper",
    description: "internal helper",
    mode: "subagent" as const,
  },
];

const SKILLS = [
  {
    name: "code-review",
    description: "review code",
    path: "/tmp/code-review/SKILL.md",
    scope: "global" as const,
  },
  {
    name: "triage",
    description: "sort issues",
    path: "/tmp/triage/SKILL.md",
    scope: "global" as const,
  },
];

/** Temp git repo with one committed file, `a.txt` containing "a\n". */
function gitRepoWithInit(): string {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  writeFileSync(join(dir, "a.txt"), "a\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function fakeContext() {
  const lines: string[] = [];
  const calls: string[] = [];
  const ctx: CommandContext = {
    session: { id: "s1", workspace: "/w", provider: "fake", messages: [] },
    runtime: {},
    approvals: { mode: "ask", isTrusted: () => false },
    appendLine: (text) => lines.push(text),
    clearContent: () => calls.push("clear"),
    newSession: () => calls.push("new-session"),
    updateStatus: () => calls.push("status"),
    runDoctor: async () => "ok",
    runMcp: async () => {},
    runCompact: async () => {},
    runUpdate: async (args) => calls.push(`update:${args}`),
    runExport: async () => {},
    openModelPicker: () => calls.push("model-picker"),
    openProviderPicker: () => calls.push("provider-picker"),
    openVariantPicker: () => calls.push("variant-picker"),
    openThemePicker: () => calls.push("theme-picker"),
    openAgentPicker: () => calls.push("agent-picker"),
    openSessionsPicker: (scope) => calls.push(`sessions:${scope}`),
    searchSessions: (query) => calls.push(`search:${query}`),
    renameSession: (title) => calls.push(`rename:${title}`),
    listExtensions: () => "extensions",
    switchModel: (target) => calls.push(`model:${target}`),
    startProviderSetup: (profile) => calls.push(`provider:${profile}`),
    setVariant: (variant) => calls.push(`variant:${variant}`),
    setCodeMode: (arg) => calls.push(`codemode:${arg}`),
    setTheme: (name) => calls.push(`theme:${name}`),
    listSkills: () =>
      SKILLS.map(({ name, description }) => ({ name, description })),
    loadSkill: async (name, extra) => {
      calls.push(`skill:${name}${extra ? `:${extra}` : ""}`);
      return true;
    },
    listAgents: () => AGENTS,
    activateAgent: (name) => calls.push(`agent:${name}`),
    runTurn: async (prompt) => calls.push(`turn:${prompt}`),
    steer: async (text) => calls.push(`steer:${text}`),
    openTreeSelector: () => calls.push("tree-picker"),
    openForkSelector: () => calls.push("fork-picker"),
    cloneCurrentLeaf: () => calls.push("clone-leaf"),
    navigateTree: (entryId, options) =>
      calls.push(`navigate:${entryId}:${options?.summarize ?? ""}`),
    changeDirectory: (dir) => calls.push(`cd:${dir}`),
    requestExit: () => calls.push("exit"),
  };
  return { ctx, lines, calls };
}

test("parseCommandInput splits command names and arguments", () => {
  assert.deepEqual(parseCommandInput("/theme dark"), {
    name: "theme",
    args: "dark",
    raw: "/theme dark",
  });
  assert.equal(parseCommandInput("hello"), null);
});

test("registry lists every built-in command plus skills", () => {
  const registry = createCommandRegistry({ skills: SKILLS });
  const names = registry.list().map((command) => command.name);
  for (const name of [
    "help",
    "model",
    "provider",
    "variants",
    "effort",
    "rename",
    "sessions",
    "search",
    "compact",
    "new",
    "approval",
    "doctor",
    "thinking",
    "codemode",
    "theme",
    "agent",
    "skills",
    "skill",
    "steer",
    "exit",
    "init",
    "review",
    "code-review",
    "triage",
  ]) {
    assert.ok(names.includes(name), `missing ${name}`);
  }
  assert.equal(registry.get("quit")?.name, "exit");
  assert.equal(registry.get("q")?.name, "exit");
});

test("help output is grouped by category and derived from the registry", () => {
  const registry = createCommandRegistry({ skills: SKILLS });
  const help = registry.helpText();
  assert.match(help, /^Commands:/);
  assert.match(help, /Model/);
  assert.match(help, /Appearance/);
  assert.match(help, /\/theme \[auto\|<theme>\]/);
  assert.match(help, /Skills/);
  assert.match(help, /\/init \[focus\]\s+guided AGENTS\.md setup/);
  assert.match(
    help,
    /\/review \[target\]\s+review changes \[commit\|branch\|pr\], defaults to uncommitted/,
  );
  assert.match(help, /\/code-review \[prompt\]\s+review code/);
  assert.match(help, /\/exit \(aliases: \/quit, \/q\)\s+exit atom-lite/);
});

test("autocomplete is generated from the same registry", () => {
  const registry = createCommandRegistry({ skills: SKILLS });
  const autocomplete = registry.autocomplete();
  assert.deepEqual(
    autocomplete.map((entry) => entry.name),
    registry
      .list()
      .flatMap((command) => [command.name, ...(command.aliases ?? [])]),
  );
  for (const alias of ["quit", "q"]) {
    assert.equal(
      autocomplete.find((entry) => entry.name === alias)?.description,
      "exit atom-lite",
    );
  }
  const theme = autocomplete.find((entry) => entry.name === "theme");
  assert.equal(theme?.argumentHint, "[auto|<theme>]");
});

test("dispatch runs the matching handler with arguments", async () => {
  const registry = createCommandRegistry({ skills: SKILLS });
  const { ctx, calls } = fakeContext();

  await registry.dispatch("/theme dark", ctx);
  await registry.dispatch("/theme", ctx);
  await registry.dispatch("/variants high", ctx);
  await registry.dispatch("/model gpt", ctx);

  assert.deepEqual(calls, [
    "theme:dark",
    "theme-picker",
    "variant:high",
    "model:gpt",
  ]);
});

test("steer dispatches through the registry with its message", async () => {
  const registry = createCommandRegistry({ skills: SKILLS });
  const { ctx, calls } = fakeContext();

  const result = await registry.dispatch("/steer keep going", ctx);

  assert.equal(result.handled, true);
  assert.equal(result.name, "steer");
  assert.deepEqual(calls, ["steer:keep going"]);
});

test("/codemode forwards its argument to the toggle handler", async () => {
  const registry = createCommandRegistry({ skills: SKILLS });
  const { ctx, calls } = fakeContext();

  await registry.dispatch("/codemode", ctx);
  await registry.dispatch("/codemode hybrid", ctx);
  await registry.dispatch("/codemode status", ctx);

  assert.deepEqual(calls, ["codemode:", "codemode:hybrid", "codemode:status"]);
});

test("/effort and /thinking select variants through the same path", async () => {
  const registry = createCommandRegistry({ skills: SKILLS });
  const { ctx, calls } = fakeContext();

  await registry.dispatch("/effort low", ctx);
  await registry.dispatch("/thinking medium", ctx);
  await registry.dispatch("/variants", ctx);

  assert.deepEqual(calls, ["variant:low", "variant:medium", "variant-picker"]);
});

test("skills dispatch through the registry with no separate handler", async () => {
  const registry = createCommandRegistry({ skills: SKILLS });
  const { ctx, calls } = fakeContext();

  await registry.dispatch("/code-review please look", ctx);
  await registry.dispatch("/skill triage now", ctx);

  assert.deepEqual(calls, [
    "skill:code-review:please look",
    "skill:triage:now",
  ]);
});

test("/?, /session and /agents are not commands", async () => {
  const registry = createCommandRegistry();
  const { ctx, lines } = fakeContext();
  const autocomplete = new Set(registry.autocomplete().map((e) => e.name));
  const helpCommands = registry
    .helpText()
    .split("\n")
    .filter((line) => /^\s{4}\//.test(line))
    .map((line) => line.trim().split(/\s/)[0]!.slice(1));

  for (const command of ["/?", "/session", "/agents"]) {
    const name = command.slice(1);
    assert.equal(registry.get(name), undefined);
    assert.ok(!autocomplete.has(name), `${command} in autocomplete`);
    assert.ok(!helpCommands.includes(name), `${command} in help`);
    const result = await registry.dispatch(command, ctx);
    assert.equal(result.unknown, true);
    assert.match(lines.at(-1) ?? "", /unknown command: /);
  }
  assert.equal(registry.get("help")?.name, "help");
  assert.equal(registry.get("rename")?.name, "rename");
  assert.equal(registry.get("agent")?.name, "agent");
});

test("/agent switches to a primary agent and rejects bad names", async () => {
  const registry = createCommandRegistry();
  const { ctx, calls, lines } = fakeContext();

  await registry.dispatch("/agent reviewer", ctx);
  await registry.dispatch("/agent nope", ctx);
  await registry.dispatch("/agent helper", ctx);
  await registry.dispatch("/agent", ctx);

  assert.deepEqual(calls, ["agent:reviewer", "agent-picker"]);
  assert.match(
    lines[0] ?? "",
    /unknown agent: nope \(available: default, reviewer\)/,
  );
  assert.match(lines[1] ?? "", /agent helper is not a primary agent/);
});

test("bare skill names still route through the registry, but built-in /review is slash-only", () => {
  const registry = createCommandRegistry({ skills: SKILLS });
  assert.equal(
    bareCommandName(registry, "code-review please look"),
    "code-review",
  );
  assert.equal(bareCommandName(registry, "review please look"), undefined);
  assert.equal(bareCommandName(registry, "/review please look"), undefined);
  assert.equal(bareCommandName(registry, "fix the bug"), undefined);
  assert.equal(bareCommandName(registry, "help"), undefined);
});

test("unknown commands are consumed with a clear message", async () => {
  const registry = new CommandRegistry();
  const { ctx, lines } = fakeContext();

  const result = await registry.dispatch("/nope", ctx);

  assert.equal(result.handled, true);
  assert.equal(result.unknown, true);
  assert.match(lines[0], /unknown command: \/nope/);
});

test("plain prompts are not treated as commands", async () => {
  const registry = createCommandRegistry();
  const { ctx } = fakeContext();
  const result = await registry.dispatch("fix the bug", ctx);
  assert.equal(result.handled, false);
});

test("exit aliases request shutdown", async () => {
  const registry = createCommandRegistry();
  const { ctx, calls } = fakeContext();
  for (const command of ["/quit", "/q"]) {
    const result = await registry.dispatch(command, ctx);
    assert.equal(result.exit, true);
  }
  assert.deepEqual(calls, ["exit", "exit"]);
});

test("session commands open pickers, search, and rename", async () => {
  const registry = createCommandRegistry();
  const { ctx, calls, lines } = fakeContext();

  await registry.dispatch("/sessions", ctx);
  await registry.dispatch("/sessions all", ctx);
  await registry.dispatch("/search login bug", ctx);
  await registry.dispatch("/rename rename Release checklist", ctx);
  await registry.dispatch("/rename", ctx);

  assert.deepEqual(calls, [
    "sessions:workspace",
    "sessions:all",
    "search:login bug",
    "rename:Release checklist",
  ]);
  assert.match(lines.at(-1) ?? "", /session: s1/);
  assert.match(lines.at(-1) ?? "", /messages: 0/);
});

test("empty session searches and renames explain their usage", async () => {
  const registry = createCommandRegistry();
  const { ctx, calls, lines } = fakeContext();

  await registry.dispatch("/search", ctx);
  await registry.dispatch("/rename rename", ctx);

  assert.deepEqual(calls, []);
  assert.deepEqual(lines, [
    "usage: /search <query>",
    "usage: /rename rename <title>",
  ]);
});

test("/undo and /redo exist in the registry", () => {
  const registry = createCommandRegistry({ skills: SKILLS });
  assert.ok(registry.get("undo"), "/undo should exist");
  assert.ok(registry.get("redo"), "/redo should exist");
});

test("/btw is registered with a question argument", () => {
  const registry = createCommandRegistry();
  const command = registry.get("btw");
  assert.ok(command);
  assert.match(command!.description, /side|question/i);
});

test("expandDirectoryPath expands home paths only", () => {
  assert.equal(expandDirectoryPath("~"), homedir());
  assert.equal(expandDirectoryPath("~/proj"), join(homedir(), "proj"));
  assert.equal(expandDirectoryPath("  ~/proj  "), join(homedir(), "proj"));
  assert.equal(expandDirectoryPath("../proj"), "../proj");
  assert.equal(expandDirectoryPath("~other/proj"), "~other/proj");
});

test("/cd resolves the path and /chdir is an alias", async () => {
  const registry = createCommandRegistry();
  const { ctx, calls } = fakeContext();

  await registry.dispatch("/cd ~/project", ctx);
  await registry.dispatch("/chdir /tmp", ctx);

  assert.equal(registry.get("chdir")?.name, "cd");
  assert.deepEqual(calls, ["cd:" + join(homedir(), "project"), "cd:/tmp"]);
});

test("/cd with no argument reports usage", async () => {
  const registry = createCommandRegistry();
  const { ctx, calls, lines } = fakeContext();

  await registry.dispatch("/cd", ctx);

  assert.deepEqual(calls, []);
  assert.deepEqual(lines, ["usage: /cd <directory>"]);
});

test("/diff shows working-tree changes against git HEAD", async () => {
  const dir = gitRepoWithInit();
  writeFileSync(join(dir, "a.txt"), "changed\n");
  const { ctx, lines } = fakeContext();
  (ctx.session as any).workspace = dir;
  const registry = createCommandRegistry();
  await registry.dispatch("/diff", ctx);
  const output = lines.join("\n");
  assert.match(output, /a\.txt/);
  assert.match(output, /\+changed/);
});

test("/diff --stat summarizes changes against git HEAD", async () => {
  const dir = gitRepoWithInit();
  writeFileSync(join(dir, "a.txt"), "changed\n");
  const { ctx, lines } = fakeContext();
  (ctx.session as any).workspace = dir;
  const registry = createCommandRegistry();
  await registry.dispatch("/diff --stat", ctx);
  const output = lines.join("\n");
  assert.match(output, /1 file changed/);
  assert.match(output, /a\.txt/);
});

test("/diff filters by path argument", async () => {
  const dir = gitRepoWithInit();
  writeFileSync(join(dir, "a.txt"), "changed\n");
  writeFileSync(join(dir, "b.txt"), "b\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  const { ctx, lines } = fakeContext();
  (ctx.session as any).workspace = dir;
  const registry = createCommandRegistry();
  await registry.dispatch("/diff b.txt", ctx);
  const output = lines.join("\n");
  assert.ok(!output.includes("a.txt"), "unrelated file should be filtered out");
  assert.match(output, /b\.txt/);
});

test("/diff reports no changes when the tree is clean", async () => {
  const dir = gitRepoWithInit();
  const { ctx, lines } = fakeContext();
  (ctx.session as any).workspace = dir;
  const registry = createCommandRegistry();
  await registry.dispatch("/diff", ctx);
  assert.ok(lines.some((l) => l.includes("(no changes)")));
});

test("session tree commands are registered for help and autocomplete", () => {
  const registry = createCommandRegistry();
  for (const name of ["tree", "fork", "clone"]) {
    const command = registry.get(name);
    assert.ok(command, `/${name} should exist`);
    assert.equal(command!.category, "Session");
    assert.ok(command!.description.length > 0);
  }
  const help = registry.helpText();
  assert.match(help, /\/tree \[entry-id\]/);
  assert.match(help, /\/fork\s/);
  assert.match(help, /\/clone\s/);
  const autocomplete = registry.autocomplete();
  for (const name of ["tree", "fork", "clone"]) {
    assert.equal(
      autocomplete.find((entry) => entry.name === name)?.description,
      registry.get(name)?.description,
    );
  }
});

test("/tree, /fork and /clone dispatch to the context tree actions", async () => {
  const registry = createCommandRegistry();
  const { ctx, calls } = fakeContext();

  await registry.dispatch("/tree", ctx);
  await registry.dispatch("/fork", ctx);
  await registry.dispatch("/clone", ctx);
  await registry.dispatch("/tree entry-9 --no-summary", ctx);
  await registry.dispatch("/tree entry-9 --summarize", ctx);
  await registry.dispatch("/tree entry-9", ctx);

  assert.deepEqual(calls, [
    "tree-picker",
    "fork-picker",
    "clone-leaf",
    "navigate:entry-9:false",
    "navigate:entry-9:true",
    "navigate:entry-9:",
  ]);
});

test("tree commands report unavailable when the context has no tree actions", async () => {
  const registry = createCommandRegistry();
  const { ctx, lines } = fakeContext();
  (ctx as any).openTreeSelector = undefined;
  (ctx as any).openForkSelector = undefined;
  (ctx as any).cloneCurrentLeaf = undefined;
  (ctx as any).navigateTree = undefined;

  await registry.dispatch("/tree", ctx);
  await registry.dispatch("/tree entry-9", ctx);
  await registry.dispatch("/fork", ctx);
  await registry.dispatch("/clone", ctx);

  assert.deepEqual(lines, [
    "tree selector unavailable",
    "tree selector unavailable",
    "fork unavailable",
    "clone unavailable",
  ]);
});

test("/diff is unavailable outside a git repository", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const { ctx, lines } = fakeContext();
  (ctx.session as any).workspace = dir;
  const registry = createCommandRegistry();
  await registry.dispatch("/diff", ctx);
  assert.ok(
    lines.some((l) => l.includes("diff unavailable: not a git repository")),
  );
});

test("/update delegates to the app updater and reports when unavailable", async () => {
  const registry = createCommandRegistry();
  const { ctx, calls, lines } = fakeContext();
  await registry.dispatch("/update --check", ctx);
  assert.ok(calls.includes("update:--check"));

  (ctx as any).runUpdate = undefined;
  await registry.dispatch("/update", ctx);
  assert.ok(lines.some((line) => line.includes("update unavailable")));
});

test("/subagents opens the picker or reports non-interactive", async () => {
  const registry = createCommandRegistry();
  const { ctx, lines } = fakeContext();
  (ctx as any).openSubagentsPicker = () => false;
  await registry.dispatch("/subagents", ctx);
  assert.deepEqual(lines, [
    "subagents picker is only available in the interactive TUI",
  ]);

  const { ctx: interactiveCtx, lines: interactiveLines } = fakeContext();
  let opened = 0;
  (interactiveCtx as any).openSubagentsPicker = () => {
    opened++;
    return true;
  };
  await registry.dispatch("/subagents", interactiveCtx);
  assert.equal(opened, 1);
  assert.deepEqual(interactiveLines, []);
});
