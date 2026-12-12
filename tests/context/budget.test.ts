// Context budget estimation: the heuristic behind compaction decisions.
// estimateMessageTokens measures the JSON-serialized message (~4 chars per
// token) with images stripped, so expectations below derive from that.
import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateMessageTokens } from "../../dist/context/budget.js";
import type { Message } from "../../dist/types.js";

function jsonLen(message: unknown): number {
  return Math.ceil(JSON.stringify(message).length / 4);
}

test("system prompts estimate from their JSON length", () => {
  const m: Message = { role: "system", content: "x".repeat(40) };
  assert.equal(estimateMessageTokens(m), jsonLen(m));
  assert.ok(estimateMessageTokens(m) > 10);
});

test("user messages estimate from text parts only", () => {
  const m: Message = {
    role: "user",
    content: [
      { type: "text", text: "hello" },
      { type: "text", text: "world" },
    ],
  };
  assert.equal(estimateMessageTokens(m), jsonLen(m));
});

test("tool results estimate from their content", () => {
  const m: Message = {
    role: "tool",
    toolCallId: "1",
    name: "read",
    content: "z".repeat(80),
  };
  assert.equal(estimateMessageTokens(m), jsonLen(m));
});

test("image payloads are stripped before estimation", () => {
  // A 2KB base64 blob must not dominate the estimate.
  const m: Message = {
    role: "user",
    content: [
      { type: "text", text: "describe" },
      { type: "image", data: "A".repeat(2048), mime: "image/png" },
    ],
  };
  const withTextOnly: Message = {
    role: "user",
    content: [{ type: "text", text: "describe" }],
  };
  assert.equal(estimateMessageTokens(m), jsonLen(withTextOnly));
});

test("empty content costs little", () => {
  const m: Message = { role: "system", content: "" };
  assert.ok(estimateMessageTokens(m) < 10);
});

test("estimation grows monotonically with content size", () => {
  const small: Message = { role: "system", content: "x".repeat(10) };
  const big: Message = { role: "system", content: "x".repeat(10_000) };
  assert.ok(estimateMessageTokens(big) > estimateMessageTokens(small) * 10);
});

function legacyStrip(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .map((v) => legacyStrip(v))
      .filter(
        (v) => !(v && typeof v === "object" && (v as any).type === "image"),
      );
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "images") continue;
      out[k] = legacyStrip(v);
    }
    return out;
  }
  return value;
}

function legacyEstimate(value: unknown): number {
  try {
    return Math.ceil(JSON.stringify(legacyStrip(value)).length / 4);
  } catch {
    return 0;
  }
}

test("estimator matches the legacy strip-and-stringify estimate on a corpus", () => {
  const corpus: Array<[string, unknown]> = [
    ["plain system", { role: "system", content: "hello" }],
    [
      "unicode",
      {
        role: "user",
        content: [{ type: "text", text: "héllo 🌍 \u2028\u2029" }],
      },
    ],
    [
      "escapes",
      {
        role: "user",
        content: [{ type: "text", text: '"quote" \\ slash \n\t\r\b\f' }],
      },
    ],
    [
      "control chars",
      { role: "system", content: "a\u0000b\u0001c\u001fd\u007f" },
    ],
    ["lone surrogates", { role: "system", content: "x\ud800y\udc00z\ud800" }],
    ["valid surrogate pair", { role: "system", content: "a😀b" }],
    [
      "numbers",
      {
        role: "assistant",
        content: [{ type: "text", text: "t" }],
        toolCalls: [
          {
            id: "1",
            name: "x",
            arguments: {
              a: 1,
              b: -0,
              c: 1.5,
              d: 1e21,
              e: NaN,
              f: Infinity,
              g: -Infinity,
              h: 0.1,
            },
          },
        ],
      },
    ],
    ["bool null nested", { a: true, b: false, c: null, d: [true, null] }],
    [
      "unserializable props omitted",
      { a: undefined, b: () => 1, c: Symbol("s"), d: "kept" },
    ],
    ["array holes become null", [undefined, () => 1, Symbol("s"), , "kept"]],
    [
      "images keys stripped at any depth",
      {
        role: "tool",
        toolCallId: "1",
        name: "read",
        content: "x",
        images: [{ data: "A".repeat(100), mime: "image/png" }],
        meta: { images: [{ data: "B".repeat(50) }], keep: "yes" },
      },
    ],
    [
      "image parts removed from arrays",
      {
        role: "user",
        content: [
          { type: "text", text: "describe" },
          { type: "image", data: "A".repeat(2048), mime: "image/png" },
          { type: "text", text: "more" },
        ],
      },
    ],
    [
      "image object outside an array is kept",
      { role: "user", content: { type: "image", data: "A".repeat(100) } },
    ],
    [
      "nested arrays filter images",
      [[{ type: "image", data: "xx" }], "keep", [{ type: "text", text: "y" }]],
    ],
    ["empty object", {}],
    ["empty array", []],
    ["date values carry no entries", { when: new Date(0), keep: 1 }],
    ["string object values", { s: new String("abc") }],
    [
      "own toJSON is honored by legacy stringify",
      { keep: "yes", toJSON: () => ({ custom: "returned" }) },
    ],
    [
      "toJSON wins over an earlier bigint",
      { n: 10n, keep: "yes", toJSON: () => ({ custom: "returned" }) },
    ],
    ["bigint in kept data", { n: 10n }],
    ["bigint inside stripped images", { images: [{ n: 10n }], keep: "yes" }],
    [
      "__proto__ object key dropped by legacy strip",
      JSON.parse('{"__proto__":{"polluted":"xxxxxxxxxx"},"keep":"yes"}'),
    ],
    [
      "__proto__ primitive key dropped by legacy strip",
      JSON.parse('{"__proto__":"just a string value here","keep":"yes"}'),
    ],
    ["top string", 'hello "world"'],
    ["top number", 42.5],
    ["top null", null],
    ["top undefined", undefined],
    ["top function", () => 1],
    ["top symbol", Symbol("s")],
    ["top bigint", 10n],
  ];
  for (const [name, value] of corpus) {
    assert.equal(estimateMessageTokens(value), legacyEstimate(value), name);
  }
});

test("circular messages estimate to zero like the legacy estimator", () => {
  const m: any = { role: "user", content: [] };
  m.self = m;
  assert.equal(estimateMessageTokens(m), 0);
});

test("repeated estimation of the same object is memoized and consistent", () => {
  const m: Message = {
    role: "user",
    content: [{ type: "text", text: "abc".repeat(100) }],
  };
  const a = estimateMessageTokens(m);
  const b = estimateMessageTokens(m);
  assert.equal(a, b);
  assert.ok(a > 0);
});
