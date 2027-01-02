// The headless exit path must finish the session's queued writes before it
// terminates the process; the store persists asynchronously.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dist = (path: string) => join(process.cwd(), "dist", path);

test("exitHeadless flushes queued session writes before exiting", () => {
  const root = mkdtempSync(join(tmpdir(), "atom-headless-exit-"));
  const script = `
    const { JsonlSessionStore } = await import(${JSON.stringify(dist("sessions/store.js"))});
    const { exitHeadless } = await import(${JSON.stringify(dist("cli/headless-exit.js"))});
    const store = new JsonlSessionStore(${JSON.stringify(root)});
    const session = store.create({ workspace: ${JSON.stringify(root)}, provider: "fake", id: "flush-probe" });
    session.appendMessage({ role: "user", content: "hello" });
    session.appendMessage({ role: "assistant", content: "hi" });
    await exitHeadless(() => session.flush?.());
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const lines = readFileSync(join(root, "flush-probe.jsonl"), "utf8")
    .trim()
    .split("\n");
  assert.equal(lines.length, 3);
});

test("exitHeadless exits non-zero when the final flush fails", () => {
  const script = `
    const { exitHeadless } = await import(${JSON.stringify(dist("cli/headless-exit.js"))});
    await exitHeadless(async () => {
      throw new Error("disk full");
    });
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /session persist failed: disk full/);
});
