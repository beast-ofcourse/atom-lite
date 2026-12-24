import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { defaultCredentialsPath } from "./paths.js";

export interface McpOAuthRecord {
  /** Normalized remote MCP server URL the record belongs to. */
  serverUrl: string;
  accessToken?: string;
  refreshToken?: string;
  tokenType?: string;
  /** Epoch ms when the access token expires. */
  expiresAt?: number;
  clientId?: string;
  clientSecret?: string;
  authorizationServer?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
  scope?: string;
  codeVerifier?: string;
}

export interface Credentials {
  /** Provider profile name -> raw API key. */
  apiKeys: Record<string, string>;
  /** MCP server name -> stored OAuth record. Absent when never used. */
  mcpOAuth?: Record<string, McpOAuthRecord>;
}

function emptyCredentials(): Credentials {
  return { apiKeys: {} };
}

function loadMcpOAuth(raw: unknown): Record<string, McpOAuthRecord> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, McpOAuthRecord> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (typeof record.serverUrl !== "string" || !record.serverUrl) continue;
    const entry: McpOAuthRecord = { serverUrl: record.serverUrl };
    for (const key of [
      "accessToken",
      "refreshToken",
      "tokenType",
      "clientId",
      "clientSecret",
      "authorizationServer",
      "tokenEndpoint",
      "registrationEndpoint",
      "scope",
      "codeVerifier",
    ] as const) {
      const field = record[key];
      if (typeof field === "string" && field) entry[key] = field;
    }
    if (typeof record.expiresAt === "number")
      entry.expiresAt = record.expiresAt;
    out[name] = entry;
  }
  return out;
}

/**
 * Load the user's credentials file. Missing or malformed files yield an empty
 * credential set so a broken file never blocks starting the CLI.
 */
export function loadCredentials(path = defaultCredentialsPath()): Credentials {
  if (!existsSync(path)) return emptyCredentials();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return emptyCredentials();
    const apiKeys = (raw as { apiKeys?: unknown }).apiKeys;
    const mcpOAuth = loadMcpOAuth((raw as { mcpOAuth?: unknown }).mcpOAuth);
    const out: Record<string, string> = {};
    if (apiKeys && typeof apiKeys === "object") {
      for (const [name, value] of Object.entries(
        apiKeys as Record<string, unknown>,
      )) {
        if (typeof value === "string" && value) out[name] = value;
      }
    }
    const credentials: Credentials = { apiKeys: out };
    if (Object.keys(mcpOAuth).length > 0) credentials.mcpOAuth = mcpOAuth;
    return credentials;
  } catch {
    return emptyCredentials();
  }
}

function writeCredentials(creds: Credentials, path: string): void {
  if (creds.mcpOAuth && Object.keys(creds.mcpOAuth).length === 0) {
    delete creds.mcpOAuth;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(creds, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    // Best effort (e.g., Windows filesystems without POSIX modes).
  }
}

/** Persist an API key for a provider profile with owner-only permissions. */
export function saveApiKey(
  profile: string,
  apiKey: string,
  path = defaultCredentialsPath(),
): void {
  const creds = loadCredentials(path);
  creds.apiKeys[profile] = apiKey.trim();
  writeCredentials(creds, path);
}

export function removeApiKey(
  profile: string,
  path = defaultCredentialsPath(),
): void {
  const creds = loadCredentials(path);
  delete creds.apiKeys[profile];
  writeCredentials(creds, path);
}

/** Stored OAuth record for one MCP server, or null when its URL differs. */
export function getMcpOAuth(
  server: string,
  serverUrl: string,
  path = defaultCredentialsPath(),
): McpOAuthRecord | null {
  const record = loadCredentials(path).mcpOAuth?.[server];
  return record && record.serverUrl === serverUrl ? record : null;
}

export function saveMcpOAuth(
  server: string,
  record: McpOAuthRecord,
  path = defaultCredentialsPath(),
): void {
  const creds = loadCredentials(path);
  creds.mcpOAuth = { ...(creds.mcpOAuth ?? {}), [server]: record };
  writeCredentials(creds, path);
}

export function removeMcpOAuth(
  server: string,
  path = defaultCredentialsPath(),
): void {
  const creds = loadCredentials(path);
  if (creds.mcpOAuth) delete creds.mcpOAuth[server];
  writeCredentials(creds, path);
}

export function getApiKey(
  profile: string,
  path = defaultCredentialsPath(),
): string | null {
  return loadCredentials(path).apiKeys[profile] ?? null;
}

export function hasApiKey(
  profile: string,
  opts: { apiKeyEnv?: string | null; path?: string } = {},
): boolean {
  return resolveApiKey(profile, opts) !== null;
}

/**
 * Resolve a provider key using the same precedence as provider construction:
 * environment variable first, then the stored credential file.
 */
export function resolveApiKey(
  profile: string,
  opts: {
    apiKeyEnv?: string | null;
    inline?: string | null;
    path?: string;
  } = {},
): string | null {
  if (opts.apiKeyEnv) {
    const fromEnv = process.env[opts.apiKeyEnv];
    if (fromEnv) return fromEnv;
  }
  const stored = getApiKey(profile, opts.path);
  if (stored) return stored;
  return opts.inline ?? null;
}
