// E2E: user-configured subagent concurrency cap, default timeout, per-job
// timeout override (including null), configured isolation, per-task override,
// and non-git recovery. Local stub provider only, no external network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

function toolCallDelta(id: string, name: string, args: unknown): string {
  return sseDelta({
    tool_calls: [
      {
        index: 0,
        id,
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
}

function toolCallsDelta(
  calls: Array<{ id: string; name: string; args: unknown }>,
): string {
  return sseDelta({
    tool_calls: calls.map((call, index) => ({
      index,
      id: call.id,
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    })),
  });
}

function toolResults(payload: any): Map<string, string> {
  const map = new Map<string, string>();
  for (const message of payload.messages ?? []) {
    if (message.role !== "tool") continue;
    const content =
      typeof message.content === "string"
        ? message.content
        : JSON.stringify(message.content ?? "");
    map.set(String(message.tool_call_id), content);
  }
  return map;
}

function startedTaskId(content: string): string | undefined {
  try {
    const parsed = JSON.parse(content);
    return typeof parsed.task_id === "string" ? parsed.task_id : undefined;
  } catch {
    return undefined;
  }
}

function writeConfig(
  root: string,
  url: string,
  subagents: unknown,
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
      subagents,
    }),
  );
  return { home, configHome, project };
}

function initGit(project: string): void {
  execFileSync("git", ["init", "-q"], { cwd: project });
  execFileSync("git", ["config", "user.email", "e2e@example.com"], {
    cwd: project,
  });
  execFileSync("git", ["config", "user.name", "E2E"], { cwd: project });
  execFileSync("git", ["add", "."], { cwd: project });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: project });
}

async function spawnTui(dirs: {
  home: string;
  configHome: string;
  project: string;
}) {
  let raw = "";
  const proc = pty.spawn(
    process.execPath,
    [
      join(process.cwd(), "dist", "cli", "main.js"),
      "--tools",
      "read,edit,write,bash,task,tool_search",
    ],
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
  return {
    proc,
    waitFor,
    text: () => raw,
  };
}

test("configured cap rejects a third job, configured timeout times a job out, and null timeout lets a job finish", async () => {
  const workerCalls: Record<string, number> = {};
  const abortedWorkers: string[] = [];
  let parentCalls = 0;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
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
    let payload: any = {};
    try {
      payload = JSON.parse(body);
    } catch {
      /* fall through */
    }
    const userText = JSON.stringify(
      (payload.messages ?? []).filter((m: any) => m.role === "user"),
    );
    const worker = userText.includes("SLOW-W1")
      ? "SLOW-W1"
      : userText.includes("SLOW-W2")
        ? "SLOW-W2"
        : userText.includes("SLOW-W3")
          ? "SLOW-W3"
          : undefined;
    if (worker) {
      workerCalls[worker] = (workerCalls[worker] ?? 0) + 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (worker === "SLOW-W2" || worker === "SLOW-W3") {
        const keepalive = setInterval(() => {
          try {
            res.write(": keepalive\n\n");
          } catch {
            clearInterval(keepalive);
          }
        }, 100);
        res.on("close", () => {
          clearInterval(keepalive);
          if (!abortedWorkers.includes(worker)) abortedWorkers.push(worker);
        });
        return;
      }
      if (workerCalls[worker] === 1) {
        res.write(sseDelta({ content: "W1-START " }));
        setTimeout(() => {
          try {
            res.write(sseDelta({ content: "W1-END" }));
            res.write(SSE_USAGE);
            res.end();
          } catch {
            /* client aborted */
          }
        }, 600);
        return;
      }
      res.write(
        toolCallDelta("submit_w1", "submit_result", { summary: "w1 done" }),
      );
      res.write(SSE_USAGE);
      res.end();
      return;
    }

    parentCalls++;
    const results = toolResults(payload);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (parentCalls === 1) {
      res.write(
        toolCallsDelta([
          {
            id: "start_w1",
            name: "task",
            args: {
              action: "start",
              kind: "subagent",
              title: "W1",
              timeoutMs: null,
              params: { prompt: "SLOW-W1" },
            },
          },
          {
            id: "start_w2",
            name: "task",
            args: {
              action: "start",
              kind: "subagent",
              title: "W2",
              params: { prompt: "SLOW-W2" },
            },
          },
        ]),
      );
      res.write(SSE_USAGE);
      res.end();
      return;
    }
    if (parentCalls === 2) {
      const w1 = startedTaskId(results.get("start_w1") ?? "");
      const w2 = startedTaskId(results.get("start_w2") ?? "");
      res.write(
        toolCallsDelta([
          {
            id: "start_w3",
            name: "task",
            args: {
              action: "start",
              kind: "subagent",
              title: "W3",
              params: { prompt: "SLOW-W3" },
            },
          },
          {
            id: "wait_w1",
            name: "task",
            args: { action: "wait", id: w1, timeoutMs: 5000 },
          },
          {
            id: "wait_w2",
            name: "task",
            args: { action: "wait", id: w2, timeoutMs: 5000 },
          },
        ]),
      );
      res.write(SSE_USAGE);
      res.end();
      return;
    }
    const capError = results.get("start_w3") ?? "";
    const w1Result = results.get("wait_w1") ?? "";
    const w2Result = results.get("wait_w2") ?? "";
    const cap = capError.includes("too many background tasks");
    const nullCompleted =
      w1Result.includes('"status":"completed"') &&
      w1Result.includes('"timeoutMs":null');
    const timedOut =
      w2Result.includes('"status":"timed_out"') &&
      w2Result.includes('"timeoutMs":400');
    res.write(
      sseDelta({
        content: `CAP-RESULT cap=${cap} null=${nullCompleted} timeout=${timedOut}`,
      }),
    );
    res.write(SSE_USAGE);
    res.end();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-config-cap-"));
  const dirs = writeConfig(root, `http://127.0.0.1:${port}/v1`, {
    maxConcurrent: 2,
    timeoutMs: 400,
    isolation: "readonly",
  });
  const { proc, waitFor } = await spawnTui(dirs);
  try {
    await waitFor("ready", 0, "TUI ready");
    proc.write("CAP-TIMEOUT-TEST\r");
    await waitFor(
      "CAP-RESULT cap=true null=true timeout=true",
      0,
      "cap and timeout outcome",
    );
    assert.ok(
      abortedWorkers.includes("SLOW-W2"),
      `SLOW-W2 request was aborted: ${JSON.stringify(abortedWorkers)}`,
    );
  } finally {
    proc.kill();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("configured shared isolation edits the parent workspace while a per-task worktree override stays isolated and discardable", async () => {
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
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
    let payload: any = {};
    try {
      payload = JSON.parse(body);
    } catch {
      /* fall through */
    }
    const userText = JSON.stringify(
      (payload.messages ?? []).filter((m: any) => m.role === "user"),
    );
    const toolCount = (payload.messages ?? []).filter(
      (m: any) => m.role === "tool",
    ).length;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (userText.includes("EDIT-A")) {
      if (toolCount === 0) {
        res.write(
          toolCallDelta("write_a", "write", {
            path: "a.txt",
            content: "shared-a\n",
          }),
        );
      } else {
        res.write(
          toolCallDelta("submit_a", "submit_result", { summary: "a done" }),
        );
      }
      res.write(SSE_USAGE);
      res.end();
      return;
    }
    if (userText.includes("EDIT-B")) {
      if (toolCount === 0) {
        res.write(
          toolCallDelta("write_b", "write", {
            path: "b.txt",
            content: "isolated-b\n",
          }),
        );
      } else {
        res.write(
          toolCallDelta("submit_b", "submit_result", { summary: "b done" }),
        );
      }
      res.write(SSE_USAGE);
      res.end();
      return;
    }

    const parentCalls =
      (payload.messages ?? []).filter(
        (m: any) => m.role === "assistant" && Array.isArray(m.tool_calls),
      ).length + 1;
    const results = toolResults(payload);
    if (parentCalls === 1) {
      res.write(
        toolCallsDelta([
          {
            id: "start_a",
            name: "task",
            args: {
              action: "start",
              kind: "subagent",
              title: "Editor A",
              params: { prompt: "EDIT-A" },
            },
          },
          {
            id: "start_b",
            name: "task",
            args: {
              action: "start",
              kind: "subagent",
              title: "Editor B",
              params: { prompt: "EDIT-B", isolation: "worktree" },
            },
          },
        ]),
      );
    } else if (parentCalls === 2) {
      const a = startedTaskId(results.get("start_a") ?? "");
      const b = startedTaskId(results.get("start_b") ?? "");
      res.write(
        toolCallsDelta([
          {
            id: "wait_a",
            name: "task",
            args: { action: "wait", id: a, timeoutMs: 5000 },
          },
          {
            id: "wait_b",
            name: "task",
            args: { action: "wait", id: b, timeoutMs: 5000 },
          },
        ]),
      );
    } else if (parentCalls === 3) {
      const b = startedTaskId(results.get("start_b") ?? "");
      res.write(
        toolCallDelta("discard_b", "task", { action: "discard", id: b }),
      );
    } else {
      const aResult = results.get("wait_a") ?? "";
      const bResult = results.get("wait_b") ?? "";
      const discardResult = results.get("discard_b") ?? "";
      const w1 = aResult.includes('"isolation":"shared"') ? "shared" : "other";
      const w2 = bResult.includes('"isolation":"worktree"')
        ? "worktree"
        : "other";
      const discard = discardResult.includes('"state":"discarded"')
        ? "yes"
        : "no";
      res.write(
        sseDelta({
          content: `ISO-RESULT w1=${w1} w2=${w2} discard=${discard}`,
        }),
      );
    }
    res.write(SSE_USAGE);
    res.end();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-config-iso-"));
  const dirs = writeConfig(root, `http://127.0.0.1:${port}/v1`, {
    isolation: "shared",
  });
  writeFileSync(join(dirs.project, "a.txt"), "base-a\n");
  writeFileSync(join(dirs.project, "b.txt"), "base-b\n");
  initGit(dirs.project);
  const { proc, waitFor } = await spawnTui(dirs);
  try {
    await waitFor("ready", 0, "TUI ready");
    proc.write("ISOLATION-TEST\r");
    await waitFor(
      "ISO-RESULT w1=shared w2=worktree discard=yes",
      0,
      "isolation outcome",
    );
    assert.equal(
      readFileSync(join(dirs.project, "a.txt"), "utf8"),
      "shared-a\n",
    );
    assert.equal(readFileSync(join(dirs.project, "b.txt"), "utf8"), "base-b\n");
  } finally {
    proc.kill();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("configured worktree isolation fails in a non-git workspace and params.isolation shared recovers", async () => {
  let parentCalls = 0;
  let firstErrorContent = "";
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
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
    let payload: any = {};
    try {
      payload = JSON.parse(body);
    } catch {
      /* fall through */
    }
    const userText = JSON.stringify(
      (payload.messages ?? []).filter((m: any) => m.role === "user"),
    );
    const toolCount = (payload.messages ?? []).filter(
      (m: any) => m.role === "tool",
    ).length;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (userText.includes("EDIT-NONGIT")) {
      if (toolCount === 0) {
        res.write(
          toolCallDelta("write_nongit", "write", {
            path: "a.txt",
            content: "direct-edit\n",
          }),
        );
      } else {
        res.write(
          toolCallDelta("submit_nongit", "submit_result", { summary: "done" }),
        );
      }
      res.write(SSE_USAGE);
      res.end();
      return;
    }

    parentCalls++;
    const results = toolResults(payload);
    if (parentCalls === 1) {
      res.write(
        toolCallDelta("start_first", "task", {
          action: "start",
          kind: "subagent",
          title: "First attempt",
          params: { prompt: "EDIT-NONGIT" },
        }),
      );
    } else if (parentCalls === 2) {
      firstErrorContent = results.get("start_first") ?? "";
      res.write(
        toolCallDelta("start_second", "task", {
          action: "start",
          kind: "subagent",
          title: "Second attempt",
          params: { prompt: "EDIT-NONGIT", isolation: "shared" },
        }),
      );
    } else if (parentCalls === 3) {
      const id = startedTaskId(results.get("start_second") ?? "");
      res.write(
        toolCallDelta("wait_second", "task", {
          action: "wait",
          id,
          timeoutMs: 5000,
        }),
      );
    } else {
      const secondResult = results.get("wait_second") ?? "";
      const shared = secondResult.includes('"isolation":"shared"');
      const completed = secondResult.includes('"status":"completed"');
      res.write(
        sseDelta({
          content: `NONGIT-RESULT first=unavailable second=${shared && completed ? "shared-completed" : "other"}`,
        }),
      );
    }
    res.write(SSE_USAGE);
    res.end();
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-config-nongit-"));
  const dirs = writeConfig(root, `http://127.0.0.1:${port}/v1`, {
    isolation: "worktree",
  });
  writeFileSync(join(dirs.project, "a.txt"), "base\n");
  const { proc, waitFor } = await spawnTui(dirs);
  try {
    await waitFor("ready", 0, "TUI ready");
    proc.write("NONGIT-TEST\r");
    await waitFor(
      "NONGIT-RESULT first=unavailable second=shared-completed",
      0,
      "non-git recovery outcome",
    );
    assert.equal(
      readFileSync(join(dirs.project, "a.txt"), "utf8"),
      "direct-edit\n",
    );
    assert.match(firstErrorContent, /ISOLATION_UNAVAILABLE/);
    assert.match(firstErrorContent, /isolation "shared"/);
  } finally {
    proc.kill();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
