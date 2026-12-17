// Reason: spec Consent model/ticket 05 — the /telemetry surface is the user's
// only consent control: preview/status must be read-only (no state or queue
// files, no raw id or endpoint userinfo printed), on/off must persist through
// the real config writer without dropping unrelated keys, and delete-data must
// require the literal confirm, rotate only after a successful erase.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTelemetryCommand } from "../../dist/telemetry/commands.js";
import { resolveTelemetryConfig } from "../../dist/telemetry/config.js";
import { TelemetryIdentityStore } from "../../dist/telemetry/identity.js";
import { TelemetryQueue } from "../../dist/telemetry/queue.js";
import type { TelemetryEmitter } from "../../dist/telemetry/client.js";

function bank(options: { eraseResult?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "atom-telemetry-cmd-"));
  const configPath = join(root, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({ ui: { theme: "nord" }, telemetry: { enabled: true } }),
  );
  const identity = new TelemetryIdentityStore(join(root, "config"));
  const queue = new TelemetryQueue(join(root, "cache"));
  const lines: string[] = [];
  const erases: number[] = [];
  const emitter: TelemetryEmitter = {
    sessionStart() {},
    sessionEnd() {},
    turnEnd() {},
    toolRun() {},
    commandRun() {},
    error() {},
    maybeHeartbeat() {},
    async flush() {},
    async shutdown() {},
    async erase() {
      erases.push(Date.now());
      return options.eraseResult ?? true;
    },
  };
  const deps = {
    config: resolveTelemetryConfig(
      { enabled: true, endpoint: "https://telemetry.example.com" },
      {},
    ),
    identity,
    emitter,
    queue,
    write: (line: string) => lines.push(line),
    configPath,
  };
  return { root, configPath, identity, queue, lines, erases, deps };
}

test("preview prints a valid batch and creates no state or queue files", async () => {
  const b = bank();
  await runTelemetryCommand("preview", b.deps);
  const json = b.lines.join("\n");
  const start = json.indexOf("{");
  const batch = JSON.parse(json.slice(start));
  assert.equal(batch.schema, 1);
  assert.deepEqual(
    batch.events.map((e: { name: string }) => e.name),
    ["heartbeat", "session_start"],
  );
  assert.equal(existsSync(b.identity.statePath), false);
  assert.equal(existsSync(b.queue.filePath), false);
});

test("status reports effective state without the raw install id", async () => {
  const b = bank();
  const id = b.identity.ensureInstallId();
  await runTelemetryCommand("status", b.deps);
  const text = b.lines.join("\n");
  assert.match(text, /telemetry: on/);
  assert.match(text, /decided by: config/);
  assert.match(text, /endpoint: telemetry\.example\.com/);
  assert.doesNotMatch(text, new RegExp(id));
});

test("on and off persist through the real config writer and keep unrelated keys", async () => {
  const b = bank();
  await runTelemetryCommand("off", b.deps);
  let stored = JSON.parse(readFileSync(b.configPath, "utf8"));
  assert.equal(stored.telemetry.enabled, false);
  assert.equal(stored.ui.theme, "nord");
  await runTelemetryCommand("on", b.deps);
  stored = JSON.parse(readFileSync(b.configPath, "utf8"));
  assert.equal(stored.telemetry.enabled, true);
  assert.equal(stored.ui.theme, "nord");
});

test("delete-data without confirm sends nothing", async () => {
  const b = bank();
  b.identity.ensureInstallId();
  await runTelemetryCommand("delete-data", b.deps);
  assert.equal(b.erases.length, 0);
  assert.match(b.lines.join("\n"), /confirm/);
});

test("delete-data confirm rotates the id and clears the queue only after a successful erase", async () => {
  const b = bank();
  const before = b.identity.ensureInstallId();
  b.queue.append([{ name: "heartbeat", ts: new Date().toISOString() }]);
  await runTelemetryCommand("delete-data confirm", b.deps);
  assert.equal(b.erases.length, 1);
  assert.notEqual(b.identity.peekInstallId(), before);
  assert.deepEqual(b.queue.readAll(), []);
});

test("a failed erase keeps the install id so the user can retry", async () => {
  const b = bank({ eraseResult: false });
  const before = b.identity.ensureInstallId();
  await runTelemetryCommand("delete-data confirm", b.deps);
  assert.equal(b.identity.peekInstallId(), before);
  assert.match(b.lines.join("\n"), /delete failed/);
});

test("reset-id rotates the id and drops queued events", async () => {
  const b = bank();
  const before = b.identity.ensureInstallId();
  b.queue.append([{ name: "heartbeat", ts: new Date().toISOString() }]);
  await runTelemetryCommand("reset-id", b.deps);
  assert.notEqual(b.identity.peekInstallId(), before);
  assert.deepEqual(b.queue.readAll(), []);
});
