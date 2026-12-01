import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createProvider } from "../../dist/providers/factory.js";
import { rewritePrompt } from "../../dist/prompt-rewrite.js";

function startStub(): Promise<{
  server: Server;
  port: number;
  requests: any[];
}> {
  const requests: any[] = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        requests.push({ url: req.url, body: body ? JSON.parse(body) : null });
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: "cmpl-1",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "Clean engineered prompt.",
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
      });
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        port: (server.address() as AddressInfo).port,
        requests,
      });
    });
  });
}

test("end-to-end rewrite through a real OpenAI-compatible provider", async () => {
  const { server, port, requests } = await startStub();
  try {
    const config: any = {
      defaultProvider: "kilo",
      providers: {
        kilo: {
          type: "openai-compatible",
          baseUrl: `http://127.0.0.1:${port}/v1`,
          model: "kilo-auto/free",
        },
      },
    };
    const provider = createProvider(config, "kilo", "kilo-auto/free");
    const out = await rewritePrompt(
      "do the thing pls",
      provider,
      "kilo-auto/free",
    );
    assert.equal(out, "Clean engineered prompt.");
    assert.ok(requests.length >= 1);
    const req = requests[requests.length - 1];
    assert.match(req.url, /chat\/completions/);
    assert.equal(req.body.model, "kilo-auto/free");
    assert.equal(req.body.messages[0].role, "system");
    assert.equal(req.body.messages[1].role, "user");
    assert.equal(req.body.messages[1].content, "do the thing pls");
    assert.ok(!req.body.tools || req.body.tools.length === 0);
  } finally {
    server.close();
  }
});

test("shift+tab key id matches pi-tui shift+tab sequence", async () => {
  const { matchesKey, Key } = await import("@earendil-works/pi-tui");
  assert.equal(matchesKey("\x1b[Z", Key.shift("tab")), true);
  assert.equal(matchesKey("\t", Key.shift("tab")), false);
  assert.equal(matchesKey("\t", Key.tab), true);
  assert.equal(matchesKey("\x1b[Z", Key.tab), false);
});
