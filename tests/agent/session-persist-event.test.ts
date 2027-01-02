import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";

test("a failed session flush at the end of a turn emits a user-visible error event", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-persist-event-"));
  const events: any[] = [];
  const runtime = new AgentRuntime({
    provider: new FakeProvider([{ text: "done" }]),
    workspace,
    tools: [],
    onEvent: (event) => events.push(event),
  });
  const session = new InMemorySession("s1", workspace, "fake");
  session.flush = async () => {
    throw new Error("disk full");
  };
  const result = await runtime.runAgentTurn(
    "hello",
    session,
    new AbortController().signal,
  );
  assert.equal(result, "done");
  assert.ok(
    events.some(
      (event) =>
        event.type === "error" &&
        /session persist failed: disk full/.test(event.message),
    ),
    JSON.stringify(events),
  );
});
