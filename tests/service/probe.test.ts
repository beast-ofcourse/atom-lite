// Spec: service /api/info probing, Basic auth headers, identity/protocol validation,
// timeout reporting, and decideService decision table.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  authHeaders,
  basicAuthHeader,
  decideService,
  matchesVersion,
  probeResult,
  type ProbedService,
} from "../../dist/service/probe.js";
import {
  PROTOCOL_VERSION,
  SERVICE_USERNAME,
  type ServiceRegistration,
} from "../../dist/service/protocol.js";

function makeReg(
  overrides: Partial<ServiceRegistration> = {},
): ServiceRegistration {
  return {
    id: "svc-probe",
    version: "1.1.7",
    protocol: PROTOCOL_VERSION,
    url: "http://127.0.0.1:7317",
    pid: 4321,
    password: "test-password",
    startedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("probe auth headers and version matching", () => {
  test("encodes Basic authorization for atom-lite:<password>", () => {
    const expected = `Basic ${Buffer.from(`${SERVICE_USERNAME}:pw123`).toString("base64")}`;
    assert.equal(basicAuthHeader("pw123"), expected);
    assert.deepEqual(
      authHeaders({
        url: "http://127.0.0.1:7317",
        auth: { type: "basic", username: SERVICE_USERNAME, password: "pw123" },
      }),
      { Authorization: expected },
    );
    assert.deepEqual(authHeaders({ url: "http://127.0.0.1:7317" }), {});
  });

  test("matchesVersion handles undefined, exact string, and predicate", () => {
    assert.equal(matchesVersion("1.0.0"), true);
    assert.equal(matchesVersion(undefined), true);
    assert.equal(matchesVersion(undefined, "1.0.0"), false);
    assert.equal(matchesVersion("1.0.0", "1.0.0"), true);
    assert.equal(matchesVersion("1.0.0", "2.0.0"), false);
    assert.equal(
      matchesVersion("1.2.3", (v) => v.startsWith("1.")),
      true,
    );
    assert.equal(
      matchesVersion("2.0.0", (v) => v.startsWith("1.")),
      false,
    );
  });
});

describe("probeResult", () => {
  test("returns ready/waiting/failed states and verifies Basic auth header", async () => {
    const reg = makeReg();
    let seenAuth = "";
    let seenUrl = "";

    const makeFetch =
      (status: number, protocol = PROTOCOL_VERSION): typeof fetch =>
      async (input, init) => {
        seenUrl = String(input);
        const headers = init?.headers as Record<string, string>;
        seenAuth = headers.Authorization ?? "";
        return jsonResponse(status, {
          version: reg.version,
          pid: reg.pid,
          protocol,
        });
      };

    const ready = await probeResult(reg, 1000, makeFetch(200));
    assert.equal(seenUrl, "http://127.0.0.1:7317/api/info");
    assert.equal(seenAuth, basicAuthHeader(reg.password));
    assert.equal(ready.timedOut, false);
    assert.equal(ready.service?.state, "ready");
    assert.equal(ready.service?.compatible, true);

    const waiting = await probeResult(reg, 1000, makeFetch(503));
    assert.equal(waiting.service?.state, "waiting");
    assert.equal(waiting.service?.compatible, true);

    const failed = await probeResult(reg, 1000, makeFetch(500));
    assert.equal(failed.service?.state, "failed");
    assert.equal(failed.service?.compatible, true);

    const incompatible = await probeResult(
      reg,
      1000,
      makeFetch(200, PROTOCOL_VERSION + 1),
    );
    assert.equal(incompatible.service?.state, "ready");
    assert.equal(incompatible.service?.compatible, false);
  });

  test("treats 404 as incompatible ready service preserving registration version", async () => {
    const reg = makeReg({ version: "0.9.0" });
    const result = await probeResult(
      reg,
      1000,
      async () => new Response("Not Found", { status: 404 }),
    );
    assert.equal(result.timedOut, false);
    assert.equal(result.service?.state, "ready");
    assert.equal(result.service?.compatible, false);
    assert.equal(result.service?.version, "0.9.0");
  });

  test("rejects mismatched pid, mismatched version, malformed JSON, and network errors", async () => {
    const reg = makeReg();

    const wrongPid = await probeResult(reg, 1000, async () =>
      jsonResponse(200, {
        version: reg.version,
        pid: reg.pid + 1,
        protocol: PROTOCOL_VERSION,
      }),
    );
    assert.deepEqual(wrongPid, { service: undefined, timedOut: false });

    const wrongVersion = await probeResult(reg, 1000, async () =>
      jsonResponse(200, {
        version: "9.9.9",
        pid: reg.pid,
        protocol: PROTOCOL_VERSION,
      }),
    );
    assert.deepEqual(wrongVersion, { service: undefined, timedOut: false });

    const malformed = await probeResult(reg, 1000, async () =>
      jsonResponse(200, { version: 123, pid: "bad", protocol: "1" }),
    );
    assert.deepEqual(malformed, { service: undefined, timedOut: false });

    const networkErr = await probeResult(reg, 1000, async () => {
      throw new Error("ECONNREFUSED");
    });
    assert.deepEqual(networkErr, { service: undefined, timedOut: false });
  });

  test("reports timedOut: true when a real HTTP server stalls past timeoutMs", async () => {
    const server = createServer((_req, _res) => {
      // Intentionally never respond.
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      const reg = makeReg({ url: `http://127.0.0.1:${addr.port}` });
      const result = await probeResult(reg, 60);
      assert.deepEqual(result, { service: undefined, timedOut: true });
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("decideService", () => {
  function makeProbed(overrides: Partial<ProbedService> = {}): ProbedService {
    const info = makeReg();
    return {
      info,
      endpoint: {
        url: info.url,
        auth: {
          type: "basic",
          username: SERVICE_USERNAME,
          password: info.password,
        },
      },
      version: "1.1.7",
      state: "ready",
      compatible: true,
      ...overrides,
    };
  }

  test("replaces on version mismatch with handoff when ready and clear otherwise", () => {
    assert.deepEqual(
      decideService(makeProbed({ version: "1.0.0", state: "ready" }), {
        version: "1.1.7",
      }),
      { tag: "replace", terminals: "handoff" },
    );

    assert.deepEqual(
      decideService(makeProbed({ version: "1.0.0", state: "waiting" }), {
        version: "1.1.7",
      }),
      { tag: "replace", terminals: "clear" },
    );

    // Version mismatch takes precedence over incompatible protocol so upgrades replace cleanly.
    assert.deepEqual(
      decideService(
        makeProbed({ version: "0.9.0", state: "ready", compatible: false }),
        { version: "1.1.7" },
      ),
      { tag: "replace", terminals: "handoff" },
    );
  });

  test("fails on incompatible protocol or failed state with exact error messages", () => {
    const incompat = decideService(makeProbed({ compatible: false }), {
      version: "1.1.7",
    });
    assert.equal(incompat.tag, "fail");
    assert.equal(
      incompat.error.message,
      "Background service uses an incompatible protocol. Update this client or explicitly restart the service.",
    );

    const failed = decideService(makeProbed({ state: "failed" }), {
      version: "1.1.7",
    });
    assert.equal(failed.tag, "fail");
    assert.equal(failed.error.message, "Background service failed to start");
  });

  test("reuses ready compatible service and waits on starting service", () => {
    assert.deepEqual(
      decideService(makeProbed({ state: "ready" }), { version: "1.1.7" }),
      { tag: "reuse" },
    );
    assert.deepEqual(
      decideService(makeProbed({ state: "waiting" }), { version: "1.1.7" }),
      { tag: "wait" },
    );
  });
});
