// Live HTTP + SSE integration tests for /api/sessions/* covering:
// - Multi-session isolation across 2 workspaces with concurrent turns, SSE
//   sessionId filtering, exact event ordering, and JSONL persistence
// - Queuing, steering (single delivery), recall, stop (aborted, zero errors),
//   and edit-last-prompt rewind + error guards
// - Approvals (approve/deny/trust-session, 409 turnId mismatch, no-subscriber
//   immediate deny, reconnect visibility, disconnect grace expiry), questions
//   (answer/dismiss/no-subscriber), and extension UI bridge
// - Idle session release keeping sessions with live terminals or subscribers open
//   and MAX_OPEN_SESSIONS (32) overflow 409
// - Background task completion while idle triggering exactly one continuation turn

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate environment BEFORE dynamically importing daemon modules.
const isolatedRoot = realpathSync(
  mkdtempSync(join(tmpdir(), "atom-sessions-api-")),
);
const isolatedHome = join(isolatedRoot, "home");
const isolatedConfig = join(isolatedRoot, "config");
const isolatedState = join(isolatedRoot, "state");
const isolatedPi = join(isolatedRoot, "pi");
const defaultWorkspace = join(isolatedRoot, "ws-default");
for (const dir of [
  isolatedHome,
  isolatedConfig,
  isolatedState,
  isolatedPi,
  defaultWorkspace,
]) {
  mkdirSync(dir, { recursive: true });
}
process.env.HOME = isolatedHome;
process.env.XDG_CONFIG_HOME = isolatedConfig;
process.env.XDG_STATE_HOME = isolatedState;
process.env.PI_CODING_AGENT_DIR = isolatedPi;
process.env.ATOM_LITE_TELEMETRY = "0";

const { startDaemon } = await import("../../dist/server/daemon.js");
const { FakeProvider } = await import("../../dist/providers/fake.js");
const { MAX_OPEN_SESSIONS } = await import("../../dist/service/protocol.js");
const { shutdownLsp } = await import("../../dist/lsp/index.js");
import type { DaemonEvent } from "../../dist/server/protocol.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { ModelRequest, ModelResponse } from "../../dist/types.js";
import type { TerminalProcess } from "../../dist/web/terminal-process.js";

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(isolatedRoot, prefix)));
  return dir;
}

function makeGitWorkspace(prefix: string): string {
  const dir = makeTempDir(prefix);
  writeFileSync(join(dir, "file.txt"), "original\n", "utf8");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["add", "file.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  return dir;
}

function jsonReq(
  port: number,
  password: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any; text: string }> {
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
          let json: any = undefined;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            // Non-JSON response.
          }
          resolve({ status: res.statusCode ?? 0, json, text });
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
                waitFor(predicate, fromIndex = 0, timeoutMs = 6000) {
                  for (let i = fromIndex; i < events.length; i++) {
                    if (predicate(events[i])) return Promise.resolve(events[i]);
                  }
                  return new Promise((resWait, rejWait) => {
                    const timer = setTimeout(() => {
                      listeners.delete(onEv);
                      rejWait(
                        new Error(
                          `SSE timeout waiting for event (seen ${events.length}: ${events.map((e) => e.type).join(", ")})`,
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

function lastToolResultText(request: ModelRequest): string | undefined {
  const last = request.messages[request.messages.length - 1];
  if (!last || last.role !== "tool") return undefined;
  if (typeof last.content === "string") return last.content;
  if (Array.isArray(last.content)) {
    return last.content
      .map((p: any) => (p?.type === "text" ? (p.text ?? "") : ""))
      .join("");
  }
  return undefined;
}

function textResponse(text: string): ModelResponse {
  return {
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
    },
    toolCalls: [],
    finishReason: "stop",
  };
}

function makeDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function fakeOpenTerminal(): TerminalProcess {
  let exitCb: ((code: number | null) => void) | undefined;
  return {
    pid: 99999,
    onData() {},
    onExit(cb) {
      exitCb = cb;
    },
    write() {},
    resize() {},
    kill() {
      exitCb?.(0);
    },
  };
}

after(async () => {
  await shutdownLsp().catch(() => {});
  try {
    rmSync(isolatedRoot, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
});

describe("sessions API live HTTP + SSE integration", () => {
  test("multi-session isolation across 2 workspaces with concurrent turns, SSE filtering, exact ordering, and JSONL persistence", async () => {
    const password = "multi-session-secret";
    const wsA = makeTempDir("ws-iso-a-");
    const wsB = makeTempDir("ws-iso-b-");
    const sessionsDir = makeTempDir("sessions-iso-");

    const enteredA = makeDeferred();
    const enteredB = makeDeferred();
    const releaseA = makeDeferred();
    const releaseB = makeDeferred();

    const provider: ProviderAdapter = {
      id: "fake",
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const prompt = lastUserText(request);
        if (prompt.includes("ALPHA")) {
          enteredA.resolve();
          await releaseA.promise;
          return textResponse("alpha-result");
        }
        if (prompt.includes("BETA")) {
          enteredB.resolve();
          await releaseB.promise;
          return textResponse("beta-result");
        }
        return textResponse(`echo:${prompt}`);
      },
    };

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: defaultWorkspace,
      sessionsDir,
      providerOverride: provider,
    });

    let sseA: SseClient | undefined;
    let sseB: SseClient | undefined;
    try {
      const createA = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        {
          workspace: wsA,
          title: "Alpha Session",
          noTools: true,
        },
      );
      const createB = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        {
          workspace: wsB,
          title: "Beta Session",
          noTools: true,
        },
      );
      assert.equal(createA.status, 201);
      assert.equal(createB.status, 201);
      const idA = createA.json.session.id as string;
      const idB = createB.json.session.id as string;
      assert.equal(createA.json.session.workspace, wsA);
      assert.equal(createB.json.session.workspace, wsB);

      // Workspace-filtered listing isolates workspaces.
      const listA = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions?workspace=${encodeURIComponent(wsA)}`,
      );
      assert.equal(listA.status, 200);
      assert.deepEqual(
        listA.json.sessions.map((s: any) => s.id),
        [idA],
      );

      sseA = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(idA)}`,
      );
      sseB = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(idB)}`,
      );

      // Start concurrent turns on both sessions.
      const inA = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${idA}/input`,
        { text: "run ALPHA task" },
      );
      const inB = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${idB}/input`,
        { text: "run BETA task" },
      );
      assert.equal(inA.status, 200);
      assert.equal(inA.json.queued, false);
      assert.equal(inB.status, 200);
      assert.equal(inB.json.queued, false);

      // Both turns must run concurrently inside the provider at the same time.
      await Promise.all([enteredA.promise, enteredB.promise]);

      const midA = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${idA}`,
      );
      assert.equal(midA.status, 200);
      assert.equal(midA.json.session.running, true);
      assert.equal(midA.json.replay?.turnId, inA.json.turnId);

      // Release both concurrent turns.
      releaseA.resolve();
      releaseB.resolve();

      const doneA = await sseA.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === inA.json.turnId,
      );
      const doneB = await sseB.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === inB.json.turnId,
      );
      assert.equal((doneA.data as any).outcome, "completed");
      assert.equal((doneA.data as any).result, "alpha-result");
      assert.equal((doneB.data as any).outcome, "completed");
      assert.equal((doneB.data as any).result, "beta-result");

      // Strict SSE sessionId isolation: neither stream received events for the other session.
      assert.equal(
        sseA.events.some((ev) => ev.sessionId === idB),
        false,
        "sseA must not receive session B events",
      );
      assert.equal(
        sseB.events.some((ev) => ev.sessionId === idA),
        false,
        "sseB must not receive session A events",
      );

      // Exact lifecycle event ordering on sseA:
      // input.accepted -> turn.started -> agent.event/message.end -> turn.completed
      const typesA = sseA.events
        .filter((ev) => ev.sessionId === idA)
        .map((ev) => ev.type);
      const idxAccepted = typesA.indexOf("input.accepted");
      const idxStarted = typesA.indexOf("turn.started");
      const idxAgent = typesA.indexOf("agent.event");
      const idxMessageEnd = typesA.indexOf("message.end");
      const idxCompleted = typesA.indexOf("turn.completed");
      assert.ok(
        idxAccepted >= 0,
        `missing input.accepted in ${typesA.join(",")}`,
      );
      assert.ok(
        idxStarted > idxAccepted,
        "turn.started must follow input.accepted",
      );
      assert.ok(idxAgent > idxStarted, "agent.event must follow turn.started");
      assert.ok(
        idxMessageEnd > idxStarted,
        "message.end must follow turn.started",
      );
      assert.ok(
        idxCompleted > idxAgent,
        "turn.completed must follow agent.event",
      );
      assert.ok(
        idxCompleted > idxMessageEnd,
        "turn.completed must follow message.end",
      );

      // JSONL session log persisted on disk and readable via GET /api/sessions/:id/events.
      const files = readdirSync(sessionsDir).filter((f) =>
        f.endsWith(".jsonl"),
      );
      assert.ok(
        files.some((f) => f.includes(idA)),
        `expected JSONL file for ${idA}, found ${files.join(",")}`,
      );
      const logFile = join(
        sessionsDir,
        files.find((f) => f.includes(idA))!,
      );
      const logText = readFileSync(logFile, "utf8");
      assert.match(logText, /"turn_started"/);
      assert.match(logText, /"turn_completed"/);
      assert.match(logText, /alpha-result/);

      const histA = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${idA}/events`,
      );
      assert.equal(histA.status, 200);
      assert.ok(histA.json.events.some((e: any) => e.type === "turn_started"));
      assert.ok(
        histA.json.events.some(
          (e: any) => e.type === "turn_completed" && e.outcome === "completed",
        ),
      );
    } finally {
      releaseA.resolve();
      releaseB.resolve();
      sseA?.close();
      sseB?.close();
      await daemon.close();
    }
  });

  test("queuing, steering, recall, stop (aborted without error), and edit-last-prompt rewind & error guards", async () => {
    const password = "queue-steer-secret";
    const gitWs = makeGitWorkspace("ws-edit-");

    const promptsSeen: string[] = [];
    let gateTurn = makeDeferred();
    let enteredTurn = makeDeferred();
    let gateNext = false;
    let writeFileNext = false;

    const provider: ProviderAdapter = {
      id: "fake",
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const prompt = lastUserText(request);
        const toolRes = lastToolResultText(request);

        if (writeFileNext && toolRes === undefined) {
          writeFileNext = false;
          promptsSeen.push(prompt);
          return {
            message: {
              role: "assistant",
              toolCalls: [
                {
                  id: "tc-write-1",
                  name: "write",
                  arguments: {
                    path: "file.txt",
                    content: "mutated-by-turn\n",
                  },
                },
              ],
            },
            toolCalls: [
              {
                id: "tc-write-1",
                name: "write",
                arguments: {
                  path: "file.txt",
                  content: "mutated-by-turn\n",
                },
              },
            ],
            finishReason: "tool_calls",
          };
        }
        if (toolRes !== undefined) {
          return textResponse("wrote-file");
        }

        promptsSeen.push(prompt);
        if (gateNext) {
          gateNext = false;
          enteredTurn.resolve();
          await Promise.race([
            gateTurn.promise,
            new Promise<void>((res) => {
              if (request.signal?.aborted) res();
              request.signal?.addEventListener("abort", () => res(), {
                once: true,
              });
            }),
          ]);
          if (request.signal?.aborted) {
            const err = new Error("aborted");
            err.name = "AbortError";
            throw err;
          }
        }
        return textResponse(`done:${prompt}`);
      },
    };

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: gitWs,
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
          workspace: gitWs,
          mode: "yolo",
          tools: ["write", "read"],
        },
      );
      assert.equal(created.status, 201);
      const id = created.json.session.id as string;

      // Fresh session: edit-last-prompt fails with 409 conflict.
      const editNoTurn = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/edit-last-prompt`,
        { text: "rewrite" },
      );
      assert.equal(editNoTurn.status, 409);
      assert.equal(editNoTurn.json.error.code, "conflict");
      assert.equal(
        editNoTurn.json.error.message,
        "the last turn cannot be rewound",
      );

      // Empty text -> 400 invalid_request.
      const editEmpty = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/edit-last-prompt`,
        { text: "   " },
      );
      assert.equal(editEmpty.status, 400);
      assert.equal(editEmpty.json.error.code, "invalid_request");

      // Stop when idle returns { stopped: false }.
      const stopIdle = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/stop`,
      );
      assert.equal(stopIdle.status, 200);
      assert.deepEqual(stopIdle.json, { stopped: false });

      sse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(id)}`,
      );

      // 1. Queuing (steer: false), steering (steer: true), and recall.
      gateNext = true;
      gateTurn = makeDeferred();
      enteredTurn = makeDeferred();
      const t1 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        {
          text: "turn-1",
        },
      );
      assert.equal(t1.status, 200);
      await enteredTurn.promise;

      // edit-last-prompt while running -> 409 turn_running.
      const editRunning = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/edit-last-prompt`,
        { text: "blocked" },
      );
      assert.equal(editRunning.status, 409);
      assert.equal(editRunning.json.error.code, "turn_running");
      assert.equal(
        editRunning.json.error.message,
        "cannot edit the last prompt while a turn is running",
      );

      // Queue one prompt to keep, two prompts to recall, and one steering prompt.
      await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        {
          text: "queued-keep",
          steer: false,
        },
      );
      await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        {
          text: "recall-by-name",
          steer: false,
        },
      );
      await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        {
          text: "recall-latest",
          steer: false,
        },
      );
      await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        {
          text: "steer-once",
          steer: true,
        },
      );

      const rec1 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/recall`,
        { text: "recall-by-name" },
      );
      assert.equal(rec1.status, 200);
      assert.deepEqual(rec1.json, { text: "recall-by-name" });

      const rec2 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/recall`,
        {},
      );
      assert.equal(rec2.status, 200);
      assert.deepEqual(rec2.json, { text: "recall-latest" });

      // Release turn 1 -> executes steer-once (within turn 1), then queued-keep (turn 2).
      const fromIdx = sse.events.length;
      gateTurn.resolve();

      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === t1.json.turnId,
        fromIdx,
      );
      const t2Started = await sse.waitFor(
        (ev) =>
          ev.type === "turn.started" &&
          (ev.data as any)?.input === "queued-keep",
        fromIdx,
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === (t2Started.data as any).turnId,
        fromIdx,
      );

      // Verify single delivery and that recalled prompts never ran.
      assert.deepEqual(promptsSeen, ["turn-1", "steer-once", "queued-keep"]);

      // Recall when empty -> 404 + input.recall_failed SSE event.
      const recEmptyIdx = sse.events.length;
      const recEmpty = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/recall`,
        {},
      );
      assert.equal(recEmpty.status, 404);
      await sse.waitFor((ev) => ev.type === "input.recall_failed", recEmptyIdx);

      // 2. POST /stop -> turn.stopping + turn.completed(aborted) with NO error event.
      gateNext = true;
      gateTurn = makeDeferred();
      enteredTurn = makeDeferred();
      const stopIdx = sse.events.length;
      const tAbort = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "to-abort" },
      );
      await enteredTurn.promise;

      const stopRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/stop`,
      );
      assert.equal(stopRes.status, 200);
      assert.deepEqual(stopRes.json, { stopped: true });

      const abortedDone = await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tAbort.json.turnId,
        stopIdx,
      );
      assert.equal((abortedDone.data as any).outcome, "aborted");
      assert.ok(
        sse.events.slice(stopIdx).some((ev) => ev.type === "turn.stopping"),
      );
      assert.equal(
        sse.events.slice(stopIdx).some((ev) => ev.type === "error"),
        false,
        "aborting a turn must not emit an SSE error event",
      );

      // 3. edit-last-prompt rewinds file mutation and reruns with new prompt.
      writeFileNext = true;
      const writeIdx = sse.events.length;
      const tWrite = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "mutate file" },
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tWrite.json.turnId,
        writeIdx,
      );
      assert.equal(
        readFileSync(join(gitWs, "file.txt"), "utf8"),
        "mutated-by-turn\n",
      );

      const editIdx = sse.events.length;
      const edited = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/edit-last-prompt`,
        { text: "replacement prompt" },
      );
      assert.equal(edited.status, 200);

      const editTurnStarted = await sse.waitFor(
        (ev) =>
          ev.type === "turn.started" &&
          (ev.data as any)?.input === "replacement prompt",
        editIdx,
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === (editTurnStarted.data as any).turnId,
        editIdx,
      );

      // File restored to pre-turn state by undo rewind!
      assert.equal(readFileSync(join(gitWs, "file.txt"), "utf8"), "original\n");
      assert.equal(promptsSeen[promptsSeen.length - 1], "replacement prompt");
    } finally {
      gateTurn.resolve();
      sse?.close();
      await daemon.close();
    }
  });

  test("approvals (approve/deny/trust-session, 409 turnId mismatch, no-subscriber deny, reconnect visibility, grace expiry), questions, and extension UI bridge", async () => {
    const password = "interactive-secret";
    const ws = makeTempDir("ws-interactive-");

    // Local extension exposing a command that exercises ctx.ui.confirm over HTTP+SSE.
    const extFile = join(ws, "ui-bridge-ext.mjs");
    writeFileSync(
      extFile,
      [
        "export default (api) => {",
        "  api.registerCommand({",
        "    name: 'ask-confirm',",
        "    description: 'Ask UI confirmation',",
        "    async run(args, ctx) {",
        "      const ok = await ctx.ui.confirm('Confirm action', args || 'Proceed?');",
        "      return `confirmed:${ok}`;",
        "    },",
        "  });",
        "};",
      ].join("\n"),
      "utf8",
    );

    const toolResults: string[] = [];
    let callSeq = 0;

    const provider: ProviderAdapter = {
      id: "fake",
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const lastTool = lastToolResultText(request);
        if (lastTool !== undefined) {
          toolResults.push(lastTool);
          return textResponse(`after-tool:${lastTool.slice(0, 60)}`);
        }
        const prompt = lastUserText(request);
        if (prompt.startsWith("RUN_BASH:")) {
          const cmd = prompt.slice("RUN_BASH:".length);
          const tcId = `bash-${++callSeq}`;
          return {
            message: {
              role: "assistant",
              toolCalls: [
                { id: tcId, name: "bash", arguments: { command: cmd } },
              ],
            },
            toolCalls: [
              { id: tcId, name: "bash", arguments: { command: cmd } },
            ],
            finishReason: "tool_calls",
          };
        }
        if (prompt.startsWith("ASK_Q")) {
          const tcId = `q-${++callSeq}`;
          const args = {
            questions: [
              {
                question: "Pick a color",
                header: "Color",
                options: [
                  { label: "Blue", description: "Blue tone" },
                  { label: "Green", description: "Green tone" },
                ],
              },
            ],
          };
          return {
            message: {
              role: "assistant",
              toolCalls: [{ id: tcId, name: "question", arguments: args }],
            },
            toolCalls: [{ id: tcId, name: "question", arguments: args }],
            finishReason: "tool_calls",
          };
        }
        return textResponse(`plain:${prompt}`);
      },
    };

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: ws,
      approvalGraceMs: 3000,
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
          workspace: ws,
          mode: "plan",
          tools: ["bash", "question"],
          extensions: { paths: [extFile] },
        },
      );
      assert.equal(created.status, 201);
      const id = created.json.session.id as string;

      // 1. No-subscriber immediate deny for approvals and immediate cancel for questions.
      const noSubBash = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "RUN_BASH:echo no-sub" },
      );
      assert.equal(noSubBash.status, 200);
      await waitUntil(
        () => daemon.sessions.get(id)?.running === false,
        "no-subscriber bash turn completion",
      );
      assert.match(
        toolResults[toolResults.length - 1] ?? "",
        /COMMAND_APPROVAL_REQUIRED/,
      );

      const noSubQ = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "ASK_Q:no-sub" },
      );
      assert.equal(noSubQ.status, 200);
      await waitUntil(
        () => daemon.sessions.get(id)?.running === false,
        "no-subscriber question turn completion",
      );
      assert.match(
        toolResults[toolResults.length - 1] ?? "",
        /No client is connected to answer questions/,
      );

      // 2. Approval with subscriber: turnId mismatch 409, reconnect visibility, approve.
      sse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(id)}`,
      );

      const appIdx = sse.events.length;
      const tApprove = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "RUN_BASH:echo APPROVED_OK" },
      );
      const appReqEv = await sse.waitFor(
        (ev) => ev.type === "approval.requested",
        appIdx,
      );
      const appId = (appReqEv.data as any).id as string;
      const appTurnId = (appReqEv.data as any).turnId as string;
      assert.equal(appTurnId, tApprove.json.turnId);

      // Disconnect SSE and reconnect within approvalGraceMs: pending approval MUST stay visible!
      sse.close();
      await new Promise((r) => setTimeout(r, 40));
      sse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(id)}`,
      );
      const reconnectedState = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${id}`,
      );
      assert.equal(reconnectedState.status, 200);
      assert.equal(reconnectedState.json.session.pending.approvals.length, 1);
      assert.equal(
        reconnectedState.json.session.pending.approvals[0].id,
        appId,
      );

      // Wrong turnId -> 409 conflict.
      const wrongTurn = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/approvals/${appId}`,
        { decision: "approve", turnId: "wrong-turn-id" },
      );
      assert.equal(wrongTurn.status, 409);
      assert.equal(wrongTurn.json.error.code, "conflict");
      assert.equal(
        wrongTurn.json.error.message,
        "approval does not match the waiting turn",
      );

      // Matching turnId -> approve -> tool executes!
      const resIdx = sse.events.length;
      const approved = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/approvals/${appId}`,
        { decision: "approve", turnId: appTurnId },
      );
      assert.equal(approved.status, 200);
      await sse.waitFor(
        (ev) =>
          ev.type === "approval.resolved" &&
          (ev.data as any)?.id === appId &&
          (ev.data as any)?.decision === "approve",
        resIdx,
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === appTurnId,
        resIdx,
      );
      assert.match(toolResults[toolResults.length - 1] ?? "", /APPROVED_OK/);

      // 3. Explicit deny.
      const denyIdx = sse.events.length;
      const tDeny = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "RUN_BASH:echo SHOULD_DENY" },
      );
      const denyReq = await sse.waitFor(
        (ev) => ev.type === "approval.requested",
        denyIdx,
      );
      await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/approvals/${(denyReq.data as any).id}`,
        { decision: "deny", turnId: tDeny.json.turnId },
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tDeny.json.turnId,
        denyIdx,
      );
      assert.match(
        toolResults[toolResults.length - 1] ?? "",
        /COMMAND_APPROVAL_REQUIRED/,
      );

      // 4. trust-session: subsequent bash runs WITHOUT prompting for approval!
      const trustIdx = sse.events.length;
      const tTrust1 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "RUN_BASH:echo TRUST_FIRST" },
      );
      const trustReq = await sse.waitFor(
        (ev) => ev.type === "approval.requested",
        trustIdx,
      );
      await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/approvals/${(trustReq.data as any).id}`,
        { decision: "trust-session" },
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tTrust1.json.turnId,
        trustIdx,
      );

      const afterTrustIdx = sse.events.length;
      const tTrust2 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "RUN_BASH:echo TRUST_SECOND" },
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tTrust2.json.turnId,
        afterTrustIdx,
      );
      assert.equal(
        sse.events
          .slice(afterTrustIdx)
          .some((ev) => ev.type === "approval.requested"),
        false,
        "trusted session must not prompt for approval again",
      );
      assert.match(toolResults[toolResults.length - 1] ?? "", /TRUST_SECOND/);

      // 5. Questions: answer and dismiss.
      const qAnsIdx = sse.events.length;
      const tQ1 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "ASK_Q:answer" },
      );
      const qEv1 = await sse.waitFor(
        (ev) => ev.type === "question.requested",
        qAnsIdx,
      );
      const qId1 = (qEv1.data as any).id as string;
      const qAns = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/questions/${qId1}`,
        { answers: [["Blue"]] },
      );
      assert.equal(qAns.status, 200);
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tQ1.json.turnId,
        qAnsIdx,
      );
      assert.match(toolResults[toolResults.length - 1] ?? "", /Blue/);

      const qDisIdx = sse.events.length;
      const tQ2 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "ASK_Q:dismiss" },
      );
      const qEv2 = await sse.waitFor(
        (ev) => ev.type === "question.requested",
        qDisIdx,
      );
      const qDis = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/questions/${(qEv2.data as any).id}`,
        { dismiss: true, message: "user skipped" },
      );
      assert.equal(qDis.status, 200);
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tQ2.json.turnId,
        qDisIdx,
      );
      assert.match(toolResults[toolResults.length - 1] ?? "", /user skipped/);

      // 6. Extension UI bridge: command invokes ctx.ui.confirm -> SSE -> HTTP reply.
      const uiIdx = sse.events.length;
      const cmdPromise = jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/commands/ask-confirm`,
        { args: "Deploy v2?" },
      );
      const uiReq = await sse.waitFor(
        (ev) => ev.type === "extension.ui.requested",
        uiIdx,
      );
      assert.equal((uiReq.data as any).kind, "confirm");
      assert.equal((uiReq.data as any).title, "Confirm action");
      assert.equal((uiReq.data as any).message, "Deploy v2?");

      const uiState = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${id}`,
      );
      assert.equal(uiState.json.session.pending.extensionUi.length, 1);

      const uiReply = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/extension-ui/${(uiReq.data as any).id}`,
        { value: true },
      );
      assert.equal(uiReply.status, 200);
      await sse.waitFor((ev) => ev.type === "extension.ui.resolved", uiIdx);

      const cmdRes = await cmdPromise;
      assert.equal(cmdRes.status, 200);
      assert.deepEqual(cmdRes.json, { output: "confirmed:true" });
    } finally {
      sse?.close();
      await daemon.close();
    }

    // 7. Last-subscriber disconnect grace expiry automatically denies pending approval.
    const graceResults: string[] = [];
    const graceProvider: ProviderAdapter = {
      id: "fake",
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const lastTool = lastToolResultText(request);
        if (lastTool !== undefined) {
          graceResults.push(lastTool);
          return textResponse("grace-finished");
        }
        return {
          message: {
            role: "assistant",
            toolCalls: [
              {
                id: "bash-grace",
                name: "bash",
                arguments: { command: "echo grace" },
              },
            ],
          },
          toolCalls: [
            {
              id: "bash-grace",
              name: "bash",
              arguments: { command: "echo grace" },
            },
          ],
          finishReason: "tool_calls",
        };
      },
    };
    const graceDaemon = await startDaemon({
      port: 0,
      password,
      workspace: ws,
      approvalGraceMs: 120,
      providerOverride: graceProvider,
    });
    let graceSse: SseClient | undefined;
    try {
      const created = await jsonReq(
        graceDaemon.port,
        password,
        "POST",
        "/api/sessions",
        { workspace: ws, mode: "plan", tools: ["bash"] },
      );
      const id = created.json.session.id as string;
      graceSse = await connectSse(
        graceDaemon.port,
        password,
        `sessionId=${encodeURIComponent(id)}`,
      );

      await jsonReq(
        graceDaemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        {
          text: "run grace",
        },
      );
      await graceSse.waitFor((ev) => ev.type === "approval.requested");

      // Disconnect the last subscriber and do NOT reconnect; grace timer denies it.
      graceSse.close();
      graceSse = undefined;

      await waitUntil(
        () => graceDaemon.sessions.get(id)?.running === false,
        "grace timer to deny pending approval and finish turn",
        4000,
      );
      assert.match(graceResults[0] ?? "", /COMMAND_APPROVAL_REQUIRED/);
    } finally {
      graceSse?.close();
      await graceDaemon.close();
    }
  });

  test("idle session release preserves sessions with live terminals or subscribers, and MAX_OPEN_SESSIONS overflow returns 409", async () => {
    const password = "idle-cap-secret";
    const ws = makeTempDir("ws-idle-");
    const sessionsDir = makeTempDir("sessions-idle-");

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: ws,
      sessionsDir,
      sessionIdleReleaseMs: 80,
      sessionIdleSweepMs: 25,
      openTerminal: async () => fakeOpenTerminal(),
      providerOverride: new FakeProvider([]),
    });

    let subSse: SseClient | undefined;
    let termSse: SseClient | undefined;
    let globalSse: SseClient | undefined;
    try {
      // Create 3 sessions: plain idle (with title so JSONL is persisted on disk),
      // subscriber-pinned, terminal-pinned.
      const sIdle = (
        await jsonReq(daemon.port, password, "POST", "/api/sessions", {
          workspace: ws,
          title: "Idle Session Persisted",
          noTools: true,
        })
      ).json.session.id as string;
      const sSub = (
        await jsonReq(daemon.port, password, "POST", "/api/sessions", {
          workspace: ws,
          noTools: true,
        })
      ).json.session.id as string;
      const sTerm = (
        await jsonReq(daemon.port, password, "POST", "/api/sessions", {
          workspace: ws,
          noTools: true,
        })
      ).json.session.id as string;

      subSse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(sSub)}`,
      );

      // Open a live terminal on sTerm (approve via temporary SSE then close that SSE).
      termSse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(sTerm)}`,
      );
      const termCreatePromise = jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sTerm}/terminals`,
        { id: "keep-alive-term" },
      );
      const termApp = await termSse.waitFor(
        (ev) => ev.type === "approval.requested",
      );
      await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${sTerm}/approvals/${(termApp.data as any).id}`,
        { decision: "approve" },
      );
      const termCreated = await termCreatePromise;
      assert.equal(termCreated.status, 201);
      // Disconnect termSse so ONLY the live terminal keeps sTerm alive.
      termSse.close();
      termSse = undefined;

      // Wait for idle sweep to release sIdle while preserving sSub and sTerm.
      await waitUntil(
        () => daemon.sessions.get(sIdle) === undefined,
        "idle session sIdle to be released by sweep",
        3000,
      );
      assert.ok(
        daemon.sessions.get(sSub),
        "session with active SSE subscriber must stay open",
      );
      assert.ok(
        daemon.sessions.get(sTerm),
        "session with live terminal must stay open",
      );

      // Released session transparently reopens on demand via HTTP GET.
      const reopened = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${sIdle}`,
      );
      assert.equal(reopened.status, 200);
      assert.equal(reopened.json.session.id, sIdle);

      // Close terminal and subSse before MAX_OPEN_SESSIONS overflow test.
      await jsonReq(
        daemon.port,
        password,
        "DELETE",
        `/api/sessions/${sTerm}/terminals/keep-alive-term`,
      );
      subSse.close();
      subSse = undefined;

      // Pin all currently open + newly created sessions with a global SSE subscriber.
      globalSse = await connectSse(daemon.port, password);
      const existingCount = daemon.sessions.allOpen().length;
      const toCreate = MAX_OPEN_SESSIONS - existingCount;
      for (let i = 0; i < toCreate; i++) {
        const res = await jsonReq(
          daemon.port,
          password,
          "POST",
          "/api/sessions",
          {
            workspace: ws,
            ephemeral: true,
            noTools: true,
          },
        );
        assert.equal(
          res.status,
          201,
          `expected 201 for slot ${i + existingCount + 1}`,
        );
      }
      assert.equal(daemon.sessions.allOpen().length, MAX_OPEN_SESSIONS);

      // Next session overflows MAX_OPEN_SESSIONS -> 409 conflict.
      const overflow = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        { workspace: ws, ephemeral: true, noTools: true },
      );
      assert.equal(overflow.status, 409);
      assert.equal(overflow.json.error.code, "conflict");
      assert.equal(overflow.json.error.message, "too many open sessions");

      // Disconnecting global SSE allows LRU eviction to make room for the 33rd session.
      globalSse.close();
      globalSse = undefined;
      await waitUntil(
        () => daemon.events.subscriberCount() === 0,
        "global SSE disconnect to propagate",
      );

      const evictedOk = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        { workspace: ws, ephemeral: true, noTools: true },
      );
      assert.equal(evictedOk.status, 201);
    } finally {
      subSse?.close();
      termSse?.close();
      globalSse?.close();
      await daemon.close();
    }
  });

  test("background task completion while idle triggers exactly one continuation turn", async () => {
    const password = "bg-continuation-secret";
    const ws = makeTempDir("ws-bg-");

    let providerCalls = 0;
    const provider: ProviderAdapter = {
      id: "fake",
      async generate(request: ModelRequest): Promise<ModelResponse> {
        providerCalls += 1;
        const prompt = lastUserText(request);
        const toolRes = lastToolResultText(request);
        if (providerCalls === 1 && toolRes === undefined) {
          return {
            message: {
              role: "assistant",
              toolCalls: [
                {
                  id: "bg-bash-1",
                  name: "bash",
                  arguments: {
                    command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('BG_JOB_DONE'), 120)"`,
                    background: true,
                  },
                },
              ],
            },
            toolCalls: [
              {
                id: "bg-bash-1",
                name: "bash",
                arguments: {
                  command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('BG_JOB_DONE'), 120)"`,
                  background: true,
                },
              },
            ],
            finishReason: "tool_calls",
          };
        }
        if (providerCalls === 2) {
          return textResponse("background job launched");
        }
        return textResponse(`continued:${prompt}`);
      },
    };

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: ws,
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
          workspace: ws,
          mode: "yolo",
          tools: ["bash", "task"],
        },
      );
      assert.equal(created.status, 201);
      const id = created.json.session.id as string;

      sse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(id)}`,
      );

      const first = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "start background job" },
      );
      assert.equal(first.status, 200);
      const firstTurnId = first.json.turnId as string;

      // Turn 1 finishes while background job is still running.
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === firstTurnId,
      );

      // Background task finishes while idle -> triggers continuation turn automatically.
      const continuationStarted = await sse.waitFor(
        (ev) =>
          ev.type === "turn.started" &&
          (ev.data as any)?.turnId !== firstTurnId,
        0,
        8000,
      );
      assert.equal(
        (continuationStarted.data as any).input,
        "Continue with the background task result.",
      );
      const continuationTurnId = (continuationStarted.data as any)
        .turnId as string;
      const continuationDone = await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === continuationTurnId,
        0,
        8000,
      );
      assert.equal((continuationDone.data as any).outcome, "completed");

      // Wait briefly to guarantee NO extra continuation turn is triggered.
      await new Promise((r) => setTimeout(r, 200));
      const allTurnStarts = sse.events.filter(
        (ev) => ev.type === "turn.started",
      );
      assert.equal(
        allTurnStarts.length,
        2,
        `expected exactly 2 turns (initial + 1 continuation), saw ${allTurnStarts.length}`,
      );
    } finally {
      sse?.close();
      await daemon.close();
    }
  });
});
