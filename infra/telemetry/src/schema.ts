// Duplicated from src/telemetry/events.ts, the source of truth; the shared
// fixtures under tests/telemetry/fixtures/ pin both copies so they cannot drift.
export const SUPPORTED_SCHEMAS = [1] as const;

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

export const PLATFORMS = ["linux", "darwin", "win32", "other"] as const;
export const ARCHES = ["x64", "arm64", "other"] as const;
export const SURFACES = ["cli", "headless", "web"] as const;

export const DURATION_BUCKETS = [
  "<100ms",
  "100ms-1s",
  "1-5s",
  "5-30s",
  "30s-2m",
  "2m-10m",
  ">10m",
] as const;

export const SESSION_DURATION_BUCKETS = [
  "<1m",
  "1-5m",
  "5-30m",
  "30m-2h",
  ">2h",
] as const;

export const COUNT_BUCKETS = [
  "0",
  "1",
  "2-5",
  "6-20",
  "21-100",
  ">100",
] as const;

export const END_REASONS = ["exit", "abort", "error"] as const;
export const TURN_OUTCOMES = ["completed", "aborted", "error"] as const;
export const TOOL_OUTCOMES = ["ok", "error"] as const;
export const TOOL_VIAS = ["direct", "codemode", "subagent"] as const;
export const COMMAND_VIAS = ["tui", "web", "palette"] as const;

export const ERROR_CLASSES = [
  "provider_auth",
  "provider_rate_limit",
  "provider_unavailable",
  "network",
  "tool_failed",
  "config_invalid",
  "other",
] as const;

export const ERROR_SOURCES = [
  "turn",
  "tool",
  "provider",
  "config",
  "startup",
] as const;

export const TOOLS = [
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
  "other",
] as const;

// Accepted from older clients after the todo tool was removed; new clients
// never emit it.
export const LEGACY_TOOLS = ["todo"] as const;

export const COMMANDS = [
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
  "other",
] as const;

export const PROPS_BY_EVENT: Record<string, readonly string[]> = {
  install: [],
  heartbeat: [],
  session_start: ["resumed"],
  session_end: ["durationBucket", "endReason"],
  turn_end: ["outcome", "durationBucket", "errorClass", "toolCallCountBucket"],
  tool_run: ["tool", "outcome", "durationBucket", "via"],
  command_run: ["command", "via"],
  error: ["errorClass", "source"],
};

export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
