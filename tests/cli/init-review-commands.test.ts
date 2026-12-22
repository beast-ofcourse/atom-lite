// Contract: built-in /init and /review are slash-only General commands that
// dispatch their dedicated prompt constants through runTurn (or steer while a
// turn is active) and win over same-named skills and prompt templates.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bareCommandName,
  BUILTIN_PROMPT_COMMAND_NAMES,
  createCommandRegistry,
  expandPromptTemplate,
  shadowedBuiltinTemplates,
  type CommandContext,
} from "../../dist/cli/commands.js";
import { INIT_PROMPT, REVIEW_PROMPT } from "../../dist/cli/builtin-prompts.js";

function fakeContext({ turnActive = false }: { turnActive?: boolean } = {}) {
  const turns: string[] = [];
  const steers: string[] = [];
  const skills: string[] = [];
  const ctx = {
    runTurn: async (prompt: string) => {
      turns.push(prompt);
    },
    steer: async (text: string) => {
      steers.push(text);
    },
    isTurnActive: () => turnActive,
    loadSkill: async (name: string, extra: string) => {
      skills.push(extra ? `${name}:${extra}` : name);
      return true;
    },
    appendLine: () => {},
  } as unknown as CommandContext;
  return { ctx, turns, steers, skills };
}

const collidingSkills = [
  {
    name: "init",
    description: "skill init",
    path: "/tmp/init/SKILL.md",
    scope: "global" as const,
  },
  {
    name: "review",
    description: "skill review",
    path: "/tmp/review/SKILL.md",
    scope: "global" as const,
  },
  {
    name: "alpha",
    description: "alpha skill",
    path: "/tmp/alpha/SKILL.md",
    scope: "global" as const,
  },
];

const collidingTemplates = [
  {
    name: "init",
    description: "template init",
    content: "TEMPLATE INIT $@",
    source: "user" as const,
    path: "/tmp/init.md",
  },
  {
    name: "review",
    description: "template review",
    content: "TEMPLATE REVIEW $@",
    source: "user" as const,
    path: "/tmp/review.md",
  },
  {
    name: "custom",
    description: "custom template",
    content: "CUSTOM $@",
    source: "user" as const,
    path: "/tmp/custom.md",
  },
];

test("/init and /review are registered as slash-only General built-ins", () => {
  const registry = createCommandRegistry({
    skills: collidingSkills,
    promptTemplates: collidingTemplates,
  });

  const init = registry.get("init");
  assert.ok(init, "/init should exist");
  assert.equal(init!.description, "guided AGENTS.md setup");
  assert.equal(init!.category, "General");
  assert.equal(init!.argumentHint, "[focus]");
  assert.equal(init!.bareInvokable, undefined);

  const review = registry.get("review");
  assert.ok(review, "/review should exist");
  assert.equal(
    review!.description,
    "review changes [commit|branch|pr], defaults to uncommitted",
  );
  assert.equal(review!.category, "General");
  assert.equal(review!.argumentHint, "[target]");
  assert.equal(review!.bareInvokable, undefined);

  const help = registry.helpText();
  assert.match(help, /General/);
  assert.match(help, /\/init \[focus\]\s+guided AGENTS\.md setup/);
  assert.match(
    help,
    /\/review \[target\]\s+review changes \[commit\|branch\|pr\], defaults to uncommitted/,
  );

  const autocomplete = registry.autocomplete();
  assert.equal(
    autocomplete.find((entry) => entry.name === "init")?.description,
    "guided AGENTS.md setup",
  );
  assert.equal(
    autocomplete.find((entry) => entry.name === "review")?.description,
    "review changes [commit|branch|pr], defaults to uncommitted",
  );

  const names = registry.list().map((command) => command.name);
  assert.ok(names.indexOf("init") < names.indexOf("alpha"));
  assert.ok(names.indexOf("review") < names.indexOf("alpha"));
  assert.ok(names.indexOf("init") < names.indexOf("custom"));
  assert.ok(names.indexOf("review") < names.indexOf("custom"));
});

test("dispatch /init runs a turn with the built-in prompt and focus", async () => {
  const registry = createCommandRegistry();
  const { ctx, turns, steers } = fakeContext();

  const result = await registry.dispatch("/init security", ctx);

  assert.equal(result.handled, true);
  assert.equal(result.name, "init");
  assert.deepEqual(steers, []);
  assert.equal(turns.length, 1);
  assert.ok(turns[0].startsWith(INIT_PROMPT.split("$ARGUMENTS")[0]));
  assert.ok(turns[0].includes("security"));
  assert.ok(!turns[0].includes("$ARGUMENTS"));
  assert.equal(turns[0], expandPromptTemplate(INIT_PROMPT, "security"));
});

test("dispatch /review runs a turn with target and extra text appended", async () => {
  const registry = createCommandRegistry();
  const { ctx, turns, steers } = fakeContext();

  const result = await registry.dispatch(
    "/review main focus on error handling",
    ctx,
  );

  assert.equal(result.handled, true);
  assert.equal(result.name, "review");
  assert.deepEqual(steers, []);
  assert.equal(turns.length, 1);
  assert.ok(turns[0].startsWith(REVIEW_PROMPT.split("$ARGUMENTS")[0]));
  assert.ok(turns[0].includes("main focus on error handling"));
  assert.ok(!turns[0].includes("$ARGUMENTS"));
  assert.equal(
    turns[0],
    expandPromptTemplate(REVIEW_PROMPT, "main focus on error handling"),
  );
});

test("/init and /review with no arguments still run the built-in prompts", async () => {
  const registry = createCommandRegistry();
  const { ctx, turns, steers } = fakeContext();

  await registry.dispatch("/init", ctx);
  await registry.dispatch("/review", ctx);

  assert.deepEqual(steers, []);
  assert.equal(turns.length, 2);
  assert.ok(turns[0].startsWith(INIT_PROMPT.split("$ARGUMENTS")[0]));
  assert.ok(turns[1].startsWith(REVIEW_PROMPT.split("$ARGUMENTS")[0]));
  assert.ok(!turns[0].includes("$ARGUMENTS"));
  assert.ok(!turns[1].includes("$ARGUMENTS"));
});

test("built-in prompt arguments containing replacement patterns stay literal", async () => {
  const registry = createCommandRegistry();
  const { ctx, turns } = fakeContext();

  await registry.dispatch("/init $& and $$ $`", ctx);

  assert.equal(turns.length, 1);
  assert.ok(turns[0].includes("$& and $$ $`"));
});

test("same-named skills and templates do not override built-in /init and /review", async () => {
  const registry = createCommandRegistry({
    skills: collidingSkills,
    promptTemplates: collidingTemplates,
  });
  const { ctx, turns, skills } = fakeContext();

  await registry.dispatch("/init security", ctx);
  await registry.dispatch("/review please look", ctx);

  assert.deepEqual(skills, []);
  assert.equal(turns.length, 2);
  assert.ok(turns[0].startsWith(INIT_PROMPT.split("$ARGUMENTS")[0]));
  assert.ok(!turns[0].startsWith("TEMPLATE INIT"));
  assert.ok(turns[1].startsWith(REVIEW_PROMPT.split("$ARGUMENTS")[0]));
  assert.ok(!turns[1].startsWith("TEMPLATE REVIEW"));
});

test("active turn steers /init and /review instead of starting a new turn", async () => {
  const registry = createCommandRegistry();
  const { ctx, turns, steers } = fakeContext({ turnActive: true });

  await registry.dispatch("/init security", ctx);
  await registry.dispatch("/review main", ctx);

  assert.deepEqual(turns, []);
  assert.equal(steers.length, 2);
  assert.ok(steers[0].startsWith(INIT_PROMPT.split("$ARGUMENTS")[0]));
  assert.ok(steers[0].includes("security"));
  assert.ok(steers[1].startsWith(REVIEW_PROMPT.split("$ARGUMENTS")[0]));
  assert.ok(steers[1].includes("main"));
});

test("bare words do not invoke slash-only /init or /review", () => {
  const registry = createCommandRegistry({ skills: collidingSkills });
  assert.equal(bareCommandName(registry, "init security"), undefined);
  assert.equal(bareCommandName(registry, "review please look"), undefined);
  assert.equal(bareCommandName(registry, "alpha please look"), "alpha");
});

test("shadowedBuiltinTemplates reports templates colliding with built-ins", () => {
  assert.deepEqual([...BUILTIN_PROMPT_COMMAND_NAMES], ["init", "review"]);
  assert.deepEqual(shadowedBuiltinTemplates(collidingTemplates), [
    "init",
    "review",
  ]);
  assert.deepEqual(shadowedBuiltinTemplates([collidingTemplates[2]]), []);
});

test("init prompt covers repo inspection and AGENTS.md improvement", () => {
  assert.ok(INIT_PROMPT.includes("AGENTS.md"));
  assert.ok(INIT_PROMPT.includes("CLAUDE.md"));
  assert.ok(INIT_PROMPT.includes(".atom-lite/config.json"));
  assert.ok(!INIT_PROMPT.includes("opencode.json"));
  assert.ok(!INIT_PROMPT.includes("OpenCode sessions"));
  assert.ok(INIT_PROMPT.includes("task"));
  assert.match(INIT_PROMPT, /manifest/i);
  assert.match(INIT_PROMPT, /build|test|lint/i);
});

test("review prompt covers every git and PR target form", () => {
  assert.ok(REVIEW_PROMPT.includes("git diff"));
  assert.ok(REVIEW_PROMPT.includes("git diff --cached"));
  assert.ok(REVIEW_PROMPT.includes("git status --short"));
  assert.ok(REVIEW_PROMPT.includes("git show"));
  assert.ok(REVIEW_PROMPT.includes("...HEAD"));
  assert.ok(REVIEW_PROMPT.includes("gh pr view"));
  assert.ok(REVIEW_PROMPT.includes("gh pr diff"));
});
