import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { bashTool, readTool, writeTool } from "../../dist/tools/index.js";

function dirWithFiles(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cm-plan-"));
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(dir, name), content);
  return dir;
}

async function runScript(
  mode: "plan" | "yolo",
  code: string,
  tools = [readTool, writeTool],
  codeModeMode?: string,
) {
  const dir = dirWithFiles({ "a.txt": "hello\n" });
  const provider = new FakeProvider([
    { toolCalls: [{ id: "e1", name: "execute", arguments: { code } }] },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools,
    mode,
    ...(codeModeMode ? { codeMode: { mode: codeModeMode as any } } : {}),
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  const execMsg = session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  );
  return { dir, execMsg };
}

test("plan mode: read-only script succeeds", async () => {
  const { execMsg } = await runScript(
    "plan",
    "const r = await tools.read({ path: 'a.txt' }); return r;",
  );
  assert.ok(execMsg, "execute tool message recorded");
  assert.equal(execMsg!.isError, false);
  assert.match(execMsg!.content, /hello/);
});

test("plan mode: mutating inner call is refused, names tool, explains switch, fails script", async () => {
  const { dir, execMsg } = await runScript(
    "plan",
    "await tools.read({ path: 'a.txt' }); await tools.write({ path: 'b.txt', content: 'x' }); return 'ok';",
  );
  assert.equal(execMsg!.isError, true);
  const content = execMsg!.content;
  assert.match(content, /Plan mode is active/);
  assert.match(content, /"write"/, "names the blocked tool");
  assert.match(content, /yolo/, "explains how to switch modes");
  assert.equal(existsSync(join(dir, "b.txt")), false, "write never ran");
});

test("plan mode: inner bash call runs (shell admitted)", async () => {
  const { execMsg } = await runScript(
    "plan",
    "const r = await tools.bash({ command: 'echo inner-bash' }); return r;",
    [readTool, writeTool, bashTool],
  );
  assert.ok(execMsg, "execute tool message recorded");
  assert.equal(execMsg!.isError, false);
  assert.match(execMsg!.content, /inner-bash/);
});

test("plan mode + hybrid: script read succeeds, script write refused", async () => {
  const readOnly = await runScript(
    "plan",
    "const r = await tools.read({ path: 'a.txt' }); return r;",
    [readTool, writeTool],
    "hybrid",
  );
  assert.equal(readOnly.execMsg!.isError, false);
  assert.match(readOnly.execMsg!.content, /hello/);

  const mutating = await runScript(
    "plan",
    "await tools.write({ path: 'b.txt', content: 'x' }); return 'ok';",
    [readTool, writeTool],
    "hybrid",
  );
  assert.equal(mutating.execMsg!.isError, true);
  assert.match(mutating.execMsg!.content, /Plan mode is active/);
  assert.equal(existsSync(join(mutating.dir, "b.txt")), false);
});

test("yolo mode: read and write scripts behave as today", async () => {
  const readOnly = await runScript(
    "yolo",
    "const r = await tools.read({ path: 'a.txt' }); return r;",
  );
  assert.equal(readOnly.execMsg!.isError, false);
  assert.match(readOnly.execMsg!.content, /hello/);

  const mutating = await runScript(
    "yolo",
    "await tools.write({ path: 'b.txt', content: 'x' }); return 'ok';",
  );
  assert.equal(mutating.execMsg!.isError, false);
  assert.equal(
    readFileSync(join(mutating.dir, "b.txt"), "utf8"),
    "x",
    "write ran in yolo",
  );
});
