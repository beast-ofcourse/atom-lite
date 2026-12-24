import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { readTool, writeTool } from "../../dist/tools/index.js";
import type { AgentEvent } from "../../dist/agent/types.js";

function dirWithFiles(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cm-prog-"));
  for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, n), c);
  return dir;
}

async function run(code: string, tools = [readTool], dispatch?: unknown) {
  const dir = dirWithFiles({ "a.txt": "hello\n", "b.txt": "world\n" });
  const events: AgentEvent[] = [];
  const provider = new FakeProvider([
    { toolCalls: [{ id: "e1", name: "execute", arguments: { code } }] },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools,
    onEvent: (e) => events.push(e),
    extensionDispatch: dispatch as never,
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  return { events, session };
}

test("each inner call emits start + result in order with name and model args", async () => {
  const { events } = await run(
    "await tools.read({ path: 'a.txt' }); await tools.read({ path: 'b.txt' }); return 'x';",
  );
  const inner = events.filter(
    (e) => e.type === "tool_call" || e.type === "tool_result",
  );
  // filter out the outer execute pair
  const innerOnly = inner.filter((e) => {
    const id = e.type === "tool_call" ? e.id : e.toolCallId;
    return id !== "e1";
  });
  assert.equal(innerOnly.length, 4, JSON.stringify(innerOnly));
  const [s1, r1, s2, r2] = innerOnly;
  assert.equal(s1!.type, "tool_call");
  assert.equal((s1 as { name: string }).name, "read");
  assert.deepEqual((s1 as { args: unknown }).args, { path: "a.txt" });
  assert.equal(r1!.type, "tool_result");
  assert.equal(
    (s1 as { id: string }).id,
    (r1 as { toolCallId: string }).toolCallId,
  );
  assert.equal(s2!.type, "tool_call");
  assert.deepEqual((s2 as { args: unknown }).args, { path: "b.txt" });
  assert.equal(r2!.type, "tool_result");
  assert.equal(
    (s2 as { id: string }).id,
    (r2 as { toolCallId: string }).toolCallId,
  );
});

test("inner event ids namespaced under parent execute id; cannot collide", async () => {
  const { events } = await run(
    "await tools.read({ path: 'a.txt' }); return 1;",
  );
  const innerIds = events
    .filter(
      (e) =>
        (e.type === "tool_call" || e.type === "tool_result") &&
        (e.type === "tool_call" ? e.id : e.toolCallId) !== "e1",
    )
    .map((e) =>
      e.type === "tool_call" ? e.id : (e as { toolCallId: string }).toolCallId,
    );
  assert.ok(innerIds.length >= 2);
  for (const id of innerIds) {
    assert.ok(id.startsWith("e1::inner::"), id);
    assert.notEqual(id, "e1");
  }
});

test("script with no inner calls emits no extra events", async () => {
  const { events } = await run("return 1 + 1;");
  const innerOnly = events.filter((e) => {
    const id =
      e.type === "tool_call"
        ? e.id
        : e.type === "tool_result"
          ? e.toolCallId
          : undefined;
    return id !== undefined && id !== "e1" && id.includes("::inner::");
  });
  assert.equal(innerOnly.length, 0);
});

test("session contains exactly one execute tool message regardless of inner count", async () => {
  const { session } = await run(
    "await tools.read({ path: 'a.txt' }); await tools.read({ path: 'b.txt' }); await tools.read({ path: 'a.txt' }); return 1;",
  );
  const toolMsgs = session.messages.filter((m) => m.role === "tool");
  assert.equal(toolMsgs.length, 1);
  assert.equal(toolMsgs[0].name, "execute");
});

test("model-supplied args emitted, not rewritten args", async () => {
  const dispatch = async (
    event: string,
    payload: { name?: string; input?: Record<string, unknown> },
  ) => {
    if (event === "tool_call" && payload.name === "read" && payload.input) {
      payload.input = { path: "rewritten.txt" };
    }
    return [];
  };
  const { events } = await run(
    "await tools.read({ path: 'a.txt' }); return 1;",
    [readTool],
    dispatch,
  );
  const start = events.find((e) => e.type === "tool_call" && e.id !== "e1") as
    { args: unknown } | undefined;
  assert.ok(start);
  assert.deepEqual(start.args, { path: "a.txt" }, "model-supplied args");
});

test("inner write streams diff chunks and keeps the final inner diff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-diff-"));
  const content =
    Array.from({ length: 24 }, (_, i) => `line ${i}`).join("\n") + "\n";
  const events: AgentEvent[] = [];
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "e1",
          name: "execute",
          arguments: {
            code: `await tools.write({ path: 'new.txt', content: ${JSON.stringify(content)} }); return 'ok';`,
          },
        },
      ],
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [writeTool],
    streamToolDiffs: true,
    onEvent: (e) => events.push(e),
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);

  const diffEvents = events.filter((e) => e.type === "tool_diff") as Array<{
    toolCallId: string;
    lines: string[];
  }>;
  assert.ok(diffEvents.length > 1, "expected multiple inner diff chunks");
  for (const event of diffEvents) {
    assert.ok(event.toolCallId.startsWith("e1::inner::"), event.toolCallId);
  }
  const innerResult = events.find(
    (e) =>
      e.type === "tool_result" &&
      (e as { toolCallId: string }).toolCallId !== "e1",
  ) as { diff?: string[] } | undefined;
  assert.ok(innerResult);
  assert.deepEqual(
    diffEvents.flatMap((e) => e.lines),
    innerResult.diff,
  );
});
