import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashTool, createBashTool } from "../../dist/tools/index.js";
import { createLiveShellConfig } from "../../dist/security/process.js";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";

function ctx(workspace: string, extra: Record<string, unknown> = {}) {
  return { workspace, signal: new AbortController().signal, ...extra };
}

test("bash tool applies shellCommandPrefix from context", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const r = await bashTool.execute(
    { id: "1", name: "bash", arguments: { command: "echo $FOO" } },
    ctx(dir, { shell: { shellCommandPrefix: "export FOO=bar" } }),
  );
  assert.ok(!r.isError, r.content);
  assert.match(r.content, /stdout:\nbar/);
});

test("bash result metadata identifies the shell that ran the command", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const script = join(dir, "myshell");
  writeFileSync(script, '#!/bin/sh\nexec /bin/sh "$@"\n');
  chmodSync(script, 0o755);
  const r = await bashTool.execute(
    { id: "1", name: "bash", arguments: { command: "echo hi" } },
    ctx(dir, { shell: { shellPath: script } }),
  );
  assert.ok(!r.isError, r.content);
  assert.match(r.content, /^shell: myshell$/m);
});

test("bash tool reports a missing configured shell as an error result", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const missing = "/nonexistent/atom-shell-xyz";
  const r = await bashTool.execute(
    { id: "1", name: "bash", arguments: { command: "echo hi" } },
    ctx(dir, { shell: { shellPath: missing } }),
  );
  assert.equal(r.isError, true);
  assert.equal(
    r.content,
    `COMMAND_FAILED: Custom shell path not found: ${missing}`,
  );
});

test("bash tool runs through a configured custom shell", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const marker = join(dir, "marker.txt");
  const script = join(dir, "myshell");
  writeFileSync(
    script,
    `#!/bin/sh\necho ran >> ${marker}\nexec /bin/sh "$@"\n`,
  );
  chmodSync(script, 0o755);
  const r = await bashTool.execute(
    { id: "1", name: "bash", arguments: { command: "echo hello" } },
    ctx(dir, { shell: { shellPath: script } }),
  );
  assert.ok(!r.isError, r.content);
  assert.match(r.content, /hello/);
  assert.ok(existsSync(marker));
});

test("live shell config applies prefix changes on the next command", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  let stamp = "1";
  let settings = { shellCommandPrefix: "export FOO=first" };
  const tool = createBashTool(
    createLiveShellConfig(
      settings,
      () => stamp,
      () => settings,
    ),
  );
  const first = await tool.execute(
    { id: "1", name: "bash", arguments: { command: "echo $FOO" } },
    ctx(dir),
  );
  assert.match(first.content, /first/);
  settings = { shellCommandPrefix: "export FOO=second" };
  stamp = "2";
  const second = await tool.execute(
    { id: "2", name: "bash", arguments: { command: "echo $FOO" } },
    ctx(dir),
  );
  assert.match(second.content, /second/);
});

test("runtime applies live shell config changes on the next command", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  let stamp = "1";
  let settings = { shellCommandPrefix: "export FOO=first" };
  const live = createLiveShellConfig(
    settings,
    () => stamp,
    () => settings,
  );
  const provider = new FakeProvider([
    {
      toolCalls: [
        { id: "b1", name: "bash", arguments: { command: "echo $FOO" } },
      ],
    },
    { text: "done" },
    {
      toolCalls: [
        { id: "b2", name: "bash", arguments: { command: "echo $FOO" } },
      ],
    },
    { text: "done again" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [bashTool],
    shell: live,
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  const firstTool = session.messages.find((m) => m.role === "tool");
  assert.match(JSON.stringify(firstTool), /first/);
  settings = { shellCommandPrefix: "export FOO=second" };
  stamp = "2";
  await runtime.runAgentTurn("go again", session, new AbortController().signal);
  const toolMessages = session.messages.filter((m) => m.role === "tool");
  assert.match(JSON.stringify(toolMessages[1]), /second/);
});

test("bash tool description names the configured shell", () => {
  const tool = createBashTool({ shellPath: "/opt/shells/myshell-zsh" });
  assert.match(tool.definition.description, /myshell-zsh/);
  assert.doesNotMatch(bashTool.definition.description, /myshell-zsh/);
});

test("runtime passes shell prefix to the bash tool", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const provider = new FakeProvider([
    {
      toolCalls: [
        { id: "b1", name: "bash", arguments: { command: "echo $FOO" } },
      ],
    },
    { text: "done" },
  ]);
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [bashTool],
    shell: { shellCommandPrefix: "export FOO=bar" },
  });
  const session = new InMemorySession("s1", dir);
  await runtime.runAgentTurn("go", session, new AbortController().signal);
  const toolMessage = session.messages.find((m) => m.role === "tool");
  assert.match(JSON.stringify(toolMessage), /bar/);
});

test("bash tool declaration names the configured shell", () => {
  const tool = createBashTool({ shellPath: "/opt/shells/myshell-zsh" });
  assert.match(tool.definition.description, /myshell-zsh/);
});

test("background bash runs use the configured shell prefix", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const manager = new BackgroundTaskManager();
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: "echo $FOO", background: true },
    },
    ctx(dir, {
      backgroundTasks: manager,
      shell: { shellCommandPrefix: "export FOO=bar" },
    }),
  );
  assert.ok(!r.isError, r.content);
  const started = JSON.parse(r.content) as { task_id: string; command: string };
  assert.equal(started.command, "echo $FOO");
  const done = await manager.wait(started.task_id, 10000);
  assert.equal(done?.status, "completed", done?.output);
  assert.match(done?.output ?? "", /bar/);
});

test("BackgroundTaskManager shell option applies to background bash runs", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  const manager = new BackgroundTaskManager({
    shell: { shellCommandPrefix: "export FOO=ctor" },
  });
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: "echo $FOO", background: true },
    },
    ctx(dir, { backgroundTasks: manager }),
  );
  assert.ok(!r.isError, r.content);
  const started = JSON.parse(r.content) as { task_id: string };
  const done = await manager.wait(started.task_id, 10000);
  assert.equal(done?.status, "completed", done?.output);
  assert.match(done?.output ?? "", /ctor/);
});
