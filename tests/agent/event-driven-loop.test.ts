import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentRuntime,
  TurnConcurrencyError,
  type AgentEvent,
  type AgentEventEnvelope,
  type AgentTurnPhase,
} from "../../dist/index.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { Tool } from "../../dist/tools/types.js";
import type { Message, ModelRequest, ModelResponse } from "../../dist/types.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";

function makeWorkspace(prefix = "event-driven-loop-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(dir, "sample.txt"), "hello world\n");
  return dir;
}

function makeTool(
  name: string,
  fn: (args: Record<string, unknown>, id: string) => Promise<string> | string,
): Tool {
  return {
    definition: {
      name,
      description: `test tool ${name}`,
      parameters: { type: "object", properties: {} },
    },
    async execute(call) {
      const content = await fn(call.arguments ?? {}, call.id);
      return { toolCallId: call.id, name: call.name, content };
    },
  };
}

describe("event-driven core agent loop end-to-end", () => {
  test("streamAgentTurn emits ordered lifecycle events, FSM phases, and resolves result", async () => {
    const dir = makeWorkspace();
    const provider = new FakeProvider(
      [
        {
          toolCalls: [{ id: "t1", name: "ping", arguments: { n: 1 } }],
        },
        { text: "all finished" },
      ],
      { stream: true, chunkSize: 4 },
    );
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [makeTool("ping", () => "pong")],
      codeMode: { enabled: false },
      eventHistoryLimit: 64,
    });
    const session = new InMemorySession("s-stream", dir);

    assert.equal(runtime.getTurnState().phase, "idle");
    assert.equal(runtime.isTurnActive(), false);

    const stream = runtime.streamAgentTurn(
      "run ping",
      session,
      new AbortController().signal,
      { requestId: "req-stream-1" },
    );

    const seen: AgentEvent[] = [];
    const phasesDuringTools: AgentTurnPhase[] = [];
    for await (const event of stream) {
      seen.push(event);
      if (event.type === "execution_progress") {
        phasesDuringTools.push(stream.getState().phase);
      }
    }

    const answer = await stream.result;
    assert.equal(answer, "all finished");
    assert.equal(stream.requestId, "req-stream-1");
    assert.equal(runtime.getTurnState().phase, "idle");
    assert.equal(runtime.isTurnActive(), false);

    const types = seen.map((e) => e.type);
    assert.equal(types[0], "turn_start");
    assert.equal(types.at(-1), "turn_end");
    assert.ok(types.includes("step_start"));
    assert.ok(types.includes("step_end"));
    assert.ok(types.includes("phase_change"));
    assert.ok(types.includes("execution_progress"));
    assert.ok(types.includes("turn_timing"));

    const progressEvents = seen.filter(
      (e): e is Extract<AgentEvent, { type: "execution_progress" }> =>
        e.type === "execution_progress",
    );
    assert.deepEqual(
      progressEvents.map((e) => [e.toolCallId, e.status]),
      [
        ["t1", "started"],
        ["t1", "completed"],
      ],
    );
    assert.ok(phasesDuringTools.length > 0);

    const turnEnd = seen.find(
      (e): e is Extract<AgentEvent, { type: "turn_end" }> =>
        e.type === "turn_end",
    );
    assert.ok(turnEnd);
    assert.equal(turnEnd.outcome, "completed");
    assert.equal(turnEnd.steps, 2);

    const history = runtime.recentEvents();
    assert.ok(history.length > 0);
    for (let i = 1; i < history.length; i++) {
      assert.ok(history[i]!.seq > history[i - 1]!.seq);
      assert.equal(history[i]!.turnId, stream.turnId);
    }
  });

  test("multi-subscriber pub/sub isolates throwing listeners and preserves setEventSink compatibility", async () => {
    const dir = makeWorkspace();
    const provider = new FakeProvider([{ text: "hello" }], { stream: true });
    const listenerErrors: Array<{ message: string; type: string }> = [];
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      onEventListenerError: (err, ev) => {
        listenerErrors.push({
          message: err instanceof Error ? err.message : String(err),
          type: ev.type,
        });
      },
    });

    const primaryEvents: string[] = [];
    const subEvents: string[] = [];
    const typedFinals: string[] = [];
    const onceTurns: number[] = [];
    const envelopes: AgentEventEnvelope<AgentEvent>[] = [];

    runtime.setEventSink((e) => {
      primaryEvents.push(e.type);
      if (e.type === "final") throw new Error("primary-boom");
    });
    runtime.subscribe(() => {
      throw new Error("subscriber-boom");
    });
    const unsub = runtime.subscribe((e) => subEvents.push(e.type));
    runtime.on("final", (e) => typedFinals.push(e.text));
    runtime.once("turn_start", (e) => onceTurns.push(e.turnId));
    runtime.subscribeEnvelopes((env) => envelopes.push(env));

    const session = new InMemorySession("s-pubsub", dir);
    const out = await runtime.runAgentTurn(
      "hi",
      session,
      new AbortController().signal,
    );
    assert.equal(out, "hello");
    assert.ok(primaryEvents.includes("final"));
    assert.ok(subEvents.includes("final"));
    assert.deepEqual(typedFinals, ["hello"]);
    assert.deepEqual(onceTurns, [1]);
    assert.ok(envelopes.length >= 3);
    assert.ok(
      listenerErrors.some(
        (e) => e.message === "primary-boom" && e.type === "final",
      ),
    );
    assert.ok(listenerErrors.some((e) => e.message === "subscriber-boom"));

    // Replacing primary sink leaves other subscribers intact; unsub stops delivery.
    unsub();
    const replacedSinkEvents: string[] = [];
    runtime.setEventSink((e) => replacedSinkEvents.push(e.type));
    const subCountBefore = subEvents.length;

    const provider2 = new FakeProvider([{ text: "second" }]);
    runtime.switchModel(provider2, "m2");
    await runtime.runAgentTurn("again", session, new AbortController().signal);

    assert.equal(subEvents.length, subCountBefore);
    assert.deepEqual(typedFinals, ["hello", "second"]);
    assert.deepEqual(onceTurns, [1]);
    assert.ok(replacedSinkEvents.includes("final"));
  });

  test("single-flight guard rejects concurrent runAgentTurn and streamAgentTurn while allowing concurrent generate()", async () => {
    const dir = makeWorkspace();
    let releaseTool!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    let finishTool!: () => void;
    const toolGate = new Promise<void>((resolve) => {
      finishTool = resolve;
    });

    const slowTool = makeTool("hold", async () => {
      releaseTool();
      await toolGate;
      return "released";
    });

    let generateCalls = 0;
    const provider: ProviderAdapter = {
      id: "gated",
      async generate(req: ModelRequest): Promise<ModelResponse> {
        const last = req.messages.at(-1);
        const lastText =
          last?.role === "user"
            ? last.content
                .map((p) => (p.type === "text" ? p.text : ""))
                .join("")
            : "";
        if (lastText.includes("side question")) {
          return {
            message: {
              role: "assistant",
              content: [{ type: "text", text: "side answer" }],
            },
            toolCalls: [],
            finishReason: "stop",
          };
        }
        generateCalls++;
        if (generateCalls === 1) {
          return {
            message: {
              role: "assistant",
              toolCalls: [{ id: "h1", name: "hold", arguments: {} }],
            },
            toolCalls: [{ id: "h1", name: "hold", arguments: {} }],
            finishReason: "tool_calls",
          };
        }
        return {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "main done" }],
          },
          toolCalls: [],
          finishReason: "stop",
        };
      },
    };

    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [slowTool],
      codeMode: { enabled: false },
    });
    const session = new InMemorySession("s-sf", dir);
    const signal = new AbortController().signal;

    const firstTurn = runtime.runAgentTurn("start", session, signal);
    await toolStarted;
    assert.equal(runtime.isTurnActive(), true);
    assert.equal(runtime.getTurnState().phase, "executing_tools");

    // Concurrent runAgentTurn must reject cleanly with TurnConcurrencyError.
    await assert.rejects(
      () => runtime.runAgentTurn("overlap", session, signal),
      (err: unknown) =>
        err instanceof TurnConcurrencyError &&
        err.code === "TURN_ALREADY_ACTIVE",
    );

    // Concurrent streamAgentTurn must also reject cleanly without corrupting active turn.
    const overlappingStream = runtime.streamAgentTurn(
      "overlap-stream",
      session,
      signal,
    );
    await assert.rejects(
      async () => {
        for await (const _ev of overlappingStream) {
          // should reject immediately
        }
      },
      (err: unknown) => err instanceof TurnConcurrencyError,
    );

    // Side-channel generate() (/btw) still runs concurrently without throwing.
    const side = await runtime.generate("side question", session, signal);
    assert.equal(side, "side answer");

    finishTool();
    assert.equal(await firstTurn, "main done");
    assert.equal(runtime.isTurnActive(), false);
    assert.equal(runtime.getTurnState().phase, "idle");
  });

  test("reactive runtime.steer() injects mid-turn user guidance and emits steering_injected", async () => {
    const dir = makeWorkspace();
    let seenRequests: Message[][] = [];
    let callNum = 0;
    const provider: ProviderAdapter = {
      id: "steer-provider",
      async generate(req: ModelRequest): Promise<ModelResponse> {
        seenRequests.push(req.messages);
        callNum++;
        if (callNum === 1) {
          return {
            message: {
              role: "assistant",
              toolCalls: [{ id: "t1", name: "step1", arguments: {} }],
            },
            toolCalls: [{ id: "t1", name: "step1", arguments: {} }],
            finishReason: "tool_calls",
          };
        }
        return {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "steered reply" }],
          },
          toolCalls: [],
          finishReason: "stop",
        };
      },
    };

    const injected: Array<{ count: number; sources: string[] }> = [];
    let runtime!: AgentRuntime;
    const step1Tool = makeTool("step1", () => {
      // Mid-turn steer arrives while tool is executing.
      runtime.steer("switch to plan B", "user");
      return "step1 ok";
    });
    runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [step1Tool],
      codeMode: { enabled: false },
    });
    runtime.on("steering_injected", (ev) => {
      injected.push({ count: ev.count, sources: [...ev.sources] });
    });

    const session = new InMemorySession("s-steer", dir);
    const result = await runtime.runAgentTurn(
      "begin",
      session,
      new AbortController().signal,
    );
    assert.equal(result, "steered reply");
    assert.deepEqual(injected, [{ count: 1, sources: ["user"] }]);
    const secondReqText = JSON.stringify(seenRequests[1] ?? []);
    assert.match(secondReqText, /switch to plan B/);
  });

  test("oscillating A->B->A->B doom-loop triggers loop_guard warn then clean stop", async () => {
    const dir = makeWorkspace();
    let stepCalls = 0;
    const provider: ProviderAdapter = {
      id: "oscillating",
      async generate(): Promise<ModelResponse> {
        stepCalls++;
        const toolName = stepCalls % 2 === 1 ? "toolA" : "toolB";
        return {
          message: {
            role: "assistant",
            content: [{ type: "text", text: `attempt ${stepCalls}` }],
            toolCalls: [
              { id: `c${stepCalls}`, name: toolName, arguments: { x: 1 } },
            ],
          },
          toolCalls: [
            { id: `c${stepCalls}`, name: toolName, arguments: { x: 1 } },
          ],
          finishReason: "tool_calls",
        };
      },
    };

    const loopGuardEvents: Array<{
      kind: string;
      action: string;
      blocks: number;
    }> = [];
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [makeTool("toolA", () => "A"), makeTool("toolB", () => "B")],
      codeMode: { enabled: false },
      loopGuard: { maxCycleRepeats: 2, maxBlocks: 2 },
    });
    runtime.on("loop_guard", (ev) => {
      loopGuardEvents.push({
        kind: ev.kind,
        action: ev.action,
        blocks: ev.blocks,
      });
    });

    const turnEnds: string[] = [];
    runtime.on("turn_end", (ev) => turnEnds.push(ev.outcome));

    const session = new InMemorySession("s-osc", dir);
    await runtime.runAgentTurn("loop", session, new AbortController().signal);

    assert.deepEqual(loopGuardEvents, [
      { kind: "cycle_repeat", action: "warn", blocks: 1 },
      { kind: "cycle_repeat", action: "stop", blocks: 2 },
    ]);
    assert.deepEqual(turnEnds, ["loop_stopped"]);
    assert.ok(
      session.messages.some(
        (m) =>
          m.role === "tool" &&
          m.content.includes("oscillating cycle of 2 tool calls"),
      ),
    );
  });

  test("maxSteps budget stops runaway distinct tool loops cleanly with TASK_BUDGET_REACHED", async () => {
    const dir = makeWorkspace();
    let n = 0;
    const provider: ProviderAdapter = {
      id: "endless-distinct",
      async generate(): Promise<ModelResponse> {
        n++;
        return {
          message: {
            role: "assistant",
            toolCalls: [{ id: `c${n}`, name: "step", arguments: { step: n } }],
          },
          toolCalls: [{ id: `c${n}`, name: "step", arguments: { step: n } }],
          finishReason: "tool_calls",
        };
      },
    };

    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [makeTool("step", (args) => `ran ${args.step}`)],
      codeMode: { enabled: false },
      maxSteps: 3,
    });
    const guardEvents: AgentEvent[] = [];
    const turnEnds: AgentEvent[] = [];
    runtime.on("loop_guard", (ev) => guardEvents.push(ev));
    runtime.on("turn_end", (ev) => turnEnds.push(ev));

    const session = new InMemorySession("s-maxsteps", dir);
    const out = await runtime.runAgentTurn(
      "keep stepping",
      session,
      new AbortController().signal,
    );
    assert.equal(out, "TASK_BUDGET_REACHED");
    assert.equal(n, 3);
    assert.equal(guardEvents.length, 1);
    assert.equal(
      (guardEvents[0] as Extract<AgentEvent, { type: "loop_guard" }>).kind,
      "max_steps",
    );
    assert.equal(
      (turnEnds[0] as Extract<AgentEvent, { type: "turn_end" }>).outcome,
      "budget_reached",
    );
    assert.equal(runtime.getTurnState().phase, "idle");
  });

  test("early consumer break on streamAgentTurn unsubscribes cleanly without aborting the turn", async () => {
    const dir = makeWorkspace();
    const provider = new FakeProvider(
      [{ text: "alpha beta gamma delta epsilon" }],
      { stream: true, chunkSize: 3 },
    );
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
    });
    const session = new InMemorySession("s-break", dir);

    const stream = runtime.streamAgentTurn(
      "write words",
      session,
      new AbortController().signal,
    );
    const beforeCount = runtime.events.listenerCount();
    assert.equal(beforeCount, 1);

    let received = 0;
    for await (const ev of stream) {
      received++;
      if (ev.type === "assistant_delta") break;
    }
    assert.ok(received >= 1);
    assert.equal(runtime.events.listenerCount(), 0);
    assert.equal(await stream.result, "alpha beta gamma delta epsilon");
    assert.equal(runtime.getTurnState().phase, "idle");
  });

  test("dispose() clears listeners and leaves runtime clean", () => {
    const dir = makeWorkspace();
    const runtime = new AgentRuntime({
      provider: new FakeProvider([]),
      workspace: dir,
      tools: [],
      codeMode: { enabled: false },
      eventHistoryLimit: 10,
    });
    runtime.subscribe(() => {});
    runtime.on("final", () => {});
    runtime.setEventSink(() => {});
    assert.equal(runtime.events.listenerCount(), 3);

    runtime.dispose();
    assert.equal(runtime.events.listenerCount(), 0);
    assert.equal(runtime.recentEvents().length, 0);
  });
});
