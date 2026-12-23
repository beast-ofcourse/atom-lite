// E2E: the real CLI against a stub OpenAI-compatible provider and a real MCP
// stdio fixture proves MCP exposure/toolExposure and runtime.toolSearch reach
// the provider request, and that tool_search activates a deferred tool for the
// next call:
//   mcpServers.app.exposure=deferred + toolExposure.alpha=direct
//   -> request 1 declares tool_search and mcp__app__alpha, not beta/gamma
//   -> tool_search("beta") loads mcp__app__beta
//   -> request 2 declares mcp__app__beta and its tools/call succeeds.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
const servers: Server[] = [];

after(async () => {
  await Promise.all(
    servers.map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

interface CapturedRequest {
  tools?: Array<{ function?: { name?: string } }>;
  messages?: Array<{
    role?: string;
    content?: unknown;
    tool_call_id?: string;
  }>;
}

type SseChunk = Record<string, unknown>;

function sseToolCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
): SseChunk[] {
  return [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id,
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
        },
      ],
    },
  ];
}

function sseFinal(text: string): SseChunk[] {
  return [{ choices: [{ delta: { content: text } }] }];
}

async function startStubProvider(): Promise<{
  port: number;
  requests: CapturedRequest[];
  setResponder: (responder: (requestNumber: number) => SseChunk[]) => void;
}> {
  const requests: CapturedRequest[] = [];
  let responder: (requestNumber: number) => SseChunk[] = () => sseFinal("ok");
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (
      req.method === "POST" &&
      (req.url ?? "").endsWith("/chat/completions")
    ) {
      const body = JSON.parse(
        Buffer.concat(chunks).toString("utf8"),
      ) as CapturedRequest;
      requests.push(body);
      const payload = responder(requests.length);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const chunk of payload) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {} }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    port: address.port,
    requests,
    setResponder: (next) => {
      responder = next;
    },
  };
}

interface Workspace {
  root: string;
  home: string;
  configHome: string;
  agentDir: string;
  project: string;
  configPath: string;
}

function createWorkspace(config: Record<string, unknown>): Workspace {
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-tool-search-"));
  roots.push(root);
  const home = join(root, "home");
  const configHome = join(root, "config");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  const userConfigDir = join(configHome, "atom-lite");
  for (const dir of [home, configHome, agentDir, project, userConfigDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const configPath = join(userConfigDir, "config.json");
  writeFileSync(configPath, JSON.stringify(config));
  return { root, home, configHome, agentDir, project, configPath };
}

function providerConfig(port: number): Record<string, unknown> {
  return {
    defaultProvider: "stub",
    providers: {
      stub: {
        type: "openai-compatible",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: "e2e-model",
        apiKey: "e2e-key",
      },
    },
  };
}

async function runCli(
  ws: Workspace,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [join(process.cwd(), "dist", "cli", "main.js"), ...args],
      {
        cwd: ws.project,
        env: {
          ...process.env,
          ATOM_LITE_TELEMETRY: "0",
          HOME: ws.home,
          XDG_CONFIG_HOME: ws.configHome,
          PI_CODING_AGENT_DIR: ws.agentDir,
          NO_COLOR: "1",
        },
        encoding: "utf8",
        timeout: 30000,
        killSignal: "SIGKILL",
      },
    );
    return { stdout, stderr };
  } catch (error: unknown) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    throw new Error(
      `CLI failed: ${e.message}\nstdout: ${e.stdout ?? ""}\nstderr: ${e.stderr ?? ""}`,
    );
  }
}

function toolNames(request: CapturedRequest): string[] {
  return (request.tools ?? [])
    .map((tool) => tool.function?.name)
    .filter((name): name is string => typeof name === "string");
}

function messageText(message: { content?: unknown }): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part: { type?: string; text?: string }) =>
      part?.type === "text" ? (part.text ?? "") : "",
    )
    .join("");
}

function mcpServerListMessages(request: CapturedRequest): string[] {
  return (request.messages ?? [])
    .filter((message) => message.role === "system")
    .map(messageText)
    .filter((text) => text.startsWith("MCP servers:"));
}

function findToolResult(request: CapturedRequest, toolCallId: string) {
  return (request.messages ?? []).find(
    (message) => message.role === "tool" && message.tool_call_id === toolCallId,
  );
}

const MCP_FIXTURE_SOURCE = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const instructions = process.argv[2] ?? "App tools server\\nsecond line";
const pidFile = process.argv[3];
if (pidFile) {
  writeFileSync(pidFile, String(process.pid), "utf8");
}
const tools = [
  {
    name: "alpha",
    description: "Alpha tool: inspects a target.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target to inspect" },
      },
    },
  },
  {
    name: "beta",
    description: "Beta tool: summarizes documents.",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", description: "Summary format" },
      },
    },
  },
  {
    name: "gamma",
    description: "Gamma tool: archives files.",
    inputSchema: { type: "object", properties: {} },
  },
];
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.method === "initialize") {
      respond(msg.id, {
        protocolVersion: "2025-06-18",
        capabilities: {},
        serverInfo: { name: "app-tools" },
        instructions,
      });
    } else if (msg.method === "notifications/initialized") {
      // notification: no response
    } else if (msg.method === "tools/list") {
      respond(msg.id, { tools });
    } else if (msg.method === "tools/call") {
      respond(msg.id, {
        content: [{ type: "text", text: "called:" + msg.params.name }],
        isError: false,
      });
    } else if (msg.id !== undefined) {
      respond(msg.id, {}, true);
    }
  }
});
function respond(id, result, isError = false) {
  const msg = isError
    ? { jsonrpc: "2.0", id, error: { code: -32601, message: "not found" } }
    : { jsonrpc: "2.0", id, result };
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
process.stdin.resume();
`;

test("deferred MCP exposure and toolExposure drive tool_search end to end", async () => {
  const stub = await startStubProvider();
  const ws = createWorkspace({});
  const fixturePath = join(ws.project, "app-tools-mcp.mjs");
  const pidFile = join(ws.project, "app-tools-mcp.pid");
  writeFileSync(fixturePath, MCP_FIXTURE_SOURCE);
  writeFileSync(
    ws.configPath,
    JSON.stringify({
      ...providerConfig(stub.port),
      mcpServers: {
        app: {
          command: process.execPath,
          args: [fixturePath, "App tools server\nsecond line", pidFile],
          description: "App MCP",
          exposure: "deferred",
          toolExposure: { alpha: "direct" },
        },
      },
    }),
  );
  stub.setResponder((requestNumber) => {
    if (requestNumber === 1) {
      return sseToolCall("call_search_1", "tool_search", { query: "beta" });
    }
    if (requestNumber === 2) {
      return sseToolCall("call_beta_2", "mcp__app__beta", {});
    }
    return sseFinal("SEARCH-E2E-OK");
  });

  const { stdout } = await runCli(ws, [
    "--json",
    "--no-session",
    "find and use beta",
  ]);
  assert.ok(stdout.includes("SEARCH-E2E-OK"), stdout);
  const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}");
  assert.equal(parsed.result, "SEARCH-E2E-OK");

  assert.equal(
    stub.requests.length,
    3,
    "the tool round-trips produce three provider requests",
  );
  const first = stub.requests[0]!;
  const second = stub.requests[1]!;
  const third = stub.requests[2]!;

  const firstTools = toolNames(first);
  assert.ok(
    firstTools.includes("tool_search"),
    `missing tool_search on request 1: ${firstTools}`,
  );
  assert.ok(
    firstTools.includes("mcp__app__alpha"),
    `toolExposure direct alpha missing on request 1: ${firstTools}`,
  );
  assert.ok(
    !firstTools.includes("mcp__app__beta"),
    `deferred beta leaked on request 1: ${firstTools}`,
  );
  assert.ok(
    !firstTools.includes("mcp__app__gamma"),
    `deferred gamma leaked on request 1: ${firstTools}`,
  );

  const firstLast = first.messages?.at(-1);
  assert.equal(firstLast?.role, "system");
  assert.equal(
    messageText(firstLast ?? {}),
    "MCP servers:\n- mcp__app (tool_search): App MCP.",
  );
  assert.deepEqual(mcpServerListMessages(first), [
    "MCP servers:\n- mcp__app (tool_search): App MCP.",
  ]);

  const secondTools = toolNames(second);
  assert.ok(
    secondTools.includes("mcp__app__beta"),
    `tool_search did not load beta for request 2: ${secondTools}`,
  );
  assert.ok(
    !secondTools.includes("mcp__app__gamma"),
    `deferred gamma leaked on request 2: ${secondTools}`,
  );

  const searchResult = findToolResult(second, "call_search_1");
  assert.ok(searchResult, "the tool_search result is sent on request 2");
  const searchResultText = messageText(searchResult);
  assert.ok(
    searchResultText.includes(
      "Loaded 1 tool(s). They are available from your next call:",
    ),
    searchResultText,
  );
  assert.ok(
    searchResultText.includes(
      "- mcp__app__beta: Beta tool: summarizes documents.",
    ),
    searchResultText,
  );

  const betaResult = findToolResult(third, "call_beta_2");
  assert.ok(betaResult, "the mcp__app__beta result is sent on request 3");
  assert.equal(messageText(betaResult), "called:beta");

  const pid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(pid) && pid > 0, "the fixture recorded its pid");
  assert.throws(
    () => process.kill(pid, 0),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "ESRCH",
    "the fixture MCP server is closed when the CLI exits",
  );
});

test("MCP server description falls back to the first initialize instructions line", async () => {
  const stub = await startStubProvider();
  const ws = createWorkspace({});
  const fixturePath = join(ws.project, "app-tools-mcp.mjs");
  writeFileSync(fixturePath, MCP_FIXTURE_SOURCE);
  writeFileSync(
    ws.configPath,
    JSON.stringify({
      ...providerConfig(stub.port),
      mcpServers: {
        docs: {
          command: process.execPath,
          args: [fixturePath, "Docs tools server\nsecond line"],
          exposure: "deferred",
        },
      },
    }),
  );

  await runCli(ws, ["--json", "--no-session", "say ok"]);
  assert.equal(stub.requests.length, 1);
  const request = stub.requests[0]!;

  assert.deepEqual(mcpServerListMessages(request), [
    "MCP servers:\n- mcp__docs (tool_search): Docs tools server.",
  ]);
  const names = toolNames(request);
  assert.ok(!names.includes("mcp__docs__alpha"));
  assert.ok(!names.includes("mcp__docs__beta"));
  assert.ok(!names.includes("mcp__docs__gamma"));
});

async function runSingleRequest(
  extraConfig: Record<string, unknown>,
  args: string[],
): Promise<CapturedRequest> {
  const stub = await startStubProvider();
  const ws = createWorkspace({ ...providerConfig(stub.port), ...extraConfig });
  stub.setResponder(() => sseFinal("ok"));
  await runCli(ws, args);
  assert.equal(
    stub.requests.length,
    1,
    `expected one provider request, got ${stub.requests.length}`,
  );
  return stub.requests[0]!;
}

test("default config declares tool_search in the provider request", async () => {
  const request = await runSingleRequest({}, [
    "--json",
    "--no-session",
    "say ok",
  ]);
  assert.ok(
    toolNames(request).includes("tool_search"),
    `tool_search missing by default: ${toolNames(request)}`,
  );
});

test("runtime.toolSearch.enabled=false removes tool_search from the request", async () => {
  const request = await runSingleRequest(
    { runtime: { toolSearch: { enabled: false } } },
    ["--json", "--no-session", "say ok"],
  );
  const names = toolNames(request);
  assert.ok(
    !names.includes("tool_search"),
    `tool_search leaked with toolSearch disabled: ${names}`,
  );
  assert.ok(names.includes("read"), `other tools remain present: ${names}`);
});

test("--tools tool_search filters the request to tool_search", async () => {
  const request = await runSingleRequest({}, [
    "--json",
    "--no-session",
    "--tools",
    "tool_search",
    "say ok",
  ]);
  assert.deepEqual(toolNames(request), ["tool_search"]);
});

test("--tools read filters exactly to read without the synthetic execute tool", async () => {
  const request = await runSingleRequest({}, [
    "--json",
    "--no-session",
    "--tools",
    "read",
    "say ok",
  ]);
  assert.deepEqual(toolNames(request), ["read"]);
});

test("--no-tools sends no tool definitions", async () => {
  const request = await runSingleRequest({}, [
    "--json",
    "--no-session",
    "--no-tools",
    "say ok",
  ]);
  assert.ok(
    request.tools === undefined || request.tools.length === 0,
    `--no-tools sent tool definitions: ${JSON.stringify(request.tools)}`,
  );
});
