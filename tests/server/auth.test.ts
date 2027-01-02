// Reason: spec — verify ServerStatus FSM, HMAC session tokens, Host/Origin/CORS
// checks, 6-source auth with same-origin cookie hardening, and HTTP helpers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { PassThrough } from "node:stream";
import { ServerStatus } from "../../dist/server/status.js";
import {
  AuthGuard,
  issueSession,
  parseCookies,
  sessionCookieName,
  timingSafeEqualString,
  verifySession,
} from "../../dist/server/auth.js";
import {
  applyCorsHeaders,
  DaemonHttpError,
  handleRouteError,
  readJsonBody,
  sendApiError,
  sendForbidden,
  sendJson,
  sendUnauthorized,
} from "../../dist/server/http-utils.js";
import { SessionLockError } from "../../dist/sessions/lock.js";
import {
  LOGIN_COOKIE,
  SERVICE_USERNAME,
  SESSION_TTL_SECONDS,
} from "../../dist/service/protocol.js";

function makeReq(opts: {
  method?: string;
  url?: string;
  headers?: Record<string, string | undefined>;
}): { req: IncomingMessage; url: URL } {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    if (v !== undefined) headers[k.toLowerCase()] = v;
  }
  const req = Object.assign(new EventEmitter(), {
    method: opts.method ?? "GET",
    url: opts.url ?? "/",
    headers,
  }) as unknown as IncomingMessage;
  const host = headers.host ?? "127.0.0.1:7317";
  const url = new URL(opts.url ?? "/", `http://${host}`);
  return { req, url };
}

function basicHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

async function rawHttpRequest(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: options.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  run: (baseUrl: string, port: number) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      handleRouteError(res, err);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, port);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("ServerStatus enforces valid lifecycle transitions and sticky failure state", () => {
  const normal = new ServerStatus();
  assert.equal(normal.current(), "starting");
  assert.equal(normal.failureReason(), undefined);

  normal.ready();
  assert.equal(normal.current(), "ready");
  normal.ready();
  assert.equal(normal.current(), "ready");

  normal.beginStopping();
  assert.equal(normal.current(), "stopping");
  normal.beginStopping();
  assert.equal(normal.current(), "stopping");
  normal.ready();
  assert.equal(normal.current(), "stopping");
  normal.fail("late error");
  assert.equal(normal.current(), "stopping");

  const earlyStop = new ServerStatus();
  earlyStop.beginStopping();
  assert.equal(earlyStop.current(), "stopping");

  const failed = new ServerStatus();
  failed.fail("port in use");
  assert.equal(failed.current(), "failed");
  assert.equal(failed.failureReason(), "port in use");
  failed.ready();
  assert.equal(failed.current(), "failed");
  failed.beginStopping();
  assert.equal(failed.current(), "failed");
  failed.fail("second reason");
  assert.equal(failed.current(), "failed");
  assert.equal(failed.failureReason(), "port in use");

  const runtimeFail = new ServerStatus();
  runtimeFail.ready();
  runtimeFail.fail("fatal");
  assert.equal(runtimeFail.current(), "failed");
  assert.equal(runtimeFail.failureReason(), "fatal");
});

test("timingSafeEqualString compares arbitrary-length strings safely", () => {
  assert.equal(timingSafeEqualString("secret", "secret"), true);
  assert.equal(timingSafeEqualString("", ""), true);
  assert.equal(timingSafeEqualString("secret", "secret2"), false);
  assert.equal(timingSafeEqualString("secret", "Secret"), false);
  assert.equal(timingSafeEqualString("a", ""), false);
  assert.equal(timingSafeEqualString("héllo🔐", "héllo🔐"), true);
});

test("HMAC session tokens enforce expiry, integrity, and password rotation revocation", () => {
  const nowMs = 1_700_000_000_000;
  const password = "daemon-password-v1";
  const token = issueSession(password, nowMs);

  assert.match(token, /^\d+\.[A-Za-z0-9_-]+$/);
  const [expiresRaw, mac] = token.split(".");
  assert.equal(
    Number(expiresRaw),
    Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS,
  );

  // Valid before expiry.
  assert.equal(verifySession(token, password, nowMs), true);
  assert.equal(
    verifySession(token, password, nowMs + (SESSION_TTL_SECONDS - 1) * 1000),
    true,
  );

  // Expired at exact boundary and after.
  assert.equal(
    verifySession(token, password, nowMs + SESSION_TTL_SECONDS * 1000),
    false,
  );
  assert.equal(
    verifySession(token, password, nowMs + (SESSION_TTL_SECONDS + 10) * 1000),
    false,
  );

  // Password rotation revokes previously issued tokens immediately.
  assert.equal(verifySession(token, "daemon-password-v2", nowMs), false);

  // Tampered timestamp, tampered MAC, and malformed formats fail.
  assert.equal(
    verifySession(`${Number(expiresRaw) + 1}.${mac}`, password, nowMs),
    false,
  );
  const flipped = (mac[0] === "A" ? "B" : "A") + mac.slice(1);
  assert.equal(
    verifySession(`${expiresRaw}.${flipped}`, password, nowMs),
    false,
  );
  assert.equal(verifySession(`0${expiresRaw}.${mac}`, password, nowMs), false);
  assert.equal(verifySession("not-a-token", password, nowMs), false);
  assert.equal(verifySession(`${expiresRaw}.`, password, nowMs), false);
  assert.equal(verifySession("", password, nowMs), false);
  assert.equal(verifySession(token, "", nowMs), false);
});

test("sessionCookieName and parseCookies handle IPv6, ports, and malformed escapes", () => {
  assert.equal(sessionCookieName("127.0.0.1:7317"), "atom_lite_session_7317");
  assert.equal(sessionCookieName("[::1]:7317"), "atom_lite_session_7317");
  assert.equal(sessionCookieName("localhost:80"), "atom_lite_session_80");
  assert.equal(sessionCookieName("example.com"), "atom_lite_session");
  assert.equal(sessionCookieName("[::1]"), "atom_lite_session");
  assert.equal(sessionCookieName("::1"), "atom_lite_session");
  assert.equal(sessionCookieName(undefined), "atom_lite_session");
  assert.equal(sessionCookieName("127.0.0.1:bad"), "atom_lite_session");

  assert.deepEqual(
    parseCookies(
      'a=hello%20world; b="quoted"; bad=%E0%A4%A; a=duplicate; __proto__=evil; constructor=x; empty=',
    ),
    {
      a: "hello world",
      b: "quoted",
      bad: "%E0%A4%A",
      empty: "",
    },
  );
  assert.deepEqual(parseCookies(undefined), {});
  assert.deepEqual(parseCookies("noequals; =novalue"), {});
});

test("AuthGuard validates Host headers across loopback, wildcard binds, and dynamic hosts", () => {
  const fakeIfaces = (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({
    lo: [
      {
        address: "127.0.0.1",
        netmask: "255.0.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: true,
        cidr: "127.0.0.1/8",
      },
      {
        address: "::1",
        netmask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
        family: "IPv6",
        mac: "00:00:00:00:00:00",
        internal: true,
        cidr: "::1/128",
        scopeid: 0,
      },
    ],
    eth0: [
      {
        address: "192.168.1.42",
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "aa:bb:cc:dd:ee:ff",
        internal: false,
        cidr: "192.168.1.42/24",
      },
      {
        address: "2001:db8::42",
        netmask: "ffff:ffff:ffff:ffff::",
        family: "IPv6",
        mac: "aa:bb:cc:dd:ee:ff",
        internal: false,
        cidr: "2001:db8::42/64",
        scopeid: 0,
      },
    ],
  });

  const loopbackGuard = new AuthGuard({
    password: "pw",
    hostname: "127.0.0.1",
    port: 7317,
    networkInterfaces: fakeIfaces,
  });

  for (const host of [
    "127.0.0.1:7317",
    "localhost:7317",
    "LOCALHOST",
    "[::1]:7317",
    "[::1]",
  ]) {
    const { req, url } = makeReq({ headers: { host } });
    assert.deepEqual(loopbackGuard.checkHostAndOrigin(req, url), { ok: true });
  }

  for (const badHost of [
    undefined,
    "evil.example:7317",
    "192.168.1.42:7317",
    "127.0.0.1@evil.example",
    "127.0.0.1:7317/path",
  ]) {
    const { req, url } = makeReq({ headers: { host: badHost } });
    assert.deepEqual(loopbackGuard.checkHostAndOrigin(req, url), { ok: false });
  }

  // Wildcard 0.0.0.0 allows non-internal IPv4 addresses, not non-internal IPv6.
  const v4Wildcard = new AuthGuard({
    password: "pw",
    hostname: "0.0.0.0",
    port: 7317,
    networkInterfaces: fakeIfaces,
  });
  {
    const { req, url } = makeReq({ headers: { host: "192.168.1.42:7317" } });
    assert.equal(v4Wildcard.checkHostAndOrigin(req, url).ok, true);
  }
  {
    const { req, url } = makeReq({ headers: { host: "[2001:db8::42]:7317" } });
    assert.equal(v4Wildcard.checkHostAndOrigin(req, url).ok, false);
  }

  // Wildcard :: allows non-internal IPv6 addresses.
  const v6Wildcard = new AuthGuard({
    password: "pw",
    hostname: "::",
    port: 7317,
    networkInterfaces: fakeIfaces,
  });
  {
    const { req, url } = makeReq({ headers: { host: "[2001:db8::42]:7317" } });
    assert.equal(v6Wildcard.checkHostAndOrigin(req, url).ok, true);
  }

  // Dynamic allowed host (e.g. tunnel URL) and CORS origin add/remove.
  loopbackGuard.addAllowedHost("https://demo.trycloudflare.com");
  {
    const { req, url } = makeReq({
      headers: {
        host: "demo.trycloudflare.com",
        origin: "https://demo.trycloudflare.com",
      },
    });
    assert.deepEqual(loopbackGuard.checkHostAndOrigin(req, url), {
      ok: true,
      corsOrigin: "https://demo.trycloudflare.com",
      isPreflight: false,
    });
  }
  loopbackGuard.removeAllowedHost("demo.trycloudflare.com");
  {
    const { req, url } = makeReq({
      headers: { host: "demo.trycloudflare.com" },
    });
    assert.equal(loopbackGuard.checkHostAndOrigin(req, url).ok, false);
  }

  loopbackGuard.addCorsOrigin("https://console.example.com/");
  {
    const { req, url } = makeReq({
      method: "OPTIONS",
      headers: {
        host: "console.example.com",
        origin: "https://console.example.com",
      },
    });
    assert.deepEqual(loopbackGuard.checkHostAndOrigin(req, url), {
      ok: true,
      corsOrigin: "https://console.example.com",
      isPreflight: true,
    });
  }
  // Wrong scheme or port for a configured CORS origin must stay rejected.
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        origin: "http://console.example.com",
      },
    });
    assert.equal(loopbackGuard.checkHostAndOrigin(req, url).ok, false);
  }
  loopbackGuard.removeCorsOrigin("https://console.example.com");
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        origin: "https://console.example.com",
      },
    });
    assert.equal(loopbackGuard.checkHostAndOrigin(req, url).ok, false);
  }
});

test("AuthGuard enforces Origin policy including strict null-origin gating", () => {
  const guard = new AuthGuard({
    password: "secret",
    hostname: "127.0.0.1",
    port: 7317,
  });

  // Loopback cross-port origin is allowed for CORS (cookies still blocked in authorize).
  {
    const { req, url } = makeReq({
      method: "OPTIONS",
      headers: {
        host: "127.0.0.1:7317",
        origin: "http://localhost:5173",
      },
    });
    assert.deepEqual(guard.checkHostAndOrigin(req, url), {
      ok: true,
      corsOrigin: "http://localhost:5173",
      isPreflight: true,
    });
  }
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        origin: "https://[::1]:8443",
      },
    });
    assert.deepEqual(guard.checkHostAndOrigin(req, url), {
      ok: true,
      corsOrigin: "https://[::1]:8443",
      isPreflight: false,
    });
  }

  // Foreign origin is rejected.
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        origin: "https://evil.example",
      },
    });
    assert.deepEqual(guard.checkHostAndOrigin(req, url), { ok: false });
  }

  // Origin: null is refused unless allowNullOrigin + GET + non-cookie token credential.
  {
    const { req, url } = makeReq({
      method: "GET",
      url: "/file?token=secret",
      headers: { host: "127.0.0.1:7317", origin: "null" },
    });
    assert.equal(guard.checkHostAndOrigin(req, url).ok, false);
    assert.deepEqual(
      guard.checkHostAndOrigin(req, url, { allowNullOrigin: true }),
      { ok: true },
    );
  }
  {
    const { req, url } = makeReq({
      method: "POST",
      url: "/file?token=secret",
      headers: { host: "127.0.0.1:7317", origin: "null" },
    });
    assert.equal(
      guard.checkHostAndOrigin(req, url, { allowNullOrigin: true }).ok,
      false,
    );
  }
  {
    const { req, url } = makeReq({
      method: "GET",
      url: "/file",
      headers: {
        host: "127.0.0.1:7317",
        origin: "null",
        cookie: `${LOGIN_COOKIE}=secret`,
      },
    });
    assert.equal(
      guard.checkHostAndOrigin(req, url, { allowNullOrigin: true }).ok,
      false,
    );
  }
});

test("AuthGuard.authorize checks all 6 credential sources in order and enforces cookie hardening", () => {
  const nowMs = 1_700_000_000_000;
  const password = "pw:with:colons";
  const guard = new AuthGuard({
    password,
    hostname: "127.0.0.1",
    port: 7317,
    now: () => nowMs,
  });
  const sessionToken = guard.issueSessionToken();

  // 1. Basic auth requires exact username "atom-lite" and accepts password or session token.
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        authorization: basicHeader(SERVICE_USERNAME, password),
      },
    });
    assert.deepEqual(guard.authorize(req, url), {
      credential: password,
      pageToken: password,
      kind: "basic",
      isSessionToken: false,
    });
  }
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        authorization: basicHeader("wrong-user", password),
      },
    });
    assert.equal(guard.authorize(req, url), null);
  }
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        authorization: basicHeader(SERVICE_USERNAME, sessionToken),
      },
    });
    assert.deepEqual(guard.authorize(req, url), {
      credential: sessionToken,
      pageToken: sessionToken,
      kind: "basic",
      isSessionToken: true,
    });
  }

  // 2. Bearer token.
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        authorization: `Bearer ${password}`,
      },
    });
    assert.equal(guard.authorize(req, url)?.kind, "bearer");
  }

  // 3. Query token.
  {
    const { req, url } = makeReq({
      url: `/api/info?token=${encodeURIComponent(sessionToken)}`,
      headers: { host: "127.0.0.1:7317" },
    });
    const auth = guard.authorize(req, url);
    assert.deepEqual(auth, {
      credential: sessionToken,
      pageToken: sessionToken,
      kind: "query",
      isSessionToken: true,
    });
  }

  // 4. x-atom-lite-token header.
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        "x-atom-lite-token": password,
      },
    });
    assert.equal(guard.authorize(req, url)?.kind, "header");
  }

  // 5. Login cookie (no Origin or exact same host+port Origin).
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        cookie: `${LOGIN_COOKIE}=${encodeURIComponent(password)}`,
      },
    });
    assert.equal(guard.authorize(req, url)?.kind, "login_cookie");
  }
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        origin: "http://127.0.0.1:7317",
        cookie: `${LOGIN_COOKIE}=${encodeURIComponent(password)}`,
      },
    });
    assert.equal(guard.authorize(req, url)?.kind, "login_cookie");
  }

  // 6. Port-scoped session cookie returns session token as pageToken (never password).
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        origin: "http://127.0.0.1:7317",
        cookie: `atom_lite_session_7317=${encodeURIComponent(sessionToken)}`,
      },
    });
    const auth = guard.authorize(req, url);
    assert.deepEqual(auth, {
      credential: sessionToken,
      pageToken: sessionToken,
      kind: "session_cookie",
      isSessionToken: true,
    });
    assert.notEqual(auth?.pageToken, password);
  }
  // IPv6 same-origin session cookie succeeds; IPv6 cross-port fails.
  {
    const sameV6 = makeReq({
      headers: {
        host: "[::1]:7317",
        origin: "http://[::1]:7317",
        cookie: `atom_lite_session_7317=${encodeURIComponent(sessionToken)}`,
      },
    });
    assert.equal(
      guard.authorize(sameV6.req, sameV6.url)?.kind,
      "session_cookie",
    );

    const crossPortV6 = makeReq({
      headers: {
        host: "[::1]:7317",
        origin: "http://[::1]:9999",
        cookie: `atom_lite_session_7317=${encodeURIComponent(sessionToken)}`,
      },
    });
    assert.equal(guard.authorize(crossPortV6.req, crossPortV6.url), null);
  }
  // Session cookie MUST NOT accept raw daemon password.
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        cookie: `atom_lite_session_7317=${encodeURIComponent(password)}`,
      },
    });
    assert.equal(guard.authorize(req, url), null);
  }
  // Wrong port session cookie is ignored.
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        cookie: `atom_lite_session_9999=${encodeURIComponent(sessionToken)}`,
      },
    });
    assert.equal(guard.authorize(req, url), null);
  }
  // No-port host uses atom_lite_session.
  {
    const { req, url } = makeReq({
      headers: {
        host: "demo.example.com",
        origin: "https://demo.example.com",
        cookie: `atom_lite_session=${encodeURIComponent(sessionToken)}`,
      },
    });
    assert.equal(guard.authorize(req, url)?.kind, "session_cookie");
  }

  // CRITICAL COOKIE HARDENING: cross-port localhost origin MUST NEVER authenticate via cookie!
  for (const cookie of [
    `${LOGIN_COOKIE}=${encodeURIComponent(password)}`,
    `atom_lite_session_7317=${encodeURIComponent(sessionToken)}`,
  ]) {
    const crossPort = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        origin: "http://127.0.0.1:9999",
        cookie,
      },
    });
    assert.equal(
      guard.authorize(crossPort.req, crossPort.url),
      null,
      `cross-port origin must reject cookie: ${cookie}`,
    );

    const crossHost = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        origin: "http://localhost:7317",
        cookie,
      },
    });
    assert.equal(guard.authorize(crossHost.req, crossHost.url), null);

    const nullOrigin = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        origin: "null",
        cookie,
      },
    });
    assert.equal(guard.authorize(nullOrigin.req, nullOrigin.url), null);
  }

  // Explicit Bearer credential still works from a cross-port loopback origin.
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        origin: "http://127.0.0.1:9999",
        authorization: `Bearer ${sessionToken}`,
        cookie: `atom_lite_session_7317=${encodeURIComponent(sessionToken)}`,
      },
    });
    assert.equal(guard.authorize(req, url)?.kind, "bearer");
  }

  // Priority order: query beats header, stale login cookie falls through to valid session cookie.
  {
    const { req, url } = makeReq({
      url: `/?token=${encodeURIComponent(password)}`,
      headers: {
        host: "127.0.0.1:7317",
        "x-atom-lite-token": sessionToken,
      },
    });
    assert.equal(guard.authorize(req, url)?.kind, "query");
  }
  {
    const { req, url } = makeReq({
      headers: {
        host: "127.0.0.1:7317",
        cookie: `${LOGIN_COOKIE}=stale; atom_lite_session_7317=${encodeURIComponent(sessionToken)}`,
      },
    });
    assert.equal(guard.authorize(req, url)?.kind, "session_cookie");
  }

  // sessionCookieHeader formatting.
  const setCookie = guard.sessionCookieHeader("[::1]:7317", sessionToken);
  assert.equal(
    setCookie,
    `atom_lite_session_7317=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`,
  );
  const secureCookie = guard.sessionCookieHeader("example.com", sessionToken, {
    secure: true,
  });
  assert.match(secureCookie, /^atom_lite_session=.*; Secure$/);
});

test("HTTP helpers format JSON, errors, auth challenges, CORS, and bounded body parsing", async () => {
  await withHttpServer(
    async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/json") {
        applyCorsHeaders(res, "http://localhost:5173");
        sendJson(res, 201, { ok: true }, { "X-Custom": "1" });
        return;
      }
      if (url.pathname === "/unauth-api") {
        sendUnauthorized(req, res, true);
        return;
      }
      if (url.pathname === "/unauth-web") {
        sendUnauthorized(req, res, false);
        return;
      }
      if (url.pathname === "/forbidden") {
        sendForbidden(res);
        return;
      }
      if (url.pathname === "/body") {
        const limit = Number(url.searchParams.get("limit") ?? "1024");
        const parsed = await readJsonBody(req, limit);
        sendJson(res, 200, parsed);
        return;
      }
      if (url.pathname === "/err-http") {
        throw new DaemonHttpError(422, "invalid_request", "bad input", "retry");
      }
      if (url.pathname === "/err-lock") {
        throw new SessionLockError("s1", {
          pid: 999,
          host: "box",
          startedAt: "2027-01-01T00:00:00Z",
        });
      }
      if (url.pathname === "/err-generic") {
        throw new Error("boom");
      }
      sendApiError(res, 404, "not_found", "missing");
    },
    async (baseUrl, port) => {
      // JSON + CORS
      const rJson = await rawHttpRequest(port, "/json");
      assert.equal(rJson.status, 201);
      assert.equal(
        rJson.headers["access-control-allow-origin"],
        "http://localhost:5173",
      );
      assert.equal(rJson.headers["vary"], "Origin");
      assert.equal(rJson.headers["x-custom"], "1");
      assert.deepEqual(JSON.parse(rJson.body), { ok: true });

      // Unauthorized: CLI/non-browser API (no sec-fetch-mode) gets WWW-Authenticate;
      // navigation gets WWW-Authenticate; browser fetch (sec-fetch-mode: cors) omits it;
      // non-API gets text/plain.
      const rUnauthCli = await rawHttpRequest(port, "/unauth-api");
      assert.equal(rUnauthCli.status, 401);
      assert.equal(
        rUnauthCli.headers["www-authenticate"],
        'Basic realm="atom-lite"',
      );
      assert.deepEqual(JSON.parse(rUnauthCli.body), {
        error: { code: "unauthorized", message: "Authentication required" },
      });

      const rUnauthBrowser = await rawHttpRequest(port, "/unauth-api", {
        headers: { "sec-fetch-mode": "cors" },
      });
      assert.equal(rUnauthBrowser.status, 401);
      assert.equal(rUnauthBrowser.headers["www-authenticate"], undefined);
      assert.deepEqual(JSON.parse(rUnauthBrowser.body), {
        error: { code: "unauthorized", message: "Authentication required" },
      });

      const rUnauthNav = await rawHttpRequest(port, "/unauth-api", {
        headers: { "sec-fetch-mode": "navigate" },
      });
      assert.equal(rUnauthNav.status, 401);
      assert.equal(
        rUnauthNav.headers["www-authenticate"],
        'Basic realm="atom-lite"',
      );

      const rUnauthWeb = await rawHttpRequest(port, "/unauth-web");
      assert.equal(rUnauthWeb.status, 401);
      assert.match(
        String(rUnauthWeb.headers["content-type"] ?? ""),
        /text\/plain/,
      );
      assert.equal(rUnauthWeb.body, "missing or invalid token\n");

      // Forbidden
      const rForbidden = await rawHttpRequest(port, "/forbidden");
      assert.equal(rForbidden.status, 403);
      assert.equal(rForbidden.body, "forbidden\n");

      // readJsonBody: valid, empty, malformed, too large
      const rValid = await fetch(`${baseUrl}/body`, {
        method: "POST",
        body: JSON.stringify({ hello: "world" }),
      });
      assert.equal(rValid.status, 200);
      assert.deepEqual(await rValid.json(), { hello: "world" });

      const rEmpty = await fetch(`${baseUrl}/body`, { method: "POST" });
      assert.equal(rEmpty.status, 200);
      assert.deepEqual(await rEmpty.json(), {});

      const rBad = await fetch(`${baseUrl}/body`, {
        method: "POST",
        body: "{not-json",
      });
      assert.equal(rBad.status, 400);
      assert.equal((await rBad.json()).error.code, "invalid_request");

      const rBig = await fetch(`${baseUrl}/body?limit=16`, {
        method: "POST",
        body: JSON.stringify({ data: "x".repeat(64) }),
      });
      assert.equal(rBig.status, 413);
      assert.equal((await rBig.json()).error.code, "payload_too_large");

      // handleRouteError mappings
      const rHttpErr = await fetch(`${baseUrl}/err-http`);
      assert.equal(rHttpErr.status, 422);
      assert.deepEqual(await rHttpErr.json(), {
        error: {
          code: "invalid_request",
          message: "bad input",
          action: "retry",
        },
      });

      const rLock = await fetch(`${baseUrl}/err-lock`);
      assert.equal(rLock.status, 409);
      assert.equal((await rLock.json()).error.code, "session_locked");

      const rGeneric = await fetch(`${baseUrl}/err-generic`);
      assert.equal(rGeneric.status, 500);
      assert.deepEqual(await rGeneric.json(), {
        error: { code: "internal_error", message: "boom" },
      });
    },
  );

  // Streamed chunked body without Content-Length exceeding maxBytes also throws 413.
  const stream = new PassThrough();
  const fakeReq = Object.assign(stream, {
    headers: {},
  }) as unknown as IncomingMessage;
  const promise = readJsonBody(fakeReq, 10);
  stream.write('{"a":"1234567890"}');
  stream.end();
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof DaemonHttpError);
    assert.equal(err.status, 413);
    assert.equal(err.code, "payload_too_large");
    return true;
  });
});
