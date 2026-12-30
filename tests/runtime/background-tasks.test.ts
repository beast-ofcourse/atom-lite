// BackgroundTaskManager: the full bash background:true -> task pipeline.
// Integration-level: real child processes, short commands, bounded waits.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BackgroundTaskManager,
  createTaskStore,
} from "../../dist/runtime/background-tasks.js";
import { subagentViews } from "../../dist/runtime/subagent-view.js";
import {
  readSupervised,
  spawnSupervised,
  waitSupervised,
} from "../../dist/runtime/supervised-process.js";

const SHELL_ECHO = `node -e "process.stdout.write('bg-out');process.stderr.write('bg-err')"`;

test("start -> wait -> completed with collected output", async () => {
  const mgr = new BackgroundTaskManager();
  const t = mgr.start(SHELL_ECHO, process.cwd(), process.env);
  assert.equal(t.status, "running");
  const done = await mgr.wait(t.id, 10000);
  assert.ok(done);
  assert.equal(done.status, "completed");
  assert.equal(done.exitCode, 0);
  assert.match(done.output, /bg-out/);
  assert.match(done.output, /bg-err/);
});

test("get and output return the live record", async () => {
  const mgr = new BackgroundTaskManager();
  const t = mgr.start(
    `node -e "setTimeout(()=>{},50)"`,
    process.cwd(),
    process.env,
  );
  const live = mgr.get(t.id);
  assert.ok(live);
  assert.equal(live.status, "running");
  await mgr.wait(t.id, 10000);
  assert.equal(mgr.get(t.id)?.status, "completed");
});

test("unknown id returns undefined", async () => {
  const mgr = new BackgroundTaskManager();
  assert.equal(mgr.get("nope"), undefined);
  assert.equal(await mgr.wait("nope", 10), undefined);
});

test("concurrency cap rejects beyond 10 running tasks", async () => {
  const mgr = new BackgroundTaskManager();
  assert.equal(mgr.maxConcurrent, 10);
  const sleep = `node -e "setTimeout(()=>{},200)"`;
  const ids = [];
  for (let i = 0; i < 10; i++) {
    ids.push(mgr.start(sleep, process.cwd(), process.env).id);
  }
  assert.throws(() => mgr.start(sleep, process.cwd(), process.env), {
    message: /too many background tasks/,
  });
  for (const id of ids) mgr.cancel(id);
  // After cancellation the slots free up.
  await new Promise((r) => setTimeout(r, 50));
  const t = mgr.start(`echo ok`, process.cwd(), process.env);
  await mgr.wait(t.id, 10000);
  assert.equal(mgr.get(t.id)?.status, "completed");
});

test("maxConcurrent option sets the running job cap", async () => {
  const mgr = new BackgroundTaskManager({ maxConcurrent: 2 });
  let invoked = 0;
  mgr.registerProducer("subagent", async () => {
    invoked++;
    return new Promise<string>(() => {});
  });
  const first = mgr.startProducedJob("subagent");
  const second = mgr.startProducedJob("subagent");
  assert.throws(() => mgr.startProducedJob("subagent"), {
    message: /too many background tasks/,
  });
  assert.equal(invoked, 2, "rejected start never invokes the producer");
  mgr.cancel(first.id);
  const third = mgr.startProducedJob("subagent");
  assert.equal(mgr.get(second.id)?.status, "running");
  assert.equal(mgr.get(third.id)?.status, "running");
  mgr.cancelAll();
});

test("cancelAll stops every running task", async () => {
  const mgr = new BackgroundTaskManager();
  const sleep = `node -e "setInterval(()=>{},50)"`;
  const a = mgr.start(sleep, process.cwd(), process.env);
  const b = mgr.start(sleep, process.cwd(), process.env);
  const settled = mgr.cancelAll();
  assert.equal(settled.length, 2);
  assert.ok(settled.every((t) => t.status === "cancelled"));
  assert.deepEqual(mgr.list().filter((t) => t.status === "running").length, 0);
  assert.equal(a.id === b.id, false);
});

test("cancel terminates a running task", async () => {
  const mgr = new BackgroundTaskManager();
  const t = mgr.start(
    `node -e "setInterval(()=>{},50)"`,
    process.cwd(),
    process.env,
  );
  await new Promise((r) => setTimeout(r, 50));
  const after = mgr.cancel(t.id);
  assert.ok(after);
  assert.equal(after?.status, "cancelled");
  assert.equal(after?.signal, "SIGTERM");
  const done = await mgr.wait(t.id, 10000);
  assert.equal(done?.status, "cancelled");
});

test("wait resolves with the finished record when already done", async () => {
  const mgr = new BackgroundTaskManager();
  const t = mgr.start(`echo fast`, process.cwd(), process.env);
  await mgr.wait(t.id, 10000);
  const again = await mgr.wait(t.id, 10000);
  assert.equal(again?.status, "completed");
});

test("drainCompleted yields finished tasks and empties the queue", async () => {
  const mgr = new BackgroundTaskManager();
  const t = mgr.start(`echo drained`, process.cwd(), process.env);
  await mgr.wait(t.id, 10000);
  const drained = mgr.drainCompleted();
  assert.ok(drained.some((x) => x.id === t.id));
  assert.equal(mgr.drainCompleted().length, 0);
});

test("cancel settles to cancelled immediately and frees the slot", async () => {
  const mgr = new BackgroundTaskManager();
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    ids.push(
      mgr.start(`node -e "setInterval(()=>{},50)"`, process.cwd(), process.env)
        .id,
    );
  }
  const cancelled = mgr.cancel(ids[0]);
  assert.equal(cancelled?.status, "cancelled");
  assert.equal(cancelled?.signal, "SIGTERM");
  assert.ok(cancelled?.finishedAt);
  const immediate = await mgr.wait(ids[0], 1);
  assert.equal(immediate?.status, "cancelled");
  const replacement = mgr.start(`echo freed`, process.cwd(), process.env);
  assert.ok(replacement.id);
  for (const id of ids.slice(1)) mgr.cancel(id);
  mgr.cancel(replacement.id);
});

test("waitDetailed reports timedOut separately from completion", async () => {
  const mgr = new BackgroundTaskManager();
  const slow = mgr.start(
    `node -e "setTimeout(()=>{},300)"`,
    process.cwd(),
    process.env,
  );
  const timed = await mgr.waitDetailed(slow.id, 20);
  assert.equal(timed?.timedOut, true);
  assert.equal(timed?.task?.status, "running");
  const done = await mgr.waitDetailed(slow.id, 5000);
  assert.equal(done?.timedOut, false);
  assert.equal(done?.task?.status, "completed");
});

test("output file keeps the full stream when the preview is capped", async () => {
  const mgr = new BackgroundTaskManager();
  const t = mgr.start(
    `node -e "process.stdout.write('y'.repeat(40000))"`,
    process.cwd(),
    process.env,
  );
  const done = await mgr.wait(t.id, 10000);
  assert.equal(done?.truncated, true);
  assert.ok(done?.outputPath);
  assert.ok(done!.output.length < 40000);
  assert.equal(readFileSync(done!.outputPath!, "utf8").length, 40000);
});

test("adopt settles a child that exited before listeners attached", async () => {
  const mgr = new BackgroundTaskManager();
  const child = spawn(process.env.SHELL ?? "/bin/sh", ["-c", "echo early"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve) => child.once("exit", resolve));
  const task = mgr.adopt("early", child, "", Date.now());
  const done = await mgr.wait(task.id, 1000);
  assert.equal(done?.status, "completed");
});

test("adopt takes over a running process and captures later output", async () => {
  const mgr = new BackgroundTaskManager();
  const child = spawn(
    process.env.SHELL ?? "/bin/sh",
    ["-c", `node -e "setTimeout(()=>console.log('adopted'),80)"`],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const task = mgr.adopt("adopted command", child, "seed", Date.now());
  assert.equal(task.status, "running");
  assert.ok(task.outputPath);
  assert.match(readFileSync(task.outputPath!, "utf8"), /seed/);
  const done = await mgr.wait(task.id, 5000);
  assert.equal(done?.status, "completed");
  assert.match(done?.output ?? "", /adopted/);
  assert.match(readFileSync(done!.outputPath!, "utf8"), /adopted/);
});

test("adopt per-task completion overrides the global agent notification", async () => {
  const mgr = new BackgroundTaskManager();
  const globalSeen: string[] = [];
  const localSeen: string[] = [];
  mgr.setOnComplete((t) => globalSeen.push(t.id));
  const child = spawn(
    process.env.SHELL ?? "/bin/sh",
    ["-c", `node -e "setTimeout(()=>console.log('adopted-option'),40)"`],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const task = mgr.adopt("adopted option", child, "seed", Date.now(), {
    onComplete: (t) => localSeen.push(t.id),
  });
  const done = await mgr.wait(task.id, 5000);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(done?.status, "completed");
  assert.match(done?.output ?? "", /adopted-option/);
  assert.deepEqual(globalSeen, []);
  assert.deepEqual(localSeen, [task.id]);
});

test("adopt per-task completion falls back to global when it returns false", async () => {
  const mgr = new BackgroundTaskManager();
  const globalSeen: string[] = [];
  mgr.setOnComplete((t) => globalSeen.push(t.id));
  const child = spawn(process.env.SHELL ?? "/bin/sh", ["-c", "echo fallback"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const task = mgr.adopt("fallback adopt", child, "", Date.now(), {
    onComplete: () => false,
  });
  await mgr.wait(task.id, 5000);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(globalSeen, [task.id]);
});

test("adopt notifies the global onComplete by default", async () => {
  const mgr = new BackgroundTaskManager();
  const globalSeen: string[] = [];
  mgr.setOnComplete((t) => globalSeen.push(t.id));
  const child = spawn(process.env.SHELL ?? "/bin/sh", ["-c", "echo default"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const task = mgr.adopt("default adopt", child, "", Date.now());
  await mgr.wait(task.id, 5000);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(globalSeen, [task.id]);
});

test("foreground shell handoffs register, report outcomes, and unregister", () => {
  const mgr = new BackgroundTaskManager();
  const calls: string[] = [];
  const unregisterA = mgr.registerForegroundShell(() => {
    calls.push("a");
    return true;
  });
  mgr.registerForegroundShell(() => {
    calls.push("b");
    return false;
  });
  mgr.registerForegroundShell(() => {
    calls.push("c");
    throw new Error("boom");
  });
  assert.deepEqual(mgr.handoffForegroundShells(), {
    backgrounded: 1,
    failed: 1,
  });
  assert.deepEqual(calls, ["a", "b", "c"]);
  unregisterA();
  calls.length = 0;
  assert.deepEqual(mgr.handoffForegroundShells(), {
    backgrounded: 0,
    failed: 1,
  });
  assert.deepEqual(calls, ["b", "c"]);
});

test("cancel propagates to produced work", async () => {
  const mgr = new BackgroundTaskManager();
  let cancelled = false;
  mgr.registerProducer("image", async (_params, registerCancel) => {
    registerCancel(() => {
      cancelled = true;
    });
    return new Promise<string>(() => {});
  });
  const job = mgr.startProducedJob("image");
  assert.equal(job.status, "running");
  assert.equal(mgr.cancel(job.id)?.status, "cancelled");
  assert.equal(cancelled, true);
});

test("empty status file is not mistaken for exit zero", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-status-"));
  const descriptor = spawnSupervised(
    `node -e "setTimeout(()=>{},200)"`,
    process.cwd(),
    process.env,
    dir,
  );
  assert.equal(readSupervised(descriptor).code, null);
  writeFileSync(descriptor.statusPath, "");
  assert.equal(readSupervised(descriptor).code, null);
  const keepAlive = setInterval(() => {}, 20);
  try {
    const result = await waitSupervised(descriptor, 20);
    assert.equal(result.code, 0);
  } finally {
    clearInterval(keepAlive);
  }
  rmSync(dir, { recursive: true, force: true });
});

test("spawnSupervised runs through a configured shell path and prefix", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "task-shell-"));
  const outDir = mkdtempSync(join(tmpdir(), "task-shell-out-"));
  const marker = join(dir, "marker.txt");
  const shell = join(dir, "myshell");
  writeFileSync(
    shell,
    `#!/bin/sh\necho custom >> ${JSON.stringify(marker)}\nexec /bin/sh "$@"\n`,
  );
  chmodSync(shell, 0o755);
  try {
    const descriptor = spawnSupervised("echo $FOO", dir, process.env, outDir, {
      shellPath: shell,
      shellCommandPrefix: "export FOO=supervised",
    });
    const keepAlive = setInterval(() => {}, 20);
    try {
      const result = await waitSupervised(descriptor, 20);
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /supervised/);
      assert.match(readFileSync(marker, "utf8"), /custom/);
    } finally {
      clearInterval(keepAlive);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("spawnSupervised with a missing shell path throws before creating output files", () => {
  const dir = mkdtempSync(join(tmpdir(), "task-bad-shell-"));
  try {
    assert.throws(
      () =>
        spawnSupervised("echo hi", dir, process.env, dir, {
          shellPath: "/nonexistent/atom-shell-xyz",
        }),
      /Custom shell path not found: \/nonexistent\/atom-shell-xyz/,
    );
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Regression (C-04): spawn failure (bad cwd) must settle as a failed result,
// not an unhandled 'error' event that kills the host process. Reaching the
// assertions at all proves the process survived.
test("spawnSupervised with a nonexistent cwd settles as failure, not a crash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-bad-cwd-"));
  try {
    const descriptor = spawnSupervised(
      "echo hi",
      join(dir, "does-not-exist"),
      process.env,
      dir,
    );
    // Supervised timers/children are unref'd; keep the loop alive to poll.
    const keepAlive = setInterval(() => {}, 20);
    try {
      const result = await waitSupervised(descriptor, 20);
      assert.equal(result.code, 1);
      assert.match(result.output, /spawn failed/);
    } finally {
      clearInterval(keepAlive);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a long-running job keeps its exit code after the process exits", async () => {
  const mgr = new BackgroundTaskManager();
  const task = mgr.start(
    `node -e "setTimeout(()=>{},2300)"`,
    process.cwd(),
    process.env,
  );
  const done = await mgr.wait(task.id, 10000);
  assert.equal(done?.status, "completed");
  assert.equal(done?.exitCode, 0);
});

test("shell job reattaches to a live child after a simulated restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-shell-recovery-"));
  const first = new BackgroundTaskManager();
  first.setStore(createTaskStore("session", dir));
  const job = first.start(
    `node -e "setTimeout(()=>console.log('survived'),400)"`,
    process.cwd(),
    process.env,
  );
  assert.equal(job.status, "running");
  assert.equal(typeof job.recovery?.params?.pid, "number");

  const restarted = new BackgroundTaskManager();
  restarted.setStore(createTaskStore("session", dir));
  assert.equal(restarted.get(job.id)?.status, "running");
  const done = await restarted.wait(job.id, 5000);
  assert.equal(done?.status, "completed");
  assert.match(done?.output ?? "", /survived/);
  assert.match(readFileSync(done!.outputPath!, "utf8"), /survived/);
  rmSync(dir, { recursive: true, force: true });
});

test("reattached shell job reports the original exit code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-shell-code-"));
  const first = new BackgroundTaskManager();
  first.setStore(createTaskStore("session", dir));
  const job = first.start(
    `node -e "setTimeout(()=>process.exit(7),300)"`,
    process.cwd(),
    process.env,
  );
  const restarted = new BackgroundTaskManager();
  restarted.setStore(createTaskStore("session", dir));
  const done = await restarted.wait(job.id, 5000);
  assert.equal(done?.status, "failed");
  assert.equal(done?.exitCode, 7);
  rmSync(dir, { recursive: true, force: true });
});

test("generic job kinds are tracked and surfaced with their fields", async () => {
  const mgr = new BackgroundTaskManager();
  const subagent = mgr.startJob({
    kind: "subagent",
    description: "research",
    agent: "scout",
    childSessionID: "child-1",
    run: async () => "subagent done",
  });
  const image = mgr.startJob({
    kind: "image",
    title: "cover",
    path: "/tmp/cover.png",
    model: "img-1",
    run: async () => "image done",
  });
  const code = mgr.startJob({
    kind: "codemode",
    title: "transform",
    metadata: { script: "return 1" },
    run: async () => "code done",
  });
  assert.deepEqual(
    new Set(mgr.list().map((t) => t.type)),
    new Set(["subagent", "image", "codemode"]),
  );
  assert.equal(mgr.get(subagent.id)?.childSessionID, "child-1");
  assert.equal(mgr.get(image.id)?.path, "/tmp/cover.png");
  assert.equal(mgr.get(code.id)?.metadata?.script, "return 1");
  for (const job of [subagent, image, code]) {
    assert.equal((await mgr.wait(job.id, 5000))?.status, "completed");
  }
  assert.match(readFileSync(subagent.outputPath!, "utf8"), /subagent done/);
});

test("registered recoverer resumes running work across managers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-recovery-"));
  const recoverer = async (descriptor: { params?: Record<string, unknown> }) =>
    `resumed:${String(descriptor.params?.token ?? "")}`;
  const first = new BackgroundTaskManager();
  first.registerRecovery("image", recoverer);
  first.setStore(createTaskStore("session", dir));
  const stuck = first.startJob({
    kind: "image",
    description: "image work",
    recovery: { kind: "image", id: "pending", params: { token: "abc" } },
    run: () => new Promise<string>(() => {}),
  });

  const restarted = new BackgroundTaskManager();
  restarted.registerRecovery("image", recoverer);
  restarted.setStore(createTaskStore("session", dir));
  const resumed = await restarted.wait(stuck.id, 5000);
  assert.equal(resumed?.status, "completed");
  assert.equal(resumed?.output, "resumed:abc");
  assert.equal(resumed?.description, "image work");

  first.cancel(stuck.id);
  rmSync(dir, { recursive: true, force: true });
});

test("a running subagent is reported lost on restart, never replayed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-subagent-lost-"));
  const first = new BackgroundTaskManager();
  first.setStore(createTaskStore("session", dir));
  let producerRuns = 0;
  const stuck = first.startJob({
    kind: "subagent",
    agent: "worker",
    model: "test-model",
    metadata: { isolation: "readonly" },
    recovery: { kind: "subagent", id: "pending", params: { prompt: "x" } },
    run: () => {
      producerRuns++;
      return new Promise<string>(() => {});
    },
  });

  const restarted = new BackgroundTaskManager();
  restarted.setStore(createTaskStore("session", dir));
  await new Promise((r) => setTimeout(r, 20));
  const restored = restarted.get(stuck.id);
  assert.equal(restored?.status, "lost");
  assert.equal(restored?.error, "PROCESS_LOST_ON_RESTART");
  assert.equal(producerRuns, 1, "the producer ran once, in the first process");
  assert.equal(restored?.envelope?.status, "lost");
  assert.equal(restored?.envelope?.isolation, "readonly");
  assert.equal(restored?.envelope?.error?.code, "PROCESS_LOST_ON_RESTART");

  first.cancel(stuck.id);
  rmSync(dir, { recursive: true, force: true });
});

test("task store marks unrecoverable running work cancelled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-store-"));
  const first = new BackgroundTaskManager();
  first.setStore(createTaskStore("session", dir));
  const finished = first.start(`echo persisted`, process.cwd(), process.env);
  await first.wait(finished.id, 10000);
  const running = first.startJob({
    kind: "image",
    path: "/tmp/pending.png",
    run: () => new Promise<string>(() => {}),
  });

  const restored = new BackgroundTaskManager();
  restored.setStore(createTaskStore("session", dir));
  assert.equal(restored.get(finished.id)?.status, "completed");
  assert.equal(restored.get(running.id)?.status, "cancelled");
  assert.equal(restored.get(running.id)?.error, "PROCESS_LOST_ON_RESTART");
  assert.equal(restored.drainCompleted().length, 0, "no stale re-notification");
  const after = restored.start(`echo after`, process.cwd(), process.env);
  assert.equal(after.id, "bg-3", "counter continues after restore");
  await restored.wait(after.id, 10000);

  first.cancel(running.id);
  rmSync(dir, { recursive: true, force: true });
});

test("onComplete fires once with the settled record for auto-notification", async () => {
  const mgr = new BackgroundTaskManager();
  const seen: string[] = [];
  mgr.setOnComplete((t) => seen.push(`${t.id}:${t.status}`));
  const done = mgr.start(`echo notified`, process.cwd(), process.env);
  await mgr.wait(done.id, 10000);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(seen, [`${done.id}:completed`]);

  const cancelled = mgr.start(
    `node -e "setInterval(()=>{},50)"`,
    process.cwd(),
    process.env,
  );
  mgr.cancel(cancelled.id);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(seen.includes(`${cancelled.id}:cancelled`));
  assert.equal(seen.filter((s) => s.startsWith(cancelled.id)).length, 1);
});

test("list enumerates live task records", async () => {
  const mgr = new BackgroundTaskManager();
  const t = mgr.start(`echo listed`, process.cwd(), process.env);
  const all = mgr.list();
  assert.ok(all.some((x) => x.id === t.id));
  assert.equal(all.find((x) => x.id === t.id)?.type, "shell");
  await mgr.wait(t.id, 10000);
});

test("failed task carries an error field", async () => {
  const mgr = new BackgroundTaskManager();
  const t = mgr.start(`node -e "process.exit(3)"`, process.cwd(), process.env);
  const done = await mgr.wait(t.id, 10000);
  assert.equal(done?.status, "failed");
  assert.equal(done?.exitCode, 3);
  assert.equal(done?.error, "COMMAND_FAILED");
  assert.ok(done?.durationMs !== undefined);
});

test("finished records are pruned so the manager cannot grow unbounded", async () => {
  const mgr = new BackgroundTaskManager();
  const ids: string[] = [];
  // 40 sequential finished tasks; retention keeps the most recent 32.
  for (let i = 0; i < 40; i++) {
    const t = mgr.start(`echo task-${i}`, process.cwd(), process.env);
    ids.push(t.id);
    await mgr.wait(t.id, 10000);
  }
  assert.equal(mgr.get(ids[0]), undefined, "oldest record pruned");
  assert.equal(mgr.get(ids[5]), undefined, "old records pruned");
  assert.ok(mgr.get(ids[39]), "newest record retained");
});

// Regression: produced jobs bypassed the concurrency cap entirely, so a
// model could launch unbounded subagents/images. Rejected starts must not
// invoke the producer.
test("produced jobs respect the concurrency cap without invoking the producer", async () => {
  const mgr = new BackgroundTaskManager();
  let invoked = 0;
  mgr.registerProducer("subagent", async () => {
    invoked++;
    return new Promise<string>(() => {});
  });
  const jobs = [];
  for (let i = 0; i < 10; i++) jobs.push(mgr.startProducedJob("subagent"));
  assert.throws(() => mgr.startProducedJob("subagent"), {
    message: /too many background tasks/,
  });
  assert.equal(invoked, 10, "eleventh producer never invoked");
  mgr.cancelAll();
  for (const job of jobs) await mgr.wait(job.id, 5000);
});

// Regression: a second startJob with an existing id silently overwrote the
// tracked entry and orphaned the first job (timer, waiters, callback).
test("duplicate job id is rejected instead of overwriting the tracked job", async () => {
  const mgr = new BackgroundTaskManager();
  mgr.startJob({
    kind: "subagent",
    id: "bg-99",
    run: () => new Promise<string>(() => {}),
  });
  assert.throws(
    () =>
      mgr.startJob({ kind: "image", id: "bg-99", run: async () => "second" }),
    { message: /duplicate background job id/ },
  );
  assert.equal(mgr.get("bg-99")?.type, "subagent", "original still tracked");
  mgr.cancelAll();
});

// Regression: store.save kept only the last 32 records overall, evicting
// still-running jobs (and deleting their live output files) once enough
// shorter jobs finished around them.
test("task store keeps running records beyond the finished cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "task-store-running-"));
  try {
    const store = createTaskStore("session", dir);
    const base = {
      type: "subagent" as const,
      command: "x",
      output: "",
      exitCode: null,
      signal: null,
      startedAt: 1,
      truncated: false,
    };
    store.save({ ...base, id: "bg-1", status: "running" });
    for (let i = 2; i <= 34; i++) {
      store.save({ ...base, id: `bg-${i}`, status: "completed" });
    }
    const loaded = store.load();
    assert.ok(
      loaded.some((t) => t.id === "bg-1" && t.status === "running"),
      "running record survived pruning",
    );
    assert.ok(
      loaded.filter((t) => t.status !== "running").length <= 32,
      "finished records still bounded",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Regression: a throwing store.save during settle propagated out of the
// completion handler, so waiters never resolved and the host crashed with
// an unhandled rejection.
test("settle survives a throwing store and still resolves waiters", async () => {
  const mgr = new BackgroundTaskManager();
  let saves = 0;
  mgr.setStore({
    load: () => [],
    save: () => {
      if (++saves > 1) throw new Error("disk full");
    },
    remove: () => {},
  });
  const job = mgr.startJob({ kind: "subagent", run: async () => "quick" });
  const done = await mgr.wait(job.id, 5000);
  assert.equal(done?.status, "completed");
});

// Regression: an onComplete observer exception propagated out of settle
// into cancel/exit handlers.
test("a throwing onComplete observer does not break settle or cancel", async () => {
  const mgr = new BackgroundTaskManager();
  mgr.setOnComplete(() => {
    throw new Error("observer blew up");
  });
  const job = mgr.startJob({
    kind: "subagent",
    run: () => new Promise<string>(() => {}),
  });
  const cancelled = mgr.cancel(job.id);
  assert.equal(cancelled?.status, "cancelled");
  assert.equal((await mgr.wait(job.id, 5000))?.status, "cancelled");
});

// Regression: setTimeout overflows above 2^31-1 and fires after ~1ms, so a
// huge wait budget reported timed_out immediately instead of waiting.
test("waitDetailed clamps huge budgets instead of overflowing the timer", async () => {
  const mgr = new BackgroundTaskManager();
  const job = mgr.startJob({
    kind: "subagent",
    run: () => new Promise<string>(() => {}),
  });
  const controller = new AbortController();
  const waiting = mgr.waitDetailed(job.id, 1e12, controller.signal);
  setTimeout(() => controller.abort(), 60);
  const outcome = await waiting;
  assert.equal(outcome?.timedOut, false, "abort won over the clamped timer");
  assert.equal(outcome?.task?.status, "running");
  mgr.cancel(job.id);
});

// Regression: finished records accumulated without bound when jobs were
// started through startJob/adopt paths that never pruned.
test("finished records are pruned for produced/internal jobs too", async () => {
  const mgr = new BackgroundTaskManager();
  for (let i = 0; i < 40; i++) {
    const job = mgr.startJob({ kind: "subagent", run: async () => "ok" });
    await mgr.wait(job.id, 5000);
  }
  assert.ok(
    mgr.list().length <= 33,
    `retained ${mgr.list().length}, want bounded`,
  );
});

// Regression: an output-file write failure on completion threw inside the
// promise handler before settle, leaving the job running forever.
test("output write failure does not wedge completion", async () => {
  const mgr = new BackgroundTaskManager();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const job = mgr.startJob({
    kind: "subagent",
    run: async () => {
      await gate;
      return "late output";
    },
  });
  assert.ok(job.outputPath);
  unlinkSync(job.outputPath!);
  mkdirSync(job.outputPath!);
  try {
    release();
    const done = await mgr.wait(job.id, 5000);
    assert.equal(done?.status, "completed");
    assert.match(done?.output ?? "", /late output/);
  } finally {
    rmSync(job.outputPath!, { recursive: true, force: true });
  }
});

// Regression: cancelling a supervised shell sent SIGTERM only. A wrapper
// that ignores SIGTERM kept running (and writing) after the job reported
// cancelled; escalation must reach surviving group members by token.
test(
  "cancel escalates to SIGKILL for a TERM-ignoring supervised shell",
  { skip: process.platform !== "linux" },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "task-cancel-kill-"));
    const heartbeat = join(dir, "hb.log");
    const mgr = new BackgroundTaskManager();
    try {
      const job = mgr.start(
        `trap '' TERM; while true; do date +%s%N >> ${heartbeat}; sleep 0.05; done`,
        process.cwd(),
        process.env,
      );
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(mgr.cancel(job.id)?.status, "cancelled");
      // SIGKILL escalation lands ~1s after cancel; heartbeat must plateau.
      await new Promise((r) => setTimeout(r, 1600));
      const size1 = readFileSync(heartbeat, "utf8").length;
      await new Promise((r) => setTimeout(r, 500));
      const size2 = readFileSync(heartbeat, "utf8").length;
      assert.equal(size2, size1, "orphaned shell kept writing after cancel");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("cancel latches until the producer registers its callback", async () => {
  const mgr = new BackgroundTaskManager();
  let fired = 0;
  mgr.registerProducer("image", async (_params, registerCancel) => {
    await new Promise((r) => setTimeout(r, 20));
    registerCancel(() => {
      fired++;
    });
    return "done";
  });
  const task = mgr.startProducedJob("image");
  mgr.cancel(task.id);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(fired, 1);
});

test("a finished task with a pending worktree is not pruned", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-pending-retain-"));
  try {
    const store = createTaskStore("session", dir);
    const mgr = new BackgroundTaskManager();
    mgr.setStore(store);
    const kept = mgr.startJob({ kind: "subagent", run: async () => "done" });
    await mgr.wait(kept.id, 5000);
    mgr.patchTask(kept.id, {
      envelope: {
        taskId: kept.id,
        status: "completed",
        agent: "worker",
        model: "m",
        isolation: "worktree",
        summary: "s",
        verified: true,
        checks: [],
        evidence: { commands: [], changedFiles: ["a.txt"] },
        worktree: {
          state: "pending",
          path: "/tmp/kept",
          patchPath: "/tmp/kept.patch",
        },
        usage: { input: 0, output: 0, total: 0 },
      },
    });
    for (let i = 0; i < 40; i++) {
      const t = mgr.startJob({ kind: "image", run: async () => "done" });
      await mgr.wait(t.id, 5000);
    }
    assert.ok(mgr.get(kept.id), "manager kept the pending worktree record");
    assert.ok(
      store.load().some((record) => record.id === kept.id),
      "store kept the pending worktree record",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subscribe delivers sanitized subagent views on start, patch, settle, and cancel", async () => {
  const mgr = new BackgroundTaskManager();
  const snapshots: Array<ReturnType<typeof subagentViews>> = [];
  const unsubscribe = mgr.subscribe((views) => snapshots.push(views));
  const never = () => new Promise<string>(() => {});
  const a = mgr.startJob({ kind: "subagent", title: "Alpha", run: never });
  const shell = mgr.startJob({ kind: "shell", command: "sleep", run: never });
  const b = mgr.startJob({ kind: "subagent", title: "Beta", run: never });

  const latest = () => snapshots[snapshots.length - 1];
  assert.ok(snapshots.length >= 3);
  assert.deepEqual(
    latest().map((v) => v.id),
    [a.id, b.id],
  );
  assert.equal(latest()[0].title, "Alpha");
  assert.equal(latest()[0].status, "running");
  assert.ok(latest()[0].elapsedMs >= 0);
  assert.equal("output" in latest()[0], false);
  assert.equal("recovery" in latest()[0], false);
  assert.equal("metadata" in latest()[0], false);

  mgr.patchTask(b.id, { agent: "reviewer", model: "cheap" });
  assert.equal(latest().find((v) => v.id === b.id)?.agent, "reviewer");
  assert.equal(latest().find((v) => v.id === b.id)?.model, "cheap");

  const beforeCancel = snapshots.length;
  mgr.cancel(a.id);
  assert.ok(snapshots.length > beforeCancel);
  assert.equal(latest().find((v) => v.id === a.id)?.status, "cancelled");
  assert.equal(mgr.get(shell.id)?.status, "running");

  unsubscribe();
  const afterUnsubscribe = snapshots.length;
  mgr.cancel(b.id);
  mgr.cancel(shell.id);
  assert.equal(snapshots.length, afterUnsubscribe);
});

test("switchStore scopes subagent views to the active session and cancels outgoing jobs", () => {
  const dir = mkdtempSync(join(tmpdir(), "task-switch-store-"));
  const oldStore = createTaskStore("session-a", dir);
  const newStore = createTaskStore("session-b", dir);
  const mgr = new BackgroundTaskManager();
  mgr.setStore(oldStore);
  const never = () => new Promise<string>(() => {});
  const cancellations: string[] = [];
  mgr.registerProducer("subagent", (_p, registerCancel, fields) => {
    registerCancel(fields.cancel);
    return never();
  });
  const old = mgr.startProducedJob(
    "subagent",
    {},
    { title: "Old", cancel: () => cancellations.push("old") },
  );
  assert.deepEqual(
    subagentViews(mgr.list()).map((v) => v.id),
    [old.id],
  );

  const other = new BackgroundTaskManager();
  other.setStore(newStore);
  const fresh = other.startJob({
    id: "bg-2",
    kind: "subagent",
    title: "Fresh",
    run: never,
  });
  other.cancel(fresh.id);

  const notifications: string[][] = [];
  const unsubscribe = mgr.subscribe((views) =>
    notifications.push(views.map((v) => v.id)),
  );
  mgr.switchStore(newStore);
  unsubscribe();

  assert.deepEqual(cancellations, ["old"]);
  assert.equal(mgr.get(old.id), undefined);
  assert.equal(mgr.get(fresh.id)?.title, "Fresh");
  assert.deepEqual(
    subagentViews(mgr.list()).map((v) => v.id),
    [fresh.id],
  );
  assert.deepEqual(notifications[notifications.length - 1], [fresh.id]);
  rmSync(dir, { recursive: true, force: true });
});

test("cancelSubagents and cancelExcept scope cancellation by job kind", () => {
  const mgr = new BackgroundTaskManager();
  const never = () => new Promise<string>(() => {});
  const cancelled: string[] = [];
  mgr.registerProducer("subagent", (_p, registerCancel, fields) => {
    registerCancel(fields.cancel);
    return new Promise<string>(() => {});
  });
  mgr.registerProducer("image", (_p, registerCancel, fields) => {
    registerCancel(fields.cancel);
    return new Promise<string>(() => {});
  });
  const a = mgr.startProducedJob(
    "subagent",
    {},
    { cancel: () => cancelled.push("a") },
  );
  const b = mgr.startProducedJob(
    "subagent",
    {},
    { cancel: () => cancelled.push("b") },
  );
  const image = mgr.startProducedJob(
    "image",
    {},
    { cancel: () => cancelled.push("image") },
  );
  const shell = mgr.startJob({ kind: "shell", command: "sleep", run: never });

  const stopped = mgr.cancelSubagents();
  assert.deepEqual(
    stopped.map((t) => t.id),
    [a.id, b.id],
  );
  assert.ok(stopped.every((t) => t.status === "cancelled"));
  assert.equal(mgr.get(image.id)?.status, "running");
  assert.equal(mgr.get(shell.id)?.status, "running");
  assert.deepEqual(cancelled.sort(), ["a", "b"]);
  assert.deepEqual(mgr.cancelSubagents(), []);

  const rest = mgr.cancelExcept("subagent");
  assert.deepEqual(
    rest.map((t) => t.id),
    [image.id, shell.id],
  );
  assert.ok(rest.every((t) => t.status === "cancelled"));
  assert.deepEqual(cancelled.sort(), ["a", "b", "image"]);
  assert.deepEqual(mgr.cancelExcept("subagent"), []);
});

test("stopping one subagent leaves its sibling running and frees its slot", async () => {
  const mgr = new BackgroundTaskManager({ maxConcurrent: 4 });
  const never = () => new Promise<string>(() => {});
  const a = mgr.startJob({ kind: "subagent", run: never });
  const b = mgr.startJob({ kind: "subagent", run: never });
  assert.equal(mgr.cancel(a.id)?.status, "cancelled");
  assert.equal(mgr.cancel(a.id)?.status, "cancelled");
  assert.equal(mgr.cancel("bg-missing"), undefined);
  assert.equal(mgr.get(b.id)?.status, "running");
  mgr.registerProducer("subagent", () => new Promise<string>(() => {}));
  for (let i = 0; i < 3; i++) {
    mgr.startProducedJob("subagent");
  }
  assert.throws(
    () => mgr.startProducedJob("subagent"),
    /too many background tasks/,
  );
});

test("configured jobTimeoutMs is the default and is recorded on the task", async () => {
  const mgr = new BackgroundTaskManager({ jobTimeoutMs: 5 * 60 * 1000 });
  const task = mgr.startJob({
    kind: "subagent",
    run: () => new Promise<string>(() => {}),
  });
  assert.equal(task.timeoutMs, 300_000);
  mgr.cancel(task.id);
  assert.equal(mgr.get(task.id)?.timeoutMs, 300_000);
});

test("per-job timeoutMs overrides the configured default", async () => {
  const mgr = new BackgroundTaskManager({ jobTimeoutMs: 10 * 60 * 1000 });
  let cancelReason: unknown;
  let release!: (value: string) => void;
  const work = new Promise<string>((resolve) => {
    release = resolve;
  });
  const task = mgr.startJob({
    kind: "subagent",
    timeoutMs: 30,
    cancel: (reason) => {
      cancelReason = reason;
      release("cancelled");
    },
    run: () => work,
  });
  assert.equal(task.timeoutMs, 30);
  await mgr.wait(task.id, 2000);
  assert.equal(mgr.get(task.id)?.status, "timed_out");
  assert.equal(mgr.get(task.id)?.error, "TIMEOUT");
  assert.equal(cancelReason, "timeout");
});

test("timeoutMs null disables the wall-clock timer for that job", async () => {
  const mgr = new BackgroundTaskManager({ jobTimeoutMs: 20 });
  const unlimited = mgr.startJob({
    kind: "subagent",
    timeoutMs: null,
    run: async () => {
      await new Promise((r) => setTimeout(r, 80));
      return "done";
    },
  });
  assert.equal(unlimited.timeoutMs, null);
  let release!: (value: string) => void;
  const work = new Promise<string>((resolve) => {
    release = resolve;
  });
  const limited = mgr.startJob({
    kind: "subagent",
    cancel: () => release("cancelled"),
    run: () => work,
  });
  assert.equal(limited.timeoutMs, 20);
  await mgr.wait(unlimited.id, 2000);
  assert.equal(mgr.get(unlimited.id)?.status, "completed");
  await mgr.wait(limited.id, 2000);
  assert.equal(mgr.get(limited.id)?.status, "timed_out");
});

test("an oversized timeoutMs clamps instead of firing immediately", async () => {
  const mgr = new BackgroundTaskManager();
  const task = mgr.startJob({
    kind: "subagent",
    timeoutMs: 3_000_000_000,
    run: () => new Promise<string>(() => {}),
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(mgr.get(task.id)?.status, "running");
  assert.equal(mgr.get(task.id)?.timeoutMs, 3_000_000_000);
  mgr.cancel(task.id);
});

test("an oversized configured timeout clamps shell jobs instead of firing immediately", async () => {
  const mgr = new BackgroundTaskManager({ jobTimeoutMs: 3_000_000_000 });
  const task = mgr.start(
    `node -e "setTimeout(()=>{},150)"`,
    process.cwd(),
    process.env,
  );
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(mgr.get(task.id)?.status, "running");
  await mgr.wait(task.id, 5000);
  assert.equal(mgr.get(task.id)?.status, "completed");
});

test("reopenProducedJob increments round, re-runs work, and obeys capacity", async () => {
  const mgr = new BackgroundTaskManager({ maxConcurrent: 1 });
  const first = mgr.startJob({
    kind: "subagent",
    run: async () => "first",
  });
  assert.equal(first.round, 1);
  const done = await mgr.wait(first.id, 5000);
  assert.equal(done?.status, "completed");

  const blocker = mgr.startJob({
    kind: "codemode",
    run: () => new Promise<string>(() => {}),
  });
  assert.throws(
    () => mgr.reopenProducedJob(first.id, async () => "second"),
    /too many background tasks/,
  );
  assert.equal(mgr.get(first.id)?.status, "completed");
  assert.equal(mgr.get(first.id)?.round, 1);
  mgr.cancel(blocker.id);

  const reopened = mgr.reopenProducedJob(first.id, async (registerCancel) => {
    registerCancel(() => {});
    return "second";
  });
  assert.equal(reopened.status, "running");
  assert.equal(reopened.round, 2);
  const second = await mgr.wait(first.id, 5000);
  assert.equal(second?.status, "completed");
  assert.equal(second?.output, "firstsecond");
  assert.equal(second?.round, 2);
});

test("a restarted running subagent discards a stale envelope from an earlier round", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-subagent-lost-round-"));
  try {
    const first = new BackgroundTaskManager();
    first.setStore(createTaskStore("session", dir));
    const job = first.startJob({
      kind: "subagent",
      agent: "worker",
      model: "m",
      run: async () => "round one",
    });
    await first.wait(job.id, 5000);
    first.patchTask(job.id, {
      envelope: {
        taskId: job.id,
        status: "completed",
        agent: "worker",
        model: "m",
        isolation: "readonly",
        summary: "round one",
        verified: false,
        checks: [],
        evidence: { commands: [], changedFiles: [] },
        usage: { input: 0, output: 0, total: 0 },
        round: 1,
      },
    });
    const reopened = first.reopenProducedJob(
      job.id,
      () => new Promise<string>(() => {}),
    );
    assert.equal(reopened.round, 2);

    const restarted = new BackgroundTaskManager();
    restarted.setStore(createTaskStore("session", dir));
    const restored = restarted.get(job.id);
    assert.equal(restored?.status, "lost");
    assert.equal(restored?.round, 2);
    assert.equal(restored?.envelope?.status, "lost");
    assert.equal(restored?.envelope?.error?.code, "PROCESS_LOST_ON_RESTART");
    first.cancel(job.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recovered jobs keep their per-job timeout across a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-recovery-timeout-"));
  try {
    const first = new BackgroundTaskManager({ jobTimeoutMs: 10_000 });
    first.setStore(createTaskStore("session", dir));
    const job = first.startJob({
      kind: "image",
      timeoutMs: 50,
      recovery: { kind: "image", id: "ignored" },
      run: () => new Promise<string>(() => {}),
    });

    const restarted = new BackgroundTaskManager({ jobTimeoutMs: 10_000 });
    restarted.registerRecovery("image", async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return "late";
    });
    restarted.setStore(createTaskStore("session", dir));
    first.cancel(job.id);
    assert.equal(restarted.get(job.id)?.timeoutMs, 50);
    const done = await restarted.wait(job.id, 5000);
    assert.equal(done?.status, "timed_out");
    assert.equal(done?.error, "TIMEOUT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("adopt waits for stdio close so trailing descendant output is captured", async () => {
  const mgr = new BackgroundTaskManager();
  const child = spawn(
    process.env.SHELL ?? "/bin/sh",
    ["-c", "(sleep 0.05; printf LATE) &"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const task = mgr.adopt("trailing output", child, "", Date.now());
  const done = await mgr.wait(task.id, 5000);
  assert.equal(done?.status, "completed");
  assert.match(done?.output ?? "", /LATE/);
  assert.match(readFileSync(done!.outputPath!, "utf8"), /LATE/);
});
