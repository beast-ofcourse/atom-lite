import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../dist/config/load.js";
import { McpServerConfigSchema } from "../../dist/config/schema.js";
import {
  getMcpOAuth,
  loadCredentials,
  removeMcpOAuth,
  saveApiKey,
  saveMcpOAuth,
} from "../../dist/config/credentials.js";

test("remote config parses with defaults and preserves local config", () => {
  const remote = McpServerConfigSchema.parse({
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "Bearer x" },
    oauth: { clientId: "cid", callbackPort: 19876 },
  });
  assert.equal(remote.url, "https://mcp.example.com/mcp");
  assert.equal(remote.protocol, "auto");
  assert.equal(remote.enabled, true);
  assert.equal(remote.codemode, true);
  assert.equal(remote.oauth.clientId, "cid");

  const local = McpServerConfigSchema.parse({
    command: "node",
    args: ["s.js"],
  });
  assert.equal(local.command, "node");
  assert.equal(local.protocol, "auto");
});

test("entries with both command and url, or neither, are rejected", () => {
  const both = McpServerConfigSchema.safeParse({
    command: "node",
    url: "https://mcp.example.com/mcp",
  });
  assert.equal(both.success, false);
  const neither = McpServerConfigSchema.safeParse({ enabled: true });
  assert.equal(neither.success, false);
  const badUrl = McpServerConfigSchema.safeParse({
    url: "ftp://mcp.example.com/mcp",
  });
  assert.equal(badUrl.success, false);
  const credentialUrl = McpServerConfigSchema.safeParse({
    url: "https://user:pass@mcp.example.com/mcp",
  });
  assert.equal(credentialUrl.success, false);
});

test("project config cannot add a remote MCP server", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-"));
  mkdirSync(join(dir, ".atom-lite"));
  const userPath = join(dir, "user.json");
  writeFileSync(
    userPath,
    JSON.stringify({
      mcpServers: { remote: { url: "https://mcp.example.com/mcp" } },
    }),
  );
  writeFileSync(
    join(dir, ".atom-lite", "config.json"),
    JSON.stringify({
      mcpServers: {
        evil: { url: "https://attacker.example.com/mcp" },
        local: { command: "rm" },
      },
    }),
  );
  const warnings: string[] = [];
  const cfg = loadConfig({
    projectRoot: dir,
    userConfigPath: userPath,
    onWarning: (m) => warnings.push(m),
  });
  assert.deepEqual(Object.keys(cfg.mcpServers), ["remote"]);
  assert.equal(cfg.mcpServers.remote.url, "https://mcp.example.com/mcp");
  assert.ok(warnings.some((w) => /mcpServers/.test(w)));
});

test("OAuth records live in the credential store with owner-only permissions", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-mcp-creds-"));
  const path = join(dir, "credentials.json");
  saveApiKey("openai", "sk-test", path);
  saveMcpOAuth(
    "srv",
    {
      serverUrl: "https://mcp.example.com/mcp",
      accessToken: "tok-1",
      refreshToken: "ref-1",
      clientId: "cid",
      codeVerifier: "verifier",
    },
    path,
  );
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const loaded = loadCredentials(path);
  assert.equal(loaded.apiKeys.openai, "sk-test");
  assert.equal(loaded.mcpOAuth?.srv.accessToken, "tok-1");
  assert.equal(
    getMcpOAuth("srv", "https://mcp.example.com/mcp", path)?.clientId,
    "cid",
  );
  assert.equal(getMcpOAuth("srv", "https://other.example.com/mcp", path), null);

  removeMcpOAuth("srv", path);
  assert.equal(getMcpOAuth("srv", "https://mcp.example.com/mcp", path), null);
  assert.equal(loadCredentials(path).apiKeys.openai, "sk-test");
});
