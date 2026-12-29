// E2E (PTY): files selected through @ mentions and /attach reach the model
// with an `[Attached local files]` suffix, stay plain in the transcript,
// persist in the session log, and behave correctly on undo and refusal.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  truncateSync,
} from "node:fs";
import { execSync } from "node:child_process";
import { join } from "node:path";
import {
  createWorkspace,
  lastUserText,
  sleep,
  sseText,
  startStubProvider,
  startTui,
} from "./harness.ts";

function sessionLogText(ws: { configHome: string }): string {
  const dir = join(ws.configHome, "atom-lite", "sessions");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n");
}

test("TUI @ mention attaches a file to the model and transcript stays plain", async () => {
  const stub = await startStubProvider((n) => sseText(`REPLY-${n}`));
  const ws = createWorkspace({
    port: stub.port,
    files: { "note.txt": "note body\n" },
  });
  const noFdBin = join(ws.root, "no-fd-bin");
  mkdirSync(noFdBin, { recursive: true });
  symlinkSync(
    execSync("command -v git", { encoding: "utf8" }).trim(),
    join(noFdBin, "git"),
  );
  const tui = startTui(ws, { env: { PATH: noFdBin } });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.length();
    tui.proc.write("@note");
    await tui.waitFor("note.txt", since, "@ completion row");
    await sleep(300);
    tui.proc.write("\t");
    await tui.waitFor("attached file: note.txt", since, "attachment record");
    await sleep(200);
    tui.proc.write(" explain this");
    await sleep(200);
    tui.proc.write("\r");
    await tui.waitFor("REPLY-1", since, "turn reply");

    assert.equal(stub.requests.length, 1);
    const prompt = lastUserText(stub.requests[0]);
    assert.match(prompt, /note\.txt\s+explain this/);
    assert.match(prompt, /\[Attached local files\]/);
    assert.match(prompt, /- note\.txt\s*$/);

    const visible = stripAnsiOutput(tui.output().slice(since));
    assert.equal(
      visible.includes("[Attached local files]"),
      false,
      "the transcript must not show the internal attachment suffix",
    );
    assert.ok(
      sessionLogText(ws).includes("[Attached local files]"),
      "the persisted session log contains the suffix",
    );

    const afterUndo = tui.length();
    tui.proc.write("/undo\r");
    await tui.waitFor(
      "Undo: rewound conversation (file undo requires a git repository)",
      afterUndo,
      "undo confirmation",
    );
    await sleep(400);
    tui.proc.write("\r");
    await tui.waitFor("REPLY-2", afterUndo, "resubmitted reply");
    assert.equal(stub.requests.length, 2);
    const second = lastUserText(stub.requests[1]);
    assert.equal(
      second.includes("[Attached local files]"),
      false,
      "undo clears pending attachments",
    );
    assert.match(second, /note\.txt\s+explain this/);
  } finally {
    tui.kill();
    ws.cleanup();
    await stub.close();
  }
});

test("TUI /attach adds a workspace file and an oversize @ selection refuses the send", async () => {
  const stub = await startStubProvider((n) => sseText(`REPLY-${n}`));
  const ws = createWorkspace({
    port: stub.port,
    files: { "note.txt": "note body\n", "big.bin": "" },
  });
  truncateSync(join(ws.project, "big.bin"), 20 * 1024 * 1024 + 1);
  const noFdBin = join(ws.root, "no-fd-bin");
  mkdirSync(noFdBin, { recursive: true });
  const tui = startTui(ws, { env: { PATH: noFdBin } });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.length();
    tui.proc.write("/attach note.txt\r");
    await tui.waitFor("attached file: note.txt", since, "/attach record");
    await sleep(200);
    tui.proc.write("via command\r");
    await tui.waitFor("REPLY-1", since, "turn reply");
    assert.equal(stub.requests.length, 1);
    assert.match(lastUserText(stub.requests[0]), /- note\.txt\s*$/);

    const after = tui.length();
    tui.proc.write("@big");
    await tui.waitFor("big.bin", after, "@ completion row for big.bin");
    await sleep(300);
    tui.proc.write("\t");
    await tui.waitFor(
      "attachment unavailable: big.bin is larger than 20 MB",
      after,
      "oversize refusal on selection",
    );
    await sleep(200);
    tui.proc.write(" explain");
    await sleep(200);
    tui.proc.write("\r");
    await sleep(800);
    assert.equal(stub.requests.length, 1);
    const visible = stripAnsiOutput(tui.output().slice(after));
    assert.match(
      visible,
      /attachment unavailable: big\.bin is larger than 20 MB/,
    );
    assert.match(
      visible,
      /big\.bin\s+explain/,
      "the refused draft is restored to the composer",
    );
  } finally {
    tui.kill();
    ws.cleanup();
    await stub.close();
  }
});

test("TUI attachments survive being queued during a running turn", async () => {
  const stub = await startStubProvider(async (n) => {
    if (n === 1) await sleep(1200);
    return sseText(`REPLY-${n}`);
  });
  const ws = createWorkspace({
    port: stub.port,
    files: { "note.txt": "note body\n" },
  });
  const noFdBin = join(ws.root, "no-fd-bin");
  mkdirSync(noFdBin, { recursive: true });
  const tui = startTui(ws, { env: { PATH: noFdBin } });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.length();
    tui.proc.write("first\r");
    await tui.waitFor("first", since, "first prompt accepted");
    await sleep(250);
    tui.proc.write("@note");
    await tui.waitFor("note.txt", since, "@ completion row");
    await sleep(300);
    tui.proc.write("\t");
    await tui.waitFor("attached file: note.txt", since, "queued attachment");
    await sleep(200);
    tui.proc.write(" queued follow-up");
    await sleep(200);
    tui.proc.write("\r");
    await tui.waitFor("REPLY-2", since, "queued turn reply");
    assert.equal(stub.requests.length, 2);
    assert.equal(
      lastUserText(stub.requests[0]).includes("[Attached local files]"),
      false,
    );
    const second = lastUserText(stub.requests[1]);
    assert.match(second, /\[Attached local files\]/);
    assert.match(second, /- note\.txt\s*$/);
  } finally {
    tui.kill();
    ws.cleanup();
    await stub.close();
  }
});

test("TUI plain @ text without a picker selection is not attached", async () => {
  const stub = await startStubProvider(() => sseText("PLAIN-AT-REPLY"));
  const ws = createWorkspace({ port: stub.port });
  const noFdBin = join(ws.root, "no-fd-bin");
  mkdirSync(noFdBin, { recursive: true });
  const tui = startTui(ws, { env: { PATH: noFdBin } });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.length();
    tui.proc.write("@types/node is just text");
    await sleep(600);
    tui.proc.write("\r");
    await tui.waitFor("PLAIN-AT-REPLY", since, "turn reply");
    assert.equal(stub.requests.length, 1);
    const prompt = lastUserText(stub.requests[0]);
    assert.match(prompt, /@types\/node is just text/);
    assert.equal(prompt.includes("[Attached local files]"), false);
  } finally {
    tui.kill();
    ws.cleanup();
    await stub.close();
  }
});

function stripAnsiOutput(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}
