// Contract: the runtime turns instruction file changes into explicit
// diff/replacement/removal updates frozen in session events, emits
// instruction notifications, and forwards configured instructions into its
// default context manager.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { ContextManager } from "../../dist/context/manager.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { ModelRequest } from "../../dist/types.js";

const VALID_SUMMARY = SUMMARY_HEADINGS.map((h) => `${h}\n- value`).join("\n\n");

function systemText(request: ModelRequest): string {
  return request.messages
    .filter((message) => message.role === "system")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : (message.content ?? [])
            .map((part) => ("text" in part ? part.text : ""))
            .join(""),
    )
    .join("\n");
}

function updateEvents(events: any[]): any[] {
  return events.filter((event) => event.type === "instructions_updated");
}

function baselineEvents(events: any[]): any[] {
  return events.filter((event) => event.type === "instruction_baseline");
}

test("default context manager receives configured instructions and prefetched URL content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-default-"));
  try {
    const extra = join(dir, "extra.md");
    writeFileSync(extra, "extra team rule");
    const url = "https://example.com/team.md";
    const requests: ModelRequest[] = [];
    const events: any[] = [];
    const provider = new FakeProvider([], {
      respond: (request) => {
        requests.push(request);
        return { text: "done" };
      },
    });
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      instructions: ["extra.md", url],
      instructionUrlContent: new Map([[url, "remote team rule"]]),
      onEvent: (event) => events.push(event),
    });
    const session = new InMemorySession("s-default", dir);

    await runtime.runAgentTurn("hello", session, new AbortController().signal);

    const instructions = systemText(requests[0]);
    assert.match(
      instructions,
      new RegExp(
        `Instructions from: ${extra.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\nextra team rule`,
      ),
    );
    assert.match(
      instructions,
      /Instructions from: https:\/\/example\.com\/team\.md\nremote team rule/,
    );
    const baselines = baselineEvents(session.events);
    assert.equal(baselines.length, 1);
    assert.deepEqual(baselines[0].baselineSources, {
      [extra]: "extra team rule",
      [url]: "remote team rule",
    });
    assert.deepEqual(updateEvents(events), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function numberedRules(version?: string): string {
  return Array.from({ length: 24 }, (_, index) => {
    const line = index + 1;
    if (version !== undefined && line === 12) return `line ${line} ${version}`;
    return `line ${line}`;
  }).join("\n");
}

function recordingProvider(requests: ModelRequest[]): FakeProvider {
  return new FakeProvider([], {
    respond: (request) => {
      requests.push(request);
      return { text: "done" };
    },
  });
}

function contextManager(
  dir: string,
  provider: FakeProvider,
  overrides: Record<string, unknown> = {},
): ContextManager {
  return new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 100,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider,
    model: "test",
    userInstructionsPath: join(dir, "missing-user-AGENTS.md"),
    userMemoryPath: join(dir, "missing-user-MEMORY.md"),
    ...overrides,
  });
}

test("editing AGENTS.md between turns sends an explicit diff update and emits changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-edit-"));
  try {
    const file = join(dir, "AGENTS.md");
    const original = numberedRules();
    const updated = numberedRules("updated");
    writeFileSync(file, original);
    const requests: ModelRequest[] = [];
    const events: any[] = [];
    const provider = new FakeProvider([], {
      respond: (request) => {
        requests.push(request);
        return { text: "done" };
      },
    });
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, provider),
      onEvent: (event) => events.push(event),
    });
    const session = new InMemorySession("s-edit", dir);

    await runtime.runAgentTurn("first", session, new AbortController().signal);
    assert.ok(
      systemText(requests[0]).includes(
        `Instructions from: ${file}\n${original}`,
      ),
    );

    writeFileSync(file, updated);
    await runtime.runAgentTurn("second", session, new AbortController().signal);

    const next = systemText(requests[1]);
    assert.ok(
      next.includes(`The instructions from ${file} changed. Here's the diff:`),
    );
    assert.ok(next.includes("-line 12"));
    assert.ok(next.includes("+line 12 updated"));
    assert.ok(
      !next.includes(`Instructions from: ${file}\n${updated}`),
      "the changed file is not re-sent in full",
    );
    assert.equal(
      next.split(`Instructions from: ${file}`).length - 1,
      1,
      "only the frozen baseline keeps the original source label",
    );
    assert.deepEqual(updateEvents(events), [
      {
        type: "instructions_updated",
        added: [],
        changed: [file],
        removed: [],
      },
    ]);
    const baselines = baselineEvents(session.events);
    assert.equal(baselines.length, 2);
    assert.equal(baselines[1].updates.length, 1);
    assert.deepEqual(baselines[1].updates[0].sources, { [file]: updated });
    assert.ok(
      String(baselines[1].updates[0].text).startsWith(
        `The instructions from ${file} changed. Here's the diff:`,
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("adding a new configured file announces its full text and emits added", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-add-"));
  try {
    const agents = join(dir, "AGENTS.md");
    const extra = join(dir, "extra.md");
    writeFileSync(agents, "base rule");
    const requests: ModelRequest[] = [];
    const events: any[] = [];
    const provider = new FakeProvider([], {
      respond: (request) => {
        requests.push(request);
        return { text: "done" };
      },
    });
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, provider, {
        instructions: ["extra.md"],
        onInstructionWarning: () => {},
      }),
      onEvent: (event) => events.push(event),
    });
    const session = new InMemorySession("s-add", dir);

    await runtime.runAgentTurn("first", session, new AbortController().signal);
    assert.ok(!systemText(requests[0]).includes("extra guidance"));

    writeFileSync(extra, "extra guidance\nsecond line");
    await runtime.runAgentTurn("second", session, new AbortController().signal);

    const next = systemText(requests[1]);
    assert.ok(
      next.includes(`Instructions from: ${extra}\nextra guidance\nsecond line`),
    );
    assert.deepEqual(updateEvents(events), [
      {
        type: "instructions_updated",
        added: [extra],
        changed: [],
        removed: [],
      },
    ]);
    const baselines = baselineEvents(session.events);
    assert.equal(baselines.length, 2);
    assert.deepEqual(baselines[1].updates[0].sources, {
      [agents]: "base rule",
      [extra]: "extra guidance\nsecond line",
    });
    assert.equal(
      baselines[1].updates[0].text,
      `Instructions from: ${extra}\nextra guidance\nsecond line`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting AGENTS.md announces the removal and emits removed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-remove-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "temporary rule");
    const requests: ModelRequest[] = [];
    const events: any[] = [];
    const provider = new FakeProvider([], {
      respond: (request) => {
        requests.push(request);
        return { text: "done" };
      },
    });
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, provider),
      onEvent: (event) => events.push(event),
    });
    const session = new InMemorySession("s-remove", dir);

    await runtime.runAgentTurn("first", session, new AbortController().signal);

    rmSync(file);
    await runtime.runAgentTurn("second", session, new AbortController().signal);

    const next = systemText(requests[1]);
    assert.ok(
      next.includes(`Instructions from: ${file}\ntemporary rule`),
      "the frozen baseline still renders the original instructions",
    );
    assert.ok(next.includes(`The instructions from ${file} no longer apply.`));
    assert.deepEqual(updateEvents(events), [
      {
        type: "instructions_updated",
        added: [],
        changed: [],
        removed: [file],
      },
    ]);
    const baselines = baselineEvents(session.events);
    assert.equal(baselines.length, 2);
    assert.deepEqual(baselines[1].updates[0].sources, {});
    assert.equal(
      baselines[1].updates[0].text,
      `The instructions from ${file} no longer apply.`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a read error preserves the last known instructions without a removal update", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-read-error-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "safe rule");
    const requests: ModelRequest[] = [];
    const events: any[] = [];
    const provider = new FakeProvider([], {
      respond: (request) => {
        requests.push(request);
        return { text: "done" };
      },
    });
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, provider),
      onEvent: (event) => events.push(event),
    });
    const session = new InMemorySession("s-read-error", dir);

    await runtime.runAgentTurn("first", session, new AbortController().signal);

    rmSync(file);
    mkdirSync(file);
    assert.equal(
      await runtime.runAgentTurn(
        "second",
        session,
        new AbortController().signal,
      ),
      "done",
    );

    const next = systemText(requests[1]);
    assert.ok(next.includes(`Instructions from: ${file}\nsafe rule`));
    assert.ok(!next.includes("no longer apply"));
    assert.deepEqual(updateEvents(events), []);
    assert.equal(baselineEvents(session.events).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resuming a keyed session preserves stored instructions when the file is unreadable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-resume-error-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "safe rule");
    const requests: ModelRequest[] = [];
    const provider = recordingProvider(requests);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, provider),
    });
    const session = new InMemorySession("s-resume-error", dir);
    await runtime.runAgentTurn("first", session, new AbortController().signal);

    rmSync(file);
    mkdirSync(file);
    const resumedRequests: ModelRequest[] = [];
    const resumedProvider = recordingProvider(resumedRequests);
    const resumedEvents: any[] = [];
    const resumed = new AgentRuntime({
      provider: resumedProvider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, resumedProvider),
      onEvent: (event) => resumedEvents.push(event),
    });
    assert.equal(
      await resumed.runAgentTurn(
        "again",
        session,
        new AbortController().signal,
      ),
      "done",
    );

    const next = systemText(resumedRequests[0]);
    assert.ok(next.includes(`Instructions from: ${file}\nsafe rule`));
    assert.ok(!next.includes("no longer apply"));
    assert.deepEqual(updateEvents(resumedEvents), []);
    assert.equal(baselineEvents(session.events).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resuming a keyed session after a file change renders the frozen baseline and a new diff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-resume-"));
  try {
    const file = join(dir, "AGENTS.md");
    const original = numberedRules();
    const updated = numberedRules("updated");
    writeFileSync(file, original);
    const requests: ModelRequest[] = [];
    const provider = recordingProvider(requests);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, provider),
    });
    const session = new InMemorySession("s-resume", dir);
    await runtime.runAgentTurn("first", session, new AbortController().signal);

    writeFileSync(file, updated);
    const resumedRequests: ModelRequest[] = [];
    const resumedProvider = recordingProvider(resumedRequests);
    const resumedManager = contextManager(dir, resumedProvider);
    const resumedEvents: any[] = [];
    const resumed = new AgentRuntime({
      provider: resumedProvider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: resumedManager,
      onEvent: (event) => resumedEvents.push(event),
    });
    resumed.restoreSessionState(session);
    assert.deepEqual(resumedManager.getInstructionState()?.baselineSources, {
      [file]: original,
    });

    await resumed.runAgentTurn("again", session, new AbortController().signal);

    const next = systemText(resumedRequests[0]);
    assert.ok(next.includes(`Instructions from: ${file}\n${original}`));
    assert.ok(
      next.includes(`The instructions from ${file} changed. Here's the diff:`),
    );
    assert.ok(next.includes("+line 12 updated"));
    assert.deepEqual(updateEvents(resumedEvents), [
      {
        type: "instructions_updated",
        added: [],
        changed: [file],
        removed: [],
      },
    ]);
    const baselines = baselineEvents(session.events);
    assert.equal(baselines.length, 2);
    assert.equal(
      baselines[1].updates.length,
      1,
      "one update is appended for the changed file",
    );
    assert.equal(
      baselines[1].updates[0].text,
      `The instructions from ${file} changed. Here's the diff:\n\`\`\`diff\n@@ -9,7 +9,7 @@\n line 9\n line 10\n line 11\n-line 12\n+line 12 updated\n line 13\n line 14\n line 15\n\`\`\``,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resuming a legacy schemaVersion 1 baseline renders its raw text without a duplicate update", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-legacy-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "legacy baseline rule");
    const session = new InMemorySession("s-legacy", dir);
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "before" }],
    });
    session.appendEvent({
      type: "instruction_baseline",
      schemaVersion: 1,
      baselineSeq: 1,
      baseline: ["legacy baseline rule"],
      updates: [
        { seq: 2, hash: "legacy-hash", values: ["legacy update rule"] },
      ],
    });
    const requests: ModelRequest[] = [];
    const events: any[] = [];
    const provider = recordingProvider(requests);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, provider),
      onEvent: (event) => events.push(event),
    });

    await runtime.runAgentTurn(
      "continue",
      session,
      new AbortController().signal,
    );

    const request = systemText(requests[0]);
    assert.ok(request.includes("legacy baseline rule"));
    assert.ok(request.includes("legacy update rule"));
    assert.ok(
      !request.includes(`Instructions from: ${file}\nlegacy baseline rule`),
      "an unchanged legacy source is not re-announced as an update",
    );
    assert.equal(baselineEvents(session.events).length, 1);
    assert.deepEqual(updateEvents(events), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fork inherits instruction baseline and updates while tree rewind drops later updates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-tree-"));
  try {
    const file = join(dir, "AGENTS.md");
    const original = numberedRules();
    const second = numberedRules("second");
    const third = numberedRules("third");
    writeFileSync(file, original);
    const requests: ModelRequest[] = [];
    const provider = recordingProvider(requests);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, provider),
    });
    const session = new InMemorySession("s-tree", dir);
    await runtime.runAgentTurn("first", session, new AbortController().signal);
    writeFileSync(file, second);
    await runtime.runAgentTurn("second", session, new AbortController().signal);

    const baselines = baselineEvents(session.events);
    assert.equal(baselines.length, 2);
    const updateText = String(baselines[1].updates[0].text);
    assert.ok(updateText.includes("+line 12 second"));
    const baselineEntry = session
      .getEntries()
      .find((entry) => entry.type === "instruction_baseline");
    assert.ok(baselineEntry);

    const fork = session.clone();
    const forkRequests: ModelRequest[] = [];
    const forkProvider = recordingProvider(forkRequests);
    const forkRuntime = new AgentRuntime({
      provider: forkProvider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, forkProvider),
    });
    await forkRuntime.runAgentTurn(
      "on fork",
      fork,
      new AbortController().signal,
    );
    const forkSystem = systemText(forkRequests[0]);
    assert.ok(forkSystem.includes(`Instructions from: ${file}\n${original}`));
    assert.ok(forkSystem.includes(updateText));
    assert.equal(
      baselineEvents(fork.events).length,
      2,
      "the fork copies the baseline and its updates",
    );

    session.setLeafId(String(baselineEntry.id));
    runtime.restoreSessionState(session);
    assert.equal(
      baselineEvents(session.events).length,
      1,
      "rewinding before the update event drops it",
    );
    writeFileSync(file, third);
    await runtime.runAgentTurn(
      "after rewind",
      session,
      new AbortController().signal,
    );
    const afterRewind = systemText(requests[2]);
    assert.ok(afterRewind.includes(`Instructions from: ${file}\n${original}`));
    assert.ok(afterRewind.includes("+line 12 third"));
    assert.ok(!afterRewind.includes(updateText));
    assert.ok(!afterRewind.includes("line 12 second"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setWorkspace announces the new workspace instructions and the old removal", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "atom-instr-cd-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "atom-instr-cd-b-"));
  try {
    const fileA = join(dirA, "AGENTS.md");
    const fileB = join(dirB, "AGENTS.md");
    writeFileSync(fileA, "workspace A rule");
    writeFileSync(fileB, "workspace B rule");
    const requests: ModelRequest[] = [];
    const events: any[] = [];
    const provider = recordingProvider(requests);
    const runtime = new AgentRuntime({
      provider,
      workspace: dirA,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dirA, provider),
      onEvent: (event) => events.push(event),
    });
    const session = new InMemorySession("s-cd", dirA);
    await runtime.runAgentTurn("first", session, new AbortController().signal);

    runtime.setWorkspace(dirB);
    await runtime.runAgentTurn("second", session, new AbortController().signal);

    const next = systemText(requests[1]);
    assert.ok(next.includes(`Instructions from: ${fileB}\nworkspace B rule`));
    assert.ok(next.includes(`The instructions from ${fileA} no longer apply.`));
    assert.deepEqual(updateEvents(events), [
      {
        type: "instructions_updated",
        added: [fileB],
        changed: [],
        removed: [fileA],
      },
    ]);
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("in-turn compaction folds current instruction sources and renders content once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-compact-"));
  try {
    const file = join(dir, "AGENTS.md");
    const original = numberedRules();
    const updated = numberedRules("updated");
    writeFileSync(file, original);
    const requests: ModelRequest[] = [];
    const provider = new FakeProvider(
      [
        { text: "done" },
        { text: VALID_SUMMARY },
        { text: "done" },
        { text: "done" },
      ],
      {
        respond: (request) => {
          requests.push(request);
          return undefined;
        },
      },
    );
    const cm = contextManager(dir, provider);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: cm,
    });
    const session = new InMemorySession("s-compact", dir);
    await runtime.runAgentTurn("first", session, new AbortController().signal);

    writeFileSync(file, updated);
    cm.setForceCompact(true);
    await runtime.runAgentTurn("second", session, new AbortController().signal);

    const folded = baselineEvents(session.events).at(-1);
    assert.deepEqual(folded.baseline, [
      `Instructions from: ${file}\n${updated}`,
    ]);
    assert.deepEqual(folded.baselineSources, { [file]: updated });
    assert.deepEqual(folded.updates, []);

    await runtime.runAgentTurn("third", session, new AbortController().signal);
    const next = systemText(requests.at(-1)!);
    assert.equal(next.split("Instructions from: ").length - 1, 1);
    assert.equal(next.split(updated).length - 1, 1);
    assert.ok(!next.includes("The instructions from"));
    assert.ok(!next.includes("The instructions changed:"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manual compaction folds current instruction sources into the baseline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-compact-manual-"));
  try {
    const file = join(dir, "AGENTS.md");
    const original = numberedRules();
    const updated = numberedRules("updated");
    writeFileSync(file, original);
    const provider = new FakeProvider([
      { text: "done" },
      { text: VALID_SUMMARY },
    ]);
    const cm = contextManager(dir, provider);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: cm,
    });
    const session = new InMemorySession("s-compact-manual", dir);
    await runtime.runAgentTurn("first", session, new AbortController().signal);

    writeFileSync(file, updated);
    await runtime.compactSession(session);

    const baselines = baselineEvents(session.events);
    assert.equal(baselines.length, 2);
    assert.deepEqual(baselines[1].baseline, [
      `Instructions from: ${file}\n${updated}`,
    ]);
    assert.deepEqual(baselines[1].baselineSources, { [file]: updated });
    assert.deepEqual(baselines[1].updates, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a legacy baseline whose text contains the new content still records an update", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-legacy-superstring-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "one");
    const session = new InMemorySession("s-legacy-superstring", dir);
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "before" }],
    });
    session.appendEvent({
      type: "instruction_baseline",
      schemaVersion: 1,
      baselineSeq: 1,
      baseline: ["rule one two"],
      updates: [],
    });
    const requests: ModelRequest[] = [];
    const events: any[] = [];
    const provider = recordingProvider(requests);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, provider),
      onEvent: (event) => events.push(event),
    });

    await runtime.runAgentTurn(
      "continue",
      session,
      new AbortController().signal,
    );

    assert.deepEqual(updateEvents(events), [
      {
        type: "instructions_updated",
        added: [file],
        changed: [],
        removed: [],
      },
    ]);
    const baselines = baselineEvents(session.events);
    assert.equal(baselines.length, 2);
    assert.equal(baselines[1].updates.length, 1);
    assert.equal(
      baselines[1].updates[0].text,
      `Instructions from: ${file}\none`,
    );
    const request = systemText(requests[0]);
    assert.ok(request.includes("rule one two"));
    assert.ok(request.includes(`Instructions from: ${file}\none`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a legacy labelled baseline detects shortened content instead of suppressing the update", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-legacy-labelled-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "rule one");
    const session = new InMemorySession("s-legacy-labelled", dir);
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text: "before" }],
    });
    session.appendEvent({
      type: "instruction_baseline",
      schemaVersion: 1,
      baselineSeq: 1,
      baseline: [`Instructions from: ${file}\nrule one two`],
      updates: [],
    });
    const requests: ModelRequest[] = [];
    const events: any[] = [];
    const provider = recordingProvider(requests);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, provider),
      onEvent: (event) => events.push(event),
    });

    await runtime.runAgentTurn(
      "continue",
      session,
      new AbortController().signal,
    );

    assert.deepEqual(updateEvents(events), [
      {
        type: "instructions_updated",
        added: [],
        changed: [file],
        removed: [],
      },
    ]);
    const baselines = baselineEvents(session.events);
    assert.equal(baselines.length, 2);
    assert.equal(
      baselines[1].updates[0].text,
      `The instructions changed:\nInstructions from: ${file}\nrule one`,
    );
    assert.ok(
      systemText(requests[0]).includes(
        `The instructions changed:\nInstructions from: ${file}\nrule one`,
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setWorkspace drops discovered instruction files from the old workspace and announces removal", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "atom-instr-cd-nested-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "atom-instr-cd-nested-b-"));
  try {
    const sub = join(dirA, "sub");
    mkdirSync(sub);
    const nested = join(sub, "AGENTS.md");
    writeFileSync(nested, "nested A rule");
    writeFileSync(join(sub, "file.txt"), "file");
    const fileB = join(dirB, "AGENTS.md");
    writeFileSync(fileB, "workspace B rule");
    const requests: ModelRequest[] = [];
    const events: any[] = [];
    const provider = recordingProvider(requests);
    const cm = contextManager(dirA, provider);
    const runtime = new AgentRuntime({
      provider,
      workspace: dirA,
      tools: [],
      codeMode: { enabled: false },
      contextManager: cm,
      onEvent: (event) => events.push(event),
    });
    const session = new InMemorySession("s-cd-nested", dirA);

    runtime.noteReadPath(join(sub, "file.txt"));
    await runtime.runAgentTurn("first", session, new AbortController().signal);
    assert.ok(
      systemText(requests[0]).includes(
        `Instructions from: ${nested}\nnested A rule`,
      ),
    );

    runtime.setWorkspace(dirB);
    assert.deepEqual([...cm.getInstructionSources(dirB).keys()], [fileB]);

    await runtime.runAgentTurn("second", session, new AbortController().signal);
    const next = systemText(requests[1]);
    assert.ok(next.includes(`Instructions from: ${fileB}\nworkspace B rule`));
    assert.ok(
      next.includes(`The instructions from ${nested} no longer apply.`),
    );
    assert.deepEqual(updateEvents(events), [
      {
        type: "instructions_updated",
        added: [fileB],
        changed: [],
        removed: [nested],
      },
    ]);
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("a configured-only file replaced by a directory preserves its last known instructions without removal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-instr-configured-dir-"));
  try {
    const file = join(dir, "configured.md");
    writeFileSync(file, "configured guidance");
    const requests: ModelRequest[] = [];
    const events: any[] = [];
    const provider = recordingProvider(requests);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      contextManager: contextManager(dir, provider, {
        instructions: ["configured.md"],
      }),
      onEvent: (event) => events.push(event),
    });
    const session = new InMemorySession("s-configured-dir", dir);

    await runtime.runAgentTurn("first", session, new AbortController().signal);
    assert.ok(
      systemText(requests[0]).includes(
        `Instructions from: ${file}\nconfigured guidance`,
      ),
    );

    rmSync(file);
    mkdirSync(file);
    await runtime.runAgentTurn("second", session, new AbortController().signal);

    const next = systemText(requests[1]);
    assert.ok(next.includes(`Instructions from: ${file}\nconfigured guidance`));
    assert.ok(!next.includes("no longer apply"));
    assert.deepEqual(updateEvents(events), []);
    assert.equal(baselineEvents(session.events).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
