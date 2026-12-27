// E2E: /lsp toggles whole LSP on/off from the TUI and headless one-shot,
// persists lsp.enabled to the user config, and adds/removes the lsp_* tools
// for the next provider request. No external network: local provider stub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pty = require("node-pty") as typeof import("node-pty");

const LSP_TOOLS = [
  "lsp_diagnostics",
  "lsp_definition",
  "lsp_references",
  "lsp_symbols",
];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

function requestToolNames(request: any): string[] {
  return (request?.tools ?? [])
    .map((tool: any) => tool?.function?.name ?? tool?.name)
    .filter((name: unknown): name is string => typeof name === "string");
}

interface Stub {
  url: string;
  requests: any[];
  close(): Promise<void>;
}

async function startStub(): Promise<Stub> {
  const requests: any[] = [];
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
      try {
        requests.push(JSON.parse(body));
      } catch {
        requests.push({});
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: `REPLY-${requests.length}` } }],
        })}\n\n`,
      );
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
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const LSP_SERVERS = {
  fake: {
    command: "node",
    args: ["tests/fixtures/lsp-fake-server.mjs"],
    extensions: [".ts"],
    rootMarkers: [],
  },
};

function writeUserConfig(
  configHome: string,
  baseUrl: string,
  extra: Record<string, unknown> = {},
): string {
  const userConfigDir = join(configHome, "atom-lite");
  mkdirSync(userConfigDir, { recursive: true });
  const path = join(userConfigDir, "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      defaultProvider: "stub",
      providers: {
        stub: {
          type: "openai-compatible",
          baseUrl,
          model: "e2e-model",
          apiKey: "e2e-key",
        },
      },
      ...extra,
    }),
  );
  return path;
}

function tempRoot(prefix: string): {
  root: string;
  home: string;
  configHome: string;
  project: string;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const project = join(root, "project");
  for (const dir of [home, configHome, project])
    mkdirSync(dir, { recursive: true });
  return { root, home, configHome, project };
}

async function runHeadless(
  options: { project: string; home: string; configHome: string },
  input: string,
): Promise<string> {
  const child = spawn(
    process.execPath,
    [
      join(process.cwd(), "dist", "cli", "main.js"),
      "--json",
      "--no-session",
      input,
    ],
    {
      cwd: options.project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: options.home,
        XDG_CONFIG_HOME: options.configHome,
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout.trim()).result;
}

function spawnTui(options: {
  project: string;
  home: string;
  configHome: string;
}) {
  let raw = "";
  const proc = pty.spawn(
    process.execPath,
    [join(process.cwd(), "dist", "cli", "main.js")],
    {
      name: "xterm-256color",
      cols: 140,
      rows: 40,
      cwd: options.project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: options.home,
        XDG_CONFIG_HOME: options.configHome,
        TERM: "xterm-256color",
        NO_COLOR: "1",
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
    timeoutMs = 20000,
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (stripAnsi(raw.slice(since)).includes(needle)) return;
      await sleep(150);
    }
    assert.fail(
      `timed out waiting for ${label} (${JSON.stringify(needle)}); tail: ${stripAnsi(raw.slice(since)).slice(-1200)}`,
    );
  }
  return { proc, waitFor, rawLength: () => raw.length };
}

test("headless one-shot /lsp toggles and persists lsp.enabled", async () => {
  const stub = await startStub();
  const { home, configHome, project } = tempRoot("atom-headless-lsp-");
  const configPath = writeUserConfig(configHome, stub.url, {
    lsp: { enabled: false, servers: LSP_SERVERS },
  });
  const original = readFileSync(configPath, "utf8");
  try {
    assert.equal(
      await runHeadless({ project, home, configHome }, "/lsp status"),
      "LSP: off",
    );
    assert.equal(
      readFileSync(configPath, "utf8"),
      original,
      "status must not write config",
    );

    assert.equal(
      await runHeadless({ project, home, configHome }, "/lsp"),
      "LSP: on — applies next turn",
    );
    const enabled = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(enabled.lsp.enabled, true);
    assert.deepEqual(enabled.lsp.servers, LSP_SERVERS);

    assert.equal(
      await runHeadless({ project, home, configHome }, "/lsp status"),
      "LSP: on",
    );
    assert.equal(
      await runHeadless({ project, home, configHome }, "/LSP off"),
      "LSP: off — applies next turn",
    );
    const disabled = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(disabled.lsp.enabled, false);
    assert.deepEqual(disabled.lsp.servers, LSP_SERVERS);
    assert.equal(
      stub.requests.length,
      0,
      "headless /lsp must not start a turn",
    );
  } finally {
    await stub.close();
  }
});

test("TUI /lsp removes and restores LSP tools for the next turn and persists", async () => {
  const stub = await startStub();
  const { home, configHome, project } = tempRoot("atom-tui-lsp-");
  const configPath = writeUserConfig(configHome, stub.url, {
    lsp: { enabled: false, servers: LSP_SERVERS },
  });
  const tui = spawnTui({ project, home, configHome });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    let since = tui.rawLength();
    tui.proc.write("/lsp status\r");
    await tui.waitFor("LSP: off", since, "LSP off status");

    since = tui.rawLength();
    tui.proc.write("first question\r");
    await tui.waitFor("REPLY-1", since, "first reply");
    await sleep(300);
    const first = stub.requests[0];
    assert.ok(
      !requestToolNames(first).some((name) => LSP_TOOLS.includes(name)),
      `LSP tools must be absent while off: ${requestToolNames(first)}`,
    );

    since = tui.rawLength();
    tui.proc.write("/lsp\r");
    await tui.waitFor(
      "LSP: on — applies next turn",
      since,
      "enable confirmation",
    );
    assert.equal(
      JSON.parse(readFileSync(configPath, "utf8")).lsp.enabled,
      true,
    );

    since = tui.rawLength();
    tui.proc.write("second question\r");
    await tui.waitFor("REPLY-2", since, "second reply");
    await sleep(300);
    const second = stub.requests[1];
    for (const tool of LSP_TOOLS) {
      assert.ok(
        requestToolNames(second).includes(tool),
        `${tool} must be present after /lsp on: ${requestToolNames(second)}`,
      );
    }

    since = tui.rawLength();
    tui.proc.write("/lsp\r");
    await tui.waitFor(
      "LSP: off — applies next turn",
      since,
      "disable confirmation",
    );
    assert.equal(
      JSON.parse(readFileSync(configPath, "utf8")).lsp.enabled,
      false,
    );

    since = tui.rawLength();
    tui.proc.write("third question\r");
    await tui.waitFor("REPLY-3", since, "third reply");
    await sleep(300);
    const third = stub.requests[2];
    assert.ok(
      !requestToolNames(third).some((name) => LSP_TOOLS.includes(name)),
      `LSP tools must be absent after /lsp off: ${requestToolNames(third)}`,
    );
    assert.deepEqual(
      JSON.parse(readFileSync(configPath, "utf8")).lsp.servers,
      LSP_SERVERS,
    );
  } finally {
    tui.proc.kill();
    await stub.close();
  }
});
