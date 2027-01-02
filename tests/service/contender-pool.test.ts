// Spec: contender pool recruitment caps, exponential backoff on clean exit 0,
// first-failure retention, eviction, and real detached contender spawning.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createContenderPool,
  spawnServiceContender,
  type ContenderExit,
  type ServiceContender,
} from "../../dist/service/contenders.js";
import { STDERR_LIMIT_BYTES } from "../../dist/service/protocol.js";

const ENV_KEYS = [
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "PI_CODING_AGENT_DIR",
  "ATOM_LITE_TELEMETRY",
] as const;

let rootDir = "";
const savedEnv: Record<string, string | undefined> = {};

function makeFakeContender(
  pid: number,
  stderrText = "",
): ServiceContender & { setExit(exit: ContenderExit): void } {
  let exitState: ContenderExit | undefined;
  return {
    pid,
    get exit() {
      return exitState;
    },
    get exited() {
      return exitState !== undefined;
    },
    setExit(exit: ContenderExit) {
      exitState = exit;
    },
    stderr() {
      return stderrText;
    },
  };
}

before(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  rootDir = mkdtempSync(join(tmpdir(), "atom-service-contenders-"));
  const home = join(rootDir, "home");
  const config = join(rootDir, "config");
  const state = join(rootDir, "state");
  const agent = join(rootDir, "agent");
  for (const dir of [home, config, state, agent]) {
    mkdirSync(dir, { recursive: true });
  }
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = config;
  process.env.XDG_STATE_HOME = state;
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.ATOM_LITE_TELEMETRY = "0";
});

after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

describe("createContenderPool", () => {
  test("recruits immediately when unregistered, waits spawnDelayMs when registered, and caps at 2", () => {
    const pool = createContenderPool({
      spawnDelayMs: 500,
      maxSpawnDelayMs: 2000,
    });

    assert.equal(pool.liveCount(), 0);
    assert.equal(pool.shouldRecruit(false, 1000), true);

    const c1 = makeFakeContender(101);
    pool.add(c1);
    assert.equal(pool.liveCount(), 1);
    assert.equal(pool.shouldRecruit(false, 1499), false);
    assert.equal(pool.shouldRecruit(false, 1500), true);

    const c2 = makeFakeContender(102);
    pool.add(c2);
    assert.equal(pool.liveCount(), 2);
    // Max 2 live contenders.
    assert.equal(pool.shouldRecruit(false, 99999), false);

    // Separate pool starting while registered waits spawnDelayMs first.
    const regPool = createContenderPool({
      spawnDelayMs: 500,
      maxSpawnDelayMs: 2000,
    });
    assert.equal(regPool.shouldRecruit(true, 1000), false);
    assert.equal(regPool.shouldRecruit(true, 1499), false);
    assert.equal(regPool.shouldRecruit(true, 1500), true);
  });

  test("doubles spawn delay up to maxSpawnDelayMs on clean exit 0 and resets via resetDelay", () => {
    const pool = createContenderPool({
      spawnDelayMs: 500,
      maxSpawnDelayMs: 1500,
    });

    assert.equal(pool.shouldRecruit(false, 1000), true);
    const c1 = makeFakeContender(201);
    pool.add(c1);

    c1.setExit({ code: 0, signal: null });
    pool.reap();
    assert.equal(pool.liveCount(), 0);
    assert.equal(pool.failureError(), undefined);
    // Backed off to 1000 ms.
    assert.equal(pool.shouldRecruit(false, 1999), false);
    assert.equal(pool.shouldRecruit(false, 2000), true);

    const c2 = makeFakeContender(202);
    pool.add(c2);
    c2.setExit({ code: 0, signal: null });
    pool.reap();
    // Capped at maxSpawnDelayMs = 1500 ms.
    assert.equal(pool.shouldRecruit(false, 3499), false);
    assert.equal(pool.shouldRecruit(false, 3500), true);

    pool.resetDelay();
    assert.equal(pool.shouldRecruit(false, 2500), true);
  });

  test("remembers first non-zero exit or signal termination and formats stderr cleanly", () => {
    const pool = createContenderPool({
      spawnDelayMs: 100,
      maxSpawnDelayMs: 400,
    });

    const c1 = makeFakeContender(301, "port conflict\n");
    const c2 = makeFakeContender(302, "second error");
    pool.add(c1, 0);
    pool.add(c2, 100);

    c1.setExit({ code: 1, signal: null });
    c2.setExit({ code: 2, signal: null });
    pool.reap();

    assert.equal(pool.liveCount(), 0);
    assert.equal(
      pool.failureError()?.message,
      "Server process exited with code 1\nport conflict",
    );

    // Empty stderr omits trailing newline.
    const emptyStderrPool = createContenderPool({
      spawnDelayMs: 100,
      maxSpawnDelayMs: 400,
    });
    const c3 = makeFakeContender(303, "   ");
    emptyStderrPool.add(c3, 0);
    c3.setExit({ code: 42, signal: null });
    emptyStderrPool.reap();
    assert.equal(
      emptyStderrPool.failureError()?.message,
      "Server process exited with code 42",
    );

    // Signal termination formatting with and without stderr.
    const sigPool = createContenderPool({
      spawnDelayMs: 100,
      maxSpawnDelayMs: 400,
    });
    const c4 = makeFakeContender(304, "");
    sigPool.add(c4, 0);
    c4.setExit({ code: null, signal: "SIGABRT" });
    sigPool.reap();
    assert.equal(
      sigPool.failureError()?.message,
      "Server process terminated by SIGABRT",
    );

    const sigWithStderrPool = createContenderPool({
      spawnDelayMs: 100,
      maxSpawnDelayMs: 400,
    });
    const c5 = makeFakeContender(305, "fatal crash");
    sigWithStderrPool.add(c5, 0);
    c5.setExit({ code: null, signal: "SIGSEGV" });
    sigWithStderrPool.reap();
    assert.equal(
      sigWithStderrPool.failureError()?.message,
      "Server process terminated by SIGSEGV\nfatal crash",
    );
  });

  test("evict removes a tracked contender before reaping and recruitNow bypasses delay", () => {
    const pool = createContenderPool({
      spawnDelayMs: 5000,
      maxSpawnDelayMs: 30000,
    });

    const c1 = makeFakeContender(401, "killed intentionally");
    pool.add(c1, 1000);
    assert.equal(pool.shouldRecruit(true, 1010), false);

    pool.evict(401);
    c1.setExit({ code: null, signal: "SIGKILL" });
    pool.reap();
    assert.equal(pool.liveCount(), 0);
    assert.equal(pool.failureError(), undefined);

    pool.recruitNow();
    assert.equal(pool.shouldRecruit(true, 1010), true);
  });
});

describe("spawnServiceContender", () => {
  test("captures exit code and bounded stderr tail from the service log", async () => {
    const logPath = join(rootDir, "spawn-test", "service.log");
    const contender = spawnServiceContender(
      process.execPath,
      [
        "-e",
        `process.stderr.write("x".repeat(${STDERR_LIMIT_BYTES + 256}) + "\\nFINAL_LINE\\n"); process.exit(7);`,
      ],
      undefined,
      { logPath },
    );

    assert.ok(typeof contender.pid === "number" && contender.pid > 0);
    const deadline = Date.now() + 5000;
    while (!contender.exited && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.deepEqual(contender.exit, { code: 7, signal: null });
    const tail = contender.stderr();
    assert.ok(tail.endsWith("FINAL_LINE"));
    assert.ok(Buffer.byteLength(tail, "utf8") <= STDERR_LIMIT_BYTES);
  });
});
