// Contract: the runtime freezes instruction text in a session event, records
// later changes, and folds the current text into a new baseline at compaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { ContextManager } from "../../dist/context/manager.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import {
  initialBaseline,
  recordInstructionChange,
} from "../../dist/context/instruction-baseline.js";
import type { Message, ModelRequest } from "../../dist/types.js";

const VALID_SUMMARY = SUMMARY_HEADINGS.map((h) => `${h}\n- value`).join("\n\n");

class Session {
  messages: Message[] = [];
  events: any[] = [];
  appendMessage(message: Message): void {
    this.messages.push(message);
  }
  appendEvent(partial: any): any {
    const event = { timestamp: new Date().toISOString(), ...partial };
    this.events.push(event);
    return event;
  }
}

class Provider {
  requests: ModelRequest[] = [];
  private responses: string[];
  constructor(responses: string[] = []) {
    this.responses = responses;
  }
  get id(): string {
    return "test";
  }
  async generate(request: ModelRequest): Promise<any> {
    this.requests.push(request);
    return {
      message: {
        role: "assistant",
        content: [{ type: "text", text: this.responses.shift() ?? "done" }],
      },
      toolCalls: [],
      finishReason: "stop",
    };
  }
}

function runtime(
  dir: string,
  provider: Provider,
  contextManager: ContextManager,
) {
  return new AgentRuntime({
    provider: provider as any,
    workspace: dir,
    tools: [],
    contextManager,
  });
}

function manager(dir: string, provider: Provider): ContextManager {
  return new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 10,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: provider as any,
    model: "test",
    userInstructionsPath: join(dir, "missing-user-AGENTS.md"),
  });
}

function textOf(messages: Message[]): string {
  return JSON.stringify(messages);
}

test("first turn freezes instruction text into a versioned session event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-ibl-"));
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "frozen rule");
  const provider = new Provider();
  const session = new Session();
  await runtime(dir, provider, manager(dir, provider)).runAgentTurn(
    "hello",
    session as any,
    new AbortController().signal,
  );
  const baselines = session.events.filter(
    (e) => e.type === "instruction_baseline",
  );
  assert.equal(baselines.length, 1);
  assert.equal(baselines[0].schemaVersion, 1);
  assert.deepEqual(baselines[0].baseline, [
    `Instructions from: ${file}\nfrozen rule`,
  ]);
  assert.deepEqual(baselines[0].baselineSources, { [file]: "frozen rule" });
  assert.deepEqual(baselines[0].updates, []);
});

test("compaction folds current instruction text into a new baseline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-ibl-fold-"));
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "rule one");
  const provider = new Provider([VALID_SUMMARY, "done"]);
  const cm = manager(dir, provider);
  cm.setForceCompact(true);
  const session = new Session();
  session.messages.push({
    role: "user",
    content: [{ type: "text", text: "old" }],
  });
  session.messages.push({
    role: "assistant",
    content: [{ type: "text", text: "answer" }],
  });
  await runtime(dir, provider, cm).runAgentTurn(
    "continue",
    session as any,
    new AbortController().signal,
  );
  const baselines = session.events.filter(
    (e) => e.type === "instruction_baseline",
  );
  assert.equal(baselines.length, 2);
  const folded = baselines[1];
  assert.deepEqual(folded.baseline, [`Instructions from: ${file}\nrule one`]);
  assert.deepEqual(folded.baselineSources, { [file]: "rule one" });
  assert.deepEqual(folded.updates, []);
  assert.ok(folded.baselineSeq > baselines[0].baselineSeq);
  const summarizer = JSON.stringify(provider.requests[0].messages);
  assert.match(summarizer, /rule one/);
});

test("resumed session keeps frozen baseline text after the file changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-ibl-resume-"));
  writeFileSync(join(dir, "AGENTS.md"), "old rule");
  const firstProvider = new Provider();
  const firstSession = new Session();
  await runtime(dir, firstProvider, manager(dir, firstProvider)).runAgentTurn(
    "hello",
    firstSession as any,
    new AbortController().signal,
  );

  writeFileSync(join(dir, "AGENTS.md"), "new rule");
  const secondProvider = new Provider();
  const second = manager(dir, secondProvider);
  await runtime(dir, secondProvider, second).runAgentTurn(
    "again",
    firstSession as any,
    new AbortController().signal,
  );
  const built = await second.build(dir, firstSession.messages);
  const joined = textOf(built);
  assert.ok(joined.includes("old rule"));
  assert.ok(joined.includes("new rule"));
});

test("mid-session AGENTS.md edit produces a changed update before the next prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-ibl-edit-"));
  try {
    const file = join(dir, "AGENTS.md");
    const original = Array.from(
      { length: 20 },
      (_, index) => `rule ${index + 1}`,
    ).join("\n");
    const updated = original.replace("rule 10", "rule 10 updated");
    writeFileSync(file, original);
    const provider = new Provider();
    const session = new Session();
    const agent = runtime(dir, provider, manager(dir, provider));

    await agent.runAgentTurn(
      "hello",
      session as any,
      new AbortController().signal,
    );
    writeFileSync(file, updated);
    await agent.runAgentTurn(
      "again",
      session as any,
      new AbortController().signal,
    );

    const secondSystem = provider.requests[1].messages
      .filter((message) => message.role === "system")
      .map((message) => JSON.stringify(message.content))
      .join("\n");
    assert.ok(
      secondSystem.includes(
        `The instructions from ${file} changed. Here's the diff:`,
      ),
    );
    assert.ok(secondSystem.includes("-rule 10"));
    assert.ok(secondSystem.includes("+rule 10 updated"));
    const baselines = session.events.filter(
      (event) => event.type === "instruction_baseline",
    );
    assert.equal(baselines.length, 2);
    assert.ok(
      String(baselines[1].updates[0].text).startsWith(
        `The instructions from ${file} changed.`,
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deleting AGENTS.md mid-session produces the removal update", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-ibl-delete-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "temporary rule");
    const provider = new Provider();
    const session = new Session();
    const agent = runtime(dir, provider, manager(dir, provider));

    await agent.runAgentTurn(
      "hello",
      session as any,
      new AbortController().signal,
    );
    rmSync(file);
    await agent.runAgentTurn(
      "again",
      session as any,
      new AbortController().signal,
    );

    const secondSystem = JSON.stringify(provider.requests[1].messages);
    assert.ok(
      secondSystem.includes(`The instructions from ${file} no longer apply.`),
    );
    const baselines = session.events.filter(
      (event) => event.type === "instruction_baseline",
    );
    assert.equal(baselines.length, 2);
    assert.deepEqual(baselines[1].updates[0].sources, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-ENOENT read error mid-session preserves the last instructions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-ibl-read-error-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "safe rule");
    const provider = new Provider();
    const session = new Session();
    const agent = runtime(dir, provider, manager(dir, provider));

    await agent.runAgentTurn(
      "hello",
      session as any,
      new AbortController().signal,
    );
    rmSync(file);
    mkdirSync(file);
    await agent.runAgentTurn(
      "again",
      session as any,
      new AbortController().signal,
    );

    const secondSystem = JSON.stringify(provider.requests[1].messages);
    assert.ok(secondSystem.includes(`Instructions from: ${file}\\nsafe rule`));
    assert.ok(!secondSystem.includes("no longer apply"));
    const baselines = session.events.filter(
      (event) => event.type === "instruction_baseline",
    );
    assert.equal(baselines.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an old schemaVersion 1 instruction_baseline log resumes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-ibl-legacy-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "legacy baseline rule");
    const provider = new Provider();
    const session = new Session();
    session.appendEvent({
      type: "instruction_baseline",
      schemaVersion: 1,
      baselineSeq: 1,
      baseline: ["legacy baseline rule"],
      updates: [
        { seq: 2, hash: "legacy-hash", values: ["legacy update rule"] },
      ],
    });
    const agent = runtime(dir, provider, manager(dir, provider));

    await agent.runAgentTurn(
      "continue",
      session as any,
      new AbortController().signal,
    );

    const request = textOf(provider.requests[0].messages);
    assert.ok(request.includes("legacy baseline rule"));
    assert.ok(request.includes("legacy update rule"));
    assert.ok(
      !request.includes(`Instructions from: ${file}\\nlegacy baseline rule`),
      "an unchanged legacy source is not re-announced as an update",
    );
    const baselines = session.events.filter(
      (event) => event.type === "instruction_baseline",
    );
    assert.equal(baselines.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recorded instruction updates do not inherit session entry metadata", () => {
  const stored = {
    ...initialBaseline(["rule one"], 2, { "AGENTS.md": "rule one" }),
    id: "stored-event-id",
    parentId: "stored-parent",
    seq: 2,
    timestamp: "2026-01-01T00:00:00.000Z",
    sessionId: "session-id",
    type: "instruction_baseline",
  };
  const next = recordInstructionChange(stored, ["rule two"], 5, {
    sources: { "AGENTS.md": "rule two" },
  });
  assert.equal("id" in next, false);
  assert.equal("parentId" in next, false);
  assert.equal("seq" in next, false);
  assert.equal(next.baselineSeq, 2);
  assert.equal(next.updates.length, 1);
  assert.equal(next.updates[0].seq, 5);
});
