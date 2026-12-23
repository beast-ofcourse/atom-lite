import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  initLsp,
  lspEnabled,
  setLspEnabled,
  touchFile,
  getDiagnostics,
  shutdownLsp,
} from "../../dist/lsp/index.js";
import { lspDiagnosticsTool } from "../../dist/tools/index.js";

const FAKE = resolve(process.cwd(), "tests/fixtures/lsp-fake-server.mjs");

function fakeConfig(enabled: boolean) {
  return {
    lsp: {
      enabled,
      servers: {
        fake: {
          command: "node",
          args: [FAKE],
          extensions: [".ts"],
          rootMarkers: [],
          disabled: false,
        },
      },
    },
  } as any;
}

test("LSP is disabled by default", () => {
  const config = { lsp: { enabled: false, servers: {} } } as any;
  initLsp(config, process.cwd());
  assert.equal(lspEnabled(), false);
});

test("touchFile is a no-op when disabled", async () => {
  const config = { lsp: { enabled: false, servers: {} } } as any;
  initLsp(config, process.cwd());
  await touchFile("/tmp/nonexistent.ts");
  const d = await getDiagnostics("/tmp/nonexistent.ts");
  assert.equal(d.size, 0);
  await shutdownLsp();
});

test("setLspEnabled enables at runtime and disabling shuts down clients", async () => {
  const ws = mkdtempSync(join(tmpdir(), "lsp-toggle-"));
  writeFileSync(join(ws, "a.ts"), "const x = 1;\n");
  const file = join(ws, "a.ts");
  initLsp(fakeConfig(false), ws);
  assert.equal(lspEnabled(), false);

  const disabledCall = await lspDiagnosticsTool.execute(
    { id: "call-1", name: "lsp_diagnostics", arguments: { path: "a.ts" } },
    { workspace: ws } as any,
  );
  assert.match(disabledCall.content, /^LSP_DISABLED: enable LSP with \/lsp/);

  await setLspEnabled(true);
  assert.equal(lspEnabled(), true);
  await touchFile(file);
  const diagnostics = await getDiagnostics(file);
  assert.equal(diagnostics.size, 1);

  await setLspEnabled(false);
  assert.equal(lspEnabled(), false);
  assert.equal((await getDiagnostics(file)).size, 0);

  await setLspEnabled(true);
  await touchFile(file);
  assert.equal((await getDiagnostics(file)).size, 1);
  await setLspEnabled(false);
  await shutdownLsp();
});

test("setLspEnabled(false) shuts down every active client", async () => {
  const ws = mkdtempSync(join(tmpdir(), "lsp-toggle-shutdown-"));
  writeFileSync(join(ws, "a.ts"), "const x = 1;\n");
  initLsp(fakeConfig(true), ws);
  await touchFile(join(ws, "a.ts"));
  const { LspClient } = await import("../../dist/lsp/client.js");
  let shutdowns = 0;
  const originalShutdown = LspClient.prototype.shutdown;
  LspClient.prototype.shutdown = async function () {
    shutdowns++;
    await originalShutdown.call(this);
  };
  try {
    await setLspEnabled(false);
    await setLspEnabled(false);
  } finally {
    LspClient.prototype.shutdown = originalShutdown;
  }
  assert.equal(lspEnabled(), false);
  assert.equal(shutdowns, 1);
});
