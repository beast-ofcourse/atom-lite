// E2E: the real `serve` binary streams live subagent transcripts over HTTP JSON
// + SSE (prompt, tool call/result, assistant text), snapshots them via
// `GET /api/subagents/:taskId/transcript?sessionId=`, and stops only the
// selected worker. Local stub provider only.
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

const root = mkdtempSync(join(tmpdir(), "atom-e2e-web-subagent-transcript-"));
const home = join(root, "home");
const configHome = join(root, "config");
const stateHome = join(root, "state");
const agentDir = join(root, "agent");
const project = join(root, "project");
for (const dir of [home, configHome, stateHome, agentDir, project]) {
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

test("serve streams live subagent transcripts and stops only the selected worker", async () => {
  const { baseUrl, token } = await startServer();
  const client = new AtomLiteClient({ baseUrl, password: token });
  let sse: SseClient | undefined;
  let sseSecond: SseClient | undefined;
  try {
    const session = await client.createSession({
      workspace: project,
      tools: ["read", "edit", "write", "bash", "task", "tool_search"],
    });
    sse = new SseClient(baseUrl, token, { sessionId: session.id });
    await sse.connected;

    await client.input(session.id, "start two workers");
    const roster = await sse.waitFor<{ subagents: any[] }>(
      (e) =>
        e.type === "subagents" &&
        (e.data as any).subagents?.length === 2 &&
        (e.data as any).subagents.every((v: any) => v.status === "running"),
    );
    const workerA = roster.data.subagents.find(
      (v: any) => v.title === "Worker A",
    );
    const workerB = roster.data.subagents.find(
      (v: any) => v.title === "Worker B",
    );
    assert.ok(workerA && workerB);

    const toolEvent = await sse.waitFor(
      (e) =>
        e.type === "agent.event" &&
        (e.data as any).event?.type === "subagent_event" &&
        (e.data as any).event.taskId === workerA.id &&
        (e.data as any).event.event?.type === "tool_call" &&
        (e.data as any).event.event.name === "read",
    );
    assert.equal(
      ((toolEvent.data as any).event.childSessionId?.length ?? 0) > 0,
      true,
    );

    await sse.waitFor(
      (e) =>
        e.type === "agent.event" &&
        (e.data as any).event?.type === "subagent_event" &&
        (e.data as any).event.taskId === workerA.id &&
        (e.data as any).event.event?.type === "assistant_delta" &&
        (e.data as any).event.event.text === "WORKER-A-TEXT",
    );
    await sse.waitFor(
      (e) =>
        e.type === "agent.event" &&
        (e.data as any).event?.type === "subagent_event" &&
        (e.data as any).event.taskId === workerB.id &&
        (e.data as any).event.event?.type === "assistant_delta" &&
        (e.data as any).event.event.text === "WORKER-B-TEXT",
    );

    // Live subagents_transcript SSE streaming delivers worker A's transcript updates.
    const liveTranscript = await sse.waitFor<{
      taskId: string;
      transcript: { entries: any[] };
    }>(
      (e) =>
        e.type === "subagents_transcript" &&
        (e.data as any).taskId === workerA.id &&
        (e.data as any).transcript?.entries?.some(
          (entry: any) => entry.kind === "tool" && entry.name === "read",
        ) &&
        (e.data as any).transcript?.entries?.some(
          (entry: any) =>
            entry.kind === "assistant" && entry.text === "WORKER-A-TEXT",
        ),
    );
    assert.equal(liveTranscript.data.taskId, workerA.id);

    // Snapshot endpoint returns the same structured transcript for worker A.
    const snapshot = await client.subagentTranscript(workerA.id, session.id);
    const entries = snapshot.entries as any[];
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

    // A second HTTP+SSE client joining mid-flight can inspect roster & snapshots
    // and receives live updates, while unauthenticated stop is rejected with 401.
    const secondClient = new AtomLiteClient({ baseUrl, password: token });
    sseSecond = new SseClient(baseUrl, token, { sessionId: session.id });
    await sseSecond.connected;

    const listed = await secondClient.subagents(session.id);
    assert.equal(listed.length, 2);
    assert.ok(listed.every((v) => v.status === "running"));
    for (const worker of [workerA, workerB]) {
      const snap = await secondClient.subagentTranscript(worker.id, session.id);
      assert.ok(snap.entries.some((e) => e.kind === "user"));
    }

    const unauthStop = await fetch(
      `${baseUrl}/api/subagents/${encodeURIComponent(workerA.id)}/stop?sessionId=${encodeURIComponent(session.id)}`,
      { method: "POST" },
    );
    assert.equal(unauthStop.status, 401, "unauthenticated stop is rejected");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(abortedWorkers.length, 0);

    // Stop only worker A; worker B remains running and parent does not start a turn.
    const turnStartsBeforeStop = sse.events.filter(
      (e) => e.type === "turn.started",
    ).length;
    const beforeStopA = sse.events.length;
    const beforeStopB = sseSecond.events.length;
    await client.stopSubagent(workerA.id, session.id);
    await Promise.all([
      sse.waitFor(
        (e) =>
          e.type === "subagents" &&
          (e.data as any).subagents.some(
            (v: any) => v.id === workerA.id && v.status === "cancelled",
          ) &&
          (e.data as any).subagents.some(
            (v: any) => v.id === workerB.id && v.status === "running",
          ),
        beforeStopA,
      ),
      sseSecond.waitFor(
        (e) =>
          e.type === "subagents" &&
          (e.data as any).subagents.some(
            (v: any) => v.id === workerA.id && v.status === "cancelled",
          ) &&
          (e.data as any).subagents.some(
            (v: any) => v.id === workerB.id && v.status === "running",
          ),
        beforeStopB,
      ),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(
      sse.events.filter((e) => e.type === "turn.started").length,
      turnStartsBeforeStop,
      "stopping a subagent starts no parent turn",
    );
    const abortDeadline = Date.now() + 5000;
    while (abortedWorkers.length === 0 && Date.now() < abortDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(abortedWorkers, ["A"]);

    const beforeCheck = sse.events.length;
    await client.input(session.id, "parent check");
    await sse.waitFor(
      (e) =>
        e.type === "agent.event" &&
        (e.data as any).event?.type === "assistant_delta" &&
        /PARENT-3/.test((e.data as any).event.text ?? ""),
      beforeCheck,
    );
    await sse.waitFor((e) => e.type === "turn.completed", beforeCheck);
  } finally {
    await sseSecond?.close();
    await sse?.close();
    child?.kill("SIGTERM");
    if (child && child.exitCode === null) await once(child, "exit");
  }
});
