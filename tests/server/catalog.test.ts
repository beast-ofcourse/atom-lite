// Live HTTP integration tests for all /api/* catalog endpoints against real
// startDaemon(): /api/models, /api/providers, /api/agents, /api/skills,
// /api/commands, /api/mcp (+ enable/reconnect), /api/extensions (+ reload),
// /api/workspaces/trust, /api/doctor, /api/directories, /api/usage,
// /api/telemetry, /api/tools (+ toggle + 409), /api/lsp (+ toggle + 409),
// and /api/subagents (+ transcript + stop).

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Isolate environment BEFORE dynamically importing daemon modules.
const isolatedRoot = realpathSync(
  mkdtempSync(join(tmpdir(), "atom-catalog-api-")),
);
const isolatedHome = join(isolatedRoot, "home");
const isolatedConfig = join(isolatedRoot, "config");
const isolatedState = join(isolatedRoot, "state");
const isolatedPi = join(isolatedRoot, "pi");
const defaultWorkspace = join(isolatedRoot, "workspace");
for (const dir of [
  isolatedHome,
  isolatedConfig,
  isolatedState,
  isolatedPi,
  defaultWorkspace,
]) {
  mkdirSync(dir, { recursive: true });
}
process.env.HOME = isolatedHome;
process.env.XDG_CONFIG_HOME = isolatedConfig;
process.env.XDG_STATE_HOME = isolatedState;
process.env.PI_CODING_AGENT_DIR = isolatedPi;
process.env.ATOM_LITE_TELEMETRY = "0";

const { startDaemon } = await import("../../dist/server/daemon.js");
const { writeUserConfig } = await import("../../dist/config/write.js");
const { shutdownLsp } = await import("../../dist/lsp/index.js");
import type { DaemonEvent } from "../../dist/server/protocol.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { ModelRequest, ModelResponse } from "../../dist/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const mcpStdioFixture = join(repoRoot, "tests", "fixtures", "mcp-server.mjs");

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(isolatedRoot, prefix)));
}

function jsonReq(
  port: number,
  password: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any; text: string }> {
  const payload =
    body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : undefined;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        agent: false,
        headers: {
          authorization: `Bearer ${password}`,
          ...(payload !== undefined
            ? {
                "content-type": "application/json",
                "content-length": String(payload.byteLength),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any = undefined;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            // Non-JSON response.
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

interface SseClient {
  events: DaemonEvent[];
  waitFor(
    predicate: (ev: DaemonEvent) => boolean,
    fromIndex?: number,
    timeoutMs?: number,
  ): Promise<DaemonEvent>;
  close(): void;
}

function connectSse(
  port: number,
  password: string,
  query = "",
): Promise<SseClient> {
  return new Promise((resolveConnect, rejectConnect) => {
    const events: DaemonEvent[] = [];
    const listeners = new Set<(ev: DaemonEvent) => void>();
    let connected = false;
    let buffer = "";
    let resRef: IncomingMessage | undefined;

    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: `/api/event${query ? `?${query}` : ""}`,
        method: "GET",
        agent: false,
        headers: { authorization: `Bearer ${password}` },
      },
      (res) => {
        resRef = res;
        if (res.statusCode !== 200) {
          rejectConnect(new Error(`SSE failed with status ${res.statusCode}`));
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let idx: number;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!frame.startsWith("data: ")) continue;
            const parsed = JSON.parse(frame.slice(6)) as DaemonEvent;
            events.push(parsed);
            if (!connected && parsed.type === "server.connected") {
              connected = true;
              resolveConnect({
                events,
                waitFor(predicate, fromIndex = 0, timeoutMs = 6000) {
                  for (let i = fromIndex; i < events.length; i++) {
                    if (predicate(events[i])) return Promise.resolve(events[i]);
                  }
                  return new Promise((resWait, rejWait) => {
                    const timer = setTimeout(() => {
                      listeners.delete(onEv);
                      rejWait(
                        new Error(
                          `SSE timeout waiting for event (seen ${events.length}: ${events.map((e) => e.type).join(", ")})`,
                        ),
                      );
                    }, timeoutMs);
                    const onEv = (ev: DaemonEvent) => {
                      if (predicate(ev)) {
                        clearTimeout(timer);
                        listeners.delete(onEv);
                        resWait(ev);
                      }
                    };
                    listeners.add(onEv);
                  });
                },
                close() {
                  resRef?.destroy();
                  req.destroy();
                },
              });
            }
            for (const fn of [...listeners]) fn(parsed);
          }
        });
      },
    );
    req.on("error", (err) => {
      if (!connected) rejectConnect(err);
    });
    req.end();
  });
}

function lastUserText(request: ModelRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const msg = request.messages[i];
    if (msg.role !== "user") continue;
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((p: any) => (p?.type === "text" ? (p.text ?? "") : ""))
        .join("");
    }
  }
  return "";
}

function lastToolResultText(request: ModelRequest): string | undefined {
  const last = request.messages[request.messages.length - 1];
  if (!last || last.role !== "tool") return undefined;
  if (typeof last.content === "string") return last.content;
  if (Array.isArray(last.content)) {
    return last.content
      .map((p: any) => (p?.type === "text" ? (p.text ?? "") : ""))
      .join("");
  }
  return undefined;
}

function textResponse(
  text: string,
  usage?: { input: number; output: number },
): ModelResponse {
  return {
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
    },
    toolCalls: [],
    finishReason: "stop",
    ...(usage ? { usage } : {}),
  };
}

function makeDeferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  label: string,
  timeoutMs = 6000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

after(async () => {
  await shutdownLsp().catch(() => {});
  try {
    rmSync(isolatedRoot, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
});

describe("catalog endpoints live HTTP integration", () => {
  test("models, providers, agents, skills, commands, MCP (+ enable/reconnect), extensions (+ reload), workspaces/trust, doctor, directories, usage, telemetry, tools (+ 409), and lsp (+ 409)", async () => {
    const password = "catalog-secret";
    const ws = makeTempDir("ws-cat-");
    const subDirA = join(ws, "alpha-dir");
    const subDirB = join(ws, "beta-dir");
    mkdirSync(subDirA, { recursive: true });
    mkdirSync(subDirB, { recursive: true });

    // Seed project skill, project primary agent, prompt template, and project extension.
    const skillDir = join(ws, ".agents", "skills", "cat-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: cat-skill\ndescription: Catalog skill description\n---\n# Cat Skill\n",
      "utf8",
    );

    const agentDir = join(ws, ".atom-lite", "agents");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "cat-agent.md"),
      "---\nname: cat-agent\ndescription: Catalog project agent\nmode: primary\n---\nYou are cat-agent.\n",
      "utf8",
    );

    const promptDir = join(ws, ".atom-lite", "prompts");
    mkdirSync(promptDir, { recursive: true });
    writeFileSync(
      join(promptDir, "cat-tmpl.md"),
      "---\ndescription: Catalog template\n---\nRun checks\n",
      "utf8",
    );

    const extDir = join(ws, ".atom-lite", "extensions");
    mkdirSync(extDir, { recursive: true });
    const extPath = join(extDir, "cat-ext.js");
    writeFileSync(
      extPath,
      [
        "export default (api) => {",
        "  api.registerCommand({",
        "    name: 'cat-v1',",
        "    description: 'Catalog v1 command',",
        "    run() { return 'v1'; },",
        "  });",
        "};",
      ].join("\n"),
      "utf8",
    );

    // Configure user config with a configured model provider AND the real stdio MCP fixture.
    writeUserConfig({
      defaultProvider: "local-mock",
      providers: {
        "local-mock": {
          type: "openai-compatible",
          baseUrl: "http://127.0.0.1:1/v1",
          model: "mock-model-1",
          apiKey: "mock-key",
        },
      },
      mcpServers: {
        fixture: {
          command: process.execPath,
          args: [mcpStdioFixture],
          env: { ATOM_MCP_FIXTURE_MODE: "full" },
          protocol: "legacy",
          startupTimeoutMs: 5000,
          callTimeoutMs: 5000,
        },
      },
      usage: { ledgerEnabled: true },
    });

    let gateRun = makeDeferred();
    let enteredGate = makeDeferred();
    let gateNext = false;

    const provider: ProviderAdapter = {
      id: "fake",
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const prompt = lastUserText(request);
        if (gateNext) {
          gateNext = false;
          enteredGate.resolve();
          await Promise.race([
            gateRun.promise,
            new Promise<void>((res) => {
              if (request.signal?.aborted) res();
              request.signal?.addEventListener("abort", () => res(), {
                once: true,
              });
            }),
          ]);
        }
        return textResponse(`ok:${prompt}`, { input: 120, output: 45 });
      },
    };

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: ws,
      providerOverride: provider,
    });

    let sse: SseClient | undefined;
    try {
      // 1. GET /api/models (before opening any session)
      const modelsBefore = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/models?workspace=${encodeURIComponent(ws)}`,
      );
      assert.equal(modelsBefore.status, 200);
      assert.ok(Array.isArray(modelsBefore.json.models));
      assert.ok(
        modelsBefore.json.models.some(
          (m: any) => m.provider === "local-mock" && m.model === "mock-model-1",
        ),
      );

      // 2. GET /api/providers + POST /api/providers/connect error handling
      const providersRes = await jsonReq(
        daemon.port,
        password,
        "GET",
        "/api/providers",
      );
      assert.equal(providersRes.status, 200);
      assert.ok(Array.isArray(providersRes.json.providers));
      assert.ok(providersRes.json.providers.length > 0);
      assert.ok(
        providersRes.json.providers.some((p: any) => p.id === "ollama"),
      );

      const connectUnknown = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/providers/connect",
        { id: "nonexistent-provider-xyz" },
      );
      assert.equal(connectUnknown.status, 400);

      // 3. GET /api/skills (workspace-scoped)
      const skillsRes = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/skills?workspace=${encodeURIComponent(ws)}`,
      );
      assert.equal(skillsRes.status, 200);
      assert.ok(
        skillsRes.json.skills.some((s: any) => s.name === "cat-skill"),
        `expected cat-skill in ${JSON.stringify(skillsRes.json.skills)}`,
      );

      // 4. Untrusted workspace: project agent and prompt template hidden until trusted.
      const agentsUntrusted = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/agents?workspace=${encodeURIComponent(ws)}`,
      );
      assert.equal(agentsUntrusted.status, 200);
      assert.equal(
        agentsUntrusted.json.agents.some((a: any) => a.name === "cat-agent"),
        false,
      );

      // 5. GET /api/doctor (global without open sessions)
      const doctorGlobal = await jsonReq(
        daemon.port,
        password,
        "GET",
        "/api/doctor",
      );
      assert.equal(doctorGlobal.status, 200);
      assert.match(doctorGlobal.json.text, /Atom-lite daemon/);

      // 6. GET /api/directories (valid + invalid 400)
      const dirsRes = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/directories?path=${encodeURIComponent(ws)}`,
      );
      assert.equal(dirsRes.status, 200);
      assert.equal(dirsRes.json.listing.path, ws);
      assert.deepEqual(
        dirsRes.json.listing.directories.map((d: any) => d.name),
        ["alpha-dir", "beta-dir"],
      );
      const dirsBad = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/directories?path=${encodeURIComponent(join(ws, "does-not-exist"))}`,
      );
      assert.equal(dirsBad.status, 400);

      // 7. POST /api/telemetry
      const telRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/telemetry",
        { args: "status" },
      );
      assert.equal(telRes.status, 200);
      assert.ok(Array.isArray(telRes.json.lines));
      assert.ok(telRes.json.lines.length > 0);

      // 8. GET /api/mcp + enable/disable + reconnect + 404 unknown
      await waitUntil(async () => {
        const res = await jsonReq(daemon.port, password, "GET", "/api/mcp");
        return Boolean(
          res.json?.servers?.some(
            (s: any) => s.name === "fixture" && s.state === "ready",
          ),
        );
      }, "MCP stdio fixture to connect");

      const mcpList = await jsonReq(daemon.port, password, "GET", "/api/mcp");
      assert.equal(mcpList.status, 200);
      const fixtureServer = mcpList.json.servers.find(
        (s: any) => s.name === "fixture",
      );
      assert.ok(fixtureServer);
      assert.equal(fixtureServer.enabled, true);
      assert.ok(fixtureServer.toolCount > 0);
      assert.ok(
        fixtureServer.tools.some((t: string) => t.includes("echo")),
        `expected echo tool in ${JSON.stringify(fixtureServer.tools)}`,
      );

      const mcpDisable = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/mcp/fixture/enabled",
        { enabled: false },
      );
      assert.equal(mcpDisable.status, 200);
      assert.equal(
        mcpDisable.json.servers.find((s: any) => s.name === "fixture").enabled,
        false,
      );

      const mcpEnable = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/mcp/fixture/enabled",
        { enabled: true },
      );
      assert.equal(mcpEnable.status, 200);
      assert.equal(
        mcpEnable.json.servers.find((s: any) => s.name === "fixture").enabled,
        true,
      );

      const mcpReconnect = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/mcp/fixture/reconnect",
        {},
      );
      assert.equal(mcpReconnect.status, 200);
      assert.equal(
        mcpReconnect.json.servers.find((s: any) => s.name === "fixture").state,
        "ready",
      );

      const mcpMissing = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/mcp/no-such-server/reconnect",
        {},
      );
      assert.equal(mcpMissing.status, 404);

      // 9. POST /api/workspaces/trust + open session + extensions + commands + reload
      const trustInvalid = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/workspaces/trust",
        { workspace: ws, decision: "maybe" },
      );
      assert.equal(trustInvalid.status, 400);

      const trustAllow = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/workspaces/trust",
        { workspace: ws, decision: "allow" },
      );
      assert.equal(trustAllow.status, 200);
      assert.deepEqual(trustAllow.json, { ok: true });

      const agentsTrusted = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/agents?workspace=${encodeURIComponent(ws)}`,
      );
      assert.equal(agentsTrusted.status, 200);
      assert.ok(
        agentsTrusted.json.agents.some((a: any) => a.name === "cat-agent"),
      );

      // Create a session so extensions, tools, models, commands, doctor, and usage attach to it.
      const created = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        {
          workspace: ws,
          tools: ["read", "write"],
        },
      );
      assert.equal(created.status, 201);
      const id = created.json.session.id as string;
      assert.equal(created.json.session.trusted, true);

      // GET /api/commands includes extension command, prompt template, and skill.
      const cmdsV1 = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/commands?workspace=${encodeURIComponent(ws)}`,
      );
      assert.equal(cmdsV1.status, 200);
      assert.ok(
        cmdsV1.json.extensionCommands.some((c: any) => c.name === "cat-v1"),
      );
      assert.ok(
        cmdsV1.json.promptTemplates.some((p: any) => p.name === "cat-tmpl"),
      );
      assert.ok(cmdsV1.json.skills.some((s: any) => s.name === "cat-skill"));

      // GET /api/extensions + POST /api/extensions/reload picks up on-disk edits.
      const extReport = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/extensions?workspace=${encodeURIComponent(ws)}`,
      );
      assert.equal(extReport.status, 200);
      assert.equal(typeof extReport.json.report, "string");

      writeFileSync(
        extPath,
        [
          "export default (api) => {",
          "  api.registerCommand({",
          "    name: 'cat-v2',",
          "    description: 'Catalog v2 command',",
          "    run() { return 'v2'; },",
          "  });",
          "};",
        ].join("\n"),
        "utf8",
      );
      const reloaded = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/extensions/reload",
        {},
      );
      assert.equal(reloaded.status, 200);
      assert.deepEqual(reloaded.json, { ok: true });

      const cmdsV2 = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/commands?workspace=${encodeURIComponent(ws)}`,
      );
      assert.equal(cmdsV2.status, 200);
      assert.ok(
        cmdsV2.json.extensionCommands.some((c: any) => c.name === "cat-v2"),
      );
      assert.equal(
        cmdsV2.json.extensionCommands.some((c: any) => c.name === "cat-v1"),
        false,
      );

      // GET /api/doctor?sessionId=
      const doctorSession = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/doctor?sessionId=${encodeURIComponent(id)}`,
      );
      assert.equal(doctorSession.status, 200);
      assert.match(doctorSession.json.text, /Doctor:/);
      assert.match(doctorSession.json.text, /provider generate: ok/);

      // Run one completed turn so /api/usage has real usage data.
      sse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(id)}`,
      );
      const uTurn = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "record usage" },
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === uTurn.json.turnId,
      );

      const usageRes = await jsonReq(
        daemon.port,
        password,
        "GET",
        "/api/usage",
      );
      assert.equal(usageRes.status, 200);
      assert.ok(Array.isArray(usageRes.json.breakdown));

      // 10. GET /api/tools + POST /api/tools/:name/enabled
      const toolsRes = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/tools?sessionId=${encodeURIComponent(id)}`,
      );
      assert.equal(toolsRes.status, 200);
      assert.ok(toolsRes.json.entries.some((e: any) => e.name === "read"));

      const disableTool = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/tools/read/enabled",
        { enabled: false, sessionId: id },
      );
      assert.equal(disableTool.status, 200);
      assert.equal(
        disableTool.json.entries.find((e: any) => e.name === "read").state,
        "off",
      );

      const enableTool = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/tools/read/enabled",
        { enabled: true, sessionId: id },
      );
      assert.equal(enableTool.status, 200);
      assert.notEqual(
        enableTool.json.entries.find((e: any) => e.name === "read").state,
        "off",
      );

      // 11. GET /api/lsp + POST /api/lsp
      const lspGet = await jsonReq(daemon.port, password, "GET", "/api/lsp");
      assert.equal(lspGet.status, 200);
      assert.equal(typeof lspGet.json.enabled, "boolean");

      const lspOff = await jsonReq(daemon.port, password, "POST", "/api/lsp", {
        enabled: false,
      });
      assert.equal(lspOff.status, 200);
      assert.equal(lspOff.json.enabled, false);

      const lspOn = await jsonReq(daemon.port, password, "POST", "/api/lsp", {
        enabled: true,
      });
      assert.equal(lspOn.status, 200);
      assert.equal(lspOn.json.enabled, true);

      // 12. 409 turn_running on both /api/tools/:name/enabled and /api/lsp while turn is running!
      gateNext = true;
      gateRun = makeDeferred();
      enteredGate = makeDeferred();
      const runningIdx = sse.events.length;
      const tRun = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "hold for 409 checks" },
      );
      await enteredGate.promise;

      const toolBusy = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/tools/read/enabled",
        { enabled: false, sessionId: id },
      );
      assert.equal(toolBusy.status, 409);
      assert.equal(toolBusy.json.error.code, "turn_running");
      assert.equal(
        toolBusy.json.error.message,
        "cannot change tools while a turn is running",
      );

      const lspBusy = await jsonReq(daemon.port, password, "POST", "/api/lsp", {
        enabled: false,
      });
      assert.equal(lspBusy.status, 409);
      assert.equal(lspBusy.json.error.code, "turn_running");
      assert.equal(
        lspBusy.json.error.message,
        "cannot change LSP while a turn is running",
      );

      gateRun.resolve();
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tRun.json.turnId,
        runningIdx,
      );

      // Deny/reset workspace trust flips session.trusted back to false.
      await jsonReq(daemon.port, password, "POST", "/api/workspaces/trust", {
        workspace: ws,
        decision: "deny",
      });
      const deniedState = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${id}`,
      );
      assert.equal(deniedState.json.session.trusted, false);

      await jsonReq(daemon.port, password, "POST", "/api/workspaces/trust", {
        workspace: ws,
        decision: "reset",
      });
    } finally {
      gateRun.resolve();
      sse?.close();
      await daemon.close();
      writeUserConfig({});
    }
  });

  test("subagents catalog: GET /api/subagents, GET /api/subagents/:taskId/transcript, POST /api/subagents/:taskId/stop, and POST /api/subagents/stop", async () => {
    const password = "subagents-secret";
    const ws = makeTempDir("ws-subagents-");

    // Loopback mock OpenAI server so child subagent turns run locally and can
    // be gated/inspected/cancelled deterministically with zero external network.
    let subagentHold = makeDeferred();
    let subagentEntered = makeDeferred();
    let holdSubagentRequests = true;

    const mockSubLlm = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let wantsStream = false;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          wantsStream = Boolean(parsed?.stream);
        } catch {
          // Ignore malformed request body.
        }
        const respond = () => {
          if (res.writableEnded || res.destroyed) return;
          if (wantsStream) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-sub",
                object: "chat.completion.chunk",
                created: 1700000000,
                model: "sub-m",
                choices: [
                  {
                    index: 0,
                    delta: { role: "assistant", content: "subagent complete" },
                    finish_reason: "stop",
                  },
                ],
              })}\n\n`,
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          const body = JSON.stringify({
            id: "chatcmpl-sub",
            object: "chat.completion",
            created: 1700000000,
            model: "sub-m",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "subagent complete" },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 12,
              completion_tokens: 4,
              total_tokens: 16,
            },
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(body);
        };
        if (holdSubagentRequests) {
          subagentEntered.resolve();
          void subagentHold.promise.then(respond);
        } else {
          respond();
        }
      });
    });
    await new Promise<void>((r) => mockSubLlm.listen(0, "127.0.0.1", r));
    const subPort = (mockSubLlm.address() as AddressInfo).port;

    writeUserConfig({
      providers: {
        fake: {
          type: "openai-compatible",
          baseUrl: `http://127.0.0.1:${subPort}/v1`,
          model: "sub-m",
          apiKey: "local-sub-key",
        },
      },
      subagents: {
        isolation: "readonly",
      },
    });

    let callSeq = 0;
    const provider: ProviderAdapter = {
      id: "fake",
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const toolRes = lastToolResultText(request);
        if (toolRes !== undefined) {
          return textResponse(`launched:${toolRes.slice(0, 80)}`);
        }
        const prompt = lastUserText(request);
        if (prompt.startsWith("LAUNCH:")) {
          const title = prompt.slice("LAUNCH:".length);
          const tc = {
            id: `sub-tc-${++callSeq}`,
            name: "task",
            arguments: {
              action: "start",
              kind: "subagent",
              agent: "explore",
              title,
              params: { prompt: `Investigate ${title}`, isolation: "readonly" },
            },
          };
          return {
            message: { role: "assistant", toolCalls: [tc] },
            toolCalls: [tc],
            finishReason: "tool_calls",
          };
        }
        return textResponse("done");
      },
    };

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: ws,
      providerOverride: provider,
    });

    let sse: SseClient | undefined;
    try {
      const created = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        {
          workspace: ws,
          mode: "yolo",
          tools: ["task", "read"],
        },
      );
      assert.equal(created.status, 201);
      const id = created.json.session.id as string;

      sse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(id)}`,
      );

      // Initially empty subagent roster and 404 for unknown transcript.
      const emptyList = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/subagents?sessionId=${encodeURIComponent(id)}`,
      );
      assert.equal(emptyList.status, 200);
      assert.deepEqual(emptyList.json, { subagents: [] });

      const missingTranscript = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/subagents/no-such-task/transcript?sessionId=${encodeURIComponent(id)}`,
      );
      assert.equal(missingTranscript.status, 404);

      // Launch subagent #1 (held open by loopback server).
      const t1 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "LAUNCH:Worker One" },
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === t1.json.turnId,
      );
      await subagentEntered.promise;

      const list1 = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/subagents?sessionId=${encodeURIComponent(id)}`,
      );
      assert.equal(list1.status, 200);
      assert.equal(list1.json.subagents.length, 1);
      const task1 = list1.json.subagents[0];
      assert.equal(task1.title, "Worker One");
      assert.equal(task1.status, "running");

      // GET /api/subagents/:taskId/transcript returns transcript for the running subagent.
      const tr1 = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/subagents/${encodeURIComponent(task1.id)}/transcript?sessionId=${encodeURIComponent(id)}`,
      );
      assert.equal(tr1.status, 200);
      assert.equal(tr1.json.transcript.taskId, task1.id);

      // Stop subagent #1 via POST /api/subagents/:taskId/stop.
      const stopOne = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/subagents/${encodeURIComponent(task1.id)}/stop?sessionId=${encodeURIComponent(id)}`,
        {},
      );
      assert.equal(stopOne.status, 200);
      assert.deepEqual(stopOne.json, { ok: true });

      await waitUntil(async () => {
        const res = await jsonReq(
          daemon.port,
          password,
          "GET",
          `/api/subagents?sessionId=${encodeURIComponent(id)}`,
        );
        return (
          res.json?.subagents?.find((s: any) => s.id === task1.id)?.status ===
          "cancelled"
        );
      }, "subagent #1 to transition to cancelled");

      // Launch subagent #2 and stop all via POST /api/subagents/stop.
      subagentEntered = makeDeferred();
      const t2Idx = sse.events.length;
      const t2 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "LAUNCH:Worker Two" },
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === t2.json.turnId,
        t2Idx,
      );
      await subagentEntered.promise;

      const stopAll = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/subagents/stop?sessionId=${encodeURIComponent(id)}`,
        {},
      );
      assert.equal(stopAll.status, 200);
      assert.deepEqual(stopAll.json, { ok: true });

      await waitUntil(async () => {
        const res = await jsonReq(
          daemon.port,
          password,
          "GET",
          `/api/subagents?sessionId=${encodeURIComponent(id)}`,
        );
        return (
          res.json?.subagents?.length === 2 &&
          res.json.subagents.every((s: any) => s.status === "cancelled")
        );
      }, "all subagents cancelled");
    } finally {
      holdSubagentRequests = false;
      subagentHold.resolve();
      sse?.close();
      await daemon.close();
      mockSubLlm.closeAllConnections?.();
      await new Promise<void>((r) => mockSubLlm.close(() => r()));
      writeUserConfig({});
    }
  });
});
