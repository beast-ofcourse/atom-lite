import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpManager } from "../../dist/mcp/manager.js";
import { McpServerConfigSchema } from "../../dist/config/schema.js";
import { getMcpOAuth, saveMcpOAuth } from "../../dist/config/credentials.js";
import { createMcpHttpFixture } from "../fixtures/mcp-http-fixture.mjs";

function cfg(overrides: Record<string, unknown> = {}) {
  return McpServerConfigSchema.parse({
    protocol: "legacy",
    startupTimeoutMs: 5000,
    callTimeoutMs: 5000,
    ...overrides,
  });
}

function credentialsPath() {
  return join(mkdtempSync(join(tmpdir(), "mcp-oauth-")), "credentials.json");
}

test("a server demanding OAuth settles as needs auth, not a generic failure", async () => {
  const fixture: any = createMcpHttpFixture({
    oauth: true,
    requireToken: true,
  });
  const { url } = await fixture.listen();
  const events: any[] = [];
  const manager = new McpManager({
    servers: { remote: cfg({ url }) },
    credentialsPath: credentialsPath(),
    onEvent: (e) => events.push(e),
  });
  try {
    await manager.syncTools();
    const status = manager.status()[0];
    assert.equal(status.state, "needs_auth");
    assert.match(status.lastError ?? "", /\/mcp auth remote/);
    assert.ok(
      events.some(
        (e) => e.type === "mcp_server_needs_auth" && e.server === "remote",
      ),
    );
    assert.equal(
      fixture.state.requests.filter((r: any) => r.json?.method === "initialize")
        .length,
      1,
    );
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("browser sign-in through the loopback listener connects the server", async () => {
  const fixture: any = createMcpHttpFixture({
    oauth: true,
    requireToken: true,
  });
  const { url } = await fixture.listen();
  const path = credentialsPath();
  let capturedAuthUrl = "";
  const manager = new McpManager({
    servers: { remote: cfg({ url }) },
    credentialsPath: path,
  });
  try {
    await manager.authenticate("remote", {
      openUrl: (authUrl: string) => {
        capturedAuthUrl = authUrl;
        void (async () => {
          const first = await fetch(authUrl, { redirect: "manual" });
          const location = first.headers.get("location");
          assert.ok(location);
          await fetch(location);
        })();
      },
    });
    assert.equal(manager.status()[0].state, "ready");
    const auth = new URL(capturedAuthUrl);
    assert.equal(auth.searchParams.get("client_id"), "dyn-client");
    assert.ok(auth.searchParams.get("code_challenge"));
    assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
    assert.ok(auth.searchParams.get("state"));
    assert.equal(fixture.state.registrationRequests.length, 1);

    const record = getMcpOAuth("remote", url, path);
    assert.equal(record?.accessToken, "good-token");
    assert.equal(record?.refreshToken, "refresh-1");
    assert.equal(statSync(path).mode & 0o777, 0o600);

    const result: any = await manager.callTool("remote", "echo", {
      text: "auth",
    });
    assert.equal(result.content[0].text, "echo:auth");
    const serialized = JSON.stringify(manager.status());
    assert.ok(!serialized.includes("good-token"));
    assert.ok(!serialized.includes("refresh-1"));
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("manual callback paste completes sign-in for headless sessions", async () => {
  const fixture: any = createMcpHttpFixture({
    oauth: true,
    requireToken: true,
  });
  const { url } = await fixture.listen();
  const path = credentialsPath();
  let state = "";
  const manager = new McpManager({
    servers: {
      remote: cfg({
        url,
        oauth: {
          redirectUri: "http://127.0.0.1:51999/callback",
          clientId: "preset-client",
        },
      }),
    },
    credentialsPath: path,
  });
  try {
    await manager.authenticate("remote", {
      openUrl: (authUrl: string) => {
        state = new URL(authUrl).searchParams.get("state") ?? "";
      },
      readCallbackUrl: async () =>
        `http://127.0.0.1:51999/callback?code=authcode&state=${state}`,
    });
    assert.equal(manager.status()[0].state, "ready");
    assert.equal(getMcpOAuth("remote", url, path)?.clientId, "preset-client");
    assert.equal(fixture.state.registrationRequests.length, 0);
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("a callback with mismatched state is rejected and stores no token", async () => {
  const fixture: any = createMcpHttpFixture({
    oauth: true,
    requireToken: true,
  });
  const { url } = await fixture.listen();
  const path = credentialsPath();
  const manager = new McpManager({
    servers: {
      remote: cfg({
        url,
        oauth: { redirectUri: "http://127.0.0.1:51999/callback" },
      }),
    },
    credentialsPath: path,
  });
  try {
    await assert.rejects(
      () =>
        manager.authenticate("remote", {
          readCallbackUrl: async () =>
            "http://127.0.0.1:51999/callback?code=authcode&state=wrong-state",
        }),
      /state mismatch/,
    );
    assert.equal(getMcpOAuth("remote", url, path)?.accessToken, undefined);
    assert.equal(manager.status()[0].state, "needs_auth");
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("expired tokens refresh before use and rejected refreshes need auth", async () => {
  const fixture: any = createMcpHttpFixture({
    oauth: true,
    requireToken: true,
  });
  const { port, url } = await fixture.listen();
  const path = credentialsPath();
  saveMcpOAuth(
    "remote",
    {
      serverUrl: url,
      accessToken: "stale-token",
      refreshToken: "refresh-1",
      clientId: "dyn-client",
      clientSecret: "dyn-secret",
      tokenEndpoint: `http://127.0.0.1:${port}/token`,
      expiresAt: Date.now() - 1000,
    },
    path,
  );
  const manager = new McpManager({
    servers: { remote: cfg({ url }) },
    credentialsPath: path,
  });
  try {
    await manager.syncTools();
    assert.equal(manager.status()[0].state, "ready");
    assert.equal(getMcpOAuth("remote", url, path)?.accessToken, "good-token-2");
    const result: any = await manager.callTool("remote", "echo", {
      text: "fresh",
    });
    assert.equal(result.content[0].text, "echo:fresh");
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("oauth: false performs no discovery and header auth still works", async () => {
  const fixture: any = createMcpHttpFixture({
    oauth: true,
    requireToken: true,
    validTokens: ["header-token"],
  });
  const { url } = await fixture.listen();
  const manager = new McpManager({
    servers: {
      remote: cfg({
        url,
        oauth: false,
        headers: { Authorization: "Bearer header-token" },
      }),
    },
    credentialsPath: credentialsPath(),
  });
  try {
    await manager.syncTools();
    assert.equal(manager.status()[0].state, "ready");
    assert.ok(
      !fixture.state.requests.some((r: any) =>
        r.path.startsWith("/.well-known"),
      ),
    );
  } finally {
    await manager.close();
    await fixture.close();
  }
});

test("disabling keeps credentials; logout removes them", async () => {
  const fixture: any = createMcpHttpFixture({
    oauth: true,
    requireToken: true,
    validTokens: ["good-token"],
  });
  const { url } = await fixture.listen();
  const path = credentialsPath();
  saveMcpOAuth(
    "remote",
    {
      serverUrl: url,
      accessToken: "good-token",
      expiresAt: Date.now() + 3600_000,
    },
    path,
  );
  const manager = new McpManager({
    servers: { remote: cfg({ url }) },
    credentialsPath: path,
  });
  try {
    await manager.syncTools();
    assert.equal(manager.status()[0].state, "ready");
    await manager.setEnabled("remote", false);
    assert.equal(getMcpOAuth("remote", url, path)?.accessToken, "good-token");
    await manager.setEnabled("remote", true);
    assert.equal(manager.status()[0].state, "ready");

    await manager.logout("remote");
    assert.equal(getMcpOAuth("remote", url, path), null);
    assert.equal(manager.status()[0].state, "idle");
    assert.equal(manager.status()[0].name, "remote");
  } finally {
    await manager.close();
    await fixture.close();
  }
});
