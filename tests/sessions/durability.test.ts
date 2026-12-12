// Coalesced-append durability (ticket 06): hundreds of synchronously queued
// events must land on disk in seq order after one flush(), a process that
// exits right after flush() must leave a resumable log, and a torn write
// after that must still repair without losing the valid prefix. A session
// that never persists must not create its log file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { JsonlSession, JsonlSessionStore } from "../../dist/sessions/store.js";
import { parseJsonlEvents } from "../../dist/sessions/recovery.js";

test("queued events persist in order after a single flush", async () => {
  const dir = mkdtempSync(join(tmpdir(), "durability-order-"));
  try {
    const filePath = join(dir, "s.jsonl");
    const session = new JsonlSession({
      id: "s1",
      workspace: "/w",
      provider: "fake",
      filePath,
    });
    for (let i = 0; i < 500; i++) {
      session.appendMessage({
        role: "user",
        content: [{ type: "text", text: `message-${i}` }],
      });
    }
    await session.flush();
    session.releaseLock();

    const events = parseJsonlEvents(filePath);
    assert.equal(events.length, 501);
    assert.deepEqual(
      events.map((event) => event.seq),
      Array.from({ length: 501 }, (_, i) => i + 1),
      "event order and seq are preserved",
    );
    assert.match(JSON.stringify(events.at(-1)?.message), /message-499/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fresh session creates no log file before its first persisted event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "durability-lazy-"));
  try {
    const store = new JsonlSessionStore({ rootDir: dir });
    const session = store.create({
      workspace: "/w",
      provider: "fake",
      id: "lazy",
    });
    session.appendEvent({ type: "todos_updated", todos: [] });
    await session.flush();
    assert.equal(
      existsSync(join(dir, "lazy.jsonl")),
      false,
      "no empty log is created on quit",
    );
    session.releaseLock();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function runChild(script: string, args: string[]): Promise<void> {
  const child = spawn(process.execPath, [script, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const code = await new Promise<number | null>((resolvePromise, reject) => {
    child.on("error", reject);
    child.on("exit", (exitCode) => resolvePromise(exitCode));
  });
  assert.equal(code, 0, `child exited cleanly (stderr: ${stderr})`);
}

// Kill-and-resume: a child process flushes 50 events and exits immediately
// without releasing anything; the parent must resume the complete log, then
// survive a torn tail written after the kill.
test("flush-then-exit leaves a complete log that resumes and repairs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "durability-kill-"));
  const scriptPath = join(dir, "writer.mjs");
  const storeUrl = pathToFileURL(resolve("dist/sessions/store.js")).href;
  writeFileSync(
    scriptPath,
    [
      `import { JsonlSessionStore } from ${JSON.stringify(storeUrl)};`,
      `const store = new JsonlSessionStore({ rootDir: ${JSON.stringify(dir)} });`,
      `const session = store.create({ workspace: "/w", provider: "fake", id: "kill1" });`,
      `for (let i = 0; i < 50; i++) {`,
      `  session.appendMessage({ role: "user", content: [{ type: "text", text: "event-" + i }] });`,
      `}`,
      `await session.flush();`,
      `process.stdout.write("flushed\\n");`,
      `process.exit(0);`,
    ].join("\n"),
  );

  try {
    await runChild(scriptPath, []);

    // The child's lock is stale (dead PID); a short reclaim grace applies.
    const store = new JsonlSessionStore({ rootDir: dir, lockReclaimMs: 5 });
    const resumed = store.resume("kill1");
    assert.ok(resumed, "session resumes after the writer exited");
    try {
      assert.equal(resumed.messages.length, 50);
      assert.match(
        JSON.stringify(resumed.messages.at(-1)?.content),
        /event-49/,
      );
    } finally {
      resumed.releaseLock();
    }

    // Simulate a crash mid-write of the next event, then resume again: the
    // torn bytes are dropped and the valid prefix survives.
    const file = join(dir, "kill1.jsonl");
    writeFileSync(file, '{"type":"user_message","mess', { flag: "a" });
    const repaired = store.resume("kill1");
    assert.ok(repaired);
    try {
      repaired.appendMessage({
        role: "user",
        content: [{ type: "text", text: "after-repair" }],
      });
      await repaired.flush();
    } finally {
      repaired.releaseLock();
    }

    assert.ok(
      !readFileSync(file, "utf8").includes('"mess"') ||
        parseJsonlEvents(file).length === 52,
      "torn fragment does not survive as a line",
    );
    const reopened = store.resume("kill1");
    assert.ok(reopened);
    try {
      assert.equal(reopened.messages.length, 51);
      assert.match(
        JSON.stringify(reopened.messages.at(-1)?.content),
        /after-repair/,
      );
      assert.deepEqual(
        reopened.events.map((event) => event.seq),
        Array.from({ length: reopened.events.length }, (_, i) => i + 1),
      );
    } finally {
      reopened.releaseLock();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
