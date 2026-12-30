// E2E: a subagent streams 200 deltas into the live transcript view; the user
// switches workers, switches back, and stops the streaming worker. Local stub.
import { test } from "node:test";
import assert from "node:assert/strict";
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

function sseDelta(delta: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
}

const SSE_USAGE =
  `data: ${JSON.stringify({
    choices: [{ delta: {} }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })}\n\n` + "data: [DONE]\n\n";

const WORKER_A_TOKENS = Array.from({ length: 200 }, (_, i) => `w${i} `);

test("subagent transcript streams 200 deltas, switches workers, and stops the streaming worker", async () => {
  const abortedWorkers: string[] = [];
  let parentCalls = 0;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ data: [{ id: "e2e-model", context_length: 65536 }] }),
      );
      return;
    }
    if (
      req.method !== "POST" ||
      !(req.url ?? "").endsWith("/chat/completions")
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const userText = JSON.stringify(
      (payload.messages ?? []).filter((m: any) => m.role === "user"),
    );
    const worker = userText.includes("SMOOTH-WORKER-A")
      ? "A"
      : userText.includes("SMOOTH-WORKER-B")
        ? "B"
        : undefined;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (worker) {
      const markAbort = () => {
        if (!abortedWorkers.includes(worker)) abortedWorkers.push(worker);
      };
      req.on("close", markAbort);
      req.on("aborted", markAbort);
      res.on("close", markAbort);
      if (worker === "A") {
        for (const token of WORKER_A_TOKENS) {
          if (res.destroyed) return;
          res.write(sseDelta({ content: token }));
        }
        const tail = setInterval(() => {
          try {
            res.write(sseDelta({ content: "tail " }));
          } catch {
            clearInterval(tail);
          }
        }, 100);
        res.on("close", () => clearInterval(tail));
      } else {
        res.write(sseDelta({ content: "WORKER-B-TEXT" }));
        const keepalive = setInterval(() => {
          try {
            res.write(": keepalive\n\n");
          } catch {
            clearInterval(keepalive);
          }
        }, 100);
        res.on("close", () => clearInterval(keepalive));
      }
      return;
    }

    parentCalls++;
    if (parentCalls === 1) {
      res.write(
        sseDelta({
          tool_calls: [
            {
              index: 0,
              id: "call_task_a",
              function: {
                name: "task",
                arguments: JSON.stringify({
                  action: "start",
                  kind: "subagent",
                  title: "Worker A",
                  params: {
                    prompt: "SMOOTH-WORKER-A",
                    isolation: "readonly",
                  },
                }),
              },
            },
            {
              index: 1,
              id: "call_task_b",
              function: {
                name: "task",
                arguments: JSON.stringify({
                  action: "start",
                  kind: "subagent",
                  title: "Worker B",
                  params: {
                    prompt: "SMOOTH-WORKER-B",
                    isolation: "readonly",
                  },
                }),
              },
            },
          ],
        }),
      );
    } else {
      res.write(sseDelta({ content: "PARENT-STARTED" }));
    }
    res.write(SSE_USAGE);
    res.end();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-smooth-subagent-"));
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
          baseUrl: `http://127.0.0.1:${port}/v1`,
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
      await sleep(100);
    }
    assert.fail(
      `timed out waiting for ${label} (${JSON.stringify(needle)}); tail: ${stripAnsi(raw.slice(since)).slice(-2000)}`,
    );
  }
  try {
    await waitFor("ready", 0, "TUI ready");
    proc.write("start two smooth workers\r");
    await waitFor("subagents:2", 0, "two running subagents");

    proc.write("/subagents\r");
    const pickerOpen = raw.length;
    await waitFor("type to search", pickerOpen, "subagent picker");
    await waitFor("Worker A", pickerOpen, "worker A picker row");
    await waitFor("Worker B", pickerOpen, "worker B picker row");
    proc.write("\r");
    const childOpen = raw.length;
    await waitFor("w0", childOpen, "first delta in transcript view");
    await waitFor("w199", childOpen, "last of 200 deltas in transcript view");
    await waitFor("1/2", childOpen, "child view position");

    const beforeSwitch = raw.length;
    proc.write("\x1b[C");
    await waitFor("WORKER-B-TEXT", beforeSwitch, "worker B streamed text");
    await waitFor("2/2", beforeSwitch, "switched to worker B");

    const beforeBack = raw.length;
    proc.write("\x1b[D");
    await waitFor("w199", beforeBack, "worker A shown again");
    await waitFor("1/2", beforeBack, "back at worker A");

    const beforeStop = raw.length;
    proc.write("s");
    await waitFor("cancelled", beforeStop, "worker A cancelled status");
    await waitFor("stopped subagent", beforeStop, "stop confirmation");
    const abortDeadline = Date.now() + 5000;
    while (!abortedWorkers.includes("A") && Date.now() < abortDeadline) {
      await sleep(50);
    }
    assert.ok(abortedWorkers.includes("A"), "worker A request aborted");
    assert.equal(parentCalls, 2, "stopping a worker starts no parent turn");
    assert.equal(abortedWorkers.includes("B"), false, "worker B stays running");
  } finally {
    proc.kill();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
