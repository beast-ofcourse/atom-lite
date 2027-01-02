import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activeFilesFromSession,
  activeSessionEvents,
  computeRestoredUsageTotals,
  findPriorModelErrorForRetry,
  foldInstructionBaselineOnCompaction,
  latestSessionEvent,
  persistInstructionBaseline,
  sessionAffinityId,
  sessionCompactionMemory,
  sessionContextMessages,
  sessionSelectionForSession,
  syncInstructionBaseline,
  type InstructionsUpdatedPayload,
} from "../../dist/agent/session-sync.js";
import type { SessionEventLike } from "../../dist/agent/types.js";
import { ContextManager } from "../../dist/context/manager.js";
import {
  initialBaseline,
  type InstructionBaselineState,
} from "../../dist/context/instruction-baseline.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import type { Message } from "../../dist/types.js";

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistant(
  text: string,
  toolCalls?: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }>,
): Message {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    ...(toolCalls ? { toolCalls } : {}),
  };
}

function makeContextManager(dir: string): ContextManager {
  return new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 10,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30_000,
    provider: new FakeProvider([]),
    model: "test-model",
    userInstructionsPath: join(dir, "missing-user-AGENTS.md"),
    userMemoryPath: join(dir, "missing-user-MEMORY.md"),
    instructionHomeDir: dir,
    onInstructionWarning: () => {},
  });
}

test("activeSessionEvents resolves .events, .getActivePath(), throwing .getActivePath(), and plain objects", () => {
  const directEvents: SessionEventLike[] = [{ type: "usage", input: 10 }];
  assert.equal(activeSessionEvents({ events: directEvents }), directEvents);

  const pathEvents: SessionEventLike[] = [
    { type: "user_message", content: "hi" },
  ];
  const withGetter = {
    backing: pathEvents,
    getActivePath() {
      return this.backing;
    },
  };
  assert.equal(activeSessionEvents(withGetter), pathEvents);

  // Prefers .events when both .events and .getActivePath() exist.
  assert.equal(
    activeSessionEvents({
      events: directEvents,
      getActivePath: () => pathEvents,
    }),
    directEvents,
  );

  // Falls back to undefined when .getActivePath() throws or returns non-array.
  assert.equal(
    activeSessionEvents({
      getActivePath() {
        throw new Error("corrupted tree");
      },
    }),
    undefined,
  );
  assert.equal(
    activeSessionEvents({ getActivePath: () => "not-an-array" }),
    undefined,
  );

  // Plain object, null, and undefined return undefined.
  assert.equal(activeSessionEvents({ messages: [] }), undefined);
  assert.equal(activeSessionEvents(null), undefined);
  assert.equal(activeSessionEvents(undefined), undefined);
});

test("latestSessionEvent returns the newest matching event without mutating the log", () => {
  const first: SessionEventLike = { type: "usage", input: 10 };
  const second: SessionEventLike = { type: "usage", input: 25 };
  const session = {
    events: [first, { type: "other" }, second],
  };

  assert.equal(latestSessionEvent(session, "usage"), second);
  assert.equal(latestSessionEvent(session, "missing"), undefined);
  assert.equal(latestSessionEvent({}, "usage"), undefined);
});

test("sessionContextMessages merges branch-summary and custom-message markers with repaired live messages", () => {
  const session = new InMemorySession("ctx-merge", "/w");
  session.appendMessage(user("root"));
  session.appendEvent({ type: "branch_summary", summary: "explored branch A" });
  session.appendMessage(
    assistant("calling read", [
      { id: "c1", name: "read", arguments: { path: "a.ts" } },
    ]),
  );
  session.appendEvent({
    type: "custom_message",
    content: "custom note from extension",
  });
  session.appendMessage({
    role: "tool",
    toolCallId: "c1",
    name: "read",
    content: "file contents",
  });

  // Simulate in-place caller repair/edit on live session.messages, plus a
  // synthetic repaired trailing message not backed by an event.
  const assistantMsg = session.messages[1] as Extract<
    Message,
    { role: "assistant" }
  >;
  assistantMsg.content = [{ type: "text", text: "repaired assistant text" }];
  session.messages.push({
    role: "tool",
    toolCallId: "c-repaired",
    name: "bash",
    content: "INTERRUPTED",
    isError: true,
  });

  const context = sessionContextMessages(session);
  assert.equal(context.length, 6);
  assert.equal(
    (context[0].content as Array<{ type: string; text?: string }>)[0].text,
    "root",
  );
  assert.match(
    (context[1].content as Array<{ type: string; text?: string }>)[0].text ??
      "",
    /explored branch A/,
  );
  assert.equal(
    (context[2].content as Array<{ type: string; text?: string }>)[0].text,
    "repaired assistant text",
  );
  assert.equal(
    (context[3].content as Array<{ type: string; text?: string }>)[0].text,
    "custom note from extension",
  );
  assert.equal(context[4].role, "tool");
  assert.equal(
    (context[4] as Extract<Message, { role: "tool" }>).isError,
    undefined,
    "preserves the live tool message rather than the event-normalized copy",
  );
  assert.equal(context[5].role, "tool");
  assert.equal(
    (context[5] as Extract<Message, { role: "tool" }>).toolCallId,
    "c-repaired",
  );
});

test("sessionContextMessages returns live messages untouched for legacy sessions and handles throwing getContextMessages", () => {
  const messages: Message[] = [user("legacy")];
  assert.equal(sessionContextMessages({ messages }), messages);

  const withThrowingGetter = {
    messages,
    getContextMessages() {
      throw new Error("boom");
    },
  };
  assert.equal(sessionContextMessages(withThrowingGetter), messages);

  const projected: Message[] = [user("marker"), user("legacy")];
  const withWorkingGetter = {
    messages,
    getContextMessages() {
      return projected;
    },
  };
  assert.equal(sessionContextMessages(withWorkingGetter), projected);
});

test("sessionCompactionMemory recomputes coveredCount in model-context coordinates", () => {
  const session = new InMemorySession("cmp-coords", "/w");
  session.appendMessage(user("first"));
  session.appendEvent({ type: "branch_summary", summary: "side exploration" });
  session.appendMessage(assistant("reply"));
  session.appendEvent({ type: "custom_message", content: "extra context" });
  // Stored coveredCount was counted against session.messages (2), not context (4).
  const compactionEvent = session.appendEvent({
    type: "context_compacted",
    schemaVersion: 1,
    summary: "Compacted summary",
    coveredCount: 2,
    coveredTokens: 120,
    keptCount: 0,
    model: "test-model",
    strategy: "summary",
  });
  session.appendMessage(user("after compaction"));

  const memory = sessionCompactionMemory(session);
  assert.ok(memory);
  assert.equal(memory.summary, "Compacted summary");
  assert.equal(
    memory.coveredCount,
    4,
    "counts user + branch_summary + assistant + custom_message before compaction",
  );
  assert.ok(memory.checkpoint);
  assert.equal(memory.checkpoint.coveredCount, 4);
  assert.equal(
    compactionEvent.coveredCount,
    2,
    "does not mutate the persisted event object",
  );
});

test("sessionCompactionMemory handles legacy/synthetic events, clamping, and missing compaction", () => {
  assert.equal(sessionCompactionMemory({ messages: [user("a")] }), null);
  assert.equal(sessionCompactionMemory({ events: [], messages: [] }), null);
  assert.equal(
    sessionCompactionMemory({
      events: [{ type: "context_compacted", summary: "" }],
      messages: [user("a")],
    }),
    null,
  );

  // Synthetic session whose events don't include message entries falls back to
  // stored coveredCount, clamped to context.length.
  const synthetic = {
    messages: [user("m1"), assistant("m2")],
    events: [
      {
        type: "context_compacted",
        summary: "legacy summary",
        coveredCount: 99,
      },
    ],
  };
  const memory = sessionCompactionMemory(synthetic);
  assert.deepEqual(memory, {
    summary: "legacy summary",
    coveredCount: 2,
    checkpoint: null,
  });
});

test("sessionAffinityId prefers parentSession over id", () => {
  assert.equal(
    sessionAffinityId({ id: "child-1", parentSession: "parent-1" }),
    "parent-1",
  );
  assert.equal(sessionAffinityId({ id: "solo-1" }), "solo-1");
  assert.equal(
    sessionAffinityId({ parentSession: "parent-only" }),
    "parent-only",
  );
  assert.equal(sessionAffinityId({}), undefined);
});

test("sessionSelectionForSession returns newest provider/model/variant from active path", () => {
  const selection = sessionSelectionForSession({
    events: [
      { type: "session_started", provider: "openai" },
      { type: "model_switched", provider: "anthropic", model: "claude-sonnet" },
      { type: "variant_selected", variant: "high" },
    ],
  });
  assert.deepEqual(selection, {
    provider: "anthropic",
    model: "claude-sonnet",
    variant: "high",
  });
  assert.deepEqual(sessionSelectionForSession({}), {
    provider: undefined,
    model: undefined,
  });
});

test("activeFilesFromSession deduplicates and caps at 10 files in reverse recency order", () => {
  assert.equal(activeFilesFromSession({ messages: [] }), null);
  assert.equal(
    activeFilesFromSession({
      messages: [
        assistant("running bash", [
          {
            id: "b1",
            name: "bash",
            arguments: { command: "ls", path: "/ignored" },
          },
          { id: "r0", name: "read", arguments: { path: "" } },
          { id: "r1", name: "read", arguments: { path: 123 } },
        ]),
      ],
    }),
    null,
  );

  const messages: Message[] = [];
  for (let i = 1; i <= 12; i++) {
    const toolName = i % 3 === 0 ? "edit" : i % 2 === 0 ? "write" : "read";
    messages.push(
      assistant(`step ${i}`, [
        { id: `c-${i}`, name: toolName, arguments: { path: `src/f${i}.ts` } },
      ]),
    );
  }
  // Re-touch f2 and f11 at the end; f2 should move to the very front and f11
  // should not appear twice.
  messages.push(
    assistant("recent batch", [
      { id: "c-dup-1", name: "read", arguments: { path: "src/f2.ts" } },
      { id: "c-dup-2", name: "edit", arguments: { path: "src/f11.ts" } },
      { id: "c-dup-3", name: "write", arguments: { path: "src/f2.ts" } },
    ]),
  );

  const result = activeFilesFromSession({ messages });
  assert.equal(
    result,
    [
      "- src/f2.ts",
      "- src/f11.ts",
      "- src/f12.ts",
      "- src/f10.ts",
      "- src/f9.ts",
      "- src/f8.ts",
      "- src/f7.ts",
      "- src/f6.ts",
      "- src/f5.ts",
      "- src/f4.ts",
    ].join("\n"),
  );
});

test("computeRestoredUsageTotals sums tokens/cost, computes cache hit rates, and drops stale contextUsed after compaction", () => {
  assert.deepEqual(computeRestoredUsageTotals([]), {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    totalTokensUsed: 0,
    latestCacheHitRate: undefined,
    cumulativeCacheHitRate: undefined,
    contextUsed: undefined,
  });

  const beforeCompaction: SessionEventLike[] = [
    { type: "user_message", content: "hi" },
    {
      type: "usage",
      input: 600,
      output: 100,
      cacheRead: 300,
      cacheWrite: 100,
      cost: 0.01,
    },
    {
      type: "usage",
      input: 200,
      output: 50,
      cacheRead: 800,
      cacheWrite: 0,
      cost: 0.02,
    },
  ];
  const totals = computeRestoredUsageTotals(beforeCompaction);
  assert.equal(totals.input, 800);
  assert.equal(totals.output, 150);
  assert.equal(totals.cacheRead, 1100);
  assert.equal(totals.cacheWrite, 100);
  assert.ok(Math.abs(totals.cost - 0.03) < 1e-12);
  assert.equal(totals.totalTokensUsed, 2150);
  // Step 2: prompt = 200 + 800 + 0 = 1000, cacheRead = 800 -> 80%
  assert.equal(totals.latestCacheHitRate, 80);
  // Cumulative: prompt = 800 + 1100 + 100 = 2000, cacheRead = 1100 -> 55%
  assert.ok(
    totals.cumulativeCacheHitRate !== undefined &&
      Math.abs(totals.cumulativeCacheHitRate - 55) < 1e-9,
  );
  // Last usage occupancy: 1000 + 50 = 1050
  assert.equal(totals.contextUsed, 1050);

  // Zero-token timing-only usage event preserves prior latestCacheHitRate without NaN.
  const withTimingOnly = computeRestoredUsageTotals([
    ...beforeCompaction,
    { type: "usage", elapsedMs: 120, thinkingMs: 40 },
  ]);
  assert.equal(withTimingOnly.latestCacheHitRate, 80);
  assert.equal(withTimingOnly.contextUsed, 1050);

  // Compaction after the last usage drops stale contextUsed while keeping totals.
  const afterCompaction: SessionEventLike[] = [
    ...beforeCompaction,
    { type: "context_compacted", summary: "compact" },
  ];
  const compactedTotals = computeRestoredUsageTotals(afterCompaction);
  assert.equal(compactedTotals.totalTokensUsed, 2150);
  assert.equal(compactedTotals.latestCacheHitRate, 80);
  assert.ok(
    compactedTotals.cumulativeCacheHitRate !== undefined &&
      Math.abs(compactedTotals.cumulativeCacheHitRate - 55) < 1e-9,
  );
  assert.equal(compactedTotals.contextUsed, undefined);

  // A subsequent usage event after compaction restores contextUsed.
  const postCompactionUsage = computeRestoredUsageTotals([
    ...afterCompaction,
    { type: "usage", input: 300, output: 40, cacheRead: 100, cost: 0.005 },
  ]);
  assert.equal(postCompactionUsage.contextUsed, 440);
  assert.equal(postCompactionUsage.latestCacheHitRate, 25);
});

test("findPriorModelErrorForRetry matches only repeated user prompts following a model_error since last user_message", () => {
  const err1: SessionEventLike = {
    type: "model_error",
    id: "err-1",
    reason: "502",
  };
  const err2: SessionEventLike = {
    type: "model_error",
    id: "err-2",
    reason: "503",
  };

  // Matches newest model_error after the latest user_message.
  const matching = {
    messages: [user("fix bug")],
    events: [{ type: "user_message", message: user("fix bug") }, err1, err2],
  };
  assert.equal(findPriorModelErrorForRetry(matching, "fix bug"), err2);

  // Does not match when the prompt text differs.
  assert.equal(
    findPriorModelErrorForRetry(matching, "different prompt"),
    undefined,
  );

  // Does not match when an assistant message came after the user prompt.
  const withAssistant = {
    messages: [user("fix bug"), assistant("done")],
    events: [{ type: "user_message", message: user("fix bug") }, err1],
  };
  assert.equal(
    findPriorModelErrorForRetry(withAssistant, "fix bug"),
    undefined,
  );

  // Does not match when a newer user_message came after the model_error.
  const errorBeforeLatestUser = {
    messages: [user("fix bug")],
    events: [
      { type: "user_message", message: user("fix bug") },
      err1,
      { type: "user_message", message: user("fix bug") },
    ],
  };
  assert.equal(
    findPriorModelErrorForRetry(errorBeforeLatestUser, "fix bug"),
    undefined,
  );

  // Matches multi-part user message (text + image parts concatenated by text).
  const multiPart: Message = {
    role: "user",
    content: [
      { type: "text", text: "check " },
      { type: "image", data: "AAAA", mime: "image/png" },
      { type: "text", text: "this" },
    ],
  };
  assert.equal(
    findPriorModelErrorForRetry(
      {
        messages: [multiPart],
        events: [{ type: "user_message", message: multiPart }, err1],
      },
      "check this",
    ),
    err1,
  );

  // Returns undefined when there is no event projection.
  assert.equal(
    findPriorModelErrorForRetry({ messages: [user("fix bug")] }, "fix bug"),
    undefined,
  );
});

test("persistInstructionBaseline appends state, no-ops without appendEvent, and wraps write errors", () => {
  const state = initialBaseline(["rule 1"], 1, { "AGENTS.md": "rule 1" });
  const written: Record<string, unknown>[] = [];
  persistInstructionBaseline(state, {
    events: [],
    appendEvent(ev) {
      written.push(ev);
    },
  });
  assert.equal(written.length, 1);
  assert.equal(written[0].type, "instruction_baseline");
  assert.deepEqual(written[0].baseline, ["rule 1"]);

  // No-op when appendEvent is absent.
  assert.doesNotThrow(() => persistInstructionBaseline(state, {}));

  // Throws INSTRUCTION_BASELINE_WRITE_FAILED with original cause when appendEvent throws.
  const cause = new Error("disk full");
  assert.throws(
    () =>
      persistInstructionBaseline(state, {
        appendEvent() {
          throw cause;
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, "INSTRUCTION_BASELINE_WRITE_FAILED");
      assert.equal(err.cause, cause);
      return true;
    },
  );
});

test("syncInstructionBaseline freezes initial baseline, emits onUpdated on add/change/remove, and throws on write failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-sync-instr-"));
  try {
    const fileA = join(dir, "AGENTS.md");
    const fileB = join(dir, "CLAUDE.md");
    writeFileSync(fileA, "rule A v1");

    const session = new InMemorySession("s-instr", dir);
    const cm = makeContextManager(dir);
    const updates: InstructionsUpdatedPayload[] = [];

    // 1. Initial sync freezes baseline without emitting onUpdated.
    const initial = syncInstructionBaseline({
      workspace: dir,
      session,
      contextManager: cm,
      onUpdated: (u) => updates.push(u),
    });
    assert.equal(initial.schemaVersion, 1);
    assert.equal(initial.updates.length, 0);
    assert.equal(initial.baselineSources?.[fileA], "rule A v1");
    assert.equal(cm.getInstructionState(), initial);
    assert.deepEqual(updates, []);
    assert.equal(
      session.events.filter((e) => e.type === "instruction_baseline").length,
      1,
    );

    // 2. Unchanged sync is a no-op.
    const unchanged = syncInstructionBaseline({
      workspace: dir,
      session,
      contextManager: cm,
      onUpdated: (u) => updates.push(u),
    });
    assert.equal(unchanged.updates.length, 0);
    assert.deepEqual(updates, []);
    assert.equal(
      session.events.filter((e) => e.type === "instruction_baseline").length,
      1,
    );

    // 3. Adding a second instruction file emits added.
    writeFileSync(fileB, "rule B v1");
    cm.invalidateCaches();
    const afterAdd = syncInstructionBaseline({
      workspace: dir,
      session,
      contextManager: cm,
      onUpdated: (u) => updates.push(u),
    });
    assert.equal(afterAdd.updates.length, 1);
    assert.deepEqual(updates.at(-1), {
      added: [fileB],
      changed: [],
      removed: [],
    });

    // 4. Changing fileA and removing fileB emits both changed and removed.
    writeFileSync(fileA, "rule A v2");
    rmSync(fileB);
    cm.invalidateCaches();
    const afterChangeAndRemove = syncInstructionBaseline({
      workspace: dir,
      session,
      contextManager: cm,
      onUpdated: (u) => updates.push(u),
    });
    assert.equal(afterChangeAndRemove.updates.length, 2);
    assert.deepEqual(updates.at(-1), {
      added: [],
      changed: [fileA],
      removed: [fileB],
    });
    assert.equal(
      session.events.filter((e) => e.type === "instruction_baseline").length,
      3,
    );

    // 5. Write failure during sync throws INSTRUCTION_BASELINE_WRITE_FAILED.
    const writeErr = new Error("EIO");
    assert.throws(
      () =>
        syncInstructionBaseline({
          workspace: dir,
          session: {
            events: [],
            appendEvent() {
              throw writeErr;
            },
          },
          contextManager: makeContextManager(dir),
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "INSTRUCTION_BASELINE_WRITE_FAILED");
        assert.equal(err.cause, writeErr);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncInstructionBaseline preserves frozen content on non-ENOENT read errors even after process resume", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-sync-eisdir-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "frozen safe rule");

    const session = new InMemorySession("s-eisdir", dir);
    const cm1 = makeContextManager(dir);
    syncInstructionBaseline({
      workspace: dir,
      session,
      contextManager: cm1,
    });
    assert.equal(
      session.events.filter((e) => e.type === "instruction_baseline").length,
      1,
    );

    // Replace AGENTS.md with a directory to trigger EISDIR (non-ENOENT), and
    // use a brand-new ContextManager to simulate a resumed process.
    rmSync(file);
    mkdirSync(file);
    const cm2 = makeContextManager(dir);
    const updates: InstructionsUpdatedPayload[] = [];
    const resumed = syncInstructionBaseline({
      workspace: dir,
      session,
      contextManager: cm2,
      onUpdated: (u) => updates.push(u),
    });

    assert.equal(resumed.updates.length, 0);
    assert.equal(resumed.baselineSources?.[file], "frozen safe rule");
    assert.deepEqual(updates, []);
    assert.equal(
      session.events.filter((e) => e.type === "instruction_baseline").length,
      1,
      "non-ENOENT error must not record a removal update",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncInstructionBaseline resumes legacy schemaVersion 1 baseline without baselineSources", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-sync-legacy-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "legacy rule body");

    const session = new InMemorySession("s-legacy", dir);
    session.appendEvent({
      type: "instruction_baseline",
      schemaVersion: 1,
      baselineSeq: 1,
      baseline: ["legacy rule body"],
      updates: [],
    });

    const cm = makeContextManager(dir);
    const updates: InstructionsUpdatedPayload[] = [];
    const state = syncInstructionBaseline({
      workspace: dir,
      session,
      contextManager: cm,
      onUpdated: (u) => updates.push(u),
    });

    assert.equal(state.updates.length, 0);
    assert.deepEqual(updates, []);
    assert.equal(
      session.events.filter((e) => e.type === "instruction_baseline").length,
      1,
      "unchanged legacy baseline should not persist a redundant update",
    );

    // Modifying an unlabelled legacy file records it as added because the
    // legacy snapshot carried no source key.
    writeFileSync(file, "legacy rule updated");
    cm.invalidateCaches();
    const updated = syncInstructionBaseline({
      workspace: dir,
      session,
      contextManager: cm,
      onUpdated: (u) => updates.push(u),
    });
    assert.equal(updated.updates.length, 1);
    assert.deepEqual(updates, [{ added: [file], changed: [], removed: [] }]);

    // A labelled legacy baseline (without baselineSources) recovers the key
    // via "Instructions from: <key>\n<content>" and reports edits as changed.
    const labelledSession = new InMemorySession("s-legacy-labelled", dir);
    labelledSession.appendEvent({
      type: "instruction_baseline",
      schemaVersion: 1,
      baselineSeq: 1,
      baseline: [`Instructions from: ${file}\nlegacy rule before`],
      updates: [],
    });
    const labelledUpdates: InstructionsUpdatedPayload[] = [];
    const labelledNext = syncInstructionBaseline({
      workspace: dir,
      session: labelledSession,
      contextManager: makeContextManager(dir),
      onUpdated: (u) => labelledUpdates.push(u),
    });
    assert.equal(labelledNext.updates.length, 1);
    assert.deepEqual(labelledUpdates, [
      { added: [], changed: [file], removed: [] },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("foldInstructionBaselineOnCompaction folds cleanly with or without currentState and persists", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-fold-instr-"));
  try {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, "rule v1");

    const session = new InMemorySession("s-fold", dir);
    const cm = makeContextManager(dir);

    // Initial baseline + one update before compaction.
    syncInstructionBaseline({ workspace: dir, session, contextManager: cm });
    writeFileSync(file, "rule v2");
    cm.invalidateCaches();
    const updatedState = syncInstructionBaseline({
      workspace: dir,
      session,
      contextManager: cm,
    });
    assert.equal(updatedState.updates.length, 1);

    // 1. Folding with explicit currentState starts a fresh epoch with updates cleared.
    const expectedSeq1 = session.events.length + 1;
    const folded1 = foldInstructionBaselineOnCompaction({
      workspace: dir,
      session,
      contextManager: cm,
      currentState: updatedState,
    });
    assert.equal(folded1.schemaVersion, 1);
    assert.equal(folded1.baselineSeq, expectedSeq1);
    assert.deepEqual(folded1.updates, []);
    assert.equal(folded1.baselineSources?.[file], "rule v2");
    assert.equal(cm.getInstructionState(), folded1);
    const latestPersisted = latestSessionEvent(session, "instruction_baseline");
    assert.ok(latestPersisted);
    assert.equal(latestPersisted.baselineSeq, expectedSeq1);
    assert.deepEqual(latestPersisted.updates, []);

    // 2. Folding without currentState loads latest stored baseline from session.
    writeFileSync(file, "rule v3");
    cm.invalidateCaches();
    const expectedSeq2 = session.events.length + 1;
    const folded2 = foldInstructionBaselineOnCompaction({
      workspace: dir,
      session,
      contextManager: cm,
    });
    assert.equal(folded2.baselineSeq, expectedSeq2);
    assert.deepEqual(folded2.updates, []);
    assert.equal(folded2.baselineSources?.[file], "rule v3");
    assert.equal(cm.getInstructionState(), folded2);

    // 3. Folding on a session with no prior instruction_baseline falls back to initialBaseline.
    const freshSession = new InMemorySession("s-fold-fresh", dir);
    const freshCm = makeContextManager(dir);
    const foldedFresh = foldInstructionBaselineOnCompaction({
      workspace: dir,
      session: freshSession,
      contextManager: freshCm,
    });
    assert.equal(foldedFresh.schemaVersion, 1);
    assert.deepEqual(foldedFresh.updates, []);
    assert.equal(foldedFresh.baselineSources?.[file], "rule v3");
    assert.equal(
      freshSession.events.filter((e) => e.type === "instruction_baseline")
        .length,
      1,
    );

    // 4. Write failure throws INSTRUCTION_BASELINE_WRITE_FAILED without mutating contextManager.
    let setCalls = 0;
    const stubCm = {
      getInstructions: (w: string) => cm.getInstructions(w),
      setInstructionState(_state: InstructionBaselineState | null) {
        setCalls += 1;
      },
    };
    assert.throws(
      () =>
        foldInstructionBaselineOnCompaction({
          workspace: dir,
          session: {
            events: [],
            appendEvent() {
              throw new Error("readonly");
            },
          },
          contextManager: stubCm,
        }),
      /INSTRUCTION_BASELINE_WRITE_FAILED/,
    );
    assert.equal(setCalls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
