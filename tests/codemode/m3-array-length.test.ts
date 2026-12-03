// Regression for M3: Code Mode arrays enforced MAX_ARRAY_LENGTH only in the
// `length` setter, so an index write (`a[k] = v`) could grow an array to any
// JS array index and exhaust host memory. Every write that grows an array
// past the limit must fail with the same RangeError as `a.length = n`, in
// both VM write paths, while in-bounds writes, overwrites, and Bytes stay
// unaffected.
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
  const dir = mkdtempSync(join(tmpdir(), "cm-m3-"));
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

const INVALID_LENGTH =
  /^Code Mode failed \(ExecutionFailure\): RangeError: Invalid array length/;

async function assertInvalidLength(code: string): Promise<void> {
  assert.match(await runScript(code), INVALID_LENGTH, code);
}

test("index writes past MAX_ARRAY_LENGTH fail like the length setter", async () => {
  // One past the limit, the largest JS array index (numeric and string key),
  // and the length setter for parity.
  await assertInvalidLength("const a = []; a[10000001] = 1; return a.length;");
  await assertInvalidLength(
    "const a = []; a[4294967294] = 1; return a.length;",
  );
  await assertInvalidLength(
    'const a = []; a["4294967294"] = 1; return a.length;',
  );
  await assertInvalidLength(
    "const a = []; a.length = 10000001; return a.length;",
  );
});

test("the last in-bounds index is allowed and the next one is not", async () => {
  assert.equal(
    await runScript(
      "const a = []; a[9999999] = 1; return [a.length, a[9999999]];",
    ),
    "[10000000,1]",
  );
  await assertInvalidLength("const a = []; a[10000000] = 1; return a.length;");
});

test("the VM fast path stops pushing at MAX_ARRAY_LENGTH", async () => {
  // a.length = MAX-1 then a[MAX-1] takes Op.PUT_ELEM's push shortcut.
  assert.equal(
    await runScript(
      "const a = []; a.length = 9999999; a[9999999] = 7; return [a.length, a[9999999]];",
    ),
    "[10000000,7]",
  );
  // a.length = MAX then a[MAX] must fall through to the checked write.
  await assertInvalidLength(
    "const a = []; a.length = 10000000; a[10000000] = 7; return a.length;",
  );
});

test("overwriting existing elements and filling holes is unaffected", async () => {
  assert.equal(
    await runScript(
      "const a = []; a[0] = 1; a[0] = 2; return [a.length, a[0]];",
    ),
    "[1,2]",
  );
  assert.equal(
    await runScript(
      "const a = []; a[5] = 1; a[5] = 2; return [a.length, a[5]];",
    ),
    "[6,2]",
  );
  assert.equal(
    await runScript(
      "const a = []; a.length = 10; a[5] = 1; return [a.length, a[5]];",
    ),
    "[10,1]",
  );
});

test("length shrink and grow within the limit still work", async () => {
  assert.equal(
    await runScript(
      "const a = [1, 2, 3]; a.length = 2; const shrunk = a.length; a[5] = 6; const grown = a.length; a.length = 10; return [shrunk, grown, a.length, a[5]];",
    ),
    "[2,6,10,6]",
  );
});

test("Bytes writes are unaffected", async () => {
  assert.equal(
    await runScript(
      "const b = new Uint8Array(2); b[10000001] = 1; b[1] = 7; return [b.length, b[0], b[1]];",
    ),
    "[2,0,7]",
  );
});
