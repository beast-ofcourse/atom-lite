import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseAnthropicUsage,
  parseOpenAIUsage,
  parseResponsesUsage,
} from "../../dist/providers/usage.js";

test("openai-compatible usage keeps cache counters exclusive and captures provider cost", () => {
  const usage = parseOpenAIUsage({
    prompt_tokens: 1000,
    completion_tokens: 100,
    prompt_tokens_details: { cached_tokens: 400 },
    cost: 0.0123,
  });
  assert.deepEqual(usage, {
    input: 600,
    output: 100,
    total: 1100,
    cacheRead: 400,
    cost: 0.0123,
  });
});

test("a zero provider cost is not recorded as a bill", () => {
  const usage = parseOpenAIUsage({
    prompt_tokens: 100,
    completion_tokens: 10,
    cost: 0,
  });
  assert.equal(usage?.cost, undefined);
});

test("anthropic usage parses cache creation and cache read counters", () => {
  const usage = parseAnthropicUsage({
    input_tokens: 42,
    cache_creation_input_tokens: 5,
    cache_read_input_tokens: 8,
    output_tokens: 10,
  });
  assert.deepEqual(usage, {
    input: 42,
    output: 10,
    total: 65,
    cacheRead: 8,
    cacheWrite: 5,
  });
});

test("responses usage subtracts cached input from prompt tokens", () => {
  const usage = parseResponsesUsage({
    input_tokens: 100,
    output_tokens: 20,
    input_tokens_details: { cached_tokens: 40 },
  });
  assert.deepEqual(usage, {
    input: 60,
    output: 20,
    total: 120,
    cacheRead: 40,
  });
});
