// E2E: `atom-lite --serve` renders exports through the shared module for the
// active session. Controlling and read-only WebSocket clients can request
// Markdown or HTML, always redacted, with thinking and tool arguments included.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
import {
  createWorkspace,
  sseText,
  sseToolCall,
  startStubProvider,
  type WorkspaceFixture,
} from "./harness.ts";

const SECRET = "sk-abcdefgh12345678";
const INJECTION = `<script>alert('x')</script>`;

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

function startServer(ws: WorkspaceFixture): Promise<string> {
  const child = spawn(
    process.execPath,
    [
      join(process.cwd(), "dist", "cli", "main.js"),
      "--serve",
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

test("web export returns shared-rendered Markdown and HTML to controllers and viewers", async () => {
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
  try {
    const url = await startServer(ws);
    const wsUrl = url.replace(/^http:/, "ws:");
    const controller = new Client(wsUrl);
    await controller.open();
    const hello = await controller.waitForMatching((m) => m.type === "hello");
    assert.equal(hello.readOnly, false);
    const prompt = `Check ${INJECTION} and key=${SECRET}`;
    controller.send({ type: "input", text: prompt });
    await controller.waitForMatching((m) => m.type === "turn_end");
    assert.equal(stub.requests.length, 2);

    controller.send({ type: "export_session", format: "html" });
    const html = await controller.waitForMatching(
      (m) => m.type === "export" && m.format === "html",
    );
    assert.equal(html.format, "html");
    assert.equal(html.filename, `atom-lite-${hello.sessionId}.html`);
    assert.match(html.content, /^<!doctype html>/);
    assert.match(html.content, /<details class="thinking">/);
    assert.match(html.content, /Tool call: read/);
    assert.match(html.content, /web note body/);
    assert.match(html.content, /WEB-FINAL-REPLY/);
    assert.match(html.content, /\[REDACTED\]/);
    assert.equal(html.content.includes(SECRET), false);
    assert.equal(html.content.includes(INJECTION), false);
    assert.equal(/<script/i.test(html.content), false);

    controller.send({ type: "export_session", format: "md" });
    const md = await controller.waitForMatching(
      (m) => m.type === "export" && m.format === "md",
    );
    assert.equal(md.filename, `atom-lite-${hello.sessionId}.md`);
    assert.match(md.content, /^# Session /);
    assert.match(md.content, /Tool calls:/);
    assert.match(md.content, /WEB-FINAL-REPLY/);
    assert.match(md.content, /\[REDACTED\]/);
    assert.equal(md.content.includes(SECRET), false);

    const viewer = new Client(wsUrl);
    await viewer.open();
    const viewerHello = await viewer.waitForMatching((m) => m.type === "hello");
    assert.equal(viewerHello.readOnly, true);
    viewer.send({ type: "export_session", format: "md" });
    const viewerExport = await viewer.waitForMatching(
      (m) => m.type === "export" && m.format === "md",
    );
    assert.match(viewerExport.content, /WEB-FINAL-REPLY/);

    controller.send({ type: "export_session", format: "pdf" });
    const error = await controller.waitForMatching(
      (m) =>
        m.type === "error" &&
        m.message === "unsupported export format: pdf (use md, or html)",
    );
    assert.equal(
      error.message,
      "unsupported export format: pdf (use md, or html)",
    );
  } finally {
    serverProcess?.kill();
    ws.cleanup();
    await stub.close();
  }
});
