// Reason: spec "Client pipeline wiring" and ticket 04 acceptance — the loop
// must report turn_end once with outcome/counts, report every tool run with the
// right via at BOTH dispatch sites (direct batch and Code Mode inner), mark an
// aborted turn aborted without an error event, classify a failed turn, and the
// subagent emitter must only forward tool runs as via=subagent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { TelemetryEmitter } from "../../dist/telemetry/client.js";
import {
  printTelemetryNoticeOnce,
  subagentTelemetryEmitter,
} from "../../dist/telemetry/client.js";
import { TelemetryIdentityStore } from "../../dist/telemetry/identity.js";
import type { Tool, ToolContext } from "../../dist/tools/types.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface Recorded {
  method: string;
  info?: unknown;
}

function recorder() {
  const calls: Recorded[] = [];
  const emitter: TelemetryEmitter = {
    sessionStart: (info) => calls.push({ method: "sessionStart", info }),
    sessionEnd: (info) => calls.push({ method: "sessionEnd", info }),
    turnEnd: (info) => calls.push({ method: "turnEnd", info }),
    toolRun: (info) => calls.push({ method: "toolRun", info }),
    commandRun: (info) => calls.push({ method: "commandRun", info }),
    error: (info) => calls.push({ method: "error", info }),
    maybeHeartbeat: () => calls.push({ method: "maybeHeartbeat" }),
    flush: async () => {},
    shutdown: async () => {},
    erase: async () => false,
  };
  return { calls, emitter };
}

function okTool(name: string): Tool {
  return {
    definition: {
      name,
      description: name,
      parameters: { type: "object", properties: {} },
    },
    execute: async (call) => ({
      toolCallId: call.id,
      name,
      content: "ok",
    }),
  };
}

function runtime(provider: FakeProvider, emitter: TelemetryEmitter) {
  return new AgentRuntime({
    provider,
    workspace: process.cwd(),
    tools: [okTool("read")],
    telemetry: emitter,
    retry: { maxRetries: 0 },
  });
}

const ctx = (): ToolContext => ({
  workspace: process.cwd(),
  signal: new AbortController().signal,
});

test("a completed turn reports one tool_run (direct) and one turn_end with counts", async () => {
  const { calls, emitter } = recorder();
  const provider = new FakeProvider([
    { toolCalls: [{ id: "c1", name: "read", arguments: {} }] },
    { text: "done" },
  ]);
  const rt = runtime(provider, emitter);
  await rt.runAgentTurn(
    "go",
    new InMemorySession("s1", process.cwd()),
    new AbortController().signal,
  );

  const toolRuns = calls.filter((c) => c.method === "toolRun");
  assert.equal(toolRuns.length, 1);
  assert.equal((toolRuns[0].info as { tool: string }).tool, "read");
  assert.equal((toolRuns[0].info as { outcome: string }).outcome, "ok");
  assert.equal((toolRuns[0].info as { via: string }).via, "direct");

  const turnEnds = calls.filter((c) => c.method === "turnEnd");
  assert.equal(turnEnds.length, 1);
  const turn = turnEnds[0].info as {
    outcome: string;
    toolCallCount: number;
    errorClass?: string;
  };
  assert.equal(turn.outcome, "completed");
  assert.equal(turn.toolCallCount, 1);
  assert.equal(turn.errorClass, undefined);
  assert.equal(calls.filter((c) => c.method === "error").length, 0);
});

test("a Code Mode inner tool reports via=codemode", async () => {
  const { calls, emitter } = recorder();
  const rt = runtime(new FakeProvider([{ text: "x" }]), emitter);
  const result = await rt.runToolForCodeMode(
    "read",
    {},
    { key: "inner-1" },
    ctx(),
  );
  assert.equal(result, "ok");
  const toolRuns = calls.filter((c) => c.method === "toolRun");
  assert.equal(toolRuns.length, 1);
  assert.equal((toolRuns[0].info as { via: string }).via, "codemode");
});

test("an aborted turn reports aborted and emits no error event", async () => {
  const { calls, emitter } = recorder();
  const controller = new AbortController();
  controller.abort();
  const rt = runtime(new FakeProvider([{ text: "partial" }]), emitter);
  // The existing loop contract surfaces an abort as a rejection; telemetry
  // must classify it as aborted, not as an error.
  await assert.rejects(
    () =>
      rt.runAgentTurn(
        "go",
        new InMemorySession("s1", process.cwd()),
        controller.signal,
      ),
    /USER_CANCELLED/,
  );
  const turn = calls.find((c) => c.method === "turnEnd")?.info as {
    outcome: string;
  };
  assert.equal(turn.outcome, "aborted");
  assert.equal(calls.filter((c) => c.method === "error").length, 0);
});

test("a failed turn reports error with a classified error event", async () => {
  const { calls, emitter } = recorder();
  const provider = new FakeProvider([], { strict: true });
  const rt = runtime(provider, emitter);
  await assert.rejects(() =>
    rt.runAgentTurn(
      "go",
      new InMemorySession("s1", process.cwd()),
      new AbortController().signal,
    ),
  );
  const turn = calls.find((c) => c.method === "turnEnd")?.info as {
    outcome: string;
    errorClass?: string;
  };
  assert.equal(turn.outcome, "error");
  assert.equal(typeof turn.errorClass, "string");
  const error = calls.find((c) => c.method === "error")?.info as {
    errorClass: string;
    source: string;
  };
  assert.equal(error.source, "turn");
});

test("subagent emitter forwards tool runs only, with via=subagent", () => {
  const { calls, emitter } = recorder();
  const child = subagentTelemetryEmitter(emitter);
  child.sessionStart();
  child.turnEnd({ outcome: "completed" });
  child.commandRun({ command: "help" });
  child.error({ errorClass: "network", source: "provider" });
  child.toolRun({ tool: "read", outcome: "ok", via: "direct" });
  assert.deepEqual(
    calls.map((c) => c.method),
    ["toolRun"],
  );
  assert.equal((calls[0].info as { via: string }).via, "subagent");
});

test("the first-run notice prints once per install", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-telemetry-notice-"));
  const identity = new TelemetryIdentityStore(dir);
  const printed: string[] = [];
  printTelemetryNoticeOnce(identity, (text) => printed.push(text));
  printTelemetryNoticeOnce(identity, (text) => printed.push(text));
  assert.equal(printed.length, 1);
  assert.match(printed[0], /telemetry is on/);
});
