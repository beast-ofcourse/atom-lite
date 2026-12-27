// E2E (PTY): drive the real interactive TUI to verify /bash-only toggles the
// runtime flag, updates the status line, changes the provider request, and
// resets to the config default on /new and session resume.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { BASH_ONLY_INSTRUCTION } from "../../dist/runtime/modes.js";

const require = createRequire(import.meta.url);
const pty = require("node-pty") as typeof import("node-pty");

const cleanup: Array<() => void> = [];

after(() => {
  for (const fn of cleanup) fn();
});

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface CapturedRequest {
  tools?: Array<{ function?: { name?: string } }>;
  messages?: Array<{ role?: string; content?: unknown }>;
}

function messageText(message: { content?: unknown }): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part: { type?: string; text?: string }) =>
      part?.type === "text" ? (part.text ?? "") : "",
    )
    .join("");
}

function sseToolCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  return {
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id,
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
      },
    ],
  };
}

function sseText(text: string): Record<string, unknown> {
  return { choices: [{ delta: { content: text } }] };
}

type Responder = (requestNumber: number) => Record<string, unknown>;

async function startStubProvider(
  responder: Responder,
): Promise<{ port: number; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (
      req.method === "POST" &&
      (req.url ?? "").endsWith("/chat/completions")
    ) {
      requests.push(
        JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedRequest,
      );
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(responder(requests.length))}\n\n`);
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
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  cleanup.push(() => server.close());
  return { port: (server.address() as { port: number }).port, requests };
}

function createWorkspace(
  port: number,
  runtime?: Record<string, unknown>,
): {
  home: string;
  configHome: string;
  agentDir: string;
  project: string;
  configPath: string;
} {
  const root = mkdtempSync(join(tmpdir(), "atom-tui-bash-only-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  for (const dir of [home, configHome, agentDir, project]) {
    mkdirSync(dir, { recursive: true });
  }
  const userConfigDir = join(configHome, "atom-lite");
  mkdirSync(userConfigDir, { recursive: true });
  const configPath = join(userConfigDir, "config.json");
  writeFileSync(
    configPath,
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
      ...(runtime ? { runtime } : {}),
    }),
  );
  writeFileSync(join(project, "note.txt"), "note-body\n");
  return { home, configHome, agentDir, project, configPath };
}

function startTui(ws: {
  home: string;
  configHome: string;
  agentDir: string;
  project: string;
}) {
  let raw = "";
  const proc = pty.spawn(
    process.execPath,
    [join(process.cwd(), "dist", "cli", "main.js")],
    {
      name: "xterm-256color",
      cols: 140,
      rows: 36,
      cwd: ws.project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: ws.home,
        XDG_CONFIG_HOME: ws.configHome,
        PI_CODING_AGENT_DIR: ws.agentDir,
        TERM: "xterm-256color",
        NO_COLOR: "1",
      },
    },
  );
  proc.onData((data: string) => {
    raw += data;
  });
  cleanup.push(() => proc.kill());

  async function waitFor(
    needle: string,
    since: number,
    label: string,
    timeoutMs = 30000,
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

  return {
    proc,
    waitFor,
    output: () => raw,
    length: () => raw.length,
  };
}

function hasBashOnlyInstruction(request: CapturedRequest): boolean {
  return (request.messages ?? []).some(
    (message) =>
      message.role === "system" &&
      messageText(message) === BASH_ONLY_INSTRUCTION,
  );
}

function toolNames(request: CapturedRequest): string[] {
  return (request.tools ?? []).map((tool) => tool.function?.name ?? "");
}

test("TUI /bash-only toggles the shell-only surface and status line live", async () => {
  const stub = await startStubProvider((requestNumber) => {
    if (requestNumber === 1) {
      return sseToolCall("call_read_1", "read", { path: "note.txt" });
    }
    if (requestNumber === 2) {
      return sseToolCall("call_bash_2", "bash", {
        command: "echo TUI-BASH-OK",
      });
    }
    if (requestNumber === 3) return sseText("TUI-BASH-ONLY-OK");
    if (requestNumber === 4) return sseText("AFTER-OFF-OK");
    return sseText("AFTER-NEW-OK");
  });
  const ws = createWorkspace(stub.port);
  const originalConfig = readFileSync(ws.configPath, "utf8");
  const tui = startTui(ws);
  await tui.waitFor("ready", 0, "TUI footer");

  const afterToggleOn = tui.length();
  tui.proc.write("/bash-only\r");
  await tui.waitFor(
    "bash-only: on — applies next turn",
    afterToggleOn,
    "toggle-on confirmation",
  );
  await sleep(300);
  assert.match(
    stripAnsi(tui.output().slice(afterToggleOn)),
    /mode:yolo\s+bash-only/,
    "status line shows the bash-only indicator next to the mode",
  );

  const afterPrompt = tui.length();
  tui.proc.write("inspect note.txt\r");
  await tui.waitFor("TUI-BASH-ONLY-OK", afterPrompt, "bash-only turn reply");
  await tui.waitFor("tok/s", afterPrompt, "bash-only turn finished");
  await sleep(300);
  assert.equal(stub.requests.length, 3);
  assert.deepEqual(toolNames(stub.requests[0]!), ["bash"]);
  assert.ok(
    hasBashOnlyInstruction(stub.requests[0]!),
    "bash-only instruction present in request 1",
  );

  const afterToggleOff = tui.length();
  tui.proc.write("/bash-only off\r");
  await tui.waitFor(
    "bash-only: off — applies next turn",
    afterToggleOff,
    "toggle-off confirmation",
  );
  await sleep(300);
  assert.doesNotMatch(
    stripAnsi(tui.output().slice(afterToggleOff)),
    /mode:yolo\s+bash-only/,
    "status line drops the bash-only indicator after toggle off",
  );

  const afterSecondPrompt = tui.length();
  tui.proc.write("inspect note.txt\r");
  await tui.waitFor("AFTER-OFF-OK", afterSecondPrompt, "post-toggle reply");
  await tui.waitFor("tok/s", afterSecondPrompt, "post-toggle turn finished");
  await sleep(300);
  assert.equal(stub.requests.length, 4);
  const afterOffNames = toolNames(stub.requests[3]!);
  assert.ok(afterOffNames.includes("bash"), afterOffNames.join(","));
  assert.ok(afterOffNames.includes("read"), afterOffNames.join(","));
  assert.ok(
    !hasBashOnlyInstruction(stub.requests[3]!),
    "bash-only instruction absent after toggle off",
  );

  const afterToggleOnAgain = tui.length();
  tui.proc.write("/bash-only on\r");
  await tui.waitFor(
    "bash-only: on — applies next turn",
    afterToggleOnAgain,
    "toggle-on before /new",
  );
  const afterNew = tui.length();
  tui.proc.write("/new\r");
  await sleep(800);
  tui.proc.write("inspect note.txt\r");
  await tui.waitFor("AFTER-NEW-OK", afterNew, "reply after /new");
  assert.equal(stub.requests.length, 5);
  const afterNewNames = toolNames(stub.requests[4]!);
  assert.ok(afterNewNames.includes("bash"), afterNewNames.join(","));
  assert.ok(afterNewNames.includes("read"), afterNewNames.join(","));
  assert.ok(
    !hasBashOnlyInstruction(stub.requests[4]!),
    "bash-only instruction absent after /new reset",
  );
  assert.equal(
    readFileSync(ws.configPath, "utf8"),
    originalConfig,
    "/bash-only toggles never rewrite the config file",
  );
});

test("TUI session resume resets bash-only to the config default", async () => {
  const stub = await startStubProvider((requestNumber) => {
    if (requestNumber === 1) return sseText("FIRST-SESSION-OK");
    if (requestNumber === 2) return sseText("RESUMED-OK");
    return sseText("UNEXPECTED");
  });
  const ws = createWorkspace(stub.port);
  const tui = startTui(ws);
  await tui.waitFor("ready", 0, "TUI footer");

  const afterFirstPrompt = tui.length();
  tui.proc.write("unique-first-prompt\r");
  await tui.waitFor("FIRST-SESSION-OK", afterFirstPrompt, "first reply");
  await tui.waitFor("tok/s", afterFirstPrompt, "first turn finished");
  assert.ok(toolNames(stub.requests[0]!).includes("read"));

  tui.proc.write("/new\r");
  await sleep(800);

  const afterToggleOn = tui.length();
  tui.proc.write("/bash-only\r");
  await tui.waitFor(
    "bash-only: on — applies next turn",
    afterToggleOn,
    "toggle-on confirmation",
  );

  const afterSessions = tui.length();
  tui.proc.write("/sessions\r");
  await tui.waitFor("Resume session", afterSessions, "session picker");
  await sleep(300);
  tui.proc.write("unique-first-prompt");
  await sleep(600);
  const afterResume = tui.length();
  tui.proc.write("\r");
  await tui.waitFor("resumed session", afterResume, "resume notice");

  const afterResumedPrompt = tui.length();
  tui.proc.write("second prompt\r");
  await tui.waitFor("RESUMED-OK", afterResumedPrompt, "resumed reply");
  assert.equal(stub.requests.length, 2);
  const resumedNames = toolNames(stub.requests[1]!);
  assert.ok(resumedNames.includes("read"), resumedNames.join(","));
  assert.ok(resumedNames.includes("bash"), resumedNames.join(","));
  assert.ok(
    !hasBashOnlyInstruction(stub.requests[1]!),
    "bash-only instruction absent after resume reset",
  );
});

test("TUI /new resets bash-only to config true after a session toggle off", async () => {
  const stub = await startStubProvider((requestNumber) => {
    if (requestNumber === 1) return sseText("CONFIG-ON-OK");
    if (requestNumber === 2) return sseText("TOGGLED-OFF-OK");
    return sseText("CONFIG-ON-AGAIN-OK");
  });
  const ws = createWorkspace(stub.port, { bashOnly: true });
  const tui = startTui(ws);
  await tui.waitFor("ready", 0, "TUI footer");
  await sleep(300);
  assert.match(
    stripAnsi(tui.output()),
    /mode:yolo\s+bash-only/,
    "config true shows the indicator on startup",
  );

  const afterFirst = tui.length();
  tui.proc.write("first\r");
  await tui.waitFor("CONFIG-ON-OK", afterFirst, "config-on reply");
  await tui.waitFor("tok/s", afterFirst, "config-on turn finished");
  assert.deepEqual(toolNames(stub.requests[0]!), ["bash"]);
  assert.ok(hasBashOnlyInstruction(stub.requests[0]!));

  const afterOff = tui.length();
  tui.proc.write("/bash-only off\r");
  await tui.waitFor(
    "bash-only: off — applies next turn",
    afterOff,
    "toggle-off confirmation",
  );
  const afterSecond = tui.length();
  tui.proc.write("second\r");
  await tui.waitFor("TOGGLED-OFF-OK", afterSecond, "toggled-off reply");
  await tui.waitFor("tok/s", afterSecond, "toggled-off turn finished");
  const offNames = toolNames(stub.requests[1]!);
  assert.ok(offNames.includes("read"), offNames.join(","));
  assert.ok(!hasBashOnlyInstruction(stub.requests[1]!));

  const afterNew = tui.length();
  tui.proc.write("/new\r");
  await sleep(800);
  tui.proc.write("third\r");
  await tui.waitFor("CONFIG-ON-AGAIN-OK", afterNew, "after /new reply");
  assert.deepEqual(toolNames(stub.requests[2]!), ["bash"]);
  assert.ok(hasBashOnlyInstruction(stub.requests[2]!));
});
