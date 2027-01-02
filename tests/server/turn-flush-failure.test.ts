// Live HTTP + SSE integration test preserving tests/web/turn-flush-failure.test.ts:
// when session.flush() throws "disk full", the daemon publishes an SSE `error`
// event ("session flush failed: disk full") AND still delivers steering and
// queued next turns cleanly without losing work or wedging turn completion.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate environment BEFORE dynamically importing daemon modules.
const isolatedRoot = realpathSync(
  mkdtempSync(join(tmpdir(), "atom-turn-flush-")),
);
const isolatedHome = join(isolatedRoot, "home");
const isolatedConfig = join(isolatedRoot, "config");
const isolatedState = join(isolatedRoot, "state");
const isolatedPi = join(isolatedRoot, "pi");
const workspace = join(isolatedRoot, "workspace");
for (const dir of [
  isolatedHome,
  isolatedConfig,
  isolatedState,
  isolatedPi,
  workspace,
]) {
  mkdirSync(dir, { recursive: true });
}
process.env.HOME = isolatedHome;
process.env.XDG_CONFIG_HOME = isolatedConfig;
process.env.XDG_STATE_HOME = isolatedState;
process.env.PI_CODING_AGENT_DIR = isolatedPi;
process.env.ATOM_LITE_TELEMETRY = "0";

const { startDaemon } = await import("../../dist/server/daemon.js");
const { shutdownLsp } = await import("../../dist/lsp/index.js");
import type { DaemonEvent } from "../../dist/server/protocol.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { ModelRequest, ModelResponse } from "../../dist/types.js";

function jsonReq(
  port: number,
  password: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const payload =
    body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : undefined;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        agent: false,
        headers: {
          authorization: `Bearer ${password}`,
          ...(payload !== undefined
            ? {
                "content-type": "application/json",
                "content-length": String(payload.byteLength),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            json: text ? JSON.parse(text) : undefined,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

interface SseClient {
  events: DaemonEvent[];
  subscriberId: string;
  waitFor(
    predicate: (ev: DaemonEvent) => boolean,
    fromIndex?: number,
    timeoutMs?: number,
  ): Promise<DaemonEvent>;
  close(): void;
}

function connectSse(
  port: number,
  password: string,
  query = "",
): Promise<SseClient> {
  return new Promise((resolveConnect, rejectConnect) => {
    const events: DaemonEvent[] = [];
    const listeners = new Set<(ev: DaemonEvent) => void>();
    let connected = false;
    let buffer = "";
    let resRef: IncomingMessage | undefined;

    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: `/api/event${query ? `?${query}` : ""}`,
        method: "GET",
        agent: false,
        headers: { authorization: `Bearer ${password}` },
      },
      (res) => {
        resRef = res;
        if (res.statusCode !== 200) {
          rejectConnect(new Error(`SSE failed with status ${res.statusCode}`));
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let idx: number;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!frame.startsWith("data: ")) continue;
            const parsed = JSON.parse(frame.slice(6)) as DaemonEvent;
            events.push(parsed);
            if (!connected && parsed.type === "server.connected") {
              connected = true;
              const subscriberId = String(
                (parsed.data as { subscriberId?: string })?.subscriberId ?? "",
              );
              resolveConnect({
                events,
                subscriberId,
                waitFor(predicate, fromIndex = 0, timeoutMs = 5000) {
                  for (let i = fromIndex; i < events.length; i++) {
                    if (predicate(events[i])) return Promise.resolve(events[i]);
                  }
                  return new Promise((resWait, rejWait) => {
                    const timer = setTimeout(() => {
                      listeners.delete(onEv);
                      rejWait(
                        new Error(
                          `SSE timeout waiting for event (seen: ${events.map((e) => e.type).join(", ")})`,
                        ),
                      );
                    }, timeoutMs);
                    const onEv = (ev: DaemonEvent) => {
                      if (predicate(ev)) {
                        clearTimeout(timer);
                        listeners.delete(onEv);
                        resWait(ev);
                      }
                    };
                    listeners.add(onEv);
                  });
                },
                close() {
                  resRef?.destroy();
                  req.destroy();
                },
              });
            }
            for (const fn of [...listeners]) fn(parsed);
          }
        });
      },
    );
    req.on("error", (err) => {
      if (!connected) rejectConnect(err);
    });
    req.end();
  });
}

function lastUserText(request: ModelRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const msg = request.messages[i];
    if (msg.role !== "user") continue;
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((p: any) => (p?.type === "text" ? (p.text ?? "") : ""))
        .join("");
    }
  }
  return "";
}

after(async () => {
  await shutdownLsp().catch(() => {});
  try {
    rmSync(isolatedRoot, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
});

test("session flush failure emits SSE error and still delivers steering and queued next turns", async () => {
  const password = "flush-failure-secret";
  const seenPrompts: string[] = [];
  let releaseFirstTurn!: () => void;
  const firstTurnGate = new Promise<void>((res) => {
    releaseFirstTurn = res;
  });
  let notifyFirstEntered!: () => void;
  const firstEntered = new Promise<void>((res) => {
    notifyFirstEntered = res;
  });

  const provider: ProviderAdapter = {
    id: "fake",
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const prompt = lastUserText(request);
      seenPrompts.push(prompt);
      if (seenPrompts.length === 1) {
        notifyFirstEntered();
        await firstTurnGate;
      }
      return {
        message: {
          role: "assistant",
          content: [{ type: "text", text: `ack:${prompt}` }],
        },
        toolCalls: [],
        finishReason: "stop",
      };
    },
  };

  const daemon = await startDaemon({
    port: 0,
    password,
    workspace,
    providerOverride: provider,
  });

  let sse: SseClient | undefined;
  try {
    const created = await jsonReq(
      daemon.port,
      password,
      "POST",
      "/api/sessions",
      {
        workspace,
        noTools: true,
      },
    );
    assert.equal(created.status, 201);
    const sessionId = created.json.session.id as string;

    // Make the underlying session.flush() throw "disk full" once (on the first flush).
    const host = daemon.sessions.get(sessionId) as unknown as {
      session: { flush?: () => Promise<void> };
    };
    assert.ok(host?.session, "expected open session host");
    const origFlush = host.session.flush?.bind(host.session);
    let failedOnce = false;
    host.session.flush = async () => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error("disk full");
      }
      if (origFlush) await origFlush();
    };

    sse = await connectSse(
      daemon.port,
      password,
      `sessionId=${encodeURIComponent(sessionId)}`,
    );

    // Start turn 1.
    const first = await jsonReq(
      daemon.port,
      password,
      "POST",
      `/api/sessions/${sessionId}/input`,
      { text: "first" },
    );
    assert.equal(first.status, 200);
    assert.equal(first.json.queued, false);
    const firstTurnId = first.json.turnId as string;

    // Wait until provider is actively running turn 1.
    await firstEntered;

    // Queue a steering prompt (steer: true) and a next-turn prompt (steer: false).
    const steered = await jsonReq(
      daemon.port,
      password,
      "POST",
      `/api/sessions/${sessionId}/input`,
      { text: "steer-msg", steer: true },
    );
    assert.equal(steered.status, 200);
    assert.equal(steered.json.queued, true);

    const queued = await jsonReq(
      daemon.port,
      password,
      "POST",
      `/api/sessions/${sessionId}/input`,
      { text: "queued-next", steer: false },
    );
    assert.equal(queued.status, 200);
    assert.equal(queued.json.queued, true);

    await sse.waitFor(
      (ev) =>
        ev.type === "input.queued" &&
        (ev.data as any)?.text === "steer-msg" &&
        (ev.data as any)?.steer === true,
    );
    await sse.waitFor(
      (ev) =>
        ev.type === "input.queued" &&
        (ev.data as any)?.text === "queued-next" &&
        (ev.data as any)?.steer === false,
    );

    // Release turn 1: it finishes, drains steering, completes turn 1, then drains queued-next as turn 2.
    releaseFirstTurn();

    await sse.waitFor(
      (ev) =>
        ev.type === "turn.completed" &&
        (ev.data as any)?.turnId === firstTurnId,
    );

    // Wait for the queued next turn to start and complete cleanly.
    const secondStarted = await sse.waitFor(
      (ev) =>
        ev.type === "turn.started" && (ev.data as any)?.turnId !== firstTurnId,
    );
    const secondTurnId = (secondStarted.data as any).turnId as string;
    const secondDone = await sse.waitFor(
      (ev) =>
        ev.type === "turn.completed" &&
        (ev.data as any)?.turnId === secondTurnId,
    );
    assert.equal((secondDone.data as any).outcome, "completed");

    // Verify the exact flush error was emitted over SSE and all 3 prompts executed in order.
    const errorMessages = sse.events
      .filter((ev) => ev.type === "error")
      .map((ev) => (ev.data as any)?.message);
    assert.deepEqual(errorMessages, ["session flush failed: disk full"]);
    assert.deepEqual(seenPrompts, ["first", "steer-msg", "queued-next"]);
  } finally {
    releaseFirstTurn?.();
    sse?.close();
    await daemon.close();
  }
});
