// Contract: a scripted multi-step tool turn keeps the provider-bound prefix
// stable between steps (no prefix drift; each step's leading messages equal the
// prior request's cached prefix) and the runtime's cumulative/last-step cache
// share equals cacheRead / (input + cacheRead + cacheWrite) * 100.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { ModelRequest } from "../../dist/types.js";
import type { UsageRecord } from "../../dist/usage/ledger.js";

const noopTool = {
  definition: { name: "noop", description: "noop", parameters: {} },
  execute: async () => ({
    toolCallId: "call-1",
    name: "noop",
    content: "tool output",
  }),
};

test("a scripted multi-step tool turn keeps the prefix stable and the cache share honest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "prefix-stability-"));
  const requests: ModelRequest[] = [];
  const records: UsageRecord[] = [];
  const provider = new FakeProvider([], {
    respond: (request) => {
      requests.push(request);
      if (requests.length === 1) {
        return {
          toolCalls: [{ id: "call-1", name: "noop", arguments: {} }],
          usage: { input: 0, cacheRead: 0, cacheWrite: 1000, output: 5 },
        };
      }
      return {
        text: "done",
        usage: { input: 0, cacheRead: 1000, cacheWrite: 0, output: 7 },
      };
    },
  });
  const runtime = new AgentRuntime({
    provider,
    model: "regression-model",
    workspace: dir,
    tools: [noopTool],
    codeMode: { enabled: false },
    usageLedger: { record: (record) => records.push(record) },
  });
  const session = new InMemorySession("sess-prefix", dir);

  const answer = await runtime.runAgentTurn(
    "question",
    session,
    new AbortController().signal,
  );

  assert.equal(answer, "done");
  assert.equal(requests.length, 2);
  assert.deepEqual(
    requests[1].messages.slice(0, requests[0].messages.length),
    requests[0].messages,
    "each step's leading messages equal the prior request's cached prefix",
  );
  assert.equal(records.length, 2);
  assert.equal(records[0].prefix?.changed, false);
  assert.equal(records[1].prefix?.changed, false);
  assert.equal(records[1].cacheMiss, undefined);

  const cumulative = runtime.getCumulativeUsage();
  assert.equal(cumulative.cacheHitRate, 100);
  assert.equal(cumulative.cumulativeCacheHitRate, 50);
});
