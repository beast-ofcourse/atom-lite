import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { Tool } from "../../dist/tools/types.js";

function dir(): string {
  const d = mkdtempSync(join(tmpdir(), "cm-path-"));
  writeFileSync(join(d, "a.txt"), "hello\n");
  return d;
}

function makeTool(name: string, body: string): Tool {
  return {
    definition: {
      name,
      description: name,
      parameters: { type: "object", properties: {} },
    },
    async execute(call) {
      return { toolCallId: call.id, name, content: body };
    },
  };
}

async function runScript(code: string, tools: Tool[]) {
  const d = dir();
  const provider = new FakeProvider([
    { toolCalls: [{ id: "e1", name: "execute", arguments: { code } }] },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({ provider, workspace: d, tools });
  const session = new InMemorySession("s1", d);
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  return session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  )!;
}

test("tool and deeper path sharing prefix both callable, either registration order", async () => {
  const server = makeTool("mcp", "server-level");
  const nested = makeTool("mcp__demo__read", "nested");
  const code =
    "const a = await tools.mcp({}); const b = await tools.mcp.demo.read({}); return [a, b];";
  for (const order of [
    [server, nested],
    [nested, server],
  ]) {
    const msg = await runScript(code, order);
    assert.equal(msg.isError, false, msg.content);
    assert.deepEqual(
      JSON.parse(msg.content),
      ["server-level", "nested"],
      msg.content,
    );
  }
});

test("dotted names and double-underscore names produce documented namespace path", async () => {
  const dotted = makeTool("a.b.c", "dotted");
  const underscored = makeTool("x__y__z", "underscored");
  const msg = await runScript(
    "const a = await tools.a.b.c({}); const b = await tools.x.y.z({}); return [a, b];",
    [dotted, underscored],
  );
  assert.equal(msg.isError, false, msg.content);
  assert.deepEqual(JSON.parse(msg.content), ["dotted", "underscored"]);
});

test("unknown tool path fails before any inner tool executes; no side effect", async () => {
  let ran = 0;
  const sideEffect: Tool = {
    definition: {
      name: "sideEffect",
      description: "s",
      parameters: { type: "object", properties: {} },
    },
    async execute(call) {
      ran++;
      return { toolCallId: call.id, name: "sideEffect", content: "ran" };
    },
  };
  const msg = await runScript(
    "await tools.sideEffect({}); await tools.nope({}); return 'ok';",
    [sideEffect],
  );
  assert.equal(msg.isError, true);
  assert.equal(ran, 0, "no inner tool executed");
  assert.match(msg.content, /nope/, "names the unknown path");
  assert.match(msg.content, /sideEffect/, "suggests a real path");
});

test("unknown-path failure names path and suggests a real one", async () => {
  const msg = await runScript("return await tools.rad({ path: 'a.txt' });", [
    makeTool("read", "x"),
  ]);
  assert.equal(msg.isError, true);
  assert.match(msg.content, /Unknown tool/i);
  assert.match(msg.content, /rad/, "names the unknown path");
  assert.match(msg.content, /read/, "suggests a real one");
});
