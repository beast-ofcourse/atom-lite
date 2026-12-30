// E2E: the TUI subagent child view streams a worker's transcript (prompt,
// tool call and result, assistant text), switches between workers, stops only
// the viewed worker, and returns to a usable parent prompt. Local stub only.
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

async function startStub() {
  const parentRequests: any[] = [];
  const workerRequests: Record<string, number> = { A: 0, B: 0 };
  const abortedWorkers: string[] = [];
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
      req.method !== "POST" ||
      !(req.url ?? "").endsWith("/chat/completions")
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    let payload: any = {};
    try {
      payload = JSON.parse(body);
    } catch {
      /* fall through */
    }
    const userText = JSON.stringify(
      (payload.messages ?? []).filter((m: any) => m.role === "user"),
    );
    const worker = userText.includes("SLOW-WORKER-A")
      ? "A"
      : userText.includes("SLOW-WORKER-B")
        ? "B"
        : undefined;
    if (worker) {
      workerRequests[worker]++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (worker === "A" && workerRequests.A === 1) {
        res.write(
          sseDelta({
            tool_calls: [
              {
                index: 0,
                id: "call_read_1",
                function: {
                  name: "read",
                  arguments: JSON.stringify({ path: "note.txt" }),
                },
              },
            ],
          }),
        );
        res.write(SSE_USAGE);
        res.end();
        return;
      }
      res.write(sseDelta({ content: `WORKER-${worker}-TEXT` }));
      const keepalive = setInterval(() => {
        try {
          res.write(": keepalive\n\n");
        } catch {
          clearInterval(keepalive);
        }
      }, 200);
      res.on("close", () => {
        clearInterval(keepalive);
        if (!abortedWorkers.includes(worker)) abortedWorkers.push(worker);
      });
      return;
    }
    parentRequests.push(payload);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (parentRequests.length === 1) {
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
                  params: { prompt: "SLOW-WORKER-A", isolation: "readonly" },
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
                  params: { prompt: "SLOW-WORKER-B", isolation: "readonly" },
                }),
              },
            },
          ],
        }),
      );
    } else {
      res.write(
        sseDelta({
          content:
            parentRequests.length === 2
              ? "PARENT-STARTED"
              : `PARENT-${parentRequests.length}`,
        }),
      );
    }
    res.write(SSE_USAGE);
    res.end();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    parentRequests,
    workerRequests,
    abortedWorkers,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("TUI child view streams subagent transcript, switches workers, and stops the viewed one", async () => {
  const stub = await startStub();
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-subagent-transcript-"));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const project = join(root, "project");
  for (const dir of [home, configHome, project])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(project, "note.txt"), "NOTE-CONTENT-A\n");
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
      `timed out waiting for ${label} (${JSON.stringify(needle)}); tail: ${stripAnsi(raw.slice(since)).slice(-2000)}`,
    );
  }

  try {
    await waitFor("ready", 0, "TUI ready");
    proc.write("start two workers\r");
    await waitFor("subagents:2", 0, "two running subagents");

    proc.write("/subagents\r");
    const pickerOpen = raw.length;
    await waitFor("type to search", pickerOpen, "subagent picker");
    await waitFor("Worker A", pickerOpen, "worker A picker row");
    await waitFor("Worker B", pickerOpen, "worker B picker row");
    proc.write("\x1b[B");
    proc.write("\r");
    const childOpen = raw.length;
    await waitFor("WORKER-B-TEXT", childOpen, "picker down selects worker B");
    await waitFor("2/2", childOpen, "worker B transcript position");
    proc.write("\x1b[D");
    await waitFor("WORKER-A-TEXT", childOpen, "worker A streamed text");
    await waitFor("1/2", childOpen, "child view position");
    await waitFor("esc back", childOpen, "child view hints");
    await waitFor("note.txt", childOpen, "worker A tool call");
    proc.write("\x0f");
    await waitFor("NOTE-CONTENT-A", childOpen, "worker A tool result");

    const beforeSwitch = raw.length;
    proc.write("\x1b[C");
    await waitFor("WORKER-B-TEXT", beforeSwitch, "worker B streamed text");
    await waitFor("2/2", beforeSwitch, "child view switched position");

    const beforeBack = raw.length;
    proc.write("\x1b[D");
    await waitFor("WORKER-A-TEXT", beforeBack, "worker A shown again");
    await waitFor("1/2", beforeBack, "back at worker A");

    const beforeStop = raw.length;
    proc.write("s");
    await waitFor("cancelled", beforeStop, "worker A cancelled status");
    await waitFor(
      "stopped subagent",
      beforeStop,
      "stop confirmation in child view",
    );

    const abortDeadline = Date.now() + 5000;
    while (stub.abortedWorkers.length === 0 && Date.now() < abortDeadline) {
      await sleep(100);
    }
    assert.deepEqual(stub.abortedWorkers, ["A"]);
    assert.equal(stub.parentRequests.length, 2, "no parent auto-continue turn");

    proc.write("\x1b");
    const afterClose = raw.length;
    await waitFor(
      "type to search",
      afterClose,
      "picker reopened after transcript",
    );
    proc.write("\r");
    await waitFor(
      "WORKER-A-TEXT",
      afterClose,
      "worker A stays selected after returning to the picker",
    );
    const beforeSecondClose = raw.length;
    proc.write("\x1b");
    await waitFor(
      "type to search",
      beforeSecondClose,
      "picker reopened after second transcript view",
    );
    proc.write("\x1b");
    await sleep(150);
    proc.write("parent check\r");
    await waitFor(
      "PARENT-3",
      afterClose,
      "parent turn works after closing picker",
    );
  } finally {
    proc.kill();
    await stub.close();
  }
});
