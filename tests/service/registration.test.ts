// Spec: registration file validation, atomic writes, identity comparisons,
// owner-guarded removal, replacement watcher, and clientBaseUrl formatting.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clientBaseUrl,
  createRegistrationWatcher,
  readRegistration,
  removeRegistrationIfOwned,
  sameRegistration,
  writeRegistration,
} from "../../dist/service/registration.js";
import type { ServiceRegistration } from "../../dist/service/protocol.js";

let rootDir = "";

function makeReg(
  overrides: Partial<ServiceRegistration> = {},
): ServiceRegistration {
  return {
    id: "svc-1",
    version: "1.1.7",
    protocol: 1,
    url: "http://127.0.0.1:7317",
    pid: 12345,
    password: "secret-token-value",
    startedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

before(() => {
  rootDir = mkdtempSync(join(tmpdir(), "atom-service-reg-"));
});

after(() => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

describe("service registration persistence and validation", () => {
  test("writes atomically with 0600 permissions and validates on read", () => {
    const file = join(rootDir, "state", "service.json");
    const reg = makeReg();

    writeRegistration(reg, file);
    assert.deepEqual(readRegistration(file), reg);
    if (process.platform !== "win32") {
      assert.equal(statSync(file).mode & 0o777, 0o600);
    }

    // pid === 0 is a valid non-negative integer.
    const zeroPid = makeReg({ pid: 0 });
    writeRegistration(zeroPid, file);
    assert.deepEqual(readRegistration(file), zeroPid);
  });

  test("readRegistration returns undefined for missing, corrupt, or invalid records", () => {
    assert.equal(readRegistration(join(rootDir, "missing.json")), undefined);

    const file = join(rootDir, "invalid.json");
    const invalidPayloads: unknown[] = [
      null,
      [],
      "string",
      {},
      { ...makeReg(), id: "" },
      { ...makeReg(), version: "" },
      { ...makeReg(), protocol: 1.5 },
      { ...makeReg(), protocol: "1" },
      { ...makeReg(), url: "not-a-url" },
      { ...makeReg(), pid: -1 },
      { ...makeReg(), pid: 4.2 },
      { ...makeReg(), password: "" },
      { ...makeReg(), startedAt: "" },
    ];

    writeFileSync(file, "{corrupt json", "utf8");
    assert.equal(readRegistration(file), undefined);

    for (const payload of invalidPayloads) {
      writeFileSync(file, JSON.stringify(payload), "utf8");
      assert.equal(readRegistration(file), undefined);
    }
  });

  test("sameRegistration compares identity fields and ignores startedAt", () => {
    const a = makeReg();
    const b = makeReg({ startedAt: "2027-02-02T12:00:00.000Z" });
    assert.equal(sameRegistration(a, b), true);
    assert.equal(sameRegistration(a, undefined), false);
    assert.equal(sameRegistration(undefined, b), false);

    assert.equal(sameRegistration(a, makeReg({ id: "svc-2" })), false);
    assert.equal(sameRegistration(a, makeReg({ version: "2.0.0" })), false);
    assert.equal(sameRegistration(a, makeReg({ protocol: 2 })), false);
    assert.equal(
      sameRegistration(a, makeReg({ url: "http://127.0.0.1:7318" })),
      false,
    );
    assert.equal(sameRegistration(a, makeReg({ pid: 999 })), false);
    assert.equal(sameRegistration(a, makeReg({ password: "other" })), false);
  });

  test("removeRegistrationIfOwned unlinks only when current file still matches expected", () => {
    const file = join(rootDir, "owned.json");
    const first = makeReg({ id: "svc-a" });
    const second = makeReg({ id: "svc-b" });

    writeRegistration(first, file);
    assert.equal(removeRegistrationIfOwned(second, file), false);
    assert.equal(existsSync(file), true);

    assert.equal(removeRegistrationIfOwned(first, file), true);
    assert.equal(existsSync(file), false);

    // Repeating after removal safely returns false.
    assert.equal(removeRegistrationIfOwned(first, file), false);
  });

  test("createRegistrationWatcher fires once on replacement or deletion and honors stop()", async () => {
    const dir = join(rootDir, "watch");
    mkdirSync(dir, { recursive: true });

    // Replacement fires once (keep a ref'd deadline timer since watcher's own timer is unref'd).
    const replaceFile = join(dir, "replace.json");
    const reg1 = makeReg({ id: "watch-1" });
    writeRegistration(reg1, replaceFile);

    let fired = 0;
    await new Promise<void>((resolve, reject) => {
      const guard = setTimeout(() => {
        watcher.stop();
        reject(new Error("watcher did not fire on replacement"));
      }, 2000);
      const watcher = createRegistrationWatcher(
        reg1,
        () => {
          fired += 1;
          clearTimeout(guard);
          resolve();
        },
        { file: replaceFile, intervalMs: 15 },
      );
      setTimeout(() => {
        writeRegistration(makeReg({ id: "watch-2" }), replaceFile);
      }, 25);
    });

    await new Promise((r) => setTimeout(r, 45));
    assert.equal(fired, 1);

    // Deletion fires once.
    const deleteFile = join(dir, "delete.json");
    writeRegistration(reg1, deleteFile);
    let deleteFired = 0;
    await new Promise<void>((resolve, reject) => {
      const guard = setTimeout(() => {
        watcher.stop();
        reject(new Error("watcher did not fire on deletion"));
      }, 2000);
      const watcher = createRegistrationWatcher(
        reg1,
        () => {
          deleteFired += 1;
          clearTimeout(guard);
          resolve();
        },
        { file: deleteFile, intervalMs: 15 },
      );
      setTimeout(() => unlinkSync(deleteFile), 25);
    });
    assert.equal(deleteFired, 1);

    // Stopped watcher never fires after replacement.
    const stopFile = join(dir, "stopped.json");
    writeRegistration(reg1, stopFile);
    let stoppedFired = 0;
    const watcher = createRegistrationWatcher(
      reg1,
      () => {
        stoppedFired += 1;
      },
      { file: stopFile, intervalMs: 15 },
    );
    watcher.stop();
    writeRegistration(makeReg({ id: "watch-3" }), stopFile);
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(stoppedFired, 0);
  });

  test("clientBaseUrl maps wildcard addresses and brackets raw IPv6 literals", () => {
    assert.equal(clientBaseUrl("0.0.0.0", 7317), "http://127.0.0.1:7317");
    assert.equal(clientBaseUrl("::", 7317), "http://[::1]:7317");
    assert.equal(clientBaseUrl("[::]", 7317), "http://[::1]:7317");
    assert.equal(clientBaseUrl("::1", 7317), "http://[::1]:7317");
    assert.equal(clientBaseUrl("[::1]", 7317), "http://[::1]:7317");
    assert.equal(clientBaseUrl("fe80::1", 8080), "http://[fe80::1]:8080");
    assert.equal(clientBaseUrl("127.0.0.1", 7317), "http://127.0.0.1:7317");
    assert.equal(clientBaseUrl("localhost", 9000), "http://localhost:9000");
  });
});
