// E2E: /subagents opens the subagent picker, Enter shows the live transcript,
// stopping the selected worker leaves the parent usable without a spurious
// auto-continue turn, and a new session's picker is empty.
// Local stub provider only, no external network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pty = require("node-pty") as typeof import("node-pty");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

function sse(response: Record<string, unknown>): string {
  return (
    `data: ${JSON.stringify({ choices: [{ delta: response }] })}\n\n` +
    `data: ${JSON.stringify({
      choices: [{ delta: {} }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })}\n\n` +
    "data: [DONE]\n\n"
  );
}

async function startStub() {
  const parentPrompts: string[] = [];
  const abortedWorkers: string[] = [];
  const startedWorkers: string[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ data: [{ id: "e2e-model", context_length: 65536 }] }),
      );
      return;
    }
    if (
      req.method === "POST" &&
      (req.url ?? "").endsWith("/chat/completions")
    ) {
      let payload: any = {};
      try {
        payload = JSON.parse(body);
      } catch {
        /* fall through */
      }
      const userText = JSON.stringify(
        (payload.messages ?? []).filter((m: any) => m.role === "user"),
      );
      if (userText.includes("SLOW-WORKER")) {
        startedWorkers.push(userText);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": worker running\n\n");
        const markAbort = (): void => {
          if (!abortedWorkers.includes(userText)) abortedWorkers.push(userText);
        };
        req.on("close", markAbort);
        req.on("aborted", markAbort);
        res.on("close", markAbort);
        const keepalive = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(keepalive);
            markAbort();
            return;
          }
          try {
            res.write(": keepalive\n\n");
          } catch {
            clearInterval(keepalive);
            markAbort();
          }
        }, 200);
        req.on("close", () => clearInterval(keepalive));
        return;
      }
      parentPrompts.push(userText);
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (parentPrompts.length === 1) {
        res.write(
          sse({
            tool_calls: [
              {
                index: 0,
                id: "call_task_1",
                function: {
                  name: "task",
                  arguments: JSON.stringify({
                    action: "start",
                    kind: "subagent",
                    title: "Slow worker",
                    params: {
                      prompt: "SLOW-WORKER",
                      isolation: "readonly",
                    },
                  }),
                },
              },
            ],
          }),
        );
      } else {
        res.write(sse({ content: `PARENT-${parentPrompts.length}` }));
      }
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    parentPrompts,
    abortedWorkers,
    startedWorkers,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("TUI /subagents picker opens a subagent transcript, stops it, and keeps the parent usable", async () => {
  const stub = await startStub();
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-subagent-panel-"));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const project = join(root, "project");
  for (const dir of [home, configHome, project])
    mkdirSync(dir, { recursive: true });
  const configDir = join(configHome, "atom-lite");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({
      defaultProvider: "stub",
      providers: {
        stub: {
          type: "openai-compatible",
          baseUrl: stub.url,
          model: "e2e-model",
          apiKey: "e2e-key",
        },
      },
    }),
  );

  let raw = "";
  const proc = pty.spawn(
    process.execPath,
    [
      join(process.cwd(), "dist", "cli", "main.js"),
      "--tools",
      "read,edit,write,bash,task,tool_search",
    ],
    {
      name: "xterm-256color",
      cols: 140,
      rows: 40,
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
      `timed out waiting for ${label} (${JSON.stringify(needle)}); tail: ${stripAnsi(raw.slice(since)).slice(-1500)}`,
    );
  }

  try {
    await waitFor("ready", 0, "TUI ready");
    proc.write("start a slow worker\r");
    await waitFor("subagents:1", 0, "running subagent count badge");
    const workerDeadline = Date.now() + 20000;
    while (stub.startedWorkers.length === 0 && Date.now() < workerDeadline) {
      await sleep(100);
    }
    assert.ok(
      stub.startedWorkers.length >= 1,
      "slow worker request reached the provider before stop",
    );

    proc.write("/subagents\r");
    const pickerOpen = raw.length;
    await waitFor("type to search", pickerOpen, "subagent picker");
    await waitFor("Slow worker", pickerOpen, "picker row");
    proc.write("\r");
    const transcriptOpen = raw.length;
    await waitFor("s stop", transcriptOpen, "subagent transcript hints");
    await waitFor("Slow worker", transcriptOpen, "subagent transcript header");
    proc.write("s");
    await waitFor("stopped subagent bg-1", transcriptOpen, "stop confirmation");

    const parentPromptsAfterStop = stub.parentPrompts.length;
    assert.equal(
      stub.parentPrompts.some((p) =>
        p.includes("Continue with the background task result."),
      ),
      false,
      "user stop does not trigger a parent auto-continue turn",
    );
    const abortDeadline = Date.now() + 5000;
    while (stub.abortedWorkers.length === 0 && Date.now() < abortDeadline) {
      await sleep(100);
    }
    assert.ok(
      stub.abortedWorkers.length >= 1,
      "stopped subagent model request was aborted",
    );

    proc.write("\x1b");
    const afterClose = raw.length;
    await waitFor(
      "type to search",
      afterClose,
      "picker reopened after transcript",
    );
    proc.write("\x1b");
    await sleep(150);
    proc.write("still alive\r");
    await waitFor(
      "PARENT-3",
      afterClose,
      "parent turn remains usable after closing picker",
    );
    assert.ok(stub.parentPrompts.length > parentPromptsAfterStop);
  } finally {
    proc.kill();
    await stub.close();
  }
});

test("a new session does not show subagents from a previous session in the same workspace", async () => {
  const stub = await startStub();
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-subagent-scope-"));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const project = join(root, "project");
  for (const dir of [home, configHome, project])
    mkdirSync(dir, { recursive: true });
  const configDir = join(configHome, "atom-lite");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({
      defaultProvider: "stub",
      providers: {
        stub: {
          type: "openai-compatible",
          baseUrl: stub.url,
          model: "e2e-model",
          apiKey: "e2e-key",
        },
      },
    }),
  );
  const env = {
    ...process.env,
    ATOM_LITE_TELEMETRY: "0",
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    TERM: "xterm-256color",
    NO_COLOR: "1",
  };
  const args = [
    join(process.cwd(), "dist", "cli", "main.js"),
    "--tools",
    "read,edit,write,bash,task,tool_search",
  ];
  async function waitFor(
    needle: string,
    raw: () => string,
    label: string,
    timeoutMs = 20000,
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (stripAnsi(raw()).includes(needle)) return;
      await sleep(150);
    }
    assert.fail(`timed out waiting for ${label}`);
  }

  let firstRaw = "";
  const first = pty.spawn(process.execPath, args, {
    name: "xterm-256color",
    cols: 140,
    rows: 40,
    cwd: project,
    env,
  });
  first.onData((data: string) => (firstRaw += data));
  try {
    await waitFor("ready", () => firstRaw, "first TUI ready");
    first.write("start a slow worker\r");
    await waitFor("subagents:1", () => firstRaw, "first session subagent");
    first.write("/subagents\r");
    await waitFor(
      "type to search",
      () => firstRaw.slice(-4000),
      "subagent picker",
    );
    await waitFor(
      "Slow worker",
      () => firstRaw.slice(-4000),
      "first session picker row",
    );
    first.write("\r");
    await waitFor("s stop", () => firstRaw.slice(-4000), "transcript open");
    first.write("s");
    await waitFor(
      "stopped subagent bg-1",
      () => firstRaw.slice(-4000),
      "subagent stopped",
    );
  } finally {
    first.kill();
  }

  let secondRaw = "";
  const second = pty.spawn(process.execPath, args, {
    name: "xterm-256color",
    cols: 140,
    rows: 40,
    cwd: project,
    env,
  });
  second.onData((data: string) => (secondRaw += data));
  try {
    await waitFor("ready", () => secondRaw, "second TUI ready");
    second.write("/subagents\r");
    await waitFor(
      "no active subagents",
      () => secondRaw.slice(-4000),
      "empty picker in a new session",
    );
    await sleep(500);
    const text = stripAnsi(secondRaw);
    assert.ok(!text.includes("Slow worker"), "no prior session subagent row");
    assert.ok(!text.includes("subagents:1"), "no prior session subagent badge");
  } finally {
    second.kill();
    await stub.close();
  }
});
