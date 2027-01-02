// E2E: one `serve` session exercises user-configured maxConcurrent, timeoutMs,
// and shared isolation together, streams a subagent transcript over HTTP JSON
// + SSE, and lands a shared edit directly in the parent workspace.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { AtomLiteClient } from "../../dist/client/client.js";
import { parseSseStream } from "../../dist/client/sse.js";
import type { DaemonEvent } from "../../dist/server/protocol.js";

const root = mkdtempSync(join(tmpdir(), "atom-e2e-combined-"));
const home = join(root, "home");
const configHome = join(root, "config");
const stateHome = join(root, "state");
const agentDir = join(root, "agent");
const project = join(root, "project");
for (const dir of [home, configHome, stateHome, agentDir, project]) {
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

class SseClient {
  readonly events: DaemonEvent[] = [];
  private readonly controller = new AbortController();
  private readonly listeners = new Set<(event: DaemonEvent) => void>();
  private readonly pumpPromise: Promise<void>;
  readonly connected: Promise<{ subscriberId: string }>;

  constructor(
    baseUrl: string,
    token: string,
    opts: { sessionId?: string } = {},
  ) {
    const params = new URLSearchParams();
    params.set("token", token);
    if (opts.sessionId) params.set("sessionId", opts.sessionId);
    const url = `${baseUrl}/api/event?${params.toString()}`;

    let settled = false;
    let resolveConnected!: (value: { subscriberId: string }) => void;
    let rejectConnected!: (err: Error) => void;
    this.connected = new Promise((res, rej) => {
      resolveConnected = (v) => {
        if (settled) return;
        settled = true;
        res(v);
      };
      rejectConnected = (e) => {
        if (settled) return;
        settled = true;
        rej(e);
      };
    });

    this.pumpPromise = (async () => {
      try {
        const res = await fetch(url, {
          headers: { Accept: "text/event-stream" },
          signal: this.controller.signal,
        });
        if (!res.ok || !res.body) {
          rejectConnected(new Error(`SSE failed with HTTP ${res.status}`));
          return;
        }
        for await (const frame of parseSseStream(
          res.body,
          this.controller.signal,
        )) {
          if (!frame.data) continue;
          let parsed: DaemonEvent;
          try {
            parsed = JSON.parse(frame.data) as DaemonEvent;
          } catch {
            continue;
          }
          if (parsed.type === "server.connected") {
            const subId = (parsed.data as { subscriberId?: string })
              ?.subscriberId;
            if (subId) resolveConnected({ subscriberId: subId });
          }
          this.events.push(parsed);
          for (const listener of [...this.listeners]) {
            listener(parsed);
          }
        }
        if (!settled && !this.controller.signal.aborted) {
          rejectConnected(
            new Error("SSE stream closed before server.connected"),
          );
        }
      } catch (err) {
        if (!this.controller.signal.aborted) {
          rejectConnected(err instanceof Error ? err : new Error(String(err)));
        }
      }
    })();
  }

  waitFor<T = any>(
    predicate: (event: DaemonEvent) => boolean,
    fromIndex = 0,
    timeoutMs = 20_000,
  ): Promise<DaemonEvent<T>> {
    for (let i = fromIndex; i < this.events.length; i++) {
      if (predicate(this.events[i])) {
        return Promise.resolve(this.events[i] as DaemonEvent<T>);
      }
    }
    return new Promise((resolve, reject) => {
      const onEvent = (event: DaemonEvent) => {
        if (predicate(event)) {
          clearTimeout(timer);
          this.listeners.delete(onEvent);
          resolve(event as DaemonEvent<T>);
        }
      };
      const timer = setTimeout(() => {
        this.listeners.delete(onEvent);
        reject(
          new Error(
            `timed out waiting for a matching SSE event (seen ${this.events.length}: ${this.events
              .slice(-15)
              .map((e) => e.type)
              .join(", ")})`,
          ),
        );
      }, timeoutMs);
      this.listeners.add(onEvent);
    });
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.pumpPromise.catch(() => {});
  }
}

function startServer(): Promise<{ baseUrl: string; token: string }> {
  child = spawn(
    process.execPath,
    [
      join(process.cwd(), "dist", "cli", "main.js"),
      "serve",
      "0",
      "--no-browser",
    ],
    {
      cwd: project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: home,
        XDG_CONFIG_HOME: configHome,
        XDG_STATE_HOME: stateHome,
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
      20_000,
    );
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/web UI at (http:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        const parsed = new URL(match[1]);
        resolve({
          baseUrl: parsed.origin,
          token: parsed.searchParams.get("token") ?? "",
        });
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
  const { baseUrl, token } = await startServer();
  const client = new AtomLiteClient({ baseUrl, password: token });
  let sse: SseClient | undefined;
  try {
    const session = await client.createSession({
      workspace: project,
      tools: ["read", "edit", "write", "bash", "task", "tool_search"],
    });
    sse = new SseClient(baseUrl, token, { sessionId: session.id });
    await sse.connected;

    await client.input(session.id, "COMBINED-TEST");

    await sse.waitFor(
      (e) =>
        e.type === "agent.event" &&
        (e.data as any).event?.type === "subagent_event" &&
        (e.data as any).event.event?.type === "assistant_delta" &&
        String((e.data as any).event.event.text ?? "").includes(
          "COMBINED-A-TEXT",
        ),
    );
    await sse.waitFor(
      (e) =>
        e.type === "agent.event" &&
        (e.data as any).event?.type === "assistant_delta" &&
        String((e.data as any).event.text ?? "").includes(
          "COMBINED-RESULT a=completed b=timed_out iso=shared",
        ),
    );
    const finalRoster = await sse.waitFor<{ subagents: any[] }>(
      (e) =>
        e.type === "subagents" &&
        (e.data as any).subagents.some((v: any) => v.status === "completed") &&
        (e.data as any).subagents.some((v: any) => v.status === "timed_out"),
    );
    const completedWorker = finalRoster.data.subagents.find(
      (v: any) => v.status === "completed",
    );
    assert.ok(completedWorker, "completed worker is present in roster");
    const transcript = await client.subagentTranscript(
      completedWorker.id,
      session.id,
    );
    assert.ok(
      (transcript.entries as any[]).some(
        (entry) =>
          entry.kind === "assistant" &&
          String(entry.text ?? "").includes("COMBINED-A-TEXT"),
      ),
      "worker transcript snapshot retains streamed text",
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
    await sse?.close();
    child?.kill("SIGTERM");
    if (child && child.exitCode === null) await once(child, "exit");
  }
});
