// Regression for M4: Code Mode's Math.f16round, RegExp.escape,
// Uint8Array.fromBase64/fromHex and Uint8Array.prototype.toBase64/toHex
// delegated to ES2025/ES2026 host APIs that Node 22 (the minimum supported
// runtime) does not have, so every call threw TypeError ("... is not a
// function" / "op is not a function") or, for the decoders, a misleading
// SyntaxError for valid input. They now run on pure-JS implementations with
// the specified semantics: valid input works, only invalid input is a
// SyntaxError, and wrong argument types stay TypeErrors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { readTool } from "../../dist/tools/index.js";

async function runScript(code: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "cm-m4-"));
  const provider = new FakeProvider([
    { toolCalls: [{ id: "e1", name: "execute", arguments: { code } }] },
    { text: "done" },
  ]);
  const rt = new AgentRuntime({ provider, workspace: dir, tools: [readTool] });
  const session = new InMemorySession("s", dir);
  await rt.runAgentTurn("go", session, new AbortController().signal);
  const toolResult = session.messages.find(
    (m) => m.role === "tool" && m.name === "execute",
  );
  assert.ok(toolResult, "no execute result");
  return toolResult.content;
}

test("Math.f16round rounds to binary16 instead of failing as a missing host function", async () => {
  const content = await runScript(`
    return {
      registered: typeof Math.f16round,
      exact: Math.f16round(1.5),
      rounded: Math.f16round(1.1),
      subnormal: Math.f16round(2 ** -24),
      tieToEven: Math.f16round(3 * 2 ** -25),
      max: Math.f16round(65504),
      overflow: String(Math.f16round(65520)),
      negativeOverflow: String(Math.f16round(-65536)),
      negativeZero: Object.is(Math.f16round(-1e-9), -0),
      nan: Number.isNaN(Math.f16round(NaN)),
      coerced: Math.f16round("1.5"),
    };
  `);
  assert.deepEqual(JSON.parse(content), {
    registered: "function",
    exact: 1.5,
    rounded: 1.099609375,
    subnormal: 5.960464477539063e-8,
    tieToEven: 1.1920928955078125e-7,
    max: 65504,
    overflow: "Infinity",
    negativeOverflow: "-Infinity",
    negativeZero: true,
    nan: true,
    coerced: 1.5,
  });
});

test("RegExp.escape returns a literal pattern instead of failing as a missing host function", async () => {
  const content = await runScript(`
    const samples = [
      "foo.bar",
      "foo-bar",
      "foo\\nbar",
      "(*.*)",
      "\\\\d \\\\D (?:)",
      "Buy it. use it. break it. fix it.",
      "｡^･ｪ･^｡",
      "😊 *_* +_+ ... 👍",
      "foo\\u2028bar",
      "foo\\uD800bar",
    ];
    return {
      registered: typeof RegExp.escape,
      escaped: samples.map((text) => RegExp.escape(text)),
      literal: samples.every((text) => new RegExp("^(?:" + RegExp.escape(text) + ")$").test(text)),
      typeError: (() => {
        try {
          RegExp.escape(1);
          return false;
        } catch (error) {
          return error instanceof TypeError;
        }
      })(),
    };
  `);
  assert.deepEqual(JSON.parse(content), {
    registered: "function",
    escaped: [
      "\\x66oo\\.bar",
      "\\x66oo\\x2dbar",
      "\\x66oo\\nbar",
      "\\(\\*\\.\\*\\)",
      "\\\\d\\x20\\\\D\\x20\\(\\?\\x3a\\)",
      "\\x42uy\\x20it\\.\\x20use\\x20it\\.\\x20break\\x20it\\.\\x20fix\\x20it\\.",
      "｡\\^･ｪ･\\^｡",
      "😊\\x20\\*_\\*\\x20\\+_\\+\\x20\\.\\.\\.\\x20👍",
      "\\x66oo\\u2028bar",
      "\\x66oo\\ud800bar",
    ],
    literal: true,
    typeError: true,
  });
});

test("base64 and hex encode/decode work and round-trip instead of failing as missing host functions", async () => {
  const content = await runScript(`
    const bytes = new Uint8Array([72, 101, 108, 108, 111, 32, 87, 111, 114, 108, 100]);
    const same = (a, b) => Array.from(a).join(",") === Array.from(b).join(",");
    const fromBase64 = Uint8Array.fromBase64("aGk=");
    const fromHex = Uint8Array.fromHex("4869");
    const whitespace = Uint8Array.fromBase64("aG\\n k=\\t");
    return {
      base64: bytes.toBase64(),
      hex: bytes.toHex(),
      fromBase64: [fromBase64.length, fromBase64[0], fromBase64[1]],
      fromHex: [fromHex.length, fromHex[0], fromHex[1]],
      roundTripBase64: same(Uint8Array.fromBase64(bytes.toBase64()), bytes),
      roundTripHex: same(Uint8Array.fromHex(bytes.toHex()), bytes),
      whitespace: [whitespace.length, whitespace[0], whitespace[1]],
      unpadded: Uint8Array.fromBase64("aGk").length,
      empty: [new Uint8Array().toBase64(), new Uint8Array().toHex(), Uint8Array.fromBase64("").length, Uint8Array.fromHex("").length],
      oneByte: new Uint8Array([72]).toBase64(),
      twoBytes: new Uint8Array([72, 105]).toBase64(),
      oneByteHex: new Uint8Array([15]).toHex(),
    };
  `);
  assert.deepEqual(JSON.parse(content), {
    base64: "SGVsbG8gV29ybGQ=",
    hex: "48656c6c6f20576f726c64",
    fromBase64: [2, 104, 105],
    fromHex: [2, 72, 105],
    roundTripBase64: true,
    roundTripHex: true,
    whitespace: [2, 104, 105],
    unpadded: 2,
    empty: ["", "", 0, 0],
    oneByte: "SA==",
    twoBytes: "SGk=",
    oneByteHex: "0f",
  });
});

test("only invalid base64/hex input is a SyntaxError; wrong argument types stay TypeErrors", async () => {
  const content = await runScript(`
    const attempt = (run) => {
      try {
        run();
        return "ok";
      } catch (error) {
        return error.name + ": " + error.message;
      }
    };
    return {
      base64: attempt(() => Uint8Array.fromBase64("aGk$")),
      hexOdd: attempt(() => Uint8Array.fromHex("486")),
      hexChar: attempt(() => Uint8Array.fromHex("zz")),
      base64Partial: attempt(() => Uint8Array.fromBase64("a")),
      base64Padding: attempt(() => Uint8Array.fromBase64("aG=")),
      typeBase64: attempt(() => Uint8Array.fromBase64(1)),
      typeHex: attempt(() => Uint8Array.fromHex(null)),
    };
  `);
  const result = JSON.parse(content);
  for (const name of [
    "base64",
    "hexOdd",
    "hexChar",
    "base64Partial",
    "base64Padding",
  ]) {
    assert.match(result[name], /^SyntaxError: /, name);
  }
  for (const name of ["typeBase64", "typeHex"]) {
    assert.match(result[name], /^TypeError: /, name);
  }
  assert.ok(!content.includes("is not a function"), content);
});

test("base64/hex outputs stay within the sandbox array and string limits", async () => {
  const content = await runScript(`
    const attempt = (run) => {
      try {
        run();
        return "ok";
      } catch (error) {
        return error.name;
      }
    };
    return {
      bytes: attempt(() => Uint8Array.fromBase64("A".repeat(14000000))),
      text: attempt(() => new Uint8Array(9000000).toHex()),
    };
  `);
  assert.deepEqual(JSON.parse(content), {
    bytes: "RangeError",
    text: "RangeError",
  });
});
