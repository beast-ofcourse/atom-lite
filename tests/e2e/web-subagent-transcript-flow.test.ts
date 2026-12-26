// E2E: the real --serve binary streams live subagent transcripts over the web
// protocol (prompt, tool call/result, assistant text), snapshots them on
// request, and stops only the selected worker. Local stub provider only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";

const root = mkdtempSync(join(tmpdir(), "atom-e2e-web-subagent-transcript-"));
const home = join(root, "home");
const configHome = join(root, "config");
const agentDir = join(root, "agent");
const project = join(root, "project");
for (const dir of [home, configHome, agentDir, project]) {
  mkdirSync(dir, { recursive: true });
}
writeFileSync(join(project, "note.txt"), "NOTE-CONTENT-A\n");

const parentRequests: any[] = [];
const workerRequests: Record<string, number> = { A: 0, B: 0 };
const abortedWorkers: string[] = [];

function sseDelta(delta: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
}
const SSE_USAGE =
  `data: ${JSON.stringify({
    choices: [{ delta: {} }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })}\n\n` + "data: [DONE]\n\n";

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
  if (req.method !== "POST" || !(req.url ?? "").endsWith("/chat/completions")) {
    res.writeHead(404);
    res.end();
    return;
  }
  let payload: any = {};
  try {
    payload = JSON.parse(body);
  } catch {
    // fall through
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

  waitForMatching(
    matches: (message: any) => boolean,
    timeoutMs = 15000,
  ): Promise<any> {
    const existing = this.messages.find(matches);
    if (existing) return Promise.resolve(existing);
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

test("--serve streams live subagent transcripts and stops only the selected worker", async () => {
  const url = await startServer();
  const client = new Client(url.replace(/^http:/, "ws:"));
  try {
    await client.open();
    await client.waitForMatching((m) => m.type === "hello");

    client.send({ type: "input", text: "start two workers" });
    const roster = await client.waitForMatching(
      (m) =>
        m.type === "subagents" &&
        m.subagents.length === 2 &&
        m.subagents.every((v: any) => v.status === "running"),
    );
    const workerA = roster.subagents.find((v: any) => v.title === "Worker A");
    const workerB = roster.subagents.find((v: any) => v.title === "Worker B");
    assert.ok(workerA && workerB);

    const toolEvent = await client.waitForMatching(
      (m) =>
        m.type === "event" &&
        m.event.type === "subagent_event" &&
        m.event.taskId === workerA.id &&
        m.event.event.type === "tool_call" &&
        m.event.event.name === "read",
    );
    assert.equal(toolEvent.event.childSessionId?.length > 0, true);

    await client.waitForMatching(
      (m) =>
        m.type === "event" &&
        m.event.type === "subagent_event" &&
        m.event.taskId === workerA.id &&
        m.event.event.type === "assistant_delta" &&
        m.event.event.text === "WORKER-A-TEXT",
    );
    await client.waitForMatching(
      (m) =>
        m.type === "event" &&
        m.event.type === "subagent_event" &&
        m.event.taskId === workerB.id &&
        m.event.event.type === "assistant_delta" &&
        m.event.event.text === "WORKER-B-TEXT",
    );

    client.send({ type: "list_subagent_transcript", taskId: workerA.id });
    const snapshot = await client.waitForMatching(
      (m) =>
        m.type === "subagents_transcript" &&
        m.taskId === workerA.id &&
        m.transcript.entries.some(
          (e: any) => e.kind === "tool" && e.name === "read",
        ),
    );
    const entries = snapshot.transcript.entries;
    assert.equal(entries[0].kind, "user");
    assert.equal(entries[0].text, "SLOW-WORKER-A");
    const tool = entries.find(
      (e: any) => e.kind === "tool" && e.name === "read",
    );
    assert.equal(tool.status, "done");
    assert.match(tool.content, /NOTE-CONTENT-A/);
    assert.ok(
      entries.some(
        (e: any) => e.kind === "assistant" && e.text === "WORKER-A-TEXT",
      ),
    );

    const viewer = new Client(url.replace(/^http:/, "ws:"));
    try {
      await viewer.open();
      const viewerHello = await viewer.waitForMatching(
        (m) => m.type === "hello",
      );
      assert.equal(viewerHello.readOnly, true);
      await viewer.waitForMatching(
        (m) =>
          m.type === "subagents" &&
          m.subagents.length === 2 &&
          m.subagents.every((v: any) => v.status === "running"),
      );
      for (const worker of [workerA, workerB]) {
        await viewer.waitForMatching(
          (m) =>
            m.type === "subagents_transcript" &&
            m.taskId === worker.id &&
            m.transcript.entries.some((e: any) => e.kind === "user"),
        );
      }
      viewer.send({ type: "stop_subagent", id: workerA.id });
      const viewerError = await viewer.waitForMatching(
        (m) => m.type === "error",
      );
      assert.match(viewerError.message, /read-only viewer/);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(abortedWorkers.length, 0);
    } finally {
      viewer.ws.close();
    }

    const turnStartsBeforeStop = client.messages.filter(
      (m) => m.type === "turn_start",
    ).length;
    client.send({ type: "stop_subagent", id: workerA.id });
    await client.waitForMatching(
      (m) =>
        m.type === "subagents" &&
        m.subagents.some(
          (v: any) => v.id === workerA.id && v.status === "cancelled",
        ) &&
        m.subagents.some(
          (v: any) => v.id === workerB.id && v.status === "running",
        ),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(
      client.messages.filter((m) => m.type === "turn_start").length,
      turnStartsBeforeStop,
      "stopping a subagent starts no parent turn",
    );
    const abortDeadline = Date.now() + 5000;
    while (abortedWorkers.length === 0 && Date.now() < abortDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(abortedWorkers, ["A"]);

    client.send({ type: "input", text: "parent check" });
    await client.waitForMatching(
      (m) =>
        m.type === "event" &&
        m.event.type === "assistant_delta" &&
        /PARENT-3/.test(m.event.text ?? ""),
    );
  } finally {
    client.ws.close();
    child?.kill("SIGTERM");
    if (child && child.exitCode === null) await once(child, "exit");
  }
});
