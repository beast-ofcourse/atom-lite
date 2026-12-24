import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { McpManager, parsePromptArgs } from "../../dist/mcp/manager.js";
import { McpServerConfigSchema } from "../../dist/config/schema.js";
import { createMcpResourceTools } from "../../dist/mcp/tools.js";
import { ToolExecutor } from "../../dist/runtime/tool-executor.js";

function makeFactory(state: any, transports: Map<string, any>) {
  class FakeTransport {
    name: string;
    handlers: any;
    sent: any[] = [];
    constructor(name: string) {
      this.name = name;
      transports.set(name, this);
    }
    setHandlers(h: any) {
      this.handlers = h;
    }
    async start() {}
    send(msg: any) {
      this.sent.push(msg);
      const s = state.servers[this.name];
      const reply = (result: unknown) =>
        queueMicrotask(() =>
          this.handlers.onMessage({ jsonrpc: "2.0", id: msg.id, result }),
        );
      if (msg.method === "initialize") {
        reply({
          protocolVersion: "2025-06-18",
          capabilities: s.capabilities ?? {},
          serverInfo: { name: this.name },
        });
      } else if (msg.method === "tools/list") {
        reply({ tools: s.tools ?? [] });
      } else if (msg.method === "resources/list") {
        if (s.failResources) {
          queueMicrotask(() =>
            this.handlers.onMessage({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: "no resources" },
            }),
          );
        } else reply({ resources: s.resources ?? [] });
      } else if (msg.method === "resources/templates/list") {
        reply({ resourceTemplates: s.templates ?? [] });
      } else if (msg.method === "resources/read") {
        reply(s.readResult ?? { contents: [] });
      } else if (msg.method === "prompts/list") {
        reply({ prompts: s.prompts ?? [] });
      } else if (msg.method === "prompts/get") {
        s.lastPromptGet = msg.params;
        reply(s.promptResult ?? { messages: [] });
      }
    }
    emitNotification(method: string) {
      queueMicrotask(() =>
        this.handlers?.onMessage({ jsonrpc: "2.0", method, params: {} }),
      );
    }
    async close() {}
    stderrText() {
      return "";
    }
  }
  return (name: string) => new FakeTransport(name);
}

function cfg() {
  return McpServerConfigSchema.parse({
    command: "fake",
    startupTimeoutMs: 1000,
    callTimeoutMs: 1000,
  });
}

const tick = () => new Promise((r) => setTimeout(r, 25));
const ctx = () => ({ workspace: "/tmp", signal: new AbortController().signal });

test("resources and templates list across servers and for one server", async () => {
  const state = {
    servers: {
      docs: {
        capabilities: { resources: {}, prompts: {} },
        tools: [{ name: "t" }],
        resources: [
          {
            uri: "docs://intro",
            name: "Intro",
            description: "Intro doc",
            mimeType: "text/plain",
          },
        ],
        templates: [
          {
            uriTemplate: "docs://item/{id}",
            name: "Item",
            mimeType: "application/json",
          },
        ],
        readResult: {
          contents: [
            { uri: "docs://intro", mimeType: "text/plain", text: "hello doc" },
          ],
        },
      },
      plain: { capabilities: {}, tools: [{ name: "t" }] },
    },
  };
  const transports = new Map();
  const manager = new McpManager({
    servers: { docs: cfg(), plain: cfg() },
    transportFactory: makeFactory(state, transports),
  });
  await manager.syncTools();

  const all = manager.resources();
  assert.equal(all.length, 2);
  assert.equal(all[0].uri, "docs://intro");
  assert.equal(all[0].server, "docs");
  assert.equal(all[1].uriTemplate, "docs://item/{id}");
  assert.equal(manager.resources("docs").length, 2);
  assert.throws(
    () => manager.resources("plain"),
    /does not advertise resources/,
  );

  const [listTool, readTool] = createMcpResourceTools(manager);
  assert.equal(listTool.annotations?.readOnlyHint, true);
  const listed = await listTool.execute(
    { id: "1", name: listTool.definition.name, arguments: {} },
    ctx() as any,
  );
  assert.match(listed.content, /docs:\/\/intro/);
  assert.match(listed.content, /Intro/);

  const read = await readTool.execute(
    {
      id: "2",
      name: readTool.definition.name,
      arguments: { server: "docs", uri: "docs://intro" },
    },
    ctx() as any,
  );
  assert.equal(read.content, "hello doc");

  const incapable = await readTool.execute(
    {
      id: "3",
      name: readTool.definition.name,
      arguments: { server: "plain", uri: "x://y" },
    },
    ctx() as any,
  );
  assert.equal(capableIsError(incapable), true);
  assert.match(incapable.content, /does not advertise resources/);
  await manager.close();

  function capableIsError(result: { isError?: boolean }): boolean {
    return result.isError === true;
  }
});

test("binary resource reads save to a file with matching bytes", async () => {
  const blob = Buffer.from([9, 8, 7]).toString("base64");
  const state = {
    servers: {
      docs: {
        capabilities: { resources: {} },
        tools: [{ name: "t" }],
        resources: [
          { uri: "docs://blob", mimeType: "application/octet-stream" },
        ],
        readResult: {
          contents: [
            { uri: "docs://blob", mimeType: "application/octet-stream", blob },
          ],
        },
      },
    },
  };
  const manager = new McpManager({
    servers: { docs: cfg() },
    transportFactory: makeFactory(state, new Map()),
  });
  await manager.syncTools();
  const [, readTool] = createMcpResourceTools(manager);
  const res = await readTool.execute(
    {
      id: "1",
      name: readTool.definition.name,
      arguments: { server: "docs", uri: "docs://blob" },
    },
    ctx() as any,
  );
  const match = res.content.match(/saved to (\S+) \((\d+) bytes\)/);
  assert.ok(match, res.content);
  assert.equal(match[2], "3");
  assert.ok(existsSync(match[1]));
  assert.deepEqual([...readFileSync(match[1])], [9, 8, 7]);
  await manager.close();
});

test("resource tools obey plan mode and persona permissions through the executor", async () => {
  const state = {
    servers: {
      docs: {
        capabilities: { resources: {} },
        tools: [{ name: "t" }],
        resources: [{ uri: "docs://intro", mimeType: "text/plain" }],
      },
    },
  };
  const manager = new McpManager({
    servers: { docs: cfg() },
    transportFactory: makeFactory(state, new Map()),
  });
  await manager.syncTools();
  const [listTool] = createMcpResourceTools(manager);
  const executor = new ToolExecutor();
  const toolMap = new Map([[listTool.definition.name, listTool]]);
  const base = {
    workspace: "/tmp",
    toolMap,
    mode: "plan" as const,
  };
  const planned = await executor.run(
    [{ id: "1", name: "list_mcp_resources", arguments: {} }],
    { ...base, signal: new AbortController().signal } as any,
    new AbortController().signal,
  );
  assert.notEqual(planned[0].isError, true);

  const denied = await executor.run(
    [{ id: "2", name: "list_mcp_resources", arguments: {} }],
    {
      ...base,
      mode: "yolo",
      signal: new AbortController().signal,
      agentPermissions: { list_mcp_resources: { "*": "deny" } },
    } as any,
    new AbortController().signal,
  );
  assert.equal(denied[0].isError, true);
  assert.match(denied[0].content, /PERSONA_PERMISSION_DENIED/);
  await manager.close();
});

test("resources refresh on resources/list_changed without reconnecting", async () => {
  const state = {
    servers: {
      docs: {
        capabilities: { resources: {} },
        tools: [{ name: "t" }],
        resources: [{ uri: "docs://old", mimeType: "text/plain" }],
      },
    },
  };
  const transports = new Map();
  const manager = new McpManager({
    servers: { docs: cfg() },
    transportFactory: makeFactory(state, transports),
  });
  await manager.syncTools();
  assert.equal(manager.resources().length, 1);
  state.servers.docs.resources = [
    { uri: "docs://new", mimeType: "text/plain" },
    { uri: "docs://newer", mimeType: "text/plain" },
  ];
  transports
    .get("docs")
    .emitNotification("notifications/resources/list_changed");
  await tick();
  assert.deepEqual(
    manager.resources().map((r) => r.uri),
    ["docs://new", "docs://newer"],
  );
  await manager.close();
});

test("prompts become commands with declared arguments and quoted values", async () => {
  const state = {
    servers: {
      greeter: {
        capabilities: { prompts: {} },
        tools: [{ name: "t" }],
        prompts: [
          {
            name: "say hello",
            description: "Say hello",
            arguments: [{ name: "who" }, { name: "punct" }],
          },
        ],
        promptResult: {
          messages: [
            {
              role: "user",
              content: { type: "text", text: "Hello Ada Lovelace!" },
            },
            {
              role: "assistant",
              content: { type: "image", mimeType: "image/png", data: "AAAA" },
            },
          ],
        },
      },
    },
  };
  const manager = new McpManager({
    servers: { greeter: cfg() },
    transportFactory: makeFactory(state, new Map()),
  });
  await manager.syncTools();
  const prompts = manager.prompts();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].commandName, "greeter:say_hello");
  assert.equal(prompts[0].description, "Say hello");
  assert.deepEqual(
    prompts[0].arguments.map((a) => a.name),
    ["who", "punct"],
  );

  const text = await manager.invokePromptCommand(
    "greeter",
    "say hello",
    `"Ada Lovelace" !`,
  );
  assert.deepEqual(state.servers.greeter.lastPromptGet.arguments, {
    who: "Ada Lovelace",
    punct: "!",
  });
  assert.match(text, /Hello Ada Lovelace!/);
  assert.match(text, /\[image message\]/);

  const missing = await manager.invokePromptCommand(
    "greeter",
    "say hello",
    "Ada",
  );
  assert.deepEqual(state.servers.greeter.lastPromptGet.arguments, {
    who: "Ada",
    punct: "",
  });
  void missing;
  await manager.close();
});

test("prompts refresh on prompts/list_changed", async () => {
  const state = {
    servers: {
      greeter: {
        capabilities: { prompts: {} },
        tools: [{ name: "t" }],
        prompts: [{ name: "one", arguments: [] }],
      },
    },
  };
  const transports = new Map();
  const manager = new McpManager({
    servers: { greeter: cfg() },
    transportFactory: makeFactory(state, transports),
  });
  await manager.syncTools();
  assert.deepEqual(
    manager.prompts().map((p) => p.commandName),
    ["greeter:one"],
  );
  state.servers.greeter.prompts = [{ name: "two", arguments: [] }];
  transports
    .get("greeter")
    .emitNotification("notifications/prompts/list_changed");
  await tick();
  assert.deepEqual(
    manager.prompts().map((p) => p.commandName),
    ["greeter:two"],
  );
  await manager.close();
});

test("parsePromptArgs preserves quoted segments", () => {
  assert.deepEqual(parsePromptArgs(`a "b c" 'd e' f`), [
    "a",
    "b c",
    "d e",
    "f",
  ]);
  assert.deepEqual(parsePromptArgs(`"unterminated`), ["unterminated"]);
  assert.deepEqual(parsePromptArgs(``), []);
});
