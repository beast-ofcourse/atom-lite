import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LuaFactory, type LuaEngine } from "wasmoon";
import { ExtensionLoader } from "../../dist/extensions/loader.js";
import { createLuaModuleRuntime } from "../../dist/extensions/lua.js";

// Pins M11: every Lua engine backing an extension must be closed exactly once
// on dispose, on reload, and on a failed load, and dispose must stay idempotent.

type CapturedEngine = {
  engine: LuaEngine;
  closeCalls: number;
  apiAtClose: unknown;
};

function captureEngines(): {
  engines: CapturedEngine[];
  restore: () => void;
} {
  const prototype = LuaFactory.prototype;
  const createEngine = prototype.createEngine;
  const engines: CapturedEngine[] = [];
  prototype.createEngine = async function (
    this: LuaFactory,
    options?: Parameters<typeof createEngine>[0],
  ) {
    const engine = await createEngine.call(this, options);
    const close = engine.global.close.bind(engine.global);
    const captured: CapturedEngine = {
      engine,
      closeCalls: 0,
      apiAtClose: "not-closed",
    };
    engine.global.close = () => {
      captured.closeCalls++;
      captured.apiAtClose = engine.global.get("__js_api");
      close();
    };
    engines.push(captured);
    return engine;
  };
  return {
    engines,
    restore: () => {
      prototype.createEngine = createEngine;
    },
  };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "atom-lite-m11-"));
}

function writeExtension(dir: string, source: string): string {
  const entryPath = join(dir, "extension.lua");
  writeFileSync(entryPath, source);
  return entryPath;
}

test("dispose closes the Lua engine exactly once and is idempotent", async () => {
  const dir = tempDir();
  const capture = captureEngines();
  try {
    const runtime = createLuaModuleRuntime(1_000);
    const module = await runtime.load(
      writeExtension(dir, "activate = function(pi) end\n"),
    );
    assert.equal(capture.engines.length, 1);

    module.dispose?.();
    module.dispose?.();

    const [captured] = capture.engines;
    assert.equal(captured.closeCalls, 1);
    assert.equal(captured.engine.global.isClosed(), true);
    assert.equal(captured.apiAtClose, null);
  } finally {
    capture.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reloading N times closes every engine it replaces", async () => {
  const dir = tempDir();
  const capture = captureEngines();
  try {
    const runtime = createLuaModuleRuntime(1_000);
    const entryPath = writeExtension(dir, "activate = function(pi) end\n");
    for (let reload = 0; reload < 5; reload++) {
      const module = await runtime.load(entryPath);
      module.dispose?.();
    }

    assert.equal(capture.engines.length, 5);
    for (const captured of capture.engines) {
      assert.equal(captured.closeCalls, 1);
      assert.equal(captured.engine.global.isClosed(), true);
    }
  } finally {
    capture.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed load closes the engine", async () => {
  const dir = tempDir();
  const capture = captureEngines();
  try {
    const runtime = createLuaModuleRuntime(1_000);
    for (const source of ["activate = function(pi)\n", "local nothing = 1\n"]) {
      await assert.rejects(() => runtime.load(writeExtension(dir, source)));
      const captured = capture.engines.at(-1)!;
      assert.equal(captured.closeCalls, 1);
      assert.equal(captured.engine.global.isClosed(), true);
    }
  } finally {
    capture.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dispose is a no-op when the engine is already closed", async () => {
  const dir = tempDir();
  const capture = captureEngines();
  try {
    const runtime = createLuaModuleRuntime(1_000);
    const module = await runtime.load(
      writeExtension(dir, "activate = function(pi) end\n"),
    );
    const [captured] = capture.engines;

    captured.engine.global.close();
    assert.equal(captured.closeCalls, 1);

    module.dispose?.();
    module.dispose?.();
    assert.equal(captured.closeCalls, 1);
  } finally {
    capture.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed activation defers close until the harness test runs", async () => {
  const dir = tempDir();
  const capture = captureEngines();
  try {
    const runtime = createLuaModuleRuntime(1_000);
    const module = await runtime.load(
      writeExtension(
        dir,
        [
          "activate = function(pi)",
          "  error('activation boom')",
          "end",
          "test = function(ctx) end",
          "",
        ].join("\n"),
      ),
    );

    await assert.rejects(() => module.factory!({} as never));
    module.dispose?.();
    module.dispose?.();
    const [captured] = capture.engines;
    assert.equal(captured.closeCalls, 0);

    await (module.exports.test as (ctx: unknown) => Promise<unknown>)({});
    assert.equal(captured.closeCalls, 1);
    assert.equal(captured.engine.global.isClosed(), true);
  } finally {
    capture.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unloading a loaded extension closes its Lua engine", async () => {
  const dir = tempDir();
  const capture = captureEngines();
  try {
    writeFileSync(
      join(dir, "unload.lua"),
      [
        "activate = function(pi)",
        "  pi.on('turn_start', function() end)",
        "end",
        "",
      ].join("\n"),
    );
    const loader = new ExtensionLoader({
      userDir: dir,
      agentDir: join(dir, "agent"),
    });
    await loader.loadAll();
    assert.equal(loader.list()[0].status, "loaded");
    assert.equal(capture.engines.length, 1);
    assert.equal(capture.engines[0].closeCalls, 0);

    await loader.unloadAll();
    assert.equal(capture.engines[0].closeCalls, 1);
    assert.equal(capture.engines[0].engine.global.isClosed(), true);
  } finally {
    capture.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});
