// Contract: warming pings and compaction summary requests sent through a real
// OpenAICompatibleAdapter carry the resolved cache profile at the HTTP boundary
// (markers, session header, and body cache key).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CacheWarmer } from "../../dist/context/warming.js";
import { ContextManager } from "../../dist/context/manager.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import { OpenAICompatibleAdapter } from "../../dist/providers/openai-compatible.js";
import type { Message } from "../../dist/types.js";

const isolatedHome = mkdtempSync(join(tmpdir(), "atom-test-home-"));
process.env.HOME = isolatedHome;
process.env.XDG_CONFIG_HOME = join(isolatedHome, ".config");
process.env.PI_CODING_AGENT_DIR = join(isolatedHome, ".pi-agent");

interface Seen {
  headers: Record<string, string>;
  body: any;
}

async function withFetchStub(
  responseBody: string,
  fn: () => Promise<void>,
): Promise<Seen[]> {
  const seen: Seen[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    seen.push({
      headers: Object.fromEntries(
        Object.entries(init?.headers ?? {}).map(([k, v]) => [
          k.toLowerCase(),
          String(v),
        ]),
      ),
      body: JSON.parse(String(init?.body ?? "{}")),
    });
    return new Response(responseBody, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
  return seen;
}

const SUMMARY_TEXT = SUMMARY_HEADINGS.map(
  (heading) => `${heading}\n- value`,
).join("\n\n");

const tools = [
  {
    name: "read",
    description: "read a file",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "grep",
    description: "search files",
    parameters: { type: "object", properties: {} },
  },
];

test("a warming ping sends the resolved OpenRouter profile at the HTTP boundary", async () => {
  const seen = await withFetchStub(
    JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
    async () => {
      const adapter = new OpenAICompatibleAdapter({
        id: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "anthropic/claude-sonnet-4",
      });
      const warmer = new CacheWarmer({
        provider: adapter,
        warming: { interval: 1_000, duration: 60_000 },
        schedule: () => 1,
        cancel: () => {},
        now: () => 0,
      });
      warmer.beginRequest({
        model: "anthropic/claude-sonnet-4",
        sessionId: "sess-warm-http",
        messages: [
          { role: "system", content: "STABLE SYSTEM" },
          { role: "user", content: [{ type: "text", text: "hello" }] },
        ],
        tools,
      });
      await warmer.endRequest();
      await warmer.tick();
    },
  );

  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers["x-session-id"], "sess-warm-http");
  assert.equal(seen[0].body.prompt_cache_key, "sess-warm-http");
  assert.deepEqual(seen[0].body.tools[1].cache_control, {
    type: "ephemeral",
  });
  assert.deepEqual(seen[0].body.messages[0].content[0].cache_control, {
    type: "ephemeral",
  });
  assert.deepEqual(seen[0].body.messages.at(-1).content[0].cache_control, {
    type: "ephemeral",
  });
});

test("a force-compaction summary request sends the resolved profile at the HTTP boundary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-profile-summary-"));
  const history: Message[] = [];
  for (let i = 0; i < 12; i++) {
    history.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `message ${i} ${"x".repeat(300)}` }],
    });
  }

  const seen = await withFetchStub(
    JSON.stringify({ choices: [{ message: { content: SUMMARY_TEXT } }] }),
    async () => {
      const adapter = new OpenAICompatibleAdapter({
        id: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "anthropic/claude-sonnet-4",
        cache: { ttl: "1h" },
      });
      const manager = new ContextManager({
        systemPrompt: "STABLE SYSTEM PROMPT",
        maxInputTokens: null,
        reserveOutputTokens: 10,
        compactAtPercent: 85,
        maxProjectInstructionBytes: 30000,
        provider: adapter,
        model: "anthropic/claude-sonnet-4",
        keepTokens: 1,
        userInstructionsPath: join(dir, "missing-AGENTS.md"),
      });
      manager.setSummaryShape({
        sessionId: "sess-summary-http",
        tools,
        variant: { id: "default" },
        options: { effort: "medium" },
      });
      manager.setForceCompact(true);
      await manager.build(dir, history);
    },
  );

  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers["x-session-id"], "sess-summary-http");
  assert.equal(seen[0].body.prompt_cache_key, "sess-summary-http");
  assert.deepEqual(seen[0].body.tools[1].cache_control, {
    type: "ephemeral",
    ttl: "1h",
  });
  assert.deepEqual(seen[0].body.messages[0].content[0].cache_control, {
    type: "ephemeral",
    ttl: "1h",
  });
  assert.deepEqual(seen[0].body.messages[12].content[0].cache_control, {
    type: "ephemeral",
    ttl: "1h",
  });
  assert.equal(seen[0].body.messages.at(-1).role, "system");
  assert.match(seen[0].body.messages.at(-1).content, /^Summarize/);
});
