// Adding a built-in tool or command requires a taxonomy touch here or it
// reports as `other`; that friction is intentional (drift tests enforce it).

export const TELEMETRY_SCHEMA_VERSION = 1;
export const MAX_BATCH_EVENTS = 50;
export const MAX_BATCH_BYTES = 32 * 1024;

export const EVENT_NAMES = [
  "install",
  "heartbeat",
  "session_start",
  "session_end",
  "turn_end",
  "tool_run",
  "command_run",
  "error",
] as const;
export type TelemetryEventName = (typeof EVENT_NAMES)[number];

export type TelemetrySurface = "cli" | "headless" | "web";
export type PlatformBucket = "linux" | "darwin" | "win32" | "other";
export type ArchBucket = "x64" | "arm64" | "other";

export type DurationBucket =
  "<100ms" | "100ms-1s" | "1-5s" | "5-30s" | "30s-2m" | "2m-10m" | ">10m";
export type SessionDurationBucket = "<1m" | "1-5m" | "5-30m" | "30m-2h" | ">2h";
export type CountBucket = "0" | "1" | "2-5" | "6-20" | "21-100" | ">100";

export function durationBucket(ms: number): DurationBucket {
  if (ms < 100) return "<100ms";
  if (ms < 1_000) return "100ms-1s";
  if (ms < 5_000) return "1-5s";
  if (ms < 30_000) return "5-30s";
  if (ms < 120_000) return "30s-2m";
  if (ms < 600_000) return "2m-10m";
  return ">10m";
}

export function sessionDurationBucket(ms: number): SessionDurationBucket {
  if (ms < 60_000) return "<1m";
  if (ms < 300_000) return "1-5m";
  if (ms < 1_800_000) return "5-30m";
  if (ms < 7_200_000) return "30m-2h";
  return ">2h";
}

export function countBucket(count: number): CountBucket {
  if (count <= 0) return "0";
  if (count === 1) return "1";
  if (count <= 5) return "2-5";
  if (count <= 20) return "6-20";
  if (count <= 100) return "21-100";
  return ">100";
}

export interface TelemetryAppInfo {
  version: string;
  platform: PlatformBucket;
  arch: ArchBucket;
  nodeMajor: number;
  surface: TelemetrySurface;
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function buildAppInfo(input: {
  version: string;
  surface: TelemetrySurface;
  platform?: string;
  arch?: string;
  nodeMajor?: number;
}): TelemetryAppInfo {
  const platform = input.platform ?? process.platform;
  const arch = input.arch ?? process.arch;
  const nodeMajor =
    input.nodeMajor !== undefined && Number.isFinite(input.nodeMajor)
      ? Math.max(0, Math.floor(input.nodeMajor))
      : Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10) || 0;
  return {
    version: SEMVER.test(input.version) ? input.version : "0.0.0",
    platform:
      platform === "linux" || platform === "darwin" || platform === "win32"
        ? platform
        : "other",
    arch: arch === "x64" || arch === "arm64" ? arch : "other",
    nodeMajor,
    surface: input.surface,
  };
}

// Mirrors the built-in tools assembled in src/cli/app.ts; keep in sync.
export const BUILT_IN_TOOLS = [
  "read",
  "write",
  "edit",
  "bash",
  "webfetch",
  "websearch",
  "grep",
  "glob",
  "task",
  "goal",
  "question",
  "tool_search",
  "lsp_diagnostics",
  "lsp_definition",
  "lsp_references",
  "lsp_symbols",
] as const;

// Canonical names from createCommandRegistry in src/cli/commands.ts
// (aliases excluded: dispatch reports the canonical definition name).
export const BUILT_IN_COMMANDS = [
  "help",
  "init",
  "review",
  "model",
  "provider",
  "variants",
  "effort",
  "thinking",
  "codemode",
  "agents",
  "agent",
  "goal",
  "rename",
  "sessions",
  "tree",
  "fork",
  "clone",
  "cd",
  "search",
  "compact",
  "usage",
  "diff",
  "undo",
  "redo",
  "btw",
  "steer",
  "new",
  "approval",
  "bash-only",
  "doctor",
  "update",
  "mcp",
  "tools",
  "lsp",
  "subagents",
  "telemetry",
  "export",
  "theme",
  "skills",
  "skill",
  "extensions",
  "reload",
  "trust",
  "keybindings",
  "shortcuts",
  "exit",
] as const;

const BUILT_IN_TOOL_SET = new Set<string>(BUILT_IN_TOOLS);
const BUILT_IN_COMMAND_SET = new Set<string>(BUILT_IN_COMMANDS);

export const ERROR_CLASSES = [
  "provider_auth",
  "provider_rate_limit",
  "provider_unavailable",
  "network",
  "tool_failed",
  "config_invalid",
  "other",
] as const;
export type ErrorClass = (typeof ERROR_CLASSES)[number];

export type ErrorSource = "turn" | "tool" | "provider" | "config" | "startup";
export type TurnOutcome = "completed" | "aborted" | "error";
export type ToolOutcome = "ok" | "error";
export type ToolVia = "direct" | "codemode" | "subagent";
export type CommandVia = "tui" | "web" | "palette";
export type SessionEndReason = "exit" | "abort" | "error";

export type TelemetryEventInput =
  | { name: "install" }
  | { name: "heartbeat" }
  | { name: "session_start"; resumed?: boolean }
  | {
      name: "session_end";
      durationMs?: number;
      endReason?: SessionEndReason;
    }
  | {
      name: "turn_end";
      outcome: TurnOutcome;
      durationMs?: number;
      errorClass?: ErrorClass;
      toolCallCount?: number;
    }
  | {
      name: "tool_run";
      tool: string;
      outcome: ToolOutcome;
      durationMs?: number;
      via?: ToolVia;
    }
  | { name: "command_run"; command: string; via?: CommandVia }
  | { name: "error"; errorClass: ErrorClass; source: ErrorSource };

export interface TelemetryEventContext {
  installId: string;
  sessionId: string;
  ts?: string;
  app: TelemetryAppInfo;
}

export interface TelemetryEvent {
  name: TelemetryEventName;
  ts: string;
  installId: string;
  sessionId: string;
  app: TelemetryAppInfo;
  props: Record<string, string | boolean>;
}

export interface TelemetryBatch {
  schema: typeof TELEMETRY_SCHEMA_VERSION;
  events: TelemetryEvent[];
}

// The `oneOf(...) ?? fallback` guards below are deliberately kept even though
// the inputs are typed: this builder is the last gate before values become
// JSON that leaves the machine, so a bad runtime value must degrade to a safe
// enum member rather than ship as free text.
function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  return typeof value === "string" &&
    (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined;
}

export function buildEvent(
  ctx: TelemetryEventContext,
  input: TelemetryEventInput,
): TelemetryEvent {
  const ts =
    ctx.ts !== undefined && !Number.isNaN(Date.parse(ctx.ts))
      ? ctx.ts
      : new Date().toISOString();
  const props: Record<string, string | boolean> = {};

  switch (input.name) {
    case "install":
    case "heartbeat":
      break;
    case "session_start":
      if (typeof input.resumed === "boolean") props.resumed = input.resumed;
      break;
    case "session_end": {
      if (input.durationMs !== undefined && Number.isFinite(input.durationMs))
        props.durationBucket = sessionDurationBucket(input.durationMs);
      const endReason = oneOf(input.endReason, [
        "exit",
        "abort",
        "error",
      ] as const);
      if (endReason) props.endReason = endReason;
      break;
    }
    case "turn_end": {
      const outcome =
        oneOf(input.outcome, ["completed", "aborted", "error"] as const) ??
        "error";
      props.outcome = outcome;
      if (input.durationMs !== undefined && Number.isFinite(input.durationMs))
        props.durationBucket = durationBucket(input.durationMs);
      if (outcome === "error")
        props.errorClass = oneOf(input.errorClass, ERROR_CLASSES) ?? "other";
      if (
        input.toolCallCount !== undefined &&
        Number.isFinite(input.toolCallCount)
      )
        props.toolCallCountBucket = countBucket(input.toolCallCount);
      break;
    }
    case "tool_run": {
      props.tool = BUILT_IN_TOOL_SET.has(input.tool) ? input.tool : "other";
      props.outcome = oneOf(input.outcome, ["ok", "error"] as const) ?? "error";
      if (input.durationMs !== undefined && Number.isFinite(input.durationMs))
        props.durationBucket = durationBucket(input.durationMs);
      const via = oneOf(input.via, ["direct", "codemode", "subagent"] as const);
      if (via) props.via = via;
      break;
    }
    case "command_run": {
      props.command = BUILT_IN_COMMAND_SET.has(input.command)
        ? input.command
        : "other";
      const via = oneOf(input.via, ["tui", "web", "palette"] as const);
      if (via) props.via = via;
      break;
    }
    case "error": {
      props.errorClass = oneOf(input.errorClass, ERROR_CLASSES) ?? "other";
      const source = oneOf(input.source, [
        "turn",
        "tool",
        "provider",
        "config",
        "startup",
      ] as const);
      if (source) props.source = source;
      break;
    }
  }

  return {
    name: input.name,
    ts,
    installId: ctx.installId,
    sessionId: ctx.sessionId,
    app: ctx.app,
    props,
  };
}

export interface ErrorSignals {
  status?: number;
  code?: string | number;
  source?: string;
  stage?: string;
}

const NETWORK_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "ERR_NETWORK",
]);

interface StructuredErrorProps {
  status?: number;
  code?: string | number;
  name?: string;
}

function structuredProps(error: unknown): StructuredErrorProps {
  const out: StructuredErrorProps = {};
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 3 && current !== null && typeof current === "object";
    depth++
  ) {
    const record = current as Record<string, unknown>;
    if (out.status === undefined) {
      const status = record.status ?? record.statusCode;
      if (typeof status === "number") out.status = status;
    }
    if (out.code === undefined) {
      const code = record.code;
      if (typeof code === "string" || typeof code === "number") out.code = code;
    }
    if (out.name === undefined && typeof record.name === "string")
      out.name = record.name;
    current = record.cause;
  }
  return out;
}

// Classifies from structured signals only (HTTP status, error code,
// failure stage). Message text is never read: it can carry paths and keys.
export function classifyError(
  error: unknown,
  signals: ErrorSignals = {},
): ErrorClass {
  const extracted = structuredProps(error);
  const rawStatus = signals.status ?? extracted.status;
  const rawCode = signals.code ?? extracted.code;
  const status =
    rawStatus ??
    (typeof rawCode === "number" && rawCode >= 100 && rawCode <= 599
      ? rawCode
      : undefined);
  if (status !== undefined) {
    if (status === 401 || status === 403) return "provider_auth";
    if (status === 429) return "provider_rate_limit";
    if (status >= 500 && status <= 599) return "provider_unavailable";
  }

  const stage = signals.stage ?? signals.source;
  if (stage === "config") return "config_invalid";
  if (stage === "tool") return "tool_failed";

  if (extracted.name === "TimeoutError") return "provider_unavailable";

  if (typeof rawCode === "string") {
    const code = rawCode.toUpperCase();
    if (code.includes("RATE_LIMIT") || code === "TOO_MANY_REQUESTS")
      return "provider_rate_limit";
    if (
      code.includes("TIMEOUT") ||
      code.includes("TIMEDOUT") ||
      code.includes("OVERLOAD")
    )
      return "provider_unavailable";
    if (
      NETWORK_CODES.has(code) ||
      code.startsWith("UND_ERR_") ||
      code.includes("CERT") ||
      code.startsWith("ERR_TLS")
    )
      return "network";
  }
  return "other";
}

export function buildBatch(events: readonly TelemetryEvent[]): TelemetryBatch {
  return {
    schema: TELEMETRY_SCHEMA_VERSION,
    events: events.slice(0, MAX_BATCH_EVENTS),
  };
}
