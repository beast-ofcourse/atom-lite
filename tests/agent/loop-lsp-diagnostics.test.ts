import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { InMemorySession } from "../../dist/sessions/store.js";
import { getDiagnostics, initLsp, shutdownLsp } from "../../dist/lsp/index.js";
import type { Tool, ToolResult } from "../../dist/tools/types.js";
import type { Message, ModelRequest } from "../../dist/types.js";

type ToolMessage = Extract<Message, { role: "tool" }>;

const FAKE_SERVER = resolve(
  process.cwd(),
  "tests/fixtures/lsp-slow-fast-server.mjs",
);
const TOTAL_DIAGNOSTICS_BUDGET_MS = 1000;
const returnedResults: ToolResult[] = [];

const writeToolStub: Tool = {
  definition: {
    name: "write",
    description: "test write",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  async execute(call) {
    const result = { toolCallId: call.id, name: "write", content: "written" };
    returnedResults.push(result);
    return result;
  },
};

test("post-batch LSP diagnostics are concurrent under one total budget", async () => {
  returnedResults.length = 0;
  const dir = mkdtempSync(join(tmpdir(), "ws-lsp-diagnostics-"));
  const fastFiles = ["fast-a.lspdiag", "fast-b.lspdiag"];
  const slowFiles = [
    "slow-a.lspdiag",
    "slow-b.lspdiag",
    "slow-c.lspdiag",
    "slow-d.lspdiag",
  ];
  const files = [...fastFiles, ...slowFiles];
  for (const file of files) writeFileSync(join(dir, file), "seed\n");

  await shutdownLsp();
  initLsp(
    {
      lsp: {
        enabled: true,
        servers: {
          fake: {
            command: "node",
            args: [FAKE_SERVER],
            extensions: [".lspdiag"],
            rootMarkers: [],
            disabled: false,
          },
        },
      },
    } as any,
    dir,
  );

  try {
    // Warm the fake server so process startup does not consume the timed turn's
    // diagnostics budget under parallel-suite load.
    const warmFile = join(dir, "warm.lspdiag");
    writeFileSync(warmFile, "seed\n");
    await getDiagnostics(warmFile);

    const requestMessages: Message[][] = [];
    let requestCount = 0;
    const provider = new FakeProvider([], {
      respond(request: ModelRequest) {
        requestMessages.push(request.messages);
        requestCount++;
        if (requestCount === 1) {
          return {
            toolCalls: files.map((file, index) => ({
              id: `w${index}`,
              name: "write",
              arguments: { path: file, content: "changed\n" },
            })),
          };
        }
        return { text: "done" };
      },
    });
    const runtime = new AgentRuntime({
      provider,
      workspace: dir,
      tools: [writeToolStub],
    });
    const session = new InMemorySession("s1", dir);

    const startedAt = Date.now();
    const result = await runtime.runAgentTurn(
      "write files",
      session,
      new AbortController().signal,
    );
    const elapsedMs = Date.now() - startedAt;

    assert.equal(result, "done");
    assert.equal(requestCount, 2);
    // The slow fixture publishes after 5000ms, so staying below it still proves
    // the shared budget bounded the batch while allowing loaded-runner slack.
    assert.ok(
      elapsedMs < TOTAL_DIAGNOSTICS_BUDGET_MS + 2000,
      `batch waited ${elapsedMs}ms for diagnostics`,
    );

    const toolMessages = session.messages.filter(
      (m): m is ToolMessage => m.role === "tool",
    );
    for (const [index, file] of files.entries()) {
      const id = `w${index}`;
      const message = toolMessages.find((m) => m.toolCallId === id);
      const returned = returnedResults.find((r) => r.toolCallId === id);
      assert.ok(message, `missing tool result ${id}`);
      assert.ok(returned, `missing returned result ${id}`);
      const addition = `\nLSP diagnostics:\n${file.includes("slow") ? "slow" : "fast"} diag ${file}`;
      if (fastFiles.includes(file)) {
        assert.ok(
          message.content.includes(addition),
          `fast diagnostics missing from ${file}: ${message.content}`,
        );
        assert.ok(
          returned.content.includes(addition),
          `fast diagnostics missing from returned result ${file}`,
        );
      } else {
        assert.ok(
          !message.content.includes(addition),
          `slow diagnostics attached to ${file}`,
        );
        assert.ok(
          !returned.content.includes(addition),
          `slow diagnostics attached to returned result ${file}`,
        );
      }
    }

    const secondRequest = requestMessages[1] ?? [];
    for (const [index, file] of fastFiles.entries()) {
      const message = secondRequest.find(
        (m): m is ToolMessage =>
          m.role === "tool" && m.toolCallId === `w${index}`,
      );
      assert.ok(message);
      assert.ok(message.content.includes(`fast diag ${file}`));
    }

    // The durable log must carry what the live turn saw: diagnostics are
    // attached before the tool result is recorded.
    const toolEvents = session.events.filter(
      (e: any) => e.type === "tool_result",
    );
    for (const [index, file] of files.entries()) {
      const id = `w${index}`;
      const event: any = toolEvents.find((e: any) => e.toolCallId === id);
      const message = toolMessages.find((m) => m.toolCallId === id);
      assert.ok(event, `missing tool result event ${id}`);
      assert.equal(
        event.content,
        message?.content,
        `session log diverged from live context for ${file}`,
      );
      assert.equal(
        event.content.includes("LSP diagnostics"),
        fastFiles.includes(file),
        `diagnostics persistence wrong for ${file}`,
      );
    }
  } finally {
    await shutdownLsp();
  }
});
