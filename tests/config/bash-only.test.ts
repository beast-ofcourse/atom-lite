// Contract: runtime.bashOnly is a user-config-only boolean, default false,
// that seeds the runtime's bash-only mode at startup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../dist/config/load.js";
import { BASH_ONLY_INSTRUCTION } from "../../dist/runtime/modes.js";
import { AgentRuntime } from "../../dist/agent/loop.js";
import { FakeProvider } from "../../dist/providers/fake.js";
import { bashTool, readTool } from "../../dist/tools/index.js";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "bash-only-config-"));
}

test("runtime.bashOnly defaults to false", () => {
  const dir = workspace();
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
  });
  assert.equal(cfg.runtime.bashOnly, false);
});

test("user config runtime.bashOnly: true enables it", () => {
  const dir = workspace();
  const userPath = join(dir, "user.json");
  writeFileSync(userPath, JSON.stringify({ runtime: { bashOnly: true } }));
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.equal(cfg.runtime.bashOnly, true);
});

test("project config cannot enable runtime.bashOnly", () => {
  const dir = workspace();
  mkdirSync(join(dir, ".atom-lite"));
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({ runtime: { bashOnly: true } }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
    onWarning: (message) => warnings.push(message),
  });
  assert.equal(cfg.runtime.bashOnly, false);
  assert.ok(
    warnings.some((warning) => warning.includes("bashOnly")),
    warnings.join("\n"),
  );
});

test("user runtime.bashOnly wins over project config", () => {
  const dir = workspace();
  mkdirSync(join(dir, ".atom-lite"));
  const userPath = join(dir, "user.json");
  writeFileSync(userPath, JSON.stringify({ runtime: { bashOnly: true } }));
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({ runtime: { bashOnly: false } }),
  );
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  assert.equal(cfg.runtime.bashOnly, true);
});

test("loading user config and toggling the runtime flag does not rewrite the config file", async () => {
  const dir = workspace();
  const userPath = join(dir, "user.json");
  const original = JSON.stringify({ runtime: { bashOnly: true } });
  writeFileSync(userPath, original);
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  const runtime = new AgentRuntime({
    provider: new FakeProvider([{ text: "done" }]),
    workspace: dir,
    tools: [readTool, bashTool],
    bashOnly: cfg.runtime.bashOnly,
    codeMode: { enabled: false },
  });
  runtime.setBashOnly(false);
  runtime.setBashOnly(true);
  assert.equal(readFileSync(userPath, "utf8"), original);
  assert.deepEqual(
    runtime.providerTools().map((tool) => tool.definition.name),
    ["bash"],
  );
});

test("startup seeded from user config offers only bash and injects the instruction", async () => {
  const dir = workspace();
  const userPath = join(dir, "user.json");
  writeFileSync(userPath, JSON.stringify({ runtime: { bashOnly: true } }));
  const cfg = loadConfig({ projectRoot: dir, userConfigPath: userPath });
  const requests: any[] = [];
  const provider = new FakeProvider([{ text: "done" }], {
    respond: (request) => {
      requests.push(request);
      return undefined;
    },
  });
  const runtime = new AgentRuntime({
    provider,
    workspace: dir,
    tools: [readTool, bashTool],
    bashOnly: cfg.runtime.bashOnly,
    codeMode: { enabled: true, mode: "direct" },
  });
  await runtime.runAgentTurn(
    "hi",
    {
      id: "s",
      workspace: dir,
      messages: [],
      appendMessage() {},
      appendEvent() {},
    },
    new AbortController().signal,
  );
  assert.deepEqual(
    (requests[0].tools ?? []).map((tool: any) => tool.name),
    ["bash"],
  );
  assert.ok(
    (requests[0].messages ?? []).some(
      (message: any) =>
        message.role === "system" && message.content === BASH_ONLY_INSTRUCTION,
    ),
    "startup from config carries the bash-only instruction",
  );
});

test("startup seeded from default config offers the full surface", async () => {
  const dir = workspace();
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: join(dir, "nope.json"),
  });
  const runtime = new AgentRuntime({
    provider: new FakeProvider([{ text: "done" }]),
    workspace: dir,
    tools: [readTool, bashTool],
    bashOnly: cfg.runtime.bashOnly,
    codeMode: { enabled: false },
  });
  assert.deepEqual(
    runtime.providerTools().map((tool) => tool.definition.name),
    ["read", "bash"],
  );
});
