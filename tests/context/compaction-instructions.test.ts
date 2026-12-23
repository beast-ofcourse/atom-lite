// Contract: compaction retention and folding use the full current instruction
// set, never the frozen diff text, and a deleted source disappears after a fold.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { ContextManager } from "../../dist/context/manager.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { Message, ModelRequest } from "../../dist/types.js";

const VALID_SUMMARY = SUMMARY_HEADINGS.map((h) => `${h}\n- value`).join("\n\n");

function messageText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return (message.content ?? [])
    .map((part) => ("text" in part ? part.text : ""))
    .join("");
}

function systemTexts(request: ModelRequest): string[] {
  return request.messages
    .filter((message) => message.role === "system")
    .map(messageText);
}

function contextManager(dir: string, provider: FakeProvider): ContextManager {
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
  });
}

function numberedRules(version?: string): string {
  return Array.from({ length: 24 }, (_, index) => {
    const line = index + 1;
    if (version !== undefined && line === 12) return `line ${line} ${version}`;
    return `line ${line}`;
  }).join("\n");
}

test("compaction summarizer retention contains the full current instructions after an edit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-compact-instr-retention-"));
  try {
    const file = join(dir, "AGENTS.md");
    const original = numberedRules();
    const updated = numberedRules("updated");
    writeFileSync(file, original);
    const requests: ModelRequest[] = [];
    const provider = new FakeProvider(
      [{ text: "done" }, { text: VALID_SUMMARY }, { text: "done" }],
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
    const session = new InMemorySession("s-compact-instructions", dir);

    await runtime.runAgentTurn(
      "first question",
      session,
      new AbortController().signal,
    );
    writeFileSync(file, updated);
    cm.setForceCompact(true);
    await runtime.runAgentTurn(
      "second question",
      session,
      new AbortController().signal,
    );

    const summarizer = requests.find((request) =>
      systemTexts(request).some((text) =>
        text.startsWith("Retain this state verbatim in the summary:"),
      ),
    );
    assert.ok(summarizer, "compaction summarizer request was made");
    const retention = systemTexts(summarizer).find((text) =>
      text.startsWith("Retain this state verbatim in the summary:"),
    );
    assert.ok(
      retention?.includes(
        `Project instructions:\nInstructions from: ${file}\n${updated}`,
      ),
    );
    assert.ok(!retention?.includes("```diff"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compaction after a deletion does not re-send the deleted instruction text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-compact-instr-deleted-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "deleted rule");
    const requests: ModelRequest[] = [];
    const provider = new FakeProvider(
      [
        { text: "done" },
        { text: "done" },
        { text: VALID_SUMMARY },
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
    const session = new InMemorySession("s-compact-deleted", dir);

    await runtime.runAgentTurn(
      "first question",
      session,
      new AbortController().signal,
    );
    rmSync(file);
    await runtime.runAgentTurn(
      "second question",
      session,
      new AbortController().signal,
    );
    assert.ok(
      systemTexts(requests[1]).some((text) =>
        text.includes(`The instructions from ${file} no longer apply.`),
      ),
    );

    await runtime.compactSession(session);
    const baselines = session.events.filter(
      (event: any) => event.type === "instruction_baseline",
    );
    assert.deepEqual(baselines.at(-1).baseline, []);
    assert.deepEqual(baselines.at(-1).baselineSources, {});
    assert.deepEqual(baselines.at(-1).updates, []);

    await runtime.runAgentTurn(
      "third question",
      session,
      new AbortController().signal,
    );
    const afterCompaction = systemTexts(requests.at(-1)!).join("\n");
    assert.ok(!afterCompaction.includes("deleted rule"));
    assert.ok(!afterCompaction.includes("no longer apply"));
    assert.ok(!afterCompaction.includes("The instructions from"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
