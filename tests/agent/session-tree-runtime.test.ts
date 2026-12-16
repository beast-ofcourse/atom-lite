// Ticket 04: runtime-derived state follows the active session-tree branch.
// Pins compaction checkpoints/coverage, branch-summary context markers,
// goal/todos/instruction baseline, and provider selection to the active
// root-to-leaf path through the public runtime/session seams.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentRuntime,
  sessionContextMessages,
  sessionSelectionForSession,
} from "../../dist/agent/loop.js";
import { ContextManager } from "../../dist/context/manager.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { GoalStore } from "../../dist/runtime/goal.js";
import { DEFAULT_VARIANT_ID } from "../../dist/providers/model-catalog.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { Message, ModelRequest } from "../../dist/types.js";

class RecordingProvider implements ProviderAdapter {
  readonly id = "recording";
  requests: ModelRequest[] = [];
  private index = 0;
  private responses: any[];
  constructor(responses: any[]) {
    this.responses = responses;
  }
  async generate(request: ModelRequest): Promise<any> {
    this.requests.push(request);
    const response = this.responses[this.index++] ?? { text: "done" };
    const toolCalls = response.toolCalls ?? [];
    return {
      message: {
        role: "assistant",
        content: response.text
          ? [{ type: "text", text: response.text }]
          : undefined,
        toolCalls: toolCalls.length ? toolCalls : undefined,
      },
      toolCalls,
      finishReason: toolCalls.length ? "tool_calls" : "stop",
      usage: response.usage,
    };
  }
}

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}
function assistant(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] };
}
function texts(messages: readonly Message[]): string[] {
  return messages.map((m: any) =>
    typeof m.content === "string"
      ? m.content
      : (m.content?.[0]?.text ?? m.role),
  );
}
function entryByText(session: any, text: string): any {
  const entry = session
    .getEntries()
    .find((e: any) => e.message?.content?.[0]?.text === text);
  assert.ok(entry, `entry with text ${JSON.stringify(text)} exists`);
  return entry;
}
function requestText(request: ModelRequest): string {
  return request.messages
    .map((m: any) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    )
    .join("\n");
}
function makeContextManager(dir: string, provider: ProviderAdapter) {
  return new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 4096,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider,
    model: "test-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
    userMemoryPath: join(dir, "missing-MEMORY.md"),
  });
}
function goalJSON(statement: string): any {
  const store = new GoalStore();
  store.set(statement);
  return store.toJSON();
}

test("branch summary marker reaches model context on the new branch only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-tree-ctx-"));
  try {
    const session = new InMemorySession("ctx1", dir);
    session.appendMessage(user("shared start"));
    session.appendMessage(assistant("abandoned attempt answer"));
    session.appendMessage(user("abandoned followup"));
    const shared = entryByText(session, "shared start");
    const abandonedLeaf = entryByText(session, "abandoned followup");

    session.setLeafId(shared.id);
    const summary = session.appendBranchSummary({
      summary: "tried the abandoned route and it failed",
      targetId: shared.id,
      fromLeafId: abandonedLeaf.id,
    });
    assert.equal(summary.parentId, shared.id);

    const provider = new RecordingProvider([{ text: "one" }, { text: "two" }]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      contextManager: makeContextManager(dir, provider),
    });
    await runtime.runAgentTurn(
      "continue on new branch",
      session as any,
      new AbortController().signal,
    );
    const first = requestText(provider.requests[0]);
    assert.match(
      first,
      /The user explored a different conversation branch before returning here\./,
    );
    assert.match(first, /tried the abandoned route and it failed/);
    assert.doesNotMatch(first, /abandoned attempt answer/);

    // Back on the abandoned branch the marker must be absent again.
    session.setLeafId(abandonedLeaf.id);
    runtime.restoreSessionState(session);
    await runtime.runAgentTurn(
      "continue on abandoned branch",
      session as any,
      new AbortController().signal,
    );
    const second = requestText(provider.requests[1]);
    assert.match(second, /abandoned attempt answer/);
    assert.doesNotMatch(second, /tried the abandoned route/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compaction checkpoint applies only on its branch and is restored after navigation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-tree-compact-"));
  try {
    const session = new InMemorySession("cp1", dir);
    session.appendMessage(user("covered user secret-u1"));
    session.appendMessage(assistant("covered assistant secret-a1"));
    session.appendMessage(user("kept user secret-u2"));
    session.appendEvent({
      type: "context_compacted",
      schemaVersion: 1,
      summary: "BRANCH_A_COMPACTION_SUMMARY",
      coveredCount: 99,
      coveredTokens: 10,
      keptCount: 1,
      model: "test-model",
      strategy: "summary",
    });
    session.appendMessage(assistant("after compaction answer"));
    const firstUser = entryByText(session, "covered user secret-u1");
    const compactionLeaf = session.getLeafId();

    const provider = new RecordingProvider([{ text: "one" }, { text: "two" }]);
    const cm = makeContextManager(dir, provider);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      contextManager: cm,
    });

    // Branch containing the compaction keeps coverage, recomputed (the
    // stored coveredCount 99 cannot outlive the active path length 5).
    runtime.restoreSessionState(session);
    assert.equal(cm.getSessionMemory(), "BRANCH_A_COMPACTION_SUMMARY");
    assert.equal(cm.getSessionCheckpoint()?.coveredCount, 3);
    await runtime.runAgentTurn(
      "continue after compaction",
      session as any,
      new AbortController().signal,
    );
    const first = requestText(provider.requests[0]);
    assert.match(first, /BRANCH_A_COMPACTION_SUMMARY/);
    assert.doesNotMatch(first, /secret-u1/);
    assert.doesNotMatch(first, /secret-a1/);
    assert.doesNotMatch(first, /secret-u2/);
    assert.match(first, /after compaction answer/);

    // Diverging before the compaction must not inherit its summary.
    session.setLeafId(firstUser.id);
    runtime.restoreSessionState(session);
    assert.equal(cm.getSessionMemory(), null);
    assert.equal(cm.getSessionCheckpoint(), null);
    await runtime.runAgentTurn(
      "continue before compaction",
      session as any,
      new AbortController().signal,
    );
    const second = requestText(provider.requests[1]);
    assert.doesNotMatch(second, /BRANCH_A_COMPACTION_SUMMARY/);
    assert.match(second, /covered user secret-u1/);
    assert.doesNotMatch(second, /secret-a1/);

    // Returning to the compaction branch restores coverage again.
    session.setLeafId(compactionLeaf);
    runtime.restoreSessionState(session);
    assert.equal(cm.getSessionMemory(), "BRANCH_A_COMPACTION_SUMMARY");
    assert.equal(cm.getSessionCheckpoint()?.coveredCount, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compaction coverage is recomputed in context coordinates when a branch marker precedes it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-tree-cover-"));
  try {
    const session = new InMemorySession("cover1", dir);
    session.appendMessage(user("marker-root-user"));
    session.appendMessage(assistant("abandoned-marker-answer"));
    const rootEntry = entryByText(session, "marker-root-user");
    const abandonedLeaf = entryByText(session, "abandoned-marker-answer");

    session.setLeafId(rootEntry.id);
    session.appendBranchSummary({
      summary: "marker-summary-text",
      targetId: rootEntry.id,
      fromLeafId: abandonedLeaf.id,
    });
    session.appendMessage(user("covered-after-marker"));
    // Stored coveredCount counts session.messages (2: root user + this
    // user); in model-context coordinates the branch marker is also a
    // message, so coverage must recompute to 3.
    session.appendEvent({
      type: "context_compacted",
      schemaVersion: 1,
      summary: "MARKER_COMPACTION_SUMMARY",
      coveredCount: 2,
      coveredTokens: 10,
      keptCount: 0,
      model: "test-model",
      strategy: "summary",
    });
    session.appendMessage(assistant("post-compaction-answer"));

    const provider = new RecordingProvider([{ text: "done" }]);
    const cm = makeContextManager(dir, provider);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      contextManager: cm,
    });
    runtime.restoreSessionState(session);
    assert.equal(cm.getSessionCheckpoint()?.coveredCount, 3);

    await runtime.runAgentTurn(
      "next-after-marker-compaction",
      session as any,
      new AbortController().signal,
    );
    const request = requestText(provider.requests[0]);
    assert.match(request, /MARKER_COMPACTION_SUMMARY/);
    assert.doesNotMatch(request, /covered-after-marker/);
    assert.doesNotMatch(request, /marker-summary-text/);
    assert.match(request, /post-compaction-answer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("goal, todos, instruction baseline, and selection follow the active path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-tree-state-"));
  try {
    const session = new InMemorySession("state1", dir);
    session.appendMessage(user("shared root"));
    const shared = entryByText(session, "shared root");

    // Branch A snapshots.
    session.appendEvent({ type: "goal_updated", goal: goalJSON("Goal A") });
    session.appendEvent({
      type: "todos_updated",
      todos: [{ id: "TA", content: "todo A", status: "pending" }],
    });
    session.appendEvent({
      type: "instruction_baseline",
      schemaVersion: 1,
      baselineSeq: 1,
      baseline: ["BASELINE_A_TEXT"],
      updates: [{ seq: 2, hash: "a", values: ["UPDATE_A_TEXT"] }],
    });
    session.appendEvent({
      type: "model_switched",
      provider: "openai",
      model: "gpt-branch-a",
      variant: "variant-a",
    });
    const branchAInstructions = session.appendEvent({
      type: "instruction_baseline",
      schemaVersion: 1,
      baselineSeq: 1,
      baseline: ["BASELINE_A_TEXT"],
      updates: [{ seq: 2, hash: "a", values: ["UPDATE_A_TEXT"] }],
    });
    const leafA = branchAInstructions.id;

    // Branch B snapshots, diverging from the shared root.
    session.setLeafId(shared.id);
    session.appendEvent({ type: "goal_updated", goal: goalJSON("Goal B") });
    session.appendEvent({
      type: "todos_updated",
      todos: [{ id: "TB", content: "todo B", status: "pending" }],
    });
    session.appendEvent({
      type: "instruction_baseline",
      schemaVersion: 1,
      baselineSeq: 1,
      baseline: ["BASELINE_B_TEXT"],
      updates: [],
    });
    session.appendEvent({
      type: "model_switched",
      provider: "anthropic",
      model: "claude-branch-b",
      variant: "variant-b",
    });
    const leafB = session.getLeafId();

    const provider = new RecordingProvider([{ text: "b" }, { text: "a" }]);
    const cm = makeContextManager(dir, provider);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      contextManager: cm,
    });

    // On branch B every derived snapshot is B's.
    session.setLeafId(leafB);
    runtime.restoreSessionState(session);
    assert.equal(runtime.getGoal()?.statement, "Goal B");
    assert.deepEqual(
      runtime.getTodos().map((t) => t.content),
      ["todo B"],
    );
    assert.deepEqual(cm.getInstructionState()?.baseline, ["BASELINE_B_TEXT"]);
    assert.deepEqual(sessionSelectionForSession(session), {
      provider: "anthropic",
      model: "claude-branch-b",
      variant: "variant-b",
    });
    assert.equal(runtime.getVariant(), "variant-b");

    await runtime.runAgentTurn(
      "work on B",
      session as any,
      new AbortController().signal,
    );
    const requestB = requestText(provider.requests[0]);
    assert.match(requestB, /Goal B/);
    assert.match(requestB, /todo B/);
    assert.match(requestB, /BASELINE_B_TEXT/);
    assert.doesNotMatch(requestB, /BASELINE_A_TEXT/);

    // Navigating back to branch A restores A's snapshots everywhere.
    session.setLeafId(leafA);
    runtime.restoreSessionState(session);
    assert.equal(runtime.getGoal()?.statement, "Goal A");
    assert.deepEqual(
      runtime.getTodos().map((t) => t.content),
      ["todo A"],
    );
    assert.deepEqual(cm.getInstructionState()?.baseline, ["BASELINE_A_TEXT"]);
    assert.deepEqual(sessionSelectionForSession(session), {
      provider: "openai",
      model: "gpt-branch-a",
      variant: "variant-a",
    });
    assert.equal(runtime.getVariant(), "variant-a");

    await runtime.runAgentTurn(
      "work on A",
      session as any,
      new AbortController().signal,
    );
    const requestA = requestText(provider.requests[1]);
    assert.match(requestA, /BASELINE_A_TEXT/);
    assert.match(requestA, /UPDATE_A_TEXT/);
    assert.match(requestA, /Goal A/);
    assert.doesNotMatch(requestA, /BASELINE_B_TEXT/);

    // Navigating to the shared root clears branch-only derived state.
    session.setLeafId(shared.id);
    runtime.restoreSessionState(session);
    assert.equal(runtime.getGoal(), null);
    assert.deepEqual(runtime.getTodos(), []);
    assert.equal(cm.getInstructionState(), null);
    assert.equal(cm.getSessionMemory(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved model on the current provider is restored with its variant", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-tree-model-"));
  try {
    const session = new InMemorySession("model1", dir);
    session.appendMessage(user("shared root"));
    const shared = entryByText(session, "shared root");
    session.appendEvent({
      type: "model_switched",
      provider: "recording",
      model: "model-branch-a",
      variant: "variant-a",
    });
    const leafA = session.getLeafId();
    session.setLeafId(shared.id);
    session.appendEvent({
      type: "model_switched",
      provider: "recording",
      model: "model-branch-b",
      variant: "variant-b",
    });
    const leafB = session.getLeafId();

    const provider = new RecordingProvider([{ text: "done" }]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      model: "initial-model",
      contextManager: makeContextManager(dir, provider),
    });

    session.setLeafId(leafB);
    runtime.restoreSessionState(session);
    await runtime.runAgentTurn(
      "on B",
      session as any,
      new AbortController().signal,
    );
    assert.equal(provider.requests[0].model, "model-branch-b");
    assert.equal(runtime.getVariant(), "variant-b");

    session.setLeafId(leafA);
    runtime.restoreSessionState(session);
    assert.equal(runtime.getVariant(), "variant-a");
    assert.deepEqual(sessionSelectionForSession(session), {
      provider: "recording",
      model: "model-branch-a",
      variant: "variant-a",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Regression (spec story 81): navigating to a branch whose path carries no
// provider/model/variant selection resets to the defaults instead of
// leaking the abandoned branch's switched model and variant.
test("selection does not leak from an abandoned branch into a branch without one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-tree-leak-"));
  try {
    const session = new InMemorySession("leak1", dir);
    session.appendMessage(user("shared root"));
    const shared = entryByText(session, "shared root");

    session.appendEvent({
      type: "model_switched",
      provider: "recording",
      model: "model-branch-a",
      variant: "variant-a",
    });
    const leafA = session.getLeafId();

    session.setLeafId(shared.id);
    session.appendMessage(user("branch b prompt"));
    const leafB = session.getLeafId();

    const provider = new RecordingProvider([
      { text: "a" },
      { text: "b" },
      { text: "a2" },
    ]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      model: "initial-model",
      contextManager: makeContextManager(dir, provider),
    });

    session.setLeafId(leafA);
    runtime.restoreSessionState(session);
    assert.equal(runtime.getVariant(), "variant-a");
    await runtime.runAgentTurn(
      "on A",
      session as any,
      new AbortController().signal,
    );
    assert.equal(provider.requests[0].model, "model-branch-a");

    session.setLeafId(leafB);
    assert.deepEqual(sessionSelectionForSession(session), {
      provider: undefined,
      model: undefined,
    });
    runtime.restoreSessionState(session);
    assert.equal(runtime.getVariant(), DEFAULT_VARIANT_ID);
    await runtime.runAgentTurn(
      "on B",
      session as any,
      new AbortController().signal,
    );
    assert.equal(
      provider.requests[1].model,
      "initial-model",
      "branch B falls back to the initial model, not branch A's",
    );

    session.setLeafId(leafA);
    runtime.restoreSessionState(session);
    assert.equal(runtime.getVariant(), "variant-a");
    await runtime.runAgentTurn(
      "back on A",
      session as any,
      new AbortController().signal,
    );
    assert.equal(provider.requests[2].model, "model-branch-a");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy session doubles without tree APIs keep message-only context", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-tree-legacy-"));
  try {
    // A pre-tree double: messages only, no events/getContextMessages.
    const session: any = {
      id: "legacy-double",
      messages: [] as Message[],
      appendMessage(message: Message) {
        this.messages.push(message);
      },
    };
    const provider = new RecordingProvider([{ text: "done" }]);
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      contextManager: makeContextManager(dir, provider),
    });
    session.messages.push(user("legacy seeded prompt"));
    const result = await runtime.runAgentTurn(
      "legacy continue",
      session,
      new AbortController().signal,
    );
    assert.equal(result, "done");
    assert.match(requestText(provider.requests[0]), /legacy seeded prompt/);
    assert.deepEqual(texts(session.messages), [
      "legacy seeded prompt",
      "legacy continue",
      "done",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("context projection follows live edits when the event log disagrees", () => {
  const session = new InMemorySession("ctx-edit", "/w");
  session.appendMessage(user("root"));
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "draft" }],
  });
  const edited = session.messages.at(-1)!;
  edited.content = [{ type: "text", text: "edited in place" }];

  const context = sessionContextMessages(session);
  assert.equal(
    (context.at(-1)!.content as any)[0].text,
    "edited in place",
    "a caller edit to session.messages must not be lost to the stale projection",
  );
});

test("context projection keeps live tool results the event log normalizes", () => {
  const session = new InMemorySession("ctx-tool", "/w");
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "calling" }],
    toolCalls: [{ id: "c1", name: "read", arguments: { path: "a.txt" } }],
  });
  session.appendMessage({
    role: "tool",
    toolCallId: "c1",
    name: "read",
    content: "body",
  });

  const context = sessionContextMessages(session);
  const tool = context.find((m) => m.role === "tool") as any;
  assert.equal(tool?.content, "body");
  assert.equal(
    tool?.isError,
    undefined,
    "the live tool result is returned, not the event-normalized copy",
  );
});

test("context projection merges markers in path order", () => {
  const session = new InMemorySession("ctx-marker", "/w");
  session.appendMessage(user("before"));
  session.appendEvent({ type: "branch_summary", summary: "side branch" });
  session.appendMessage(user("after"));

  const texts = sessionContextMessages(session).map((m) =>
    typeof m.content === "string" ? m.content : (m.content as any)[0]?.text,
  );
  assert.equal(texts.length, 3);
  assert.equal(texts[0], "before");
  assert.match(texts[1], /side branch/);
  assert.equal(texts[2], "after");
});

test("context projection returns live messages for sessions without tree APIs", () => {
  const messages: Message[] = [user("legacy")];
  assert.equal(sessionContextMessages({ messages }), messages);
});
