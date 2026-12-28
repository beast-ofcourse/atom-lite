// E2E: the real binary creates a session, then `atom-lite export` renders that
// session to Markdown and JSON with the shared export module, preserving
// redaction, --force, error messages, and exit codes. The TUI /export command
// keeps working through the same renderer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createWorkspace,
  lastUserText,
  runCli,
  sleep,
  sseText,
  startStubProvider,
  startTui,
} from "./harness.ts";

const SECRET = "sk-abcdefgh12345678";

async function createSession(
  ws: ReturnType<typeof createWorkspace>,
  prompt: string,
): Promise<string> {
  const turn = await runCli(ws, ["--json", prompt]);
  assert.equal(turn.status, 0, turn.stderr);
  const parsed = JSON.parse(turn.stdout.trim());
  assert.equal(typeof parsed.sessionId, "string");
  return parsed.sessionId;
}

test("atom-lite export writes Markdown and JSON, defaults to the latest session, and enforces force/redaction", async () => {
  const stub = await startStubProvider(() =>
    sseText("EXPORT-REPLY with token sk-replysecret12345678"),
  );
  const ws = createWorkspace({ port: stub.port });
  try {
    const prompt = `Fix the leak key=${SECRET}`;
    const sessionId = await createSession(ws, prompt);

    const mdPath = join(ws.project, "out.md");
    const md = await runCli(ws, [
      "export",
      sessionId,
      "--format",
      "md",
      "--out",
      mdPath,
    ]);
    assert.equal(md.status, 0, md.stderr);
    assert.equal(md.stdout.trim(), `exported session to ${mdPath}`);
    const mdText = readFileSync(mdPath, "utf8");
    assert.match(mdText, /^# Session /);
    assert.match(mdText, /Fix the leak key=\[REDACTED\]/);
    assert.match(mdText, /EXPORT-REPLY with token \[REDACTED\]/);
    assert.equal(mdText.includes(SECRET), false);

    const json = await runCli(ws, ["export", sessionId, "--format", "json"]);
    assert.equal(json.status, 0, json.stderr);
    const jsonPath = join(ws.project, `${sessionId}.json`);
    assert.equal(json.stdout.trim(), `exported session to ${sessionId}.json`);
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
    assert.equal(parsed.version, 1);
    assert.equal(parsed.session.id, sessionId);
    assert.equal(parsed.session.messageCount, 2);
    assert.equal(Array.isArray(parsed.messages), true);
    assert.equal(Array.isArray(parsed.events), true);
    assert.equal(JSON.stringify(parsed).includes(SECRET), false);

    const latestPath = join(ws.project, "latest.md");
    const latest = await runCli(ws, ["export", "--out", latestPath]);
    assert.equal(latest.status, 0, latest.stderr);
    assert.match(readFileSync(latestPath, "utf8"), /Fix the leak/);

    const before = readFileSync(mdPath, "utf8");
    const refused = await runCli(ws, ["export", sessionId, "--out", mdPath]);
    assert.equal(refused.status, 1);
    assert.match(
      refused.stderr,
      new RegExp(
        `export refused: ${mdPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} already exists \\(use --force\\)`,
      ),
    );
    assert.equal(readFileSync(mdPath, "utf8"), before);

    const forced = await runCli(ws, [
      "export",
      sessionId,
      "--out",
      mdPath,
      "--force",
      "--no-redact",
    ]);
    assert.equal(forced.status, 0, forced.stderr);
    assert.match(
      forced.stderr,
      /warning: redaction disabled; secrets may be written to disk/,
    );
    const forcedText = readFileSync(mdPath, "utf8");
    assert.equal(forcedText.includes(SECRET), true);

    const unknownFormat = await runCli(ws, [
      "export",
      sessionId,
      "--format",
      "pdf",
    ]);
    assert.equal(unknownFormat.status, 1);
    assert.equal(
      unknownFormat.stderr.trim(),
      "unsupported export format: pdf (use md, json, or html)",
    );
    assert.equal(existsSync(join(ws.project, `${sessionId}.pdf`)), false);

    const unknownSession = await runCli(ws, ["export", "no-such-session"]);
    assert.equal(unknownSession.status, 1);
    assert.equal(
      unknownSession.stderr.trim(),
      "session not found: no-such-session",
    );
  } finally {
    ws.cleanup();
    await stub.close();
  }
});

test("TUI /export still writes Markdown through the shared renderer", async () => {
  const stub = await startStubProvider(() => sseText("TUI-EXPORT-REPLY"));
  const ws = createWorkspace({ port: stub.port });
  const tui = startTui(ws);
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.length();
    tui.proc.write(`hello ${SECRET}\r`);
    await tui.waitFor("TUI-EXPORT-REPLY", since, "turn reply");
    await sleep(300);
    tui.proc.write("/export tui-out.md --format md\r");
    await tui.waitFor(
      "exported session to tui-out.md",
      since,
      "export confirmation",
    );
    const text = readFileSync(join(ws.project, "tui-out.md"), "utf8");
    assert.match(text, /TUI-EXPORT-REPLY/);
    assert.match(text, /\[REDACTED\]/);
    assert.equal(text.includes(SECRET), false);
    assert.equal(stub.requests.length, 1);
    assert.match(lastUserText(stub.requests[0]), /hello sk-/);
  } finally {
    tui.kill();
    ws.cleanup();
    await stub.close();
  }
});
