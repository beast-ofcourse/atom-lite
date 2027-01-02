// E2E: daemon-backed headless CLI runner (runHeadlessOverDaemon) — standalone
// serve --stdio spawning & cleanup, running daemon reuse via --server and
// registration discovery, --json / --mode json NDJSON parity, --no-session
// ephemeral isolation, /btw non-pollution, non-interactive approval/question/UI
// guards, SIGINT/abort cancellation, and server auth/flag error parity.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AtomLiteClient } from "../../dist/client/client.js";
import { runHeadlessOverDaemon } from "../../dist/client/headless-runner.js";
import { QUESTION_UNAVAILABLE } from "../../dist/runtime/questions.js";
import { startDaemon } from "../../dist/server/daemon.js";
import type { DaemonHandle } from "../../dist/server/interfaces.js";
import { serviceRegistrationPath } from "../../dist/service/paths.js";
import {
  PROTOCOL_VERSION,
  type ServiceRegistration,
} from "../../dist/service/protocol.js";
import { writeRegistration } from "../../dist/service/registration.js";
import { startStandalone } from "../../dist/service/standalone.js";
import { VERSION } from "../../dist/version.js";

const ENV_KEYS = [
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "PI_CODING_AGENT_DIR",
  "ATOM_LITE_TELEMETRY",
  "ATOM_LITE_PASSWORD",
  "ATOM_LITE_STANDALONE",
] as const;

interface CapturedProviderRequest {
  stream?: boolean;
  model?: string;
  messages?: Array<{
    role?: string;
    content?: unknown;
    tool_call_id?: string;
    name?: string;
  }>;
  tools?: Array<{
    function?: {
      name?: string;
      parameters?: {
        properties?: {
          __atomToolHash?: { enum?: string[] };
        };
      };
    };
  }>;
}

type StubAction =
  | { kind: "text"; text: string }
  | {
      kind: "tool_call";
      id: string;
      name: string;
      args: Record<string, unknown>;
    }
  | { kind: "delay"; ms: number; text: string };

type StubResponder = (
  requestIndex: number,
  request: CapturedProviderRequest,
) => StubAction | Promise<StubAction>;

interface StubOpenAiServer {
  port: number;
  baseUrl: string;
  requests: CapturedProviderRequest[];
  setResponder(fn: StubResponder): void;
  reset(): void;
  close(): Promise<void>;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function messageContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: { type?: string; text?: string }) =>
      part?.type === "text" ? (part.text ?? "") : "",
    )
    .join("");
}

async function startStubOpenAiServer(): Promise<StubOpenAiServer> {
  const requests: CapturedProviderRequest[] = [];
  let responder: StubResponder = () => ({ kind: "text", text: "stub-ok" });

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: "stub-model", context_length: 65536 }],
        }),
      );
      return;
    }

    if (
      req.method === "POST" &&
      (req.url ?? "").endsWith("/chat/completions")
    ) {
      let parsed: CapturedProviderRequest = {};
      try {
        parsed = JSON.parse(rawBody) as CapturedProviderRequest;
      } catch {
        parsed = {};
      }
      requests.push(parsed);
      let action = await responder(requests.length, parsed);

      if (action.kind === "delay") {
        await new Promise<void>((resolveDelay) => {
          const onClose = () => {
            clearTimeout(timer);
            resolveDelay();
          };
          const timer = setTimeout(() => {
            res.off("close", onClose);
            resolveDelay();
          }, action.ms);
          timer.unref();
          res.once("close", onClose);
        });
        if (req.destroyed || res.destroyed || res.writableEnded) return;
        action = { kind: "text", text: action.text };
      }

      if (parsed.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (action.kind === "tool_call") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: action.id,
                        type: "function",
                        function: {
                          name: action.name,
                          arguments: JSON.stringify(action.args),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: {
                prompt_tokens: 15,
                completion_tokens: 10,
                total_tokens: 25,
              },
            })}\n\n`,
          );
        } else {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: action.text },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 12,
                completion_tokens: 8,
                total_tokens: 20,
              },
            })}\n\n`,
          );
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message:
                action.kind === "tool_call"
                  ? {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: action.id,
                          type: "function",
                          function: {
                            name: action.name,
                            arguments: JSON.stringify(action.args),
                          },
                        },
                      ],
                    }
                  : { role: "assistant", content: action.text },
              finish_reason:
                action.kind === "tool_call" ? "tool_calls" : "stop",
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 6,
            total_tokens: 16,
          },
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  const { port } = server.address() as AddressInfo;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    setResponder(fn: StubResponder): void {
      responder = fn;
    },
    reset(): void {
      requests.length = 0;
      responder = () => ({ kind: "text", text: "stub-ok" });
    },
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      );
    },
  };
}

function captureStreams(): {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  getStdout(): string;
  getStderr(): string;
} {
  let out = "";
  let err = "";
  return {
    stdout: (text: string) => {
      out += text;
    },
    stderr: (text: string) => {
      err += text;
    },
    getStdout: () => out,
    getStderr: () => err,
  };
}

const savedEnv: Record<string, string | undefined> = {};
const activeDaemons = new Set<DaemonHandle>();
const trackedPids = new Set<number>();

let rootDir = "";
let homeDir = "";
let configHomeDir = "";
let stateHomeDir = "";
let agentDir = "";
let workspaceDir = "";
let outsideDir = "";
let sessionsDir = "";
let turnJournalDir = "";
let stubProvider: StubOpenAiServer;

const CLI_MAIN_PATH = resolve(process.cwd(), "dist", "cli", "main.js");

function removeRegFileIfPresent(): void {
  const regPath = serviceRegistrationPath();
  if (existsSync(regPath)) {
    try {
      unlinkSync(regPath);
    } catch {
      // Ignore cleanup race.
    }
  }
}

async function createTestDaemon(password: string): Promise<DaemonHandle> {
  const handle = await startDaemon({
    mode: "service",
    hostname: "127.0.0.1",
    port: 0,
    password,
    workspace: workspaceDir,
    ptyDaemon: false,
    resumeTurns: true,
    sessionsDir,
    turnJournalDir,
    telemetrySurface: "headless",
  });
  activeDaemons.add(handle);
  return handle;
}

async function closeTestDaemon(handle: DaemonHandle): Promise<void> {
  activeDaemons.delete(handle);
  await handle.close();
}

before(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }

  rootDir = mkdtempSync(join(tmpdir(), "atom-e2e-headless-daemon-"));
  homeDir = join(rootDir, "home");
  configHomeDir = join(rootDir, "config");
  stateHomeDir = join(rootDir, "state");
  agentDir = join(rootDir, "agent");
  workspaceDir = join(rootDir, "workspace");
  outsideDir = join(rootDir, "outside");
  sessionsDir = join(configHomeDir, "atom-lite", "sessions");
  turnJournalDir = join(stateHomeDir, "atom-lite", "turns");

  for (const dir of [
    homeDir,
    configHomeDir,
    stateHomeDir,
    agentDir,
    workspaceDir,
    outsideDir,
    join(configHomeDir, "atom-lite"),
    join(stateHomeDir, "atom-lite"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  writeFileSync(join(workspaceDir, "note.txt"), "secret-42\n", "utf8");

  stubProvider = await startStubOpenAiServer();

  writeFileSync(
    join(configHomeDir, "atom-lite", "config.json"),
    JSON.stringify({
      defaultProvider: "stub",
      providers: {
        stub: {
          type: "openai-compatible",
          baseUrl: stubProvider.baseUrl,
          model: "stub-model",
          apiKey: "stub-key",
        },
      },
    }),
    "utf8",
  );

  process.env.HOME = homeDir;
  process.env.XDG_CONFIG_HOME = configHomeDir;
  process.env.XDG_STATE_HOME = stateHomeDir;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.ATOM_LITE_TELEMETRY = "0";
  delete process.env.ATOM_LITE_PASSWORD;
  delete process.env.ATOM_LITE_STANDALONE;
});

after(async () => {
  for (const daemon of [...activeDaemons]) {
    await daemon.close().catch(() => {});
  }
  activeDaemons.clear();

  for (const pid of trackedPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
  trackedPids.clear();

  if (stubProvider) {
    await stubProvider.close().catch(() => {});
  }

  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }

  if (rootDir) {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

describe("headless daemon runner E2E", () => {
  test("1. with no daemon running: spawns standalone serve --stdio, emits exact --json, leaves no registration file and no stray process", async () => {
    removeRegFileIfPresent();
    stubProvider.reset();
    stubProvider.setResponder(() => ({
      kind: "text",
      text: "standalone hello",
    }));

    // 1a. Default out-of-the-box standalone spawning (no deps override).
    const io1 = captureStreams();
    const code1 = await runHeadlessOverDaemon({
      prompt: "say hello",
      workspace: workspaceDir,
      jsonMode: true,
      stdout: io1.stdout,
      stderr: io1.stderr,
      handleSigint: false,
    });

    assert.equal(code1, 0, io1.getStderr());
    assert.equal(io1.getStderr(), "");
    const lines1 = io1.getStdout().trimEnd().split("\n");
    assert.equal(lines1.length, 1);
    const parsed1 = JSON.parse(lines1[0]!) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed1).sort(), ["result", "sessionId"]);
    assert.equal(parsed1.result, "standalone hello");
    assert.equal(typeof parsed1.sessionId, "string");
    assert.ok((parsed1.sessionId as string).length > 0);
    assert.equal(
      existsSync(serviceRegistrationPath()),
      false,
      "standalone run must not create a daemon registration file",
    );

    // 1b. Spy on real startStandalone to confirm PID was live during run and exited cleanly afterward.
    let spawnedPid: number | undefined;
    let aliveWhenSpawned = false;
    const io2 = captureStreams();
    const code2 = await runHeadlessOverDaemon({
      prompt: "verify cleanup",
      workspace: workspaceDir,
      jsonMode: true,
      stdout: io2.stdout,
      stderr: io2.stderr,
      handleSigint: false,
      deps: {
        startStandalone: async (opts) => {
          const handle = await startStandalone({
            ...opts,
            command: [process.execPath, CLI_MAIN_PATH],
            cwd: workspaceDir,
          });
          spawnedPid = handle.pid;
          if (spawnedPid) {
            trackedPids.add(spawnedPid);
            aliveWhenSpawned = isProcessAlive(spawnedPid);
          }
          return handle;
        },
      },
    });

    assert.equal(code2, 0, io2.getStderr());
    assert.ok(
      typeof spawnedPid === "number" && spawnedPid > 0,
      "expected a real standalone child PID",
    );
    assert.equal(aliveWhenSpawned, true);
    assert.equal(
      isProcessAlive(spawnedPid),
      false,
      `standalone child process ${spawnedPid} should have exited cleanly`,
    );
    trackedPids.delete(spawnedPid);
    assert.equal(existsSync(serviceRegistrationPath()), false);
  });

  test("2. with running startDaemon (via --server and via registration discovery): reuses daemon, lists session in GET /api/sessions, daemon stays running", async () => {
    removeRegFileIfPresent();
    stubProvider.reset();
    const password = "daemon-test-password";
    const daemon = await createTestDaemon(password);
    const adminClient = new AtomLiteClient({
      baseUrl: daemon.url,
      password,
    });

    try {
      // 2a. Explicit --server URL with ATOM_LITE_PASSWORD in env.
      stubProvider.setResponder(() => ({
        kind: "text",
        text: "via explicit server",
      }));
      const ioServer = captureStreams();
      const codeServer = await runHeadlessOverDaemon({
        prompt: "hello explicit daemon",
        workspace: workspaceDir,
        server: daemon.url,
        session: "explicit-server-session",
        env: { ...process.env, ATOM_LITE_PASSWORD: password },
        stdout: ioServer.stdout,
        stderr: ioServer.stderr,
        handleSigint: false,
      });

      assert.equal(codeServer, 0, ioServer.getStderr());
      assert.equal(ioServer.getStdout(), "via explicit server\n");
      assert.equal(ioServer.getStderr(), "");

      const sessionsAfterServer = await adminClient.listSessions({
        workspace: workspaceDir,
      });
      assert.ok(
        sessionsAfterServer.some((s) => s.id === "explicit-server-session"),
        "session created over --server must appear in GET /api/sessions",
      );

      const infoAfterServer = await adminClient.info();
      assert.equal(infoAfterServer.status, "ready");
      assert.equal(infoAfterServer.pid, process.pid);

      // 2b. Registration discovery (no --server, no --standalone): must reuse running daemon without spawning standalone.
      const reg: ServiceRegistration = {
        id: "test-daemon-reg-1",
        version: VERSION,
        protocol: PROTOCOL_VERSION,
        url: daemon.url,
        pid: process.pid,
        password,
        startedAt: new Date().toISOString(),
      };
      writeRegistration(reg);

      stubProvider.setResponder(() => ({
        kind: "text",
        text: "via discovered daemon",
      }));
      const ioDisc = captureStreams();
      const codeDisc = await runHeadlessOverDaemon({
        prompt: "hello discovered daemon",
        workspace: workspaceDir,
        jsonMode: true,
        stdout: ioDisc.stdout,
        stderr: ioDisc.stderr,
        handleSigint: false,
        deps: {
          startStandalone: async () => {
            throw new Error(
              "should not spawn standalone when daemon is running",
            );
          },
        },
      });

      assert.equal(codeDisc, 0, ioDisc.getStderr());
      const discPayload = JSON.parse(ioDisc.getStdout().trim()) as {
        result: string;
        sessionId: string;
      };
      assert.equal(discPayload.result, "via discovered daemon");
      assert.ok(discPayload.sessionId);

      const sessionsAfterDisc = await adminClient.listSessions({
        workspace: workspaceDir,
      });
      assert.ok(
        sessionsAfterDisc.some((s) => s.id === discPayload.sessionId),
        "discovered daemon session must appear in GET /api/sessions",
      );

      // 2c. --continue reopens latest session in workspace on the same daemon.
      stubProvider.reset();
      stubProvider.setResponder((_idx, req) => {
        const hasPrev = (req.messages ?? []).some((m) =>
          messageContentText(m.content).includes("hello discovered daemon"),
        );
        return {
          kind: "text",
          text: hasPrev ? "continued-with-history" : "missing-history",
        };
      });
      const ioCont = captureStreams();
      const codeCont = await runHeadlessOverDaemon({
        prompt: "follow up turn",
        workspace: workspaceDir,
        continueSession: true,
        jsonMode: true,
        stdout: ioCont.stdout,
        stderr: ioCont.stderr,
        handleSigint: false,
        deps: {
          startStandalone: async () => {
            throw new Error("should not spawn standalone on --continue");
          },
        },
      });
      assert.equal(codeCont, 0, ioCont.getStderr());
      const contPayload = JSON.parse(ioCont.getStdout().trim()) as {
        result: string;
        sessionId: string;
      };
      assert.equal(contPayload.sessionId, discPayload.sessionId);
      assert.equal(contPayload.result, "continued-with-history");

      // Daemon remains running and healthy afterward.
      const infoFinal = await adminClient.info();
      assert.equal(infoFinal.status, "ready");
      assert.equal(infoFinal.pid, process.pid);
    } finally {
      removeRegFileIfPresent();
      await closeTestDaemon(daemon);
    }
  });

  test("3. --mode json emits ordered NDJSON (tool_call, tool_result, usage, message_end, final result)", async () => {
    removeRegFileIfPresent();
    stubProvider.reset();
    const password = "ndjson-password";
    const daemon = await createTestDaemon(password);

    try {
      stubProvider.setResponder((requestNum, req) => {
        if (requestNum === 1) {
          return {
            kind: "tool_call",
            id: "call_read_1",
            name: "read",
            args: { path: "note.txt" },
          };
        }
        const toolMsg = (req.messages ?? []).find((m) => m.role === "tool");
        const content = toolMsg ? messageContentText(toolMsg.content) : "";
        return {
          kind: "text",
          text: content.includes("secret-42")
            ? "Read note: secret-42"
            : `unexpected tool output: ${content}`,
        };
      });

      const io = captureStreams();
      const code = await runHeadlessOverDaemon({
        prompt: "read note.txt",
        workspace: workspaceDir,
        server: daemon.url,
        password,
        tools: ["read"],
        jsonEventStream: true,
        stdout: io.stdout,
        stderr: io.stderr,
        handleSigint: false,
      });

      assert.equal(code, 0, io.getStderr());
      assert.equal(io.getStderr(), "");

      const rawLines = io.getStdout().trimEnd().split("\n");
      assert.ok(
        rawLines.length >= 5,
        `expected >= 5 NDJSON lines, got ${rawLines.length}`,
      );
      const records = rawLines.map(
        (line) => JSON.parse(line) as Record<string, unknown>,
      );

      const types = records.map((r) => r.type);
      const toolCallIdx = types.indexOf("tool_call");
      const toolResultIdx = types.indexOf("tool_result");
      const usageIdx = types.indexOf("usage");
      const messageEndIdx = types.indexOf("message_end");
      const resultIdx = types.indexOf("result");

      assert.ok(
        toolCallIdx >= 0,
        `expected tool_call in ${JSON.stringify(types)}`,
      );
      assert.ok(
        toolResultIdx >= 0,
        `expected tool_result in ${JSON.stringify(types)}`,
      );
      assert.ok(usageIdx >= 0, `expected usage in ${JSON.stringify(types)}`);
      assert.ok(
        messageEndIdx >= 0,
        `expected message_end in ${JSON.stringify(types)}`,
      );
      assert.equal(
        resultIdx,
        records.length - 1,
        "final NDJSON record must be { type: 'result' }",
      );
      assert.ok(
        toolCallIdx < toolResultIdx,
        `tool_call (${toolCallIdx}) must precede tool_result (${toolResultIdx})`,
      );
      assert.ok(
        toolResultIdx < resultIdx,
        `tool_result (${toolResultIdx}) must precede final result (${resultIdx})`,
      );

      const toolCallRecord = records[toolCallIdx]!;
      assert.equal(toolCallRecord.name, "read");

      const toolResultRecord = records[toolResultIdx]!;
      assert.equal(toolResultRecord.name, "read");
      assert.match(String(toolResultRecord.content ?? ""), /secret-42/);

      const messageEndRecord = records[messageEndIdx]!;
      assert.equal(typeof messageEndRecord.message, "object");
      assert.notEqual(messageEndRecord.message, null);

      const finalRecord = records[resultIdx]!;
      assert.equal(finalRecord.type, "result");
      assert.equal(finalRecord.result, "Read note: secret-42");
      assert.equal(typeof finalRecord.sessionId, "string");
    } finally {
      await closeTestDaemon(daemon);
    }
  });

  test("4. --no-session creates ephemeral session with no JSONL log file on disk and no turn journal", async () => {
    removeRegFileIfPresent();
    stubProvider.reset();
    const password = "ephemeral-password";
    const daemon = await createTestDaemon(password);
    const adminClient = new AtomLiteClient({
      baseUrl: daemon.url,
      password,
    });

    try {
      let journalsSeenMidTurn: string[] = [];
      stubProvider.setResponder(() => {
        if (existsSync(turnJournalDir)) {
          journalsSeenMidTurn = readdirSync(turnJournalDir).filter((name) =>
            name.endsWith(".json"),
          );
        }
        return { kind: "text", text: "ephemeral answer" };
      });

      const io = captureStreams();
      const code = await runHeadlessOverDaemon({
        prompt: "run without persisting",
        workspace: workspaceDir,
        server: daemon.url,
        password,
        noSession: true,
        jsonMode: true,
        stdout: io.stdout,
        stderr: io.stderr,
        handleSigint: false,
      });

      assert.equal(code, 0, io.getStderr());
      const payload = JSON.parse(io.getStdout().trim()) as {
        result: string;
        sessionId: string;
      };
      assert.equal(payload.result, "ephemeral answer");
      assert.ok(payload.sessionId);

      assert.deepEqual(
        journalsSeenMidTurn,
        [],
        "ephemeral turn must not write any turn journal file",
      );
      assert.equal(
        existsSync(join(sessionsDir, `${payload.sessionId}.jsonl`)),
        false,
        "ephemeral session must not write a JSONL file to disk",
      );
      assert.equal(
        existsSync(join(turnJournalDir, `${payload.sessionId}.json`)),
        false,
        "ephemeral session must not leave a turn journal file",
      );

      const listed = await adminClient.listSessions({
        workspace: workspaceDir,
      });
      assert.equal(
        listed.some((s) => s.id === payload.sessionId),
        false,
        "ephemeral session must not appear in persistent session listing",
      );
    } finally {
      await closeTestDaemon(daemon);
    }
  });

  test("5. /btw answers without polluting session messages", async () => {
    removeRegFileIfPresent();
    stubProvider.reset();
    const password = "btw-password";
    const daemon = await createTestDaemon(password);
    const adminClient = new AtomLiteClient({
      baseUrl: daemon.url,
      password,
    });

    try {
      const sessionId = "btw-isolation-session";

      // Turn 1: create normal conversation history.
      stubProvider.setResponder(() => ({
        kind: "text",
        text: "initial reply",
      }));
      const ioInit = captureStreams();
      const initCode = await runHeadlessOverDaemon({
        prompt: "remember the code word banana",
        workspace: workspaceDir,
        server: daemon.url,
        password,
        session: sessionId,
        stdout: ioInit.stdout,
        stderr: ioInit.stderr,
        handleSigint: false,
      });
      assert.equal(initCode, 0, ioInit.getStderr());
      assert.equal(ioInit.getStdout(), "initial reply\n");

      const eventsBefore = await adminClient.sessionEvents(sessionId);
      const messageEventsBefore = eventsBefore.filter(
        (ev) => ev.type === "user_message" || ev.type === "assistant_message",
      );
      assert.equal(messageEventsBefore.length, 2);

      // /btw in plain mode.
      stubProvider.setResponder(() => ({
        kind: "text",
        text: "the code word is banana",
      }));
      const ioBtwPlain = captureStreams();
      const btwPlainCode = await runHeadlessOverDaemon({
        prompt: "/btw what was the code word?",
        workspace: workspaceDir,
        server: daemon.url,
        password,
        session: sessionId,
        stdout: ioBtwPlain.stdout,
        stderr: ioBtwPlain.stderr,
        handleSigint: false,
      });
      assert.equal(btwPlainCode, 0, ioBtwPlain.getStderr());
      assert.equal(ioBtwPlain.getStdout(), "the code word is banana\n");

      // /btw in --json mode.
      stubProvider.setResponder(() => ({
        kind: "text",
        text: "json btw answer",
      }));
      const ioBtwJson = captureStreams();
      const btwJsonCode = await runHeadlessOverDaemon({
        prompt: "/btw quick json check",
        workspace: workspaceDir,
        server: daemon.url,
        password,
        session: sessionId,
        jsonMode: true,
        stdout: ioBtwJson.stdout,
        stderr: ioBtwJson.stderr,
        handleSigint: false,
      });
      assert.equal(btwJsonCode, 0, ioBtwJson.getStderr());
      assert.deepEqual(JSON.parse(ioBtwJson.getStdout().trim()), {
        result: "json btw answer",
        sessionId,
      });

      // Verify zero new user/assistant messages were appended to the session.
      const eventsAfter = await adminClient.sessionEvents(sessionId);
      const messageEventsAfter = eventsAfter.filter(
        (ev) => ev.type === "user_message" || ev.type === "assistant_message",
      );
      assert.equal(
        messageEventsAfter.length,
        messageEventsBefore.length,
        "/btw must not add messages to the session transcript",
      );

      // Empty /btw fails with usage error and exit code 1.
      const ioBtwEmpty = captureStreams();
      const btwEmptyCode = await runHeadlessOverDaemon({
        prompt: "/btw   ",
        workspace: workspaceDir,
        server: daemon.url,
        password,
        session: sessionId,
        stdout: ioBtwEmpty.stdout,
        stderr: ioBtwEmpty.stderr,
        handleSigint: false,
      });
      assert.equal(btwEmptyCode, 1);
      assert.equal(
        ioBtwEmpty.getStderr(),
        "atom-lite: usage: /btw <question>\n",
      );
    } finally {
      await closeTestDaemon(daemon);
    }
  });

  test("6. non-interactive approval is denied immediately and question is dismissed immediately without hanging", async () => {
    removeRegFileIfPresent();
    stubProvider.reset();
    const password = "guards-password";
    const daemon = await createTestDaemon(password);

    try {
      let seenApprovalToolResult = "";
      let seenQuestionToolResult = "";
      let seenExtensionUiToolResult = "";

      const uiExtPath = join(rootDir, "ui-prompt-ext.js");
      writeFileSync(
        uiExtPath,
        [
          "export default (pi) => {",
          "  pi.registerTool({",
          '    name: "ui_prompt_tool",',
          '    label: "UI Prompt",',
          '    description: "Requests confirmation via extension UI.",',
          '    parameters: { type: "object", properties: {} },',
          "    async execute() {",
          '      const ok = await pi.confirm("Continue?", "Need confirmation");',
          '      return { content: [{ type: "text", text: ok ? "confirmed" : "cancelled" }] };',
          "    },",
          "  });",
          "};",
          "",
        ].join("\n"),
        "utf8",
      );

      stubProvider.setResponder((requestNum, req) => {
        if (requestNum === 1) {
          // Trigger approval.requested via bash with cwd outside workspace.
          return {
            kind: "tool_call",
            id: "call_bash_outside",
            name: "bash",
            args: { command: "echo should-not-run", cwd: outsideDir },
          };
        }
        if (requestNum === 2) {
          const toolMsgs = (req.messages ?? []).filter(
            (m) => m.role === "tool",
          );
          const lastTool = toolMsgs[toolMsgs.length - 1];
          seenApprovalToolResult = lastTool
            ? messageContentText(lastTool.content)
            : "";
          // Trigger question.requested via question tool.
          return {
            kind: "tool_call",
            id: "call_question_1",
            name: "question",
            args: {
              questions: [
                {
                  question: "Which option do you prefer?",
                  header: "Choice",
                  options: [
                    { label: "Option A", description: "First option" },
                    { label: "Option B", description: "Second option" },
                  ],
                },
              ],
            },
          };
        }
        if (requestNum === 3) {
          const toolMsgs = (req.messages ?? []).filter(
            (m) => m.role === "tool",
          );
          const lastTool = toolMsgs[toolMsgs.length - 1];
          seenQuestionToolResult = lastTool
            ? messageContentText(lastTool.content)
            : "";
          // Trigger extension.ui.requested via loaded extension tool.
          const uiToolDef = (req.tools ?? []).find(
            (t) => t.function?.name === "ui_prompt_tool",
          );
          const hash =
            uiToolDef?.function?.parameters?.properties?.__atomToolHash
              ?.enum?.[0];
          return {
            kind: "tool_call",
            id: "call_ext_ui_1",
            name: "ui_prompt_tool",
            args: hash ? { __atomToolHash: hash } : {},
          };
        }
        const toolMsgs = (req.messages ?? []).filter((m) => m.role === "tool");
        const lastTool = toolMsgs[toolMsgs.length - 1];
        seenExtensionUiToolResult = lastTool
          ? messageContentText(lastTool.content)
          : "";
        return {
          kind: "text",
          text: "finished after non-interactive guards",
        };
      });

      const startedAt = Date.now();
      const io = captureStreams();
      const code = await runHeadlessOverDaemon({
        prompt: "attempt approval, question, and extension UI",
        workspace: workspaceDir,
        server: daemon.url,
        password,
        tools: ["bash", "question", "ui_prompt_tool"],
        extensions: { paths: [uiExtPath] },
        jsonEventStream: true,
        stdout: io.stdout,
        stderr: io.stderr,
        handleSigint: false,
      });
      const elapsedMs = Date.now() - startedAt;

      assert.equal(code, 0, io.getStderr());
      assert.ok(
        elapsedMs < 15_000,
        `expected non-interactive guards to settle promptly, took ${elapsedMs}ms`,
      );

      assert.match(seenApprovalToolResult, /PATH_OUTSIDE_WORKSPACE/);
      assert.equal(seenQuestionToolResult, QUESTION_UNAVAILABLE);
      assert.equal(seenExtensionUiToolResult, "cancelled");

      const records = io
        .getStdout()
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const toolResults = records.filter((r) => r.type === "tool_result");
      assert.equal(toolResults.length, 3);

      const bashResult = toolResults.find((r) => r.name === "bash");
      assert.ok(bashResult);
      assert.equal(bashResult.isError, true);
      assert.equal(bashResult.content, "PATH_OUTSIDE_WORKSPACE");

      const questionResult = toolResults.find((r) => r.name === "question");
      assert.ok(questionResult);
      assert.equal(questionResult.isError, true);
      assert.equal(questionResult.content, QUESTION_UNAVAILABLE);

      const uiResult = toolResults.find((r) => r.name === "ui_prompt_tool");
      assert.ok(uiResult);
      assert.equal(uiResult.content, "cancelled");

      const finalRecord = records[records.length - 1]!;
      assert.equal(finalRecord.type, "result");
      assert.equal(finalRecord.result, "finished after non-interactive guards");

      // Verify aborting an in-flight turn via signal stops the turn cleanly.
      stubProvider.reset();
      stubProvider.setResponder(() => ({
        kind: "delay",
        ms: 10_000,
        text: "too late",
      }));
      const abortController = new AbortController();
      const abortTimer = setTimeout(() => abortController.abort(), 150);
      const ioAbort = captureStreams();
      const abortCode = await runHeadlessOverDaemon({
        prompt: "slow turn to abort",
        workspace: workspaceDir,
        server: daemon.url,
        password,
        signal: abortController.signal,
        stdout: ioAbort.stdout,
        stderr: ioAbort.stderr,
        handleSigint: false,
      });
      clearTimeout(abortTimer);
      assert.equal(abortCode, 1);
      assert.equal(ioAbort.getStderr(), "atom-lite: USER_CANCELLED\n");
    } finally {
      await closeTestDaemon(daemon);
    }
  });

  test("7. --server with missing/wrong ATOM_LITE_PASSWORD and --server + --standalone fail with exact error messages", async () => {
    removeRegFileIfPresent();
    stubProvider.reset();
    const password = "exact-secret-password";
    const daemon = await createTestDaemon(password);

    try {
      // 7a. Missing ATOM_LITE_PASSWORD (plain mode).
      const ioMissingPlain = captureStreams();
      const codeMissingPlain = await runHeadlessOverDaemon({
        prompt: "hi",
        workspace: workspaceDir,
        server: daemon.url,
        env: {},
        stdout: ioMissingPlain.stdout,
        stderr: ioMissingPlain.stderr,
        handleSigint: false,
      });
      assert.equal(codeMissingPlain, 1);
      assert.equal(ioMissingPlain.getStdout(), "");
      assert.equal(
        ioMissingPlain.getStderr(),
        `atom-lite: Server at ${daemon.url} requires a password; set ATOM_LITE_PASSWORD\n`,
      );

      // 7b. Missing ATOM_LITE_PASSWORD (--json mode).
      const ioMissingJson = captureStreams();
      const codeMissingJson = await runHeadlessOverDaemon({
        prompt: "hi",
        workspace: workspaceDir,
        server: daemon.url,
        env: {},
        jsonMode: true,
        stdout: ioMissingJson.stdout,
        stderr: ioMissingJson.stderr,
        handleSigint: false,
      });
      assert.equal(codeMissingJson, 1);
      assert.equal(ioMissingJson.getStdout(), "");
      assert.deepEqual(JSON.parse(ioMissingJson.getStderr().trim()), {
        error: `Server at ${daemon.url} requires a password; set ATOM_LITE_PASSWORD`,
      });

      // 7c. Wrong ATOM_LITE_PASSWORD (plain mode).
      const ioWrongPlain = captureStreams();
      const codeWrongPlain = await runHeadlessOverDaemon({
        prompt: "hi",
        workspace: workspaceDir,
        server: daemon.url,
        env: { ATOM_LITE_PASSWORD: "wrong-password" },
        stdout: ioWrongPlain.stdout,
        stderr: ioWrongPlain.stderr,
        handleSigint: false,
      });
      assert.equal(codeWrongPlain, 1);
      assert.equal(ioWrongPlain.getStdout(), "");
      assert.equal(
        ioWrongPlain.getStderr(),
        `atom-lite: Server at ${daemon.url} rejected the password\n`,
      );

      // 7d. Wrong ATOM_LITE_PASSWORD (--mode json).
      const ioWrongStream = captureStreams();
      const codeWrongStream = await runHeadlessOverDaemon({
        prompt: "hi",
        workspace: workspaceDir,
        server: daemon.url,
        env: { ATOM_LITE_PASSWORD: "wrong-password" },
        jsonEventStream: true,
        stdout: ioWrongStream.stdout,
        stderr: ioWrongStream.stderr,
        handleSigint: false,
      });
      assert.equal(codeWrongStream, 1);
      assert.equal(ioWrongStream.getStdout(), "");
      assert.deepEqual(JSON.parse(ioWrongStream.getStderr().trim()), {
        error: `Server at ${daemon.url} rejected the password`,
      });

      // 7e. --server + --standalone combined (plain mode).
      const ioCombinedPlain = captureStreams();
      const codeCombinedPlain = await runHeadlessOverDaemon({
        prompt: "hi",
        workspace: workspaceDir,
        server: daemon.url,
        standalone: true,
        stdout: ioCombinedPlain.stdout,
        stderr: ioCombinedPlain.stderr,
        handleSigint: false,
      });
      assert.equal(codeCombinedPlain, 1);
      assert.equal(ioCombinedPlain.getStdout(), "");
      assert.equal(
        ioCombinedPlain.getStderr(),
        "atom-lite: --server and --standalone cannot be combined\n",
      );

      // 7f. --server + --standalone combined (--json mode).
      const ioCombinedJson = captureStreams();
      const codeCombinedJson = await runHeadlessOverDaemon({
        prompt: "hi",
        workspace: workspaceDir,
        server: daemon.url,
        standalone: true,
        jsonMode: true,
        stdout: ioCombinedJson.stdout,
        stderr: ioCombinedJson.stderr,
        handleSigint: false,
      });
      assert.equal(codeCombinedJson, 1);
      assert.equal(ioCombinedJson.getStdout(), "");
      assert.deepEqual(JSON.parse(ioCombinedJson.getStderr().trim()), {
        error: "--server and --standalone cannot be combined",
      });
    } finally {
      await closeTestDaemon(daemon);
    }
  });

  test("8. session flags (--no-tools, --append-system-prompt, --thinking off) and headless /tools /lsp /mcp commands work over daemon", async () => {
    removeRegFileIfPresent();
    stubProvider.reset();
    const password = "flags-password";
    const daemon = await createTestDaemon(password);

    try {
      let sawSystemMarker = false;
      let sawTools: unknown = "unset";
      stubProvider.setResponder((_idx, req) => {
        sawTools = req.tools;
        sawSystemMarker = (req.messages ?? []).some(
          (m) =>
            m.role === "system" &&
            messageContentText(m.content).includes("CUSTOM_SYSTEM_MARKER_99"),
        );
        return { kind: "text", text: "flags-ok" };
      });

      const ioFlags = captureStreams();
      const codeFlags = await runHeadlessOverDaemon({
        prompt: "verify flags",
        workspace: workspaceDir,
        server: daemon.url,
        password,
        noTools: true,
        thinking: "off",
        appendSystemPrompt: "CUSTOM_SYSTEM_MARKER_99",
        timeBudgetSec: 60,
        jsonMode: true,
        stdout: ioFlags.stdout,
        stderr: ioFlags.stderr,
        handleSigint: false,
      });
      assert.equal(codeFlags, 0, ioFlags.getStderr());
      assert.equal(sawSystemMarker, true);
      assert.equal(sawTools, undefined);
      const flagsParsed = JSON.parse(ioFlags.getStdout().trim()) as {
        result: string;
        sessionId: string;
      };
      assert.equal(flagsParsed.result, "flags-ok");

      // /tools list over daemon.
      const ioTools = captureStreams();
      const codeTools = await runHeadlessOverDaemon({
        prompt: "/tools list read",
        workspace: workspaceDir,
        server: daemon.url,
        password,
        noSession: true,
        stdout: ioTools.stdout,
        stderr: ioTools.stderr,
        handleSigint: false,
      });
      assert.equal(codeTools, 0, ioTools.getStderr());
      assert.match(ioTools.getStdout(), /\bread\b/);

      // /lsp status over daemon.
      const ioLsp = captureStreams();
      const codeLsp = await runHeadlessOverDaemon({
        prompt: "/lsp status",
        workspace: workspaceDir,
        server: daemon.url,
        password,
        noSession: true,
        stdout: ioLsp.stdout,
        stderr: ioLsp.stderr,
        handleSigint: false,
      });
      assert.equal(codeLsp, 0, ioLsp.getStderr());
      assert.match(ioLsp.getStdout(), /^LSP: (on|off)\n$/);

      // /mcp status over daemon.
      const ioMcp = captureStreams();
      const codeMcp = await runHeadlessOverDaemon({
        prompt: "/mcp",
        workspace: workspaceDir,
        server: daemon.url,
        password,
        noSession: true,
        stdout: ioMcp.stdout,
        stderr: ioMcp.stderr,
        handleSigint: false,
      });
      assert.equal(codeMcp, 0, ioMcp.getStderr());
      assert.match(ioMcp.getStdout(), /MCP servers:/);
    } finally {
      await closeTestDaemon(daemon);
    }
  });

  test("9. headless --goal runs deterministic Tier-1 checks with exit 0 on pass and exit 2 on unverified failure", async () => {
    removeRegFileIfPresent();
    stubProvider.reset();
    const password = "goal-headless-password";
    const daemon = await createTestDaemon(password);

    try {
      stubProvider.setResponder(() => ({
        kind: "text",
        text: "goal attempt finished",
      }));

      // Passing deterministic check -> short-circuits to complete and exits 0.
      const ioPass = captureStreams();
      const codePass = await runHeadlessOverDaemon({
        prompt: "",
        goal: {
          statement: "Verify echo check",
          criteria: [
            {
              text: "echo check succeeds",
              check: { kind: "command", command: "echo headless-goal-ok" },
            },
          ],
        },
        workspace: workspaceDir,
        server: daemon.url,
        password,
        noSession: true,
        jsonMode: true,
        stdout: ioPass.stdout,
        stderr: ioPass.stderr,
        handleSigint: false,
      });
      assert.equal(codePass, 0, ioPass.getStderr());
      const passPayload = JSON.parse(ioPass.getStdout().trim()) as {
        result: string;
        goal?: { phase?: string; review?: { provenance?: string } };
      };
      assert.equal(passPayload.goal?.phase, "complete");
      assert.equal(passPayload.goal?.review?.provenance, "deterministic");

      // Failing deterministic check -> exhausts fix budget and exits 2.
      const ioFail = captureStreams();
      const codeFail = await runHeadlessOverDaemon({
        prompt: "",
        goal: {
          statement: "Verify failing check",
          criteria: [
            {
              text: "impossible check",
              check: { kind: "command", command: "exit 1" },
            },
          ],
        },
        workspace: workspaceDir,
        server: daemon.url,
        password,
        noSession: true,
        jsonMode: true,
        stdout: ioFail.stdout,
        stderr: ioFail.stderr,
        handleSigint: false,
      });
      assert.equal(codeFail, 2, ioFail.getStderr());
      const failPayload = JSON.parse(ioFail.getStdout().trim()) as {
        goal?: { phase?: string };
      };
      assert.equal(failPayload.goal?.phase, "needs_attention");
    } finally {
      await closeTestDaemon(daemon);
    }
  });
});
