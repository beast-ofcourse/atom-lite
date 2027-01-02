// Contract tests for RemoteTunnel supervisor, error classification, proxy
// passthrough, ensure() timeout handling, and tunnelTargetForBind().
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RemoteTunnel,
  classifyTunnelError,
  defaultOpenTunnelConnector,
  tunnelTargetForBind,
} from "../../dist/service/tunnel.js";
import type { TunnelConnector } from "../../dist/service/interfaces.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("classifyTunnelError detects fatal attach, certificate, and proxy errors", () => {
  const attachCause = Object.assign(new Error("attach denied"), {
    name: "OpenTunnelAttachError",
  });
  const clientAttachErr = Object.assign(new Error("attach failed"), {
    name: "OpenTunnelClientError",
    cause: attachCause,
  });
  assert.equal(classifyTunnelError(clientAttachErr), "fatal");

  const clientTransientErr = Object.assign(new Error("socket reset"), {
    name: "OpenTunnelClientError",
    cause: new Error("ECONNRESET"),
  });
  assert.equal(classifyTunnelError(clientTransientErr), "retriable");

  assert.equal(
    classifyTunnelError(new Error("Certificate issuance failed: ACME denied")),
    "fatal",
  );
  assert.equal(
    classifyTunnelError(
      new Error("wrapped", {
        cause: new Error("Certificate issuance failed"),
      }),
    ),
    "fatal",
  );
  assert.equal(
    classifyTunnelError(new Error("Unsupported proxy scheme: socks5:")),
    "fatal",
  );
  assert.equal(
    classifyTunnelError(new Error("http://bad proxy is NOT A VALID PROXY URL")),
    "fatal",
  );
  assert.equal(classifyTunnelError(new Error("ECONNRESET")), "retriable");
  assert.equal(classifyTunnelError("ETIMEDOUT"), "retriable");
});

test("tunnelTargetForBind maps wildcard binds to 127.0.0.1 and preserves specific hosts", () => {
  assert.equal(tunnelTargetForBind("0.0.0.0", 7317), "127.0.0.1:7317");
  assert.equal(tunnelTargetForBind("::", 7317), "127.0.0.1:7317");
  assert.equal(tunnelTargetForBind("[::]", 7317), "127.0.0.1:7317");
  assert.equal(tunnelTargetForBind("127.0.0.1", 7317), "127.0.0.1:7317");
  assert.equal(tunnelTargetForBind("localhost", 8080), "localhost:8080");
  assert.equal(tunnelTargetForBind("192.168.1.42", 7317), "192.168.1.42:7317");
  assert.equal(tunnelTargetForBind("::1", 7317), "[::1]:7317");
});

test("defaultOpenTunnelConnector fails lazily with actionable error when optional package is missing", async () => {
  const connector = defaultOpenTunnelConnector();
  await assert.rejects(
    () => connector.hostname("route1"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /@opentunnel\/client/);
      assert.match(err.message, /TunnelConnector/);
      assert.equal(classifyTunnelError(err), "fatal");
      return true;
    },
  );
});

test("RemoteTunnel.hostname resolves route.baseHostname without double-prefixing", async () => {
  const baseConnector: TunnelConnector = {
    async ensure() {},
    async hostname() {
      return "tunnel.example.dev";
    },
    async connect() {
      throw new Error("unused");
    },
  };
  assert.equal(
    await RemoteTunnel.hostname("abc123", { connector: baseConnector }),
    "abc123.tunnel.example.dev",
  );

  const prefixedConnector: TunnelConnector = {
    async ensure() {},
    async hostname(route) {
      return `${route}.tunnel.example.dev`;
    },
    async connect() {
      throw new Error("unused");
    },
  };
  assert.equal(
    await RemoteTunnel.hostname("abc123", { connector: prefixedConnector }),
    "abc123.tunnel.example.dev",
  );
});

test("RemoteTunnel.ensure writes setup notice, passes proxy, and enforces timeout message", async () => {
  const stderrChunks: string[] = [];
  const received: Array<{ proxy?: string; timeoutMs?: number }> = [];

  const fastConnector: TunnelConnector = {
    async ensure(opts) {
      received.push(opts ?? {});
    },
    async hostname() {
      return "example.dev";
    },
    async connect() {
      throw new Error("unused");
    },
  };

  await RemoteTunnel.ensure({
    connector: fastConnector,
    proxy: "http://proxy.internal:8080",
    timeoutMs: 5000,
    stderr: (text) => stderrChunks.push(text),
  });

  assert.equal(
    stderrChunks.join(""),
    "Setting up remote access; this can take a minute...\n",
  );
  assert.deepEqual(received, [
    { proxy: "http://proxy.internal:8080", timeoutMs: 5000 },
  ]);

  const prevHttps = process.env.HTTPS_PROXY;
  const prevHttp = process.env.HTTP_PROXY;
  try {
    process.env.HTTPS_PROXY = "http://env-https-proxy:3128";
    process.env.HTTP_PROXY = "http://env-http-proxy:3128";
    received.length = 0;
    await RemoteTunnel.ensure({
      connector: fastConnector,
      stderr: () => {},
    });
    assert.equal(received[0]?.proxy, "http://env-https-proxy:3128");
  } finally {
    if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttps;
    if (prevHttp === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttp;
  }

  const hangingEnsure = deferred<void>();
  const slowConnector: TunnelConnector = {
    async ensure() {
      await hangingEnsure.promise;
    },
    async hostname() {
      return "example.dev";
    },
    async connect() {
      throw new Error("unused");
    },
  };

  await assert.rejects(
    () =>
      RemoteTunnel.ensure({
        connector: slowConnector,
        timeoutMs: 25,
        stderr: () => {},
      }),
    {
      message:
        "Timed out creating the remote access tunnel; run the command again to resume",
    },
  );
  // Late rejection after timeout must not become an unhandled rejection.
  hangingEnsure.reject(new Error("late failure"));
});

test("RemoteTunnel.run connects, reports URL, passes proxy, and cleans up on stop", async () => {
  const urls: Array<string | undefined> = [];
  const connectCalls: Array<{
    route: string;
    target: string;
    proxy?: string;
  }> = [];
  let closeCalls = 0;
  const connected = deferred<void>();
  const closed = deferred<void>();

  const connector: TunnelConnector = {
    async ensure() {},
    async hostname() {
      return "example.dev";
    },
    async connect(opts) {
      connectCalls.push({
        route: opts.route,
        target: opts.target,
        proxy: opts.proxy,
      });
      connected.resolve();
      return {
        url: "https://route1.example.dev",
        closed: closed.promise,
        async close() {
          closeCalls += 1;
          closed.resolve();
        },
      };
    },
  };

  const handle = RemoteTunnel.run({
    route: "route1",
    target: "127.0.0.1:7317",
    proxy: "http://proxy.local:8080",
    connector,
    onURL: (url) => urls.push(url),
  });

  await connected.promise;
  // Let microtask publish URL.
  await new Promise((r) => setImmediate(r));
  assert.equal(handle.currentUrl(), "https://route1.example.dev");
  assert.deepEqual(urls, ["https://route1.example.dev"]);
  assert.deepEqual(connectCalls, [
    {
      route: "route1",
      target: "127.0.0.1:7317",
      proxy: "http://proxy.local:8080",
    },
  ]);

  await handle.stop();
  await handle.stop(); // Idempotent.
  assert.equal(handle.currentUrl(), undefined);
  assert.equal(closeCalls, 1);
  assert.deepEqual(urls, ["https://route1.example.dev", undefined]);
});

test("RemoteTunnel.run retries retriable errors with 1s..30s exponential backoff and resets after connect", async () => {
  const sleepDelays: number[] = [];
  const urls: Array<string | undefined> = [];
  const errors: Array<{ message: string; fatal: boolean }> = [];
  let attempt = 0;
  const secondConnectDone = deferred<void>();

  const connector: TunnelConnector = {
    async ensure() {},
    async hostname() {
      return "example.dev";
    },
    async connect() {
      attempt += 1;
      // Fail 7 times in a row to observe 1000 -> 2000 -> 4000 -> 8000 -> 16000 -> 30000 -> 30000
      if (attempt <= 7) {
        throw new Error(`transient-${attempt}`);
      }
      if (attempt === 8) {
        // Connect, then disconnect cleanly — backoff must reset to 1000ms.
        return {
          url: "https://first.example.dev",
          closed: Promise.resolve(),
          async close() {},
        };
      }
      if (attempt === 9) {
        // Fail once after disconnect — should sleep 2000ms next if another retry occurs.
        throw new Error("post-disconnect-transient");
      }
      secondConnectDone.resolve();
      const forever = deferred<void>();
      return {
        url: "https://second.example.dev",
        closed: forever.promise,
        async close() {
          forever.resolve();
        },
      };
    },
  };

  const handle = RemoteTunnel.run({
    route: "abc",
    target: "127.0.0.1:7317",
    connector,
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
    onURL: (url) => urls.push(url),
    onError: (err, fatal) => errors.push({ message: err.message, fatal }),
  });

  await secondConnectDone.promise;
  await new Promise((r) => setImmediate(r));
  assert.equal(handle.currentUrl(), "https://second.example.dev");
  await handle.stop();

  assert.deepEqual(
    sleepDelays,
    [1000, 2000, 4000, 8000, 16000, 30000, 30000, 1000, 2000],
  );
  assert.equal(
    errors.every((entry) => entry.fatal === false),
    true,
  );
  assert.deepEqual(urls, [
    "https://first.example.dev",
    undefined,
    "https://second.example.dev",
    undefined,
  ]);
});

test("RemoteTunnel.run stops cleanly on fatal error without retrying or throwing", async () => {
  let connectAttempts = 0;
  const fatalReported = deferred<{ err: Error; fatal: boolean }>();

  const connector: TunnelConnector = {
    async ensure() {},
    async hostname() {
      return "example.dev";
    },
    async connect() {
      connectAttempts += 1;
      const err = Object.assign(new Error("attach rejected"), {
        name: "OpenTunnelClientError",
        cause: Object.assign(new Error("bad token"), {
          name: "OpenTunnelAttachError",
        }),
      });
      throw err;
    },
  };

  const handle = RemoteTunnel.run({
    route: "deadbeef",
    target: "127.0.0.1:7317",
    connector,
    initialBackoffMs: 5,
    onURL: () => {},
    onError: (err, fatal) => fatalReported.resolve({ err, fatal }),
  });

  const result = await fatalReported.promise;
  assert.equal(result.fatal, true);
  assert.equal(result.err.name, "OpenTunnelClientError");
  await handle.stop();
  assert.equal(connectAttempts, 1);
  assert.equal(handle.currentUrl(), undefined);
});

test("RemoteTunnel.run stops cleanly when closed rejects with fatal error", async () => {
  let connectAttempts = 0;
  const urls: Array<string | undefined> = [];
  const fatalReported = deferred<{ err: Error; fatal: boolean }>();

  const connector: TunnelConnector = {
    async ensure() {},
    async hostname() {
      return "example.dev";
    },
    async connect() {
      connectAttempts += 1;
      return {
        url: "https://live.example.dev",
        closed: Promise.reject(
          new Error("Certificate issuance failed: quota exceeded"),
        ),
        async close() {},
      };
    },
  };

  const handle = RemoteTunnel.run({
    route: "live",
    target: "127.0.0.1:7317",
    connector,
    initialBackoffMs: 5,
    onURL: (url) => urls.push(url),
    onError: (err, fatal) => fatalReported.resolve({ err, fatal }),
  });

  const result = await fatalReported.promise;
  assert.equal(result.fatal, true);
  assert.match(result.err.message, /^Certificate issuance failed/);
  await handle.stop();
  assert.equal(connectAttempts, 1);
  assert.deepEqual(urls, ["https://live.example.dev", undefined]);
});

test("RemoteTunnel.run respects external AbortSignal and stops without hanging on silent closed promise", async () => {
  const controller = new AbortController();
  const connected = deferred<void>();
  const neverCloses = new Promise<void>(() => {});
  let closedCalled = false;

  const connector: TunnelConnector = {
    async ensure() {},
    async hostname() {
      return "example.dev";
    },
    async connect() {
      connected.resolve();
      return {
        url: "https://aborted.example.dev",
        closed: neverCloses,
        async close() {
          closedCalled = true;
        },
      };
    },
  };

  const handle = RemoteTunnel.run({
    route: "aborted",
    target: "127.0.0.1:7317",
    signal: controller.signal,
    connector,
    onURL: () => {},
  });

  await connected.promise;
  controller.abort();
  await handle.stop();
  assert.equal(closedCalled, true);
  assert.equal(handle.currentUrl(), undefined);
});

test("RemoteTunnel.run cancels real backoff timers immediately on stop and forwards HTTP_PROXY env", async () => {
  const prevHttps = process.env.HTTPS_PROXY;
  const prevHttp = process.env.HTTP_PROXY;
  const seenProxies: Array<string | undefined> = [];
  const firstFailed = deferred<void>();

  try {
    delete process.env.HTTPS_PROXY;
    process.env.HTTP_PROXY = "http://fallback-http-proxy:8080";

    const connector: TunnelConnector = {
      async ensure() {},
      async hostname() {
        return "example.dev";
      },
      async connect(opts) {
        seenProxies.push(opts.proxy);
        firstFailed.resolve();
        throw new Error("temporary failure");
      },
    };

    const handle = RemoteTunnel.run({
      route: "backoff-cancel",
      target: "127.0.0.1:7317",
      connector,
      initialBackoffMs: 10_000,
      onURL: () => {},
    });

    await firstFailed.promise;
    const start = Date.now();
    await handle.stop();
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 1000, `stop() took too long: ${elapsed}ms`);
    assert.deepEqual(seenProxies, ["http://fallback-http-proxy:8080"]);
  } finally {
    if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttps;
    if (prevHttp === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttp;
  }
});
