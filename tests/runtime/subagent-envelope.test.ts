import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatSubagentCompletionNotice,
  type SubagentEnvelope,
} from "../../dist/runtime/subagent-envelope.js";

function envelope(overrides: Partial<SubagentEnvelope> = {}): SubagentEnvelope {
  return {
    taskId: "bg-1",
    status: "completed",
    agent: "worker",
    model: "fake-model",
    isolation: "readonly",
    summary: "done",
    verified: false,
    checks: [],
    evidence: { commands: [], changedFiles: [] },
    usage: { input: 0, output: 0, total: 0 },
    ...overrides,
  };
}

const firstLine =
  "[background task completed] Task bg-1 (subagent) finished with status completed: " +
  "agent=worker, verification=unverified, changedFiles=0, worktree=none. " +
  "Use the task tool (status/output/wait) for the envelope; apply or discard a pending worktree explicitly.";

test("completion notice keeps the legacy first line for single-round envelopes", () => {
  assert.equal(formatSubagentCompletionNotice("bg-1", envelope()), firstLine);
});

test("completion notice appends round, child session id, and bounded last text", () => {
  const notice = formatSubagentCompletionNotice(
    "bg-1",
    envelope({
      round: 2,
      childSessionId: "child-1",
      childLastText: "hello\nworld",
    }),
  );
  assert.ok(notice.startsWith(firstLine));
  assert.match(notice, /\nround=2\n/);
  assert.match(notice, /\nchildSessionId=child-1\n/);
  assert.ok(notice.endsWith("\nLast text:\nhello\nworld"));

  const long = formatSubagentCompletionNotice(
    "bg-1",
    envelope({
      round: 2,
      childSessionId: "child-1",
      childLastText: "x".repeat(20_000),
    }),
  );
  assert.ok(long.length < 5000, `notice not bounded: ${long.length}`);
  assert.match(long, /\[excerpt truncated\]$/);
});
