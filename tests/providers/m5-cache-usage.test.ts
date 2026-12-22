// Regression for M5: OpenAI and Gemini prompt counters include cached tokens,
// so adapters must normalize them to exclusive usage or consumers double count.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseGeminiUsage,
  parseOpenAIUsage,
} from "../../dist/providers/usage.js";

test("OpenAI prompt tokens normalize to uncached input", () => {
  const usage = parseOpenAIUsage({
    prompt_tokens: 1000,
    completion_tokens: 10,
    total_tokens: 1010,
    prompt_tokens_details: { cached_tokens: 800 },
  });
  assert.equal(usage?.input, 200);
  assert.equal(usage?.cacheRead, 800);
  assert.equal(usage?.output, 10);
  assert.equal(usage?.total, 1010);
});

test("OpenAI usage without a reported total stays consistent", () => {
  const usage = parseOpenAIUsage({
    prompt_tokens: 1000,
    completion_tokens: 10,
    cached_tokens: 800,
  });
  assert.equal(usage?.input, 200);
  assert.equal(usage?.total, 1010);
});

test("DeepSeek prompt_cache_hit_tokens normalize to uncached input", () => {
  const usage = parseOpenAIUsage({
    prompt_tokens: 1000,
    completion_tokens: 10,
    total_tokens: 1010,
    prompt_cache_hit_tokens: 800,
  });
  assert.equal(usage?.input, 200);
  assert.equal(usage?.cacheRead, 800);
  assert.equal(usage?.output, 10);
  assert.equal(usage?.total, 1010);
});

test("Gemini prompt token count normalizes cached content", () => {
  const usage = parseGeminiUsage({
    promptTokenCount: 1000,
    cachedContentTokenCount: 800,
    candidatesTokenCount: 10,
    thoughtsTokenCount: 5,
    totalTokenCount: 1015,
  });
  assert.equal(usage?.input, 200);
  assert.equal(usage?.cacheRead, 800);
  assert.equal(usage?.output, 15);
  assert.equal(usage?.total, 1015);
});

test("Anthropic-style exclusive counters pass through unchanged", () => {
  const usage = parseOpenAIUsage({
    input_tokens: 200,
    output_tokens: 10,
    cache_read_input_tokens: 150,
    cache_creation_input_tokens: 25,
  });
  assert.equal(usage?.input, 200);
  assert.equal(usage?.cacheRead, 150);
  assert.equal(usage?.cacheWrite, 25);
  assert.equal(usage?.total, 385);
});

test("a cached count larger than the prompt clamps input at zero", () => {
  const usage = parseOpenAIUsage({
    prompt_tokens: 10,
    completion_tokens: 1,
    cached_tokens: 50,
  });
  assert.equal(usage?.input, 0);
  assert.equal(usage?.cacheRead, 50);
});
