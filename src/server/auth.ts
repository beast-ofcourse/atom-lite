import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { IncomingMessage } from "node:http";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import {
  LOGIN_COOKIE,
  PAIRING_CAPACITY,
  PAIRING_TTL_MS,
  SERVICE_USERNAME,
  SESSION_COOKIE_NO_PORT,
  SESSION_COOKIE_PREFIX,
  SESSION_TTL_SECONDS,
} from "../service/protocol.js";
import type {
  AuthGuardLike,
  AuthorizedRequest,
  PairingServiceLike,
} from "./interfaces.js";

const SESSION_KEY_CONTEXT = "atom-lite-session-v1";
const SESSION_TOKEN_RE = /^(\d+)\.([A-Za-z0-9_-]+)$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const FORBIDDEN_COOKIE_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Constant-time string comparison via SHA-256 digests so length differences
 * never short-circuit or leak timing information.
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a, "utf8").digest();
  const hashB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

function deriveSessionKey(password: string): Buffer {
  return createHmac("sha256", password).update(SESSION_KEY_CONTEXT).digest();
}

/** Issue a signed, stateless HMAC session token bound to the daemon password. */
export function issueSession(password: string, nowMs = Date.now()): string {
  const expiresSec = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
  const key = deriveSessionKey(password);
  const mac = createHmac("sha256", key)
    .update(String(expiresSec))
    .digest("base64url");
  return `${expiresSec}.${mac}`;
}

/** Verify format, expiry, and HMAC signature of a session token. */
export function verifySession(
  token: string,
  password: string,
  nowMs = Date.now(),
): boolean {
  if (!token || !password) return false;
  const match = SESSION_TOKEN_RE.exec(token);
  if (!match) return false;
  const [, expiresRaw, providedMac] = match;
  const expiresSec = Number(expiresRaw);
  if (!Number.isSafeInteger(expiresSec) || String(expiresSec) !== expiresRaw) {
    return false;
  }
  const nowSec = Math.floor(nowMs / 1000);
  if (expiresSec <= nowSec) return false;
  const key = deriveSessionKey(password);
  const expectedMac = createHmac("sha256", key)
    .update(expiresRaw)
    .digest("base64url");
  return timingSafeEqualString(providedMac, expectedMac);
}

/** Extract an explicit numeric port from an HTTP Host header, handling IPv6 brackets. */
function extractHostPort(hostHeader?: string): string | undefined {
  if (!hostHeader) return undefined;
  const trimmed = hostHeader.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) return undefined;
    const rest = trimmed.slice(closeIdx + 1);
    const match = /^:(\d+)$/.exec(rest);
    return match ? match[1] : undefined;
  }
  const firstColon = trimmed.indexOf(":");
  if (firstColon === -1) return undefined;
  // Bare IPv6 address without brackets contains multiple colons and no port.
  if (trimmed.indexOf(":", firstColon + 1) !== -1) return undefined;
  const port = trimmed.slice(firstColon + 1);
  return /^\d+$/.test(port) ? port : undefined;
}

/** Compute the port-scoped session cookie name for a given Host header. */
export function sessionCookieName(hostHeader?: string): string {
  const port = extractHostPort(hostHeader);
  return port ? `${SESSION_COOKIE_PREFIX}${port}` : SESSION_COOKIE_NO_PORT;
}

/** Parse an HTTP Cookie header into key/value pairs, safely decoding valid URI escapes. */
export function parseCookies(cookieHeader?: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    if (!name || FORBIDDEN_COOKIE_KEYS.has(name) || name in cookies) continue;
    let rawValue = trimmed.slice(eqIdx + 1).trim();
    if (
      rawValue.length >= 2 &&
      rawValue.startsWith('"') &&
      rawValue.endsWith('"')
    ) {
      rawValue = rawValue.slice(1, -1);
    }
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function normalizeHostname(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (/[\s/?#@\\]/.test(trimmed)) return null;

  // Strip IPv6 zone identifier if present from OS interface addresses.
  const withoutZone = trimmed.includes("%")
    ? trimmed.replace(/%[^\]/]+/g, "")
    : trimmed;

  try {
    // Handle bare IPv6 literals (two or more colons without surrounding brackets).
    if (!withoutZone.startsWith("[")) {
      const firstColon = withoutZone.indexOf(":");
      if (
        firstColon !== -1 &&
        withoutZone.indexOf(":", firstColon + 1) !== -1
      ) {
        const parsed = new URL(`http://[${withoutZone}]`);
        if (
          parsed.username !== "" ||
          parsed.password !== "" ||
          parsed.pathname !== "/" ||
          parsed.search !== "" ||
          parsed.hash !== ""
        ) {
          return null;
        }
        return stripBrackets(parsed.hostname.toLowerCase());
      }
    }

    const parsed = new URL(`http://${withoutZone}`);
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return null;
    }
    return stripBrackets(parsed.hostname.toLowerCase());
  } catch {
    return null;
  }
}

function normalizeHostInput(hostOrUrl: string): string | null {
  const trimmed = hostOrUrl.trim();
  if (!trimmed) return null;
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      return stripBrackets(parsed.hostname.toLowerCase());
    } catch {
      return null;
    }
  }
  return normalizeHostname(trimmed);
}

function canonicalizeOrigin(
  rawOrigin: string,
  allowTrailingSlash = false,
): {
  origin: string;
  hostname: string;
} | null {
  let trimmed = rawOrigin.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith("/")) {
    if (!allowTrailingSlash) return null;
    trimmed = trimmed.slice(0, -1);
    if (!trimmed || trimmed.endsWith("/")) return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }
  return {
    origin: parsed.origin,
    hostname: stripBrackets(parsed.hostname.toLowerCase()),
  };
}

export interface PairingServiceOptions {
  ttlMs?: number;
  capacity?: number;
  now?: () => number;
}

/** Single-use, bounded-capacity, time-expiring pairing code store. */
export class PairingService implements PairingServiceLike {
  private readonly codes = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly capacity: number;
  private readonly now: () => number;

  constructor(options: PairingServiceOptions = {}) {
    this.ttlMs = options.ttlMs ?? PAIRING_TTL_MS;
    this.capacity = options.capacity ?? PAIRING_CAPACITY;
    this.now = options.now ?? (() => Date.now());
  }

  issue(): { code: string; expires_in: number } {
    const now = this.now();
    // Prune expired codes first before evicting live ones.
    for (const [existingCode, expiresAt] of this.codes) {
      if (expiresAt <= now) {
        this.codes.delete(existingCode);
      }
    }
    while (this.codes.size >= this.capacity && this.capacity > 0) {
      const oldest = this.codes.keys().next().value;
      if (oldest === undefined) break;
      this.codes.delete(oldest);
    }

    const code = randomBytes(16).toString("base64url");
    if (this.capacity > 0) {
      this.codes.set(code, now + this.ttlMs);
    }
    return {
      code,
      expires_in: Math.floor(this.ttlMs / 1000),
    };
  }

  consume(code: string): boolean {
    if (!code || typeof code !== "string") return false;
    const expiresAt = this.codes.get(code);
    if (expiresAt === undefined) return false;
    // Always delete on lookup so codes are strictly single-use.
    this.codes.delete(code);
    return expiresAt > this.now();
  }
}

export interface AuthGuardOptions {
  password: string;
  hostname: string;
  port: number;
  allowedHosts?: string[];
  corsOrigins?: string[];
  now?: () => number;
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
}

/**
 * Enforces Host/Origin checks, CORS origin policy, and multi-source request
 * authentication with strict same-origin cookie hardening.
 */
export class AuthGuard implements AuthGuardLike {
  private readonly password: string;
  readonly hostname: string;
  readonly port: number;
  private readonly now: () => number;
  private readonly baseAllowedHosts = new Set<string>(LOOPBACK_HOSTS);
  private readonly extraAllowedHosts = new Set<string>();
  private readonly corsOriginMap = new Map<string, string>(); // canonical origin -> hostname

  constructor(options: AuthGuardOptions) {
    this.password = options.password;
    this.hostname = options.hostname;
    this.port = options.port;
    this.now = options.now ?? (() => Date.now());

    const getIfaces = options.networkInterfaces ?? networkInterfaces;
    const normalizedBound = normalizeHostname(options.hostname);
    if (normalizedBound === "0.0.0.0") {
      this.addInterfaceAddresses(getIfaces(), "IPv4");
    } else if (normalizedBound === "::") {
      this.addInterfaceAddresses(getIfaces(), "IPv6");
    } else if (normalizedBound) {
      this.baseAllowedHosts.add(normalizedBound);
    }

    if (options.allowedHosts) {
      for (const host of options.allowedHosts) {
        this.addAllowedHost(host);
      }
    }
    if (options.corsOrigins) {
      for (const origin of options.corsOrigins) {
        this.addCorsOrigin(origin);
      }
    }
  }

  private addInterfaceAddresses(
    ifaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
    family: "IPv4" | "IPv6",
  ): void {
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue;
      for (const info of entries) {
        if (info.internal) continue;
        if (info.family !== family) continue;
        const normalized = normalizeHostname(info.address);
        if (normalized) {
          this.baseAllowedHosts.add(normalized);
        }
      }
    }
  }

  private isAllowedHostHeader(hostname: string): boolean {
    if (
      this.baseAllowedHosts.has(hostname) ||
      this.extraAllowedHosts.has(hostname)
    ) {
      return true;
    }
    for (const corsHost of this.corsOriginMap.values()) {
      if (corsHost === hostname) return true;
    }
    return false;
  }

  private hasNonCookieTokenCredential(req: IncomingMessage, url: URL): boolean {
    if (url.searchParams.get("token")) return true;
    const headerToken = req.headers["x-atom-lite-token"];
    if (typeof headerToken === "string" && headerToken.length > 0) return true;
    const authHeader = req.headers.authorization;
    if (
      typeof authHeader === "string" &&
      /^(?:Basic|Bearer)[ \t]+\S/i.test(authHeader.trim())
    ) {
      return true;
    }
    return false;
  }

  /**
   * Cookies may only authenticate when Origin is absent (non-CORS/direct
   * navigation) or strictly matches the request Host (scheme-normalized
   * host + port). Cross-port localhost origins MUST NEVER authenticate via cookie.
   */
  private isCookieOriginAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    const hostHeader = req.headers.host;
    if (typeof hostHeader !== "string" || !hostHeader.trim()) return false;
    if (/[\s/?#@\\]/.test(hostHeader.trim())) return false;

    const parsedOrigin = canonicalizeOrigin(origin);
    if (!parsedOrigin) return false;

    try {
      const originUrl = new URL(parsedOrigin.origin);
      const requestUrl = new URL(`${originUrl.protocol}//${hostHeader.trim()}`);
      if (
        requestUrl.username !== "" ||
        requestUrl.password !== "" ||
        requestUrl.pathname !== "/" ||
        requestUrl.search !== "" ||
        requestUrl.hash !== ""
      ) {
        return false;
      }
      return originUrl.host.toLowerCase() === requestUrl.host.toLowerCase();
    } catch {
      return false;
    }
  }

  private verifyCredential(credential: string): {
    valid: boolean;
    isSessionToken: boolean;
  } {
    if (!credential) return { valid: false, isSessionToken: false };
    if (timingSafeEqualString(credential, this.password)) {
      return { valid: true, isSessionToken: false };
    }
    if (verifySession(credential, this.password, this.now())) {
      return { valid: true, isSessionToken: true };
    }
    return { valid: false, isSessionToken: false };
  }

  checkHostAndOrigin(
    req: IncomingMessage,
    url: URL,
    options?: { allowNullOrigin?: boolean },
  ): { ok: boolean; corsOrigin?: string; isPreflight?: boolean } {
    const hostHeader = req.headers.host;
    if (typeof hostHeader !== "string") return { ok: false };
    const hostname = normalizeHostname(hostHeader);
    if (!hostname || !this.isAllowedHostHeader(hostname)) {
      return { ok: false };
    }

    const origin = req.headers.origin;
    if (origin === undefined) {
      return { ok: true };
    }

    if (origin === "null") {
      if (
        options?.allowNullOrigin === true &&
        req.method === "GET" &&
        this.hasNonCookieTokenCredential(req, url)
      ) {
        return { ok: true };
      }
      return { ok: false };
    }

    const parsedOrigin = canonicalizeOrigin(origin);
    if (!parsedOrigin) {
      return { ok: false };
    }

    const allowedByCors = this.corsOriginMap.has(parsedOrigin.origin);
    const allowedByHost =
      LOOPBACK_HOSTS.has(parsedOrigin.hostname) ||
      this.baseAllowedHosts.has(parsedOrigin.hostname) ||
      this.extraAllowedHosts.has(parsedOrigin.hostname);

    if (!allowedByCors && !allowedByHost) {
      return { ok: false };
    }

    return {
      ok: true,
      corsOrigin: origin,
      isPreflight: req.method === "OPTIONS",
    };
  }

  authorize(req: IncomingMessage, url: URL): AuthorizedRequest | null {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.trim().length > 0) {
      const trimmedAuth = authHeader.trim();

      // 1. Authorization: Basic
      const basicMatch = /^Basic[ \t]+(.+)$/i.exec(trimmedAuth);
      if (basicMatch) {
        const decoded = Buffer.from(basicMatch[1].trim(), "base64").toString(
          "utf8",
        );
        const colonIdx = decoded.indexOf(":");
        if (colonIdx !== -1) {
          const username = decoded.slice(0, colonIdx);
          const secret = decoded.slice(colonIdx + 1);
          if (timingSafeEqualString(username, SERVICE_USERNAME)) {
            const check = this.verifyCredential(secret);
            if (check.valid) {
              return {
                credential: secret,
                pageToken: secret,
                kind: "basic",
                isSessionToken: check.isSessionToken,
              };
            }
          }
        }
      }

      // 2. Authorization: Bearer
      const bearerMatch = /^Bearer[ \t]+(.+)$/i.exec(trimmedAuth);
      if (bearerMatch) {
        const secret = bearerMatch[1];
        const check = this.verifyCredential(secret);
        if (check.valid) {
          return {
            credential: secret,
            pageToken: secret,
            kind: "bearer",
            isSessionToken: check.isSessionToken,
          };
        }
      }
    }

    // 3. ?token=<cred>
    const queryToken = url.searchParams.get("token");
    if (queryToken) {
      const check = this.verifyCredential(queryToken);
      if (check.valid) {
        return {
          credential: queryToken,
          pageToken: queryToken,
          kind: "query",
          isSessionToken: check.isSessionToken,
        };
      }
    }

    // 4. x-atom-lite-token: <cred>
    const headerToken = req.headers["x-atom-lite-token"];
    if (typeof headerToken === "string" && headerToken.length > 0) {
      const check = this.verifyCredential(headerToken);
      if (check.valid) {
        return {
          credential: headerToken,
          pageToken: headerToken,
          kind: "header",
          isSessionToken: check.isSessionToken,
        };
      }
    }

    // 5 & 6. Cookie credentials (subject to strict same-origin hardening).
    if (!this.isCookieOriginAllowed(req)) {
      return null;
    }

    const cookies = parseCookies(req.headers.cookie);

    // 5. cookie atom_lite_token=<cred>
    const loginCookie = cookies[LOGIN_COOKIE];
    if (loginCookie) {
      const check = this.verifyCredential(loginCookie);
      if (check.valid) {
        return {
          credential: loginCookie,
          pageToken: loginCookie,
          kind: "login_cookie",
          isSessionToken: check.isSessionToken,
        };
      }
    }

    // 6. cookie atom_lite_session_<port> or atom_lite_session
    const scopedName = sessionCookieName(req.headers.host);
    const sessionCandidates: string[] = [];
    if (cookies[scopedName]) {
      sessionCandidates.push(cookies[scopedName]);
    }
    if (
      scopedName !== SESSION_COOKIE_NO_PORT &&
      cookies[SESSION_COOKIE_NO_PORT]
    ) {
      sessionCandidates.push(cookies[SESSION_COOKIE_NO_PORT]);
    }
    for (const candidate of sessionCandidates) {
      if (verifySession(candidate, this.password, this.now())) {
        return {
          credential: candidate,
          pageToken: candidate,
          kind: "session_cookie",
          isSessionToken: true,
        };
      }
    }

    return null;
  }

  issueSessionToken(): string {
    return issueSession(this.password, this.now());
  }

  sessionCookieHeader(
    hostHeader: string | undefined,
    token: string,
    options?: { secure?: boolean },
  ): string {
    const name = sessionCookieName(hostHeader);
    const base = `${name}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`;
    return options?.secure ? `${base}; Secure` : base;
  }

  addAllowedHost(host: string): void {
    const normalized = normalizeHostInput(host);
    if (normalized) {
      this.extraAllowedHosts.add(normalized);
    }
  }

  removeAllowedHost(host: string): void {
    const normalized = normalizeHostInput(host);
    if (normalized) {
      this.extraAllowedHosts.delete(normalized);
    }
  }

  addCorsOrigin(origin: string): void {
    const parsed = canonicalizeOrigin(origin, true);
    if (parsed) {
      this.corsOriginMap.set(parsed.origin, parsed.hostname);
    }
  }

  removeCorsOrigin(origin: string): void {
    const parsed = canonicalizeOrigin(origin, true);
    if (parsed) {
      this.corsOriginMap.delete(parsed.origin);
    }
  }
}
