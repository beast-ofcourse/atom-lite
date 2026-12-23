// E2E: the real CLI against a stub OpenAI-compatible provider proves
// runtime.bashOnly reaches the provider request, offers only bash, injects the
// instruction, blocks a non-shell tool call, and runs a shell call:
//   runtime.bashOnly=true
//   -> request 1 tools = [bash], system tail = BASH_ONLY_INSTRUCTION
//   -> model calls read -> blocked with the bash-only message
//   -> model calls bash cat note.txt -> succeeds
//   -> final answer.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { BASH_ONLY_INSTRUCTION } from "../../dist/runtime/modes.js";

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
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-bash-only-"));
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
  writeFileSync(join(project, "note.txt"), "bash-only-note\n");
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

function findToolResult(request: CapturedRequest, toolCallId: string) {
  return (request.messages ?? []).find(
    (message) => message.role === "tool" && message.tool_call_id === toolCallId,
  );
}

test("runtime.bashOnly drives the shell-only surface end to end", async () => {
  const stub = await startStubProvider();
  const ws = createWorkspace({
    ...providerConfig(stub.port),
    runtime: { bashOnly: true },
  });
  stub.setResponder((requestNumber) => {
    if (requestNumber === 1) {
      return sseToolCall("call_read_1", "read", { path: "note.txt" });
    }
    if (requestNumber === 2) {
      return sseToolCall("call_bash_2", "bash", {
        command: "cat note.txt",
      });
    }
    return sseFinal("BASH-ONLY-E2E-OK");
  });

  const { stdout } = await runCli(ws, [
    "--json",
    "--no-session",
    "inspect note.txt",
  ]);
  const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}");
  assert.equal(parsed.result, "BASH-ONLY-E2E-OK");

  assert.equal(
    stub.requests.length,
    3,
    "the blocked read round-trip and bash round-trip produce three requests",
  );
  const [first, second, third] = stub.requests;
  assert.deepEqual(toolNames(first!), ["bash"]);
  assert.ok(
    (first!.messages ?? []).some(
      (message) =>
        message.role === "system" &&
        messageText(message) === BASH_ONLY_INSTRUCTION,
    ),
    "request 1 carries the bash-only instruction",
  );

  const blockedRead = findToolResult(second!, "call_read_1");
  assert.ok(blockedRead, "read tool result reaches the model");
  assert.match(
    messageText(blockedRead),
    /Bash-only mode is active\. The "read" tool is disabled in bash-only mode\. Use the "bash" tool for all work\./,
  );

  const bashResult = findToolResult(third!, "call_bash_2");
  assert.ok(bashResult, "bash tool result reaches the model");
  assert.match(messageText(bashResult), /bash-only-note/);
});

test("project config cannot enable bashOnly end to end", async () => {
  const stub = await startStubProvider();
  const ws = createWorkspace(providerConfig(stub.port));
  mkdirSync(join(ws.project, ".atom-lite"), { recursive: true });
  writeFileSync(
    join(ws.project, ".atom-lite", "config.json"),
    JSON.stringify({ runtime: { bashOnly: true } }),
  );
  stub.setResponder(() => sseFinal("PROJECT-IGNORED-OK"));

  const { stdout, stderr } = await runCli(ws, [
    "--json",
    "--no-session",
    "inspect note.txt",
  ]);
  const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}");
  assert.equal(parsed.result, "PROJECT-IGNORED-OK");
  assert.match(stderr, /ignoring bashOnly from project config/);

  const first = stub.requests[0]!;
  const names = toolNames(first);
  assert.ok(names.includes("read"), names.join(","));
  assert.ok(names.includes("bash"), names.join(","));
  assert.ok(
    !(first.messages ?? []).some(
      (message) =>
        message.role === "system" &&
        messageText(message) === BASH_ONLY_INSTRUCTION,
    ),
    "no bash-only instruction from project config",
  );
});
