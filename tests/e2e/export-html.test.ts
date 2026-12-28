// E2E: HTML export through the real binary produces one self-contained,
// escaped document containing thinking, tool calls and arguments, Markdown,
// tool output, an embedded tool-result image, and redaction. The TUI
// `/export --format html` path and force/no-redact rules match Markdown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createWorkspace,
  runCli,
  sleep,
  sseText,
  sseToolCall,
  startStubProvider,
  startTui,
} from "./harness.ts";

const SECRET = "sk-abcdefgh12345678";
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const INJECTION = `<script>alert('x')</script>`;

test("atom-lite export --format html renders a complete, escaped, redacted transcript", async () => {
  const stub = await startStubProvider((n) => {
    if (n === 1) {
      const response = sseToolCall("call_read_1", "read", {
        path: "shot.png",
      });
      const choice = (
        response.choices as Array<{ delta: Record<string, unknown> }>
      )[0];
      choice.delta.reasoning_content = `Thinking about ${INJECTION}`;
      return response;
    }
    return sseText(
      "**bold** answer\n\n```ts\nconst answer = 1;\n```\n\nHTML-FINAL-REPLY",
    );
  });
  const ws = createWorkspace({ port: stub.port });
  try {
    writeFileSync(
      join(ws.project, "shot.png"),
      Buffer.from(PNG_BASE64, "base64"),
    );
    const prompt = `Please inspect ${INJECTION} key=${SECRET}`;
    const turn = await runCli(ws, ["--json", prompt]);
    assert.equal(turn.status, 0, turn.stderr);
    const sessionId = JSON.parse(turn.stdout.trim()).sessionId;
    assert.equal(stub.requests.length, 2);

    const outPath = join(ws.project, "report.html");
    const exported = await runCli(ws, [
      "export",
      sessionId,
      "--format",
      "html",
      "--out",
      outPath,
    ]);
    assert.equal(exported.status, 0, exported.stderr);
    assert.equal(exported.stdout.trim(), `exported session to ${outPath}`);
    const html = readFileSync(outPath, "utf8");

    assert.match(html, /^<!doctype html>/);
    assert.match(html, /<meta charset="utf-8">/);
    assert.match(html, /<title>/);
    assert.match(html, /Table of contents/);
    assert.match(
      html,
      /Please inspect &lt;script&gt;alert\(&#39;x&#39;\)&lt;\/script&gt;/,
    );
    assert.match(html, /<strong>bold<\/strong>/);
    assert.match(html, /language-ts/);
    assert.match(html, /<details class="thinking">/);
    assert.match(html, /Thinking about &lt;script&gt;/);
    assert.match(html, /Tool call: read/);
    assert.match(html, /shot\.png/);
    assert.match(html, /Tool result: read/);
    assert.equal(html.includes(`data:image/png;base64,${PNG_BASE64}`), true);
    assert.match(html, /HTML-FINAL-REPLY/);
    assert.match(html, /\[REDACTED\]/);
    assert.equal(html.includes(SECRET), false);
    assert.equal(html.includes(INJECTION), false);
    assert.equal(/<script/i.test(html), false);
    assert.equal(/<link[^>]+href=/i.test(html), false);
    assert.equal(/(?:src|href)=["']https?:\/\//i.test(html), false);

    const refused = await runCli(ws, [
      "export",
      sessionId,
      "--format",
      "html",
      "--out",
      outPath,
    ]);
    assert.equal(refused.status, 1);
    assert.match(
      refused.stderr,
      /export refused: .* already exists \(use --force\)/,
    );

    const noRedact = await runCli(ws, [
      "export",
      sessionId,
      "--format",
      "html",
      "--out",
      outPath,
      "--force",
      "--no-redact",
    ]);
    assert.equal(noRedact.status, 0, noRedact.stderr);
    assert.match(
      noRedact.stderr,
      /warning: redaction disabled; secrets may be written to disk/,
    );
    const rawHtml = readFileSync(outPath, "utf8");
    assert.equal(rawHtml.includes(SECRET), true);
    assert.equal(rawHtml.includes(INJECTION), false);
  } finally {
    ws.cleanup();
    await stub.close();
  }
});

test("TUI /export --format html writes the same self-contained document", async () => {
  const stub = await startStubProvider(() => sseText("TUI-HTML-REPLY"));
  const ws = createWorkspace({ port: stub.port });
  const tui = startTui(ws);
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.length();
    tui.proc.write(`hello ${SECRET}\r`);
    await tui.waitFor("TUI-HTML-REPLY", since, "turn reply");
    await sleep(300);
    tui.proc.write("/export tui-out.html --format html\r");
    await tui.waitFor(
      "exported session to tui-out.html",
      since,
      "html export confirmation",
    );
    const html = readFileSync(join(ws.project, "tui-out.html"), "utf8");
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /TUI-HTML-REPLY/);
    assert.match(html, /\[REDACTED\]/);
    assert.equal(html.includes(SECRET), false);
  } finally {
    tui.kill();
    ws.cleanup();
    await stub.close();
  }
});
