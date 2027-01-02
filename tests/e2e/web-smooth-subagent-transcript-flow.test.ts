// E2E: `serve` coalesces subagent delta SSE broadcasts while sending structural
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
import { AtomLiteClient } from "../../dist/client/client.js";
import { parseSseStream } from "../../dist/client/sse.js";
import type { DaemonEvent } from "../../dist/server/protocol.js";

const root = mkdtempSync(join(tmpdir(), "atom-e2e-web-smooth-"));
const home = join(root, "home");
const configHome = join(root, "config");
const stateHome = join(root, "state");
const agentDir = join(root, "agent");
const project = join(root, "project");
for (const dir of [home, configHome, stateHome, agentDir, project]) {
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

test("serve coalesces subagent delta events and keeps structural events immediate", async () => {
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

    await client.input(session.id, "run web smooth worker");

    const roster = await sse.waitFor<{ subagents: any[] }>(
      (e) =>
        e.type === "subagents" &&
        (e.data as any).subagents?.length === 1 &&
        (e.data as any).subagents[0].status === "running",
    );
    const taskId = roster.data.subagents[0].id;

    const toolEvent = await sse.waitFor(
      (e) =>
        e.type === "agent.event" &&
        (e.data as any).event?.type === "subagent_event" &&
        (e.data as any).event.taskId === taskId &&
        (e.data as any).event.event?.type === "tool_call" &&
        (e.data as any).event.event.name === "read",
    );

    await sse.waitFor(
      (e) =>
        e.type === "subagents" &&
        (e.data as any).subagents.some(
          (v: any) => v.id === taskId && v.status === "completed",
        ),
    );

    const deltaEvents = sse.events.filter(
      (e) =>
        e.type === "agent.event" &&
        (e.data as any).event?.type === "subagent_event" &&
        (e.data as any).event.taskId === taskId &&
        (e.data as any).event.event?.type === "assistant_delta",
    );
    assert.ok(
      deltaEvents.length > 0 && deltaEvents.length <= 10,
      `delta broadcasts coalesced, got ${deltaEvents.length}`,
    );
    assert.equal(
      deltaEvents.map((e) => (e.data as any).event.event.text).join(""),
      EXPECTED_TEXT,
      "all streamed text delivered in order",
    );
    assert.ok(
      sse.events.indexOf(toolEvent) <
        sse.events.indexOf(deltaEvents[deltaEvents.length - 1]),
      "structural event keeps its place",
    );

    // Live subagents_transcript SSE event and HTTP snapshot both hold the full text.
    const liveFinal = await sse.waitFor<{
      taskId: string;
      transcript: { entries: any[] };
    }>(
      (e) =>
        e.type === "subagents_transcript" &&
        (e.data as any).taskId === taskId &&
        (e.data as any).transcript?.entries?.some(
          (entry: any) =>
            entry.kind === "assistant" && entry.text === EXPECTED_TEXT,
        ),
    );
    assert.equal(liveFinal.data.taskId, taskId);

    const snapshot = await client.subagentTranscript(taskId, session.id);
    const assistant = (snapshot.entries as any[]).find(
      (e) => e.kind === "assistant",
    );
    assert.equal(assistant?.text, EXPECTED_TEXT);
    assert.equal(parentRequests.length, 2, "no unexpected parent turns");
  } finally {
    await sse?.close();
    child?.kill("SIGTERM");
    if (child && child.exitCode === null) await once(child, "exit");
  }
});
