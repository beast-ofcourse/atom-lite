// E2E (PTY): `@` file completion works in the real TUI both with and without
// an `fd` binary on PATH. Without fd it uses the built-in bounded workspace
// walk; with fd it keeps using the external binary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createWorkspace,
  lastUserText,
  sseText,
  startStubProvider,
  startTui,
} from "./harness.ts";

test("TUI @ completion lists workspace files without fd", async () => {
  const stub = await startStubProvider(() => sseText("REPLY-NO-FD"));
  const ws = createWorkspace({
    port: stub.port,
    files: { "note.txt": "hello from note\n" },
  });
  const noFdBin = join(ws.root, "no-fd-bin");
  mkdirSync(noFdBin, { recursive: true });
  const tui = startTui(ws, { env: { PATH: noFdBin } });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.length();
    tui.proc.write("@note");
    await tui.waitFor("note.txt", since, "@ fallback completion row");
    await new Promise((resolve) => setTimeout(resolve, 600));
    tui.proc.write("\t");
    await tui.waitFor("attached file: note.txt", since, "attachment record");
    await new Promise((resolve) => setTimeout(resolve, 300));
    tui.proc.write(" hello");
    await new Promise((resolve) => setTimeout(resolve, 300));
    tui.proc.write("\r");
    await tui.waitFor("REPLY-NO-FD", since, "turn reply");
    assert.equal(stub.requests.length, 1);
    const prompt = lastUserText(stub.requests[0]);
    assert.match(prompt, /note\.txt\s+hello/);
  } finally {
    tui.kill();
    ws.cleanup();
    await stub.close();
  }
});

test("TUI @ completion still uses fd when it is present", async () => {
  const stub = await startStubProvider(() => sseText("REPLY-FD"));
  const ws = createWorkspace({
    port: stub.port,
    files: { "note.txt": "hello from note\n" },
  });
  const fdBin = join(ws.root, "fd-bin");
  mkdirSync(fdBin, { recursive: true });
  const fakeFd = join(fdBin, "fd");
  writeFileSync(fakeFd, "#!/bin/sh\nprintf 'note.txt\\n'\n");
  chmodSync(fakeFd, 0o755);
  const tui = startTui(ws, { env: { PATH: fdBin } });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.length();
    tui.proc.write("@note");
    await tui.waitFor("note.txt", since, "@ fd completion row");
    await new Promise((resolve) => setTimeout(resolve, 600));
    tui.proc.write("\t");
    await tui.waitFor("attached file: note.txt", since, "attachment record");
    await new Promise((resolve) => setTimeout(resolve, 300));
    tui.proc.write(" from fd");
    await new Promise((resolve) => setTimeout(resolve, 300));
    tui.proc.write("\r");
    await tui.waitFor("REPLY-FD", since, "turn reply");
    assert.equal(stub.requests.length, 1);
    const prompt = lastUserText(stub.requests[0]);
    assert.match(prompt, /note\.txt\s+from fd/);
  } finally {
    tui.kill();
    ws.cleanup();
    await stub.close();
  }
});
