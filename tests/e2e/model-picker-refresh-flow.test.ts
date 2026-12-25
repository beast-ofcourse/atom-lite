import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pty = require("node-pty") as typeof import("node-pty");

const MODELS = [
  "live-alpha",
  "live-beta",
  "live-gamma",
  "live-delta",
  "live-epsilon",
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

interface Stub {
  url: string;
  modelsRequests: () => number;
  setFail(value: boolean): void;
  setDelay(ms: number): void;
  close(): Promise<void>;
}

async function startStub(): Promise<Stub> {
  let fail = false;
  let delay = 0;
  let modelsRequests = 0;
  const server: Server = createServer(async (req, res) => {
    if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
      modelsRequests++;
      if (delay > 0) await sleep(delay);
      if (fail) {
        res.writeHead(500);
        res.end("error");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: MODELS.map((id) => ({ id })) }));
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
    modelsRequests: () => modelsRequests,
    setFail: (value) => {
      fail = value;
    },
    setDelay: (ms) => {
      delay = ms;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function tempRoot(prefix: string): {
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
  return { home, configHome, project };
}

function writeUserConfig(configHome: string, baseUrl: string): void {
  const dir = join(configHome, "atom-lite");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      defaultProvider: "stub",
      providers: {
        stub: {
          type: "openai-compatible",
          baseUrl,
          model: "test-model",
          apiKey: "e2e-key",
        },
      },
    }),
  );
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

async function waitForCount(
  count: () => number,
  expected: number,
  timeoutMs = 10000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (count() >= expected) return;
    await sleep(50);
  }
  assert.fail(`timed out waiting for ${expected} model requests`);
}

test("TUI /model picker updates automatically when live discovery finishes", async () => {
  const stub = await startStub();
  stub.setDelay(600);
  const { home, configHome, project } = tempRoot("atom-model-picker-refresh-");
  writeUserConfig(configHome, stub.url);
  const tui = spawnTui({ project, home, configHome });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.rawLength();
    tui.proc.write("/model\r");
    await tui.waitFor("Select model", since, "model picker");
    await tui.waitFor("live-epsilon", since, "live models after refresh");
  } finally {
    tui.proc.kill();
    await stub.close();
  }
});

test("TUI /model picker retries after failed discovery instead of caching fallback", async () => {
  const stub = await startStub();
  stub.setFail(true);
  const { home, configHome, project } = tempRoot("atom-model-picker-retry-");
  writeUserConfig(configHome, stub.url);
  const tui = spawnTui({ project, home, configHome });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.rawLength();
    tui.proc.write("/model\r");
    await tui.waitFor("test-model", since, "fallback model row");
    await waitForCount(stub.modelsRequests, 2);
    await sleep(200);

    tui.proc.write("\x1b");
    await sleep(200);
    stub.setFail(false);

    const sinceRetry = tui.rawLength();
    tui.proc.write("/model\r");
    await tui.waitFor("live-alpha", sinceRetry, "live models after retry");
  } finally {
    tui.proc.kill();
    await stub.close();
  }
});
