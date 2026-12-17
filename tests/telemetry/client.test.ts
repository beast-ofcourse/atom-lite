// Reason: pin the client/emitter contract from spec Client pipeline — a real
// sessionStart must enqueue install+heartbeat+session_start with the fixed
// session id and app block, flush must POST one schema-1 batch to the derived
// /v1/events URL and drop sent events on 204, and a disabled client must be a
// structural no-op (zero transport calls, zero state/queue writes) so opt-out
// can never touch network or disk.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveTelemetryConfig } from "../../dist/telemetry/config.js";
import { TelemetryIdentityStore } from "../../dist/telemetry/identity.js";
import { TelemetryQueue } from "../../dist/telemetry/queue.js";
import {
  createTelemetryClient,
  noopTelemetryEmitter,
} from "../../dist/telemetry/client.js";
import type { TelemetryTransport } from "../../dist/telemetry/client.js";

const NOW = new Date("2026-12-17T12:00:00.000Z");
const SESSION_ID = "22222222-2222-4222-8222-222222222222";

interface RecordedCall {
  url: string;
  body: string;
  timeoutMs: number;
}

function makeBank(
  options: {
    status?: number;
    enabled?: boolean;
    endpoint?: string;
    transport?: TelemetryTransport;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "atom-telemetry-client-"));
  const configDir = join(root, "config");
  const cacheDir = join(root, "cache");
  const identity = new TelemetryIdentityStore(configDir);
  const queue = new TelemetryQueue(cacheDir, () => new Date(NOW));
  const calls: RecordedCall[] = [];
  const transport: TelemetryTransport =
    options.transport ??
    (async (url, body, timeoutMs) => {
      calls.push({ url, body, timeoutMs });
      return { status: options.status ?? 204 };
    });
  const resolved = resolveTelemetryConfig(
    {
      enabled: options.enabled ?? true,
      endpoint: options.endpoint ?? "https://telemetry.example.com",
    },
    {},
  );
  const client = createTelemetryClient({
    config: resolved,
    identity,
    queue,
    transport,
    surface: "cli",
    appVersion: "1.2.3",
    sessionId: SESSION_ID,
    now: () => new Date(NOW),
    flushIntervalMs: 0,
  });
  return { root, configDir, cacheDir, identity, queue, calls, client };
}

test("sessionStart enqueues install, heartbeat, session_start and flush drops sent on 204", async () => {
  const bank = makeBank();
  bank.client.sessionStart({ resumed: false });
  await bank.client.flush();

  assert.equal(bank.calls.length, 1);
  assert.equal(bank.calls[0].url, "https://telemetry.example.com/v1/events");
  const batch = JSON.parse(bank.calls[0].body);
  assert.equal(batch.schema, 1);
  assert.deepEqual(
    batch.events.map((e: { name: string }) => e.name),
    ["install", "heartbeat", "session_start"],
  );
  const installId = batch.events[0].installId;
  assert.equal(typeof installId, "string");
  assert.equal(bank.identity.peekInstallId(), installId);
  for (const event of batch.events) {
    assert.equal(event.sessionId, SESSION_ID);
    assert.equal(event.installId, installId);
    assert.equal(event.ts, NOW.toISOString());
    assert.deepEqual(event.app, {
      version: "1.2.3",
      platform:
        process.platform === "linux" ||
        process.platform === "darwin" ||
        process.platform === "win32"
          ? process.platform
          : "other",
      arch:
        process.arch === "x64" || process.arch === "arm64"
          ? process.arch
          : "other",
      nodeMajor: Number(process.versions.node.split(".")[0]),
      surface: "cli",
    });
  }
  assert.deepEqual(batch.events[2].props, { resumed: false });
  assert.deepEqual(bank.queue.readAll(), []);
  assert.equal(bank.identity.loadState().lastHeartbeatDay, "2026-12-17");

  await bank.client.shutdown();
});

test("disabled client and noop emitter make zero transport calls and zero disk writes", async () => {
  const bank = makeBank({ enabled: false });

  bank.client.sessionStart({ resumed: true });
  bank.client.turnEnd({
    outcome: "completed",
    durationMs: 10,
    toolCallCount: 1,
  });
  bank.client.toolRun({ tool: "read", outcome: "ok", durationMs: 5 });
  bank.client.commandRun({ command: "help" });
  bank.client.error({ errorClass: "network", source: "provider" });
  bank.client.maybeHeartbeat();
  await bank.client.flush();
  await bank.client.shutdown();
  assert.equal(await bank.client.erase(), false);

  noopTelemetryEmitter.sessionStart({});
  noopTelemetryEmitter.turnEnd({ outcome: "completed" });
  noopTelemetryEmitter.toolRun({ tool: "read", outcome: "ok" });
  noopTelemetryEmitter.commandRun({ command: "help" });
  noopTelemetryEmitter.error({ errorClass: "other", source: "turn" });
  noopTelemetryEmitter.maybeHeartbeat();
  await noopTelemetryEmitter.flush();
  await noopTelemetryEmitter.shutdown();
  assert.equal(await noopTelemetryEmitter.erase(), false);

  assert.deepEqual(bank.calls, []);
  assert.equal(existsSync(bank.identity.statePath), false);
  assert.equal(existsSync(bank.queue.filePath), false);
  assert.deepEqual(
    existsSync(bank.configDir) ? readdirSync(bank.configDir) : [],
    [],
  );
  assert.deepEqual(
    existsSync(bank.cacheDir) ? readdirSync(bank.cacheDir) : [],
    [],
  );
});

// Reason: flush must keep events queued on a retryable failure (429/500/timeout)
// and drop them only on success or a schema-poisoning 400, so a flaky network
// loses nothing and a taxonomy change cannot wedge the queue forever.
test("flush keeps events on 429/500/timeout and drops them on 400", async () => {
  const cases = [
    { status: 429, expectQueued: true },
    { status: 500, expectQueued: true },
    { status: 400, expectQueued: false },
    { status: 204, expectQueued: false },
  ];
  for (const { status, expectQueued } of cases) {
    let calls = 0;
    const bank = makeBank({
      transport: async () => {
        calls++;
        return { status };
      },
    });
    bank.client.turnEnd({ outcome: "completed" });
    await bank.client.flush();
    // Two failed attempts are allowed per boundary; then the boundary gives up.
    assert.ok(
      calls <= 2,
      `status ${status}: at most two attempts, saw ${calls}`,
    );
    const queued = bank.queue.readAll();
    assert.equal(
      queued.length > 0,
      expectQueued,
      `status ${status}: expected queued=${expectQueued}, saw ${queued.length}`,
    );
    await bank.client.shutdown();
  }
});

// Reason: a throwing transport (DNS failure, socket reset) must behave like a
// timeout: swallowed, events kept, caller unaffected.
test("a throwing transport never escapes and keeps events queued", async () => {
  const bank = makeBank({
    transport: async () => {
      throw new Error("ECONNRESET");
    },
  });
  bank.client.turnEnd({ outcome: "error", errorClass: "network" });
  await assert.doesNotReject(() => bank.client.flush());
  await assert.doesNotReject(() => bank.client.shutdown());
  assert.ok(bank.queue.readAll().length > 0);
});

// Reason: a retry storm must not flood the dataset or the queue: one error per
// (class, source) per turn, reset at turnEnd, and at most 20 per session.
test("error events are capped per turn and per session", async () => {
  const bank = makeBank();
  for (let i = 0; i < 5; i++)
    bank.client.error({
      errorClass: "provider_rate_limit",
      source: "provider",
    });
  bank.client.turnEnd({ outcome: "error", errorClass: "provider_rate_limit" });
  bank.client.error({ errorClass: "provider_rate_limit", source: "provider" });
  // Each turn resets the per-turn cap, so the session cap is what must stop
  // the flood at 20.
  for (let i = 0; i < 60; i++) {
    bank.client.error({ errorClass: "other", source: "turn" });
    bank.client.turnEnd({ outcome: "completed" });
  }
  const errors = bank.queue.readAll().filter((e) => e.name === "error");
  assert.equal(errors.length, 20, "per-session cap holds across turns");
  await bank.client.shutdown();
});

// Reason: heartbeat is daily presence; a second client the same UTC day must
// not re-enqueue it, and install must be emitted exactly once at id creation.
test("heartbeat enqueues once per UTC day across client instances", async () => {
  const bank = makeBank();
  bank.client.maybeHeartbeat();
  bank.client.maybeHeartbeat();
  const first = bank.queue.readAll().filter((e) => e.name === "heartbeat");
  assert.equal(first.length, 1);
  assert.equal(
    bank.queue.readAll().filter((e) => e.name === "install").length,
    1,
  );
  const second = createTelemetryClient({
    config: resolveTelemetryConfig(
      { enabled: true, endpoint: "https://telemetry.example.com" },
      {},
    ),
    identity: bank.identity,
    queue: bank.queue,
    transport: async () => ({ status: 204 }),
    now: () => new Date(NOW),
    flushIntervalMs: 0,
  });
  second.maybeHeartbeat();
  assert.equal(
    bank.queue.readAll().filter((e) => e.name === "heartbeat").length,
    1,
    "same UTC day: no second heartbeat",
  );
  await second.shutdown();
});

// Reason: erase backs /telemetry delete-data; it must POST the schema+install id
// to the derived /v1/delete URL, report success by status, and never throw.
test("erase posts install id to /v1/delete and reports status", async () => {
  const seen: RecordedCall[] = [];
  let status = 204;
  const bank = makeBank({
    transport: async (url, body, timeoutMs) => {
      seen.push({ url, body, timeoutMs });
      return { status };
    },
  });
  assert.equal(await bank.client.erase(), false, "no id yet: nothing to erase");
  bank.client.sessionStart();
  assert.equal(await bank.client.erase(), true);
  assert.equal(seen.at(-1)?.url, "https://telemetry.example.com/v1/delete");
  const payload = JSON.parse(seen.at(-1)!.body);
  assert.equal(payload.schema, 1);
  assert.equal(payload.installId, bank.identity.peekInstallId());
  status = 500;
  assert.equal(await bank.client.erase(), false);
  const off = createTelemetryClient({
    config: resolveTelemetryConfig(
      { enabled: false, endpoint: "https://telemetry.example.com" },
      {},
    ),
    identity: bank.identity,
    queue: bank.queue,
    transport: async () => ({ status: 204 }),
    flushIntervalMs: 0,
  });
  assert.equal(await off.erase(), true, "erasure must work while disabled");
  await off.shutdown();
  await bank.client.shutdown();
});

// Reason: the emitter is called from hot paths; an unwritable queue directory or
// corrupt state file must degrade to no-ops, never throw into the agent loop.
test("emitter methods never throw with an unwritable queue dir and corrupt state", async () => {
  const root = mkdtempSync(join(tmpdir(), "atom-telemetry-hostile-"));
  const fileAsDir = join(root, "not-a-dir");
  writeFileSync(fileAsDir, "x");
  const identity = new TelemetryIdentityStore(join(root, "config"));
  mkdirSync(join(root, "config"), { recursive: true });
  writeFileSync(identity.statePath, "{corrupt");
  const queue = new TelemetryQueue(join(fileAsDir, "cache"));
  const client = createTelemetryClient({
    config: resolveTelemetryConfig(
      { enabled: true, endpoint: "https://telemetry.example.com" },
      {},
    ),
    identity,
    queue,
    transport: async () => ({ status: 204 }),
    flushIntervalMs: 0,
  });
  assert.doesNotThrow(() => {
    client.sessionStart();
    client.turnEnd({ outcome: "completed" });
    client.toolRun({ tool: "read", outcome: "ok" });
    client.commandRun({ command: "help" });
    client.error({ errorClass: "network", source: "provider" });
    client.maybeHeartbeat();
    client.sessionEnd();
  });
  await assert.doesNotReject(() => client.flush());
  await assert.doesNotReject(() => client.shutdown());
  // erase depends on identity + transport, not the queue dir: it must return a
  // boolean verdict instead of throwing either way.
  assert.equal(typeof (await client.erase()), "boolean");
});

// Reason: shutdown bypassed the in-flight flush guard, so a shutdown racing
// the startup flush read-sent the same queue twice and double-counted
// install/heartbeat/session_start in the dataset (found by the infra contract
// e2e). Every event must cross the transport exactly once.
test("shutdown racing an in-flight flush sends each event once", async () => {
  const sent: string[] = [];
  const bank = makeBank({
    transport: async (_url, body) => {
      await new Promise((r) => setTimeout(r, 10));
      sent.push(body);
      return { status: 204 };
    },
  });
  bank.client.sessionStart();
  await bank.client.shutdown();
  const names = sent
    .flatMap((body) => JSON.parse(body).events as { name: string }[])
    .map((e) => e.name);
  assert.deepEqual(names.sort(), ["heartbeat", "install", "session_start"]);
});
