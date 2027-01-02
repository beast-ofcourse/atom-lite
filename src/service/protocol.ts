/** Shared protocol constants and wire structures for the Atom-lite background service and PTY daemon. */

export const PROTOCOL_VERSION = 1;
export const SERVICE_USERNAME = "atom-lite";
export const DEFAULT_SERVICE_PORT = 7317;
export const DEFAULT_SERVICE_HOSTNAME = "127.0.0.1";

export const PASSWORD_ENV = "ATOM_LITE_PASSWORD";
export const PTY_HANDOFF_ENV = "ATOM_LITE_PTY_HANDOFF";
export const SURFACE_ENV = "ATOM_LITE_SURFACE";
export const STANDALONE_ENV = "ATOM_LITE_STANDALONE";
export const PRINT_LOGS_ENV = "ATOM_LITE_PRINT_LOGS";

export const RESERVED_SERVICE_ENV_VARS = new Set<string>([
  "XDG_STATE_HOME",
  PASSWORD_ENV,
  PTY_HANDOFF_ENV,
  SURFACE_ENV,
]);

export const LOGIN_COOKIE = "atom_lite_token";
export const SESSION_COOKIE_PREFIX = "atom_lite_session_";
export const SESSION_COOKIE_NO_PORT = "atom_lite_session";
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 2,592,000 (30 days)
export const PAIRING_TTL_MS = 5 * 60 * 1000;
export const PAIRING_CAPACITY = 1000;

export const EVENT_QUEUE_CAPACITY = 4096;
export const EVENT_HEARTBEAT_MS = 15_000;
export const REGISTRATION_CHECK_MS = 5_000;
export const STDERR_LIMIT_BYTES = 8 * 1024;
export const MAX_CONTENDERS = 2;
export const RESUME_MAX_ATTEMPTS = 10;
export const SESSION_IDLE_RELEASE_MS = 30 * 60 * 1000;
export const SESSION_IDLE_SWEEP_MS = 60 * 1000;
export const MAX_OPEN_SESSIONS = 32;
export const SERVICE_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const MAX_JSON_BODY_BYTES = 1024 * 1024;
export const MAX_ATTACHMENT_BODY_BYTES = 33_554_432;
export const DEFAULT_APPROVAL_GRACE_MS = 120_000;
export const TURN_REPLAY_MAX_BYTES = 4 * 1024 * 1024;

export interface EnsureTiming {
  pollIntervalMs: number;
  requestTimeoutMs: number;
  spawnDelayMs: number;
  maxSpawnDelayMs: number;
  ensureTimeoutMs: number;
  stopPollIntervalMs: number;
  stopPollAttempts: number;
}

export const ENSURE_TIMING: Readonly<EnsureTiming> = {
  pollIntervalMs: 25,
  requestTimeoutMs: 2000,
  spawnDelayMs: 5000,
  maxSpawnDelayMs: 30000,
  ensureTimeoutMs: 120000,
  stopPollIntervalMs: 50,
  stopPollAttempts: 100,
} as const;

export const PTY_PROTOCOL_VERSION = 1;
export const PTY_MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const PTY_OWNER_CLAIM_MS = 5000;
export const PTY_HANDOFF_TTL_MS = 120_000;
export const TERMINAL_MAX_SESSIONS = 4;
export const TERMINAL_OUTPUT_MAX_CHARS = 60_000;
export const TERMINAL_REPLAY_MAX_CHARS = 32_000;
export const TERMINAL_INPUT_MAX_BYTES = 64 * 1024;

export const RESUME_PROMPT =
  "The daemon restarted while you were working. Continue from where you left off without repeating completed work.";

export type ServerStatusKind = "starting" | "ready" | "stopping" | "failed";

export interface ServiceRegistration {
  id: string;
  version: string;
  protocol: number;
  url: string;
  pid: number;
  password: string;
  startedAt: string;
}

export interface ServiceConfigData {
  disabled?: boolean;
  hostname?: string;
  port?: number;
  password?: string;
  cors?: string[];
  env?: Record<string, string>;
  remote?: { route: string };
  remoteAccepted?: boolean;
}

export interface Endpoint {
  url: string;
  auth?: { type: "basic"; username: string; password: string };
}

export interface PtyHandoffDescriptor {
  instanceId: string;
  ticket: string;
  expiresAt: number;
}

export interface PtyHandoffSidecar {
  source: {
    id: string;
    pid: number;
    url: string;
  };
  handoff: PtyHandoffDescriptor | null;
  expiresAt: number;
}

export interface PtyRegistration {
  instanceId: string;
  pid: number;
  protocol: number;
  socket: string;
  token: string;
  features: string[];
}

export interface ServerInfo {
  version: string;
  protocol: number;
  pid: number;
  status: ServerStatusKind;
  urls: string[];
  workspace: string;
  capabilities: {
    persistentTerminals: boolean;
    nativePicker: boolean;
  };
  paths: {
    state: string;
    config: string;
    sessions: string;
  };
}
