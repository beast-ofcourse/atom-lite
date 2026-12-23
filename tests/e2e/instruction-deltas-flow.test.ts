// E2E: configured instructions flow from config load and URL fetching through
// the context manager into AgentRuntime model requests, then track live edits,
// deletions, additions, and compaction through observable events.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import type { AgentEvent } from "../../dist/agent/types.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import {
  discoverInstructionPaths,
  fetchInstructionUrls,
  resolveConfiguredInstructionPatterns,
} from "../../dist/context/instructions.js";
import { ContextManager } from "../../dist/context/manager.js";
import { loadConfig } from "../../dist/config/load.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { Message, ModelRequest } from "../../dist/types.js";

const MAX_INSTRUCTION_BYTES = 256;
const AGENTS_V1 = Array.from(
  { length: 24 },
  (_, index) => `rule ${index + 1}`,
).join("\n");
const AGENTS_V2 = AGENTS_V1.replace("rule 12", "rule 12 updated");
const USER_AGENTS_CONTENT = "USER AGENT RULES";
const USER_MEMORY_CONTENT = "USER MEMORY RULES";
const WORKSPACE_CLAUDE_CONTENT = "WORKSPACE CLAUDE RULES";
const MEMORY_CONTENT = `${"M".repeat(400)}-MEMORY-END`;
const HOME_RULES_CONTENT = "HOME TEAM RULES";
const GUIDELINE_A_CONTENT = "GUIDELINE A";
const GUIDELINE_B_CONTENT = "GUIDELINE B";
const GUIDELINE_C_CONTENT = "GUIDELINE C";
const RELATIVE_RULES_CONTENT = "CONFIGURED RELATIVE RULES";
const CONTRIBUTING_CONTENT = "CONTRIBUTING RULES";
const NESTED_CONTENT = "NESTED DISCOVERED RULES";
const REMOTE_CONTENT = "REMOTE TEAM RULES";

interface FlowFixture {
  root: string;
  workspace: string;
  home: string;
  userConfigPath: string;
  userAgents: string;
  userMemory: string;
  workspaceAgents: string;
  workspaceClaude: string;
  workspaceMemory: string;
  homeRules: string;
  guidelineA: string;
  guidelineB: string;
  guidelineC: string;
  configuredRelative: string;
  contributing: string;
  nestedAgents: string;
  url: string;
}

function createFixture(baseUrl: string, urlPath = "/remote.md"): FlowFixture {
  const root = mkdtempSync(join(tmpdir(), "atom-id-flow-"));
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  const userConfigDir = join(home, ".config", "atom-lite");
  mkdirSync(join(workspace, ".atom-lite"), { recursive: true });
  mkdirSync(join(workspace, "docs", "guidelines"), { recursive: true });
  mkdirSync(join(workspace, "nested"), { recursive: true });
  mkdirSync(userConfigDir, { recursive: true });

  const fixture: FlowFixture = {
    root,
    workspace,
    home,
    userConfigPath: join(userConfigDir, "config.json"),
    userAgents: join(userConfigDir, "AGENTS.md"),
    userMemory: join(userConfigDir, "MEMORY.md"),
    workspaceAgents: join(workspace, "AGENTS.md"),
    workspaceClaude: join(workspace, "CLAUDE.md"),
    workspaceMemory: join(workspace, "MEMORY.md"),
    homeRules: join(home, "team-rules.md"),
    guidelineA: join(workspace, "docs", "guidelines", "a.md"),
    guidelineB: join(workspace, "docs", "guidelines", "b.md"),
    guidelineC: join(workspace, "docs", "guidelines", "c.md"),
    configuredRelative: join(workspace, "docs", "team.md"),
    contributing: join(workspace, "CONTRIBUTING.md"),
    nestedAgents: join(workspace, "nested", "AGENTS.md"),
    url: `${baseUrl}${urlPath}`,
  };

  writeFileSync(fixture.userAgents, USER_AGENTS_CONTENT);
  writeFileSync(fixture.userMemory, USER_MEMORY_CONTENT);
  writeFileSync(fixture.workspaceAgents, AGENTS_V1);
  writeFileSync(fixture.workspaceClaude, WORKSPACE_CLAUDE_CONTENT);
  writeFileSync(fixture.workspaceMemory, MEMORY_CONTENT);
  writeFileSync(fixture.homeRules, HOME_RULES_CONTENT);
  writeFileSync(fixture.guidelineA, GUIDELINE_A_CONTENT);
  writeFileSync(fixture.guidelineB, GUIDELINE_B_CONTENT);
  writeFileSync(fixture.configuredRelative, RELATIVE_RULES_CONTENT);
  writeFileSync(fixture.contributing, CONTRIBUTING_CONTENT);
  writeFileSync(fixture.nestedAgents, NESTED_CONTENT);
  writeFileSync(join(workspace, "nested", "note.txt"), "note");

  writeFileSync(
    fixture.userConfigPath,
    JSON.stringify({
      instructions: ["~/team-rules.md", "docs/guidelines/*.md"],
    }),
  );
  writeFileSync(
    join(workspace, ".atom-lite", "config.json"),
    JSON.stringify({
      instructions: ["docs/team.md", "*.md", fixture.url],
    }),
  );
  return fixture;
}

async function withInstructionServer(
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    if (req.url === "/remote.md") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(REMOTE_CONTENT);
      return;
    }
    if (req.url === "/unreachable.md") {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("unavailable");
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("missing");
  };
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected an IPv4 server address");
  }
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function messageText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return (message.content ?? [])
    .filter(
      (part): part is { type: "text"; text: string } => part.type === "text",
    )
    .map((part) => part.text)
    .join("");
}

function systemTexts(request: ModelRequest): string[] {
  return request.messages
    .filter((message) => message.role === "system")
    .map((message) => messageText(message));
}

function instructionMessages(request: ModelRequest): string[] {
  return systemTexts(request).filter(
    (text) =>
      text.startsWith("Instructions from: ") ||
      text.startsWith("The instructions from ") ||
      text.startsWith("The instructions changed:"),
  );
}

function expectedSources(
  fixture: FlowFixture,
  agentsContent: string,
): Array<[string, string]> {
  return [
    [fixture.userAgents, USER_AGENTS_CONTENT],
    [fixture.userMemory, USER_MEMORY_CONTENT],
    [fixture.workspaceAgents, agentsContent],
    [fixture.workspaceClaude, WORKSPACE_CLAUDE_CONTENT],
    [fixture.workspaceMemory, MEMORY_CONTENT],
    [fixture.homeRules, HOME_RULES_CONTENT],
    [fixture.guidelineA, GUIDELINE_A_CONTENT],
    [fixture.guidelineB, GUIDELINE_B_CONTENT],
    [fixture.configuredRelative, RELATIVE_RULES_CONTENT],
    [fixture.contributing, CONTRIBUTING_CONTENT],
    [fixture.nestedAgents, NESTED_CONTENT],
    [fixture.url, REMOTE_CONTENT],
  ];
}

function expectedInstructionTexts(
  fixture: FlowFixture,
  agentsContent: string,
): string[] {
  return expectedSources(fixture, agentsContent).map(
    ([key, content]) => `Instructions from: ${key}\n${content}`,
  );
}

function loadFixtureConfig(fixture: FlowFixture, warnings: string[]) {
  return loadConfig({
    userConfigPath: fixture.userConfigPath,
    projectRoot: fixture.workspace,
    onWarning: (message) => warnings.push(message),
  });
}

async function fetchFixtureUrls(
  fixture: FlowFixture,
  instructions: string[],
  warnings: string[],
): Promise<Map<string, string>> {
  const urls = resolveConfiguredInstructionPatterns(
    instructions,
    fixture.workspace,
    fixture.home,
    (message) => warnings.push(message),
  ).urls;
  return fetchInstructionUrls(urls, undefined, undefined, (message) =>
    warnings.push(message),
  );
}

function createContextManager(
  fixture: FlowFixture,
  instructions: string[],
  provider: FakeProvider,
  urlContent: ReadonlyMap<string, string>,
  warnings: string[],
): ContextManager {
  const manager = new ContextManager({
    systemPrompt: "STABLE SYSTEM PROMPT",
    maxInputTokens: null,
    reserveOutputTokens: 4096,
    compactAtPercent: 85,
    maxProjectInstructionBytes: MAX_INSTRUCTION_BYTES,
    provider,
    model: "test-model",
    userInstructionsPath: fixture.userAgents,
    userMemoryPath: fixture.userMemory,
    instructions,
    instructionUrlContent: urlContent,
    instructionHomeDir: fixture.home,
    onInstructionWarning: (message) => warnings.push(message),
  });
  manager.noteDiscoveredInstructions(
    discoverInstructionPaths(
      fixture.workspace,
      join(fixture.workspace, "nested", "note.txt"),
    ),
  );
  return manager;
}

function createRuntime(
  fixture: FlowFixture,
  provider: FakeProvider,
  contextManager: ContextManager,
  events: AgentEvent[],
): AgentRuntime {
  return new AgentRuntime({
    provider,
    workspace: fixture.workspace,
    tools: [],
    codeMode: { enabled: false },
    contextManager,
    onEvent: (event) => events.push(event),
  });
}

function baselineEvents(session: InMemorySession): any[] {
  return (session.events as any[]).filter(
    (event) => event.type === "instruction_baseline",
  );
}

function updateEvents(events: AgentEvent[]): AgentEvent[] {
  return events.filter((event) => event.type === "instructions_updated");
}

test("configured instruction sources flow from config and URL fetch into the first model request in order", async () => {
  await withInstructionServer(async (baseUrl) => {
    const fixture = createFixture(baseUrl);
    try {
      const warnings: string[] = [];
      const config = loadFixtureConfig(fixture, warnings);
      assert.deepEqual(config.instructions, [
        "~/team-rules.md",
        "docs/guidelines/*.md",
        "docs/team.md",
        "*.md",
        fixture.url,
      ]);
      const urlContent = await fetchFixtureUrls(
        fixture,
        config.instructions,
        warnings,
      );
      assert.deepEqual(
        [...urlContent.entries()],
        [[fixture.url, REMOTE_CONTENT]],
      );
      assert.deepEqual(warnings, []);

      const requests: ModelRequest[] = [];
      const events: AgentEvent[] = [];
      const provider = new FakeProvider([], {
        respond: (request) => {
          requests.push(request);
          return { text: "done" };
        },
      });
      const contextManager = createContextManager(
        fixture,
        config.instructions,
        provider,
        urlContent,
        warnings,
      );
      const runtime = createRuntime(fixture, provider, contextManager, events);
      const session = new InMemorySession("s-flow-first", fixture.workspace);

      assert.equal(
        await runtime.runAgentTurn(
          "first question",
          session,
          new AbortController().signal,
        ),
        "done",
      );
      assert.equal(requests.length, 1);

      const expectedTexts = expectedInstructionTexts(fixture, AGENTS_V1);
      assert.deepEqual(instructionMessages(requests[0]), expectedTexts);

      const instructionIndexes = expectedTexts.map((text) =>
        requests[0].messages.findIndex(
          (message) =>
            message.role === "system" && messageText(message) === text,
        ),
      );
      assert.deepEqual(
        instructionIndexes,
        expectedTexts.map((_, index) => index + 1),
      );
      const firstUserIndex = requests[0].messages.findIndex(
        (message) => message.role === "user",
      );
      assert.ok(firstUserIndex > instructionIndexes.at(-1)!);

      assert.equal(
        instructionMessages(requests[0]).filter((text) =>
          text.startsWith(`Instructions from: ${fixture.workspaceAgents}\n`),
        ).length,
        1,
        "AGENTS.md matched by both the built-in name and the configured glob loads once",
      );
      assert.ok(MEMORY_CONTENT.length > MAX_INSTRUCTION_BYTES);
      assert.ok(
        instructionMessages(requests[0]).includes(
          `Instructions from: ${fixture.workspaceMemory}\n${MEMORY_CONTENT}`,
        ),
        "MEMORY.md is injected whole despite the byte cap",
      );

      const baselines = baselineEvents(session);
      assert.equal(baselines.length, 1);
      assert.deepEqual(baselines[0].baseline, expectedTexts);
      assert.deepEqual(
        Object.entries(baselines[0].baselineSources),
        expectedSources(fixture, AGENTS_V1),
      );
      assert.deepEqual(baselines[0].updates, []);
      assert.deepEqual(updateEvents(events), []);
      assert.deepEqual(warnings, []);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});

test("mid-session edit, deletion, and addition produce explicit updates, frozen events, and instructions_updated payloads", async () => {
  await withInstructionServer(async (baseUrl) => {
    const fixture = createFixture(baseUrl);
    try {
      const warnings: string[] = [];
      const config = loadFixtureConfig(fixture, warnings);
      const urlContent = await fetchFixtureUrls(
        fixture,
        config.instructions,
        warnings,
      );
      const requests: ModelRequest[] = [];
      const events: AgentEvent[] = [];
      const provider = new FakeProvider([], {
        respond: (request) => {
          requests.push(request);
          return { text: "done" };
        },
      });
      const contextManager = createContextManager(
        fixture,
        config.instructions,
        provider,
        urlContent,
        warnings,
      );
      const runtime = createRuntime(fixture, provider, contextManager, events);
      const session = new InMemorySession("s-flow-updates", fixture.workspace);
      const signal = new AbortController().signal;
      const baselineTexts = expectedInstructionTexts(fixture, AGENTS_V1);

      await runtime.runAgentTurn("first question", session, signal);
      assert.deepEqual(instructionMessages(requests[0]), baselineTexts);
      assert.deepEqual(updateEvents(events), []);

      const diffUpdate = [
        `The instructions from ${fixture.workspaceAgents} changed. Here's the diff:`,
        "```diff",
        "@@ -9,7 +9,7 @@",
        " rule 9",
        " rule 10",
        " rule 11",
        "-rule 12",
        "+rule 12 updated",
        " rule 13",
        " rule 14",
        " rule 15",
        "```",
      ].join("\n");

      writeFileSync(fixture.workspaceAgents, AGENTS_V2);
      await runtime.runAgentTurn("second question", session, signal);

      assert.deepEqual(instructionMessages(requests[1]), [
        ...baselineTexts,
        diffUpdate,
      ]);
      assert.ok(
        !instructionMessages(requests[1]).includes(
          `Instructions from: ${fixture.workspaceAgents}\n${AGENTS_V2}`,
        ),
        "the changed file is not re-sent in full",
      );
      const diffIndex = requests[1].messages.findIndex(
        (message) =>
          message.role === "system" && messageText(message) === diffUpdate,
      );
      const secondUserIndex = requests[1].messages.findIndex(
        (message) =>
          message.role === "user" &&
          messageText(message).includes("second question"),
      );
      assert.ok(diffIndex > 0 && diffIndex < secondUserIndex);
      assert.deepEqual(updateEvents(events), [
        {
          type: "instructions_updated",
          added: [],
          changed: [fixture.workspaceAgents],
          removed: [],
        },
      ]);
      let baselines = baselineEvents(session);
      assert.equal(baselines.length, 2);
      assert.equal(
        baselines[0].baselineSources[fixture.workspaceAgents],
        AGENTS_V1,
      );
      assert.equal(baselines[1].updates.length, 1);
      assert.equal(
        baselines[1].updates[0].sources[fixture.workspaceAgents],
        AGENTS_V2,
      );
      assert.equal(baselines[1].updates[0].text, diffUpdate);

      const removalUpdate = `The instructions from ${fixture.workspaceAgents} no longer apply.`;
      rmSync(fixture.workspaceAgents);
      await runtime.runAgentTurn("third question", session, signal);

      assert.deepEqual(instructionMessages(requests[2]), [
        ...baselineTexts,
        diffUpdate,
        removalUpdate,
      ]);
      assert.deepEqual(updateEvents(events), [
        {
          type: "instructions_updated",
          added: [],
          changed: [fixture.workspaceAgents],
          removed: [],
        },
        {
          type: "instructions_updated",
          added: [],
          changed: [],
          removed: [fixture.workspaceAgents],
        },
      ]);
      baselines = baselineEvents(session);
      assert.equal(baselines.length, 3);
      assert.deepEqual(
        Object.entries(baselines[2].updates.at(-1).sources),
        expectedSources(fixture, AGENTS_V2).filter(
          ([key]) => key !== fixture.workspaceAgents,
        ),
      );
      assert.equal(baselines[2].updates.at(-1).text, removalUpdate);

      const addedUpdate = `Instructions from: ${fixture.guidelineC}\n${GUIDELINE_C_CONTENT}`;
      writeFileSync(fixture.guidelineC, GUIDELINE_C_CONTENT);
      await runtime.runAgentTurn("fourth question", session, signal);

      assert.deepEqual(instructionMessages(requests[3]), [
        ...baselineTexts,
        diffUpdate,
        removalUpdate,
        addedUpdate,
      ]);
      assert.deepEqual(updateEvents(events), [
        {
          type: "instructions_updated",
          added: [],
          changed: [fixture.workspaceAgents],
          removed: [],
        },
        {
          type: "instructions_updated",
          added: [],
          changed: [],
          removed: [fixture.workspaceAgents],
        },
        {
          type: "instructions_updated",
          added: [fixture.guidelineC],
          changed: [],
          removed: [],
        },
      ]);
      baselines = baselineEvents(session);
      assert.equal(baselines.length, 4);
      assert.equal(baselines[3].updates.at(-1).text, addedUpdate);
      assert.deepEqual(warnings, []);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});

test("an unreachable configured URL warns once and the turn completes with the other instructions", async () => {
  await withInstructionServer(async (baseUrl) => {
    const fixture = createFixture(baseUrl, "/unreachable.md");
    try {
      const warnings: string[] = [];
      const config = loadFixtureConfig(fixture, warnings);
      const urlContent = await fetchFixtureUrls(
        fixture,
        config.instructions,
        warnings,
      );
      assert.deepEqual([...urlContent.entries()], []);
      assert.deepEqual(warnings, [
        `instruction URL failed: ${fixture.url} (HTTP 503)`,
      ]);

      const requests: ModelRequest[] = [];
      const events: AgentEvent[] = [];
      const provider = new FakeProvider([], {
        respond: (request) => {
          requests.push(request);
          return { text: "done" };
        },
      });
      const contextManager = createContextManager(
        fixture,
        config.instructions,
        provider,
        urlContent,
        warnings,
      );
      const runtime = createRuntime(fixture, provider, contextManager, events);
      const session = new InMemorySession(
        "s-flow-unreachable",
        fixture.workspace,
      );

      assert.equal(
        await runtime.runAgentTurn(
          "first question",
          session,
          new AbortController().signal,
        ),
        "done",
      );
      assert.equal(requests.length, 1);
      assert.deepEqual(
        instructionMessages(requests[0]),
        expectedInstructionTexts(fixture, AGENTS_V1).slice(0, -1),
      );
      assert.ok(
        !systemTexts(requests[0]).some((text) =>
          text.startsWith(`Instructions from: ${fixture.url}`),
        ),
      );
      assert.deepEqual(warnings, [
        `instruction URL failed: ${fixture.url} (HTTP 503)`,
      ]);
      assert.deepEqual(updateEvents(events), []);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});

test("compaction after an edit folds a keyed baseline and drops the frozen update text", async () => {
  await withInstructionServer(async (baseUrl) => {
    const fixture = createFixture(baseUrl);
    try {
      const warnings: string[] = [];
      const config = loadFixtureConfig(fixture, warnings);
      const urlContent = await fetchFixtureUrls(
        fixture,
        config.instructions,
        warnings,
      );
      const summaryText = SUMMARY_HEADINGS.map(
        (heading, index) =>
          `${heading}\n- ${index === 0 ? "SUMMARY" : "value"}`,
      ).join("\n\n");
      const requests: ModelRequest[] = [];
      const events: AgentEvent[] = [];
      const provider = new FakeProvider(
        [
          { text: "done" },
          { text: "done" },
          { text: summaryText },
          { text: "done" },
        ],
        {
          respond: (request) => {
            requests.push(request);
            return undefined;
          },
        },
      );
      const contextManager = createContextManager(
        fixture,
        config.instructions,
        provider,
        urlContent,
        warnings,
      );
      const runtime = createRuntime(fixture, provider, contextManager, events);
      const session = new InMemorySession("s-flow-compact", fixture.workspace);
      const signal = new AbortController().signal;

      await runtime.runAgentTurn("first question", session, signal);
      writeFileSync(fixture.workspaceAgents, AGENTS_V2);
      await runtime.runAgentTurn("second question", session, signal);
      assert.equal(baselineEvents(session).length, 2);

      await runtime.compactSession(session);
      let baselines = baselineEvents(session);
      assert.equal(baselines.length, 3);
      const expectedV2 = expectedInstructionTexts(fixture, AGENTS_V2);
      assert.deepEqual(baselines[2].baseline, expectedV2);
      assert.deepEqual(
        Object.entries(baselines[2].baselineSources),
        expectedSources(fixture, AGENTS_V2),
      );
      assert.deepEqual(baselines[2].updates, []);
      assert.ok(baselines[2].baselineSeq > baselines[1].baselineSeq);

      await runtime.runAgentTurn("third question", session, signal);
      const finalRequest = requests.at(-1)!;
      assert.deepEqual(instructionMessages(finalRequest), expectedV2);
      const finalSystem = systemTexts(finalRequest).join("\n");
      assert.ok(!finalSystem.includes("The instructions from"));
      assert.ok(!finalSystem.includes("The instructions changed:"));
      assert.ok(!finalSystem.includes(AGENTS_V1));
      assert.equal(finalSystem.split(AGENTS_V2).length - 1, 1);
      assert.deepEqual(updateEvents(events), [
        {
          type: "instructions_updated",
          added: [],
          changed: [fixture.workspaceAgents],
          removed: [],
        },
      ]);
      assert.deepEqual(warnings, []);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});
