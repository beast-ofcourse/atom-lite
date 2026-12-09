// Regression for C9: `getSessionManager` only required `session.read` but
// returned the live PiSessionManager, so a read-only extension could append
// durable entries, inject custom messages, and rename the session. The manager
// view now enforces `session.write` per mutator while keeping reads available.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createExtensionAPI,
  createExtensionRegistries,
} from "../../dist/extensions/api.js";
import { ExtensionCompatibilityError } from "../../dist/extensions/compatibility-error.js";
import {
  EXTENSION_ENTRY_EVENT,
  PiSessionManager,
  readOnlySessionManager,
} from "../../dist/extensions/session-manager.js";
import type { ScopeManifest } from "../../dist/extensions/manifest.js";

function makeSession() {
  const persisted: Record<string, unknown>[] = [];
  const session = {
    id: "s-c9",
    cwd: "/workspace",
    events: [] as Record<string, unknown>[],
    appendEvent(event: Record<string, unknown>) {
      persisted.push(event);
      session.events.push(event);
      return event;
    },
  };
  return {
    persisted,
    manager: new PiSessionManager({ session, cwd: "/workspace" }),
  };
}

function makeApi(scopes: ScopeManifest | undefined, sessionManager: unknown) {
  const ctx = {
    workspace: "/tmp",
    trusted: true,
    hasUI: false,
    ui: {} as any,
    log: () => {},
    sessionManager,
  };
  return createExtensionAPI(
    "session-probe",
    ctx as any,
    createExtensionRegistries(),
    "s-c9",
    { scopes },
  );
}

function deniedBySession(error: unknown): boolean {
  assert.ok(error instanceof ExtensionCompatibilityError);
  assert.match(error.message, /session/);
  assert.match(error.message, /write/);
  return true;
}

test("session.read gets a read-only manager view", () => {
  const { manager, persisted } = makeSession();
  const api = makeApi({ session: { read: true } }, manager);
  const view = api.getSessionManager();

  assert.equal(view.getId(), "s-c9");
  assert.equal(view.getSessionId(), "s-c9");
  assert.equal(view.getCwd(), "/workspace");
  assert.equal(view.getSessionName(), undefined);
  assert.deepEqual(view.getEntries(), []);
  assert.deepEqual(view.getBranch(), []);
  assert.equal(view.getLabel("missing"), undefined);
  assert.deepEqual(view.buildContextEntries(), []);

  for (const mutate of [
    () => view.appendEntry("mark", { v: 1 }),
    () => view.appendCustomMessage("note", "hello"),
    () => view.setSessionName("renamed"),
    () => view.setLabel("entry", "label"),
  ]) {
    assert.throws(mutate, deniedBySession);
  }
  assert.equal(persisted.length, 0, "read-only view persisted a write");
  assert.equal(manager.getSessionName(), undefined);
  assert.deepEqual(manager.getEntries(), []);
});

test("the read-only view hides non-read internals", () => {
  const { manager } = makeSession();
  const view = readOnlySessionManager(manager) as any;
  assert.equal(view.session, undefined);
  assert.equal(view.entries, undefined);
  assert.equal(view.leafId, undefined);
  assert.throws(() => {
    view.appendEntry = () => "patched";
  }, TypeError);
});

test("reflection cannot reach the live manager through the read-only view", () => {
  const { manager } = makeSession();
  const view = readOnlySessionManager(manager) as any;
  const hidden = [
    "session",
    "entries",
    "leafId",
    "labels",
    "sessionName",
    "id",
    "cwd",
    "sessionFile",
  ];

  for (const key of hidden) {
    assert.equal(view[key], undefined, `${key} is readable`);
    assert.equal(key in view, false, `${key} is visible to 'in'`);
    assert.equal(
      Object.getOwnPropertyDescriptor(view, key),
      undefined,
      `${key} has a descriptor`,
    );
    assert.equal(
      Object.keys(view).includes(key),
      false,
      `${key} is enumerable`,
    );
    assert.equal(
      Object.getOwnPropertyNames(view).includes(key),
      false,
      `${key} is an own property name`,
    );
    assert.equal(Reflect.get(view, key), undefined, `${key} leaks via Reflect`);
  }
  assert.equal(Object.getPrototypeOf(view), null);

  assert.equal(view.getId(), "s-c9");
  assert.deepEqual(view.getEntries(), []);
  assert.throws(() => view.appendEntry("mark", {}), deniedBySession);
  assert.throws(() => view.setSessionName("renamed"), deniedBySession);
});

test("session.write keeps the live manager", () => {
  const { manager, persisted } = makeSession();
  const api = makeApi({ session: { read: true, write: true } }, manager);
  const live = api.getSessionManager();

  const id = live.appendEntry("mark", { v: 1 });
  live.setSessionName("renamed");
  live.setLabel(id, "label");
  const messageId = live.appendCustomMessage("note", "hello");

  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].type, EXTENSION_ENTRY_EVENT);
  assert.equal(live.getSessionName(), "renamed");
  assert.equal(live.getLabel(id), "label");
  assert.equal(typeof messageId, "string");
});

// Regression (C-09): handlers receive the same ctx object the API was built
// with, so without session.write that ctx must carry the read-only facade —
// including copies, since mutating a returned entry's data is a write.
test("handler ctx carries the read-only facade without session.write", () => {
  const { manager, persisted } = makeSession();
  manager.appendEntry("mark", { v: 1 });
  const ctx = {
    workspace: "/tmp",
    trusted: true,
    hasUI: false,
    ui: {} as any,
    log: () => {},
    sessionManager: manager,
  };
  createExtensionAPI(
    "ctx-probe",
    ctx as any,
    createExtensionRegistries(),
    "s-c9",
    {
      scopes: { session: { read: true } },
    },
  );
  assert.throws(() => ctx.sessionManager.appendEntry("x", {}), deniedBySession);
  const entries = ctx.sessionManager.getEntries();
  entries[0].data.v = 999;
  assert.equal(manager.getEntries()[0].data.v, 1, "facade leaked live entry");
  assert.equal(persisted.length, 1);
});

test("legacy-unscoped extensions keep the live manager", () => {
  const { manager, persisted } = makeSession();
  const api = makeApi(undefined, manager);
  const live = api.getSessionManager();
  live.appendEntry("mark", { v: 1 });
  live.setSessionName("legacy");
  assert.equal(persisted.length, 1);
  assert.equal(live.getSessionName(), "legacy");
});
