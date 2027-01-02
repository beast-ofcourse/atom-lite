import { test } from "node:test";
import assert from "node:assert/strict";
import { StdioTransport } from "../../dist/mcp/stdio-transport.js";
import { McpClient } from "../../dist/mcp/client.js";

test("a child that closes stdin reports a transport error instead of crashing", async () => {
  const transport = new StdioTransport({
    command: process.execPath,
    args: ["-e", 'require("fs").closeSync(0); setInterval(() => {}, 1000);'],
    env: {},
  } as any);
  const client = new McpClient(transport);
  try {
    await assert.rejects(
      () => client.connect({ startupTimeoutMs: 2000 }),
      (error: Error) =>
        /MCP server exited|EPIPE|stdin|not connected/i.test(error.message),
    );
    assert.match(client.lastError?.message ?? "", /EPIPE|stdin|closed/i);
  } finally {
    await client.close();
  }
});
