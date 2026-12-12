// Contract: dispatching an event with no registered handler resolves to
// no results, while registered handlers still run in order and a handler
// removed at runtime stops receiving events immediately.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ExtensionLoader } from "../../dist/extensions/loader.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "atom-lite-dispatch-"));
}

test("dispatch with no loaded extensions resolves to no results", async () => {
  const dir = tempDir();
  try {
    const loader = new ExtensionLoader({
      userDir: dir,
      agentDir: join(dir, "agent"),
    });
    assert.deepEqual(
      await loader.dispatchEvent("turn_start", { type: "turn_start" }),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("handler lookup tracks runtime registration and unregistration", async () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, "plain.js"), "export default () => {};\n");
    const loader = new ExtensionLoader({
      userDir: dir,
      agentDir: join(dir, "agent"),
    });
    await loader.loadAll();
    const loaded: any = loader.list()[0];
    assert.ok(loaded?.api, "loaded extension exposes its api");
    assert.equal(loader.hasEventHandler("turn_start"), false);
    assert.deepEqual(
      await loader.dispatchEvent("turn_start", { type: "turn_start" }),
      [],
    );

    const calls: unknown[] = [];
    const off = loaded.api.on("turn_start", (payload: unknown) => {
      calls.push(payload);
      return "handled";
    });
    assert.equal(loader.hasEventHandler("turn_start"), true);
    assert.deepEqual(
      await loader.dispatchEvent("turn_start", { type: "turn_start" }),
      ["handled"],
    );
    assert.equal(calls.length, 1);

    off();
    assert.equal(loader.hasEventHandler("turn_start"), false);
    assert.deepEqual(
      await loader.dispatchEvent("turn_start", { type: "turn_start" }),
      [],
    );
    assert.equal(calls.length, 1, "unregistered handler must not run again");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multiple handlers for one event run in registration order", async () => {
  const dir = tempDir();
  try {
    writeFileSync(
      join(dir, "order.js"),
      [
        "export default (api) => {",
        "  api.on('turn_start', () => 'first');",
        "  api.on('turn_start', () => 'second');",
        "};",
        "",
      ].join("\n"),
    );
    const loader = new ExtensionLoader({
      userDir: dir,
      agentDir: join(dir, "agent"),
    });
    await loader.loadAll();
    assert.equal(loader.hasEventHandler("turn_start"), true);
    assert.deepEqual(
      await loader.dispatchEvent("turn_start", { type: "turn_start" }),
      ["first", "second"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
