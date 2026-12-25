import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  BackgroundTaskManager,
  createTaskStore,
} from "../../dist/runtime/background-tasks.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("job lifetime independent of foreground wait; runs until script ends", async () => {
  const btm = new BackgroundTaskManager();
  let finish!: (s: string) => void;
  const gate = new Promise<string>((r) => {
    finish = r;
  });
  const job = btm.startJob({
    kind: "codemode",
    command: "Code Mode script",
    recovery: { kind: "codemode", id: "pending", params: { code: "..." } },
    run: () => gate,
  });
  // far longer than any foreground wait; no wall-clock kill arms
  await sleep(50);
  assert.equal(btm.get(job.id)!.status, "running");
  finish("ok");
  const task = await btm.wait(job.id, 1000);
  assert.equal(task!.status, "completed");
});

test("cancelling a job stops the script and records cancellation", async () => {
  const btm = new BackgroundTaskManager();
  let cancelled = false;
  let stop!: () => void;
  const stopped = new Promise<void>((r) => {
    stop = r;
  });
  const job = btm.startJob({
    kind: "codemode",
    command: "Code Mode script",
    cancel: () => {
      cancelled = true;
      stop();
    },
    run: async () => {
      await stopped;
      throw new Error("aborted");
    },
  });
  const result = btm.cancel(job.id);
  assert.equal(result!.status, "cancelled");
  assert.equal(cancelled, true, "job cancel called");
  await sleep(5);
  assert.equal(btm.get(job.id)!.status, "cancelled", "cancellation recorded");
});

test("simulated restart: running job is lost, record intact, never replayed, output readable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-store-"));
  const store = createTaskStore("cm-restart", dir);
  const mgr1 = new BackgroundTaskManager();
  mgr1.setStore(store);

  let runCalls = 0;
  const job = mgr1.startJob({
    kind: "codemode",
    command: "Code Mode script",
    recovery: { kind: "codemode", id: "pending", params: { code: "return 1" } },
    run: () => {
      runCalls++;
      return new Promise<string>(() => {});
    }, // never settles
  });
  await sleep(5); // let startJob invoke run once
  // persisted record is "running"; capture intact fields
  const persisted = store.load().find((t) => t.id === job.id)!;
  assert.equal(persisted.status, "running");

  // restart: fresh manager reads the same store; no Code Mode re-execution
  let replayed = false;
  const mgr2 = new BackgroundTaskManager();
  mgr2.registerRecovery("codemode", async () => {
    replayed = true;
    return "x";
  });
  mgr2.setStore(store);

  const restored = mgr2.get(job.id)!;
  assert.equal(restored.status, "lost", "reported as lost, not resumed");
  assert.equal(restored.error, "PROCESS_LOST_ON_RESTART");
  assert.equal(restored.id, job.id, "task record intact");
  assert.equal(restored.command, persisted.command);
  assert.deepEqual(restored.recovery, persisted.recovery);
  assert.equal(runCalls, 1, "script not re-executed on startup");
  assert.equal(replayed, false, "no Code Mode replay registered/used");

  // task surface can still inspect + read captured output
  const reloaded = store.load().find((t) => t.id === job.id)!;
  assert.equal(reloaded.status, "lost");
  assert.ok(reloaded.outputPath, "output path intact");
  const output = readFileSync(reloaded.outputPath!, "utf8");
  assert.equal(typeof output, "string", "captured output readable after loss");

  // still inspectable through the manager (task tool reads this)
  assert.equal(mgr2.get(job.id)!.status, "lost");
});

test("capacity-enforced Code Mode jobs respect the background cap", async () => {
  const btm = new BackgroundTaskManager({ maxConcurrent: 1 });
  const gate = new Promise<string>(() => {});
  const first = btm.startJob({
    kind: "codemode",
    enforceCapacity: true,
    run: () => gate,
  });
  assert.throws(
    () =>
      btm.startJob({
        kind: "codemode",
        enforceCapacity: true,
        run: () => gate,
      }),
    /too many background tasks/,
  );
  const internal = btm.startJob({
    kind: "codemode",
    run: () => gate,
  });
  assert.equal(first.status, "running");
  assert.equal(internal.status, "running");
  btm.cancelAll();
});
