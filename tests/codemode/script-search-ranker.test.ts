// Contract: Code Mode script search() uses the same BM25 ranker and ordering
// as tool_search (exact local name first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { readTool } from "../../dist/tools/index.js";
import type { Tool } from "../../dist/tools/types.js";

function fakeTool(name: string, description: string): Tool {
  return {
    definition: {
      name,
      description,
      parameters: { type: "object", properties: {} },
    },
    execute: async (call) => ({
      toolCallId: call.id,
      name,
      content: `${name} ok`,
    }),
  };
}

test("script search() ranks an exact local name first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "script-search-rank-"));
  writeFileSync(join(dir, "a.txt"), "hello\n");
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "e1",
          name: "execute",
          arguments: {
            code: 'const r = await search("thread_read"); return r.items.map((i) => i.path);',
          },
        },
      ],
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [
      readTool,
      fakeTool("mcp__app__thread_read", "Read one thread"),
      fakeTool("mcp__app__thread_list", "List threads"),
    ],
    codeMode: { mode: "execute" },
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  const toolResult = session.messages.find(
    (message) => message.role === "tool" && message.name === "execute",
  );
  assert.ok(toolResult && toolResult.role === "tool");
  const paths = JSON.parse(toolResult.content) as string[];
  assert.equal(paths[0], "tools.mcp.app.thread_read");
});
