import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import type { ModelRequest } from "../../dist/types.js";

test("runtime system prompt carries self-reference and follows setWorkspace", async () => {
  const dir1 = mkdtempSync(join(tmpdir(), "selfref-a-"));
  const dir2 = mkdtempSync(join(tmpdir(), "selfref-b-"));
  const seen: string[] = [];
  const provider = new FakeProvider([], {
    respond: (request: ModelRequest) => {
      seen.push(
        request.messages
          .map((m) => (typeof m.content === "string" ? m.content : ""))
          .join("\n"),
      );
      return { text: "ok" };
    },
  });
  const runtime = new AgentRuntime({ provider, workspace: dir1, tools: [] });
  const session = new InMemorySession("s1", dir1);
  await runtime.runAgentTurn("hi", session, new AbortController().signal);
  assert.match(seen[0], /Atom-lite self-reference/);
  assert.match(
    seen[0],
    new RegExp(`Workspace: ${dir1.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  );

  runtime.setWorkspace(dir2);
  await runtime.runAgentTurn("hi again", session, new AbortController().signal);
  assert.match(seen[1], /Atom-lite self-reference/);
  assert.ok(seen[1].includes(`Workspace: ${dir2}`), seen[1]);
  assert.ok(!seen[1].includes(`Workspace: ${dir1}`), seen[1]);
});
