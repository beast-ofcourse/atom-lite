// Spec: PTY handoff sidecar lifecycle — preparation, atomic 0600 persistence,
// failure fallback to /api/server/pty/shutdown, expiry cleanup, env injection,
// and completion cleanup when a new service takes over.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearPtyHandoff,
  completePtyHandoff,
  preparePtyHandoff,
  ptyHandoffEnvironment,
  readPtyHandoffSidecar,
} from "../../dist/service/pty-handoff.js";
import {
  atomicWriteJson,
  ptyHandoffSidecarPath,
} from "../../dist/service/paths.js";
import {
  PROTOCOL_VERSION,
  PTY_HANDOFF_ENV,
  type ServiceRegistration,
} from "../../dist/service/protocol.js";
import { basicAuthHeader } from "../../dist/service/probe.js";

let rootDir = "";

function makeReg(
  overrides: Partial<ServiceRegistration> = {},
): ServiceRegistration {
  return {
    id: "svc-old",
    version: "1.0.0",
    protocol: PROTOCOL_VERSION,
    url: "http://127.0.0.1:7317",
    pid: 2001,
    password: "handoff-password",
    startedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

before(() => {
  rootDir = mkdtempSync(join(tmpdir(), "atom-service-pty-handoff-"));
});

after(() => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

describe("PTY handoff sidecar", () => {
  test("preparePtyHandoff posts with Basic auth, writes 0600 sidecar, and injects env", async () => {
    const regFile = join(rootDir, "case-ok", "service.json");
    const info = makeReg();
    const expiresAt = Date.now() + 60_000;
    const calls: Array<{ url: string; method: string; auth: string }> = [];

    const descriptor = await preparePtyHandoff(
      regFile,
      info,
      1000,
      async (input, init) => {
        const headers = init?.headers as Record<string, string>;
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          auth: headers.Authorization ?? "",
        });
        return new Response(
          JSON.stringify({
            handoff: {
              instanceId: "pty-inst-1",
              ticket: "ticket-abc",
              expiresAt,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    assert.deepEqual(calls, [
      {
        url: "http://127.0.0.1:7317/api/server/pty/handoff",
        method: "POST",
        auth: basicAuthHeader(info.password),
      },
    ]);
    assert.deepEqual(descriptor, {
      instanceId: "pty-inst-1",
      ticket: "ticket-abc",
      expiresAt,
    });

    const sidecarPath = ptyHandoffSidecarPath(regFile);
    assert.equal(existsSync(sidecarPath), true);
    if (process.platform !== "win32") {
      assert.equal(statSync(sidecarPath).mode & 0o777, 0o600);
    }

    const readBack = readPtyHandoffSidecar(regFile);
    assert.deepEqual(readBack, {
      source: { id: info.id, pid: info.pid, url: info.url },
      handoff: descriptor,
      expiresAt,
    });

    const env = ptyHandoffEnvironment(regFile, { FOO: "bar" });
    assert.equal(env.FOO, "bar");
    assert.deepEqual(JSON.parse(env[PTY_HANDOFF_ENV]!), descriptor);
  });

  test("preparePtyHandoff handles null handoff cleanly without calling shutdown", async () => {
    const regFile = join(rootDir, "case-null", "service.json");
    const info = makeReg();
    const urls: string[] = [];

    const result = await preparePtyHandoff(
      regFile,
      info,
      1000,
      async (input) => {
        urls.push(String(input));
        return new Response(JSON.stringify({ handoff: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    assert.equal(result, null);
    assert.deepEqual(urls, ["http://127.0.0.1:7317/api/server/pty/handoff"]);
    assert.equal(readPtyHandoffSidecar(regFile)?.handoff, null);
    assert.equal(PTY_HANDOFF_ENV in ptyHandoffEnvironment(regFile, {}), false);
  });

  test("preparePtyHandoff logs warning and best-effort posts /api/server/pty/shutdown on error", async () => {
    const regFile = join(rootDir, "case-err", "service.json");
    const info = makeReg();
    const urls: string[] = [];
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };

    try {
      const result = await preparePtyHandoff(
        regFile,
        info,
        1000,
        async (input) => {
          const url = String(input);
          urls.push(url);
          if (url.endsWith("/handoff")) {
            return new Response("boom", { status: 500 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      );
      assert.equal(result, null);
    } finally {
      console.warn = origWarn;
    }

    assert.deepEqual(urls, [
      "http://127.0.0.1:7317/api/server/pty/handoff",
      "http://127.0.0.1:7317/api/server/pty/shutdown",
    ]);
    assert.ok(warnings.length >= 1);
    assert.equal(existsSync(ptyHandoffSidecarPath(regFile)), false);
  });

  test("readPtyHandoffSidecar deletes expired sidecars and completePtyHandoff cleans up for newer services", () => {
    const regFile = join(rootDir, "case-complete", "service.json");
    const sidecarPath = ptyHandoffSidecarPath(regFile);
    const oldInfo = makeReg({ id: "svc-old", pid: 2001 });
    const newInfo = makeReg({ id: "svc-new", pid: 2002 });

    // Expired sidecar is deleted on read.
    atomicWriteJson(sidecarPath, {
      source: { id: oldInfo.id, pid: oldInfo.pid, url: oldInfo.url },
      handoff: {
        instanceId: "pty-1",
        ticket: "expired-ticket",
        expiresAt: Date.now() - 1000,
      },
      expiresAt: Date.now() - 1000,
    });
    assert.equal(readPtyHandoffSidecar(regFile), undefined);
    assert.equal(existsSync(sidecarPath), false);

    // Unexpired sidecar is preserved while same service is still active, removed once new service takes over.
    const future = Date.now() + 60_000;
    atomicWriteJson(sidecarPath, {
      source: { id: oldInfo.id, pid: oldInfo.pid, url: oldInfo.url },
      handoff: {
        instanceId: "pty-2",
        ticket: "live-ticket",
        expiresAt: future,
      },
      expiresAt: future,
    });

    completePtyHandoff(regFile, oldInfo);
    assert.equal(existsSync(sidecarPath), true);

    completePtyHandoff(regFile, newInfo);
    assert.equal(existsSync(sidecarPath), false);

    // clearPtyHandoff is idempotent.
    clearPtyHandoff(regFile);
    assert.equal(existsSync(sidecarPath), false);
  });
});
