import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { readTool } from "../../dist/tools/index.js";

async function runScript(
  code: string,
  opts: { codeMode?: any } = {},
): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "cm-honest-"));
  const provider = new FakeProvider([
    { toolCalls: [{ id: "e1", name: "execute", arguments: { code } }] },
    { text: "done" },
  ]);
  const rt = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool],
    codeMode: opts.codeMode,
  });
  const session = new InMemorySession("s", dir);
  await rt.runAgentTurn("go", session, new AbortController().signal);
  const toolResult = session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  );
  assert.ok(toolResult, "no execute result");
  return toolResult.content;
}

test("a clean script returns exactly the final value", async () => {
  const out = await runScript("return 42;");
  assert.equal(out, "42");
});

test("a clean script with no warnings or logs returns exactly the final value", async () => {
  const out = await runScript("const x = 1; return { x };");
  assert.equal(out, JSON.stringify({ x: 1 }));
});

test("an unhandled promise rejection surfaces as a visible warning", async () => {
  const out = await runScript("Promise.reject(new Error('boom')); return 1;");
  assert.ok(/warning/i.test(out), out);
  assert.ok(/boom/.test(out), out);
  assert.ok(out.startsWith("1"), out);
});

test("a wrong tool path shows the runtime suggestion in result text", async () => {
  const out = await runScript("return await tools.READ({ path: 'a' });");
  assert.ok(/Unknown tool/i.test(out), out);
  assert.ok(/Suggestions:/.test(out), out);
  assert.ok(/tools\.read/.test(out), out);
});

test("a truncated value states the byte limit in text and keeps truncation flag", async () => {
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "e1",
          name: "execute",
          arguments: { code: "return 'x'.repeat(10000);" },
        },
      ],
    },
    { text: "done" },
  ]);
  const dir = mkdtempSync(join(tmpdir(), "cm-honest-"));
  const rt = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool],
    codeMode: { maxOutputBytes: 1000 },
  });
  const session = new InMemorySession("s", dir);
  await rt.runAgentTurn("go", session, new AbortController().signal);
  const toolResult = session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  );
  assert.ok(toolResult);
  assert.ok(/truncated/i.test(toolResult.content), toolResult.content);
  assert.ok(/1000/.test(toolResult.content), toolResult.content);
});
