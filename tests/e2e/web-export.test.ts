// E2E: `atom-lite serve` renders exports through the shared module for the
// active session. Equal HTTP+SSE clients can request Markdown or HTML via
// `POST /api/sessions/:id/export`, always redacted, with thinking and tool
// arguments included.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { AtomLiteClient } from "../../dist/client/client.js";
import { parseSseStream } from "../../dist/client/sse.js";
import type { DaemonEvent } from "../../dist/server/protocol.js";
import {
  createWorkspace,
  sseText,
  sseToolCall,
  startStubProvider,
  type WorkspaceFixture,
} from "./harness.ts";

const SECRET = "sk-abcdefgh12345678";
const INJECTION = `<script>alert('x')</script>`;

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

function startServer(ws: WorkspaceFixture): Promise<{
  baseUrl: string;
  token: string;
}> {
  const stateHome = join(ws.root, "state");
  mkdirSync(stateHome, { recursive: true });
  const child = spawn(
    process.execPath,
    [
      join(process.cwd(), "dist", "cli", "main.js"),
      "serve",
      "0",
      "--no-browser",
    ],
    {
      cwd: ws.project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: ws.home,
        XDG_CONFIG_HOME: ws.configHome,
        XDG_STATE_HOME: stateHome,
        PI_CODING_AGENT_DIR: ws.agentDir,
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  serverProcess = child;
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
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => {
      if (!/web UI at/.test(output)) {
        clearTimeout(timer);
        reject(new Error(`server exited (${code}):\n${output}`));
      }
    });
  });
}

let serverProcess: ChildProcess | undefined;

test("web export returns shared-rendered Markdown and HTML to equal HTTP+SSE clients", async () => {
  const stub = await startStubProvider((n) => {
    if (n === 1) {
      const response = sseToolCall("call_read_1", "read", {
        path: "note.txt",
      });
      const choice = (
        response.choices as Array<{ delta: Record<string, unknown> }>
      )[0];
      choice.delta.reasoning_content = `Thinking about ${INJECTION}`;
      return response;
    }
    return sseText("WEB-FINAL-REPLY");
  });
  const ws = createWorkspace({
    port: stub.port,
    files: { "note.txt": "web note body\n" },
  });
  let sseA: SseClient | undefined;
  let sseB: SseClient | undefined;
  try {
    const { baseUrl, token } = await startServer(ws);
    const clientA = new AtomLiteClient({ baseUrl, password: token });
    const clientB = new AtomLiteClient({ baseUrl, password: token });

    const session = await clientA.createSession({ workspace: ws.project });
    sseA = new SseClient(baseUrl, token, { sessionId: session.id });
    sseB = new SseClient(baseUrl, token, { sessionId: session.id });
    await Promise.all([sseA.connected, sseB.connected]);

    const prompt = `Check ${INJECTION} and key=${SECRET}`;
    await clientA.input(session.id, prompt);
    await Promise.all([
      sseA.waitFor((e) => e.type === "turn.completed"),
      sseB.waitFor((e) => e.type === "turn.completed"),
    ]);
    assert.equal(stub.requests.length, 2);

    const html = await clientA.exportSession(session.id, { format: "html" });
    assert.equal(html.filename, `atom-lite-${session.id}.html`);
    assert.match(html.content, /^<!doctype html>/);
    assert.match(html.content, /<details class="thinking">/);
    assert.match(html.content, /Tool call: read/);
    assert.match(html.content, /note\.txt/);
    assert.match(html.content, /web note body/);
    assert.match(html.content, /WEB-FINAL-REPLY/);
    assert.match(html.content, /\[REDACTED\]/);
    assert.equal(html.content.includes(SECRET), false);
    assert.equal(html.content.includes(INJECTION), false);
    assert.equal(/<script/i.test(html.content), false);

    const md = await clientA.exportSession(session.id, { format: "md" });
    assert.equal(md.filename, `atom-lite-${session.id}.md`);
    assert.match(md.content, /^# Session /);
    assert.match(md.content, /Tool calls:/);
    assert.match(md.content, /WEB-FINAL-REPLY/);
    assert.match(md.content, /\[REDACTED\]/);
    assert.equal(md.content.includes(SECRET), false);

    // Equal second client can also export Markdown and HTML for the same session.
    const secondMd = await clientB.exportSession(session.id, { format: "md" });
    assert.equal(secondMd.filename, `atom-lite-${session.id}.md`);
    assert.match(secondMd.content, /WEB-FINAL-REPLY/);
    assert.match(secondMd.content, /\[REDACTED\]/);
    assert.equal(secondMd.content.includes(SECRET), false);

    const secondHtml = await clientB.exportSession(session.id, {
      format: "html",
    });
    assert.equal(secondHtml.filename, `atom-lite-${session.id}.html`);
    assert.match(secondHtml.content, /<details class="thinking">/);
    assert.match(secondHtml.content, /WEB-FINAL-REPLY/);
    assert.equal(/<script/i.test(secondHtml.content), false);

    // Unsupported export format returns HTTP 400 invalid_request.
    const badRes = await fetch(
      `${baseUrl}/api/sessions/${encodeURIComponent(session.id)}/export?token=${encodeURIComponent(token)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format: "pdf" }),
      },
    );
    assert.equal(badRes.status, 400);
    const badBody = (await badRes.json()) as {
      error?: { code?: string; message?: string };
    };
    assert.equal(badBody.error?.code, "invalid_request");
    assert.equal(
      badBody.error?.message,
      'Field "format" must be "md", "json", or "html"',
    );
  } finally {
    await sseB?.close();
    await sseA?.close();
    if (serverProcess && serverProcess.exitCode === null) {
      serverProcess.kill("SIGTERM");
      await once(serverProcess, "exit");
    }
    ws.cleanup();
    await stub.close();
  }
});
