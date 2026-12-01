import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeProvider } from "../dist/providers/fake.js";
import {
  rewritePrompt,
  PROMPT_REWRITE_SYSTEM_PROMPT,
} from "../dist/prompt-rewrite.js";

test("rewritePrompt makes one tool-free generate call with correct messages", async () => {
  const provider = new FakeProvider([{ text: "Rewritten prompt." }]);
  const out = await rewritePrompt("make it better", provider, "kilo-auto/free");
  assert.equal(out, "Rewritten prompt.");
  assert.equal(provider.calls, 1);
});

test("rewritePrompt passes model and draft verbatim", async () => {
  let seen: any;
  const provider = new FakeProvider([], {
    respond: (req) => {
      seen = req;
      return { text: "ok" };
    },
  });
  const draft = "  fix bug in auth.ts  ";
  await rewritePrompt(draft, provider, "my-model");
  assert.equal(seen.model, "my-model");
  assert.equal(seen.tools.length, 0);
  assert.equal(seen.messages[0].role, "system");
  assert.equal(seen.messages[0].content, PROMPT_REWRITE_SYSTEM_PROMPT);
  assert.equal(seen.messages[1].role, "user");
  assert.deepEqual(seen.messages[1].content, [{ type: "text", text: draft }]);
});

test("rewritePrompt trims and unwraps a single wrapping fence", async () => {
  const provider = new FakeProvider([{ text: "```\nClean prompt.\n```" }]);
  const out = await rewritePrompt("draft", provider, "m");
  assert.equal(out, "Clean prompt.");
});

test("rewritePrompt returns trimmed text without fence otherwise", async () => {
  const provider = new FakeProvider([{ text: "  hello  \n" }]);
  const out = await rewritePrompt("draft", provider, "m");
  assert.equal(out, "hello");
});

test("rewritePrompt throws on empty output", async () => {
  const provider = new FakeProvider([{ text: "   " }]);
  await assert.rejects(
    () => rewritePrompt("draft", provider, "m"),
    /empty output/,
  );
});

test("rewritePrompt propagates provider errors", async () => {
  const provider = new FakeProvider([], {
    respond: () => {
      throw new Error("boom");
    },
  });
  await assert.rejects(() => rewritePrompt("draft", provider, "m"), /boom/);
});

test("rewritePrompt does not call provider for empty draft", async () => {
  const provider = new FakeProvider([{ text: "x" }]);
  const out = await rewritePrompt("   ", provider, "m");
  assert.equal(out, "   ");
  assert.equal(provider.calls, 0);
});

test("system prompt encodes key invariants", () => {
  const p = PROMPT_REWRITE_SYSTEM_PROMPT;
  assert.match(p, /preserve/i);
  assert.match(p, /verbatim/i);
  assert.match(p, /do not add/i);
  assert.match(p, /only the rewritten prompt/i);
  assert.match(p, /intent/i);
  assert.match(p, /language/i);
});
