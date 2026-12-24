import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { McpManager, buildMcpEnv } from "../../dist/mcp/index.js";
import { McpServerConfigSchema } from "../../dist/config/schema.js";
import {
  createMcpResourceTools,
  createMcpTools,
} from "../../dist/mcp/tools.js";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { createMcpHttpFixture } from "../fixtures/mcp-http-fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const stdioFixture = join(root, "tests", "fixtures", "mcp-server.mjs");
const httpFixtureScript = join(
  root,
  "tests",
  "fixtures",
  "mcp-http-fixture.mjs",
);

const ctx = (extra: Record<string, unknown> = {}) =>
  ({
    workspace: process.cwd(),
    signal: new AbortController().signal,
    ...extra,
  }) as any;

test("stdio conformance fixture exercises the full MCP surface", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "mcp-conformance-"));
  const manager = new McpManager({
    servers: {
      fixture: McpServerConfigSchema.parse({
        command: process.execPath,
        args: [stdioFixture],
        env: { ATOM_MCP_FIXTURE_MODE: "full" },
        protocol: "legacy",
        startupTimeoutMs: 5000,
        callTimeoutMs: 5000,
      }),
    },
    workspace,
  });
  try {
    const tools = await manager.syncTools();
    const names = tools.map((t) => t.remoteName).sort();
    assert.deepEqual(names, [
      "ask_me",
      "echo",
      "picture",
      "structured",
      "whereami",
    ]);
    assert.match(tools[0].instructions ?? "", /Full fixture instructions/);
    assert.equal(manager.status()[0].protocolVersion, "2025-11-25");
    assert.equal(manager.status()[0].transport, "stdio");

    const byName = new Map(
      createMcpTools(manager).map((t) => [t.definition.name, t]),
    );
    const structured = byName.get("mcp__fixture__structured")!;
    const direct = await structured.execute(
      { id: "1", name: structured.definition.name, arguments: {} },
      ctx({ workspace }),
    );
    assert.deepEqual(direct.structuredContent, {
      answer: 42,
      nested: { ok: true },
    });

    const runtime = new AgentRuntime({
      provider: new FakeProvider([]),
      workspace,
      tools: createMcpTools(manager),
    });
    const viaCodeMode = await runtime.runToolForCodeMode(
      structured.definition.name,
      {},
      { key: "conf-1" },
      ctx({ workspace, codeModeImages: [] }),
    );
    assert.deepEqual(viaCodeMode, { answer: 42, nested: { ok: true } });

    const picture = byName.get("mcp__fixture__picture")!;
    const imageResult = await picture.execute(
      { id: "2", name: picture.definition.name, arguments: {} },
      ctx({ workspace }),
    );
    assert.equal(imageResult.images?.[0].mime, "image/png");

    const resources = manager.resources("fixture");
    assert.ok(resources.some((r) => r.uri === "fixture://note"));
    assert.ok(resources.some((r) => r.uriTemplate === "fixture://item/{id}"));
    const [, readTool] = createMcpResourceTools(manager);
    const note = await readTool.execute(
      {
        id: "3",
        name: readTool.definition.name,
        arguments: { server: "fixture", uri: "fixture://note" },
      },
      ctx({ workspace }),
    );
    assert.equal(note.content, "note body");
    const blob = await readTool.execute(
      {
        id: "4",
        name: readTool.definition.name,
        arguments: { server: "fixture", uri: "fixture://blob" },
      },
      ctx({ workspace }),
    );
    const saved = blob.content.match(/saved to (\S+) \((\d+) bytes\)/);
    assert.ok(saved, blob.content);
    assert.deepEqual([...readFileSync(saved[1])], [0, 1, 2, 255]);

    const promptText = await manager.invokePromptCommand(
      "fixture",
      "greet",
      `"Ada Lovelace" !`,
    );
    assert.equal(promptText, "Hello Ada Lovelace!");

    const askMe = byName.get("mcp__fixture__ask_me")!;
    const elicited = await askMe.execute(
      { id: "5", name: askMe.definition.name, arguments: {} },
      ctx({
        workspace,
        questions: {
          nonInteractive: false,
          handler: async () => ({
            status: "answered",
            answers: [["Ada"], ["blue"], ["a"]],
          }),
        },
      }),
    );
    const elicitation = JSON.parse(elicited.content);
    assert.deepEqual(elicitation.content, {
      name: "Ada",
      color: "blue",
      tags: ["a"],
    });

    const whereami = byName.get("mcp__fixture__whereami")!;
    const roots = await whereami.execute(
      { id: "6", name: whereami.definition.name, arguments: {} },
      ctx({ workspace }),
    );
    assert.equal(roots.content, pathToFileURL(workspace).href);
  } finally {
    await manager.close();
  }
});

test("HTTP conformance fixture exercises tools, resources, prompts and instructions", async () => {
  const fixture: any = createMcpHttpFixture({
    callResult: {
      content: [{ type: "text", text: "http structured" }],
      structuredContent: { via: "http" },
    },
  });
  const { url } = await fixture.listen();
  const manager = new McpManager({
    servers: {
      remote: McpServerConfigSchema.parse({
        url,
        protocol: "legacy",
        startupTimeoutMs: 5000,
        callTimeoutMs: 5000,
      }),
    },
  });
  try {
    await manager.syncTools();
    assert.equal(manager.status()[0].state, "ready");
    assert.match(
      manager.tools()[0].instructions ?? "",
      /HTTP fixture instructions/,
    );
    const [tool] = createMcpTools(manager);
    const res = await tool.execute(
      { id: "1", name: tool.definition.name, arguments: {} },
      ctx(),
    );
    assert.deepEqual(res.structuredContent, { via: "http" });
    assert.ok(
      manager.resources("remote").some((r) => r.uri === "fixture://note"),
    );
    const text = await manager.invokePromptCommand(
      "remote",
      "greet",
      "World !",
    );
    assert.equal(text, "Hello World!");
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("stdio children never inherit host secrets", () => {
  process.env.ATOM_MCP_CONFORMANCE_SECRET = "do-not-leak";
  try {
    const env = buildMcpEnv({});
    assert.equal(env.ATOM_MCP_CONFORMANCE_SECRET, undefined);
    assert.equal(buildMcpEnv({ DECLARED: "yes" }).DECLARED, "yes");
  } finally {
    delete process.env.ATOM_MCP_CONFORMANCE_SECRET;
  }
});

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) walkFiles(path, out);
    else if (stat.size < 2_000_000) out.push(path);
  }
  return out;
}

test("CLI end-to-end: /mcp status and an MCP prompt command over HTTP", async () => {
  const fixtureProcess = spawn(process.execPath, [httpFixtureScript, "0"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(
        () => reject(new Error("fixture did not start")),
        10000,
      );
      fixtureProcess.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        const match = /PORT (\d+)/.exec(buffer);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      fixtureProcess.once("error", reject);
    });

    const home = mkdtempSync(join(tmpdir(), "mcp-cli-home-"));
    const configHome = join(home, "config");
    const project = join(home, "project");
    mkdirSync(join(configHome, "atom-lite"), { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(configHome, "atom-lite", "config.json"),
      JSON.stringify({
        defaultProvider: "none",
        providers: {},
        mcpServers: {
          remote: {
            url: `http://127.0.0.1:${port}/mcp`,
            protocol: "legacy",
          },
        },
      }),
    );
    const env = {
      ...process.env,
      ATOM_LITE_TELEMETRY: "0",
      HOME: home,
      XDG_CONFIG_HOME: configHome,
    };
    const cli = (args: string[]) =>
      spawnSync(
        process.execPath,
        [join(root, "dist", "cli", "main.js"), ...args],
        {
          cwd: project,
          env,
          encoding: "utf8",
          timeout: 60000,
        },
      );

    const statusRun = cli(["--json", "/mcp"]);
    assert.equal(statusRun.status, 0, statusRun.stderr);
    const statusOut = JSON.parse(
      statusRun.stdout.trim().split("\n").pop() ?? "{}",
    );
    assert.match(String(statusOut.result), /remote/);
    assert.match(String(statusOut.result), /http/);
    assert.match(String(statusOut.result), /ready/);

    const promptRun = cli(["--json", "/remote:greet World !"]);
    assert.equal(promptRun.status, 0, promptRun.stderr);
    const files = walkFiles(home);
    const found = files.some((file) => {
      try {
        return readFileSync(file, "utf8").includes("Hello World!");
      } catch {
        return false;
      }
    });
    assert.ok(found, "prompt text reached a persisted session turn");
  } finally {
    fixtureProcess.kill();
  }
});
