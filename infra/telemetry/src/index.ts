import {
  ARCHES,
  COMMANDS,
  COMMAND_VIAS,
  COUNT_BUCKETS,
  DURATION_BUCKETS,
  END_REASONS,
  ERROR_CLASSES,
  ERROR_SOURCES,
  EVENT_NAMES,
  ISO_TS_RE,
  LEGACY_TOOLS,
  PLATFORMS,
  PROPS_BY_EVENT,
  SEMVER_RE,
  SESSION_DURATION_BUCKETS,
  SUPPORTED_SCHEMAS,
  SURFACES,
  TOOLS,
  TOOL_OUTCOMES,
  TOOL_VIAS,
  TURN_OUTCOMES,
  UUID_RE,
} from "./schema.ts";

export interface D1StatementLike {
  bind(...params: unknown[]): D1StatementLike;
  run(): Promise<{ meta: { changes: number } }>;
  all(): Promise<{ results: unknown[] }>;
  first(): Promise<unknown>;
}

export interface D1Like {
  prepare(query: string): D1StatementLike;
}

export interface Env {
  DB: D1Like;
  TELEMETRY_HASH_KEY: string;
  TELEMETRY_STATS_TOKEN: string;
}

type JsonObj = Record<string, unknown>;

interface RawEvent {
  name: string;
  ts: string;
  installId: string;
  sessionId: string;
  version: string;
  platform: string;
  arch: string;
  nodeMajor: number;
  surface: string;
  outcome: string | null;
  tool: string | null;
  command: string | null;
  errorClass: string | null;
  source: string | null;
  durationBucket: string | null;
  via: string | null;
}

const MAX_BODY_BYTES = 32 * 1024;
const MAX_EVENTS = 50;
const EVENT_SET = new Set<string>(EVENT_NAMES);
const PLATFORM_SET = new Set<string>(PLATFORMS);
const ARCH_SET = new Set<string>(ARCHES);
const SURFACE_SET = new Set<string>(SURFACES);

function isRecord(value: unknown): value is JsonObj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: JsonObj, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed);
  return Object.keys(obj).every((key) => allowedSet.has(key));
}

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function invalid(): Response {
  return jsonError(400, "invalid");
}

function unavailable(): Response {
  return jsonError(503, "unavailable");
}

function utcDay(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function dayShift(day: string, deltaDays: number): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return utcDay(date);
}

function monthShift(day: string, deltaMonths: number): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCMonth(date.getUTCMonth() + deltaMonths);
  return utcDay(date);
}

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function importHashKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function hashId(
  key: CryptoKey,
  raw: string,
  cache: Map<string, string>,
): Promise<string> {
  const cached = cache.get(raw);
  if (cached !== undefined) return cached;
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(raw),
  );
  const hex = toHex(digest);
  cache.set(raw, hex);
  return hex;
}

async function digestsEqual(a: string, b: string): Promise<boolean> {
  const digest = (value: string) =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  const leftBytes = new Uint8Array(left);
  const rightBytes = new Uint8Array(right);
  let diff = leftBytes.length === rightBytes.length ? 0 : 1;
  for (let i = 0; i < leftBytes.length; i++) {
    diff |= leftBytes[i] ^ (rightBytes[i] ?? 0);
  }
  return diff === 0;
}

function stringIn(value: unknown, allowed: readonly string[]): string | null {
  return typeof value === "string" && allowed.includes(value) ? value : null;
}

function validateProps(
  name: string,
  props: JsonObj,
): Omit<
  RawEvent,
  | "name"
  | "ts"
  | "installId"
  | "sessionId"
  | "version"
  | "platform"
  | "arch"
  | "nodeMajor"
  | "surface"
> | null {
  const empty = {
    outcome: null,
    tool: null,
    command: null,
    errorClass: null,
    source: null,
    durationBucket: null,
    via: null,
  };
  switch (name) {
    case "install":
    case "heartbeat":
      return Object.keys(props).length === 0 ? empty : null;
    case "session_start":
      return props.resumed === undefined || typeof props.resumed === "boolean"
        ? empty
        : null;
    case "session_end": {
      if (
        props.durationBucket !== undefined &&
        stringIn(props.durationBucket, SESSION_DURATION_BUCKETS) === null
      ) {
        return null;
      }
      if (
        props.endReason !== undefined &&
        stringIn(props.endReason, END_REASONS) === null
      ) {
        return null;
      }
      return {
        ...empty,
        durationBucket: (props.durationBucket as string | undefined) ?? null,
      };
    }
    case "turn_end": {
      const outcome = stringIn(props.outcome, TURN_OUTCOMES);
      if (outcome === null) return null;
      if (
        props.durationBucket !== undefined &&
        stringIn(props.durationBucket, DURATION_BUCKETS) === null
      ) {
        return null;
      }
      if (
        props.toolCallCountBucket !== undefined &&
        stringIn(props.toolCallCountBucket, COUNT_BUCKETS) === null
      ) {
        return null;
      }
      let errorClass: string | null = null;
      if (props.errorClass !== undefined) {
        if (outcome !== "error") return null;
        errorClass = stringIn(props.errorClass, ERROR_CLASSES);
        if (errorClass === null) return null;
      }
      return {
        ...empty,
        outcome,
        errorClass,
        durationBucket: (props.durationBucket as string | undefined) ?? null,
      };
    }
    case "tool_run": {
      const tool = stringIn(props.tool, [...TOOLS, ...LEGACY_TOOLS]);
      const outcome = stringIn(props.outcome, TOOL_OUTCOMES);
      if (tool === null || outcome === null) return null;
      if (
        props.durationBucket !== undefined &&
        stringIn(props.durationBucket, DURATION_BUCKETS) === null
      ) {
        return null;
      }
      if (props.via !== undefined && stringIn(props.via, TOOL_VIAS) === null) {
        return null;
      }
      return {
        ...empty,
        tool,
        outcome,
        via: (props.via as string | undefined) ?? null,
        durationBucket: (props.durationBucket as string | undefined) ?? null,
      };
    }
    case "command_run": {
      const command = stringIn(props.command, COMMANDS);
      if (command === null) return null;
      if (
        props.via !== undefined &&
        stringIn(props.via, COMMAND_VIAS) === null
      ) {
        return null;
      }
      return {
        ...empty,
        command,
        via: (props.via as string | undefined) ?? null,
      };
    }
    case "error": {
      const errorClass = stringIn(props.errorClass, ERROR_CLASSES);
      const source = stringIn(props.source, ERROR_SOURCES);
      if (errorClass === null || source === null) return null;
      return { ...empty, errorClass, source };
    }
    default:
      return null;
  }
}

function validateEvent(raw: unknown): RawEvent | null {
  if (!isRecord(raw)) return null;
  if (
    !hasOnlyKeys(raw, ["name", "ts", "installId", "sessionId", "app", "props"])
  ) {
    return null;
  }
  const name =
    typeof raw.name === "string" && EVENT_SET.has(raw.name) ? raw.name : null;
  if (name === null) return null;
  if (
    typeof raw.ts !== "string" ||
    !ISO_TS_RE.test(raw.ts) ||
    Number.isNaN(Date.parse(raw.ts))
  ) {
    return null;
  }
  if (typeof raw.installId !== "string" || !UUID_RE.test(raw.installId)) {
    return null;
  }
  if (typeof raw.sessionId !== "string" || !UUID_RE.test(raw.sessionId)) {
    return null;
  }
  if (!isRecord(raw.app)) return null;
  if (
    !hasOnlyKeys(raw.app, [
      "version",
      "platform",
      "arch",
      "nodeMajor",
      "surface",
    ])
  ) {
    return null;
  }
  if (typeof raw.app.version !== "string" || !SEMVER_RE.test(raw.app.version)) {
    return null;
  }
  const platform =
    typeof raw.app.platform === "string" && PLATFORM_SET.has(raw.app.platform)
      ? raw.app.platform
      : null;
  const arch =
    typeof raw.app.arch === "string" && ARCH_SET.has(raw.app.arch)
      ? raw.app.arch
      : null;
  const surface =
    typeof raw.app.surface === "string" && SURFACE_SET.has(raw.app.surface)
      ? raw.app.surface
      : null;
  if (platform === null || arch === null || surface === null) return null;
  if (
    typeof raw.app.nodeMajor !== "number" ||
    !Number.isInteger(raw.app.nodeMajor) ||
    raw.app.nodeMajor < 0
  ) {
    return null;
  }
  const props = raw.props === undefined ? {} : raw.props;
  if (!isRecord(props)) return null;
  if (!hasOnlyKeys(props, PROPS_BY_EVENT[name])) return null;
  const validated = validateProps(name, props);
  if (validated === null) return null;
  return {
    name,
    ts: raw.ts,
    installId: raw.installId,
    sessionId: raw.sessionId,
    version: raw.app.version,
    platform,
    arch,
    nodeMajor: raw.app.nodeMajor,
    surface,
    ...validated,
  };
}

async function readJsonBody(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return { ok: false, response: jsonError(413, "too_large") };
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    return { ok: false, response: jsonError(413, "too_large") };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, response: invalid() };
  }
}

async function handleEvents(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  if (!isRecord(body.value)) return invalid();
  if (!hasOnlyKeys(body.value, ["schema", "events"])) return invalid();
  if (
    typeof body.value.schema !== "number" ||
    !(SUPPORTED_SCHEMAS as readonly number[]).includes(body.value.schema)
  ) {
    return invalid();
  }
  if (!Array.isArray(body.value.events)) return invalid();
  if (body.value.events.length === 0 || body.value.events.length > MAX_EVENTS) {
    return invalid();
  }
  const events: RawEvent[] = [];
  for (const raw of body.value.events) {
    const event = validateEvent(raw);
    if (event === null) return invalid();
    events.push(event);
  }
  if (!env.TELEMETRY_HASH_KEY) return unavailable();
  const day = utcDay();
  try {
    const key = await importHashKey(env.TELEMETRY_HASH_KEY);
    const cache = new Map<string, string>();
    for (const event of events) {
      const installHash = await hashId(key, event.installId, cache);
      const sessionHash = await hashId(key, event.sessionId, cache);
      if (event.name === "install" || event.name === "heartbeat") {
        await env.DB.prepare(
          `INSERT INTO installs (install_hash, first_seen_day, last_seen_day, app_version, platform, arch, node_major)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(install_hash) DO UPDATE SET
             last_seen_day = excluded.last_seen_day,
             app_version = excluded.app_version,
             platform = excluded.platform,
             arch = excluded.arch,
             node_major = excluded.node_major`,
        )
          .bind(
            installHash,
            day,
            day,
            event.version,
            event.platform,
            event.arch,
            event.nodeMajor,
          )
          .run();
        await env.DB.prepare(
          "INSERT OR IGNORE INTO daily_active (day, install_hash) VALUES (?, ?)",
        )
          .bind(day, installHash)
          .run();
      }
      await env.DB.prepare(
        `INSERT INTO events (day, install_hash, session_hash, name, ts, app_version, platform, arch, node_major, surface, outcome, tool, command, error_class, source, duration_bucket, via)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          day,
          installHash,
          sessionHash,
          event.name,
          event.ts,
          event.version,
          event.platform,
          event.arch,
          event.nodeMajor,
          event.surface,
          event.outcome,
          event.tool,
          event.command,
          event.errorClass,
          event.source,
          event.durationBucket,
          event.via,
        )
        .run();
    }
  } catch {
    return unavailable();
  }
  return new Response(null, { status: 204 });
}

async function handleDelete(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  if (!isRecord(body.value)) return invalid();
  if (!hasOnlyKeys(body.value, ["schema", "installId"])) return invalid();
  if (
    typeof body.value.schema !== "number" ||
    !(SUPPORTED_SCHEMAS as readonly number[]).includes(body.value.schema)
  ) {
    return invalid();
  }
  if (
    typeof body.value.installId !== "string" ||
    !UUID_RE.test(body.value.installId)
  ) {
    return invalid();
  }
  if (!env.TELEMETRY_HASH_KEY) return unavailable();
  try {
    const key = await importHashKey(env.TELEMETRY_HASH_KEY);
    const installHash = await hashId(key, body.value.installId, new Map());
    for (const table of ["installs", "daily_active", "events"]) {
      await env.DB.prepare(`DELETE FROM ${table} WHERE install_hash = ?`)
        .bind(installHash)
        .run();
    }
  } catch {
    return unavailable();
  }
  return new Response(null, { status: 204 });
}

interface CountRow {
  k: string;
  n: number;
  di?: number;
}

function statsJson(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

async function groupedCounts(
  env: Env,
  sql: string,
  params: unknown[],
): Promise<Record<string, number | "<5">> {
  const { results } = await env.DB.prepare(sql)
    .bind(...params)
    .all();
  const out: Record<string, number | "<5"> = {};
  for (const row of results as CountRow[]) {
    const installs = row.di ?? row.n;
    out[String(row.k)] = installs < 5 ? "<5" : Number(row.n);
  }
  return out;
}

async function authorizeStats(
  request: Request,
  env: Env,
): Promise<Response | null> {
  if (!env.TELEMETRY_STATS_TOKEN) return unavailable();
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token || !(await digestsEqual(token, env.TELEMETRY_STATS_TOKEN))) {
    return statsJson({ error: "unauthorized" }, 401);
  }
  return null;
}

const STATS_DAYS = ["1", "7", "30", "90"] as const;

function daysWindow(
  request: Request,
  today: string,
): { days: number; windowStart: string } | Response {
  const daysParam = new URL(request.url).searchParams.get("days");
  if (
    daysParam !== null &&
    !(STATS_DAYS as readonly string[]).includes(daysParam)
  ) {
    return statsJson({ error: "invalid" }, 400);
  }
  const days = daysParam === null ? 7 : Number(daysParam);
  return { days, windowStart: dayShift(today, -(days - 1)) };
}

// The four install distributions differ only by column.
const INSTALL_SPLITS = [
  ["versions", "app_version"],
  ["platforms", "platform"],
  ["archs", "arch"],
  ["nodeMajors", "node_major"],
] as const;

async function collectStats(
  env: Env,
  today: string,
  windowStart: string,
): Promise<Record<string, unknown>> {
  const active = async (offset: number): Promise<number> => {
    const row = (await env.DB.prepare(
      "SELECT COUNT(DISTINCT install_hash) AS n FROM daily_active WHERE day >= ?",
    )
      .bind(dayShift(today, -offset))
      .first()) as { n: number } | null;
    return Number(row?.n ?? 0);
  };
  const totalRow = (await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM installs",
  ).first()) as { n: number } | null;
  const base = "WHERE day >= ?";
  const [active1, active7, active30, ...grouped] = await Promise.all([
    active(0),
    active(6),
    active(29),
    ...INSTALL_SPLITS.map(([, column]) =>
      groupedCounts(
        env,
        `SELECT ${column} AS k, COUNT(*) AS n FROM installs WHERE last_seen_day >= ? GROUP BY ${column} ORDER BY n DESC, k ASC`,
        [windowStart],
      ),
    ),
    groupedCounts(
      env,
      `SELECT name AS k, COUNT(*) AS n, COUNT(DISTINCT install_hash) AS di FROM events ${base} GROUP BY name ORDER BY n DESC, k ASC`,
      [windowStart],
    ),
    groupedCounts(
      env,
      `SELECT outcome AS k, COUNT(*) AS n, COUNT(DISTINCT install_hash) AS di FROM events ${base} AND name = 'turn_end' GROUP BY outcome ORDER BY n DESC, k ASC`,
      [windowStart],
    ),
    groupedCounts(
      env,
      `SELECT tool AS k, COUNT(*) AS n, COUNT(DISTINCT install_hash) AS di FROM events ${base} AND name = 'tool_run' GROUP BY tool ORDER BY n DESC, k ASC LIMIT 20`,
      [windowStart],
    ),
    groupedCounts(
      env,
      `SELECT command AS k, COUNT(*) AS n, COUNT(DISTINCT install_hash) AS di FROM events ${base} AND name = 'command_run' GROUP BY command ORDER BY n DESC, k ASC LIMIT 20`,
      [windowStart],
    ),
    groupedCounts(
      env,
      `SELECT error_class AS k, COUNT(*) AS n, COUNT(DISTINCT install_hash) AS di FROM events ${base} AND error_class IS NOT NULL GROUP BY error_class ORDER BY n DESC, k ASC`,
      [windowStart],
    ),
  ]);
  const installSplits = Object.fromEntries(
    INSTALL_SPLITS.map(([key], index) => [key, grouped[index]]),
  );
  const [eventCounts, turnOutcomes, topTools, topCommands, errorClasses] =
    grouped.slice(INSTALL_SPLITS.length);
  return {
    activeInstalls: { "1d": active1, "7d": active7, "30d": active30 },
    installsTotal: Number(totalRow?.n ?? 0),
    ...installSplits,
    eventCounts,
    turnOutcomes,
    topTools,
    topCommands,
    errorClasses,
  };
}

async function handleStats(request: Request, env: Env): Promise<Response> {
  const denied = await authorizeStats(request, env);
  if (denied) return denied;
  const window = daysWindow(request, utcDay());
  if (window instanceof Response) return window;
  try {
    const stats = await collectStats(env, utcDay(), window.windowStart);
    return statsJson({ days: window.days, ...stats });
  } catch {
    return unavailable();
  }
}

async function handleFetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "POST" && url.pathname === "/v1/events") {
    return handleEvents(request, env);
  }
  if (request.method === "POST" && url.pathname === "/v1/delete") {
    return handleDelete(request, env);
  }
  if (request.method === "GET" && url.pathname === "/v1/stats") {
    return handleStats(request, env);
  }
  return jsonError(404, "not_found");
}

const PRUNE_CHUNK = 500;
const PRUNE_MAX_CHUNKS = 20;

async function pruneChunked(
  env: Env,
  sql: string,
  cutoff: string,
): Promise<void> {
  for (let chunk = 0; chunk < PRUNE_MAX_CHUNKS; chunk++) {
    const result = await env.DB.prepare(sql).bind(cutoff, PRUNE_CHUNK).run();
    if (result.meta.changes < PRUNE_CHUNK) return;
  }
}

async function handleScheduled(
  _event: unknown,
  env: Env,
  _ctx: unknown,
): Promise<void> {
  const today = utcDay();
  const jobs: [string, string][] = [
    [
      `DELETE FROM events WHERE rowid IN (SELECT rowid FROM events WHERE day < ? LIMIT ?)`,
      dayShift(today, -90),
    ],
    [
      `DELETE FROM daily_active WHERE rowid IN (SELECT rowid FROM daily_active WHERE day < ? LIMIT ?)`,
      dayShift(today, -400),
    ],
    [
      `DELETE FROM installs WHERE rowid IN (SELECT rowid FROM installs WHERE last_seen_day < ? LIMIT ?)`,
      monthShift(today, -24),
    ],
  ];
  for (const [sql, cutoff] of jobs) {
    try {
      await pruneChunked(env, sql, cutoff);
    } catch {
      // Retention is best-effort: a failed table must not block the others.
    }
  }
}

export default { fetch: handleFetch, scheduled: handleScheduled };
