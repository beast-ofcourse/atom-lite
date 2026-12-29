// E2E: the real --serve binary exposes subagent jobs over the web protocol,
// streams live status, and stops exactly the selected subagent on controller
// request without aborting the parent turn. Local stub provider only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";

const root = mkdtempSync(join(tmpdir(), "atom-e2e-web-subagents-"));
const home = join(root, "home");
const configHome = join(root, "config");
const agentDir = join(root, "agent");
const project = join(root, "project");
for (const dir of [home, configHome, agentDir, project]) {
  mkdirSync(dir, { recursive: true });
}

const parentRequests: string[] = [];
const abortedWorkers: number[] = [];
let workerRequests = 0;

const stub: Server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks).toString("utf8");
  if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ data: [{ id: "e2e-model", context_length: 65_536 }] }),
    );
    return;
  }
  if (req.method === "POST" && (req.url ?? "").endsWith("/chat/completions")) {
    let payload: any = {};
    try {
      payload = JSON.parse(body);
    } catch {
      // fall through
    }
    const userText = JSON.stringify(
      (payload.messages ?? []).filter((m: any) => m.role === "user"),
    );
    if (userText.includes("SLOW-WORKER")) {
      workerRequests++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": worker running\n\n");
      const id = workerRequests;
      const mark = (): void => {
        if (!abortedWorkers.includes(id)) abortedWorkers.push(id);
      };
      req.on("aborted", mark);
      res.on("close", mark);
      res.on("error", mark);
      const keepalive = setInterval(() => {
        try {
          res.write(": keepalive\n\n");
        } catch {
          mark();
          clearInterval(keepalive);
        }
      }, 200);
      res.on("close", () => clearInterval(keepalive));
      return;
    }
    parentRequests.push(userText);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (parentRequests.length === 1) {
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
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
              },
            },
          ],
        })}\n\n`,
      );
    } else {
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                content: `PARENT-${parentRequests.length}`,
              },
            },
          ],
        })}\n\n`,
      );
    }
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {} }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise<void>((resolve) =>
  stub.listen(0, "127.0.0.1", () => resolve()),
);
const stubPort = (stub.address() as { port: number }).port;
const userConfigDir = join(configHome, "atom-lite");
mkdirSync(userConfigDir, { recursive: true });
writeFileSync(
  join(userConfigDir, "config.json"),
  JSON.stringify({
    defaultProvider: "stub",
    providers: {
      stub: {
        type: "openai-compatible",
        baseUrl: `http://127.0.0.1:${stubPort}/v1`,
        model: "e2e-model",
        apiKey: "e2e-key",
      },
    },
  }),
);

let child: ChildProcess | undefined;
after(() => {
  try {
    stub.close();
  } catch {
    // best effort
  }
  if (child && child.exitCode === null && !child.killed) child.kill("SIGKILL");
});

class Client {
  readonly ws: WebSocket;
  readonly messages: any[] = [];
  private waiters: Array<{
    matches: (m: any) => boolean;
    resolve: (m: any) => void;
  }> = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("error", () => {});
    this.ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      this.messages.push(msg);
      for (const waiter of [...this.waiters]) {
        if (waiter.matches(msg)) {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.resolve(msg);
        }
      }
    });
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await once(this.ws, "open");
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message));
  }

  waitFor(type: string, timeoutMs = 15000): Promise<any> {
    const existing = this.messages.find((m) => m.type === type);
    if (existing) return Promise.resolve(existing);
    return this.waitForMatching((m) => m.type === type, timeoutMs);
  }

  waitForMatching(
    matches: (message: any) => boolean,
    timeoutMs = 15000,
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timed out waiting for a matching message")),
        timeoutMs,
      );
      this.waiters.push({
        matches,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }
}

function startServer(): Promise<string> {
  child = spawn(
    process.execPath,
    [
      join(process.cwd(), "dist", "cli", "main.js"),
      "--serve",
      "0",
      "--tools",
      "read,edit,write,bash,task,tool_search",
      "--no-browser",
    ],
    {
      cwd: project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: home,
        XDG_CONFIG_HOME: configHome,
        PI_CODING_AGENT_DIR: agentDir,
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(new Error(`web server did not start:\n${output}`)),
      20000,
    );
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/web UI at (http:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    child?.stdout?.on("data", onData);
    child?.stderr?.on("data", onData);
    child?.on("exit", (code) => {
      if (!/web UI at/.test(output)) {
        clearTimeout(timer);
        reject(new Error(`server exited (${code}):\n${output}`));
      }
    });
  });
}

test("--serve exposes subagents and stops the selected worker without aborting the parent", async () => {
  const url = await startServer();
  const client = new Client(url.replace(/^http:/, "ws:"));
  try {
    await client.open();
    await client.waitFor("hello");

    client.send({ type: "input", text: "start a slow worker" });
    const live = await client.waitForMatching(
      (m) =>
        m.type === "subagents" &&
        m.subagents.some(
          (v: any) =>
            v.title === "Slow worker" &&
            v.status === "running" &&
            v.agent === "worker",
        ),
    );
    const worker = live.subagents.find((v: any) => v.title === "Slow worker");
    assert.equal(worker.agent, "worker");
    await client.waitFor("turn_end");
    assert.equal(parentRequests.length, 2);

    const turnStartsBeforeStop = client.messages.filter(
      (m) => m.type === "turn_start",
    ).length;
    const workerDeadline = Date.now() + 5000;
    while (workerRequests < 1 && Date.now() < workerDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(workerRequests >= 1, "worker started its model request");
    client.send({ type: "stop_subagent", id: worker.id });
    const stopped = await client.waitForMatching(
      (m) =>
        m.type === "subagents" &&
        m.subagents.some(
          (v: any) => v.id === worker.id && v.status === "cancelled",
        ),
    );
    assert.equal(stopped.subagents[0].status, "cancelled");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(
      client.messages.filter((m) => m.type === "turn_start").length,
      turnStartsBeforeStop,
      "stopping a subagent does not start a parent turn",
    );
    const abortDeadline = Date.now() + 5000;
    while (abortedWorkers.length === 0 && Date.now() < abortDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(workerRequests >= 1);
    assert.ok(
      abortedWorkers.length >= 1,
      "stopped worker model request was aborted",
    );

    client.send({ type: "input", text: "still alive" });
    const turnEnd = await client.waitForMatching(
      (m) =>
        m.type === "turn_end" &&
        client.messages.some(
          (entry) =>
            entry.type === "event" &&
            (entry.event.type === "assistant_text" ||
              entry.event.type === "assistant_delta") &&
            /PARENT-3/.test(entry.event.text ?? ""),
        ),
    );
    assert.ok(turnEnd);
  } finally {
    client.ws.close();
    child?.kill("SIGTERM");
    if (child && child.exitCode === null) await once(child, "exit");
  }
});
