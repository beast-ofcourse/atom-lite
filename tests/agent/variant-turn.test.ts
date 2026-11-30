import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { ModelVariant, ModelRequest } from "../../dist/types.js";

class RecordingProvider implements ProviderAdapter {
  readonly id = "recording";
  requests: ModelRequest[] = [];

  async generate(request: ModelRequest): Promise<any> {
    this.requests.push(request);
    return {
      message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      toolCalls: [],
      finishReason: "stop",
    };
  }
}

const VARIANTS: ModelVariant[] = [
  { id: "default" },
  {
    id: "high",
    settings: { reasoningEffort: "high" },
    headers: { "X-Variant": "high" },
    body: { nested: { fromVariant: true } },
  },
  { id: "none", settings: { reasoning: false } },
];

async function turnWith(
  runtime: AgentRuntime,
  provider: RecordingProvider,
): Promise<void> {
  const session = new InMemorySession(
    "variant-turn",
    mkdtempSync(join(tmpdir(), "variant-")),
  );
  await runtime.runAgentTurn(
    "say hi",
    session,
    new AbortController().signal,
  );
  assert.equal(provider.requests.length, 1);
}

test("agent turn carries the selected variant with its overlays", async () => {
  const provider = new RecordingProvider();
  const runtime = new AgentRuntime({
    provider,
    workspace: mkdtempSync(join(tmpdir(), "variant-")),
    tools: [],
    variants: VARIANTS,
    variant: "high",
  });
  assert.equal(runtime.getVariant(), "high");
  await turnWith(runtime, provider);
  assert.deepEqual(provider.requests[0].variant, VARIANTS[1]);
});

test("effort and reasoning setters alias variant selection", async () => {
  const provider = new RecordingProvider();
  const runtime = new AgentRuntime({
    provider,
    workspace: mkdtempSync(join(tmpdir(), "variant-")),
    tools: [],
    variants: VARIANTS,
  });
  runtime.setEffort("none");
  assert.equal(runtime.getVariant(), "none");
  runtime.setReasoning("high");
  assert.equal(runtime.getVariant(), "high");
  await turnWith(runtime, provider);
  assert.deepEqual(provider.requests[0].variant, VARIANTS[1]);
});

test("a model switch installs its variants before selecting one", async () => {
  const provider = new RecordingProvider();
  const runtime = new AgentRuntime({
    provider,
    workspace: mkdtempSync(join(tmpdir(), "variant-")),
    tools: [],
  });
  runtime.setVariants(VARIANTS);
  runtime.setVariant("none");
  await turnWith(runtime, provider);
  assert.deepEqual(provider.requests[0].variant, VARIANTS[2]);
});

test("unknown variant ids leave the legacy effort setting in place", async () => {
  const provider = new RecordingProvider();
  const runtime = new AgentRuntime({
    provider,
    workspace: mkdtempSync(join(tmpdir(), "variant-")),
    tools: [],
    variants: VARIANTS,
  });
  runtime.setEffort("max");
  assert.equal(runtime.getVariant(), "max");
  await turnWith(runtime, provider);
  assert.equal(provider.requests[0].variant, undefined);
  assert.equal(provider.requests[0].options?.effort, "max");
});
