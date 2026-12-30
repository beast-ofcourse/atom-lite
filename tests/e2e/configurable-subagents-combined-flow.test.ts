// E2E: one --serve session exercises user-configured maxConcurrent, timeoutMs,
// and shared isolation together, streams a subagent transcript over the web
// protocol, and lands a shared edit directly in the parent workspace.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";

const root = mkdtempSync(join(tmpdir(), "atom-e2e-combined-"));
const home = join(root, "home");
const configHome = join(root, "config");
const agentDir = join(root, "agent");
const project = join(root, "project");
for (const dir of [home, configHome, agentDir, project]) {
  mkdirSync(dir, { recursive: true });
}
writeFileSync(join(project, "target.txt"), "base\n");

let parentCalls = 0;
const abortedWorkers: string[] = [];
const workerCalls: Record<string, number> = { A: 0, B: 0 };

function sseDelta(delta: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
}
const SSE_USAGE =
  `data: ${JSON.stringify({
    choices: [{ delta: {} }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })}\n\n` + "data: [DONE]\n\n";

function toolCallsDelta(
  calls: Array<{ id: string; name: string; args: unknown }>,
): string {
  return sseDelta({
    tool_calls: calls.map((call, index) => ({
      index,
      id: call.id,
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    })),
  });
}

function toolResults(payload: any): Map<string, string> {
  const map = new Map<string, string>();
  for (const message of payload.messages ?? []) {
    if (message.role !== "tool") continue;
    map.set(
      String(message.tool_call_id),
      typeof message.content === "string"
        ? message.content
        : JSON.stringify(message.content ?? ""),
    );
  }
  return map;
}

function taskIdOf(content: string | undefined): string | undefined {
  if (!content) return undefined;
  try {
    const parsed = JSON.parse(content);
    return typeof parsed.task_id === "string" ? parsed.task_id : undefined;
  } catch {
    return undefined;
  }
}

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
  const isWorkerA = userText.includes("COMBINED-EDIT");
  const isWorkerB = userText.includes("COMBINED-SLOW");
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (isWorkerA || isWorkerB) {
    const worker = isWorkerA ? "A" : "B";
    workerCalls[worker] += 1;
    if (worker === "B") {
      const keepalive = setInterval(() => {
        try {
          res.write(": keepalive\n\n");
        } catch {
          clearInterval(keepalive);
        }
      }, 100);
      res.on("close", () => {
        clearInterval(keepalive);
        if (!abortedWorkers.includes(worker)) abortedWorkers.push(worker);
      });
      return;
    }
    const toolCount = (payload.messages ?? []).filter(
      (m: any) => m.role === "tool",
    ).length;
    if (workerCalls[worker] === 1) {
      res.write(sseDelta({ content: "COMBINED-A-TEXT" }));
    } else if (toolCount === 0) {
      res.write(
        toolCallsDelta([
          {
            id: "combined-write",
            name: "write",
            args: { path: "target.txt", content: "combined edit\n" },
          },
        ]),
      );
    } else {
      res.write(
        toolCallsDelta([
          {
            id: "combined-submit",
            name: "submit_result",
            args: { summary: "combined-a-done" },
          },
        ]),
      );
    }
    res.write(SSE_USAGE);
    res.end();
    return;
  }

  parentCalls++;
  const results = toolResults(payload);
  if (parentCalls === 1) {
    res.write(
      toolCallsDelta([
        {
          id: "combined-start-a",
          name: "task",
          args: {
            action: "start",
            kind: "subagent",
            title: "Combined A",
            params: { prompt: "COMBINED-EDIT" },
          },
        },
        {
          id: "combined-start-b",
          name: "task",
          args: {
            action: "start",
            kind: "subagent",
            title: "Combined B",
            params: { prompt: "COMBINED-SLOW" },
          },
        },
      ]),
    );
  } else if (parentCalls === 2) {
    const a = taskIdOf(results.get("combined-start-a"));
    const b = taskIdOf(results.get("combined-start-b"));
    res.write(
      toolCallsDelta([
        {
          id: "combined-wait-a",
          name: "task",
          args: { action: "wait", id: a, timeoutMs: 5000 },
        },
        {
          id: "combined-wait-b",
          name: "task",
          args: { action: "wait", id: b, timeoutMs: 5000 },
        },
      ]),
    );
  } else {
    let aStatus = "unknown";
    let bStatus = "unknown";
    let isolation = "unknown";
    try {
      const aResult = JSON.parse(results.get("combined-wait-a") ?? "{}");
      const bResult = JSON.parse(results.get("combined-wait-b") ?? "{}");
      aStatus = aResult.status ?? "unknown";
      bStatus = bResult.status ?? "unknown";
      isolation = aResult.envelope?.isolation ?? "unknown";
    } catch {
      // leave unknowns for the assertion
    }
    res.write(
      sseDelta({
        content: `COMBINED-RESULT a=${aStatus} b=${bStatus} iso=${isolation}`,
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
    subagents: {
      maxConcurrent: 2,
      timeoutMs: 3000,
      isolation: "shared",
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
      "--no-browser",
      "--tools",
      "read,edit,write,bash,task,tool_search",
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

test("combined config, isolation, timeout, and web transcript streaming in one session", async () => {
  const url = await startServer();
  const client = new Client(url.replace(/^http:/, "ws:"));
  try {
    await client.open();
    await client.waitForMatching((m) => m.type === "hello");
    client.send({ type: "input", text: "COMBINED-TEST" });

    await client.waitForMatching(
      (m) =>
        m.type === "event" &&
        m.event.type === "subagent_event" &&
        m.event.event.type === "assistant_delta" &&
        m.event.event.text.includes("COMBINED-A-TEXT"),
    );
    await client.waitForMatching(
      (m) =>
        m.type === "event" &&
        m.event.type === "assistant_delta" &&
        String(m.event.text ?? "").includes(
          "COMBINED-RESULT a=completed b=timed_out iso=shared",
        ),
    );
    await client.waitForMatching(
      (m) =>
        m.type === "subagents" &&
        m.subagents.some((v: any) => v.status === "completed") &&
        m.subagents.some((v: any) => v.status === "timed_out"),
    );
    assert.equal(
      readFileSync(join(project, "target.txt"), "utf8"),
      "combined edit\n",
      "shared isolation edited the parent workspace",
    );
    assert.ok(
      abortedWorkers.includes("B"),
      `timed-out worker request was aborted: ${JSON.stringify(abortedWorkers)}`,
    );
    assert.ok(parentCalls >= 3);
  } finally {
    client.ws.close();
  }
});
