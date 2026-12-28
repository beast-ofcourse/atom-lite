import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { startWebServer } from "../../dist/web/server.js";
import { createPipeTerminal } from "../../dist/web/terminal-process.js";

class Client {
  readonly ws: WebSocket;
  readonly messages: any[] = [];
  private waiters: Array<{
    matches: (message: any) => boolean;
    resolve: (message: any) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      this.messages.push(message);
      for (const waiter of [...this.waiters]) {
        if (!waiter.matches(message)) continue;
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    });
  }

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
  }

  send(message: any): void {
    this.ws.send(JSON.stringify(message));
  }

  waitForMatching(
    matches: (message: any) => boolean,
    timeoutMs = 10_000,
  ): Promise<any> {
    const existing = this.messages.find(matches);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error("timed out waiting for message"));
      }, timeoutMs);
      const waiter = { matches, resolve, reject, timer };
      this.waiters.push(waiter);
    });
  }

  close(): void {
    this.ws.close();
  }
}

function fakeProcess() {
  let onData: ((data: string) => void) | null = null;
  let onExit: ((code: number) => void) | null = null;
  return {
    emit(text: string) {
      onData?.(text);
    },
    process: {
      onData(listener: (data: string) => void) {
        onData = listener;
      },
      onExit(listener: (code: number) => void) {
        onExit = listener;
      },
      write() {},
      resize() {},
      kill() {
        onExit?.(-1);
      },
    },
  };
}

async function startWithFakeTerminal() {
  const workspace = mkdtempSync(join(tmpdir(), "web-terminal-reliability-"));
  const approvals = {
    mode: "ask" as const,
    handler: undefined,
    isTrusted: () => false,
    trustSession: () => {},
    resetTrust: () => {},
    nonInteractive: false,
  };
  const fake = fakeProcess();
  const server = await startWebServer({
    runtime: new AgentRuntime({
      provider: new FakeProvider([]),
      workspace,
      tools: [],
      mode: "yolo",
      approvals,
    }),
    session: new InMemorySession("s1", workspace, "fake"),
    approvals,
    providerName: "fake",
    model: "fake-model",
    workspace,
    port: 0,
    openBrowser: false,
    openTerminal: async () => fake.process,
  });
  return { server, fake };
}

async function openAndAttach(client: Client, id = "shell") {
  client.send({ type: "terminal_open", id, cols: 80, rows: 24 });
  const request = await client.waitForMatching(
    (message) => message.type === "approval_request",
  );
  client.send({ type: "approval", id: request.id, decision: "approve" });
  await client.waitForMatching(
    (message) => message.type === "terminal_started" && message.id === id,
  );
  client.send({
    type: "terminal_attach",
    id,
    attachmentId: `${id}-controller`,
    cursor: 0,
  });
  await client.waitForMatching(
    (message) =>
      message.type === "terminal_replay_complete" && message.id === id,
  );
}

function outputText(client: Client, from = 0): string {
  return client.messages
    .slice(from)
    .filter((m) => m.type === "terminal_output" && m.id === "shell")
    .map((m) => m.data as string)
    .join("");
}

test("chatty output keeps streaming past the replay cap and stays interactive", async () => {
  const { server, fake } = await startWithFakeTerminal();
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await openAndAttach(client);
    const from = client.messages.length;
    for (let i = 0; i < 100; i += 1) fake.emit("x".repeat(1000));
    fake.emit("FINAL");
    await client.waitForMatching(
      (message) =>
        message.type === "terminal_output" &&
        message.id === "shell" &&
        message.data.includes("FINAL"),
    );
    const live = outputText(client, from);
    assert.ok(
      live.length >= 100_000,
      `live output stopped early at ${live.length} chars`,
    );
    assert.ok(live.endsWith("FINAL"));

    const late = new Client(server.wsUrl);
    await late.open();
    const before = late.messages.length;
    late.send({
      type: "terminal_attach",
      id: "shell",
      attachmentId: "late",
      cursor: 0,
    });
    await late.waitForMatching(
      (message) =>
        message.type === "terminal_replay_complete" && message.id === "shell",
    );
    const replay = late.messages
      .slice(before)
      .filter((m) => m.type === "terminal_output" && m.id === "shell")
      .map((m) => m.data as string)
      .join("");
    assert.ok(replay.length <= 64_000, `replay grew to ${replay.length}`);
    assert.ok(replay.endsWith("FINAL"));
    late.close();
  } finally {
    client.close();
    await server.close();
  }
});

test("replay never starts inside an ANSI escape sequence", async () => {
  const { server, fake } = await startWithFakeTerminal();
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await openAndAttach(client);
    fake.emit("A".repeat(10_000));
    fake.emit("\x1b[3");
    fake.emit("1m" + "B".repeat(35_000));
    await client.waitForMatching(
      (message) =>
        message.type === "terminal_output" &&
        message.id === "shell" &&
        message.data.includes("B".repeat(1000)),
    );

    const late = new Client(server.wsUrl);
    await late.open();
    const before = late.messages.length;
    late.send({
      type: "terminal_attach",
      id: "shell",
      attachmentId: "late-ansi",
      cursor: 0,
    });
    await late.waitForMatching(
      (message) =>
        message.type === "terminal_replay_complete" && message.id === "shell",
    );
    const replay = late.messages
      .slice(before)
      .filter((m) => m.type === "terminal_output" && m.id === "shell")
      .map((m) => m.data as string)
      .join("");
    assert.ok(
      !replay.startsWith("1m"),
      `replay starts with a dangling escape tail: ${JSON.stringify(replay.slice(0, 20))}`,
    );
    late.close();
  } finally {
    client.close();
    await server.close();
  }
});

test("pipe fallback decodes multibyte UTF-8 split across chunks", () => {
  const child: any = new EventEmitter();
  child.pid = 1234;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  const terminal = createPipeTerminal(
    "/bin/sh",
    { cwd: process.cwd(), env: {} },
    (() => child) as any,
  );
  const chunks: string[] = [];
  terminal.onData((data) => chunks.push(data));
  const bytes = Buffer.from("héllo 🌍", "utf8");
  for (const byte of bytes) child.stdout.emit("data", Buffer.from([byte]));
  assert.equal(chunks.join(""), "héllo 🌍");
});
