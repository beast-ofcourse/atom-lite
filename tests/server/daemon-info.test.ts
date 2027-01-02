// Live integration tests for startDaemon lifecycle, GET /api/info readiness
// contract, 6-source auth + same-origin cookie hardening, Host/Origin/CORS
// checks, and single-use pairing exchange over real HTTP.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import {
  request as httpRequest,
  type IncomingHttpHeaders,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate environment BEFORE dynamically importing daemon modules.
const isolatedRoot = realpathSync(
  mkdtempSync(join(tmpdir(), "atom-daemon-info-")),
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
const { FakeProvider } = await import("../../dist/providers/fake.js");
const { VERSION } = await import("../../dist/version.js");
const {
  LOGIN_COOKIE,
  PROTOCOL_VERSION,
  SERVICE_USERNAME,
  SESSION_COOKIE_PREFIX,
} = await import("../../dist/service/protocol.js");
const { userConfigDir, userStateDir } = await import(
  "../../dist/config/paths.js"
);
const { isAndroid } = await import("../../dist/web/native-picker.js");
const { shutdownLsp } = await import("../../dist/lsp/index.js");

interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: any;
}

function rawRequest(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<HttpResponse> {
  const payload =
    options.body !== undefined
      ? Buffer.from(
          typeof options.body === "string"
            ? options.body
            : JSON.stringify(options.body),
          "utf8",
        )
      : undefined;
  const headers: Record<string, string> = {
    ...(payload !== undefined && typeof options.body !== "string"
      ? {
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
        }
      : {}),
    ...(options.headers ?? {}),
  };

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any = undefined;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            // Non-JSON payload.
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function basicAuth(password: string, username = SERVICE_USERNAME): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

after(async () => {
  await shutdownLsp().catch(() => {});
  try {
    rmSync(isolatedRoot, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
});

describe("daemon lifecycle, /api/info, auth, CORS, and pairing", () => {
  test("GET /api/info reports starting (503), ready (200), stopping (503), and failed (500) with exact ServerInfo shape", async () => {
    const password = "lifecycle-secret-password";
    const sessionsDir = join(isolatedRoot, "sessions-lifecycle");
    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: defaultWorkspace,
      sessionsDir,
      deferReady: true,
      providerOverride: new FakeProvider([]),
    });

    try {
      assert.equal(daemon.status.current(), "starting");
      assert.ok(daemon.port > 0);

      // 1. Starting: GET /api/info returns 503 with Retry-After: 1 and ServerInfo.
      const infoStarting = await rawRequest(daemon.port, "/api/info", {
        headers: { authorization: `Bearer ${password}` },
      });
      assert.equal(infoStarting.status, 503);
      assert.equal(infoStarting.headers["retry-after"], "1");
      assert.equal(infoStarting.json.status, "starting");

      // Other /api/* routes are gated with 503 service_starting + Retry-After: 1.
      const sessionsStarting = await rawRequest(daemon.port, "/api/sessions", {
        headers: { authorization: `Bearer ${password}` },
      });
      assert.equal(sessionsStarting.status, 503);
      assert.equal(sessionsStarting.headers["retry-after"], "1");
      assert.deepEqual(sessionsStarting.json, {
        error: {
          code: "service_starting",
          message: "Background service is starting.",
        },
      });

      // 2. Ready: GET /api/info returns 200 with exact ServerInfo shape.
      daemon.status.ready();
      const infoReady = await rawRequest(daemon.port, "/api/info", {
        headers: { authorization: `Bearer ${password}` },
      });
      assert.equal(infoReady.status, 200);
      assert.equal(infoReady.headers["retry-after"], undefined);
      assert.deepEqual(
        Object.keys(infoReady.json).sort(),
        [
          "capabilities",
          "paths",
          "pid",
          "protocol",
          "status",
          "urls",
          "version",
          "workspace",
        ],
      );
      assert.equal(infoReady.json.version, VERSION);
      assert.equal(infoReady.json.protocol, PROTOCOL_VERSION);
      assert.equal(infoReady.json.pid, process.pid);
      assert.equal(infoReady.json.status, "ready");
      assert.ok(Array.isArray(infoReady.json.urls));
      assert.ok(infoReady.json.urls.includes(`http://127.0.0.1:${daemon.port}`));
      assert.equal(infoReady.json.workspace, defaultWorkspace);
      assert.deepEqual(infoReady.json.capabilities, {
        persistentTerminals: false,
        nativePicker: !isAndroid(),
      });
      assert.deepEqual(infoReady.json.paths, {
        state: userStateDir(),
        config: userConfigDir(),
        sessions: sessionsDir,
      });

      // 3. Stopping: GET /api/info returns 503 with Retry-After: 1 and status "stopping".
      daemon.status.beginStopping();
      const infoStopping = await rawRequest(daemon.port, "/api/info", {
        headers: { authorization: `Bearer ${password}` },
      });
      assert.equal(infoStopping.status, 503);
      assert.equal(infoStopping.headers["retry-after"], "1");
      assert.equal(infoStopping.json.status, "stopping");

      const sessionsStopping = await rawRequest(daemon.port, "/api/sessions", {
        headers: { authorization: `Bearer ${password}` },
      });
      assert.equal(sessionsStopping.status, 503);
      assert.equal(sessionsStopping.headers["retry-after"], "1");
      assert.deepEqual(sessionsStopping.json, {
        error: {
          code: "service_stopping",
          message: "Background service is stopping.",
        },
      });
    } finally {
      await daemon.close();
    }

    // 4. Failed: separate daemon transitioned to failed -> 500 on /api/info and
    // 500 service_failed with action on other /api/* routes.
    const failedDaemon = await startDaemon({
      port: 0,
      password,
      workspace: defaultWorkspace,
      deferReady: true,
      providerOverride: new FakeProvider([]),
    });
    try {
      failedDaemon.status.fail("simulated startup error");

      const infoFailed = await rawRequest(failedDaemon.port, "/api/info", {
        headers: { authorization: `Bearer ${password}` },
      });
      assert.equal(infoFailed.status, 500);
      assert.equal(infoFailed.json.status, "failed");
      assert.equal(infoFailed.json.pid, process.pid);

      const sessionsFailed = await rawRequest(
        failedDaemon.port,
        "/api/sessions",
        {
          headers: { authorization: `Bearer ${password}` },
        },
      );
      assert.equal(sessionsFailed.status, 500);
      assert.equal(sessionsFailed.json.error.code, "service_failed");
      assert.equal(
        typeof sessionsFailed.json.error.action,
        "string",
        "failed status must include recovery action",
      );
      assert.ok(sessionsFailed.json.error.action.length > 0);
    } finally {
      await failedDaemon.close();
    }
  });

  test("authenticates via Basic, Bearer, ?token=, x-atom-lite-token, login cookie, and port-scoped session cookie while hardening cross-port cookies", async () => {
    const password = "auth-secret-password";
    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: defaultWorkspace,
      providerOverride: new FakeProvider([]),
    });

    try {
      const port = daemon.port;
      const otherPort = port === 65535 ? port - 1 : port + 1;
      const sessionToken = daemon.auth.issueSessionToken();

      // Unauthenticated -> 401 with WWW-Authenticate for non-browser fetch.
      const unauth = await rawRequest(port, "/api/info");
      assert.equal(unauth.status, 401);
      assert.equal(unauth.json.error.code, "unauthorized");
      assert.equal(
        unauth.headers["www-authenticate"],
        'Basic realm="atom-lite"',
      );

      // Browser fetch omits WWW-Authenticate to avoid native credential modal.
      const browserFetchUnauth = await rawRequest(port, "/api/info", {
        headers: { "sec-fetch-mode": "cors" },
      });
      assert.equal(browserFetchUnauth.status, 401);
      assert.equal(browserFetchUnauth.headers["www-authenticate"], undefined);

      // 1. Basic auth (valid, wrong user, wrong password).
      const basicOk = await rawRequest(port, "/api/info", {
        headers: { authorization: basicAuth(password) },
      });
      assert.equal(basicOk.status, 200);

      const basicWrongUser = await rawRequest(port, "/api/info", {
        headers: { authorization: basicAuth(password, "wrong-user") },
      });
      assert.equal(basicWrongUser.status, 401);

      const basicWrongPass = await rawRequest(port, "/api/info", {
        headers: { authorization: basicAuth("wrong-pass") },
      });
      assert.equal(basicWrongPass.status, 401);

      // 2. Bearer auth (daemon password and HMAC session token).
      const bearerPass = await rawRequest(port, "/api/info", {
        headers: { authorization: `Bearer ${password}` },
      });
      assert.equal(bearerPass.status, 200);

      const bearerSession = await rawRequest(port, "/api/info", {
        headers: { authorization: `Bearer ${sessionToken}` },
      });
      assert.equal(bearerSession.status, 200);

      // 3. Query string ?token=.
      const queryOk = await rawRequest(
        port,
        `/api/info?token=${encodeURIComponent(password)}`,
      );
      assert.equal(queryOk.status, 200);

      // 4. x-atom-lite-token header.
      const headerOk = await rawRequest(port, "/api/info", {
        headers: { "x-atom-lite-token": password },
      });
      assert.equal(headerOk.status, 200);

      // 5. atom_lite_token login cookie (absent Origin and exact same Origin).
      const loginCookieOk = await rawRequest(port, "/api/info", {
        headers: { cookie: `${LOGIN_COOKIE}=${password}` },
      });
      assert.equal(loginCookieOk.status, 200);

      const loginCookieSameOrigin = await rawRequest(port, "/api/info", {
        headers: {
          cookie: `${LOGIN_COOKIE}=${password}`,
          origin: `http://127.0.0.1:${port}`,
        },
      });
      assert.equal(loginCookieSameOrigin.status, 200);

      // 6. atom_lite_session_<port> cookie.
      const scopedCookieName = `${SESSION_COOKIE_PREFIX}${port}`;
      const sessionCookieOk = await rawRequest(port, "/api/info", {
        headers: { cookie: `${scopedCookieName}=${sessionToken}` },
      });
      assert.equal(sessionCookieOk.status, 200);

      const sessionCookieSameOrigin = await rawRequest(port, "/api/info", {
        headers: {
          cookie: `${scopedCookieName}=${sessionToken}`,
          origin: `http://127.0.0.1:${port}`,
        },
      });
      assert.equal(sessionCookieSameOrigin.status, 200);

      // Cross-port localhost cookies MUST be rejected (401).
      const crossPortLoginCookie = await rawRequest(port, "/api/info", {
        headers: {
          cookie: `${LOGIN_COOKIE}=${password}`,
          origin: `http://127.0.0.1:${otherPort}`,
        },
      });
      assert.equal(crossPortLoginCookie.status, 401);

      const crossPortSessionCookie = await rawRequest(port, "/api/info", {
        headers: {
          cookie: `${scopedCookieName}=${sessionToken}`,
          origin: `http://localhost:${otherPort}`,
        },
      });
      assert.equal(crossPortSessionCookie.status, 401);

      // A cookie scoped to a different port name must also be rejected.
      const wrongPortScopedCookie = await rawRequest(port, "/api/info", {
        headers: {
          cookie: `${SESSION_COOKIE_PREFIX}${otherPort}=${sessionToken}`,
        },
      });
      assert.equal(wrongPortScopedCookie.status, 401);
    } finally {
      await daemon.close();
    }
  });

  test("rejects foreign Host/Origin with 403 and handles CORS preflight with 204", async () => {
    const password = "cors-secret-password";
    const allowedOrigin = "https://ui.example.test";
    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: defaultWorkspace,
      cors: [allowedOrigin],
      providerOverride: new FakeProvider([]),
    });

    try {
      // Foreign Host -> 403.
      const foreignHost = await rawRequest(daemon.port, "/api/info", {
        headers: {
          host: `evil.example.test:${daemon.port}`,
          authorization: `Bearer ${password}`,
        },
      });
      assert.equal(foreignHost.status, 403);

      // Foreign Origin -> 403.
      const foreignOrigin = await rawRequest(daemon.port, "/api/info", {
        headers: {
          origin: "https://evil.example.test",
          authorization: `Bearer ${password}`,
        },
      });
      assert.equal(foreignOrigin.status, 403);

      // Null Origin on API route -> 403.
      const nullOrigin = await rawRequest(daemon.port, "/api/info", {
        headers: {
          origin: "null",
          authorization: `Bearer ${password}`,
        },
      });
      assert.equal(nullOrigin.status, 403);

      // CORS preflight OPTIONS for configured origin -> 204 without auth.
      const preflightConfigured = await rawRequest(daemon.port, "/api/info", {
        method: "OPTIONS",
        headers: { origin: allowedOrigin },
      });
      assert.equal(preflightConfigured.status, 204);
      assert.equal(
        preflightConfigured.headers["access-control-allow-origin"],
        allowedOrigin,
      );
      assert.equal(preflightConfigured.headers["vary"], "Origin");
      assert.match(
        String(preflightConfigured.headers["access-control-allow-headers"]),
        /authorization/i,
      );
      assert.match(
        String(preflightConfigured.headers["access-control-allow-methods"]),
        /POST/,
      );
      assert.equal(
        preflightConfigured.headers["access-control-max-age"],
        "86400",
      );

      // CORS preflight for loopback origin -> 204.
      const preflightLoopback = await rawRequest(daemon.port, "/api/sessions", {
        method: "OPTIONS",
        headers: { origin: "http://localhost:5173" },
      });
      assert.equal(preflightLoopback.status, 204);
      assert.equal(
        preflightLoopback.headers["access-control-allow-origin"],
        "http://localhost:5173",
      );

      // CORS preflight for foreign origin -> 403.
      const preflightForeign = await rawRequest(daemon.port, "/api/info", {
        method: "OPTIONS",
        headers: { origin: "https://evil.example.test" },
      });
      assert.equal(preflightForeign.status, 403);
    } finally {
      await daemon.close();
    }
  });

  test("pairing flow: POST /api/server/pair -> GET /auth/connect/:code (browser 302 cookie, API JSON token, 401 single-use)", async () => {
    const password = "pairing-secret-password";
    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: defaultWorkspace,
      providerOverride: new FakeProvider([]),
    });

    try {
      const port = daemon.port;

      // 1. Browser pairing flow: 302 redirect + HttpOnly port-scoped session cookie.
      const pair1 = await rawRequest(port, "/api/server/pair", {
        method: "POST",
        headers: { authorization: `Bearer ${password}` },
      });
      assert.equal(pair1.status, 200);
      assert.equal(typeof pair1.json.code, "string");
      assert.ok(pair1.json.code.length >= 16);
      assert.equal(typeof pair1.json.expires_in, "number");
      assert.ok(pair1.json.expires_in > 0);

      // Unauthenticated GET /auth/connect/:code with Accept: text/html -> 302 + Set-Cookie.
      const browserConnect = await rawRequest(
        port,
        `/auth/connect/${encodeURIComponent(pair1.json.code)}`,
        {
          headers: { accept: "text/html,application/xhtml+xml" },
        },
      );
      assert.equal(browserConnect.status, 302);
      assert.equal(browserConnect.headers.location, "/");
      const setCookieRaw = browserConnect.headers["set-cookie"];
      const setCookie = Array.isArray(setCookieRaw)
        ? setCookieRaw[0]
        : setCookieRaw;
      assert.ok(setCookie, "expected Set-Cookie header on browser connect");
      const expectedCookiePrefix = `${SESSION_COOKIE_PREFIX}${port}=`;
      assert.ok(
        setCookie.startsWith(expectedCookiePrefix),
        `expected port-scoped cookie ${expectedCookiePrefix}, got: ${setCookie}`,
      );
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Lax/i);

      // Cookie from browser connect authenticates /api/info.
      const cookiePair = setCookie.split(";")[0];
      const infoWithCookie = await rawRequest(port, "/api/info", {
        headers: { cookie: cookiePair },
      });
      assert.equal(infoWithCookie.status, 200);
      assert.equal(infoWithCookie.json.status, "ready");

      // Single-use: replaying the same code returns 401 (plain text for browser, JSON for API).
      const replayBrowser = await rawRequest(
        port,
        `/auth/connect/${encodeURIComponent(pair1.json.code)}`,
        { headers: { accept: "text/html" } },
      );
      assert.equal(replayBrowser.status, 401);
      assert.match(replayBrowser.text, /expired or was already used/i);

      // 2. API pairing flow: 200 JSON { token }, usable as Bearer token, single-use.
      const pair2 = await rawRequest(port, "/api/server/pair", {
        method: "POST",
        headers: { authorization: `Bearer ${password}` },
      });
      assert.equal(pair2.status, 200);

      const apiConnect = await rawRequest(
        port,
        `/auth/connect/${encodeURIComponent(pair2.json.code)}`,
        { headers: { accept: "application/json" } },
      );
      assert.equal(apiConnect.status, 200);
      assert.equal(typeof apiConnect.json.token, "string");
      assert.ok(apiConnect.json.token.length > 0);
      assert.equal(apiConnect.headers["set-cookie"], undefined);

      const infoWithToken = await rawRequest(port, "/api/info", {
        headers: { authorization: `Bearer ${apiConnect.json.token}` },
      });
      assert.equal(infoWithToken.status, 200);

      // Replaying API code -> 401 JSON unauthorized.
      const replayApi = await rawRequest(
        port,
        `/auth/connect/${encodeURIComponent(pair2.json.code)}`,
        { headers: { accept: "application/json" } },
      );
      assert.equal(replayApi.status, 401);
      assert.equal(replayApi.json.error.code, "unauthorized");
      assert.match(replayApi.json.error.message, /expired or was already used/i);
    } finally {
      await daemon.close();
    }
  });
});
