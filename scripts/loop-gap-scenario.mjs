import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { AgentRuntime } from "../dist/agent/loop.js";
import { InMemorySession } from "../dist/sessions/store.js";
import { readTool } from "../dist/tools/index.js";

export const LOOP_GAP_BUDGET_MS = 10;
export const LOOP_GAP_STEPS = 12;
export const LOOP_GAP_SEED_MESSAGES = 240;

const REPO_ROOT = join(import.meta.dirname, "..");

function seededHistory(count) {
  const messages = [];
  const pad = "lorem ipsum dolor sit amet ".repeat(4);
  for (let i = 0; i < count; i++) {
    if (i % 2 === 0) {
      messages.push({
        role: "user",
        content: [{ type: "text", text: `question ${i} ${pad}` }],
      });
    } else {
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: `answer ${i} ${pad}` }],
      });
    }
  }
  return messages;
}

export async function measureLoopGap({
  workspace = REPO_ROOT,
  steps = LOOP_GAP_STEPS,
  seedMessages = LOOP_GAP_SEED_MESSAGES,
} = {}) {
  const requestStartedAt = [];
  const toolReturnedAt = [];
  let calls = 0;

  const provider = {
    id: "scripted-instant",
    model: "instant",
    async generate() {
      const n = calls++;
      requestStartedAt.push(performance.now());
      if (n < steps) {
        const toolCall = {
          id: `call-${n}`,
          name: "read",
          arguments: { path: "package.json", offset: n + 1, limit: 5 },
        };
        return {
          message: { role: "assistant", toolCalls: [toolCall] },
          toolCalls: [toolCall],
          finishReason: "tool_calls",
        };
      }
      return {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "final answer" }],
        },
        toolCalls: [],
        finishReason: "stop",
      };
    },
  };

  const timestampedRead = {
    ...readTool,
    async execute(call, ctx) {
      const result = await readTool.execute(call, ctx);
      toolReturnedAt.push(performance.now());
      return result;
    },
  };

  const runtime = new AgentRuntime({
    provider,
    model: "instant",
    workspace,
    tools: [timestampedRead],
  });

  const session = new InMemorySession("loop-gap", workspace);
  session.messages.push(...seededHistory(seedMessages));

  await runtime.runAgentTurn("drive", session, new AbortController().signal);

  const gaps = [];
  for (let i = 0; i < toolReturnedAt.length; i++) {
    const nextRequestStartedAt = requestStartedAt[i + 1];
    if (nextRequestStartedAt === undefined) break;
    gaps.push(nextRequestStartedAt - toolReturnedAt[i]);
  }
  return { gaps, requestCount: requestStartedAt.length };
}
