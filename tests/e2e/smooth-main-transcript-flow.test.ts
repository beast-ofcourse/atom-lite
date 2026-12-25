// E2E: streamed main-agent text renders smoothly and completely, and
// terminal keys stay responsive during a long delta burst. Local stub only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pty = require("node-pty") as typeof import("node-pty");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

function sseDelta(delta: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
}

const SSE_USAGE =
  `data: ${JSON.stringify({
    choices: [{ delta: {} }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  })}\n\n` + "data: [DONE]\n\n";

function writeConfig(
  root: string,
  url: string,
): {
  home: string;
  configHome: string;
  project: string;
} {
  const home = join(root, "home");
  const configHome = join(root, "config");
  const project = join(root, "project");
  for (const dir of [home, configHome, project])
    mkdirSync(dir, { recursive: true });
  const configDir = join(configHome, "atom-lite");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({
      defaultProvider: "stub",
      providers: {
        stub: {
          type: "openai-compatible",
          baseUrl: url,
          model: "e2e-model",
          apiKey: "e2e-key",
        },
      },
    }),
  );
  return { home, configHome, project };
}

function spawnTui(dirs: { home: string; configHome: string; project: string }) {
  let raw = "";
  const proc = pty.spawn(
    process.execPath,
    [join(process.cwd(), "dist", "cli", "main.js")],
    {
      name: "xterm-256color",
      cols: 140,
      rows: 40,
      cwd: dirs.project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: dirs.home,
        XDG_CONFIG_HOME: dirs.configHome,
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
      await sleep(100);
    }
    assert.fail(
      `timed out waiting for ${label} (${JSON.stringify(needle)}); tail: ${stripAnsi(raw.slice(since)).slice(-2000)}`,
    );
  }
  return { proc, waitFor, text: () => raw };
}

const TEXT_CHUNKS = Array.from({ length: 200 }, (_, i) => `d${i} `);
const THINKING_CHUNKS = Array.from({ length: 50 }, (_, i) => `t${i} `);

test("200 streamed text deltas and a thinking burst render completely", async () => {
  let parentCalls = 0;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ data: [{ id: "e2e-model", context_length: 65536 }] }),
      );
      return;
    }
    if (
      req.method !== "POST" ||
      !(req.url ?? "").endsWith("/chat/completions")
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    parentCalls++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (parentCalls === 1) {
      for (const chunk of THINKING_CHUNKS) {
        res.write(sseDelta({ reasoning_content: chunk }));
      }
      for (const chunk of TEXT_CHUNKS) {
        res.write(sseDelta({ content: chunk }));
      }
    } else {
      res.write(sseDelta({ content: "STREAM-DONE" }));
    }
    res.write(SSE_USAGE);
    res.end();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-smooth-main-"));
  const dirs = writeConfig(root, `http://127.0.0.1:${port}/v1`);
  const { proc, waitFor, text } = spawnTui(dirs);
  try {
    await waitFor("ready", 0, "TUI ready");
    proc.write("STREAM-200-TEST\r");
    await waitFor("d199", 0, "last streamed text delta");
    await waitFor("1 call", 0, "turn finished");
    await sleep(100);
    const compact = stripAnsi(text()).replace(/\s+/g, "");
    assert.ok(
      compact.includes(TEXT_CHUNKS.join("").replace(/\s+/g, "")),
      "all 200 text deltas appear in order",
    );
    assert.ok(
      compact
        .replace(/│/g, "")
        .includes(THINKING_CHUNKS.join("").replace(/\s+/g, "")),
      "all 50 thinking deltas appear in order",
    );
  } finally {
    proc.kill();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("double escape aborts a long stream mid-burst", async () => {
  let sent = 0;
  let aborted = false;
  let parentCalls = 0;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ data: [{ id: "e2e-model", context_length: 65536 }] }),
      );
      return;
    }
    if (
      req.method !== "POST" ||
      !(req.url ?? "").endsWith("/chat/completions")
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    parentCalls++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (parentCalls > 1) {
      res.write(sseDelta({ content: "ABORT-PARENT-DONE" }));
      res.write(SSE_USAGE);
      res.end();
      return;
    }
    const markAbort = () => {
      aborted = true;
    };
    req.on("close", markAbort);
    req.on("aborted", markAbort);
    res.on("close", markAbort);
    for (let i = 0; i < 200; i++) {
      if (res.destroyed) return;
      res.write(sseDelta({ content: `z${i} ` }));
      sent++;
      await sleep(25);
    }
    res.write(SSE_USAGE);
    res.end();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-smooth-abort-"));
  const dirs = writeConfig(root, `http://127.0.0.1:${port}/v1`);
  const { proc, waitFor, text } = spawnTui(dirs);
  try {
    await waitFor("ready", 0, "TUI ready");
    proc.write("STREAM-ABORT-TEST\r");
    await waitFor("z0", 0, "first streamed delta");
    const abortStarted = Date.now();
    proc.write("\x1b");
    await waitFor("press escape again", 0, "first escape handled");
    proc.write("\x1b");
    const abortDeadline = Date.now() + 2500;
    while (Date.now() < abortDeadline) {
      const plain = stripAnsi(text());
      if (
        plain.includes("cancelled") ||
        plain.includes("atom-lite: This operation was aborted")
      ) {
        break;
      }
      await sleep(50);
    }
    assert.ok(
      Date.now() - abortStarted < 2500,
      "cancellation handled before the stream could finish",
    );
    await sleep(200);
    assert.match(stripAnsi(text()).slice(-4000), /ready/);
    const deadline = Date.now() + 3000;
    while (!aborted && Date.now() < deadline) await sleep(50);
    assert.equal(aborted, true, "provider request was aborted");
    assert.ok(sent < 200, `stream cut short after ${sent} deltas`);
  } finally {
    proc.kill();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
