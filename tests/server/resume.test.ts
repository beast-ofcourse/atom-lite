// Live integration tests for interrupted-turn journaling and resumeInterruptedTurns()
// against real startDaemon({ mode: "service", resumeTurns: true, ... }):
// - Mid-turn daemon close() -> outcome "interrupted", journal retained ->
//   new startDaemon runs resumeInterruptedTurns() with RESUME_PROMPT and
//   turn.started.resumed === true, completes and removes journal
// - Explicit POST /stop -> "aborted", journal deleted, NOT resumed
// - Error turn -> "error", journal deleted, NOT resumed
// - attempts >= 10 -> appends turn_completed error, deletes journal, starts no turn
// - Ephemeral sessions & foreground/stdio modes write NO journal
// - Missing session log deletes journal silently

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate environment BEFORE dynamically importing daemon modules.
const isolatedRoot = realpathSync(
  mkdtempSync(join(tmpdir(), "atom-resume-turns-")),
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
const { ProviderError } =
  await import("../../dist/providers/provider-error.js");
const { TurnJournalStore } = await import("../../dist/server/turn-journal.js");
const { RESUME_MAX_ATTEMPTS, RESUME_PROMPT } =
  await import("../../dist/service/protocol.js");
const { shutdownLsp } = await import("../../dist/lsp/index.js");
import type { DaemonEvent } from "../../dist/server/protocol.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { ModelRequest, ModelResponse } from "../../dist/types.js";

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(isolatedRoot, prefix)));
}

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
              resolveConnect({
                events,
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
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

after(async () => {
  await shutdownLsp().catch(() => {});
  try {
    rmSync(isolatedRoot, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
});

describe("interrupted turn journaling and resumeInterruptedTurns()", () => {
  test("mid-turn daemon close() records outcome 'interrupted', retains journal, and new daemon resumes with RESUME_PROMPT and resumed:true", async () => {
    const password = "resume-interrupted-secret";
    const sessionsDir = makeTempDir("sessions-res-1-");
    const journalDir = makeTempDir("journals-res-1-");
    const journalStore = new TurnJournalStore({ dir: journalDir });

    const entered = makeDeferred();
    const provider1: ProviderAdapter = {
      id: "fake",
      async generate(request: ModelRequest): Promise<ModelResponse> {
        entered.resolve();
        await new Promise<void>((res) => {
          if (request.signal?.aborted) res();
          request.signal?.addEventListener("abort", () => res(), {
            once: true,
          });
        });
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      },
    };

    const daemon1 = await startDaemon({
      mode: "service",
      resumeTurns: true,
      port: 0,
      password,
      workspace,
      sessionsDir,
      turnJournalDir: journalDir,
      providerOverride: provider1,
    });

    let sessionId = "";
    try {
      const created = await jsonReq(
        daemon1.port,
        password,
        "POST",
        "/api/sessions",
        {
          workspace,
          noTools: true,
        },
      );
      assert.equal(created.status, 201);
      sessionId = created.json.session.id as string;

      const started = await jsonReq(
        daemon1.port,
        password,
        "POST",
        `/api/sessions/${sessionId}/input`,
        { text: "do long work" },
      );
      assert.equal(started.status, 200);
      await entered.promise;

      // Journal exists on disk mid-turn.
      const entryMid = journalStore.read(sessionId);
      assert.ok(entryMid, "turn journal must exist while turn is active");
      assert.equal(entryMid.attempts, 0);

      // Shut down daemon #1 mid-turn -> records interrupted, retains journal!
      await daemon1.close();
    } finally {
      await daemon1.close();
    }

    const retainedJournal = journalStore.read(sessionId);
    assert.ok(
      retainedJournal,
      "mid-turn daemon close() must retain the turn journal for resume",
    );

    // Start daemon #2 and run resumeInterruptedTurns().
    const resumedPrompts: string[] = [];
    const provider2: ProviderAdapter = {
      id: "fake",
      async generate(request: ModelRequest): Promise<ModelResponse> {
        resumedPrompts.push(lastUserText(request));
        return textResponse("resumed and finished");
      },
    };

    const daemon2 = await startDaemon({
      mode: "service",
      resumeTurns: true,
      port: 0,
      password,
      workspace,
      sessionsDir,
      turnJournalDir: journalDir,
      providerOverride: provider2,
    });

    let sse2: SseClient | undefined;
    try {
      sse2 = await connectSse(
        daemon2.port,
        password,
        `sessionId=${encodeURIComponent(sessionId)}`,
      );

      await daemon2.sessions.resumeInterruptedTurns();

      const startedEv = await sse2.waitFor((ev) => ev.type === "turn.started");
      assert.equal((startedEv.data as any).resumed, true);
      assert.equal((startedEv.data as any).input, RESUME_PROMPT);

      const completedEv = await sse2.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === (startedEv.data as any).turnId,
      );
      assert.equal((completedEv.data as any).outcome, "completed");
      assert.equal((completedEv.data as any).result, "resumed and finished");

      // Journal removed upon completion!
      assert.equal(
        journalStore.read(sessionId),
        undefined,
        "journal must be removed once resumed turn completes",
      );
      assert.deepEqual(resumedPrompts, [RESUME_PROMPT]);

      // Session history recorded the prior "interrupted" outcome AND the resumed "completed" outcome.
      const hist = await jsonReq(
        daemon2.port,
        password,
        "GET",
        `/api/sessions/${sessionId}/events`,
      );
      assert.equal(hist.status, 200);
      const completions = (hist.json.events as any[]).filter(
        (e) => e.type === "turn_completed",
      );
      assert.ok(completions.some((e) => e.outcome === "interrupted"));
      assert.ok(completions.some((e) => e.outcome === "completed"));
    } finally {
      sse2?.close();
      await daemon2.close();
    }
  });

  test("explicit POST /stop records 'aborted', deletes journal, and is NOT resumed; error turns record 'error', delete journal, and are NOT resumed", async () => {
    const password = "resume-abort-err-secret";
    const sessionsDir = makeTempDir("sessions-res-2-");
    const journalDir = makeTempDir("journals-res-2-");
    const journalStore = new TurnJournalStore({ dir: journalDir });

    const enteredAbort = makeDeferred();
    const provider1: ProviderAdapter = {
      id: "fake",
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const prompt = lastUserText(request);
        if (prompt === "FAIL_NOW") {
          throw new ProviderError("invalid_request", "fatal provider boom", {
            status: 400,
            shouldRetryOverride: false,
          });
        }
        enteredAbort.resolve();
        await new Promise<void>((res) => {
          if (request.signal?.aborted) res();
          request.signal?.addEventListener("abort", () => res(), {
            once: true,
          });
        });
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      },
    };

    const daemon1 = await startDaemon({
      mode: "service",
      resumeTurns: true,
      port: 0,
      password,
      workspace,
      sessionsDir,
      turnJournalDir: journalDir,
      providerOverride: provider1,
    });

    let sse1: SseClient | undefined;
    let sAbort = "";
    let sErr = "";
    try {
      sAbort = (
        await jsonReq(daemon1.port, password, "POST", "/api/sessions", {
          workspace,
          noTools: true,
        })
      ).json.session.id;
      sErr = (
        await jsonReq(daemon1.port, password, "POST", "/api/sessions", {
          workspace,
          noTools: true,
        })
      ).json.session.id;

      sse1 = await connectSse(daemon1.port, password);

      // 1. Explicit stop -> "aborted", journal deleted.
      const tAbort = await jsonReq(
        daemon1.port,
        password,
        "POST",
        `/api/sessions/${sAbort}/input`,
        { text: "hold for stop" },
      );
      await enteredAbort.promise;
      assert.ok(journalStore.read(sAbort));

      const stopRes = await jsonReq(
        daemon1.port,
        password,
        "POST",
        `/api/sessions/${sAbort}/stop`,
      );
      assert.equal(stopRes.status, 200);
      assert.deepEqual(stopRes.json, { stopped: true });

      const abortDone = await sse1.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tAbort.json.turnId,
      );
      assert.equal((abortDone.data as any).outcome, "aborted");
      assert.equal(journalStore.read(sAbort), undefined);

      // 2. Error turn -> "error", journal deleted.
      const tErr = await jsonReq(
        daemon1.port,
        password,
        "POST",
        `/api/sessions/${sErr}/input`,
        { text: "FAIL_NOW" },
      );
      const errDone = await sse1.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tErr.json.turnId,
      );
      assert.equal((errDone.data as any).outcome, "error");
      assert.equal(journalStore.read(sErr), undefined);
    } finally {
      sse1?.close();
      await daemon1.close();
    }

    // Daemon #2 resume sweep must NOT resume either session.
    let provider2Calls = 0;
    const daemon2 = await startDaemon({
      mode: "service",
      resumeTurns: true,
      port: 0,
      password,
      workspace,
      sessionsDir,
      turnJournalDir: journalDir,
      providerOverride: {
        id: "fake",
        async generate() {
          provider2Calls += 1;
          return textResponse("should not run");
        },
      },
    });
    try {
      await daemon2.sessions.resumeInterruptedTurns();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(provider2Calls, 0);
      assert.deepEqual(journalStore.list(), []);
    } finally {
      await daemon2.close();
    }
  });

  test("attempts >= 10 appends repeated-interruption turn_completed error, deletes journal, starts no turn; missing session log deletes journal silently", async () => {
    const password = "resume-cap-missing-secret";
    const sessionsDir = makeTempDir("sessions-res-3-");
    const journalDir = makeTempDir("journals-res-3-");
    const journalStore = new TurnJournalStore({ dir: journalDir });

    let calls = 0;
    const daemon = await startDaemon({
      mode: "service",
      resumeTurns: true,
      port: 0,
      password,
      workspace,
      sessionsDir,
      turnJournalDir: journalDir,
      providerOverride: {
        id: "fake",
        async generate() {
          calls += 1;
          return textResponse("should not run");
        },
      },
    });

    let sse: SseClient | undefined;
    try {
      // Create a persisted session (with title so JSONL log exists) and close/release it.
      const created = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        {
          workspace,
          title: "Exhausted Session",
          noTools: true,
        },
      );
      const exhaustedId = created.json.session.id as string;

      // Seed an exhausted journal (attempts === RESUME_MAX_ATTEMPTS = 10) AND an orphan journal.
      journalStore.write({
        sessionId: exhaustedId,
        turnId: "turn-exhausted-1",
        workspace,
        startedAt: new Date(Date.now() - 5000).toISOString(),
        attempts: RESUME_MAX_ATTEMPTS,
      });
      journalStore.write({
        sessionId: "missing-ghost-session",
        turnId: "turn-ghost-1",
        workspace,
        startedAt: new Date(Date.now() - 2000).toISOString(),
        attempts: 0,
      });

      sse = await connectSse(daemon.port, password);
      await daemon.sessions.resumeInterruptedTurns();

      const exhaustedEv = await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          ev.sessionId === exhaustedId &&
          (ev.data as any)?.turnId === "turn-exhausted-1",
      );
      assert.equal((exhaustedEv.data as any).outcome, "error");
      assert.equal(
        (exhaustedEv.data as any).error,
        "Execution was interrupted repeatedly and will not be resumed automatically.",
      );

      // Both journals must be deleted, and zero provider calls started.
      assert.equal(journalStore.read(exhaustedId), undefined);
      assert.equal(journalStore.read("missing-ghost-session"), undefined);
      assert.equal(calls, 0);

      // Verify durable turn_completed error event persisted in session history.
      const hist = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${exhaustedId}/events`,
      );
      assert.ok(
        hist.json.events.some(
          (e: any) =>
            e.type === "turn_completed" &&
            e.turnId === "turn-exhausted-1" &&
            e.outcome === "error" &&
            e.error ===
              "Execution was interrupted repeatedly and will not be resumed automatically.",
        ),
      );
    } finally {
      sse?.close();
      await daemon.close();
    }
  });

  test("ephemeral sessions and foreground/stdio modes write NO turn journal", async () => {
    const password = "resume-no-journal-secret";

    // 1. Service mode with resumeTurns:true, ephemeral session -> NO journal.
    const serviceJournalDir = makeTempDir("journals-ephem-");
    const enteredEphem = makeDeferred();
    const releaseEphem = makeDeferred();
    const serviceDaemon = await startDaemon({
      mode: "service",
      resumeTurns: true,
      port: 0,
      password,
      workspace,
      sessionsDir: makeTempDir("sessions-ephem-"),
      turnJournalDir: serviceJournalDir,
      providerOverride: {
        id: "fake",
        async generate() {
          enteredEphem.resolve();
          await releaseEphem.promise;
          return textResponse("ephem-done");
        },
      },
    });
    try {
      const ephem = await jsonReq(
        serviceDaemon.port,
        password,
        "POST",
        "/api/sessions",
        { workspace, ephemeral: true, noTools: true },
      );
      const ephemId = ephem.json.session.id as string;
      await jsonReq(
        serviceDaemon.port,
        password,
        "POST",
        `/api/sessions/${ephemId}/input`,
        { text: "ephemeral turn" },
      );
      await enteredEphem.promise;
      assert.equal(
        existsSync(join(serviceJournalDir, `${ephemId}.json`)),
        false,
        "ephemeral session must never write a turn journal",
      );
      releaseEphem.resolve();
    } finally {
      releaseEphem.resolve();
      await serviceDaemon.close();
    }

    // 2. Foreground and stdio modes (default resumeTurns=false) -> NO journal.
    for (const mode of ["foreground", "stdio"] as const) {
      const modeJournalDir = makeTempDir(`journals-${mode}-`);
      const enteredMode = makeDeferred();
      const releaseMode = makeDeferred();
      const d = await startDaemon({
        mode,
        port: 0,
        password,
        workspace,
        sessionsDir: makeTempDir(`sessions-${mode}-`),
        turnJournalDir: modeJournalDir,
        providerOverride: {
          id: "fake",
          async generate() {
            enteredMode.resolve();
            await releaseMode.promise;
            return textResponse(`${mode}-done`);
          },
        },
      });
      try {
        const s = await jsonReq(d.port, password, "POST", "/api/sessions", {
          workspace,
          noTools: true,
        });
        const sid = s.json.session.id as string;
        await jsonReq(d.port, password, "POST", `/api/sessions/${sid}/input`, {
          text: `${mode} turn`,
        });
        await enteredMode.promise;
        assert.equal(
          existsSync(join(modeJournalDir, `${sid}.json`)),
          false,
          `${mode} mode must not write a turn journal`,
        );
        releaseMode.resolve();
      } finally {
        releaseMode.resolve();
        await d.close();
      }
    }
  });
});
