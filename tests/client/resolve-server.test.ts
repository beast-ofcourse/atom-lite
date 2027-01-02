import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolveServer } from "../../dist/client/resolve-server.js";
import type {
  ServiceLifecycleDeps,
  StandaloneHandle,
} from "../../dist/service/interfaces.js";

async function startInfoServer(options: {
  password?: string;
  version?: string;
  statusCode?: number;
}): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url !== "/api/info") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (options.password) {
      const expected = `Basic ${Buffer.from(`atom-lite:${options.password}`).toString("base64")}`;
      if (req.headers.authorization !== expected) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { code: "unauthorized", message: "Authentication required" },
          }),
        );
        return;
      }
    }
    const status = options.statusCode ?? 200;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        version: options.version ?? "1.1.7",
        protocol: 1,
        pid: process.pid,
        status: "ready",
        urls: [],
        workspace: "/tmp/ws",
        capabilities: { persistentTerminals: true, nativePicker: false },
        paths: { state: "/s", config: "/c", sessions: "/sess" },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

function makeDeps(
  overrides: Partial<ServiceLifecycleDeps> = {},
): ServiceLifecycleDeps {
  return {
    discover: async () => undefined,
    ensure: async () => ({ url: "http://127.0.0.1:7317" }),
    stop: async () => {},
    startStandalone: async () => ({
      endpoint: { url: "http://127.0.0.1:9999" },
      close: async () => {},
    }),
    readServiceConfig: () => ({}),
    ...overrides,
  };
}

describe("resolveServer", () => {
  test("rejects combining --server and --standalone", async () => {
    await assert.rejects(
      () =>
        resolveServer({
          server: "http://127.0.0.1:7317",
          standalone: true,
        }),
      { message: "--server and --standalone cannot be combined" },
    );
  });

  test("validates explicit server URL strictly", async () => {
    const invalidUrls = [
      "",
      "not-a-url",
      "ftp://127.0.0.1:7317",
      "ws://127.0.0.1:7317",
      "http://user:pass@127.0.0.1:7317",
      "http://user@127.0.0.1:7317",
      "http://127.0.0.1:7317?token=abc",
      "http://127.0.0.1:7317?",
      "http://127.0.0.1:7317#section",
      "http://127.0.0.1:7317#",
    ];

    for (const bad of invalidUrls) {
      await assert.rejects(
        () => resolveServer({ server: bad }),
        { message: "Invalid server URL" },
        `expected Invalid server URL for ${JSON.stringify(bad)}`,
      );
    }
  });

  test("probes remote server, normalizes trailing slashes, checks auth, and warns on version mismatch", async () => {
    const srv = await startInfoServer({ password: "pw1", version: "2.0.0" });
    try {
      let spawned = false;
      const deps = makeDeps({
        discover: async () => {
          spawned = true;
          return undefined;
        },
        ensure: async () => {
          spawned = true;
          return { url: "http://nope" };
        },
        startStandalone: async () => {
          spawned = true;
          return { endpoint: { url: "http://nope" }, close: async () => {} };
        },
      });

      // 401 without password
      await assert.rejects(
        () =>
          resolveServer({
            server: `${srv.url}/`,
            env: {},
            deps,
          }),
        {
          message: `Server at ${srv.url} requires a password; set ATOM_LITE_PASSWORD`,
        },
      );

      // 401 with wrong password from env
      await assert.rejects(
        () =>
          resolveServer({
            server: `${srv.url}/`,
            env: { ATOM_LITE_PASSWORD: "wrong" },
            deps,
          }),
        {
          message: `Server at ${srv.url} rejected the password`,
        },
      );

      // Success with matching password from env and version mismatch warning
      const stderrLines: string[] = [];
      const resolved = await resolveServer({
        server: `${srv.url}///`,
        version: "1.1.7",
        env: { ATOM_LITE_PASSWORD: "pw1" },
        stderr: (text) => stderrLines.push(text),
        deps,
      });

      assert.equal(resolved.mode, "remote");
      assert.equal(resolved.endpoint.url, srv.url);
      assert.deepEqual(resolved.endpoint.auth, {
        type: "basic",
        username: "atom-lite",
        password: "pw1",
      });
      assert.deepEqual(stderrLines, [
        `Warning: Server at ${srv.url} has version 2.0.0; this client is 1.1.7. Continuing anyway.\n`,
      ]);
      await resolved.close();

      // Explicit password overrides env, matching version emits no warning
      stderrLines.length = 0;
      const resolved2 = await resolveServer({
        server: srv.url,
        password: "pw1",
        version: "2.0.0",
        env: { ATOM_LITE_PASSWORD: "wrong" },
        stderr: (text) => stderrLines.push(text),
        deps,
      });
      assert.equal(resolved2.mode, "remote");
      assert.deepEqual(stderrLines, []);
      assert.equal(spawned, false);
    } finally {
      await srv.close();
    }
  });

  test("reports network errors cleanly when remote server is unreachable", async () => {
    const failingFetch: typeof fetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    await assert.rejects(
      () =>
        resolveServer({
          server: "http://127.0.0.1:19999/",
          fetch: failingFetch,
          env: {},
        }),
      {
        message:
          "Could not reach server at http://127.0.0.1:19999: ECONNREFUSED",
      },
    );
  });

  test("starts standalone when --standalone, ATOM_LITE_STANDALONE=1, or service config disabled", async () => {
    const surfaces: Array<string | undefined> = [];
    let closedCount = 0;

    const handle: StandaloneHandle = {
      endpoint: { url: "http://127.0.0.1:41234" },
      pid: 777,
      close: async () => {
        closedCount += 1;
      },
    };

    const deps = makeDeps({
      startStandalone: async (opts) => {
        surfaces.push(opts?.surface);
        return handle;
      },
    });

    // 1) Explicit standalone flag
    const r1 = await resolveServer({
      standalone: true,
      surface: "cli",
      deps,
      env: {},
    });
    assert.equal(r1.mode, "standalone");
    assert.equal(r1.standalone, handle);
    assert.equal(r1.endpoint.url, "http://127.0.0.1:41234");
    await r1.close();

    // 2) ATOM_LITE_STANDALONE=1
    const r2 = await resolveServer({
      surface: "headless",
      deps,
      env: { ATOM_LITE_STANDALONE: "1" },
    });
    assert.equal(r2.mode, "standalone");
    await r2.close();

    // 3) readServiceConfig().disabled === true
    const disabledDeps = makeDeps({
      readServiceConfig: () => ({ disabled: true }),
      startStandalone: async (opts) => {
        surfaces.push(opts?.surface);
        return handle;
      },
    });
    const r3 = await resolveServer({
      surface: "cli",
      deps: disabledDeps,
      env: {},
    });
    assert.equal(r3.mode, "standalone");
    await r3.close();

    assert.deepEqual(surfaces, ["cli", "headless", "cli"]);
    assert.equal(closedCount, 3);
  });

  test("autostart=false reuses discovered service or falls back to headless standalone", async () => {
    const discoverCalls: unknown[] = [];
    const standaloneSurfaces: Array<string | undefined> = [];
    let ensureCalled = false;

    const serviceEndpoint = {
      url: "http://127.0.0.1:7317",
      auth: { type: "basic" as const, username: "atom-lite", password: "p" },
    };

    // Case A: service discovered -> reuse without starting standalone
    const depsFound = makeDeps({
      discover: async (opts) => {
        discoverCalls.push(opts);
        return serviceEndpoint;
      },
      ensure: async () => {
        ensureCalled = true;
        return serviceEndpoint;
      },
      startStandalone: async (opts) => {
        standaloneSurfaces.push(opts?.surface);
        return {
          endpoint: { url: "http://127.0.0.1:8888" },
          close: async () => {},
        };
      },
    });

    const found = await resolveServer({
      autostart: false,
      deps: depsFound,
      env: {},
    });
    assert.equal(found.mode, "service");
    assert.deepEqual(found.endpoint, serviceEndpoint);
    assert.deepEqual(discoverCalls, [{ version: undefined }]);
    assert.deepEqual(standaloneSurfaces, []);
    assert.equal(ensureCalled, false);

    // Case B: service not discovered -> starts standalone with default surface "headless"
    let standaloneClosed = false;
    const depsMissing = makeDeps({
      discover: async () => undefined,
      startStandalone: async (opts) => {
        standaloneSurfaces.push(opts?.surface);
        return {
          endpoint: { url: "http://127.0.0.1:8888" },
          close: async () => {
            standaloneClosed = true;
          },
        };
      },
    });

    const fallback = await resolveServer({
      autostart: false,
      deps: depsMissing,
      env: {},
    });
    assert.equal(fallback.mode, "standalone");
    assert.equal(fallback.endpoint.url, "http://127.0.0.1:8888");
    assert.deepEqual(standaloneSurfaces, ["headless"]);
    await fallback.close();
    assert.equal(standaloneClosed, true);
  });

  test("default TUI mode ensures service, prints status notices, and exposes reconnect/restart", async () => {
    const stderrLines: string[] = [];
    const calls: string[] = [];
    let ensureCount = 0;

    const deps = makeDeps({
      ensure: async (opts) => {
        ensureCount += 1;
        calls.push(`ensure:${opts?.version}`);
        if (ensureCount === 1) {
          opts?.onStart?.("missing");
          opts?.onStart?.("version-mismatch", "1.0.0");
        }
        return { url: `http://127.0.0.1:${7317 + ensureCount}` };
      },
      stop: async (opts) => {
        calls.push(`stop:${opts?.terminals}`);
      },
    });

    const resolved = await resolveServer({
      version: "1.1.7",
      stderr: (text) => stderrLines.push(text),
      deps,
      env: {},
    });

    assert.equal(resolved.mode, "service");
    assert.equal(resolved.endpoint.url, "http://127.0.0.1:7318");
    assert.deepEqual(stderrLines, [
      "Starting background server...\n",
      "Restarting background server (version mismatch)...\n",
    ]);

    assert.ok(resolved.service);
    const reconnected = await resolved.service.reconnect();
    assert.equal(reconnected.url, "http://127.0.0.1:7319");

    const restarted = await resolved.service.restart();
    assert.equal(restarted.url, "http://127.0.0.1:7320");

    assert.deepEqual(calls, [
      "ensure:1.1.7",
      "ensure:1.1.7",
      "stop:handoff",
      "ensure:1.1.7",
    ]);
  });
});
