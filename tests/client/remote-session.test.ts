import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { AtomLiteClient } from "../../dist/client/client.js";
import {
  RemoteRuntime,
  RemoteSession,
} from "../../dist/client/remote-session.js";
import type { AgentEvent } from "../../dist/agent/types.js";
import type { DaemonEvent, SessionState } from "../../dist/server/protocol.js";
import type { SessionEvent } from "../../dist/sessions/events.js";
import { buildTree } from "../../dist/sessions/tree.js";

function makeSessionState(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: "sess-1",
    workspace: "/tmp/ws",
    title: "Initial Title",
    provider: "openai",
    model: "gpt-5",
    variant: "default",
    mode: "yolo",
    agent: null,
    codeMode: "direct",
    bashOnly: false,
    approvals: { mode: "ask", trusted: false },
    trusted: false,
    running: false,
    turnId: null,
    goal: null,
    pending: { approvals: [], questions: [], extensionUi: [] },
    ...overrides,
  };
}

function makeEvent<T>(
  type: string,
  data: T,
  sessionId = "sess-1",
): DaemonEvent<T> {
  return {
    id: `evt-${Math.random().toString(36).slice(2)}`,
    type,
    sessionId,
    data,
    timestamp: new Date().toISOString(),
  };
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

async function startMockDaemon(
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    body: any,
  ) => void | Promise<void>,
): Promise<{ server: Server; baseUrl: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = await readJson(req);
    await handler(req, res, url, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

describe("RemoteSession", () => {
  test("mirrors SessionState, derives messages, syncs from server, and caches session tree", async () => {
    const e1: SessionEvent = {
      type: "user_message",
      timestamp: "2027-01-01T00:00:01Z",
      sessionId: "sess-1",
      seq: 1,
      id: "e1",
      parentId: null,
      message: { role: "user", content: [{ type: "text", text: "Hello" }] },
    };
    const e2: SessionEvent = {
      type: "assistant_message",
      timestamp: "2027-01-01T00:00:02Z",
      sessionId: "sess-1",
      seq: 2,
      id: "e2",
      parentId: "e1",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Hi there" }],
      },
    };
    const lbl: SessionEvent = {
      type: "label",
      timestamp: "2027-01-01T00:00:03Z",
      sessionId: "sess-1",
      seq: 3,
      id: "e3",
      parentId: "e2",
      targetId: "e1",
      label: "start",
    };

    const updatedState = makeSessionState({
      title: "Synced Title",
      bashOnly: true,
      approvals: { mode: "trusted", trusted: true },
    });

    const srv = await startMockDaemon((_req, res, url) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (url.pathname === "/api/sessions/sess-1") {
        res.end(JSON.stringify({ session: updatedState }));
        return;
      }
      if (url.pathname === "/api/sessions/sess-1/events") {
        res.end(JSON.stringify({ events: [e1, e2, lbl] }));
        return;
      }
      if (url.pathname === "/api/sessions/sess-1/tree") {
        const entries = [e1, e2, lbl];
        res.end(
          JSON.stringify({
            entries,
            tree: buildTree(entries, "e2"),
            leafId: "e2",
          }),
        );
        return;
      }
      res.end("{}");
    });

    try {
      const client = new AtomLiteClient({ baseUrl: srv.baseUrl });
      const remote = new RemoteSession(client, makeSessionState());
      const eventsRef = remote.events;
      const messagesRef = remote.messages;

      await remote.syncFromServer();

      // Preserves live array identity.
      assert.equal(remote.events, eventsRef);
      assert.equal(remote.messages, messagesRef);

      assert.equal(remote.id, "sess-1");
      assert.equal(remote.workspace, "/tmp/ws");
      assert.equal(remote.provider, "openai");
      assert.equal(remote.title, "Synced Title");
      assert.equal(remote.bashOnly, true);
      assert.deepEqual(remote.approvals, { mode: "trusted", trusted: true });
      // Label entries are excluded from active events projection.
      assert.equal(remote.events.length, 2);
      assert.equal(remote.messages.length, 2);
      assert.equal(remote.messages[0]?.role, "user");
      assert.equal(remote.messages[1]?.role, "assistant");

      await remote.refreshTree();
      assert.equal(remote.getLeafId(), "e2");
      assert.equal(remote.getEntries().length, 3);
      assert.equal(remote.getTree().length, 1);
      assert.equal(remote.getActivePath().length, 2);
      assert.equal(remote.getContextMessages().length, 2);
      assert.equal(remote.getLabel("e1"), "start");
    } finally {
      await srv.close();
    }
  });

  test("applyEvent incrementally updates events, pending approvals/questions/extensionUi, and filters other sessions", () => {
    const client = new AtomLiteClient({ baseUrl: "http://127.0.0.1:1" });
    const remote = new RemoteSession(client, makeSessionState());

    // Event for another session is ignored.
    assert.equal(
      remote.applyEvent(
        makeEvent(
          "session.updated",
          { session: makeSessionState({ id: "other", title: "Wrong" }) },
          "other",
        ),
      ),
      false,
    );
    assert.equal(remote.title, "Initial Title");

    // Incremental session.event appends + deduplicates.
    const userEv: SessionEvent = {
      type: "user_message",
      timestamp: "2027-01-01T00:00:01Z",
      sessionId: "sess-1",
      seq: 1,
      id: "u1",
      parentId: null,
      message: { role: "user", content: [{ type: "text", text: "Ping" }] },
    };
    assert.equal(
      remote.applyEvent(
        makeEvent("session.event", { sessionId: "sess-1", event: userEv }),
      ),
      true,
    );
    remote.applyEvent(
      makeEvent("session.event", { sessionId: "sess-1", event: userEv }),
    );
    assert.equal(remote.events.length, 1);
    assert.equal(remote.messages.length, 1);

    // Approvals lifecycle including trust-session.
    remote.applyEvent(
      makeEvent("approval.requested", {
        sessionId: "sess-1",
        id: "app-1",
        turnId: "t1",
        request: {
          command: "ls",
          cwd: "/tmp",
          timeoutMs: 5000,
          sandboxed: false,
        },
      }),
    );
    assert.equal(remote.pending.approvals.length, 1);
    remote.applyEvent(
      makeEvent("approval.resolved", {
        sessionId: "sess-1",
        id: "app-1",
        decision: "trust-session",
      }),
    );
    assert.equal(remote.pending.approvals.length, 0);
    assert.equal(remote.approvals.trusted, true);

    // Questions & extension UI lifecycle.
    remote.applyEvent(
      makeEvent("question.requested", {
        sessionId: "sess-1",
        id: "q-1",
        turnId: "t1",
        questions: [{ question: "Proceed?", header: "Confirm", options: [] }],
      }),
    );
    assert.equal(remote.pending.questions.length, 1);
    remote.applyEvent(
      makeEvent("question.resolved", {
        sessionId: "sess-1",
        id: "q-1",
        outcome: { status: "answered", answers: [["yes"]] },
      }),
    );
    assert.equal(remote.pending.questions.length, 0);

    remote.applyEvent(
      makeEvent("extension.ui.requested", {
        sessionId: "sess-1",
        id: "ui-1",
        kind: "confirm",
        title: "Continue?",
      }),
    );
    assert.equal(remote.pending.extensionUi.length, 1);
    remote.applyEvent(
      makeEvent("extension.ui.resolved", { sessionId: "sess-1", id: "ui-1" }),
    );
    assert.equal(remote.pending.extensionUi.length, 0);
  });
});

describe("RemoteRuntime", () => {
  test("runAgentTurn posts input, streams agent events, and resolves on turn.completed (including fast race)", async () => {
    let runtime!: RemoteRuntime;
    let callCount = 0;

    const srv = await startMockDaemon((_req, res, url, body) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (url.pathname === "/api/sessions/sess-1/input") {
        callCount += 1;
        const turnId = `turn-${callCount}`;
        assert.equal(body.steer, false);

        if (callCount === 1) {
          // Normal async SSE delivery after HTTP response.
          res.end(JSON.stringify({ queued: false, turnId }));
          setTimeout(() => {
            runtime.handleDaemonEvent(
              makeEvent("turn.started", {
                sessionId: "sess-1",
                turnId,
                input: body.text,
              }),
            );
            runtime.handleDaemonEvent(
              makeEvent("agent.event", {
                sessionId: "sess-1",
                event: { type: "assistant_delta", text: "Hello " },
              }),
            );
            runtime.handleDaemonEvent(
              makeEvent("agent.event", {
                sessionId: "sess-1",
                event: {
                  type: "usage",
                  input: 100,
                  output: 50,
                  cacheRead: 300,
                  cacheWrite: 0,
                  cost: 0.02,
                },
              }),
            );
            runtime.handleDaemonEvent(
              makeEvent("turn.completed", {
                sessionId: "sess-1",
                turnId,
                outcome: "completed",
                result: "Hello world",
              }),
            );
          }, 15);
          return;
        }

        // Fast race: turn.completed arrives BEFORE HTTP response ends!
        runtime.handleDaemonEvent(
          makeEvent("turn.completed", {
            sessionId: "sess-1",
            turnId,
            outcome: "completed",
            result: "fast-result",
          }),
        );
        res.end(JSON.stringify({ queued: false, turnId }));
        return;
      }
      res.end("{}");
    });

    try {
      const client = new AtomLiteClient({ baseUrl: srv.baseUrl });
      const session = new RemoteSession(client, makeSessionState());
      runtime = new RemoteRuntime(client, session);
      runtime.setContextWindow(1000);

      const sinkEvents: AgentEvent[] = [];
      const subEvents: AgentEvent[] = [];
      runtime.setEventSink((ev) => sinkEvents.push(ev));
      const unsub = runtime.subscribe((ev) => subEvents.push(ev));

      const result1 = await runtime.runAgentTurn(
        "Say hello",
        session,
        new AbortController().signal,
      );
      assert.equal(result1, "Hello world");
      assert.equal(runtime.isTurnActive(), false);
      assert.equal(sinkEvents.length, 2);
      assert.equal(subEvents.length, 2);

      const cum = runtime.getCumulativeUsage();
      assert.equal(cum.input, 100);
      assert.equal(cum.output, 50);
      assert.equal(cum.cacheRead, 300);
      assert.equal(cum.cost, 0.02);
      assert.equal(cum.cacheHitRate, 75);
      assert.equal(cum.cumulativeCacheHitRate, 75);

      const ctx = runtime.getContextUsage();
      assert.equal(ctx.used, 450);
      assert.equal(ctx.window, 1000);
      assert.equal(ctx.percent, 45);

      unsub();

      const result2 = await runtime.runAgentTurn(
        "Fast",
        session,
        new AbortController().signal,
      );
      assert.equal(result2, "fast-result");
    } finally {
      await srv.close();
    }
  });

  test("runAgentTurn aborts via client.stop(), awaits completion, throws USER_CANCELLED, and surfaces error outcome", async () => {
    let runtime!: RemoteRuntime;
    let stopCalls = 0;
    let turnNum = 0;

    const srv = await startMockDaemon((_req, res, url) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (url.pathname === "/api/sessions/sess-1/input") {
        turnNum += 1;
        const turnId = `t-${turnNum}`;
        res.end(JSON.stringify({ queued: false, turnId }));
        if (turnNum === 2) {
          setTimeout(() => {
            runtime.handleDaemonEvent(
              makeEvent("turn.completed", {
                sessionId: "sess-1",
                turnId,
                outcome: "error",
                error: "provider exploded",
              }),
            );
          }, 10);
        }
        return;
      }
      if (url.pathname === "/api/sessions/sess-1/stop") {
        stopCalls += 1;
        res.end(JSON.stringify({ stopped: true }));
        setTimeout(() => {
          runtime.handleDaemonEvent(
            makeEvent("turn.completed", {
              sessionId: "sess-1",
              turnId: "t-1",
              outcome: "aborted",
            }),
          );
        }, 15);
        return;
      }
      res.end("{}");
    });

    try {
      const client = new AtomLiteClient({ baseUrl: srv.baseUrl });
      const session = new RemoteSession(client, makeSessionState());
      runtime = new RemoteRuntime(client, session);

      // 1) Abort mid-turn
      const ac = new AbortController();
      const pending = runtime.runAgentTurn("Long task", session, ac.signal);
      setTimeout(() => ac.abort(), 15);
      await assert.rejects(() => pending, { message: "USER_CANCELLED" });
      assert.equal(stopCalls, 1);

      // 2) Error outcome
      await assert.rejects(
        () =>
          runtime.runAgentTurn(
            "Fail task",
            session,
            new AbortController().signal,
          ),
        { message: "provider exploded" },
      );

      // 3) Already-aborted signal rejects immediately
      const preAborted = new AbortController();
      preAborted.abort();
      await assert.rejects(
        () => runtime.runAgentTurn("Skipped", session, preAborted.signal),
        { message: "USER_CANCELLED" },
      );
    } finally {
      await srv.close();
    }
  });

  test("supports generate (btw), steer, stop, goals, controls, compaction, external turns, and compatibility methods", async () => {
    let serverState = makeSessionState();
    const calls: Array<{ path: string; body: any }> = [];

    const srv = await startMockDaemon((_req, res, url, body) => {
      calls.push({ path: url.pathname, body });
      res.writeHead(200, { "content-type": "application/json" });

      switch (url.pathname) {
        case "/api/sessions/sess-1/btw":
          res.end(JSON.stringify({ text: `btw:${body.question}` }));
          return;
        case "/api/sessions/sess-1/input":
          res.end(JSON.stringify({ queued: true }));
          return;
        case "/api/sessions/sess-1/stop":
          res.end(JSON.stringify({ stopped: true }));
          return;
        case "/api/sessions/sess-1/goal": {
          if (body.action === "set") {
            serverState = {
              ...serverState,
              goal: {
                statement: body.statement,
                criteria: [],
                status: "active",
              },
            };
          } else if (body.action === "criteria") {
            serverState = {
              ...serverState,
              goal: {
                ...(serverState.goal ?? { statement: "", status: "active" }),
                criteria: body.criteria,
              },
            };
          } else if (body.action === "constraints") {
            serverState = {
              ...serverState,
              goal: {
                ...(serverState.goal ?? {
                  statement: "",
                  criteria: [],
                  status: "active",
                }),
                constraints: body.constraints,
              },
            };
          } else if (body.action === "pause") {
            serverState = {
              ...serverState,
              goal: serverState.goal
                ? { ...serverState.goal, status: "paused" }
                : null,
            };
          } else if (body.action === "resume") {
            serverState = {
              ...serverState,
              goal: serverState.goal
                ? { ...serverState.goal, status: "active" }
                : null,
            };
          } else if (body.action === "complete") {
            serverState = {
              ...serverState,
              goal: serverState.goal
                ? { ...serverState.goal, status: "complete" }
                : null,
            };
          } else if (body.action === "clear") {
            serverState = { ...serverState, goal: null };
          }
          res.end(JSON.stringify({ session: serverState }));
          return;
        }
        case "/api/sessions/sess-1/agent":
          serverState = { ...serverState, agent: body.name };
          res.end(JSON.stringify({ session: serverState }));
          return;
        case "/api/sessions/sess-1/mode":
          serverState = { ...serverState, mode: body.mode };
          res.end(JSON.stringify({ session: serverState }));
          return;
        case "/api/sessions/sess-1/variant":
          serverState = { ...serverState, variant: body.variant };
          res.end(JSON.stringify({ session: serverState }));
          return;
        case "/api/sessions/sess-1/codemode":
          serverState = { ...serverState, codeMode: body.mode };
          res.end(JSON.stringify({ session: serverState }));
          return;
        case "/api/sessions/sess-1/model":
          serverState = {
            ...serverState,
            provider: body.provider,
            model: body.model,
          };
          res.end(JSON.stringify({ session: serverState }));
          return;
        case "/api/sessions/sess-1/bash-only":
          serverState = { ...serverState, bashOnly: body.enabled };
          res.end(JSON.stringify({ session: serverState }));
          return;
        case "/api/sessions/sess-1/compact":
          res.end(
            JSON.stringify({
              session: serverState,
              summary: "compacted summary",
            }),
          );
          return;
        default:
          res.end("{}");
      }
    });

    try {
      const client = new AtomLiteClient({ baseUrl: srv.baseUrl });
      const session = new RemoteSession(client, serverState);
      const runtime = new RemoteRuntime(client, session);

      // generate, steer, stop
      const btw = await runtime.generate(
        "what?",
        session,
        new AbortController().signal,
      );
      assert.equal(btw, "btw:what?");
      assert.deepEqual(await runtime.steer("focus on tests"), { queued: true });
      assert.deepEqual(await runtime.stop(), { stopped: true });

      // Goal lifecycle
      assert.equal(runtime.getGoal(), null);
      assert.equal(
        (await runtime.setGoal("Finish SDK"))?.statement,
        "Finish SDK",
      );
      assert.deepEqual(
        (await runtime.setGoalCriteria(["tests pass"]))?.criteria,
        ["tests pass"],
      );
      assert.equal(
        (await runtime.setGoalConstraints("no deps"))?.constraints,
        "no deps",
      );
      assert.equal((await runtime.pauseGoal())?.status, "paused");
      assert.equal((await runtime.resumeGoal())?.status, "active");
      const completed = await runtime.completeGoal("tests pass");
      assert.equal(completed.ok, true);
      assert.deepEqual(completed.unmet, []);
      await runtime.clearGoal();
      assert.equal(runtime.getGoal(), null);

      // Session controls
      await runtime.setPersona("reviewer");
      assert.equal(runtime.getPersona()?.name, "reviewer");
      await runtime.setPersona(null);
      assert.equal(runtime.getPersona(), undefined);

      await runtime.setMode("plan");
      assert.equal(runtime.getMode(), "plan");
      await runtime.setVariant("high");
      assert.equal(runtime.getVariant(), "high");
      await runtime.setCodeModeMode("hybrid");
      assert.equal(runtime.codeModeSurface(), "hybrid");
      await runtime.switchModel("anthropic", "claude-sonnet");
      assert.equal(session.provider, "anthropic");
      assert.equal(session.model, "claude-sonnet");
      await runtime.setBashOnly(true);
      assert.equal(runtime.getBashOnly(), true);

      assert.equal(runtime.isCompactionInProgress(), false);
      const summary = await runtime.compactSession(session, "keep tests");
      assert.equal(summary, "compacted summary");
      assert.equal(runtime.isCompactionInProgress(), false);

      // External turn started by another client
      runtime.handleDaemonEvent(
        makeEvent("turn.started", {
          sessionId: "sess-1",
          turnId: "ext-turn",
          input: "from web ui",
        }),
      );
      assert.equal(runtime.isTurnActive(), true);
      runtime.handleDaemonEvent(
        makeEvent("agent.event", {
          sessionId: "sess-1",
          event: {
            type: "phase_change",
            turnId: 1,
            from: "preparing",
            to: "executing_tools",
            step: 1,
            previousPhaseDurationMs: 12,
          },
        }),
      );
      runtime.handleDaemonEvent(
        makeEvent("agent.event", {
          sessionId: "sess-1",
          event: { type: "tool_call", id: "tc-1", name: "bash", args: {} },
        }),
      );
      const midState = runtime.getTurnState();
      assert.equal(midState.phase, "executing_tools");
      assert.equal(midState.requestId, "ext-turn");
      assert.deepEqual(midState.activeToolCallIds, ["tc-1"]);

      runtime.handleDaemonEvent(
        makeEvent("agent.event", {
          sessionId: "sess-1",
          event: {
            type: "tool_result",
            toolCallId: "tc-1",
            name: "bash",
            content: "ok",
          },
        }),
      );
      runtime.handleDaemonEvent(
        makeEvent("turn.completed", {
          sessionId: "sess-1",
          turnId: "ext-turn",
          outcome: "completed",
          result: "done",
        }),
      );
      assert.equal(runtime.isTurnActive(), false);
      assert.equal(runtime.getTurnState().phase, "idle");
      assert.equal(runtime.getTurnState().toolCallsExecuted, 1);
      assert.equal(runtime.getTurnState().outcome, "completed");

      // Safe mirror / compatibility methods
      runtime.restoreSessionState(session);
      runtime.resetSessionState(session);
      runtime.resetContextUsage();
      runtime.invalidateContextCaches();
      runtime.setTools([]);
      assert.deepEqual(runtime.getTools(), []);
      runtime.setWorkspace("/tmp/other");
      assert.equal(session.workspace, "/tmp/other");
      runtime.setVariants([{ id: "default" }]);
      runtime.setContextWindow(64000);
      assert.equal(runtime.getContextUsage().window, 64000);
      runtime.setSupportsVision(true);
      runtime.setSteeringQueue([]);
      runtime.dispose();

      // Verify steer sent steer: true
      const steerCall = calls.find(
        (c) => c.path === "/api/sessions/sess-1/input",
      );
      assert.deepEqual(steerCall?.body, {
        text: "focus on tests",
        steer: true,
      });
    } finally {
      await srv.close();
    }
  });

  test("runAgentTurn handles queued turns without initial turnId and rejects pending waiters on dispose()", async () => {
    let runtime!: RemoteRuntime;
    let inputCalls = 0;

    const srv = await startMockDaemon((_req, res, url) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (url.pathname === "/api/sessions/sess-1/input") {
        inputCalls += 1;
        if (inputCalls === 1) {
          res.end(JSON.stringify({ queued: true }));
          setTimeout(() => {
            runtime.handleDaemonEvent(
              makeEvent("turn.started", {
                sessionId: "sess-1",
                turnId: "queued-turn-1",
                input: "Queued work",
              }),
            );
            runtime.handleDaemonEvent(
              makeEvent("turn.completed", {
                sessionId: "sess-1",
                turnId: "queued-turn-1",
                outcome: "completed",
                result: "queued-done",
              }),
            );
          }, 15);
          return;
        }
        res.end(JSON.stringify({ queued: false, turnId: "never-ends" }));
        return;
      }
      res.end("{}");
    });

    try {
      const client = new AtomLiteClient({ baseUrl: srv.baseUrl });
      const session = new RemoteSession(client, makeSessionState());
      runtime = new RemoteRuntime(client, session);

      const res = await runtime.runAgentTurn(
        "Queued work",
        session,
        new AbortController().signal,
      );
      assert.equal(res, "queued-done");

      const pending = runtime.runAgentTurn(
        "Will dispose",
        session,
        new AbortController().signal,
      );
      setTimeout(() => runtime.dispose(), 15);
      await assert.rejects(() => pending, {
        message: "RemoteRuntime disposed",
      });
    } finally {
      await srv.close();
    }
  });
});
