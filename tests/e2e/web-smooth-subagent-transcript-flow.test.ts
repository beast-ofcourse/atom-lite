// E2E: --serve coalesces subagent delta broadcasts while sending structural
// events immediately, and the final transcript keeps every streamed token.
// Local stub provider only, no external network.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";

const root = mkdtempSync(join(tmpdir(), "atom-e2e-web-smooth-"));
const home = join(root, "home");
const configHome = join(root, "config");
const agentDir = join(root, "agent");
const project = join(root, "project");
for (const dir of [home, configHome, agentDir, project]) {
  mkdirSync(dir, { recursive: true });
}
writeFileSync(join(project, "note.txt"), "NOTE\n");

const TOKENS = Array.from({ length: 200 }, (_, i) => `d${i} `);
const EXPECTED_TEXT = TOKENS.join("");

const parentRequests: any[] = [];
let workerCalls = 0;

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
  const payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const userText = JSON.stringify(
    (payload.messages ?? []).filter((m: any) => m.role === "user"),
  );
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (userText.includes("WEB-SMOOTH-WORKER")) {
    workerCalls++;
    if (workerCalls === 1) {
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
    } else if (workerCalls === 2) {
      for (const token of TOKENS) {
        res.write(sseDelta({ content: token }));
      }
    } else {
      res.write(
        sseDelta({
          tool_calls: [
            {
              index: 0,
              id: "call_submit_1",
              function: {
                name: "submit_result",
                arguments: JSON.stringify({ summary: "web smooth done" }),
              },
            },
          ],
        }),
      );
    }
    res.write(SSE_USAGE);
    res.end();
    return;
  }
  parentRequests.push(payload);
  if (parentRequests.length === 1) {
    res.write(
      sseDelta({
        tool_calls: [
          {
            index: 0,
            id: "call_task_1",
            function: {
              name: "task",
              arguments: JSON.stringify({
                action: "start",
                kind: "subagent",
                title: "Web Smooth Worker",
                params: {
                  prompt: "WEB-SMOOTH-WORKER",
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
    timeoutMs = 20000,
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

test("--serve coalesces subagent delta events and keeps structural events immediate", async () => {
  const url = await startServer();
  const client = new Client(url.replace(/^http:/, "ws:"));
  try {
    await client.open();
    await client.waitForMatching((m) => m.type === "hello");
    client.send({ type: "input", text: "run web smooth worker" });

    const roster = await client.waitForMatching(
      (m) =>
        m.type === "subagents" &&
        m.subagents.length === 1 &&
        m.subagents[0].status === "running",
    );
    const taskId = roster.subagents[0].id;

    const toolEvent = await client.waitForMatching(
      (m) =>
        m.type === "event" &&
        m.event.type === "subagent_event" &&
        m.event.taskId === taskId &&
        m.event.event.type === "tool_call" &&
        m.event.event.name === "read",
    );

    await client.waitForMatching(
      (m) =>
        m.type === "subagents" &&
        m.subagents.some(
          (v: any) => v.id === taskId && v.status === "completed",
        ),
    );

    const deltaEvents = client.messages.filter(
      (m) =>
        m.type === "event" &&
        m.event.type === "subagent_event" &&
        m.event.taskId === taskId &&
        m.event.event.type === "assistant_delta",
    );
    assert.ok(
      deltaEvents.length > 0 && deltaEvents.length <= 10,
      `delta broadcasts coalesced, got ${deltaEvents.length}`,
    );
    assert.equal(
      deltaEvents.map((m) => m.event.event.text).join(""),
      EXPECTED_TEXT,
      "all streamed text delivered in order",
    );
    assert.ok(
      client.messages.indexOf(toolEvent) <
        client.messages.indexOf(deltaEvents[deltaEvents.length - 1]),
      "structural event keeps its place",
    );

    client.send({ type: "list_subagent_transcript", taskId });
    const snapshot = await client.waitForMatching(
      (m) =>
        m.type === "subagents_transcript" &&
        m.taskId === taskId &&
        m.transcript.entries.some(
          (e: any) => e.kind === "assistant" && e.text === EXPECTED_TEXT,
        ),
    );
    const assistant = snapshot.transcript.entries.find(
      (e: any) => e.kind === "assistant",
    );
    assert.equal(assistant.text, EXPECTED_TEXT);
    assert.equal(parentRequests.length, 2, "no unexpected parent turns");
  } finally {
    client.ws.close();
  }
});
