// E2E: the shipped binary serves the web surface over the unified daemon
// HTTP JSON + SSE protocol. A real HTTP+SSE client runs a turn that hits the
// read tool outside the workspace, answers the approval, and gets the tool
// result and final answer back. No external network: the provider is a local
// stub OpenAI-compatible server.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { AtomLiteClient } from "../../dist/client/client.js";
import { parseSseStream } from "../../dist/client/sse.js";
import type { DaemonEvent } from "../../dist/server/protocol.js";

const root = mkdtempSync(join(tmpdir(), "atom-e2e-web-"));
const home = join(root, "home");
const configHome = join(root, "config");
const stateHome = join(root, "state");
const agentDir = join(root, "agent");
const project = join(root, "project");
for (const dir of [home, configHome, stateHome, agentDir, project]) {
  mkdirSync(dir, { recursive: true });
}
const outsidePath = join(root, "outside.txt");
writeFileSync(outsidePath, "E2E-WEB-OUTSIDE\n");
writeFileSync(join(project, "inside.txt"), "E2E-WEB-INSIDE\n");

let requests = 0;
const stub: Server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks).toString("utf8");
  if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ data: [{ id: "probe-model", context_length: 65_536 }] }),
    );
    return;
  }
  if (req.method === "POST" && (req.url ?? "").endsWith("/chat/completions")) {
    let system = "";
    try {
      const parsed = JSON.parse(body) as {
        messages?: Array<{ content?: unknown }>;
      };
      const first = parsed.messages?.[0]?.content;
      if (typeof first === "string") system = first;
    } catch {
      // fall through to the turn responses
    }
    if (system.includes("expert prompt engineer")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "Rewrite: read the outside file",
              },
            },
          ],
          usage: { prompt_tokens: 8, completion_tokens: 6, total_tokens: 14 },
        }),
      );
      return;
    }
    requests++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requests === 1) {
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_read_1",
                    function: {
                      name: "read",
                      arguments: JSON.stringify({ path: outsidePath }),
                    },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
    } else {
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "The outside file says E2E-WEB-OK" } }],
        })}\n\n`,
      );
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
await new Promise<void>((resolve) =>
  stub.listen(0, "127.0.0.1", () => resolve()),
);
stub.unref();
const stubPort = (stub.address() as { port: number }).port;

const userConfigDir = join(configHome, "atom-lite");
mkdirSync(userConfigDir, { recursive: true });
writeFileSync(
  join(userConfigDir, "config.json"),
  JSON.stringify({
    defaultProvider: "stub",
    providers: {
      stub: {
        type: "openai-compatible",
        baseUrl: `http://127.0.0.1:${stubPort}/v1`,
        model: "e2e-model",
        apiKey: "e2e-key",
      },
    },
    modelOverrides: {
      "stub/e2e-model": {
        reasoning: true,
        reasoningOptions: [{ type: "effort", values: ["low", "high"] }],
      },
    },
    promptRewrite: { provider: "stub", model: "e2e-model" },
  }),
);

const probeConfigHome = join(root, "probe-config");
const probeUserConfigDir = join(probeConfigHome, "atom-lite");
mkdirSync(probeUserConfigDir, { recursive: true });
writeFileSync(
  join(probeUserConfigDir, "config.json"),
  JSON.stringify({
    defaultProvider: "probe",
    providers: {
      probe: {
        type: "openai-compatible",
        baseUrl: `http://127.0.0.1:${stubPort}/v1`,
        model: "probe-model",
        apiKey: "e2e-key",
      },
    },
  }),
);

let child: ChildProcess | undefined;
after(() => {
  try {
    stub.close();
  } catch {
    // best effort
  }
  if (child && child.exitCode === null && !child.killed) child.kill("SIGKILL");
});

/** Real HTTP SSE subscriber built on Node fetch + parseSseStream. */
class SseClient {
  readonly events: DaemonEvent[] = [];
  subscriberId = "";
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
            if (subId) {
              this.subscriberId = subId;
              resolveConnected({ subscriberId: subId });
            }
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
    timeoutMs = 15_000,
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

function startServer(serverConfigHome = configHome): Promise<{
  url: string;
  baseUrl: string;
  token: string;
}> {
  child = spawn(
    process.execPath,
    [
      join(process.cwd(), "dist", "cli", "main.js"),
      "serve",
      "0",
      "--no-browser",
    ],
    {
      cwd: project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: home,
        XDG_CONFIG_HOME: serverConfigHome,
        XDG_STATE_HOME: stateHome,
        PI_CODING_AGENT_DIR: agentDir,
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(new Error(`web server did not start:\n${output}`)),
      20_000,
    );
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(
        /atom-lite: web UI at (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/,
      );
      if (match) {
        clearTimeout(timer);
        const parsed = new URL(match[1]);
        const token = parsed.searchParams.get("token") ?? "";
        resolve({ url: match[1], baseUrl: parsed.origin, token });
      }
    };
    child?.stdout?.on("data", onData);
    child?.stderr?.on("data", onData);
    child?.on("exit", (code) => {
      if (!/atom-lite: web UI at/.test(output)) {
        clearTimeout(timer);
        reject(new Error(`server exited (${code}):\n${output}`));
      }
    });
  });
}

test("the real binary serves a turn with a tool approval over the web protocol", async () => {
  const { baseUrl, token } = await startServer();
  assert.ok(token.length > 0, "printed URL includes the daemon token");

  let sse: SseClient | undefined;
  try {
    // Auth and foreign-origin protection.
    const noAuthApi = await fetch(`${baseUrl}/api/info`);
    assert.equal(noAuthApi.status, 401, "missing token is rejected on API");
    const badAuthApi = await fetch(`${baseUrl}/api/info?token=wrong-token`);
    assert.equal(badAuthApi.status, 401, "wrong token is rejected on API");
    const noAuthPage = await fetch(`${baseUrl}/`);
    assert.equal(noAuthPage.status, 401, "missing token is rejected on /");
    const foreignOrigin = await fetch(
      `${baseUrl}/api/info?token=${encodeURIComponent(token)}`,
      { headers: { Origin: "http://evil.example.test" } },
    );
    assert.equal(foreignOrigin.status, 403, "foreign Origin is forbidden");

    const client = new AtomLiteClient({ baseUrl, password: token });
    const info = await client.info();
    assert.equal(info.status, "ready");
    assert.ok(info.pid > 0);

    const session = await client.createSession({ workspace: project });
    assert.ok(session.id, "the server reports its session");
    assert.equal(session.provider, "stub");
    assert.equal(session.model, "e2e-model");

    sse = new SseClient(baseUrl, token, { sessionId: session.id });
    const connected = await sse.connected;
    assert.ok(connected.subscriberId, "SSE reports subscriberId");

    // Catalog, model switching, variant selection, and prompt rewrite.
    const skills = await client.skills(project);
    assert.ok(Array.isArray(skills), "skills come from the real registry");

    const models = await client.models({ workspace: project, refresh: true });
    assert.ok(
      models.some(
        (item) =>
          item.provider === session.provider && item.model === session.model,
      ),
      "the live catalog contains the configured model",
    );

    const switched = await client.setModel(
      session.id,
      session.provider,
      session.model,
    );
    assert.equal(switched.provider, session.provider);
    assert.equal(switched.model, session.model);
    assert.ok(
      !sse.events.some(
        (event) =>
          event.type === "error" &&
          /before initialization/.test(
            String((event.data as { message?: string })?.message ?? ""),
          ),
      ),
      "the real serve callbacks do not touch TUI-only state",
    );

    const beforeVariant = sse.events.length;
    const variantUpdated = await client.setVariant(session.id, "high");
    assert.equal(variantUpdated.variant, "high");
    const variantEvent = await sse.waitFor<{ session: { variant: string } }>(
      (event) =>
        event.type === "session.updated" &&
        (event.data as { session?: { variant?: string } })?.session?.variant ===
          "high",
      beforeVariant,
    );
    assert.equal(variantEvent.data.session.variant, "high");

    const rewritten = await client.rewritePrompt(session.id, "read outside");
    assert.equal(rewritten, "Rewrite: read the outside file");

    // Workspace file tree & file reads.
    const treeRes = await fetch(
      `${baseUrl}/tree?workspace=${encodeURIComponent(project)}&token=${encodeURIComponent(token)}`,
    );
    assert.equal(treeRes.status, 200);
    const tree = (await treeRes.json()) as {
      entries: Array<{ name: string; type: string }>;
    };
    assert.ok(
      tree.entries.some(
        (entry) => entry.name === "inside.txt" && entry.type === "file",
      ),
      "workspace /tree lists project files",
    );

    const fileRes = await fetch(
      `${baseUrl}/file?workspace=${encodeURIComponent(project)}&path=inside.txt&token=${encodeURIComponent(token)}`,
    );
    assert.equal(fileRes.status, 200);
    assert.equal(await fileRes.text(), "E2E-WEB-INSIDE\n");
    assert.ok(fileRes.headers.get("x-file-revision"));

    const escapeRes = await fetch(
      `${baseUrl}/file?workspace=${encodeURIComponent(project)}&path=../outside.txt&token=${encodeURIComponent(token)}`,
    );
    assert.equal(escapeRes.status, 403, "workspace /file blocks traversal");

    // Turn hitting `read` outside workspace requires approval.
    await client.input(session.id, "read the outside file");
    const approval = await sse.waitFor<{
      id: string;
      turnId: string;
      request: { command: string; tool?: string };
    }>((event) => event.type === "approval.requested");
    assert.match(approval.data.request.command, /read /);
    assert.equal(approval.data.request.tool, "read");
    assert.ok(
      !sse.events.some((event) => event.type === "turn.completed"),
      "the turn waits for the approval",
    );

    await client.approval(
      session.id,
      approval.data.id,
      "approve",
      approval.data.turnId,
    );
    const completed = await sse.waitFor<{ outcome: string }>(
      (event) => event.type === "turn.completed",
    );
    assert.equal(completed.data.outcome, "completed");

    const toolCall = sse.events.find(
      (event) =>
        event.type === "agent.event" &&
        (event.data as { event?: { type?: string } })?.event?.type ===
          "tool_call",
    );
    assert.ok(toolCall, "tool_call event arrived");
    assert.equal((toolCall.data as any).event.name, "read");
    assert.equal((toolCall.data as any).event.args.path, outsidePath);

    const toolResult = sse.events.find(
      (event) =>
        event.type === "agent.event" &&
        (event.data as { event?: { type?: string } })?.event?.type ===
          "tool_result",
    );
    assert.ok(toolResult, "tool_result event arrived");
    assert.match((toolResult.data as any).event.content, /E2E-WEB-OUTSIDE/);

    const assistantText = sse.events
      .filter(
        (event) =>
          event.type === "agent.event" &&
          ((event.data as any).event?.type === "assistant_text" ||
            (event.data as any).event?.type === "assistant_delta"),
      )
      .map((event) => (event.data as any).event.text ?? "")
      .join("");
    assert.match(assistantText, /E2E-WEB-OK/);
    assert.ok(requests >= 2, "the provider ran the tool round-trip");

    // The same durable log the terminal would read.
    const sessionsDir = join(userConfigDir, "sessions");
    const files = readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl"));
    assert.ok(files.length > 0, "a session log was written");
    const log = files
      .map((f) => readFileSync(join(sessionsDir, f), "utf8"))
      .join("\n");
    assert.match(log, /"user_message"/);
    assert.match(log, /"tool_result"/);
    assert.match(log, /E2E-WEB-OUTSIDE/);
    assert.match(log, /"assistant_message"/);
    assert.match(log, /"variant_selected"/);
  } finally {
    await sse?.close();
    child?.kill("SIGTERM");
  }
  const [code] = (await once(child!, "exit")) as [number | null];
  assert.equal(code, 0, "SIGTERM shuts the server down cleanly");
});

test("the web model list and the runtime show the same probed context window", async () => {
  const { baseUrl, token } = await startServer(probeConfigHome);
  const client = new AtomLiteClient({ baseUrl, password: token });
  try {
    const session = await client.createSession({ workspace: project });
    const models = await client.models({ workspace: project });
    const listed = models.find((model) => model.model === "probe-model");
    assert.equal(listed?.contextWindow, 65_536);
    assert.equal(session.context?.contextWindow, listed?.contextWindow);
    assert.equal(
      listed?.reasoning,
      false,
      "a non-reasoning model is reported explicitly",
    );
  } finally {
    child?.kill("SIGTERM");
    if (child && child.exitCode === null) await once(child, "exit");
  }
});
