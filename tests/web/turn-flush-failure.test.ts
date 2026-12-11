import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { startWebServer } from "../../dist/web/server.js";

class FlushOnceSession extends InMemorySession {
  private failed = false;

  override async flush(): Promise<void> {
    if (this.failed) return;
    this.failed = true;
    throw new Error("disk full");
  }
}

class Client {
  readonly ws: WebSocket;
  readonly messages: any[] = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (data) => {
      this.messages.push(JSON.parse(data.toString()));
    });
    this.ws.on("error", () => {});
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await once(this.ws, "open");
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message));
  }

  close(): void {
    this.ws.close();
  }
}

async function waitFor(client: Client, type: string): Promise<any> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const message = client.messages.find((m) => m.type === type);
    if (message) return message;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${type}`);
}

test("session flush failure does not lose steering or block turn_end", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "web-flush-"));
  const approvals = {
    mode: "deny" as const,
    isTrusted: () => true,
    trustSession: () => {},
    nonInteractive: true,
  };
  const runtime = new AgentRuntime({
    provider: new FakeProvider([]),
    workspace,
    tools: [],
    approvals,
  });
  const session = new FlushOnceSession("s1", workspace, "fake");
  const calls: string[] = [];
  let receivedSteering!: () => void;
  const steeringSent = new Promise<void>((resolve) => {
    receivedSteering = resolve;
  });
  runtime.runAgentTurn = async (input) => {
    calls.push(input);
    if (calls.length === 1) await steeringSent;
    return "";
  };
  const server = await startWebServer({
    runtime,
    session,
    approvals,
    providerName: "fake",
    model: "fake-model",
    workspace,
    port: 0,
    openBrowser: false,
  });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "first" });
    while (calls.length === 0) await new Promise((r) => setTimeout(r, 5));
    client.send({ type: "input", text: "steer" });
    await waitFor(client, "input_queued");
    receivedSteering();
    await waitFor(client, "turn_end");

    assert.deepEqual(calls, ["first", "steer"]);
    assert.deepEqual(
      client.messages.filter((m) => m.type === "error").map((m) => m.message),
      ["session flush failed: disk full"],
    );
  } finally {
    receivedSteering?.();
    client.close();
    await server.close();
  }
});
