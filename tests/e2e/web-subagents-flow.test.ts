// E2E: the real `serve` binary exposes subagent jobs over HTTP JSON + SSE,
// streams live status, and stops exactly the selected subagent on request
// without aborting the parent turn. Local stub provider only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { AtomLiteClient } from "../../dist/client/client.js";
import { parseSseStream } from "../../dist/client/sse.js";
import type { DaemonEvent } from "../../dist/server/protocol.js";

const root = mkdtempSync(join(tmpdir(), "atom-e2e-web-subagents-"));
const home = join(root, "home");
const configHome = join(root, "config");
const stateHome = join(root, "state");
const agentDir = join(root, "agent");
const project = join(root, "project");
for (const dir of [home, configHome, stateHome, agentDir, project]) {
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
    timeoutMs = 15_000,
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

test("serve exposes subagents and stops the selected worker without aborting the parent", async () => {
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

    await client.input(session.id, "start a slow worker");
    const live = await sse.waitFor<{ subagents: any[] }>(
      (e) =>
        e.type === "subagents" &&
        Array.isArray((e.data as any)?.subagents) &&
        (e.data as any).subagents.some(
          (v: any) =>
            v.title === "Slow worker" &&
            v.status === "running" &&
            v.agent === "worker",
        ),
    );
    const worker = live.data.subagents.find(
      (v: any) => v.title === "Slow worker",
    );
    assert.equal(worker.agent, "worker");
    await sse.waitFor((e) => e.type === "turn.completed");
    assert.equal(parentRequests.length, 2);

    const turnStartsBeforeStop = sse.events.filter(
      (e) => e.type === "turn.started",
    ).length;
    const workerDeadline = Date.now() + 5000;
    while (workerRequests < 1 && Date.now() < workerDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(workerRequests >= 1, "worker started its model request");

    const beforeStop = sse.events.length;
    await client.stopSubagent(worker.id, session.id);
    const stopped = await sse.waitFor<{ subagents: any[] }>(
      (e) =>
        e.type === "subagents" &&
        (e.data as any).subagents.some(
          (v: any) => v.id === worker.id && v.status === "cancelled",
        ),
      beforeStop,
    );
    assert.equal(stopped.data.subagents[0].status, "cancelled");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(
      sse.events.filter((e) => e.type === "turn.started").length,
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

    const beforeAlive = sse.events.length;
    await client.input(session.id, "still alive");
    const turnEnd = await sse.waitFor(
      (e) =>
        e.type === "turn.completed" &&
        sse!.events.some(
          (entry) =>
            entry.type === "agent.event" &&
            ((entry.data as any).event?.type === "assistant_text" ||
              (entry.data as any).event?.type === "assistant_delta") &&
            /PARENT-3/.test((entry.data as any).event?.text ?? ""),
        ),
      beforeAlive,
    );
    assert.ok(turnEnd);
  } finally {
    await sse?.close();
    child?.kill("SIGTERM");
    if (child && child.exitCode === null) await once(child, "exit");
  }
});
