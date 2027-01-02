import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Message } from "../../dist/types.js";
import {
  DEFAULT_MAX_CONSECUTIVE_REPEATS,
  DEFAULT_MAX_CYCLE_REPEATS,
  DEFAULT_MAX_LOOP_BLOCKS,
  INTERRUPTED_TOOL_RESULT,
  LoopGuard,
  MAX_STOP_GATE_NUDGES,
  StopGateTracker,
  canonicalizeToolCalls,
  compactToolFailure,
  firstFailingCheck,
  repairDanglingToolCalls,
  stopGateEvidence,
  truncateToolOutput,
} from "../../dist/agent/guards.js";

describe("guards constants", () => {
  test("export expected defaults", () => {
    assert.equal(
      INTERRUPTED_TOOL_RESULT,
      "INTERRUPTED: tool call did not complete before the previous turn ended.",
    );
    assert.equal(MAX_STOP_GATE_NUDGES, 2);
    assert.equal(DEFAULT_MAX_CONSECUTIVE_REPEATS, 3);
    assert.equal(DEFAULT_MAX_CYCLE_REPEATS, 3);
    assert.equal(DEFAULT_MAX_LOOP_BLOCKS, 2);
  });
});

describe("stop-gate pure helpers", () => {
  test("compactToolFailure caps at 8 lines and 500 chars", () => {
    const short = "line1\nline2\nline3";
    assert.equal(compactToolFailure(short), short);

    const manyLines = Array.from({ length: 12 }, (_, i) => `L${i + 1}`).join(
      "\n",
    );
    assert.equal(
      compactToolFailure(manyLines),
      "L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8",
    );

    const longLine = "x".repeat(600);
    assert.equal(compactToolFailure(longLine), `${"x".repeat(500)}\n…`);
  });

  test("firstFailingCheck detects runner failure lines and ignores ordinary text", () => {
    assert.equal(
      firstFailingCheck("ok\npass=31 fail=1\ndone"),
      "pass=31 fail=1",
    );
    assert.equal(
      firstFailingCheck("2 failed, 10 passed in 1.2s"),
      "2 failed, 10 passed in 1.2s",
    );
    assert.equal(
      firstFailingCheck("10 passed, 1 failed"),
      "10 passed, 1 failed",
    );
    assert.equal(firstFailingCheck("  # fail 3"), "# fail 3");
    assert.equal(
      firstFailingCheck("FAILED tests/foo.py::test_bar"),
      "FAILED tests/foo.py::test_bar",
    );
    assert.equal(
      firstFailingCheck("not ok 4 - explodes"),
      "not ok 4 - explodes",
    );
    assert.equal(
      firstFailingCheck("--- FAIL: TestWidget (0.01s)"),
      "--- FAIL: TestWidget (0.01s)",
    );
    assert.equal(
      firstFailingCheck("FAIL src/foo.test.ts"),
      "FAIL src/foo.test.ts",
    );

    // Long failing line is trimmed and capped at 300 chars.
    const longFail = `  FAILED ${"a".repeat(350)}`;
    const matched = firstFailingCheck(longFail);
    assert.ok(matched !== null);
    assert.equal(matched.length, 300);

    // Ordinary text or zero-failure summaries must not trigger.
    assert.equal(
      firstFailingCheck(
        "grep FAIL demo.txt\nthe request may fail\npass=12 fail=0\n# fail 0\n0 failed, 5 passed",
      ),
      null,
    );
  });

  test("stopGateEvidence preserves bash/write/edit, refusal, and read semantics", () => {
    // Non-string content ignored.
    assert.equal(
      stopGateEvidence({ name: "bash", content: { exit: 1 }, isError: true }),
      null,
    );
    assert.equal(
      stopGateEvidence({ name: "bash", content: undefined, isError: true }),
      null,
    );

    // Failed bash with non-zero exit_code produces evidence.
    assert.match(
      stopGateEvidence({
        name: "bash",
        content: "exit_code: 3\nstderr:\nboom",
        isError: true,
      }) ?? "",
      /exit_code: 3/,
    );

    // Failed bash without exit_code, with exit_code 0, or cancelled is ignored.
    assert.equal(
      stopGateEvidence({
        name: "bash",
        content: "spawn failed before running",
        isError: true,
      }),
      null,
    );
    assert.equal(
      stopGateEvidence({
        name: "bash",
        content: "exit_code: 0\nstdout: ok",
        isError: true,
      }),
      null,
    );
    assert.equal(
      stopGateEvidence({
        name: "bash",
        content: "exit_code: 130\ncancelled: true",
        isError: true,
      }),
      null,
    );

    // Failed write and edit produce evidence.
    assert.equal(
      stopGateEvidence({
        name: "write",
        content: "ENOENT: no such directory",
        isError: true,
      }),
      "ENOENT: no such directory",
    );
    assert.equal(
      stopGateEvidence({
        name: "edit",
        content: "oldString not found",
        isError: true,
      }),
      "oldString not found",
    );

    // Exploratory tools (read, grep, etc.) and prototype keys ignored.
    assert.equal(
      stopGateEvidence({
        name: "read",
        content: "ENOENT: file not found",
        isError: true,
      }),
      null,
    );
    assert.equal(
      stopGateEvidence({
        name: "toString",
        content: "failed",
        isError: true,
      }),
      null,
    );

    // Policy refusals ignored even on bash/write/edit.
    for (const marker of [
      "APPROVAL_REQUIRED: bash",
      "PERSONA_PERMISSION_DENIED: bash matched *",
      "PERMISSION_REQUIRED: write",
      "PATH_OUTSIDE_WORKSPACE: /etc/passwd",
      "Plan mode is active; writes disabled",
      "blocked by extension policy",
    ]) {
      assert.equal(
        stopGateEvidence({
          name: "bash",
          content: `exit_code: 1\n${marker}`,
          isError: true,
        }),
        null,
        `expected policy refusal to be ignored: ${marker}`,
      );
    }

    // Successful bash with failing test output produces evidence; non-bash does not.
    assert.equal(
      stopGateEvidence({
        name: "bash",
        content: "exit_code: 0\nstdout:\npass=31 fail=1\n",
        isError: false,
      }),
      "pass=31 fail=1",
    );
    assert.equal(
      stopGateEvidence({
        name: "read",
        content: "pass=31 fail=1\n",
        isError: false,
      }),
      null,
    );
  });
});

describe("StopGateTracker", () => {
  test("nudges after failed bash exit code with expected prompt format", () => {
    const tracker = new StopGateTracker();
    tracker.recordBatchResults([
      {
        name: "bash",
        content: "exit_code: 3\nstderr:\ncommand failed",
        isError: true,
      },
    ]);

    const decision = tracker.evaluateStop();
    assert.equal(decision.shouldNudge, true);
    if (!decision.shouldNudge) return;
    assert.equal(decision.round, 1);
    assert.equal(decision.tool, "bash");
    assert.match(decision.evidence, /exit_code: 3/);
    assert.equal(
      decision.prompt,
      `Your last bash call failed:\n${decision.evidence}\n\nDo not deliver yet. Diagnose the failure, fix it or change approach, and verify the result before answering. If it cannot be fixed, say so explicitly and explain why.`,
    );
  });

  test("nudges on failing test output lines from a zero-exit bash call", () => {
    const tracker = new StopGateTracker();
    tracker.recordBatchResults([
      {
        name: "bash",
        content: "exit_code: 0\nstdout:\n# tests 5\n# fail 2\n",
        isError: false,
      },
    ]);

    const decision = tracker.evaluateStop();
    assert.equal(decision.shouldNudge, true);
    if (!decision.shouldNudge) return;
    assert.equal(decision.tool, "bash");
    assert.equal(decision.evidence, "# fail 2");
  });

  test("ignores policy refusals and exploratory read failures", () => {
    const tracker = new StopGateTracker();
    tracker.recordBatchResults([
      {
        name: "bash",
        content: "exit_code: 1\nPERMISSION_DENIED: blocked",
        isError: true,
      },
      {
        name: "read",
        content: "ENOENT: missing.txt",
        isError: true,
      },
    ]);
    assert.deepEqual(tracker.evaluateStop(), { shouldNudge: false });
  });

  test("deduplicates identical failure signatures and caps consecutive nudges", () => {
    const tracker = new StopGateTracker();
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 3", isError: true },
    ]);

    const first = tracker.evaluateStop();
    assert.equal(first.shouldNudge, true);
    // Repeated stop without new tool results must not nudge again for same evidence.
    assert.deepEqual(tracker.evaluateStop(), { shouldNudge: false });

    // A second distinct failure consumes round 2.
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 4", isError: true },
    ]);
    const second = tracker.evaluateStop();
    assert.equal(second.shouldNudge, true);
    if (second.shouldNudge) assert.equal(second.round, 2);

    // A third distinct failure without a clean batch hits MAX_STOP_GATE_NUDGES (2).
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 5", isError: true },
    ]);
    assert.deepEqual(tracker.evaluateStop(), { shouldNudge: false });
  });

  test("clean batch clears pending failure and restores the nudge budget", () => {
    const tracker = new StopGateTracker();
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 3", isError: true },
    ]);
    const first = tracker.evaluateStop();
    assert.equal(first.shouldNudge, true);

    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 4", isError: true },
    ]);
    const second = tracker.evaluateStop();
    assert.equal(second.shouldNudge, true);
    if (second.shouldNudge) assert.equal(second.round, 2);

    // Clean batch clears pending failure and resets nudges to 0.
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 0\nstdout:\nok", isError: false },
    ]);
    assert.deepEqual(tracker.evaluateStop(), { shouldNudge: false });

    // New failure after clean batch gets a fresh round 1 budget.
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 9", isError: true },
    ]);
    const afterClean = tracker.evaluateStop();
    assert.equal(afterClean.shouldNudge, true);
    if (!afterClean.shouldNudge) return;
    assert.equal(afterClean.round, 1);
    assert.match(afterClean.evidence, /exit_code: 9/);
  });

  test("triggers cumulative stop-gate nudge when >= 3 failures happened earlier in the turn", () => {
    const tracker = new StopGateTracker();
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 3", isError: true },
    ]);
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 0", isError: false },
    ]);
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 4", isError: true },
    ]);
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 0", isError: false },
    ]);
    // Only 2 failures so far and last batch was clean -> no cumulative nudge yet.
    assert.deepEqual(tracker.evaluateStop(), { shouldNudge: false });

    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 5", isError: true },
    ]);
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 0", isError: false },
    ]);

    const cumulative = tracker.evaluateStop();
    assert.equal(cumulative.shouldNudge, true);
    if (!cumulative.shouldNudge) return;
    assert.equal(cumulative.round, 1);
    assert.equal(cumulative.tool, "bash");
    assert.equal(
      cumulative.evidence,
      "3 tool calls failed in this turn; last: exit_code: 5",
    );

    // Same cumulative signature is deduplicated on immediate retry.
    assert.deepEqual(tracker.evaluateStop(), { shouldNudge: false });
  });

  test("reset clears all turn failure and nudge history", () => {
    const tracker = new StopGateTracker();
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 3", isError: true },
    ]);
    assert.equal(tracker.evaluateStop().shouldNudge, true);

    tracker.reset();
    assert.deepEqual(tracker.evaluateStop(), { shouldNudge: false });

    // Same failure signature after reset nudges again from round 1.
    tracker.recordBatchResults([
      { name: "bash", content: "exit_code: 3", isError: true },
    ]);
    const decision = tracker.evaluateStop();
    assert.equal(decision.shouldNudge, true);
    if (decision.shouldNudge) assert.equal(decision.round, 1);
  });
});

describe("canonicalizeToolCalls", () => {
  test("produces identical signatures regardless of nested object key ordering", () => {
    const a = canonicalizeToolCalls([
      {
        name: "edit",
        arguments: {
          path: "src/a.ts",
          options: { b: 2, a: 1, nested: [{ z: true, y: null }] },
        },
      },
    ]);
    const b = canonicalizeToolCalls([
      {
        name: "edit",
        arguments: {
          options: { nested: [{ y: null, z: true }], a: 1, b: 2 },
          path: "src/a.ts",
        },
      },
    ]);
    assert.equal(a, b);
    assert.equal(
      a,
      '[["edit",{"options":{"a":1,"b":2,"nested":[{"y":null,"z":true}]},"path":"src/a.ts"}]]',
    );
  });

  test("preserves array order, batch order, and omits undefined object keys", () => {
    assert.notEqual(
      canonicalizeToolCalls([{ name: "t", arguments: { arr: [1, 2] } }]),
      canonicalizeToolCalls([{ name: "t", arguments: { arr: [2, 1] } }]),
    );
    assert.notEqual(
      canonicalizeToolCalls([
        { name: "a", arguments: {} },
        { name: "b", arguments: {} },
      ]),
      canonicalizeToolCalls([
        { name: "b", arguments: {} },
        { name: "a", arguments: {} },
      ]),
    );
    assert.equal(
      canonicalizeToolCalls([
        { name: "t", arguments: { a: 1, extra: undefined } },
      ]),
      canonicalizeToolCalls([{ name: "t", arguments: { a: 1 } }]),
    );
  });

  test("handles circular references, shared DAG objects, and non-plain values safely", () => {
    const circular1: Record<string, unknown> = { b: 2, a: 1 };
    circular1.self = circular1;
    const circular2: Record<string, unknown> = { a: 1, b: 2 };
    circular2.self = circular2;
    const sig1 = canonicalizeToolCalls([{ name: "t", arguments: circular1 }]);
    const sig2 = canonicalizeToolCalls([{ name: "t", arguments: circular2 }]);
    assert.equal(sig1, sig2);
    assert.match(sig1, /\[Circular\]/);

    // Shared non-circular object should not be flagged as circular.
    const shared = { b: 2, a: 1 };
    assert.equal(
      canonicalizeToolCalls([
        { name: "t", arguments: { first: shared, second: shared } },
      ]),
      canonicalizeToolCalls([
        {
          name: "t",
          arguments: { second: { a: 1, b: 2 }, first: { b: 2, a: 1 } },
        },
      ]),
    );

    // Non-plain values (null-proto, Date, RegExp, bigint, Map, Set, throwing getter).
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.b = 2;
    nullProto.a = 1;
    assert.equal(
      canonicalizeToolCalls([{ name: "t", arguments: nullProto }]),
      canonicalizeToolCalls([{ name: "t", arguments: { a: 1, b: 2 } }]),
    );

    const weird: Record<string, unknown> = {
      d: new Date("2025-01-01T00:00:00.000Z"),
      re: /abc/gi,
      bi: 42n,
      m: new Map([
        ["k2", 2],
        ["k1", 1],
      ]),
      s: new Set(["b", "a"]),
      sparse: [1, , 3],
    };
    Object.defineProperty(weird, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter exploded");
      },
    });
    const weirdSig = canonicalizeToolCalls([{ name: "t", arguments: weird }]);
    assert.equal(typeof weirdSig, "string");
    assert.ok(weirdSig.length > 0);

    // Hostile Proxy that throws on ownKeys falls back safely without throwing.
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("ownKeys blocked");
        },
      },
    );
    const hostileSig = canonicalizeToolCalls([
      { name: "t", arguments: hostile as Record<string, unknown> },
    ]);
    assert.equal(typeof hostileSig, "string");
    assert.ok(hostileSig.startsWith("t:"));
  });
});

describe("LoopGuard", () => {
  const readA = [{ name: "read", arguments: { path: "a.txt" } }];
  const readB = [{ name: "read", arguments: { path: "b.txt" } }];
  const readC = [{ name: "read", arguments: { path: "c.txt" } }];

  test("exact repeats: 3 identical batches allowed before 4th warns, 2nd block stops", () => {
    const guard = new LoopGuard();

    // First block: calls 1..3 allow, call 4 warns.
    assert.deepEqual(guard.evaluateToolBatch(readA), { action: "allow" });
    assert.deepEqual(guard.evaluateToolBatch(readA), { action: "allow" });
    assert.deepEqual(guard.evaluateToolBatch(readA), { action: "allow" });

    const block1 = guard.evaluateToolBatch(readA);
    assert.equal(block1.action, "warn");
    if (block1.action !== "warn") return;
    assert.equal(block1.kind, "exact_repeat");
    assert.equal(block1.blocks, 1);
    assert.equal(
      block1.toolErrorMessage,
      "REPEATED_TOOL_CALL: identical call repeated without progress; change your approach.",
    );

    // Second block: calls 5..7 allow, call 8 stops.
    assert.deepEqual(guard.evaluateToolBatch(readA), { action: "allow" });
    assert.deepEqual(guard.evaluateToolBatch(readA), { action: "allow" });
    assert.deepEqual(guard.evaluateToolBatch(readA), { action: "allow" });

    const block2 = guard.evaluateToolBatch(readA);
    assert.equal(block2.action, "stop");
    if (block2.action !== "stop") return;
    assert.equal(block2.kind, "exact_repeat");
    assert.equal(block2.blocks, 2);
    assert.equal(
      block2.toolErrorMessage,
      "REPEATED_TOOL_CALL: identical call repeated without progress; change your approach.",
    );
  });

  test("exact repeat detection is insensitive to argument key ordering", () => {
    const guard = new LoopGuard();
    assert.deepEqual(
      guard.evaluateToolBatch([
        { name: "read", arguments: { path: "a.txt", offset: 10, limit: 50 } },
      ]),
      { action: "allow" },
    );
    assert.deepEqual(
      guard.evaluateToolBatch([
        { name: "read", arguments: { limit: 50, path: "a.txt", offset: 10 } },
      ]),
      { action: "allow" },
    );
    assert.deepEqual(
      guard.evaluateToolBatch([
        { name: "read", arguments: { offset: 10, limit: 50, path: "a.txt" } },
      ]),
      { action: "allow" },
    );
    const fourth = guard.evaluateToolBatch([
      { name: "read", arguments: { limit: 50, offset: 10, path: "a.txt" } },
    ]);
    assert.equal(fourth.action, "warn");
    if (fourth.action === "warn") {
      assert.equal(fourth.kind, "exact_repeat");
    }
  });

  test("detects period-2 oscillating cycles (A,B,A,B,A,B) and escalates to stop on 2nd block", () => {
    const guard = new LoopGuard();

    // First 5 calls allow; 6th completes 3 full cycles of [A, B].
    assert.deepEqual(guard.evaluateToolBatch(readA), { action: "allow" });
    assert.deepEqual(guard.evaluateToolBatch(readB), { action: "allow" });
    assert.deepEqual(guard.evaluateToolBatch(readA), { action: "allow" });
    assert.deepEqual(guard.evaluateToolBatch(readB), { action: "allow" });
    assert.deepEqual(guard.evaluateToolBatch(readA), { action: "allow" });

    const block1 = guard.evaluateToolBatch(readB);
    assert.equal(block1.action, "warn");
    if (block1.action !== "warn") return;
    assert.equal(block1.kind, "cycle_repeat");
    assert.equal(block1.blocks, 1);
    assert.equal(
      block1.toolErrorMessage,
      "REPEATED_TOOL_CALL: oscillating cycle of 2 tool calls repeated without progress; change your approach.",
    );

    // Second period-2 cycle triggers stop.
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(guard.evaluateToolBatch(i % 2 === 0 ? readA : readB), {
        action: "allow",
      });
    }
    const block2 = guard.evaluateToolBatch(readB);
    assert.equal(block2.action, "stop");
    if (block2.action !== "stop") return;
    assert.equal(block2.kind, "cycle_repeat");
    assert.equal(block2.blocks, 2);
    assert.equal(
      block2.toolErrorMessage,
      "REPEATED_TOOL_CALL: oscillating cycle of 2 tool calls repeated without progress; change your approach.",
    );
  });

  test("detects period-3 oscillating cycles (A,B,C,A,B,C,A,B,C) even after prior history", () => {
    const guard = new LoopGuard();

    // Fill history past the 18-entry window first.
    for (let i = 0; i < 20; i++) {
      assert.deepEqual(
        guard.evaluateToolBatch([
          { name: "read", arguments: { path: `pref-${i}.txt` } },
        ]),
        { action: "allow" },
      );
    }

    const seq = [readA, readB, readC];
    for (let i = 0; i < 8; i++) {
      assert.deepEqual(guard.evaluateToolBatch(seq[i % 3]), {
        action: "allow",
      });
    }

    const ninth = guard.evaluateToolBatch(readC);
    assert.equal(ninth.action, "warn");
    if (ninth.action !== "warn") return;
    assert.equal(ninth.kind, "cycle_repeat");
    assert.equal(ninth.blocks, 1);
    assert.equal(
      ninth.toolErrorMessage,
      "REPEATED_TOOL_CALL: oscillating cycle of 3 tool calls repeated without progress; change your approach.",
    );
  });

  test("does not false-trigger on distinct paginated reads, empty batches, or broken cycles", () => {
    const guard = new LoopGuard();

    // Empty batches always allow and do not mutate state.
    assert.deepEqual(guard.evaluateToolBatch([]), { action: "allow" });

    // Distinct paginated offset reads never trigger.
    for (let offset = 0; offset < 4000; offset += 100) {
      assert.deepEqual(
        guard.evaluateToolBatch([
          {
            name: "read",
            arguments: { path: "large.log", offset, limit: 100 },
          },
        ]),
        { action: "allow" },
      );
    }

    // Broken cycle A, B, A, B, C, A, B, A, B never triggers.
    for (const batch of [
      readA,
      readB,
      readA,
      readB,
      readC,
      readA,
      readB,
      readA,
      readB,
    ]) {
      assert.deepEqual(guard.evaluateToolBatch(batch), { action: "allow" });
    }
  });

  test("does not misclassify exact repeats as cycles when maxConsecutiveRepeats is higher", () => {
    const guard = new LoopGuard({
      maxConsecutiveRepeats: 10,
      maxCycleRepeats: 3,
    });
    for (let i = 0; i < 8; i++) {
      assert.deepEqual(guard.evaluateToolBatch(readA), { action: "allow" });
    }
  });

  test("enforces maxSteps budget and supports reset", () => {
    const unlimited = new LoopGuard();
    assert.deepEqual(unlimited.checkStepBudget(1), { action: "allow" });
    assert.deepEqual(unlimited.checkStepBudget(10_000), { action: "allow" });

    const bounded = new LoopGuard({ maxSteps: 5 });
    assert.deepEqual(bounded.checkStepBudget(1), { action: "allow" });
    assert.deepEqual(bounded.checkStepBudget(5), { action: "allow" });

    const over = bounded.checkStepBudget(6);
    assert.equal(over.action, "stop");
    if (over.action !== "stop") return;
    assert.equal(over.kind, "max_steps");
    assert.equal(over.blocks, 0);
    assert.equal(over.toolErrorMessage, undefined);
    assert.match(over.detail, /6/);
    assert.match(over.detail, /5/);

    // Trigger one warn block, reset, and verify fresh warn on next loop.
    for (let i = 0; i < 3; i++) bounded.evaluateToolBatch(readA);
    assert.equal(bounded.evaluateToolBatch(readA).action, "warn");
    bounded.reset();
    for (let i = 0; i < 3; i++) bounded.evaluateToolBatch(readA);
    const afterReset = bounded.evaluateToolBatch(readA);
    assert.equal(afterReset.action, "warn");
    if (afterReset.action === "warn") assert.equal(afterReset.blocks, 1);
  });

  test("detects A,A,B period-3 cycle and escalates mixed exact + cycle blocks to stop", () => {
    const guard = new LoopGuard();

    // Block 1 via exact repeat (warn).
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(guard.evaluateToolBatch(readA), { action: "allow" });
    }
    const firstBlock = guard.evaluateToolBatch(readA);
    assert.equal(firstBlock.action, "warn");
    if (firstBlock.action !== "warn") return;
    assert.equal(firstBlock.kind, "exact_repeat");
    assert.equal(firstBlock.blocks, 1);

    // Block 2 via A,A,B period-3 cycle (stop).
    const pattern = [readA, readA, readB];
    for (let i = 0; i < 8; i++) {
      assert.deepEqual(guard.evaluateToolBatch(pattern[i % 3]), {
        action: "allow",
      });
    }
    const secondBlock = guard.evaluateToolBatch(readB);
    assert.equal(secondBlock.action, "stop");
    if (secondBlock.action !== "stop") return;
    assert.equal(secondBlock.kind, "cycle_repeat");
    assert.equal(secondBlock.blocks, 2);
  });
});

describe("truncateToolOutput", () => {
  test("returns content unchanged when within or equal to byte limit", () => {
    assert.equal(truncateToolOutput("hello", 5), "hello");
    assert.equal(truncateToolOutput("hello", 100), "hello");
    assert.equal(truncateToolOutput("éé", 4), "éé");
    assert.equal(truncateToolOutput("", 0), "");
  });

  test("preserves head and tail with omission notice when over limit", () => {
    const body = `HEAD-MARK\n${"x".repeat(5000)}\nTAIL-MARK`;
    const out = truncateToolOutput(body, 1000);
    assert.ok(Buffer.byteLength(out, "utf8") <= 1000);
    assert.ok(out.startsWith("HEAD-MARK"));
    assert.ok(out.endsWith("TAIL-MARK"));
    assert.match(
      out,
      /\[OUTPUT_TRUNCATED: \d+ chars omitted from the middle\]/,
    );
  });

  test("respects UTF-8 byte boundaries for 2-, 3-, and 4-byte characters", () => {
    const cjk = `开头标记\n${"汉字内容".repeat(4000)}\n结尾标记`;
    const outCjk = truncateToolOutput(cjk, 1000);
    assert.ok(Buffer.byteLength(outCjk, "utf8") <= 1000);
    assert.ok(outCjk.startsWith("开头标记"));
    assert.ok(outCjk.endsWith("结尾标记"));
    assert.ok(!outCjk.includes("\uFFFD"));
    assert.match(
      outCjk,
      /\[OUTPUT_TRUNCATED: \d+ chars omitted from the middle\]/,
    );

    // Sweep limits across 4-byte emoji boundaries to ensure zero split codepoints.
    const emojis = "🚀🔥✨🎉".repeat(200);
    for (const limit of [81, 82, 83, 84, 85, 120, 121, 122, 123, 250, 501]) {
      const truncated = truncateToolOutput(emojis, limit);
      assert.ok(
        Buffer.byteLength(truncated, "utf8") <= limit,
        `byte length exceeded limit=${limit}`,
      );
      assert.ok(
        !truncated.includes("\uFFFD"),
        `corrupted UTF-8 replacement char at limit=${limit}`,
      );
    }
  });

  test("handles tiny limits <= 80 safely without splitting UTF-8 sequences", () => {
    assert.equal(truncateToolOutput("ééééé", 5), "éé");
    assert.ok(Buffer.byteLength(truncateToolOutput("ééééé", 5), "utf8") <= 5);

    assert.equal(truncateToolOutput("😀😀😀", 3), "");
    assert.equal(truncateToolOutput("😀😀😀", 4), "😀");
    assert.equal(truncateToolOutput("😀😀😀", 7), "😀");
    assert.equal(truncateToolOutput("😀😀😀", 8), "😀😀");

    const exact80 = truncateToolOutput("a".repeat(200), 80);
    assert.equal(exact80.length, 80);
    assert.doesNotMatch(exact80, /OUTPUT_TRUNCATED/);

    assert.equal(truncateToolOutput("abc", 0), "");
  });
});

describe("repairDanglingToolCalls", () => {
  test("fast path returns the exact same array reference when nothing is dangling", () => {
    const empty: Message[] = [];
    const emptyRes = repairDanglingToolCalls(empty);
    assert.equal(emptyRes.changed, false);
    assert.equal(emptyRes.messages, empty);

    const clean: Message[] = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "reading" }],
        toolCalls: [
          { id: "c1", name: "read", arguments: { path: "a.txt" } },
          { id: "c2", name: "read", arguments: { path: "b.txt" } },
        ],
      },
      { role: "tool", toolCallId: "c1", name: "read", content: "A" },
      { role: "tool", toolCallId: "c2", name: "read", content: "B" },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    const cleanRes = repairDanglingToolCalls(clean);
    assert.equal(cleanRes.changed, false);
    assert.equal(cleanRes.messages, clean);
  });

  test("fills missing synthetic results for partially answered batches", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        toolCalls: [
          { id: "c1", name: "read", arguments: { path: "a.txt" } },
          { id: "c2", name: "bash", arguments: { command: "ls" } },
          { id: "c3", name: "edit", arguments: { path: "c.txt" } },
        ],
      },
      { role: "tool", toolCallId: "c1", name: "read", content: "ok" },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ];

    const res = repairDanglingToolCalls(messages);
    assert.equal(res.changed, true);
    assert.notEqual(res.messages, messages);
    assert.equal(messages.length, 4); // input not mutated
    assert.equal(res.messages.length, 6);

    assert.deepEqual(res.messages[2], {
      role: "tool",
      toolCallId: "c1",
      name: "read",
      content: "ok",
    });
    assert.deepEqual(res.messages[3], {
      role: "tool",
      toolCallId: "c2",
      name: "bash",
      content: INTERRUPTED_TOOL_RESULT,
      isError: true,
    });
    assert.deepEqual(res.messages[4], {
      role: "tool",
      toolCallId: "c3",
      name: "edit",
      content: INTERRUPTED_TOOL_RESULT,
      isError: true,
    });
    assert.equal(res.messages[5].role, "user");
  });

  test("fills synthetic results for a fully dangling batch at end of history", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "start" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "running tools" }],
        toolCalls: [
          { id: "x1", name: "read", arguments: { path: "a.txt" } },
          { id: "x2", name: "bash", arguments: { command: "pwd" } },
        ],
      },
    ];

    const res = repairDanglingToolCalls(messages);
    assert.equal(res.changed, true);
    assert.equal(res.messages.length, 4);
    assert.deepEqual(res.messages[2], {
      role: "tool",
      toolCallId: "x1",
      name: "read",
      content: INTERRUPTED_TOOL_RESULT,
      isError: true,
    });
    assert.deepEqual(res.messages[3], {
      role: "tool",
      toolCallId: "x2",
      name: "bash",
      content: INTERRUPTED_TOOL_RESULT,
      isError: true,
    });
  });
});
