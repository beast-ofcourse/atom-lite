// E2E (PTY): alt+b moves running foreground shells to background jobs in
// TUI shell mode and in an agent bash tool call.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";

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
  messages?: Array<{ role?: string; content?: unknown }>;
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

type Responder = (
  requestNumber: number,
  request: CapturedRequest,
) => Record<string, unknown>;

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
      const request = JSON.parse(
        Buffer.concat(chunks).toString("utf8"),
      ) as CapturedRequest;
      requests.push(request);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify(responder(requests.length, request))}\n\n`,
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
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  cleanup.push(() => server.close());
  return { port: (server.address() as { port: number }).port, requests };
}

function createWorkspace(
  port: number,
  extraConfig: Record<string, unknown> = {},
) {
  const root = mkdtempSync(join(tmpdir(), "atom-bg-shell-tui-"));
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
      ...extraConfig,
    }),
  );
  return { home, configHome, agentDir, project };
}

function startTui(
  ws: {
    home: string;
    configHome: string;
    agentDir: string;
    project: string;
  },
  extraArgs: string[] = [],
) {
  let raw = "";
  const proc = pty.spawn(
    process.execPath,
    [join(process.cwd(), "dist", "cli", "main.js"), ...extraArgs],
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
      await sleep(100);
    }
    assert.fail(
      `timed out waiting for ${label} (${JSON.stringify(needle)}); ` +
        `tail: ${stripAnsi(raw.slice(since)).slice(-1200)}`,
    );
  }

  return {
    proc,
    waitFor,
    output: () => raw,
    length: () => raw.length,
  };
}

test("alt+b moves a TUI shell-mode command to a background job without notifying the agent", async () => {
  const stub = await startStubProvider(() => sseText("UNEXPECTED"));
  const ws = createWorkspace(stub.port);
  const tui = startTui(ws);
  await tui.waitFor("ready", 0, "TUI footer");

  const started = tui.length();
  tui.proc.write(
    `!node -e "setTimeout(()=>console.log('SHELL-BG-DONE'), 900)"\r`,
  );
  await tui.waitFor("waiting for output", started, "shell running");
  tui.proc.write("\x1bb");
  await tui.waitFor(
    "moved shell command to background: bg-",
    started,
    "shell handoff notice",
  );
  tui.proc.write("!echo AFTER-HANDOFF\r");
  await tui.waitFor("AFTER-HANDOFF", started, "prompt usable after handoff");
  await tui.waitFor(
    "background task bg-1: completed (exit 0)",
    started,
    "background shell completion notice",
  );
  await sleep(200);
  assert.equal(
    stub.requests.length,
    0,
    "shell-mode background completion must not trigger an agent turn",
  );
});

test("alt+b moves an agent bash call to the background and hints the agent", async () => {
  const stub = await startStubProvider((requestNumber) => {
    if (requestNumber === 1) {
      return sseToolCall("call_bash_1", "bash", {
        command: `node -e "setTimeout(()=>console.log('AGENT-BG-DONE'), 900)"`,
      });
    }
    if (requestNumber === 2) return sseText("AGENT-DONE");
    return sseText("CONTINUED-DONE");
  });
  const ws = createWorkspace(stub.port);
  const tui = startTui(ws);
  await tui.waitFor("ready", 0, "TUI footer");

  const started = tui.length();
  tui.proc.write("run shell\r");
  await tui.waitFor("waiting for output", started, "bash tool running");
  tui.proc.write("\x1bb");
  await tui.waitFor("AGENT-DONE", started, "agent continued after handoff");
  const toolContent = (stub.requests[1]?.messages ?? [])
    .map((m) => (typeof m.content === "string" ? m.content : ""))
    .find((content) => content.includes('"task_id"'));
  assert.ok(toolContent, "second request carries the bash tool result");
  const payload = JSON.parse(toolContent);
  assert.equal(payload.backgrounded, true, "model sees backgrounded flag");
  assert.equal(
    payload.backgrounded_by,
    "user",
    "model sees that the user backgrounded it",
  );
  assert.match(
    payload.notice,
    /The user moved this command to the background/,
    "model sees the explicit notice",
  );
  await tui.waitFor(
    "background task bg-1: completed (exit 0)",
    started,
    "background bash completion",
  );
  await tui.waitFor(
    "CONTINUED-DONE",
    started,
    "agent auto-continues with background result",
  );
  assert.match(
    JSON.stringify(stub.requests[2]?.messages ?? []),
    /AGENT-BG-DONE/,
    "completion notice carries the captured output",
  );
});

test("backgroundShell: null disables the shortcut", async () => {
  const stub = await startStubProvider(() => sseText("UNEXPECTED"));
  const ws = createWorkspace(stub.port, {
    keybindings: { backgroundShell: null },
  });
  const tui = startTui(ws);
  await tui.waitFor("ready", 0, "TUI footer");

  const started = tui.length();
  tui.proc.write(
    `!node -e "setTimeout(()=>console.log('NULL-BINDING-DONE'), 400)"\r`,
  );
  await tui.waitFor("waiting for output", started, "shell running");
  tui.proc.write("\x1bb");
  await tui.waitFor("NULL-BINDING-DONE", started, "foreground shell output");
  await sleep(300);
  assert.doesNotMatch(
    stripAnsi(tui.output().slice(started)),
    /moved shell command to background/,
  );
  assert.equal(stub.requests.length, 0);
});

test("alt+b backgrounds a foreground subagent shell and notifies that subagent", async () => {
  const parentRequests: CapturedRequest[] = [];
  const childRequests: CapturedRequest[] = [];
  let parentCalls = 0;
  let childCalls = 0;
  const stub = await startStubProvider((_requestNumber, request) => {
    const firstUser = (request.messages ?? []).find(
      (message) => message.role === "user",
    );
    const firstUserText =
      typeof firstUser?.content === "string"
        ? firstUser.content
        : JSON.stringify(firstUser?.content ?? "");
    const isChild = firstUserText.includes("SUB-WORKER-TOKEN");
    if (isChild) {
      childRequests.push(request);
      childCalls++;
      if (childCalls === 1) {
        return sseToolCall("child_bash_1", "bash", {
          command: `node -e "setTimeout(()=>console.log('SUB-AGENT-BG-DONE'), 300)"`,
        });
      }
      if (childCalls === 2) {
        return sseToolCall("child_bash_2", "bash", {
          command: `node -e "setTimeout(()=>{}, 1200)"`,
        });
      }
      return sseToolCall("child_submit", "submit_result", {
        summary: "sub done",
      });
    }
    parentRequests.push(request);
    parentCalls++;
    if (parentCalls === 1) {
      return sseToolCall("call_task", "task", {
        action: "start",
        kind: "subagent",
        title: "Worker",
        params: {
          prompt: "SUB-WORKER-TOKEN run sleep",
          isolation: "shared",
        },
      });
    }
    if (parentCalls === 2) {
      return sseToolCall("call_wait", "task", {
        action: "wait",
        id: "bg-1",
        timeoutMs: 10000,
      });
    }
    return sseText("PARENT-DONE");
  });
  const ws = createWorkspace(stub.port);
  const tui = startTui(ws, [
    "--tools",
    "read,edit,write,bash,task,tool_search",
  ]);
  await tui.waitFor("ready", 0, "TUI footer");

  const started = tui.length();
  tui.proc.write("run worker\r");
  const deadline = Date.now() + 10000;
  while (childRequests.length === 0 && Date.now() < deadline) await sleep(50);
  assert.ok(childRequests.length > 0, "child started");
  await sleep(150);
  tui.proc.write("\x1bb");
  await tui.waitFor("PARENT-DONE", started, "parent finished", 30000);

  assert.ok(
    childRequests.length >= 3,
    `expected 3 child requests, got ${childRequests.length}; parent ${parentRequests.length}`,
  );
  const childToolContent = JSON.stringify(childRequests[1]?.messages ?? []);
  assert.match(childToolContent, /backgrounded_by/);
  assert.match(childToolContent, /user/);
  const childAfter = JSON.stringify(childRequests[2]?.messages ?? []);
  assert.match(childAfter, /SUB-AGENT-BG-DONE/);
  assert.match(childAfter, /\[background task completed\]/);
  const parentAll = JSON.stringify(
    parentRequests.slice(1).map((request) => request.messages ?? []),
  );
  assert.doesNotMatch(
    parentAll,
    /\[background task completed\] Task bg-\d+ \(shell\)/,
    "parent does not receive the subagent shell completion notice",
  );
});
