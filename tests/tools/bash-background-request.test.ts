import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashTool } from "../../dist/tools/index.js";
import { BackgroundTaskManager } from "../../dist/runtime/background-tasks.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("user background request hands off a running bash tool call with an explicit hint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bash-bg-"));
  const mgr = new BackgroundTaskManager();
  let handoff: (() => boolean) | undefined;
  const live: string[] = [];
  const execute = bashTool.execute(
    {
      id: "c1",
      name: "bash",
      arguments: {
        command: `node -e "console.log('phase1'); setTimeout(()=>console.log('phase2'), 200)"`,
      },
    },
    {
      workspace: dir,
      signal: new AbortController().signal,
      registerForegroundShell: (fn) => {
        handoff = fn;
        return () => {
          if (handoff === fn) handoff = undefined;
        };
      },
      adoptForegroundShell: (command, child, priorOutput, startedAt) =>
        mgr.adopt(command, child, priorOutput, startedAt),
      onToolOutput: (_call, _stream, text) => live.push(text),
    },
  );
  const deadline = Date.now() + 2000;
  while (
    (!handoff || !live.join("").includes("phase1")) &&
    Date.now() < deadline
  ) {
    await sleep(10);
  }
  assert.ok(handoff, "handoff registered");
  assert.match(live.join(""), /phase1/);
  assert.equal(handoff!(), true);
  assert.equal(handoff, undefined, "finish unregisters handoff");

  const result = await execute;
  assert.notEqual(result.isError, true);
  const payload = JSON.parse(result.content);
  assert.equal(payload.backgrounded, true);
  assert.equal(payload.backgrounded_by, "user");
  assert.equal(payload.status, "running");
  assert.equal(payload.timed_out, undefined);
  assert.match(
    payload.notice,
    /The user moved this command to the background\. Do not start another copy\./,
  );

  const done = await mgr.wait(payload.task_id, 5000);
  assert.equal(done?.status, "completed");
  assert.match(done?.output ?? "", /phase1/);
  assert.match(done?.output ?? "", /phase2/);
});

test("abort still kills a foreground bash call instead of adopting it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bash-bg-abort-"));
  const mgr = new BackgroundTaskManager();
  const controller = new AbortController();
  let handoff: (() => boolean) | undefined;
  let unregistered = false;
  let adoptCalls = 0;
  const execute = bashTool.execute(
    {
      id: "c2",
      name: "bash",
      arguments: {
        command: `node -e "process.on('SIGTERM',()=>{}); setInterval(()=>{},50)"`,
      },
    },
    {
      workspace: dir,
      signal: controller.signal,
      registerForegroundShell: (fn) => {
        handoff = fn;
        return () => {
          unregistered = true;
          if (handoff === fn) handoff = undefined;
        };
      },
      adoptForegroundShell: () => {
        adoptCalls++;
        throw new Error("unexpected adoption");
      },
    },
  );
  const deadline = Date.now() + 2000;
  while (!handoff && Date.now() < deadline) await sleep(10);
  assert.ok(handoff, "handoff registered");
  const captured = handoff;
  controller.abort();
  assert.equal(unregistered, true, "abort unregisters the handoff");
  assert.equal(handoff, undefined);
  assert.equal(captured!(), false, "racing handoff is refused after abort");

  const result = await execute;
  assert.equal(result.isError, true);
  assert.match(result.content, /cancelled: true/);
  assert.equal(adoptCalls, 0);
  assert.equal(mgr.list().length, 0);
});
