// E2E (PTY): a write tool call streams its diff into the running TUI diff block
// line by line before the tool result arrives.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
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

const CONTENT =
  Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") + "\n";
const LINES = CONTENT.trim().split("\n");

function sseToolCall(id: string, name: string, args: Record<string, unknown>) {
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

function sseText(text: string) {
  return { choices: [{ delta: { content: text } }] };
}

test("TUI streams write diff lines while the tool is running", async () => {
  let requestCount = 0;
  const server = createServer(async (req, res) => {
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
      req.method === "POST" &&
      (req.url ?? "").endsWith("/chat/completions")
    ) {
      requestCount++;
      const payload =
        requestCount === 1
          ? sseToolCall("w1", "write", {
              path: "streamed.txt",
              content: CONTENT,
            })
          : sseText("DONE");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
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
  const root = mkdtempSync(join(tmpdir(), "atom-tui-diff-stream-"));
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
          baseUrl: `http://127.0.0.1:${port}/v1`,
          model: "e2e-model",
          apiKey: "e2e-key",
        },
      },
      runtime: { mode: "yolo" },
    }),
  );

  let raw = "";
  const snapshots: Array<{ at: number; text: string }> = [];
  const proc = pty.spawn(
    process.execPath,
    [join(process.cwd(), "dist", "cli", "main.js")],
    {
      name: "xterm-256color",
      cols: 140,
      rows: 40,
      cwd: project,
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: configHome,
        TERM: "xterm-256color",
        NO_COLOR: "1",
      },
    },
  );
  proc.onData((data: string) => {
    raw += data;
    snapshots.push({ at: Date.now(), text: stripAnsi(raw) });
  });

  async function waitFor(needle: string, label: string, timeoutMs = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (stripAnsi(raw).includes(needle)) return;
      await sleep(150);
    }
    assert.fail(
      `timed out waiting for ${label} (${JSON.stringify(needle)}); tail: ${stripAnsi(raw).slice(-1200)}`,
    );
  }

  try {
    await waitFor("ready", "TUI footer");
    proc.write("make the file\r");
    await waitFor("diff · streamed.txt", "streaming diff header");
    await waitFor(`+ ${LINES[LINES.length - 1]}`, "last diff line");
    await waitFor("DONE", "final answer");

    assert.equal(readFileSync(join(project, "streamed.txt"), "utf8"), CONTENT);

    const firstLineAt = snapshots.findIndex((s) =>
      s.text.includes(`+ ${LINES[0]}`),
    );
    const lastLineAt = snapshots.findIndex((s) =>
      s.text.includes(`+ ${LINES[LINES.length - 1]}`),
    );
    assert.ok(firstLineAt >= 0, "first diff line was rendered");
    assert.ok(lastLineAt >= firstLineAt, "last diff line arrives later");
    assert.notEqual(
      firstLineAt,
      lastLineAt,
      "diff lines render across multiple PTY frames, not one dump",
    );
    assert.ok(
      !snapshots[firstLineAt].text.includes(`+ ${LINES[LINES.length - 1]}`),
      "the first diff frame must not already contain the last line",
    );
    assert.ok(
      snapshots[firstLineAt].text.includes("write · running"),
      "diff streams while the tool is still running",
    );
  } finally {
    proc.kill();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
