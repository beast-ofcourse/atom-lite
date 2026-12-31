import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const pty = require("node-pty") as typeof import("node-pty");

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

export function sseText(text: string): Record<string, unknown> {
  return { choices: [{ delta: { content: text } }] };
}

export function sseToolCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  return {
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
  };
}

export interface CapturedRequest {
  messages?: Array<{ role?: string; content?: unknown }>;
  tools?: Array<{ function?: { name?: string } }>;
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

export function lastUserText(request: CapturedRequest): string {
  const users = (request.messages ?? []).filter(
    (message) => message.role === "user",
  );
  return users.length > 0 ? messageText(users[users.length - 1]) : "";
}

export function requestHasImage(request: CapturedRequest): boolean {
  return (request.messages ?? []).some((message) => {
    if (!Array.isArray(message.content)) return false;
    return message.content.some(
      (part: { type?: string }) =>
        part?.type === "image" || part?.type === "image_url",
    );
  });
}

export interface StubProvider {
  port: number;
  url: string;
  requests: CapturedRequest[];
  close(): Promise<void>;
}

export async function startStubProvider(
  responder: (
    requestNumber: number,
    request: CapturedRequest,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>,
): Promise<StubProvider> {
  const requests: CapturedRequest[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: "e2e-model", context_length: 65536 }],
        }),
      );
      return;
    }
    if (
      req.method === "POST" &&
      (req.url ?? "").endsWith("/chat/completions")
    ) {
      let parsed: CapturedRequest = {};
      try {
        parsed = JSON.parse(body) as CapturedRequest;
      } catch {
        parsed = {};
      }
      requests.push(parsed);
      const response = await responder(requests.length, parsed);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(response)}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {} }],
          usage: {
            prompt_tokens: 12,
            completion_tokens: 8,
            total_tokens: 20,
          },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  return {
    port,
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export interface WorkspaceFixture {
  root: string;
  home: string;
  configHome: string;
  agentDir: string;
  project: string;
  configPath: string;
  cleanup(): void;
}

export function createWorkspace(options: {
  port: number;
  config?: Record<string, unknown>;
  files?: Record<string, string>;
}): WorkspaceFixture {
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-"));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  for (const dir of [home, configHome, agentDir, project]) {
    mkdirSync(dir, { recursive: true });
  }
  const configDir = join(configHome, "atom-lite");
  mkdirSync(configDir, { recursive: true });
  const configPath = join(configDir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      defaultProvider: "stub",
      providers: {
        stub: {
          type: "openai-compatible",
          baseUrl: `http://127.0.0.1:${options.port}/v1`,
          model: "e2e-model",
          apiKey: "e2e-key",
        },
      },
      ...(options.config ?? {}),
    }),
  );
  for (const [name, content] of Object.entries(options.files ?? {})) {
    writeFileSync(join(project, name), content);
  }
  return {
    root,
    home,
    configHome,
    agentDir,
    project,
    configPath,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export function runCli(
  ws: WorkspaceFixture,
  args: string[],
  options: { input?: string } = {},
): Promise<CliResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(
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
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", () => {
      resolvePromise({ status: null, stdout, stderr });
    });
    child.on("close", (code) => {
      resolvePromise({ status: code, stdout, stderr });
    });
    child.stdin?.end(options.input ?? "");
  });
}

export interface ExtensionCliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface ExtensionCliOptions {
  cwd?: string;
  env?: Record<string, string>;
}

export interface ExtensionCliEnv {
  root: string;
  home: string;
  configHome: string;
  agentDir: string;
  project: string;
  fixtures: string;
  userConfigDir: string;
  userConfigPath: string;
  cli(args: string[], options?: ExtensionCliOptions): ExtensionCliResult;
}

/** Isolated offline CLI environment shared by the extension install e2e tests. */
export function createExtensionInstallEnv(options: {
  prefix: string;
  env?: Record<string, string>;
  dirs?: string[];
  projectConfigDir?: boolean;
  timeout?: number;
}): ExtensionCliEnv {
  const root = mkdtempSync(join(tmpdir(), options.prefix));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  const fixtures = join(root, "fixtures");
  const userConfigDir = join(configHome, "atom-lite");
  const dirs = [
    home,
    configHome,
    agentDir,
    project,
    fixtures,
    userConfigDir,
    ...(options.dirs ?? []),
  ];
  for (const dir of dirs) mkdirSync(dir, { recursive: true });
  if (options.projectConfigDir) {
    mkdirSync(join(project, ".atom-lite"), { recursive: true });
  }
  const userConfigPath = join(userConfigDir, "config.json");
  writeFileSync(
    userConfigPath,
    JSON.stringify({ defaultProvider: "none", providers: {} }),
  );
  const baseEnv: Record<string, string> = {
    ATOM_LITE_TELEMETRY: "0",
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    PI_CODING_AGENT_DIR: agentDir,
    ...(options.env ?? {}),
  };
  return {
    root,
    home,
    configHome,
    agentDir,
    project,
    fixtures,
    userConfigDir,
    userConfigPath,
    cli(args, cliOptions = {}) {
      const result = spawnSync(
        process.execPath,
        [join(process.cwd(), "dist", "cli", "main.js"), ...args],
        {
          cwd: cliOptions.cwd ?? project,
          env: { ...process.env, ...baseEnv, ...(cliOptions.env ?? {}) },
          encoding: "utf8",
          input: "",
          timeout: options.timeout ?? 30000,
        },
      );
      return {
        status: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
      };
    },
  };
}

export interface TuiHandle {
  proc: ReturnType<typeof pty.spawn>;
  waitFor(
    needle: string,
    since: number,
    label: string,
    timeoutMs?: number,
  ): Promise<void>;
  output(): string;
  length(): number;
  kill(): void;
}

export function startTui(
  ws: WorkspaceFixture,
  options: { args?: string[]; env?: Record<string, string | undefined> } = {},
): TuiHandle {
  let raw = "";
  const proc = pty.spawn(
    process.execPath,
    [join(process.cwd(), "dist", "cli", "main.js"), ...(options.args ?? [])],
    {
      name: "xterm-256color",
      cols: 140,
      rows: 40,
      cwd: ws.project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: ws.home,
        XDG_CONFIG_HOME: ws.configHome,
        PI_CODING_AGENT_DIR: ws.agentDir,
        TERM: "xterm-256color",
        NO_COLOR: "1",
        ...(options.env ?? {}),
      },
    },
  );
  proc.onData((data: string) => {
    raw += data;
  });
  async function waitFor(
    needle: string,
    since: number,
    label: string,
    timeoutMs = 30000,
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (stripAnsi(raw.slice(since)).includes(needle)) return;
      await sleep(100);
    }
    assert.fail(
      `timed out waiting for ${label} (${JSON.stringify(needle)}); tail: ${stripAnsi(raw.slice(since)).slice(-1500)}`,
    );
  }
  return {
    proc,
    waitFor,
    output: () => raw,
    length: () => raw.length,
    kill: () => {
      try {
        proc.kill();
      } catch {
        // already gone
      }
    },
  };
}
