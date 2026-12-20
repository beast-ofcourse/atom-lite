import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { ModelRequest } from "../../dist/types.js";

function capture() {
  const requests: ModelRequest[] = [];
  const provider = new FakeProvider([{ text: "done" }], {
    respond: (request) => {
      requests.push(request);
      return undefined;
    },
  });
  const budgetLines = () =>
    requests.flatMap((request) =>
      request.messages
        .filter((message) => message.role === "system")
        .map((message) =>
          typeof message.content === "string"
            ? message.content
            : (message.content ?? [])
                .map((part) => (part.type === "text" ? part.text : ""))
                .join(""),
        )
        .filter((text) => text.includes("Time budget:")),
    );
  return { provider, requests, budgetLines };
}

async function run(runtime: AgentRuntime, dir: string): Promise<void> {
  await runtime.runAgentTurn(
    "hi",
    new InMemorySession("s", dir),
    new AbortController().signal,
  );
}

test("no time-budget reminder without a budget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "time-"));
  const { provider, requests, budgetLines } = capture();
  await run(new AgentRuntime({ provider, workspace: dir, tools: [] }), dir);
  assert.equal(requests.length, 1);
  assert.deepEqual(budgetLines(), []);
});

test("the remaining-time reminder is sent with every request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "time-"));
  const { provider, budgetLines } = capture();
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [],
    timeBudgetSec: 900,
  });
  await run(runtime, dir);
  assert.equal(budgetLines().length, 1);
  assert.match(
    budgetLines()[0],
    /^Time budget: \d+s of 900s remaining\. Deliver a working result before the budget runs out\.$/,
  );
});

test("a nearly spent budget asks the agent to stop exploring", async () => {
  const dir = mkdtempSync(join(tmpdir(), "time-"));
  const { provider, budgetLines } = capture();
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [],
    timeBudgetSec: 1,
  });
  await run(runtime, dir);
  assert.match(budgetLines()[0], /nearly spent: stop exploring/);
});
