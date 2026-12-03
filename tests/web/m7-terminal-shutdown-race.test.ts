// Reason: bug M7 (major bug audit) - a terminal whose process open resolved
// after close() snapshotted the terminal map was inserted afterwards and its
// shell/pty was never killed. A client that disconnected in the same window
// leaked one too.

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { startWebServer } from "../../dist/web/server.js";
import type { TerminalProcess } from "../../dist/web/terminal-process.js";

function buildRuntime(workspace: string) {
  let trusted = true;
  const approvals = {
    mode: "ask" as const,
    handler: undefined,
    isTrusted: () => trusted,
    trustSession: () => {
      trusted = true;
    },
    resetTrust: () => {
      trusted = false;
    },
    nonInteractive: false,
  };
  const runtime = new AgentRuntime({
    provider: new FakeProvider([]),
    workspace,
    tools: [],
    mode: "yolo",
    approvals,
  });
  const session = new InMemorySession("s1", workspace, "fake");
  return { runtime, session, approvals, workspace };
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function deferredTerminal() {
  let openRequested = false;
  let resolveOpen!: (process: TerminalProcess) => void;
  const pending = new Promise<TerminalProcess>((resolve) => {
    resolveOpen = resolve;
  });
  const kills: string[] = [];
  let dataListeners = 0;
  let exitListeners = 0;
  const process: TerminalProcess = {
    onData() {
      dataListeners += 1;
    },
    onExit() {
      exitListeners += 1;
    },
    write() {},
    resize() {},
    kill() {
      kills.push("kill");
    },
  };
  return {
    open: () => {
      openRequested = true;
      return pending;
    },
    isOpenRequested: () => openRequested,
    resolve: () => resolveOpen(process),
    kills,
    dataListeners: () => dataListeners,
    exitListeners: () => exitListeners,
  };
}

async function startServer(openTerminal: () => Promise<TerminalProcess>) {
  const workspace = mkdtempSync(join(tmpdir(), "web-m7-"));
  const built = buildRuntime(workspace);
  const server = await startWebServer({
    runtime: built.runtime,
    session: built.session,
    approvals: built.approvals,
    providerName: "fake",
    model: "fake-model",
    workspace,
    openTerminal,
    port: 0,
    openBrowser: false,
  });
  return server;
}

function connect(url: string): WebSocket {
  const socket = new WebSocket(url);
  socket.on("error", () => {});
  return socket;
}

test("close kills a terminal that is still starting and waits for it", async () => {
  const terminal = deferredTerminal();
  const server = await startServer(() => terminal.open());
  const socket = connect(server.wsUrl);
  try {
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "terminal_open", id: "race" }));
    await waitUntil(terminal.isOpenRequested, "the terminal process open");

    const order: string[] = [];
    const closing = server.close().then(() => order.push("closed"));
    assert.deepEqual(order, [], "close waits for the in-flight terminal");

    terminal.resolve();
    await closing;

    assert.deepEqual(terminal.kills, ["kill"]);
    assert.deepEqual(order, ["closed"]);
    assert.equal(terminal.dataListeners(), 0, "no session was registered");
    assert.equal(terminal.exitListeners(), 0, "no session was registered");
  } finally {
    socket.close();
  }
});

test("a terminal whose client disconnects while starting is killed", async () => {
  const terminal = deferredTerminal();
  const server = await startServer(() => terminal.open());
  const controller = connect(server.wsUrl);
  const observer = connect(server.wsUrl);
  const observerMessages: any[] = [];
  observer.on("message", (data) =>
    observerMessages.push(JSON.parse(data.toString())),
  );
  try {
    await once(controller, "open");
    await once(observer, "open");
    controller.send(JSON.stringify({ type: "terminal_open", id: "gone" }));
    await waitUntil(terminal.isOpenRequested, "the terminal process open");

    controller.close();
    await waitUntil(
      () =>
        observerMessages.some(
          (message) => message.type === "control" && !message.readOnly,
        ),
      "the server to notice the disconnecting client",
    );

    terminal.resolve();
    await waitUntil(
      () => terminal.kills.length === 1,
      "the orphaned terminal to be killed",
    );
    assert.equal(terminal.dataListeners(), 0, "no session was registered");
    assert.equal(terminal.exitListeners(), 0, "no session was registered");
  } finally {
    controller.close();
    observer.close();
    await server.close();
  }
});
