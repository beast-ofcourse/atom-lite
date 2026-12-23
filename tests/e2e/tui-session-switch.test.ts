// E2E (PTY): drive the real interactive TUI and verify transcript rendering
// survives /new and /sessions resume.
//
// Regression: /new called content.clear() on the outer VStack
// ([banner, startupSummary, transcript.container]) instead of resetting the
// transcript, detaching transcript.container from the layout. Every later
// user/agent message rendered into the detached container and never showed,
// and resumeSession/restoreTranscript (which only refills the container)
// could not recover the display. Sessions themselves persisted correctly.
//
// The stub provider is a local http server; no external network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";

const require = createRequire(import.meta.url);
const pty = require("node-pty") as typeof import("node-pty");

const REPLY = "AGENTREPLYOK";
const FIRST_USER = "firstuserTOKENONE";
const SECOND_USER = "seconduserTOKENTWO";

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("/new keeps rendering and /sessions resume restores the transcript", async () => {
  let server: Server | undefined;
  let proc: ReturnType<typeof pty.spawn> | undefined;
  try {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (
        req.method === "POST" &&
        (req.url ?? "").endsWith("/chat/completions")
      ) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: REPLY } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {} }],
            usage: {
              prompt_tokens: 12,
              completion_tokens: 8,
              total_tokens: 20,
            },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;

    const root = mkdtempSync(join(tmpdir(), "atom-tui-session-switch-"));
    const home = join(root, "home");
    const configHome = join(root, "config");
    const project = join(root, "project");
    for (const dir of [home, configHome, project]) {
      mkdirSync(dir, { recursive: true });
    }
    const userConfigDir = join(configHome, "atom-lite");
    mkdirSync(userConfigDir, { recursive: true });
    writeFileSync(
      join(userConfigDir, "config.json"),
      JSON.stringify({
        defaultProvider: "stub",
        providers: {
          stub: {
            type: "openai-compatible",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            model: "e2e-model",
            apiKey: "e2e-key",
          },
        },
        extensions: { trustedProjects: [realpathSync(project)] },
      }),
    );

    let raw = "";
    proc = pty.spawn(
      process.execPath,
      [join(process.cwd(), "dist", "cli", "main.js")],
      {
        name: "xterm-256color",
        cols: 120,
        rows: 30,
        cwd: project,
        env: {
          ...process.env,
          ATOM_LITE_TELEMETRY: "0",
          HOME: home,
          XDG_CONFIG_HOME: configHome,
          TERM: "xterm-256color",
          NO_COLOR: "1",
        },
      },
    );
    proc.onData((data: string) => {
      raw += data;
    });

    async function waitFor(
      needle: string,
      since: number,
      label: string,
      timeoutMs = 20000,
    ): Promise<void> {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (stripAnsi(raw.slice(since)).includes(needle)) return;
        await sleep(150);
      }
      assert.fail(
        `timed out waiting for ${label} (${JSON.stringify(needle)}); ` +
          `tail: ${stripAnsi(raw.slice(since)).slice(-800)}`,
      );
    }

    await waitFor("ready", 0, "TUI footer");

    proc.write(`${FIRST_USER}\r`);
    await waitFor(REPLY, 0, "first agent reply to render");

    const afterNew = raw.length;
    proc.write("/new\r");
    await sleep(1000);
    proc.write(`${SECOND_USER}\r`);
    await waitFor(REPLY, afterNew, "agent reply after /new to render");

    proc.write("/sessions\r");
    await waitFor("Resume session", afterNew, "session picker to open");
    // Filter the picker to the first session by its title token, then select
    // it. Typing is order-independent (selection resets to the first match).
    proc.write(FIRST_USER);
    await sleep(600);
    const beforeResume = raw.length;
    proc.write("\r");
    await waitFor("resumed session", beforeResume, "resume notice to render");
    assert.ok(
      stripAnsi(raw.slice(beforeResume)).includes(FIRST_USER),
      `resumed transcript should show the first turn; tail: ${stripAnsi(raw.slice(beforeResume)).slice(-800)}`,
    );
  } finally {
    proc?.kill();
    server?.close();
  }
});
