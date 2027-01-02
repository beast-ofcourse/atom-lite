// Integration tests for TuiDaemonBridge & connectTuiToDaemon driving a real
// live Atom-lite daemon (`startDaemon`) over HTTP + SSE with FakeProvider.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Isolate environment before any daemon/config/session code runs.
const isolatedRoot = mkdtempSync(join(tmpdir(), "atom-tui-flows-env-"));
process.env.HOME = join(isolatedRoot, "home");
process.env.XDG_CONFIG_HOME = join(isolatedRoot, "config");
process.env.XDG_STATE_HOME = join(isolatedRoot, "state");
process.env.PI_CODING_AGENT_DIR = join(isolatedRoot, "pi");
process.env.ATOM_LITE_TELEMETRY = "0";
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });

import type { AgentEvent } from "../../dist/agent/types.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import { AtomLiteClient } from "../../dist/client/client.js";
import {
  connectTuiToDaemon,
  DaemonSessionLockError,
  type ConnectionState,
  type ExtensionNoticeEvent,
  type ResyncPayload,
  type TuiDaemonBridge,
} from "../../dist/client/tui-bridge.js";
import { FakeProvider, type FakeResponse } from "../../dist/providers/fake.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import { startDaemon } from "../../dist/server/daemon.js";
import type { DaemonHandle } from "../../dist/server/interfaces.js";
import type {
  DaemonEventPayloads,
  PendingApprovalView,
  PendingExtensionUiView,
  PendingQuestionView,
  TurnCompletedEventData,
} from "../../dist/server/protocol.js";
import { SessionLockError } from "../../dist/sessions/lock.js";
import { JsonlSessionStore } from "../../dist/sessions/store.js";
import type {
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "../../dist/types.js";

const tempDirs: string[] = [isolatedRoot];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeGitWorkspace(prefix = "atom-tui-git-"): string {
  const dir = makeTempDir(prefix);
  writeFileSync(join(dir, "file.txt"), "original line\n", "utf8");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["add", "file.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  return dir;
}

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (err: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(
  predicate: () => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for: ${label}`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function lastUserText(req: ModelRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const msg = req.messages[i];
    if (msg.role !== "user") continue;
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) {
      const text = msg.content
        .filter(
          (part): part is { type: "text"; text: string } =>
            part.type === "text",
        )
        .map((part) => part.text)
        .join("\n");
      if (text) return text;
    }
  }
  return "";
}

function lastToolResultText(req: ModelRequest): string | undefined {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const msg = req.messages[i];
    if (msg.role === "tool") {
      if (typeof msg.content === "string") return msg.content;
      if (Array.isArray(msg.content)) {
        return msg.content
          .filter((p): p is { type: "text"; text: string } => p.type === "text")
          .map((p) => p.text)
          .join("\n");
      }
    }
    if (msg.role === "user") break;
  }
  return undefined;
}

/**
 * Controllable streaming provider backed by FakeProvider conventions that also
 * supports per-request gating/abort so slow turns, queuing, steering, recall,
 * external-turn stop, and subagent cancellation are 100% deterministic.
 */
class ScriptedStreamProvider implements ProviderAdapter {
  readonly id = "fake";
  readonly model?: string;
  readonly requests: ModelRequest[] = [];
  private readonly handler: (
    request: ModelRequest,
  ) => Promise<FakeResponse> | FakeResponse;
  private readonly chunkSize: number;

  constructor(
    handler: (request: ModelRequest) => Promise<FakeResponse> | FakeResponse,
    opts?: { model?: string; chunkSize?: number },
  ) {
    this.handler = handler;
    this.model = opts?.model;
    this.chunkSize = Math.max(1, opts?.chunkSize ?? 6);
  }

  private toModelResponse(r: FakeResponse): ModelResponse {
    const toolCalls = r.toolCalls ?? [];
    return {
      message: {
        role: "assistant",
        content: r.text ? [{ type: "text", text: r.text }] : undefined,
        toolCalls: toolCalls.length ? toolCalls : undefined,
      },
      toolCalls,
      finishReason:
        r.finishReason ?? (toolCalls.length ? "tool_calls" : "stop"),
      usage: r.usage,
      metadata: r.thinking ? { thinking: r.thinking } : undefined,
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const res = await this.handler(request);
    return this.toModelResponse(res);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    const res = await this.handler(request);
    if (request.signal?.aborted) {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    }
    if (res.thinking) {
      yield { type: "thinking", text: res.thinking };
    }
    for (const tc of res.toolCalls ?? []) {
      yield { type: "tool_call", toolCall: tc };
    }
    const text = res.text ?? "";
    for (let i = 0; i < text.length; i += this.chunkSize) {
      if (request.signal?.aborted) {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      yield { type: "text", text: text.slice(i, i + this.chunkSize) };
    }
    yield { type: "done", response: this.toModelResponse(res) };
  }
}

function waitForGateOrAbort(
  gate: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    const err = new Error("aborted");
    err.name = "AbortError";
    return Promise.reject(err);
  }
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      rejectPromise(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    gate.then(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolvePromise();
      },
      (err) => {
        signal?.removeEventListener("abort", onAbort);
        rejectPromise(err);
      },
    );
  });
}

after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

// ---------------------------------------------------------------------------
// 1. Streaming, queuing, /steer, recall, abort/stop (local & external), /review & /init
// ---------------------------------------------------------------------------

describe("TuiDaemonBridge end-to-end flows", () => {
  test("streaming turn, queued input, /steer, recall, local & external stop, and /review + /init shortcuts", async () => {
    const workspace = makeTempDir("atom-tui-stream-ws-");
    const sessionsDir = makeTempDir("atom-tui-stream-sess-");

    let holdGate: Deferred<void> | undefined;
    let holdEntered: Deferred<void> | undefined;
    const seenPrompts: string[] = [];

    const provider = new ScriptedStreamProvider(
      async (req) => {
        const prompt = lastUserText(req);
        seenPrompts.push(prompt);
        if (prompt.includes("HOLD:")) {
          holdEntered?.resolve();
          if (holdGate) {
            await waitForGateOrAbort(holdGate.promise, req.signal);
          }
          return { text: `released:${prompt}` };
        }
        if (prompt.includes("You are reviewing code changes")) {
          return { text: "review-ok" };
        }
        if (prompt.includes("AGENTS.md")) {
          return { text: "init-ok" };
        }
        return { text: `reply:${prompt}` };
      },
      { chunkSize: 5 },
    );

    const daemon: DaemonHandle = await startDaemon({
      port: 0,
      password: "tui-test-password",
      workspace,
      sessionsDir,
      providerOverride: provider,
      sessionIdleSweepMs: 0,
    });

    const agentEvents: AgentEvent[] = [];
    const turnStarts: Array<
      DaemonEventPayloads["turn.started"] & { external: boolean }
    > = [];
    const turnStops: Array<
      DaemonEventPayloads["turn.stopping"] & { external: boolean }
    > = [];
    const turnCompletes: Array<TurnCompletedEventData & { external: boolean }> =
      [];
    const queuedEvents: Array<DaemonEventPayloads["input.queued"]> = [];
    const recalledEvents: Array<DaemonEventPayloads["input.recalled"]> = [];
    const connStates: ConnectionState[] = [];

    let bridge: TuiDaemonBridge | undefined;
    try {
      // Connect via resolveServer ({ server, password })!
      bridge = await connectTuiToDaemon({
        server: daemon.url,
        password: daemon.password,
        workspace,
        onAgentEvent: (ev) => agentEvents.push(ev),
        onTurnStarted: (ev) => turnStarts.push(ev),
        onTurnStopping: (ev) => turnStops.push(ev),
        onTurnCompleted: (ev) => turnCompletes.push(ev),
        onInputQueued: (ev) => queuedEvents.push(ev),
        onInputRecalled: (ev) => recalledEvents.push(ev),
        onConnectionState: (s) => connStates.push(s),
      });

      assert.equal(bridge.connectionState, "connected");
      assert.ok(bridge.subscriberId);
      assert.ok(connStates.includes("connected"));

      // 1. Streaming turn
      const streamReply = await bridge.runTurn("hello streaming world");
      assert.equal(streamReply, "reply:hello streaming world");
      const deltas = agentEvents
        .filter(
          (e): e is Extract<AgentEvent, { type: "assistant_delta" }> =>
            e.type === "assistant_delta",
        )
        .map((e) => e.text)
        .join("");
      assert.equal(deltas, "reply:hello streaming world");
      assert.equal(turnStarts.at(-1)?.external, false);
      assert.equal(turnCompletes.at(-1)?.external, false);
      assert.equal(turnCompletes.at(-1)?.outcome, "completed");

      // 2. Queued input + recall + /steer
      holdGate = deferred<void>();
      holdEntered = deferred<void>();
      const startRes = await bridge.submitInput("HOLD:turn-1");
      assert.equal(startRes.queued, false);
      assert.ok(startRes.turnId);
      await holdEntered.promise;
      await waitForCondition(() => bridge!.isTurnActive(), "turn-1 active");

      const q1 = await bridge.queueInput("recall-me-later");
      assert.equal(q1.queued, true);
      await waitForCondition(
        () =>
          queuedEvents.some((e) => e.text === "recall-me-later" && !e.steer),
        "input.queued for recall-me-later",
      );

      const recalled = await bridge.recallQueued();
      assert.equal(recalled, "recall-me-later");
      await waitForCondition(
        () => recalledEvents.some((e) => e.text === "recall-me-later"),
        "input.recalled",
      );
      // Empty queue recall returns undefined cleanly.
      assert.equal(await bridge.recallQueued(), undefined);

      // Queue follow-up + /steer during active turn.
      const q2 = await bridge.queueInput("after-hold");
      assert.equal(q2.queued, true);
      const steerRes = await bridge.executeCommand("/steer mid-turn-steer");
      assert.equal(steerRes.handled, true);
      assert.equal(steerRes.queued, true);
      await waitForCondition(
        () => queuedEvents.some((e) => e.text === "mid-turn-steer" && e.steer),
        "input.queued for steer",
      );

      const completesBeforeRelease = turnCompletes.length;
      holdGate.resolve();
      // Both the held turn (with steer) and the queued follow-up turn complete.
      await waitForCondition(
        () =>
          turnCompletes.length >= completesBeforeRelease + 2 &&
          !bridge!.isTurnActive(),
        "held + queued follow-up turns complete",
      );
      assert.ok(seenPrompts.some((p) => p.includes("mid-turn-steer")));
      assert.ok(seenPrompts.some((p) => p.includes("after-hold")));

      // 3. Local abort / stop
      holdGate = deferred<void>();
      holdEntered = deferred<void>();
      const localTurnPromise = bridge.runTurn("HOLD:local-abort");
      await holdEntered.promise;
      await waitForCondition(
        () => bridge!.isTurnActive(),
        "local-abort active",
      );
      const localStop = await bridge.stopTurn();
      assert.equal(localStop.stopped, true);
      await assert.rejects(() => localTurnPromise, /USER_CANCELLED/);
      assert.equal(turnCompletes.at(-1)?.outcome, "aborted");
      assert.ok(turnStops.length >= 1);

      // 4. External turn started by a second client, stopped via TUI bridge.stop()
      const externalClient = new AtomLiteClient({
        baseUrl: daemon.url,
        password: daemon.password,
      });
      holdGate = deferred<void>();
      holdEntered = deferred<void>();
      const extTurnStartsBefore = turnStarts.length;
      const extStopBefore = turnStops.length;
      const extCompleteBefore = turnCompletes.length;

      const extRes = await externalClient.input(
        bridge.sessionId,
        "HOLD:from-second-client",
      );
      assert.equal(extRes.queued, false);
      assert.ok(extRes.turnId);
      await holdEntered.promise;
      await waitForCondition(
        () =>
          turnStarts.length > extTurnStartsBefore &&
          bridge!.isExternalTurnActive(),
        "external turn detected by TUI bridge",
      );
      assert.equal(turnStarts.at(-1)?.external, true);
      assert.equal(bridge.externalTurnId, extRes.turnId);

      // Escape / stop() stops the external turn too!
      const extStop = await bridge.stop();
      assert.equal(extStop.stopped, true);
      await waitForCondition(
        () =>
          turnCompletes.length > extCompleteBefore && !bridge!.isTurnActive(),
        "external turn completed after stop",
      );
      assert.equal(bridge.isExternalTurnActive(), false);
      assert.equal(turnStops.length, extStopBefore + 1);
      assert.equal(turnStops.at(-1)?.external, true);
      assert.equal(turnCompletes.at(-1)?.external, true);
      assert.equal(turnCompletes.at(-1)?.outcome, "aborted");

      // 5. Built-in /review and /init prompt shortcuts via input
      const beforeReview = turnCompletes.length;
      const reviewRes = await bridge.executeCommand(
        "/review focus on concurrency",
      );
      assert.equal(reviewRes.handled, true);
      assert.equal(reviewRes.startedTurn, true);
      await waitForCondition(
        () => turnCompletes.length > beforeReview && !bridge!.isTurnActive(),
        "/review turn completed",
      );
      assert.ok(
        seenPrompts.some(
          (p) =>
            p.includes("You are reviewing code changes") &&
            p.includes("focus on concurrency"),
        ),
      );

      const beforeInit = turnCompletes.length;
      const initRes = await bridge.executeCommand("/init focus on testing");
      assert.equal(initRes.handled, true);
      assert.equal(initRes.startedTurn, true);
      await waitForCondition(
        () => turnCompletes.length > beforeInit && !bridge!.isTurnActive(),
        "/init turn completed",
      );
      assert.ok(
        seenPrompts.some(
          (p) => p.includes("AGENTS.md") && p.includes("focus on testing"),
        ),
      );
    } finally {
      await bridge?.dispose();
      await daemon.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 2. Approvals (approve / deny / trust-session) & Questions (answer / dismiss)
  // ---------------------------------------------------------------------------

  test("approvals (approve/deny/trust-session) and questions (answer/dismiss) over SSE", async () => {
    const workspace = makeTempDir("atom-tui-apq-ws-");
    const outsideDir = makeTempDir("atom-tui-apq-outside-");
    const sessionsDir = makeTempDir("atom-tui-apq-sess-");

    const provider = new FakeProvider([], {
      stream: true,
      respond: (req) => {
        const toolOut = lastToolResultText(req);
        const prompt = lastUserText(req);
        if (toolOut !== undefined) {
          return { text: `tool-finished:${toolOut}` };
        }
        if (prompt === "run-bash-approve") {
          return {
            toolCalls: [
              {
                id: "call-approve",
                name: "bash",
                arguments: { command: "echo APPROVED_OUTPUT", cwd: outsideDir },
              },
            ],
          };
        }
        if (prompt === "run-bash-deny") {
          return {
            toolCalls: [
              {
                id: "call-deny",
                name: "bash",
                arguments: { command: "echo DENIED_OUTPUT", cwd: outsideDir },
              },
            ],
          };
        }
        if (prompt === "run-bash-trust-1") {
          return {
            toolCalls: [
              {
                id: "call-trust-1",
                name: "bash",
                arguments: { command: "echo TRUST_FIRST", cwd: outsideDir },
              },
            ],
          };
        }
        if (prompt === "run-bash-trust-2") {
          return {
            toolCalls: [
              {
                id: "call-trust-2",
                name: "bash",
                arguments: { command: "echo TRUST_SECOND", cwd: outsideDir },
              },
            ],
          };
        }
        if (prompt === "ask-q-answer") {
          return {
            toolCalls: [
              {
                id: "call-q-answer",
                name: "question",
                arguments: {
                  questions: [
                    {
                      question: "Pick a runtime",
                      header: "Runtime",
                      options: [
                        { label: "Node", description: "Node.js" },
                        { label: "Deno", description: "Deno runtime" },
                      ],
                    },
                  ],
                },
              },
            ],
          };
        }
        if (prompt === "ask-q-dismiss") {
          return {
            toolCalls: [
              {
                id: "call-q-dismiss",
                name: "question",
                arguments: {
                  questions: [
                    {
                      question: "Optional preference?",
                      header: "Pref",
                      options: [{ label: "Yes", description: "Enable" }],
                    },
                  ],
                },
              },
            ],
          };
        }
        return { text: "fallback" };
      },
    });

    const daemon = await startDaemon({
      port: 0,
      password: "test-password",
      workspace,
      sessionsDir,
      providerOverride: provider,
      sessionIdleSweepMs: 0,
    });

    const approvalRequests: PendingApprovalView[] = [];
    const approvalResolutions: Array<DaemonEventPayloads["approval.resolved"]> =
      [];
    const questionRequests: PendingQuestionView[] = [];
    const questionResolutions: Array<DaemonEventPayloads["question.resolved"]> =
      [];

    const nextApprovalDecision: Array<"approve" | "deny" | "trust-session"> = [
      "approve",
      "deny",
      "trust-session",
    ];
    let questionMode: "answer" | "dismiss" = "answer";

    let bridge: TuiDaemonBridge | undefined;
    try {
      const client = new AtomLiteClient({
        baseUrl: daemon.url,
        password: daemon.password,
      });
      bridge = await connectTuiToDaemon({
        client,
        workspace,
        tools: ["bash", "question"],
        onApprovalRequest: async (req) => {
          approvalRequests.push(req);
          const decision = nextApprovalDecision.shift() ?? "deny";
          await bridge!.answerApproval(req.id, decision, req.turnId);
        },
        onApprovalResolved: (ev) => approvalResolutions.push(ev),
        onQuestionRequest: async (req) => {
          questionRequests.push(req);
          if (questionMode === "answer") {
            await bridge!.answerQuestion(req.id, { answers: [["Node"]] });
          } else {
            await bridge!.answerQuestion(req.id, {
              dismiss: true,
              message: "skipped by user",
            });
          }
        },
        onQuestionResolved: (ev) => questionResolutions.push(ev),
      });

      // Approve
      const rApprove = await bridge.runTurn("run-bash-approve");
      assert.match(rApprove, /APPROVED_OUTPUT/);
      assert.equal(approvalRequests.length, 1);
      assert.equal(approvalResolutions.at(-1)?.decision, "approve");

      // Deny
      const rDeny = await bridge.runTurn("run-bash-deny");
      assert.doesNotMatch(rDeny, /DENIED_OUTPUT/);
      assert.equal(approvalRequests.length, 2);
      assert.equal(approvalResolutions.at(-1)?.decision, "deny");

      // Trust-session
      const rTrust1 = await bridge.runTurn("run-bash-trust-1");
      assert.match(rTrust1, /TRUST_FIRST/);
      assert.equal(approvalRequests.length, 3);
      assert.equal(approvalResolutions.at(-1)?.decision, "trust-session");
      assert.equal(bridge.session.approvals.trusted, true);

      // Subsequent outside-workspace command runs WITHOUT prompting again!
      const rTrust2 = await bridge.runTurn("run-bash-trust-2");
      assert.match(rTrust2, /TRUST_SECOND/);
      assert.equal(approvalRequests.length, 3);

      // Question: answer
      questionMode = "answer";
      const rQAnswer = await bridge.runTurn("ask-q-answer");
      assert.match(rQAnswer, /Node/);
      assert.equal(questionRequests.length, 1);
      assert.equal(questionResolutions.at(-1)?.outcome.status, "answered");

      // Question: dismiss
      questionMode = "dismiss";
      const rQDismiss = await bridge.runTurn("ask-q-dismiss");
      assert.match(rQDismiss, /skipped by user|cancelled|dismiss/i);
      assert.equal(questionRequests.length, 2);
      assert.equal(questionResolutions.at(-1)?.outcome.status, "cancelled");
    } finally {
      await bridge?.dispose();
      await daemon.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Extension notify + select/confirm/input/editor UI bridge over SSE
  // ---------------------------------------------------------------------------

  test("extension notify and select/confirm/input/editor UI bridge over SSE", async () => {
    const workspace = makeTempDir("atom-tui-ext-ws-");
    const sessionsDir = makeTempDir("atom-tui-ext-sess-");
    const extDir = makeTempDir("atom-tui-ext-files-");
    const extFile = join(extDir, "ui-probe.mjs");

    writeFileSync(
      extFile,
      `
export default (api) => {
  api.registerCommand({
    name: "ui-probe",
    description: "Exercise notify and all interactive extension UI dialogs",
    async run(args, ctx) {
      ctx.ui.notify("probe started: " + args, "info");
      const picked = await ctx.ui.select("Pick target", ["staging", "prod"]);
      const confirmed = await ctx.ui.confirm("Confirm deploy", "Ship to " + picked + "?");
      const note = await ctx.ui.input("Release note", "v1.0");
      const body = await ctx.ui.editor("Notes", "draft");
      return [picked, String(confirmed), note, body].join("|");
    },
  });
};
`,
      "utf8",
    );

    const provider = new FakeProvider([{ text: "ok" }], { stream: true });
    const daemon = await startDaemon({
      port: 0,
      password: "test-password",
      workspace,
      sessionsDir,
      providerOverride: provider,
      sessionIdleSweepMs: 0,
    });

    const notices: ExtensionNoticeEvent[] = [];
    const uiRequests: PendingExtensionUiView[] = [];
    const uiResolutions: Array<DaemonEventPayloads["extension.ui.resolved"]> =
      [];

    let bridge: TuiDaemonBridge | undefined;
    try {
      const client = new AtomLiteClient({
        baseUrl: daemon.url,
        password: daemon.password,
      });
      bridge = await connectTuiToDaemon({
        client,
        workspace,
        extensions: { paths: [extFile] },
        onExtensionNotice: (notice) => notices.push(notice),
        onExtensionUiRequest: (req) => {
          uiRequests.push(req);
          if (req.kind === "select") return { value: "prod" };
          if (req.kind === "confirm") return { value: true };
          if (req.kind === "input") return { value: "ship-now" };
          if (req.kind === "editor") return { value: "final-notes" };
          return { cancelled: true };
        },
        onExtensionUiResolved: (ev) => uiResolutions.push(ev),
      });

      const catalog = await bridge.listCommands();
      assert.ok(catalog.extensionCommands.some((c) => c.name === "ui-probe"));

      const cmdRes = await bridge.executeCommand("/ui-probe v2");
      assert.equal(cmdRes.handled, true);
      assert.equal(cmdRes.name, "ui-probe");
      assert.equal(cmdRes.output, "prod|true|ship-now|final-notes");

      assert.equal(notices.length, 1);
      assert.equal(notices[0].message, "probe started: v2");
      assert.equal(notices[0].formatted, "[ext] probe started: v2");
      assert.deepEqual(
        uiRequests.map((r) => r.kind),
        ["select", "confirm", "input", "editor"],
      );
      await waitForCondition(
        () => uiResolutions.length === 4,
        "all 4 extension.ui.resolved events",
      );
      assert.equal(uiResolutions.length, 4);
    } finally {
      await bridge?.dispose();
      await daemon.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 4. Model, agent, mode, variant, codemode, bash-only, goal, compact, btw, undo/redo
  // ---------------------------------------------------------------------------

  test("model, agent, mode, variant, codemode, bash-only, goal lifecycle, compact, btw, and undo/redo", async () => {
    const workspace = makeGitWorkspace("atom-tui-ctrl-git-");
    const sessionsDir = makeTempDir("atom-tui-ctrl-sess-");

    let writeCounter = 0;
    const provider = new FakeProvider([], {
      stream: true,
      respond: (req) => {
        const prompt = lastUserText(req);
        const toolOut = lastToolResultText(req);
        if (toolOut !== undefined) {
          return { text: `wrote-ok:${writeCounter}` };
        }
        // Compaction summary call (must include all SUMMARY_HEADINGS)
        if (
          req.messages.some(
            (m) =>
              typeof m.content === "string" &&
              /compact|summar|Use exactly these headings/i.test(m.content),
          ) ||
          /summar/i.test(prompt)
        ) {
          return {
            text: SUMMARY_HEADINGS.map(
              (h) => `${h}\n- preserved key facts`,
            ).join("\n\n"),
          };
        }
        if (prompt.includes("write-target-file")) {
          writeCounter += 1;
          return {
            toolCalls: [
              {
                id: `call-write-${writeCounter}`,
                name: "write",
                arguments: {
                  path: "file.txt",
                  content: `updated content v${writeCounter}\n`,
                },
              },
            ],
          };
        }
        if (prompt.includes("side question")) {
          return { text: "btw-answer:42" };
        }
        return {
          text: `ack:${prompt.slice(0, 40)}`,
          usage: { input: 20, output: 10, total: 30 },
        };
      },
    });

    const daemon = await startDaemon({
      port: 0,
      password: "test-password",
      workspace,
      sessionsDir,
      providerOverride: provider,
      sessionIdleSweepMs: 0,
    });

    let bridge: TuiDaemonBridge | undefined;
    try {
      const client = new AtomLiteClient({
        baseUrl: daemon.url,
        password: daemon.password,
      });
      bridge = await connectTuiToDaemon({
        client,
        workspace,
        model: "gpt-5",
      });

      // Model & providers
      const models = await bridge.listModels();
      assert.ok(models.some((m) => m.provider === "fake"));
      const providers = await bridge.listProviders();
      assert.ok(providers.length > 0);

      const mRes = await bridge.executeCommand("/model fake/gpt-5");
      assert.equal(mRes.handled, true);
      assert.equal(bridge.session.provider, "fake");
      assert.equal(bridge.session.model, "gpt-5");

      // Agent
      const agents = await bridge.listAgents();
      assert.ok(agents.some((a) => a.name === "reviewer"));
      await bridge.executeCommand("/agent reviewer");
      assert.equal(bridge.session.agent, "reviewer");
      assert.equal(bridge.runtime.getPersona()?.name, "reviewer");
      await bridge.executeCommand("/agent off");
      assert.equal(bridge.session.agent, null);
      assert.equal(bridge.runtime.getPersona(), undefined);

      // Mode
      await bridge.executeCommand("/mode plan");
      assert.equal(bridge.session.mode, "plan");
      assert.equal(bridge.runtime.getMode(), "plan");
      await bridge.executeCommand("/mode yolo");
      assert.equal(bridge.session.mode, "yolo");
      assert.equal(bridge.runtime.getMode(), "yolo");

      // Variant (/variants, /effort, /thinking)
      await bridge.executeCommand("/variants high");
      assert.equal(bridge.session.variant, "high");
      assert.equal(bridge.runtime.getVariant(), "high");
      await bridge.executeCommand("/effort low");
      assert.equal(bridge.session.variant, "low");
      await bridge.executeCommand("/thinking medium");
      assert.equal(bridge.session.variant, "medium");

      // CodeMode
      await bridge.executeCommand("/codemode hybrid");
      assert.equal(bridge.session.codeMode, "hybrid");
      assert.equal(bridge.runtime.codeModeSurface(), "hybrid");
      await bridge.executeCommand("/codemode execute");
      assert.equal(bridge.session.codeMode, "execute");
      await bridge.executeCommand("/codemode off");
      assert.equal(bridge.session.codeMode, "direct");

      // Bash-only
      await bridge.executeCommand("/bash-only on");
      assert.equal(bridge.session.bashOnly, true);
      assert.equal(bridge.runtime.getBashOnly(), true);
      await bridge.executeCommand("/bash-only off");
      assert.equal(bridge.session.bashOnly, false);

      // Goal: set / criteria / constraints / status / pause / resume / complete / clear
      const goalSet = await bridge.executeCommand(
        "/goal set Ship the TUI daemon bridge",
      );
      assert.equal(goalSet.handled, true);
      assert.equal(goalSet.startedTurn, true);
      await waitForCondition(
        () => !bridge!.isTurnActive(),
        "goal set turn completes",
      );
      assert.equal(
        bridge.session.goal?.statement,
        "Ship the TUI daemon bridge",
      );

      await bridge.executeCommand(
        "/goal criteria all tests pass; typecheck green",
      );
      assert.deepEqual(bridge.session.goal?.criteria, [
        "all tests pass",
        "typecheck green",
      ]);
      await bridge.executeCommand("/goal constraints keep strict ownership");
      assert.equal(bridge.session.goal?.constraints, "keep strict ownership");

      const statusRes = await bridge.executeCommand("/goal status");
      assert.match(statusRes.output ?? "", /Ship the TUI daemon bridge/);
      assert.match(statusRes.output ?? "", /all tests pass/);
      assert.match(statusRes.output ?? "", /keep strict ownership/);

      await bridge.executeCommand("/goal pause");
      assert.equal(bridge.session.goal?.status, "paused");

      const resumeRes = await bridge.executeCommand("/goal resume");
      assert.equal(resumeRes.startedTurn, true);
      await waitForCondition(
        () => !bridge!.isTurnActive(),
        "goal resume turn completes",
      );
      assert.equal(bridge.session.goal?.status, "active");

      await bridge.executeCommand("/goal complete --force verified");
      assert.equal(bridge.session.goal?.status, "complete");

      await bridge.executeCommand("/goal clear");
      assert.equal(bridge.session.goal, null);

      // BTW (does not mutate conversation history)
      const countBeforeBtw = bridge.session.messages.length;
      const btwRes = await bridge.executeCommand(
        "/btw what is the side question answer?",
      );
      assert.equal(btwRes.handled, true);
      assert.equal(btwRes.output, "btw-answer:42");
      assert.equal(bridge.session.messages.length, countBeforeBtw);

      // Compact (build >15k tokens across turns so splitRecentTail has older history)
      for (let i = 1; i <= 6; i++) {
        await bridge.runTurn(
          `conversation turn ${i}: ${"detailed history context payload ".repeat(600)}`,
        );
      }
      const compactRes = await bridge.executeCommand("/compact keep key facts");
      assert.equal(compactRes.handled, true);
      const compactData = compactRes.data as {
        summary?: string | null;
      };
      assert.ok(compactData.summary && compactData.summary.length > 0);
      assert.match(compactRes.output ?? "", /compacted:/);

      // Undo & Redo (with real file restore and keepFiles option)
      const msgsBeforeWrite = bridge.session.messages.length;
      await bridge.runTurn("write-target-file");
      assert.equal(
        readFileSync(join(workspace, "file.txt"), "utf8"),
        "updated content v1\n",
      );
      assert.ok(bridge.session.messages.length > msgsBeforeWrite);

      const undoRes = await bridge.undo();
      assert.ok(undoRes.record);
      assert.equal(
        readFileSync(join(workspace, "file.txt"), "utf8"),
        "original line\n",
      );
      assert.equal(bridge.session.messages.length, msgsBeforeWrite);

      const redoRes = await bridge.redo();
      assert.ok(redoRes.record);
      assert.equal(
        readFileSync(join(workspace, "file.txt"), "utf8"),
        "updated content v1\n",
      );
      assert.ok(bridge.session.messages.length > msgsBeforeWrite);

      // Undo with keepFiles keeps workspace changes on disk while rewinding history.
      const undoKeep = await bridge.executeCommand("/undo --keep-files");
      assert.equal(undoKeep.handled, true);
      assert.equal(
        readFileSync(join(workspace, "file.txt"), "utf8"),
        "updated content v1\n",
      );
      assert.equal(bridge.session.messages.length, msgsBeforeWrite);
    } finally {
      await bridge?.dispose();
      await daemon.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 5. Sessions list/search/new/switch/rename/delete, /cd, continueLatest, ephemeral, 409 session_locked
  // ---------------------------------------------------------------------------

  test("sessions CRUD, /cd workspace switch, continueLatest, ephemeral, and 409 session_locked propagation", async () => {
    const ws1 = makeTempDir("atom-tui-sess-ws1-");
    const ws2 = makeTempDir("atom-tui-sess-ws2-");
    const sessionsDir = makeTempDir("atom-tui-sess-store-");

    const provider = new FakeProvider([], {
      stream: true,
      respond: (req) => ({ text: `echo:${lastUserText(req)}` }),
    });

    const daemon = await startDaemon({
      port: 0,
      password: "test-password",
      workspace: ws1,
      sessionsDir,
      providerOverride: provider,
      sessionIdleSweepMs: 0,
    });

    const lockFixture = resolve("tests/fixtures/hold-session-lock.mjs");
    let lockChild: ReturnType<typeof spawn> | undefined;
    let bridge: TuiDaemonBridge | undefined;
    let continuedBridge: TuiDaemonBridge | undefined;
    let ephemeralBridge: TuiDaemonBridge | undefined;

    try {
      const client = new AtomLiteClient({
        baseUrl: daemon.url,
        password: daemon.password,
      });
      const switchedHistory: Array<{ from: string; to: string }> = [];

      bridge = await connectTuiToDaemon({
        client,
        workspace: ws1,
        onSessionSwitched: (next, prevId) => {
          switchedHistory.push({ from: prevId, to: next.id });
        },
      });
      const firstId = bridge.sessionId;
      await bridge.runTurn("remember-phoenix-keyword");
      await bridge.executeCommand("/rename Alpha Session");
      assert.equal(bridge.session.title, "Alpha Session");

      // /new creates and switches to a second session
      await bridge.executeCommand("/new");
      const secondId = bridge.sessionId;
      assert.notEqual(secondId, firstId);
      assert.equal(switchedHistory.length, 1);
      assert.deepEqual(switchedHistory[0], { from: firstId, to: secondId });
      await bridge.runTurn("second-session-msg");

      // list & search
      const listed = await bridge.listSessions({ workspace: ws1 });
      assert.ok(listed.some((s) => s.id === firstId));
      assert.ok(listed.some((s) => s.id === secondId));

      const found = await bridge.searchSessions("phoenix-keyword");
      assert.ok(found.some((s) => s.id === firstId));
      assert.ok(!found.some((s) => s.id === secondId));

      // switch back to first session
      await bridge.executeCommand(`/switch ${firstId}`);
      assert.equal(bridge.sessionId, firstId);
      assert.equal(bridge.session.title, "Alpha Session");
      assert.ok(bridge.session.messages.length >= 2);

      // /cd workspace switch
      await bridge.executeCommand(`/cd ${ws2}`);
      assert.equal(bridge.session.workspace, ws2);

      // delete second session
      const delRes = await bridge.executeCommand(`/delete ${secondId}`);
      assert.equal(delRes.handled, true);
      const afterDelete = await bridge.listSessions();
      assert.ok(!afterDelete.some((s) => s.id === secondId));

      // continueLatest resumes the latest persisted session in ws2
      continuedBridge = await connectTuiToDaemon({
        client,
        workspace: ws2,
        continueLatest: true,
      });
      assert.equal(continuedBridge.sessionId, firstId);

      // ephemeral (--no-session) does not persist into listSessions
      ephemeralBridge = await connectTuiToDaemon({
        client,
        workspace: ws1,
        noSession: true,
      });
      const ephId = ephemeralBridge.sessionId;
      await ephemeralBridge.runTurn("ephemeral-hello");
      const persisted = await bridge.listSessions();
      assert.ok(!persisted.some((s) => s.id === ephId));

      // 409 session_locked error propagation with exact SessionLockError message
      const store = new JsonlSessionStore({ rootDir: sessionsDir });
      const lockedSess = store.createSession({
        workspace: ws1,
        provider: "fake",
        id: "locked-tui-s1",
      });
      lockedSess.appendMessage({
        role: "user",
        content: [{ type: "text", text: "locked message" }],
      });
      await lockedSess.flush();
      const lockPath = `${lockedSess.filePath}.lock`;
      lockedSess.releaseLock();

      lockChild = spawn(
        process.execPath,
        [lockFixture, lockPath, "locked-tui-s1"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      await new Promise<void>((resolveReady, rejectReady) => {
        lockChild!.stdout?.once("data", () => resolveReady());
        lockChild!.once("exit", (code) =>
          rejectReady(new Error(`lock fixture exited early with ${code}`)),
        );
      });

      const expectedPid = lockChild.pid!;
      await assert.rejects(
        () => bridge!.switchSession("locked-tui-s1"),
        (err: unknown) => {
          assert.ok(err instanceof SessionLockError);
          assert.ok(err instanceof DaemonSessionLockError);
          assert.equal(err.status, 409);
          assert.equal(err.code, "session_locked");
          assert.equal(err.sessionId, "locked-tui-s1");
          assert.equal(err.holder.pid, expectedPid);
          assert.match(
            err.message,
            new RegExp(
              `^session locked-tui-s1 is already open in PID ${expectedPid} on `,
            ),
          );
          return true;
        },
      );

      // Failed switch leaves the active session completely intact!
      assert.equal(bridge.sessionId, firstId);
      assert.equal(bridge.connectionState, "connected");
    } finally {
      if (lockChild && !lockChild.killed) {
        lockChild.kill("SIGTERM");
        await new Promise((r) => lockChild!.once("exit", r));
      }
      await ephemeralBridge?.dispose();
      await continuedBridge?.dispose();
      await bridge?.dispose();
      await daemon.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 6. Tree view, navigate, label, fork, clone
  // ---------------------------------------------------------------------------

  test("tree view, label, navigate, fork, and clone flows", async () => {
    const workspace = makeTempDir("atom-tui-tree-ws-");
    const sessionsDir = makeTempDir("atom-tui-tree-sess-");

    const provider = new FakeProvider([], {
      stream: true,
      respond: (req) => ({ text: `tree-reply:${lastUserText(req)}` }),
    });

    const daemon = await startDaemon({
      port: 0,
      password: "test-password",
      workspace,
      sessionsDir,
      providerOverride: provider,
      sessionIdleSweepMs: 0,
    });

    let bridge: TuiDaemonBridge | undefined;
    try {
      const client = new AtomLiteClient({
        baseUrl: daemon.url,
        password: daemon.password,
      });
      bridge = await connectTuiToDaemon({ client, workspace });
      const rootSessionId = bridge.sessionId;

      await bridge.runTurn("turn-one");
      await bridge.runTurn("turn-two");

      const tree1 = await bridge.getTree();
      assert.ok(tree1.leafId);
      assert.ok(tree1.entries.length >= 4);
      const userEntries = tree1.entries.filter(
        (e) => e.type === "user_message",
      );
      const assistantEntries = tree1.entries.filter(
        (e) => e.type === "assistant_message",
      );
      assert.equal(userEntries.length, 2);
      assert.equal(assistantEntries.length, 2);

      const u1 = userEntries[0];
      const a1 = assistantEntries[0];
      assert.ok(u1.id && a1.id);

      // Label entry
      await bridge.executeCommand(`/label ${u1.id} milestone-1`);
      assert.equal(bridge.session.getLabel(u1.id), "milestone-1");

      // Navigate back to a1 without summary
      await bridge.executeCommand(`/tree ${a1.id} --no-summary`);
      assert.equal(bridge.session.getLeafId(), a1.id);
      assert.equal(bridge.session.messages.length, 2);

      // Create a second branch under a1
      await bridge.runTurn("turn-branch-b");
      const tree2 = await bridge.getTree();
      // a1 now has two diverging branches (turn-one's turn_completed -> turn-two
      // and branch-b's turn_started -> turn-branch-b).
      assert.ok(bridge.session.getChildren(a1.id).length >= 2);
      const allUsers = tree2.entries.filter((e) => e.type === "user_message");
      assert.equal(allUsers.length, 3);

      const branchUser = allUsers.find((e) =>
        JSON.stringify(e.message ?? "").includes("turn-branch-b"),
      );
      assert.ok(branchUser?.id);

      // Fork before branchUser -> switches to new session containing turn-one
      const forkedState = await bridge.forkSession(branchUser.id);
      assert.notEqual(forkedState.id, rootSessionId);
      assert.equal(bridge.sessionId, forkedState.id);
      assert.equal(bridge.session.messages.length, 2);

      // Clone current session -> switches to cloned session with identical history
      const cloneCmd = await bridge.executeCommand("/clone");
      assert.equal(cloneCmd.handled, true);
      assert.notEqual(bridge.sessionId, forkedState.id);
      assert.notEqual(bridge.sessionId, rootSessionId);
      assert.equal(bridge.session.messages.length, 2);
    } finally {
      await bridge?.dispose();
      await daemon.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 7. Tools, LSP, subagents, MCP, skills, /diff, /export, /usage, /telemetry, /doctor, /reload, /trust
  // ---------------------------------------------------------------------------

  test("tools toggle, LSP toggle, subagents list/transcript/stop, MCP, skills, /diff, /export, /usage, /telemetry, /doctor, /reload, /trust", async () => {
    const workspace = makeGitWorkspace("atom-tui-ops-git-");
    const sessionsDir = makeTempDir("atom-tui-ops-sess-");

    // Create a git diff (modified tracked file + untracked file).
    writeFileSync(
      join(workspace, "file.txt"),
      "original line\nadded line\n",
      "utf8",
    );
    writeFileSync(
      join(workspace, "new-file.txt"),
      "untracked content\n",
      "utf8",
    );

    // Create a project skill under .agents/skills/demo-skill/SKILL.md.
    const skillDir = join(workspace, ".agents", "skills", "demo-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: A demo test skill\n---\nAlways greet cheerfully.\n",
      "utf8",
    );

    const subagentStarted = deferred<void>();
    const subagentHold = deferred<void>();

    // Local stub OpenAI-compatible endpoint so real subagent child runtimes
    // created via `createProvider(config, "fake", ...)` stay running until
    // explicitly stopped via `/subagents stop`.
    const subagentStub: Server = createServer((req, res) => {
      subagentStarted.resolve();
      req.resume();
      const finish = () => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "chatcmpl-sub",
              object: "chat.completion",
              created: 0,
              model: "fake-sub",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "subagent-done" },
                  finish_reason: "stop",
                },
              ],
            }),
          );
        }
      };
      req.on("close", () => {
        if (!res.writableEnded) res.end();
      });
      void subagentHold.promise.then(finish);
    });
    await new Promise<void>((r) => subagentStub.listen(0, "127.0.0.1", r));
    const stubPort = (subagentStub.address() as AddressInfo).port;

    const userCfgDir = join(process.env.XDG_CONFIG_HOME!, "atom-lite");
    const userCfgPath = join(userCfgDir, "config.json");
    mkdirSync(userCfgDir, { recursive: true });
    writeFileSync(
      userCfgPath,
      JSON.stringify(
        {
          defaultProvider: "fake",
          providers: {
            fake: {
              type: "openai-compatible",
              baseUrl: `http://127.0.0.1:${stubPort}/v1`,
              model: "fake-sub",
              apiKey: "test-key",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const provider = new ScriptedStreamProvider(async (req) => {
      const prompt = lastUserText(req);
      const toolOut = lastToolResultText(req);
      if (toolOut !== undefined) {
        return {
          text: `started-subagent:${toolOut}`,
          usage: { input: 50, output: 20, total: 70 },
        };
      }
      if (prompt.includes("launch-subagent")) {
        return {
          toolCalls: [
            {
              id: "call-sub-1",
              name: "task",
              arguments: {
                action: "start",
                kind: "subagent",
                agent: "explore",
                title: "slow-explorer",
                params: { prompt: "HOLD_SUBAGENT: inspect workspace" },
              },
            },
          ],
          usage: { input: 60, output: 30, total: 90 },
        };
      }
      return {
        text: "ops-ok",
        usage: { input: 40, output: 15, total: 55 },
      };
    });

    const daemon = await startDaemon({
      port: 0,
      password: "test-password",
      workspace,
      sessionsDir,
      providerOverride: provider,
      sessionIdleSweepMs: 0,
    });

    let bridge: TuiDaemonBridge | undefined;
    try {
      const client = new AtomLiteClient({
        baseUrl: daemon.url,
        password: daemon.password,
      });
      const subagentUpdates: number[] = [];
      const turnStarts: Array<DaemonEventPayloads["turn.started"]> = [];

      bridge = await connectTuiToDaemon({
        client,
        workspace,
        tools: ["read", "write", "edit", "bash", "grep", "glob", "task"],
        onSubagents: (views) => subagentUpdates.push(views.length),
        onTurnStarted: (ev) => turnStarts.push(ev),
      });

      // Tools toggle & reset
      const initialTools = await bridge.toolsStatus();
      assert.ok(initialTools.entries.some((e) => e.name === "grep"));
      await bridge.executeCommand("/tools off grep");
      assert.equal(
        (await bridge.toolsStatus()).entries.find((e) => e.name === "grep")
          ?.state,
        "off",
      );
      await bridge.executeCommand("/tools on grep");
      assert.equal(
        (await bridge.toolsStatus()).entries.find((e) => e.name === "grep")
          ?.state,
        "on",
      );
      await bridge.executeCommand("/tools toggle grep");
      assert.equal(
        (await bridge.toolsStatus()).entries.find((e) => e.name === "grep")
          ?.state,
        "off",
      );
      await bridge.executeCommand("/tools reset");
      assert.equal(
        (await bridge.toolsStatus()).entries.find((e) => e.name === "grep")
          ?.state,
        "on",
      );

      // LSP toggle
      const lspBefore = await bridge.lspStatus();
      const lspToggleCmd = await bridge.executeCommand(
        lspBefore ? "/lsp off" : "/lsp on",
      );
      assert.equal(lspToggleCmd.handled, true);
      assert.equal(await bridge.lspStatus(), !lspBefore);
      await bridge.setLspEnabled(lspBefore);
      assert.equal(await bridge.lspStatus(), lspBefore);

      // MCP status
      const mcpRes = await bridge.executeCommand("/mcp status");
      assert.equal(mcpRes.handled, true);
      assert.match(mcpRes.output ?? "", /MCP servers:/);
      assert.deepEqual(await bridge.listMcp(), []);

      // Skills list & load
      const skillsRes = await bridge.executeCommand("/skills");
      assert.match(skillsRes.output ?? "", /demo-skill/);
      await bridge.executeCommand("/skill demo-skill");
      assert.ok(
        bridge.session.events.some(
          (e) => e.type === "skill_loaded" && e.name === "demo-skill",
        ),
      );

      // Subagents start -> list -> transcript -> stop (without duplicate continuation turns)
      const turnsBeforeSub = turnStarts.length;
      const subLaunchReply = await bridge.runTurn("launch-subagent");
      assert.match(subLaunchReply, /started-subagent/);
      await subagentStarted.promise;

      await waitForCondition(
        () => subagentUpdates.length >= 1,
        "subagents SSE event",
      );
      const subViews = await bridge.listSubagents();
      assert.ok(subViews.length >= 1);
      const runningSub = subViews.find((v) => v.status === "running");
      assert.ok(runningSub, "expected a running subagent");

      const transcript = await bridge.subagentTranscript(runningSub.id);
      assert.equal(transcript.taskId, runningSub.id);

      await bridge.executeCommand(`/subagents stop ${runningSub.id}`);
      await waitForCondition(
        () =>
          bridge!
            .getCachedSubagents()
            ?.some(
              (v) => v.id === runningSub.id && v.status === "cancelled",
            ) === true,
        "subagent cancelled",
      );
      await bridge.stopSubagents();
      // Only the launch turn ran; cancelled subagent spawned NO continuation turn.
      assert.equal(turnStarts.length, turnsBeforeSub + 1);

      // /diff & /diff --stat (includes untracked demo-skill SKILL.md, modified file.txt, untracked new-file.txt)
      const diffStat = await bridge.executeCommand("/diff --stat");
      assert.match(diffStat.output ?? "", /3 files changed/);
      assert.match(diffStat.output ?? "", /file\.txt/);
      assert.match(diffStat.output ?? "", /new-file\.txt/);

      const diffFull = await bridge.executeCommand("/diff file.txt");
      assert.match(diffFull.output ?? "", /\+added line/);

      // /export (in-memory + file write + overwrite protection + --force)
      const expMd = await bridge.exportSession({ format: "md" });
      assert.ok(expMd.filename.endsWith(".md"));
      assert.ok(expMd.content.includes("launch-subagent"));

      const exportOut = join(makeTempDir("atom-tui-exp-"), "transcript.json");
      const expFileRes = await bridge.executeCommand(
        `/export ${exportOut} --format json`,
      );
      assert.equal(expFileRes.handled, true);
      assert.ok(existsSync(exportOut));
      const parsedExport = JSON.parse(readFileSync(exportOut, "utf8")) as {
        version: number;
        session: { id: string };
      };
      assert.equal(parsedExport.version, 1);
      assert.equal(parsedExport.session.id, bridge.sessionId);

      // Overwriting without --force fails; with --force succeeds.
      await assert.rejects(
        () => bridge!.executeCommand(`/export ${exportOut} --format json`),
        /already exists/,
      );
      await bridge.executeCommand(`/export ${exportOut} --format json --force`);

      // /usage
      const usageRes = await bridge.executeCommand("/usage");
      assert.equal(usageRes.handled, true);
      const breakdown = await bridge.usage();
      assert.ok(breakdown.length >= 1);
      assert.ok(breakdown[0].tokens > 0);

      // /telemetry
      const telRes = await bridge.executeCommand("/telemetry status");
      assert.equal(telRes.handled, true);
      assert.ok((telRes.output ?? "").length > 0);

      // /doctor
      const docRes = await bridge.executeCommand("/doctor");
      assert.equal(docRes.handled, true);
      assert.match(docRes.output ?? "", /Doctor:/);
      assert.match(docRes.output ?? "", /provider generate: ok/);

      // /trust & /reload
      await bridge.executeCommand("/trust allow");
      assert.equal(bridge.session.trusted, true);
      await bridge.executeCommand("/trust deny");
      assert.equal(bridge.session.trusted, false);
      await bridge.executeCommand("/trust reset");
      assert.equal(bridge.session.trusted, false);

      const reloadRes = await bridge.executeCommand("/reload");
      assert.equal(reloadRes.handled, true);
      assert.equal(reloadRes.output, "extensions reloaded");
    } finally {
      subagentHold.resolve();
      await bridge?.dispose();
      await daemon.close();
      subagentStub.closeAllConnections?.();
      await new Promise<void>((r) => subagentStub.close(() => r()));
      rmSync(userCfgPath, { force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // 8. SSE reconnect resync restoring state and pending approvals
  // ---------------------------------------------------------------------------

  test("SSE disconnect/reconnect resyncs session state and re-dispatches pending approvals", async () => {
    const workspace = makeTempDir("atom-tui-reconn-ws-");
    const outsideDir = makeTempDir("atom-tui-reconn-outside-");
    const sessionsDir = makeTempDir("atom-tui-reconn-sess-");

    const provider = new FakeProvider([], {
      stream: true,
      respond: (req) => {
        const toolOut = lastToolResultText(req);
        if (toolOut !== undefined) {
          return { text: `after-reconnect:${toolOut}` };
        }
        return {
          toolCalls: [
            {
              id: "call-reconn-approval",
              name: "bash",
              arguments: {
                command: "echo RECONNECT_APPROVED",
                cwd: outsideDir,
              },
            },
          ],
        };
      },
    });

    const daemon = await startDaemon({
      port: 0,
      password: "test-password",
      workspace,
      sessionsDir,
      providerOverride: provider,
      approvalGraceMs: 15_000,
      sessionIdleSweepMs: 0,
    });

    // Wrap fetch so we can deterministically drop the first SSE stream with a
    // network error while leaving all HTTP requests and the reconnected SSE
    // stream untouched against the live daemon!
    let dropFirstSse: (() => void) | undefined;
    const allowReconnect = deferred<void>();
    let sseAttempts = 0;
    const wrappedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/event")) {
        sseAttempts += 1;
        if (sseAttempts === 2) {
          await allowReconnect.promise;
        }
      }
      const res = await globalThis.fetch(input, init);
      if (url.includes("/api/event") && res.body && sseAttempts === 1) {
        const upstream = res.body.getReader();
        const readable = new ReadableStream<Uint8Array>({
          start(controller) {
            let stopped = false;
            dropFirstSse = () => {
              if (stopped) return;
              stopped = true;
              void upstream.cancel().catch(() => {});
              controller.error(new Error("simulated sse disconnect"));
            };
            const pump = async () => {
              try {
                while (!stopped) {
                  const { value, done } = await upstream.read();
                  if (stopped) break;
                  if (done) {
                    controller.close();
                    break;
                  }
                  if (value) controller.enqueue(value);
                }
              } catch (err) {
                if (!stopped) controller.error(err);
              }
            };
            void pump();
          },
          cancel() {
            void upstream.cancel().catch(() => {});
          },
        });
        return new Response(readable, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        });
      }
      return res;
    };

    const connHistory: Array<{ state: ConnectionState; error?: string }> = [];
    const seenApprovals: PendingApprovalView[] = [];
    const resyncs: ResyncPayload[] = [];
    const firstApprovalArrived = deferred<PendingApprovalView>();
    const resyncedApprovalArrived = deferred<PendingApprovalView>();

    let bridge: TuiDaemonBridge | undefined;
    try {
      const client = new AtomLiteClient({
        baseUrl: daemon.url,
        password: daemon.password,
        fetch: wrappedFetch,
      });
      bridge = await connectTuiToDaemon({
        client,
        workspace,
        reconnectDelayMs: 40,
        onConnectionState: (state, err) => {
          connHistory.push({ state, ...(err ? { error: err.message } : {}) });
        },
        onApprovalRequest: (req) => {
          seenApprovals.push(req);
          if (seenApprovals.length === 1) {
            // Deliberately hold the first approval so it stays pending across disconnect.
            firstApprovalArrived.resolve(req);
          } else {
            resyncedApprovalArrived.resolve(req);
          }
        },
        onResync: (payload) => {
          resyncs.push(payload);
        },
      });

      const turnPromise = bridge.runTurn("trigger-pending-approval");
      const firstReq = await firstApprovalArrived.promise;
      assert.equal(bridge.session.pending.approvals.length, 1);

      // Simulate an out-of-band state update while dropping SSE!
      const secondClient = new AtomLiteClient({
        baseUrl: daemon.url,
        password: daemon.password,
      });
      assert.ok(dropFirstSse, "first SSE stream dropper installed");
      dropFirstSse!();

      await waitForCondition(
        () => connHistory.some((h) => h.state === "disconnected"),
        "disconnected state notification",
      );
      await secondClient.renameSession(
        bridge.sessionId,
        "Renamed While Disconnected",
      );
      allowReconnect.resolve();

      // Wait for automatic reconnect + resync + re-dispatched pending approval!
      const redispatched = await resyncedApprovalArrived.promise;
      await waitForCondition(
        () => resyncs.length >= 1,
        "onResync fired after reconnect",
      );

      assert.equal(redispatched.id, firstReq.id);
      assert.equal(bridge.connectionState, "reconnected");
      assert.ok(connHistory.some((h) => h.state === "reconnected"));
      assert.equal(bridge.session.title, "Renamed While Disconnected");
      assert.equal(resyncs[0].session.title, "Renamed While Disconnected");
      assert.ok(resyncs[0].pending.approvals.some((a) => a.id === firstReq.id));

      // Answer the re-dispatched approval and confirm the turn completes!
      await bridge.answerApproval(
        redispatched.id,
        "approve",
        redispatched.turnId,
      );
      const finalReply = await turnPromise;
      assert.match(finalReply, /RECONNECT_APPROVED/);
      assert.equal(bridge.session.pending.approvals.length, 0);
    } finally {
      allowReconnect.resolve();
      await bridge?.dispose();
      await daemon.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 9. Initial session options (sessionId, mode, agent, noTools, appendSystemPrompt,
  //    timeBudgetSec) and single background-task continuation (no duplicate turns)
  // ---------------------------------------------------------------------------

  test("honors initial session options and avoids duplicate background-task continuation turns", async () => {
    const workspace = makeTempDir("atom-tui-opts-ws-");
    const sessionsDir = makeTempDir("atom-tui-opts-sess-");

    const seenRequests: ModelRequest[] = [];
    let continuationCalls = 0;

    const provider = new FakeProvider([], {
      stream: true,
      respond: (req) => {
        seenRequests.push(req);
        const prompt = lastUserText(req);
        const toolOut = lastToolResultText(req);
        if (toolOut !== undefined) {
          return { text: "bg-launched" };
        }
        if (prompt === "start-bg-shell") {
          return {
            toolCalls: [
              {
                id: "call-bg-shell",
                name: "bash",
                arguments: {
                  command: "sleep 0.15 && echo BG_DONE",
                  background: true,
                },
              },
            ],
          };
        }
        if (
          req.messages.some(
            (m) =>
              m.role === "user" &&
              JSON.stringify(m.content).includes(
                "Continue with the background task result.",
              ),
          )
        ) {
          continuationCalls += 1;
          return { text: `bg-continued:${continuationCalls}` };
        }
        return { text: `opts-reply:${prompt}` };
      },
    });

    const daemon = await startDaemon({
      port: 0,
      password: "test-password",
      workspace,
      sessionsDir,
      providerOverride: provider,
      sessionIdleSweepMs: 0,
    });

    let optsBridge: TuiDaemonBridge | undefined;
    let reopenedBridge: TuiDaemonBridge | undefined;
    let bgBridge: TuiDaemonBridge | undefined;
    try {
      const client = new AtomLiteClient({
        baseUrl: daemon.url,
        password: daemon.password,
      });

      // Verify initial session options: explicit sessionId, mode, agent, noTools,
      // appendSystemPrompt, timeBudgetSec.
      optsBridge = await connectTuiToDaemon({
        client,
        workspace,
        sessionId: "custom-opts-session",
        mode: "plan",
        agent: "reviewer",
        noTools: true,
        appendSystemPrompt: "BRIDGE_SYSTEM_MARKER_99",
        timeBudgetSec: 120,
      });
      assert.equal(optsBridge.sessionId, "custom-opts-session");
      assert.equal(optsBridge.session.mode, "plan");
      assert.equal(optsBridge.session.agent, "reviewer");
      const toolsSnap = await optsBridge.toolsStatus();
      assert.equal(toolsSnap.noTools, true);

      await optsBridge.runTurn("check-system-prompt");
      const firstSys = seenRequests[0]?.messages.find(
        (m) => m.role === "system",
      );
      assert.ok(
        firstSys &&
          JSON.stringify(firstSys.content).includes("BRIDGE_SYSTEM_MARKER_99"),
      );

      // Reopen same sessionId with a second bridge and confirm history restored.
      reopenedBridge = await connectTuiToDaemon({
        client,
        workspace,
        sessionId: "custom-opts-session",
      });
      assert.equal(reopenedBridge.sessionId, "custom-opts-session");
      assert.ok(reopenedBridge.session.messages.length >= 2);

      // Verify background_task_complete triggers ONLY the daemon's single
      // continuation turn (observed as an external turn), never a duplicate.
      const turnStarts: Array<
        DaemonEventPayloads["turn.started"] & { external: boolean }
      > = [];
      const turnCompletes: Array<
        TurnCompletedEventData & { external: boolean }
      > = [];
      bgBridge = await connectTuiToDaemon({
        client,
        workspace,
        onTurnStarted: (ev) => turnStarts.push(ev),
        onTurnCompleted: (ev) => turnCompletes.push(ev),
      });

      const launchReply = await bgBridge.runTurn("start-bg-shell");
      assert.equal(launchReply, "bg-launched");

      // Wait for daemon's single background-task continuation turn to complete.
      await waitForCondition(
        () => turnCompletes.length >= 2 && !bgBridge!.isTurnActive(),
        "daemon background-task continuation turn completes",
      );
      // Give a brief settle window to confirm no duplicate turn fires.
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(continuationCalls, 1);
      assert.equal(turnStarts.length, 2);
      assert.equal(turnStarts[0].external, false);
      assert.equal(turnStarts[1].external, true);
      assert.equal(
        turnStarts[1].input,
        "Continue with the background task result.",
      );
      assert.equal(turnCompletes.length, 2);
      assert.equal(turnCompletes[1].external, true);
    } finally {
      await bgBridge?.dispose();
      await reopenedBridge?.dispose();
      await optsBridge?.dispose();
      await daemon.close();
    }
  });
});
