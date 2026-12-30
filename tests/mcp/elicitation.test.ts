import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { McpManager } from "../../dist/mcp/manager.js";
import { McpServerConfigSchema } from "../../dist/config/schema.js";
import { createMcpTools } from "../../dist/mcp/tools.js";

const WORKSPACE = mkdtempSync(join(tmpdir(), "mcp-elicit-"));

function makeFactory(handlers: {
  onCall: (api: {
    request: (method: string, params: unknown) => Promise<unknown>;
    args: Record<string, unknown>;
  }) => Promise<unknown>;
}) {
  class FakeTransport {
    handlers: any;
    nextId = 900;
    pending = new Map<number, (value: unknown) => void>();
    setHandlers(h: any) {
      this.handlers = h;
    }
    async start() {}
    request(method: string, params: unknown): Promise<unknown> {
      const id = this.nextId++;
      const promise = new Promise<unknown>((resolve) => {
        this.pending.set(id, resolve);
      });
      queueMicrotask(() =>
        this.handlers.onMessage({ jsonrpc: "2.0", id, method, params }),
      );
      return promise;
    }
    send(msg: any) {
      if (msg.id !== undefined && "result" in msg) {
        this.pending.get(msg.id)?.(msg.result);
        this.pending.delete(msg.id);
        return;
      }
      if (msg.id !== undefined && "error" in msg) {
        this.pending.get(msg.id)?.({ error: msg.error });
        this.pending.delete(msg.id);
        return;
      }
      if (msg.method === "initialize") {
        queueMicrotask(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "srv" },
            },
          }),
        );
      } else if (msg.method === "tools/list") {
        queueMicrotask(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "act" }] },
          }),
        );
      } else if (msg.method === "tools/call") {
        void (async () => {
          const value = await handlers.onCall({
            request: (method, params) => this.request(method, params),
            args: (msg.params?.arguments ?? {}) as Record<string, unknown>,
          });
          queueMicrotask(() =>
            this.handlers.onMessage({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [
                  {
                    type: "text",
                    text:
                      typeof value === "string" ? value : JSON.stringify(value),
                  },
                ],
              },
            }),
          );
        })();
      }
    }
    async close() {}
    stderrText() {
      return "";
    }
  }
  return () => new FakeTransport();
}

function cfg() {
  return McpServerConfigSchema.parse({
    command: "fake",
    startupTimeoutMs: 2000,
    callTimeoutMs: 5000,
  });
}

async function connected(onCall: any, extra: Record<string, unknown> = {}) {
  const manager = new McpManager({
    servers: { srv: cfg() },
    transportFactory: makeFactory({ onCall }),
    workspace: WORKSPACE,
    ...extra,
  });
  await manager.syncTools();
  return manager;
}

const formRequest = (message: string) => ({
  mode: "form",
  message,
  requestedSchema: {
    type: "object",
    properties: {
      name: { type: "string", title: "Name" },
      color: { title: "Color", enum: ["red", "blue"] },
      tags: { type: "array", title: "Tags", items: { enum: ["a", "b"] } },
    },
    required: ["name"],
  },
});

test("form elicitation answers map back with typed values", async () => {
  const manager = await connected(async ({ request }) => {
    return request("elicitation/create", formRequest("Who are you?"));
  });
  const result: any = await manager.callTool(
    "srv",
    "act",
    {},
    {
      questions: {
        nonInteractive: false,
        handler: async () => ({
          status: "answered",
          answers: [["Ada"], ["red"], ["a", "b"]],
        }),
      } as any,
    },
  );
  const elicitation = JSON.parse(result.content[0].text);
  assert.equal(elicitation.action, "accept");
  assert.deepEqual(elicitation.content, {
    name: "Ada",
    color: "red",
    tags: ["a", "b"],
  });
  await manager.close();
});

test("dismissal declines and non-interactive clients decline immediately", async () => {
  const manager = await connected(async ({ request }) => {
    return request("elicitation/create", formRequest("Who?"));
  });
  const dismissed: any = await manager.callTool(
    "srv",
    "act",
    {},
    {
      questions: {
        nonInteractive: false,
        handler: async () => ({ status: "cancelled" }),
      } as any,
    },
  );
  assert.deepEqual(JSON.parse(dismissed.content[0].text), {
    action: "decline",
  });

  const headless: any = await manager.callTool("srv", "act", {}, {});
  assert.deepEqual(JSON.parse(headless.content[0].text), { action: "decline" });
  await manager.close();
});

test("aborting a call cancels a pending elicitation", async () => {
  let elicitationResult: unknown;
  const manager = await connected(async ({ request }) => {
    elicitationResult = await request(
      "elicitation/create",
      formRequest("Who?"),
    );
    return { content: [{ type: "text", text: "continued" }] };
  });
  const controller = new AbortController();
  const pending = manager.callTool(
    "srv",
    "act",
    {},
    {
      signal: controller.signal,
      questions: {
        nonInteractive: false,
        handler: () => new Promise(() => {}),
      } as any,
    },
  );
  setTimeout(() => controller.abort(), 30);
  // The turn aborts, but the server still receives the cancel result.
  await assert.rejects(pending, /USER_CANCELLED/);
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(elicitationResult, { action: "cancel" });
  await manager.close();
});

test("URL elicitation shows the URL and opens only on confirmation", async () => {
  const opened: string[] = [];
  const manager = await connected(
    async ({ request }) =>
      request("elicitation/create", {
        mode: "url",
        message: "Authorize at this URL",
        url: "https://example.com/oauth/consent",
      }),
    { elicitationOpenUrl: (url: string) => void opened.push(url) },
  );
  const confirmed: any = await manager.callTool(
    "srv",
    "act",
    {},
    {
      questions: {
        nonInteractive: false,
        handler: async (req: any) => {
          assert.match(JSON.stringify(req), /example\.com\/oauth\/consent/);
          return { status: "answered", answers: [["Open URL"]] };
        },
      } as any,
    },
  );
  assert.equal(JSON.parse(confirmed.content[0].text).action, "accept");
  assert.deepEqual(opened, ["https://example.com/oauth/consent"]);

  const declined: any = await manager.callTool(
    "srv",
    "act",
    {},
    {
      questions: {
        nonInteractive: false,
        handler: async () => ({ status: "cancelled" }),
      } as any,
    },
  );
  assert.equal(JSON.parse(declined.content[0].text).action, "decline");
  assert.equal(opened.length, 1);
  await manager.close();
});

test("concurrent calls each receive their own elicitation answers", async () => {
  const manager = await connected(async ({ request, args }) => {
    return request(
      "elicitation/create",
      formRequest(`tag:${String(args.tag)}`),
    );
  });
  const handler = async (req: any) => {
    const text = JSON.stringify(req);
    const tag = /tag:(\w+)/.exec(text)?.[1] ?? "?";
    return { status: "answered", answers: [[tag], ["blue"], []] };
  };
  const questions = { nonInteractive: false, handler } as any;
  const first = manager.callTool("srv", "act", { tag: "first" }, { questions });
  await new Promise((r) => setTimeout(r, 10));
  const second = manager.callTool(
    "srv",
    "act",
    { tag: "second" },
    { questions },
  );
  const [a, b] = (await Promise.all([first, second])) as any[];
  assert.equal(JSON.parse((a as any).content[0].text).content.name, "first");
  assert.equal(JSON.parse((b as any).content[0].text).content.name, "second");
  await manager.close();
});

test("roots/list returns the workspace and sampling is rejected", async () => {
  const manager = await connected(async ({ request, args }) => {
    if (args.kind === "roots") return request("roots/list", {});
    return request("sampling/createMessage", {
      messages: [],
      maxTokens: 10,
    });
  });
  const roots: any = await manager.callTool(
    "srv",
    "act",
    { kind: "roots" },
    {},
  );
  const parsed = JSON.parse(roots.content[0].text);
  assert.equal(parsed.roots[0].uri, pathToFileURL(WORKSPACE).href);

  const sampling: any = await manager.callTool(
    "srv",
    "act",
    { kind: "sampling" },
    {},
  );
  const rejected = JSON.parse(sampling.content[0].text);
  assert.equal(rejected.error.code, -32601);
  await manager.close();
});

test("elicitation survives an expired-session reconnect during the same call", async () => {
  let callCount = 0;
  let asked = 0;
  class RecoveringTransport {
    handlers: any;
    nextId = 900;
    pending = new Map<number, (value: unknown) => void>();
    setHandlers(handlers: any) {
      this.handlers = handlers;
    }
    async start() {}
    request(method: string, params: unknown): Promise<unknown> {
      const id = this.nextId++;
      const promise = new Promise<unknown>((resolve) => {
        this.pending.set(id, resolve);
      });
      queueMicrotask(() =>
        this.handlers.onMessage({ jsonrpc: "2.0", id, method, params }),
      );
      return promise;
    }
    send(msg: any) {
      if (msg.id !== undefined && "result" in msg) {
        this.pending.get(msg.id)?.(msg.result);
        this.pending.delete(msg.id);
        return;
      }
      if (msg.id !== undefined && "error" in msg) {
        this.pending.get(msg.id)?.({ error: msg.error });
        this.pending.delete(msg.id);
        return;
      }
      const reply = (payload: unknown) =>
        queueMicrotask(() =>
          this.handlers.onMessage({
            jsonrpc: "2.0",
            id: msg.id,
            ...(payload as object),
          }),
        );
      if (msg.method === "initialize") {
        reply({
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "srv" },
          },
        });
      } else if (msg.method === "tools/list") {
        reply({ result: { tools: [{ name: "act" }] } });
      } else if (msg.method === "tools/call") {
        callCount++;
        if (callCount === 1) {
          reply({ error: { code: 404, message: "session expired" } });
          return;
        }
        void (async () => {
          const value = await this.request("elicitation/create", {
            mode: "form",
            message: "Who?",
            requestedSchema: {
              type: "object",
              properties: { name: { type: "string", title: "Name" } },
            },
          });
          reply({
            result: {
              content: [{ type: "text", text: JSON.stringify(value) }],
            },
          });
        })();
      }
    }
    async close() {}
    stderrText() {
      return "";
    }
  }
  const manager = new McpManager({
    servers: {
      srv: McpServerConfigSchema.parse({
        url: "https://mcp.example.test/mcp",
        protocol: "legacy",
        oauth: false,
        startupTimeoutMs: 2000,
        callTimeoutMs: 5000,
      }),
    },
    transportFactory: () => new RecoveringTransport() as any,
    workspace: WORKSPACE,
  });
  try {
    await manager.syncTools();
    const result: any = await manager.callTool(
      "srv",
      "act",
      {},
      {
        questions: {
          nonInteractive: false,
          handler: async () => {
            asked++;
            return { status: "answered", answers: [["Ada"]] };
          },
        } as any,
      },
    );
    assert.equal(callCount, 2);
    assert.equal(asked, 1);
    const elicitation = JSON.parse(result.content[0].text);
    assert.equal(elicitation.action, "accept");
    assert.equal(elicitation.content.name, "Ada");
  } finally {
    await manager.close();
  }
});

test("elicitation flows through McpTool.execute with the tool context", async () => {
  const manager = await connected(async ({ request }) => {
    return request("elicitation/create", formRequest("Who?"));
  });
  const [tool] = createMcpTools(manager);
  const res = await tool.execute(
    { id: "1", name: tool.definition.name, arguments: {} },
    {
      workspace: WORKSPACE,
      signal: new AbortController().signal,
      questions: {
        nonInteractive: false,
        handler: async () => ({
          status: "answered",
          answers: [["Grace"], ["blue"], ["b"]],
        }),
      },
    } as any,
  );
  assert.equal(res.isError, false);
  const elicitation = JSON.parse(res.content);
  assert.deepEqual(elicitation.content, {
    name: "Grace",
    color: "blue",
    tags: ["b"],
  });
  await manager.close();
});
