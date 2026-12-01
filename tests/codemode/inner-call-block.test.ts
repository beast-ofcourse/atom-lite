import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { Tool } from "../../dist/tools/types.js";

interface DispatchEvent {
  type: string;
  name?: string;
  input?: Record<string, unknown>;
}

function harness(
  dispatch: (event: string, payload: DispatchEvent) => Promise<unknown[]>,
) {
  const dir = mkdtempSync(join(tmpdir(), "cm-block-"));
  let readCount = 0;
  let observedInput: Record<string, unknown> | undefined;
  const readTool: Tool = {
    definition: {
      name: "read",
      description: "read",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
    async execute(call) {
      readCount++;
      observedInput = call.arguments;
      return { toolCallId: call.id, name: "read", content: "file-content" };
    },
  };
  const make = (code: string) => {
    const provider = new FakeProvider([
      { toolCalls: [{ id: "e1", name: "execute", arguments: { code } }] },
      { text: "done" },
    ]);
    return new AgentRuntime({
      provider,
      workspace: dir,
      tools: [readTool],
      extensionDispatch: dispatch as never,
    });
  };
  return {
    dir,
    make,
    counts: () => ({ readCount, observedInput }),
  };
}

async function runScript(runtime: AgentRuntime, dir: string, code: string) {
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  return session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  )!;
}

test("extension blocking a read blocks script inner call; tool never executes; script fails with block reason", async () => {
  const h = harness(async (event, payload) => {
    if (event === "tool_call" && payload.name === "read") {
      return [{ block: true }];
    }
    return [];
  });
  const msg = await runScript(
    h.make("return await tools.read({ path: 'a.txt' });"),
    h.dir,
    "",
  );
  assert.equal(msg.isError, true, msg.content);
  assert.match(msg.content, /blocked by extension/, msg.content);
  assert.equal(h.counts().readCount, 0, "no observable effect");
});

test("extension block reason string is surfaced", async () => {
  const h = harness(async (event, payload) => {
    if (event === "tool_call" && payload.name === "read") {
      return [{ block: "policy forbids reads" }];
    }
    return [];
  });
  const msg = await runScript(
    h.make("return await tools.read({ path: 'a.txt' });"),
    h.dir,
    "",
  );
  assert.equal(msg.isError, true);
  assert.match(msg.content, /policy forbids reads/, msg.content);
  assert.equal(h.counts().readCount, 0);
});

test("input rewriting by handler still reaches inner tool", async () => {
  const h = harness(async (event, payload) => {
    if (event === "tool_call" && payload.name === "read") {
      return [{ input: { path: "rewritten.txt" } }];
    }
    return [];
  });
  const msg = await runScript(
    h.make("return await tools.read({ path: 'original.txt' });"),
    h.dir,
    "",
  );
  assert.equal(msg.isError, false, msg.content);
  assert.deepEqual(h.counts().observedInput, { path: "rewritten.txt" });
});

test("in-place payload mutation rewriting reaches inner tool", async () => {
  const h = harness(async (event, payload) => {
    if (event === "tool_call" && payload.name === "read" && payload.input) {
      payload.input = { ...payload.input, path: "mutated.txt" };
    }
    return [];
  });
  const msg = await runScript(
    h.make("return await tools.read({ path: 'original.txt' });"),
    h.dir,
    "",
  );
  assert.equal(msg.isError, false, msg.content);
  assert.deepEqual(h.counts().observedInput, { path: "mutated.txt" });
});
