// Contract: a final answer right after a failed tool result is not accepted
// silently. The stop gate feeds the failure back, bounded, and never twice for
// the same evidence; a clean batch restores the budget.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { bashTool } from "../../dist/tools/index.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { ModelRequest } from "../../dist/types.js";

class EventedSession {
  messages: any[] = [];
  events: any[] = [];
  appendMessage(message: any): void {
    this.messages.push(message);
  }
  appendEvent(partial: any): any {
    const ev = { timestamp: new Date().toISOString(), ...partial };
    this.events.push(ev);
    return ev;
  }
}

class RecordingProvider implements ProviderAdapter {
  readonly id = "recording";
  requests: ModelRequest[] = [];
  private index = 0;
  private responses: any[];
  constructor(responses: any[]) {
    this.responses = responses;
  }
  async generate(request: ModelRequest): Promise<any> {
    this.requests.push(request);
    const response = this.responses[this.index++] ?? { text: "final" };
    const toolCalls = response.toolCalls ?? [];
    return {
      message: {
        role: "assistant",
        content: response.text
          ? [{ type: "text", text: response.text }]
          : undefined,
        toolCalls: toolCalls.length ? toolCalls : undefined,
      },
      toolCalls,
      finishReason: toolCalls.length ? "tool_calls" : "stop",
    };
  }
}

function setup(responses: any[]) {
  const dir = mkdtempSync(join(tmpdir(), "stop-gate-"));
  const session = new EventedSession();
  const provider = new RecordingProvider(responses);
  const events: any[] = [];
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [bashTool],
    onEvent: (event) => events.push(event),
  });
  return { session, provider, runtime, events };
}

const run = (runtime: AgentRuntime, session: EventedSession) =>
  runtime.runAgentTurn("work", session as any, new AbortController().signal);

const failingBash = {
  toolCalls: [{ id: "b1", name: "bash", arguments: { command: "exit 3" } }],
};

test("a stop after a failed tool call is nudged once with the evidence", async () => {
  const { session, provider, runtime, events } = setup([
    failingBash,
    { text: "all done" },
    { text: "fixed and verified" },
  ]);
  const result = await run(runtime, session);
  assert.equal(result, "fixed and verified");
  assert.equal(provider.requests.length, 3);
  const nudge = session.messages.find(
    (m) =>
      m.role === "user" &&
      typeof m.content?.[0]?.text === "string" &&
      m.content[0].text.startsWith("Your last bash call failed"),
  );
  assert.ok(nudge, "no stop-gate nudge was appended");
  assert.match(nudge.content[0].text, /exit_code: 3/);
  assert.ok(events.some((e) => e.type === "stop_gate_nudge"));
});

test("a successful turn gets no stop-gate nudge", async () => {
  const { session, provider, runtime, events } = setup([
    { toolCalls: [{ id: "b1", name: "bash", arguments: { command: "true" } }] },
    { text: "all done" },
  ]);
  const result = await run(runtime, session);
  assert.equal(result, "all done");
  assert.equal(provider.requests.length, 2);
  assert.ok(!events.some((e) => e.type === "stop_gate_nudge"));
});

test("the gate is bounded: the same failure is never fed back twice", async () => {
  const { session, provider, runtime, events } = setup([
    failingBash,
    { text: "attempt one" },
    { text: "attempt two" },
    { text: "attempt three" },
  ]);
  await run(runtime, session);
  const nudges = events.filter((e) => e.type === "stop_gate_nudge");
  assert.equal(nudges.length, 1);
  assert.ok(provider.requests.length >= 3);
});

test("a successful check that reports failures is nudged too", async () => {
  const { session, provider, runtime, events } = setup([
    {
      toolCalls: [
        {
          id: "b1",
          name: "bash",
          arguments: { command: "printf 'pass=31 fail=1\\n'" },
        },
      ],
    },
    { text: "done" },
    { text: "fixed" },
  ]);
  const result = await run(runtime, session);
  assert.equal(result, "fixed");
  assert.equal(provider.requests.length, 3);
  const nudges = events.filter((e) => e.type === "stop_gate_nudge");
  assert.equal(nudges.length, 1);
  assert.match(nudges[0].evidence, /pass=31 fail=1/);
});

test("ordinary output with the word fail is not nudged", async () => {
  const { session, provider, runtime, events } = setup([
    {
      toolCalls: [
        {
          id: "b1",
          name: "bash",
          arguments: {
            command: "printf 'grep FAIL demo.txt\\nthe request may fail\\n'",
          },
        },
      ],
    },
    { text: "done" },
  ]);
  const result = await run(runtime, session);
  assert.equal(result, "done");
  assert.equal(provider.requests.length, 2);
  assert.ok(!events.some((e) => e.type === "stop_gate_nudge"));
});

test("a policy refusal is not nudged", async () => {
  const { session, provider, runtime, events } = setup([
    {
      toolCalls: [
        {
          id: "b1",
          name: "bash",
          arguments: {
            command: 'printf "PERSONA_PERMISSION_DENIED: bash matched *\\n"',
          },
        },
      ],
    },
    { text: "understood" },
  ]);
  const result = await run(runtime, session);
  assert.equal(result, "understood");
  assert.equal(provider.requests.length, 2);
  assert.ok(!events.some((e) => e.type === "stop_gate_nudge"));
});

test("a clean batch restores the nudge budget", async () => {
  const { session, runtime, events } = setup([
    failingBash,
    { text: "done" },
    { toolCalls: [{ id: "b2", name: "bash", arguments: { command: "true" } }] },
    {
      toolCalls: [{ id: "b3", name: "bash", arguments: { command: "exit 4" } }],
    },
    { text: "done again" },
    { text: "fixed" },
  ]);
  await run(runtime, session);
  const nudges = events.filter((e) => e.type === "stop_gate_nudge");
  assert.equal(nudges.length, 2);
  assert.match(nudges[0].evidence, /exit_code: 3/);
  assert.match(nudges[1].evidence, /exit_code: 4/);
});

test("repeated tool failures earlier in a turn still trigger the stop gate", async () => {
  const { session, provider, runtime, events } = setup([
    failingBash,
    { toolCalls: [{ id: "b2", name: "bash", arguments: { command: "true" } }] },
    {
      toolCalls: [{ id: "b3", name: "bash", arguments: { command: "exit 4" } }],
    },
    { toolCalls: [{ id: "b4", name: "bash", arguments: { command: "true" } }] },
    {
      toolCalls: [{ id: "b5", name: "bash", arguments: { command: "exit 5" } }],
    },
    { toolCalls: [{ id: "b6", name: "bash", arguments: { command: "true" } }] },
    { text: "all done" },
    { text: "fixed and verified" },
  ]);
  const result = await run(runtime, session);
  assert.equal(result, "fixed and verified");
  const nudges = events.filter((e) => e.type === "stop_gate_nudge");
  assert.equal(nudges.length, 1);
  assert.match(nudges[0].evidence, /3/);
  assert.match(nudges[0].evidence, /exit_code: 5/);
  assert.ok(provider.requests.length >= 8);
});
