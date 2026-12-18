// Windows only: cmd.exe must receive the command verbatim. Regression for a
// session where libuv's MSVC-style re-quoting mangled nested quotes, so quoted
// exe paths failed and `powershell -Command "..."` echoed instead of running.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashTool } from "../../dist/tools/index.js";
import type { ToolContext } from "../../dist/tools/types.js";

const windows = { skip: process.platform !== "win32" };

function ctx(workspace: string): ToolContext {
  return { workspace, signal: new AbortController().signal };
}

test("quoted paths with spaces survive the shell", windows, async () => {
  const workspace = mkdtempSync(join(tmpdir(), "bash win quote "));
  const marker = join(workspace, "marker.txt");
  writeFileSync(marker, "quoted-path-ok");
  const r = await bashTool.execute(
    {
      id: "1",
      name: "bash",
      arguments: { command: `type "${marker}"` },
    },
    ctx(workspace),
  );
  assert.equal(r.isError, undefined, r.content);
  assert.match(r.content, /quoted-path-ok/);
});

test("nested quotes reach powershell intact", windows, async () => {
  const workspace = mkdtempSync(join(tmpdir(), "bash-win-nested-"));
  const marker = join(workspace, "nested.txt");
  const r = await bashTool.execute(
    {
      id: "2",
      name: "bash",
      arguments: {
        command: `powershell -NoProfile -Command "Set-Content -Path '${marker}' -Value nested-ok"`,
      },
    },
    ctx(workspace),
  );
  assert.equal(r.isError, undefined, r.content);
  assert.equal(readFileSync(marker, "utf8").trim(), "nested-ok");
});
