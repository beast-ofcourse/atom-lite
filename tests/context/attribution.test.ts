// Contract: incremental attribution matches the legacy full measurement for
// prefix hash/bytes and per-category totals, flags drift and shrink per
// session (growth is not drift), and falls back to content attribution when
// a host hook mutates the outgoing array (push, replacement, in-place
// content or part-text edits). Pins the ticket-02 regression class: a stale
// cached prefix served after in-place mutation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  attributeMessages,
  rememberMessageLayout,
} from "../../dist/context/attribution.js";
import { estimateMessageTokens } from "../../dist/context/budget.js";
import type { Message } from "../../dist/types.js";

const system = (content: string): Message => ({ role: "system", content });
const user = (text: string): Message => ({
  role: "user",
  content: [{ type: "text", text }],
});

function legacyPrefix(messages: Message[], prefixEnd: number) {
  const joined = messages
    .slice(0, prefixEnd)
    .map((m) => JSON.stringify(m))
    .join("\n");
  return {
    bytes: Buffer.byteLength(joined, "utf8"),
    hash: createHash("sha256").update(joined).digest("hex"),
  };
}

function remember(
  messages: Message[],
  categories: Parameters<typeof rememberMessageLayout>[1]["categories"],
  prefixEnd: number,
  toolTokenOverhead = 0,
) {
  rememberMessageLayout(messages, {
    categories,
    prefixEnd,
    toolTokenOverhead,
    compacted: false,
  });
}

test("prefix hash and bytes match the legacy full measurement and repeat identically", () => {
  const messages: Message[] = [
    system("SYS"),
    system("STATIC"),
    user("question"),
    user("follow up"),
  ];
  remember(
    messages,
    ["systemPrompt", "staticMessages", "history", "history"],
    2,
  );
  const expected = legacyPrefix(messages, 2);
  const first = attributeMessages(messages, "attr-identical");
  assert.deepEqual(
    { bytes: first.prefix?.bytes, hash: first.prefix?.hash },
    expected,
  );
  assert.equal(first.prefix?.changed, false);
  assert.equal(
    first.attribution.systemPrompt,
    estimateMessageTokens(messages[0]),
  );
  assert.equal(
    first.attribution.staticMessages,
    estimateMessageTokens(messages[1]),
  );

  const repeat = attributeMessages(messages, "attr-identical");
  assert.deepEqual(
    { bytes: repeat.prefix?.bytes, hash: repeat.prefix?.hash },
    expected,
  );
  assert.equal(repeat.prefix?.changed, false);
});

test("prefix growth across rebuilt arrays is not drift and keeps the legacy hash", () => {
  const sys = system("SYS");
  const first = user("one");
  const second = user("two");
  const listA: Message[] = [sys, first];
  remember(listA, ["systemPrompt", "history"], 2);
  const outA = attributeMessages(listA, "attr-growth");
  assert.equal(outA.prefix?.hash, legacyPrefix(listA, 2).hash);
  assert.equal(outA.prefix?.changed, false);

  const listB: Message[] = [sys, first, second];
  remember(listB, ["systemPrompt", "history", "history"], 3);
  const outB = attributeMessages(listB, "attr-growth");
  assert.equal(outB.prefix?.hash, legacyPrefix(listB, 3).hash);
  assert.equal(outB.prefix?.bytes, legacyPrefix(listB, 3).bytes);
  assert.equal(outB.prefix?.changed, false);

  const listC = listB.slice();
  remember(listC, ["systemPrompt", "history", "history"], 3);
  const outC = attributeMessages(listC, "attr-growth");
  assert.equal(outC.prefix?.hash, legacyPrefix(listC, 3).hash);
  assert.equal(outC.prefix?.changed, false);
});

test("prefix drift and shrink are flagged against the previous prefix for the session", () => {
  const listA: Message[] = [system("SYS ONE"), user("one")];
  remember(listA, ["systemPrompt", "history"], 2);
  assert.equal(attributeMessages(listA, "attr-drift").prefix?.changed, false);

  const drifted: Message[] = [system("SYS TWO"), listA[1]];
  remember(drifted, ["systemPrompt", "history"], 2);
  const outDrift = attributeMessages(drifted, "attr-drift");
  assert.equal(outDrift.prefix?.changed, true);
  assert.equal(outDrift.prefix?.hash, legacyPrefix(drifted, 2).hash);

  const shrunk: Message[] = [drifted[0]];
  remember(shrunk, ["systemPrompt"], 1);
  const outShrunk = attributeMessages(shrunk, "attr-drift");
  assert.equal(outShrunk.prefix?.changed, true);
  assert.equal(outShrunk.prefix?.hash, legacyPrefix(shrunk, 1).hash);
});

test("fresh message objects with identical content are not prefix drift", () => {
  const listA: Message[] = [system("SAME"), user("same text")];
  remember(listA, ["systemPrompt", "history"], 2);
  attributeMessages(listA, "attr-fresh");

  const listB: Message[] = [system("SAME"), user("same text")];
  remember(listB, ["systemPrompt", "history"], 2);
  const out = attributeMessages(listB, "attr-fresh");
  assert.equal(out.prefix?.changed, false);
  assert.equal(out.prefix?.hash, legacyPrefix(listB, 2).hash);
});

test("a pushed message falls back to content attribution without a prefix", () => {
  const messages: Message[] = [system("SYS"), user("one")];
  remember(messages, ["systemPrompt", "history"], 2, 58);
  messages.push(user("injected by host"));

  const { attribution, prefix } = attributeMessages(messages, "attr-push");
  assert.equal(prefix, undefined);
  assert.equal(attribution.systemPrompt, estimateMessageTokens(messages[0]));
  assert.equal(
    attribution.history,
    estimateMessageTokens(messages[1]) + estimateMessageTokens(messages[2]),
  );
  assert.equal(attribution.toolDefinitions, 58);
});

test("a same-length replacement falls back to content attribution without a stale prefix", () => {
  const messages: Message[] = [
    system("SYS"),
    system("STATIC"),
    user("history"),
  ];
  remember(messages, ["systemPrompt", "staticMessages", "history"], 2);
  messages[1] = user("replaced by host with a longer user message");

  const { attribution, prefix } = attributeMessages(messages, "attr-replace");
  assert.equal(prefix, undefined);
  assert.equal(attribution.systemPrompt, estimateMessageTokens(messages[0]));
  assert.equal(attribution.staticMessages, 0);
  assert.equal(
    attribution.history,
    estimateMessageTokens(messages[1]) + estimateMessageTokens(messages[2]),
  );
});

test("in-place content assignment falls back to content attribution", () => {
  const messages: Message[] = [
    system("SYS"),
    system("STATIC"),
    user("history"),
  ];
  remember(messages, ["systemPrompt", "staticMessages", "history"], 2);
  (messages[1] as { content: unknown }).content =
    "tampered static content, much longer than before";

  const { attribution, prefix } = attributeMessages(messages, "attr-content");
  assert.equal(prefix, undefined);
  assert.equal(attribution.staticMessages, 0);
  assert.equal(
    attribution.history,
    estimateMessageTokens(messages[1]) + estimateMessageTokens(messages[2]),
  );
});

test("growth of a content array is a shape mismatch and falls back", () => {
  const target = user("original");
  const messages: Message[] = [system("SYS"), target];
  remember(messages, ["systemPrompt", "history"], 2);
  (target.content as Array<{ type: string; text?: string }>).push({
    type: "text",
    text: "host added this part",
  });

  const { attribution, prefix } = attributeMessages(messages, "attr-part");
  assert.equal(prefix, undefined);
  assert.equal(attribution.history, estimateMessageTokens(target));
});

test("in-place part text growth is a shape mismatch and falls back", () => {
  const target = user("original");
  const messages: Message[] = [system("SYS"), target];
  remember(messages, ["systemPrompt", "history"], 2);
  attributeMessages(messages, "attr-text-growth");

  const part = (target.content as Array<{ type: string; text?: string }>)[0];
  part.text = "host grew this text in place, much longer than the original";

  const { attribution, prefix } = attributeMessages(
    messages,
    "attr-text-growth",
  );
  assert.equal(prefix, undefined);
  assert.equal(attribution.history, estimateMessageTokens(target));
});

test("messages without a remembered layout attribute by content", () => {
  const messages: Message[] = [system("SYS"), user("one")];
  const { attribution, prefix } = attributeMessages(messages, "attr-none");
  assert.equal(prefix, undefined);
  assert.equal(attribution.systemPrompt, estimateMessageTokens(messages[0]));
  assert.equal(attribution.history, estimateMessageTokens(messages[1]));
});
