// Reason: spec Client pipeline/Worker contract. The handler is exercised through
// its HTTP seam against the real migration SQL, so client and server agree on one
// schema without a Cloudflare account.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import handler from "../src/index.ts";
import { countRows, createHarness, storedText } from "./fake-d1.ts";

const validBatch = JSON.parse(
  // One canonical fixture shared with the client builder tests (spec seam 5):
  // the Worker suite must accept exactly what the client emits.
  readFileSync(
    new URL(
      "../../../tests/telemetry/fixtures/valid-batch.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { schema: number; events: Record<string, unknown>[] };

function postEvents(body: unknown, headers?: Record<string, string>): Request {
  return new Request("http://worker.test/v1/events", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("valid batch returns 204 and persists only hashed rows", async () => {
  const { db, env } = createHarness();
  const res = await handler.fetch(postEvents(validBatch), env);
  assert.equal(res.status, 204);
  assert.equal(await res.text(), "");

  assert.equal(countRows(db, "installs"), 1);
  assert.equal(countRows(db, "daily_active"), 1);
  assert.equal(countRows(db, "events"), validBatch.events.length);

  const stored = storedText(db);
  assert.equal(stored.includes("11111111-1111-4111-8111-111111111111"), false);
  assert.equal(stored.includes("22222222-2222-4222-8222-222222222222"), false);

  const expectedInstallHash = createHmac("sha256", "test-hash-key")
    .update("11111111-1111-4111-8111-111111111111")
    .digest("hex");
  assert.equal(stored.includes(expectedInstallHash), true);
});

function cloneValidBatch(): typeof validBatch {
  return JSON.parse(JSON.stringify(validBatch)) as typeof validBatch;
}

type Mutator = (batch: {
  schema: number;
  events: Record<string, unknown>[];
}) => void;

const rejectCases: { name: string; mutate: Mutator }[] = [
  {
    name: "unknown event name",
    mutate: (b) => ((b.events[0] as { name: string }).name = "session_dump"),
  },
  {
    name: "unknown envelope field",
    mutate: (b) => ((b.events[0] as { path?: string }).path = "/home/x/secret"),
  },
  {
    name: "unknown app field",
    mutate: (b) =>
      ((b.events[0]!.app as Record<string, unknown>).hostname = "my-host"),
  },
  {
    name: "unknown prop field",
    mutate: (b) =>
      ((b.events[4]!.props as Record<string, unknown>).path = "/etc/passwd"),
  },
  {
    name: "unknown platform enum",
    mutate: (b) =>
      ((b.events[0]!.app as Record<string, unknown>).platform = "plan9"),
  },
  {
    name: "unknown duration bucket",
    mutate: (b) =>
      ((b.events[3]!.props as Record<string, unknown>).durationBucket = "42s"),
  },
  {
    name: "session bucket on a turn event",
    mutate: (b) =>
      ((b.events[3]!.props as Record<string, unknown>).durationBucket =
        "5-30m"),
  },
  {
    name: "path-like tool value",
    mutate: (b) =>
      ((b.events[4]!.props as Record<string, unknown>).tool = "/etc/passwd"),
  },
  {
    name: "unlisted tool name",
    mutate: (b) =>
      ((b.events[4]!.props as Record<string, unknown>).tool = "my_custom_tool"),
  },
  {
    name: "unlisted command name",
    mutate: (b) =>
      ((b.events[5]!.props as Record<string, unknown>).command = "rm -rf ~/"),
  },
  {
    name: "non-semver version",
    mutate: (b) =>
      ((b.events[0]!.app as Record<string, unknown>).version = "1.0"),
  },
  {
    name: "malformed install id",
    mutate: (b) => ((b.events[0] as { installId: string }).installId = "abc"),
  },
  {
    name: "malformed session id",
    mutate: (b) =>
      ((b.events[0] as { sessionId: string }).sessionId = "/tmp/x"),
  },
  {
    name: "non-ISO timestamp",
    mutate: (b) => ((b.events[0] as { ts: string }).ts = "yesterday"),
  },
  {
    name: "fractional nodeMajor",
    mutate: (b) =>
      ((b.events[0]!.app as Record<string, unknown>).nodeMajor = 22.5),
  },
  {
    name: "tool_run without tool",
    mutate: (b) => delete (b.events[4]!.props as Record<string, unknown>).tool,
  },
  {
    name: "turn_end without outcome",
    mutate: (b) =>
      delete (b.events[3]!.props as Record<string, unknown>).outcome,
  },
  {
    name: "error without source",
    mutate: (b) =>
      delete (b.events[6]!.props as Record<string, unknown>).source,
  },
  {
    name: "errorClass on a completed turn",
    mutate: (b) =>
      ((b.events[3]!.props as Record<string, unknown>).errorClass = "network"),
  },
  {
    name: "props on heartbeat",
    mutate: (b) =>
      ((b.events[1]!.props as Record<string, unknown>).resumed = true),
  },
];

for (const { name, mutate } of rejectCases) {
  test(`rejects batch: ${name}`, async () => {
    const { db, env } = createHarness();
    const batch = cloneValidBatch();
    mutate(batch);
    const res = await handler.fetch(postEvents(batch), env);
    assert.equal(res.status, 400);
    assert.equal(await res.text(), '{"error":"invalid"}');
    assert.equal(countRows(db, "installs"), 0);
    assert.equal(countRows(db, "events"), 0);
  });
}

test("rejects unsupported schema", async () => {
  const { env } = createHarness();
  const batch = cloneValidBatch();
  batch.schema = 2;
  const res = await handler.fetch(postEvents(batch), env);
  assert.equal(res.status, 400);
  assert.equal(await res.text(), '{"error":"invalid"}');
});

test("rejects batch over 50 events", async () => {
  const { db, env } = createHarness();
  const batch = cloneValidBatch();
  batch.events = Array.from({ length: 51 }, () => batch.events[1]!);
  const res = await handler.fetch(postEvents(batch), env);
  assert.equal(res.status, 400);
  assert.equal(countRows(db, "daily_active"), 0);
});

test("rejects empty batch", async () => {
  const { env } = createHarness();
  const res = await handler.fetch(postEvents({ schema: 1, events: [] }), env);
  assert.equal(res.status, 400);
});

test("rejects malformed JSON", async () => {
  const { env } = createHarness();
  const res = await handler.fetch(postEvents("{not json"), env);
  assert.equal(res.status, 400);
  assert.equal(await res.text(), '{"error":"invalid"}');
});

test("rejects oversize body with 413", async () => {
  const { env } = createHarness();
  const res = await handler.fetch(postEvents("x".repeat(33 * 1024)), env);
  assert.equal(res.status, 413);
  assert.equal(await res.text(), '{"error":"too_large"}');
});

test("accepts other for unlisted tool and command names", async () => {
  const { db, env } = createHarness();
  const batch = cloneValidBatch();
  (batch.events[4]!.props as Record<string, unknown>).tool = "other";
  (batch.events[5]!.props as Record<string, unknown>).command = "other";
  const res = await handler.fetch(postEvents(batch), env);
  assert.equal(res.status, 204);
  assert.equal(countRows(db, "events"), batch.events.length);
});

test("accepts legacy todo tool events from older clients", async () => {
  const { db, env } = createHarness();
  const batch = cloneValidBatch();
  (batch.events[4]!.props as Record<string, unknown>).tool = "todo";
  const res = await handler.fetch(postEvents(batch), env);
  assert.equal(res.status, 204);
  assert.equal(countRows(db, "events"), batch.events.length);
});

function postDelete(body: unknown): Request {
  return new Request("http://worker.test/v1/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const INSTALL_ID = "11111111-1111-4111-8111-111111111111";

test("delete erases a known install from all tables", async () => {
  const { db, env } = createHarness();
  assert.equal(
    (await handler.fetch(postEvents(cloneValidBatch()), env)).status,
    204,
  );
  const res = await handler.fetch(
    postDelete({ schema: 1, installId: INSTALL_ID }),
    env,
  );
  assert.equal(res.status, 204);
  assert.equal(await res.text(), "");
  assert.equal(countRows(db, "installs"), 0);
  assert.equal(countRows(db, "daily_active"), 0);
  assert.equal(countRows(db, "events"), 0);
});

test("delete returns 204 for an unknown install", async () => {
  const { db, env } = createHarness();
  assert.equal(
    (await handler.fetch(postEvents(cloneValidBatch()), env)).status,
    204,
  );
  const res = await handler.fetch(
    postDelete({
      schema: 1,
      installId: "99999999-9999-4999-8999-999999999999",
    }),
    env,
  );
  assert.equal(res.status, 204);
  assert.equal(countRows(db, "installs"), 1);
  assert.equal(countRows(db, "events"), 8);
});

test("delete rejects unsupported schema and bad install id", async () => {
  const { env } = createHarness();
  for (const body of [
    { schema: 2, installId: INSTALL_ID },
    { schema: 1, installId: "not-a-uuid" },
    { schema: 1 },
    { installId: INSTALL_ID },
    { schema: 1, installId: INSTALL_ID, extra: true },
  ]) {
    const res = await handler.fetch(postDelete(body), env);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(await res.text(), '{"error":"invalid"}');
  }
  const malformed = await handler.fetch(postDelete("{nope"), env);
  assert.equal(malformed.status, 400);
});

function uuidFor(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

interface AppOverrides {
  version?: string;
  platform?: string;
  arch?: string;
  nodeMajor?: number;
  surface?: string;
}

function makeEvent(
  installId: string,
  name: string,
  props: Record<string, unknown>,
  app: AppOverrides = {},
): Record<string, unknown> {
  return {
    name,
    ts: "2026-12-17T12:00:00.000Z",
    installId,
    sessionId: uuidFor(900000 + Number(installId.slice(-2))),
    app: {
      version: "1.0.6",
      platform: "linux",
      arch: "x64",
      nodeMajor: 22,
      surface: "cli",
      ...app,
    },
    props,
  };
}

async function seedInstall(
  env: Parameters<typeof handler.fetch>[1],
  n: number,
  app: AppOverrides = {},
  extraEvents: Record<string, unknown>[] = [],
): Promise<void> {
  const installId = uuidFor(n);
  const res = await handler.fetch(
    postEvents({
      schema: 1,
      events: [
        makeEvent(installId, "install", {}, app),
        makeEvent(installId, "heartbeat", {}, app),
        makeEvent(installId, "turn_end", { outcome: "completed" }, app),
        makeEvent(installId, "tool_run", { tool: "read", outcome: "ok" }, app),
        ...extraEvents.map((event) => ({ ...event, installId })),
      ],
    }),
    env,
  );
  assert.equal(res.status, 204);
}

function getStats(token: string | null, query = ""): Request {
  return new Request(`http://worker.test/v1/stats${query}`, {
    method: "GET",
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  });
}

test("stats requires the bearer token", async () => {
  const { env } = createHarness();
  for (const token of [null, "wrong-token"]) {
    const res = await handler.fetch(getStats(token), env);
    assert.equal(res.status, 401);
    assert.equal(await res.text(), '{"error":"unauthorized"}');
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  const ok = await handler.fetch(getStats("test-stats-token"), env);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  const body = (await ok.json()) as Record<string, unknown>;
  assert.equal(body.days, 7);
  assert.equal(body.installsTotal, 0);
  assert.deepEqual(body.activeInstalls, { "1d": 0, "7d": 0, "30d": 0 });
});

test("stats rejects unsupported days values", async () => {
  const { env } = createHarness();
  for (const days of ["0", "5", "91", "abc", "07", "-7"]) {
    const res = await handler.fetch(
      getStats("test-stats-token", `?days=${days}`),
      env,
    );
    assert.equal(res.status, 400, days);
  }
  for (const days of ["1", "7", "30", "90"]) {
    const res = await handler.fetch(
      getStats("test-stats-token", `?days=${days}`),
      env,
    );
    assert.equal(res.status, 200, days);
    assert.equal(((await res.json()) as { days: number }).days, Number(days));
  }
});

test("stats aggregates installs and suppresses sub-5 cells", async () => {
  const { env } = createHarness();
  for (let n = 1; n <= 6; n++) await seedInstall(env, n);
  for (let n = 7; n <= 8; n++) {
    await seedInstall(env, n, { version: "2.0.0", platform: "darwin" }, [
      makeEvent(uuidFor(n), "error", {
        errorClass: "network",
        source: "provider",
      }),
      makeEvent(uuidFor(n), "tool_run", { tool: "bash", outcome: "ok" }),
    ]);
  }
  const res = await handler.fetch(getStats("test-stats-token"), env);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    days: number;
    activeInstalls: Record<string, number>;
    installsTotal: number;
    versions: Record<string, unknown>;
    platforms: Record<string, unknown>;
    archs: Record<string, unknown>;
    nodeMajors: Record<string, unknown>;
    eventCounts: Record<string, unknown>;
    turnOutcomes: Record<string, unknown>;
    topTools: Record<string, unknown>;
    topCommands: Record<string, unknown>;
    errorClasses: Record<string, unknown>;
  };
  assert.deepEqual(body.activeInstalls, { "1d": 8, "7d": 8, "30d": 8 });
  assert.equal(body.installsTotal, 8);
  assert.equal(body.versions["1.0.6"], 6);
  assert.equal(body.versions["2.0.0"], "<5");
  assert.equal(body.platforms.linux, 6);
  assert.equal(body.platforms.darwin, "<5");
  assert.equal(body.archs.x64, 8);
  assert.equal(body.nodeMajors["22"], 8);
  assert.equal(body.eventCounts.turn_end, 8);
  assert.equal(body.eventCounts.error, "<5");
  assert.equal(body.turnOutcomes.completed, 8);
  assert.equal(body.topTools.read, 8);
  assert.equal(body.topTools.bash, "<5");
  assert.deepEqual(body.topCommands, {});
  assert.equal(body.errorClasses.network, "<5");
});

function daysAgo(n: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - n);
  return date.toISOString().slice(0, 10);
}

test("stats days window excludes older rows", async () => {
  const { db, env } = createHarness();
  for (let n = 1; n <= 6; n++) await seedInstall(env, n);
  const insertInstall = db.prepare(
    "INSERT INTO installs (install_hash, first_seen_day, last_seen_day, app_version, platform, arch, node_major) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insertEvent = db.prepare(
    "INSERT INTO events (day, install_hash, session_hash, name, ts, app_version, platform, arch, node_major, surface, outcome, tool, command, error_class, source, duration_bucket, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (let i = 1; i <= 6; i++) {
    insertInstall.run(
      `old-${i}`,
      daysAgo(10),
      daysAgo(10),
      "0.9.0",
      "linux",
      "x64",
      20,
    );
    insertEvent.run(
      daysAgo(10),
      `old-${i}`,
      `oldsess-${i}`,
      "tool_run",
      "2026-12-01T00:00:00.000Z",
      "0.9.0",
      "linux",
      "x64",
      20,
      "cli",
      "ok",
      "bash",
      null,
      null,
      null,
      null,
      "direct",
    );
  }
  const day1 = (await (
    await handler.fetch(getStats("test-stats-token", "?days=1"), env)
  ).json()) as {
    installsTotal: number;
    versions: Record<string, unknown>;
    topTools: Record<string, unknown>;
  };
  assert.equal(day1.installsTotal, 12);
  assert.deepEqual(day1.versions, { "1.0.6": 6 });
  assert.deepEqual(day1.topTools, { read: 6 });

  const day30 = (await (
    await handler.fetch(getStats("test-stats-token", "?days=30"), env)
  ).json()) as {
    versions: Record<string, unknown>;
    topTools: Record<string, unknown>;
  };
  assert.equal(day30.versions["0.9.0"], 6);
  assert.equal(day30.topTools.bash, 6);
});

function insertInstallRow(
  db: ReturnType<typeof createHarness>["db"],
  hash: string,
  lastSeenDay: string,
): void {
  db.prepare(
    "INSERT INTO installs (install_hash, first_seen_day, last_seen_day, app_version, platform, arch, node_major) VALUES (?, ?, ?, '1.0.6', 'linux', 'x64', 22)",
  ).run(hash, lastSeenDay, lastSeenDay);
}

function insertEventRow(
  db: ReturnType<typeof createHarness>["db"],
  hash: string,
  day: string,
): void {
  db.prepare(
    "INSERT INTO events (day, install_hash, session_hash, name, ts, app_version, platform, arch, node_major, surface) VALUES (?, ?, 'sess', 'heartbeat', '2026-01-01T00:00:00.000Z', '1.0.6', 'linux', 'x64', 22, 'cli')",
  ).run(day, hash);
}

function monthsAgoDay(months: number): string {
  const date = new Date();
  date.setUTCMonth(date.getUTCMonth() - months);
  return date.toISOString().slice(0, 10);
}

test("cron prunes only rows past each retention window", async () => {
  const { db, env } = createHarness();
  const today = daysAgo(0);
  for (const [hash, day] of [
    ["ev-fresh", today],
    ["ev-90", daysAgo(90)],
    ["ev-91", daysAgo(91)],
  ] as const) {
    insertEventRow(db, hash, day);
  }
  for (const [hash, day] of [
    ["da-fresh", today],
    ["da-400", daysAgo(400)],
    ["da-401", daysAgo(401)],
  ] as const) {
    db.prepare(
      "INSERT INTO daily_active (day, install_hash) VALUES (?, ?)",
    ).run(day, hash);
  }
  insertInstallRow(db, "in-fresh", today);
  insertInstallRow(db, "in-25mo", monthsAgoDay(25));

  await handler.scheduled({}, env, {});

  const remaining = (table: string, column: string): string[] =>
    (
      db.prepare(`SELECT ${column} AS v FROM ${table} ORDER BY v`).all() as {
        v: string;
      }[]
    ).map((row) => row.v);
  assert.deepEqual(remaining("events", "install_hash"), ["ev-90", "ev-fresh"]);
  assert.deepEqual(remaining("daily_active", "install_hash"), [
    "da-400",
    "da-fresh",
  ]);
  assert.deepEqual(remaining("installs", "install_hash"), ["in-fresh"]);
});

test("cron deletes in chunks beyond one batch", async () => {
  const { db, env } = createHarness();
  const insert = db.prepare(
    "INSERT INTO events (day, install_hash, session_hash, name, ts, app_version, platform, arch, node_major, surface) VALUES (?, 'bulk', 'sess', 'tool_run', '2026-01-01T00:00:00.000Z', '1.0.6', 'linux', 'x64', 22, 'cli')",
  );
  for (let i = 0; i < 1200; i++) insert.run(daysAgo(91));
  insertEventRow(db, "bulk", daysAgo(0));

  await handler.scheduled({}, env, {});

  assert.equal(countRows(db, "events"), 1);
});

test("D1 failure yields generic 503 on events, delete and stats", async () => {
  const { env } = createHarness();
  const throwingEnv = {
    ...env,
    DB: {
      prepare(): never {
        throw new Error("d1 exploded with secret detail");
      },
    },
  };
  const responses = [
    await handler.fetch(postEvents(cloneValidBatch()), throwingEnv),
    await handler.fetch(
      postDelete({ schema: 1, installId: INSTALL_ID }),
      throwingEnv,
    ),
    await handler.fetch(getStats("test-stats-token"), throwingEnv),
  ];
  for (const res of responses) {
    assert.equal(res.status, 503);
    const text = await res.text();
    assert.equal(text, '{"error":"unavailable"}');
    assert.equal(text.includes("secret detail"), false);
    assert.equal(text.includes(INSTALL_ID), false);
  }
});

test("unknown routes and methods return generic 404", async () => {
  const { env } = createHarness();
  for (const request of [
    new Request("http://worker.test/nope"),
    new Request("http://worker.test/v1/events"),
    new Request("http://worker.test/v1/stats", { method: "POST" }),
    new Request("http://worker.test/v1/delete"),
  ]) {
    const res = await handler.fetch(request, env);
    assert.equal(res.status, 404);
    assert.equal(await res.text(), '{"error":"not_found"}');
  }
});

test("duplicate heartbeat same day stays idempotent", async () => {
  const { db, env } = createHarness();
  const batch = cloneValidBatch();
  assert.equal((await handler.fetch(postEvents(batch), env)).status, 204);
  assert.equal((await handler.fetch(postEvents(batch), env)).status, 204);
  assert.equal(countRows(db, "installs"), 1);
  assert.equal(countRows(db, "daily_active"), 1);
});
