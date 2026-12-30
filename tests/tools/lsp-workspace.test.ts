import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initLsp, shutdownLsp } from "../../dist/lsp/index.js";
import {
  lspDefinitionTool,
  lspDiagnosticsTool,
  lspReferencesTool,
  lspSymbolsTool,
} from "../../dist/tools/index.js";
import type { ToolContext } from "../../dist/tools/types.js";

const FAKE_SERVER = resolve(
  process.cwd(),
  "tests/fixtures/lsp-fake-server.mjs",
);

function ctx(workspace: string): ToolContext {
  return { workspace, signal: new AbortController().signal };
}

test("lsp tools reject paths outside the workspace and symlink escapes", async () => {
  const ws = mkdtempSync(join(tmpdir(), "lsp-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "lsp-outside-"));
  const outsideFile = join(outside, "secret.lspdiag");
  writeFileSync(outsideFile, "export const SECRET_FROM_OUTSIDE = 1;\n");
  writeFileSync(join(ws, "inside.lspdiag"), "export const INSIDE = 1;\n");
  symlinkSync(outsideFile, join(ws, "leak.lspdiag"));

  await shutdownLsp();
  initLsp(
    {
      lsp: {
        enabled: true,
        servers: {
          fake: {
            command: process.execPath,
            args: [FAKE_SERVER],
            extensions: [".lspdiag"],
            rootMarkers: [],
            disabled: false,
          },
        },
      },
    } as any,
    ws,
  );
  try {
    const calls = [
      [lspDiagnosticsTool, { path: "leak.lspdiag" }],
      [lspDefinitionTool, { path: "leak.lspdiag", line: 1, character: 1 }],
      [lspReferencesTool, { path: "leak.lspdiag", line: 1, character: 1 }],
      [lspSymbolsTool, { path: "leak.lspdiag" }],
      [lspDiagnosticsTool, { path: outsideFile }],
      [lspDefinitionTool, { path: outsideFile, line: 1, character: 1 }],
    ] as const;
    for (const [tool, args] of calls) {
      const r = await tool.execute(
        { id: "1", name: tool.definition.name, arguments: args },
        ctx(ws),
      );
      assert.equal(r.isError, true, tool.definition.name);
      assert.equal(r.content, "PATH_OUTSIDE_WORKSPACE", tool.definition.name);
    }

    const inside = await lspSymbolsTool.execute(
      { id: "2", name: "lsp_symbols", arguments: { path: "inside.lspdiag" } },
      ctx(ws),
    );
    assert.ok(!inside.isError, inside.content);
    assert.match(inside.content, /Foo/);
  } finally {
    await shutdownLsp();
  }
});
