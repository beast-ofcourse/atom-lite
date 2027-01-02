// E2E: the shipped binary lists tools, toggles them off/on from the TUI and the
// Web UI, removes them from the provider request, and adds the model-only hint.
// No external network: the provider is a local stub OpenAI-compatible server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { AtomLiteClient } from "../../dist/client/client.js";
import { parseSseStream } from "../../dist/client/sse.js";
import type { DaemonEvent } from "../../dist/server/protocol.js";

const require = createRequire(import.meta.url);
const pty = require("node-pty") as typeof import("node-pty");

const HINT_PREFIX = "User-disabled tools (unavailable, do not call):";
const ENABLED_HINT_PREFIX = "User-enabled tools (available again):";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

function messageText(message: any): string {
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    return message.content
      .map((part: any) => (part?.type === "text" ? (part.text ?? "") : ""))
      .join("");
  }
  return "";
}

function requestToolNames(request: any): string[] {
  return (request?.tools ?? [])
    .map((tool: any) => tool?.function?.name ?? tool?.name)
    .filter((name: unknown): name is string => typeof name === "string");
}

function requestSystemTexts(request: any): string[] {
  return (request?.messages ?? [])
    .filter((message: any) => message?.role === "system")
    .map(messageText);
}

function requestHintLines(request: any): string[] {
  return requestSystemTexts(request).filter((text) =>
    text.startsWith(HINT_PREFIX),
  );
}

function requestEnabledHintLines(request: any): string[] {
  return requestSystemTexts(request).filter((text) =>
    text.startsWith(ENABLED_HINT_PREFIX),
  );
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
  stateHome: string;
  project: string;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const stateHome = join(root, "state");
  const project = join(root, "project");
  for (const dir of [home, configHome, stateHome, project])
    mkdirSync(dir, { recursive: true });
  return { root, home, configHome, stateHome, project };
}

function spawnTui(options: {
  project: string;
  home: string;
  configHome: string;
  stateHome: string;
  args?: string[];
}) {
  let raw = "";
  const proc = pty.spawn(
    process.execPath,
    [join(process.cwd(), "dist", "cli", "main.js"), ...(options.args ?? [])],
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
        XDG_STATE_HOME: options.stateHome,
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

test("headless one-shot /tools prints the inventory without a provider call", async () => {
  const stub = await startStub();
  const { home, configHome, stateHome, project } = tempRoot(
    "atom-headless-tools-",
  );
  writeUserConfig(configHome, stub.url);
  try {
    const child = spawn(
      process.execPath,
      [
        join(process.cwd(), "dist", "cli", "main.js"),
        "--json",
        "--no-session",
        "/tools",
      ],
      {
        cwd: project,
        env: {
          ...process.env,
          ATOM_LITE_TELEMETRY: "0",
          HOME: home,
          XDG_CONFIG_HOME: configHome,
          XDG_STATE_HOME: stateHome,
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
    const parsed = JSON.parse(stdout.trim());
    assert.match(parsed.result, /Built-in:/);
    assert.match(parsed.result, /\[on\] bash/);
    assert.equal(
      stub.requests.length,
      0,
      "the headless /tools listing must not start a turn",
    );
  } finally {
    await stub.close();
  }
});

test("TUI /tools with --no-tools reports tools are disabled", async () => {
  const stub = await startStub();
  const { home, configHome, stateHome, project } =
    tempRoot("atom-tui-notools-");
  writeUserConfig(configHome, stub.url);
  const tui = spawnTui({
    project,
    home,
    configHome,
    stateHome,
    args: ["--no-tools"],
  });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.rawLength();
    tui.proc.write("/tools\r");
    await tui.waitFor(
      "tools are disabled (--no-tools)",
      since,
      "no-tools listing",
    );
  } finally {
    tui.proc.kill();
    await stub.close();
  }
});

test("TUI /tools text forms persist toggles when runtime.disabledTools is present", async () => {
  const stub = await startStub();
  const { home, configHome, stateHome, project } = tempRoot(
    "atom-tui-tools-persist-",
  );
  const configPath = writeUserConfig(configHome, stub.url, {
    runtime: { mode: "yolo", disabledTools: ["bash"] },
  });
  const tui = spawnTui({ project, home, configHome, stateHome });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    let since = tui.rawLength();
    tui.proc.write("/tools list\r");
    await tui.waitFor("[off] bash", since, "seeded disabled bash");

    since = tui.rawLength();
    tui.proc.write("/tools on bash\r");
    await tui.waitFor(
      "bash: on (applies from next turn)",
      since,
      "enable confirmation",
    );
    assert.deepEqual(
      JSON.parse(readFileSync(configPath, "utf8")).runtime.disabledTools,
      [],
    );

    since = tui.rawLength();
    tui.proc.write("/tools off webfetch\r");
    await tui.waitFor(
      "webfetch: off (applies from next turn)",
      since,
      "disable confirmation",
    );
    assert.deepEqual(
      JSON.parse(readFileSync(configPath, "utf8")).runtime.disabledTools,
      ["webfetch"],
    );

    since = tui.rawLength();
    tui.proc.write("/tools reset\r");
    await tui.waitFor(
      "tools reset: all tools enabled",
      since,
      "reset confirmation",
    );
    const saved = JSON.parse(readFileSync(configPath, "utf8"));
    assert.deepEqual(saved.runtime.disabledTools, []);
    assert.equal(
      Object.prototype.hasOwnProperty.call(saved.runtime, "disabledTools"),
      true,
    );
  } finally {
    tui.proc.kill();
    await stub.close();
  }
});

test("TUI /tools picker disables a tool, applies next turn, and re-enables it", async () => {
  const stub = await startStub();
  let proc: ReturnType<typeof pty.spawn> | undefined;
  try {
    const { home, configHome, stateHome, project } =
      tempRoot("atom-tui-tools-");
    const configPath = writeUserConfig(configHome, stub.url, {
      extensions: { trustedProjects: [realpathSync(project)] },
    });
    const configBefore = readFileSync(configPath, "utf8");
    let raw = "";
    proc = pty.spawn(
      process.execPath,
      [join(process.cwd(), "dist", "cli", "main.js")],
      {
        name: "xterm-256color",
        cols: 140,
        rows: 40,
        cwd: project,
        env: {
          ...process.env,
          ATOM_LITE_TELEMETRY: "0",
          HOME: home,
          XDG_CONFIG_HOME: configHome,
          XDG_STATE_HOME: stateHome,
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

    await waitFor("ready", 0, "TUI footer");
    const beforeOpen = raw.length;
    proc.write("/tools\r");
    await waitFor("[on] bash", beforeOpen, "tools picker rows");
    await waitFor("0 disabled", beforeOpen, "tools picker status");
    // Filter to bash, disable it, then close the picker.
    proc.write("bash");
    await sleep(400);
    const beforeToggle = raw.length;
    proc.write(" ");
    await waitFor("[off] bash", beforeToggle, "bash row off");
    await waitFor("1 disabled", beforeToggle, "disabled count");
    await sleep(200);
    proc.write("\r");
    await sleep(600);

    // Session-only toggles survive /new within the same process.
    const beforeNew = raw.length;
    proc.write("/new\r");
    await sleep(800);
    proc.write("/tools list\r");
    await waitFor("[off] bash", beforeNew, "bash stays off after /new");
    await sleep(200);

    const beforeTurn1 = raw.length;
    proc.write("first question\r");
    await waitFor("REPLY-1", beforeTurn1, "first reply");
    assert.equal(stub.requests.length >= 1, true);
    const first = stub.requests[0];
    assert.ok(
      !requestToolNames(first).includes("bash"),
      `bash must be absent from the first request: ${requestToolNames(first)}`,
    );
    assert.ok(
      requestToolNames(first).includes("read"),
      "other tools remain available",
    );
    assert.deepEqual(requestHintLines(first), [`${HINT_PREFIX} bash.`]);
    const visible = stripAnsi(raw);
    assert.ok(
      !visible.includes(HINT_PREFIX),
      "the model-facing hint must not appear in the visible transcript",
    );

    // Re-enable through the picker.
    const beforeReopen = raw.length;
    proc.write("/tools\r");
    await waitFor("[off] bash", beforeReopen, "reopened tools picker");
    proc.write("bash");
    await sleep(400);
    const beforeReon = raw.length;
    proc.write(" ");
    await waitFor("[on] bash", beforeReon, "bash row back on");
    await waitFor("0 disabled", beforeReon, "disabled count back to zero");
    proc.write("\r");
    await sleep(600);

    const beforeTurn2 = raw.length;
    proc.write("second question\r");
    await waitFor("REPLY-2", beforeTurn2, "second reply");
    const second = stub.requests[stub.requests.length - 1];
    assert.ok(
      requestToolNames(second).includes("bash"),
      "bash returns to the request after re-enabling",
    );
    assert.deepEqual(requestHintLines(second), []);
    assert.deepEqual(requestEnabledHintLines(second), [
      `${ENABLED_HINT_PREFIX} bash.`,
    ]);
    assert.ok(
      !stripAnsi(raw).includes(ENABLED_HINT_PREFIX),
      "the enabled hint must not appear in the visible transcript",
    );

    const beforeTurn3 = raw.length;
    proc.write("third question\r");
    await waitFor("REPLY-3", beforeTurn3, "third reply");
    const third = stub.requests[stub.requests.length - 1];
    assert.deepEqual(requestEnabledHintLines(third), []);
    assert.equal(
      readFileSync(configPath, "utf8"),
      configBefore,
      "session-only mode must not write config",
    );
  } finally {
    proc?.kill();
    await stub.close();
  }
});

class SseClient {
  readonly events: DaemonEvent[] = [];
  private readonly controller = new AbortController();
  private readonly listeners = new Set<(event: DaemonEvent) => void>();
  private readonly pumpPromise: Promise<void>;
  readonly connected: Promise<{ subscriberId: string }>;

  constructor(
    baseUrl: string,
    token: string,
    opts: { sessionId?: string } = {},
  ) {
    const params = new URLSearchParams();
    params.set("token", token);
    if (opts.sessionId) params.set("sessionId", opts.sessionId);
    const url = `${baseUrl}/api/event?${params.toString()}`;

    let settled = false;
    let resolveConnected!: (value: { subscriberId: string }) => void;
    let rejectConnected!: (err: Error) => void;
    this.connected = new Promise((res, rej) => {
      resolveConnected = (v) => {
        if (settled) return;
        settled = true;
        res(v);
      };
      rejectConnected = (e) => {
        if (settled) return;
        settled = true;
        rej(e);
      };
    });

    this.pumpPromise = (async () => {
      try {
        const res = await fetch(url, {
          headers: { Accept: "text/event-stream" },
          signal: this.controller.signal,
        });
        if (!res.ok || !res.body) {
          rejectConnected(new Error(`SSE failed with HTTP ${res.status}`));
          return;
        }
        for await (const frame of parseSseStream(
          res.body,
          this.controller.signal,
        )) {
          if (!frame.data) continue;
          let parsed: DaemonEvent;
          try {
            parsed = JSON.parse(frame.data) as DaemonEvent;
          } catch {
            continue;
          }
          if (parsed.type === "server.connected") {
            const subId = (parsed.data as { subscriberId?: string })
              ?.subscriberId;
            if (subId) resolveConnected({ subscriberId: subId });
          }
          this.events.push(parsed);
          for (const listener of [...this.listeners]) {
            listener(parsed);
          }
        }
        if (!settled && !this.controller.signal.aborted) {
          rejectConnected(
            new Error("SSE stream closed before server.connected"),
          );
        }
      } catch (err) {
        if (!this.controller.signal.aborted) {
          rejectConnected(err instanceof Error ? err : new Error(String(err)));
        }
      }
    })();
  }

  waitFor<T = any>(
    predicate: (event: DaemonEvent) => boolean,
    fromIndex = 0,
    timeoutMs = 20_000,
  ): Promise<DaemonEvent<T>> {
    for (let i = fromIndex; i < this.events.length; i++) {
      if (predicate(this.events[i])) {
        return Promise.resolve(this.events[i] as DaemonEvent<T>);
      }
    }
    return new Promise((resolve, reject) => {
      const onEvent = (event: DaemonEvent) => {
        if (predicate(event)) {
          clearTimeout(timer);
          this.listeners.delete(onEvent);
          resolve(event as DaemonEvent<T>);
        }
      };
      const timer = setTimeout(() => {
        this.listeners.delete(onEvent);
        reject(
          new Error(
            `timed out waiting for a matching SSE event (seen ${this.events.length}: ${this.events
              .slice(-15)
              .map((e) => e.type)
              .join(", ")})`,
          ),
        );
      }, timeoutMs);
      this.listeners.add(onEvent);
    });
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.pumpPromise.catch(() => {});
  }
}

async function startWebServer(options: {
  configHome: string;
  stateHome: string;
  home: string;
  project: string;
}): Promise<{ baseUrl: string; token: string; child: ChildProcess }> {
  const child = spawn(
    process.execPath,
    [
      join(process.cwd(), "dist", "cli", "main.js"),
      "serve",
      "0",
      "--no-browser",
      "--no-qr",
    ],
    {
      cwd: options.project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: options.home,
        XDG_CONFIG_HOME: options.configHome,
        XDG_STATE_HOME: options.stateHome,
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const { baseUrl, token } = await new Promise<{
    baseUrl: string;
    token: string;
  }>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(new Error(`web server did not start:\n${output}`)),
      20_000,
    );
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/web UI at (http:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        const parsed = new URL(match[1]);
        resolve({
          baseUrl: parsed.origin,
          token: parsed.searchParams.get("token") ?? "",
        });
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => {
      if (!/web UI at/.test(output)) {
        clearTimeout(timer);
        reject(new Error(`server exited (${code}):\n${output}`));
      }
    });
  });
  return { baseUrl, token, child };
}

test("Web UI tools panel toggles a tool over the real binary", async () => {
  const stub = await startStub();
  const { home, configHome, stateHome, project } = tempRoot("atom-web-tools-");
  writeUserConfig(configHome, stub.url);
  const server = await startWebServer({ configHome, stateHome, home, project });
  const client = new AtomLiteClient({
    baseUrl: server.baseUrl,
    password: server.token,
  });
  let sse: SseClient | undefined;
  try {
    const session = await client.createSession({ workspace: project });
    sse = new SseClient(server.baseUrl, server.token, {
      sessionId: session.id,
    });
    await sse.connected;

    const listed = await client.tools(session.id);
    assert.ok(Array.isArray(listed.entries));
    const bash = listed.entries.find((entry) => entry.name === "bash");
    assert.ok(bash, "bash is in the inventory");
    assert.equal(bash.state, "on");
    assert.equal(bash.origin.kind, "builtin");

    const beforeDisable = sse.events.length;
    const updated = await client.setToolEnabled("bash", false, session.id);
    assert.equal(
      updated.entries.find((entry) => entry.name === "bash")?.state,
      "off",
    );
    assert.equal(updated.disabledCount, 1);
    const updatedEvent = await sse.waitFor<{
      entries: any[];
      disabledCount: number;
    }>((e) => e.type === "tools", beforeDisable);
    assert.equal(
      updatedEvent.data.entries.find((entry) => entry.name === "bash")?.state,
      "off",
    );
    assert.equal(updatedEvent.data.disabledCount, 1);

    const beforeTurn1 = sse.events.length;
    await client.input(session.id, "first question");
    await sse.waitFor((e) => e.type === "turn.completed", beforeTurn1);
    const first = stub.requests[0];
    assert.ok(
      !requestToolNames(first).includes("bash"),
      `bash must be absent from the web request: ${requestToolNames(first)}`,
    );
    assert.deepEqual(requestHintLines(first), [`${HINT_PREFIX} bash.`]);
    assert.ok(
      !sse.events.some(
        (event) =>
          event.type === "agent.event" &&
          JSON.stringify((event.data as any).event).includes(HINT_PREFIX),
      ),
      "the model-facing hint must not be broadcast to the browser transcript",
    );

    const beforeReenable = sse.events.length;
    await client.setToolEnabled("bash", true, session.id);
    await sse.waitFor(
      (e) => e.type === "tools" && (e.data as any).disabledCount === 0,
      beforeReenable,
    );
    const beforeTurn2 = sse.events.length;
    await client.input(session.id, "second question");
    await sse.waitFor((e) => e.type === "turn.completed", beforeTurn2);
    const second = stub.requests[stub.requests.length - 1];
    assert.ok(requestToolNames(second).includes("bash"));
    assert.deepEqual(requestHintLines(second), []);
    assert.deepEqual(requestEnabledHintLines(second), [
      `${ENABLED_HINT_PREFIX} bash.`,
    ]);

    const beforeTurn3 = sse.events.length;
    await client.input(session.id, "third question");
    await sse.waitFor((e) => e.type === "turn.completed", beforeTurn3);
    const third = stub.requests[stub.requests.length - 1];
    assert.deepEqual(requestEnabledHintLines(third), []);
  } finally {
    await sse?.close();
    if (server.child.exitCode === null) {
      server.child.kill("SIGTERM");
      await once(server.child, "exit");
    }
    await stub.close();
  }
});

test("runtime.disabledTools in user config seeds the session and writes back on toggle", async () => {
  const stub = await startStub();
  const { home, configHome, stateHome, project } = tempRoot(
    "atom-web-tools-persist-",
  );
  const configPath = writeUserConfig(configHome, stub.url, {
    runtime: { mode: "yolo", disabledTools: ["webfetch"] },
  });
  const server = await startWebServer({ configHome, stateHome, home, project });
  const client = new AtomLiteClient({
    baseUrl: server.baseUrl,
    password: server.token,
  });
  let sse: SseClient | undefined;
  try {
    const session = await client.createSession({ workspace: project });
    sse = new SseClient(server.baseUrl, server.token, {
      sessionId: session.id,
    });
    await sse.connected;

    const listed = await client.tools(session.id);
    const byName = (snapshot: { entries: any[] }) =>
      new Map(snapshot.entries.map((entry) => [entry.name, entry]));
    assert.equal(byName(listed).get("webfetch").state, "off");
    assert.equal(listed.disabledCount, 1);

    const beforeTurn = sse.events.length;
    await client.input(session.id, "seeded");
    await sse.waitFor((e) => e.type === "turn.completed", beforeTurn);
    const seeded = stub.requests[0];
    assert.ok(!requestToolNames(seeded).includes("webfetch"));
    assert.deepEqual(requestHintLines(seeded), [`${HINT_PREFIX} webfetch.`]);

    const beforeToggle = sse.events.length;
    const updated = await client.setToolEnabled("bash", false, session.id);
    await sse.waitFor(
      (e) => e.type === "tools" && (e.data as any).disabledCount === 2,
      beforeToggle,
    );
    assert.equal(byName(updated).get("bash").state, "off");
    assert.equal(updated.disabledCount, 2);
    const saved = JSON.parse(readFileSync(configPath, "utf8"));
    assert.deepEqual(saved.runtime.disabledTools, ["bash", "webfetch"]);
    assert.equal(saved.defaultProvider, "stub");
  } finally {
    await sse?.close();
    if (server.child.exitCode === null) {
      server.child.kill("SIGTERM");
      await once(server.child, "exit");
    }
    await stub.close();
  }
});
