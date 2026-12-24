import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createHash, randomBytes } from "node:crypto";
import {
  getMcpOAuth,
  loadCredentials,
  removeMcpOAuth,
  saveMcpOAuth,
  type McpOAuthRecord,
} from "../config/credentials.js";
import type { McpOAuthConfig } from "../config/schema.js";

export interface OAuthDiscoverResult {
  authorizationServer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  clientIdMetadataDocumentSupported?: boolean;
  scopesSupported?: string[];
}

export interface AuthenticateOptions {
  serverName: string;
  serverUrl: string;
  oauth?: McpOAuthConfig;
  credentialsPath?: string;
  fetchFn?: typeof fetch;
  /** Open the authorization URL in the user's browser. */
  openUrl?: (url: string) => void;
  /** Read a pasted callback URL (headless/manual sign-in). */
  readCallbackUrl?: () => Promise<string>;
  /** How long to wait for the callback before giving up. */
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function createState(): string {
  return base64Url(randomBytes(24));
}

async function fetchJson(
  fetchFn: typeof fetch,
  url: string,
  init?: RequestInit,
): Promise<Record<string, unknown>> {
  const response = await fetchFn(url, init);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `OAuth request to ${url} failed with HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`OAuth request to ${url} returned invalid JSON`);
  }
  if (!isRecord(parsed))
    throw new Error(`OAuth request to ${url} returned an invalid result`);
  return parsed;
}

function metadataUrl(issuer: string, wellKnown: string): string {
  const base = issuer.replace(/\/+$/, "");
  return `${base}/.well-known/${wellKnown}`;
}

export async function discoverAuthorizationServer(
  resourceUrl: string,
  oauth: McpOAuthConfig | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<OAuthDiscoverResult> {
  if (oauth?.authorizationServerMetadataUrl) {
    return parseAuthorizationMetadata(
      await fetchJson(fetchFn, oauth.authorizationServerMetadataUrl),
      oauth.authorizationServerMetadataUrl,
    );
  }
  const resource = new URL(resourceUrl);
  const protectedResourceUrl = `${resource.origin}/.well-known/oauth-protected-resource${resource.pathname}`;
  let authorizationServer: string | undefined;
  try {
    const metadata = await fetchJson(fetchFn, protectedResourceUrl);
    const servers = metadata.authorization_servers;
    if (Array.isArray(servers) && typeof servers[0] === "string") {
      authorizationServer = servers[0];
    }
  } catch {
    // Fall through to treating the resource origin as the authorization server.
  }
  const issuer = authorizationServer ?? resource.origin;
  try {
    return parseAuthorizationMetadata(
      await fetchJson(fetchFn, metadataUrl(issuer, "openid-configuration")),
      issuer,
    );
  } catch {
    return parseAuthorizationMetadata(
      await fetchJson(
        fetchFn,
        metadataUrl(issuer, "oauth-authorization-server"),
      ),
      issuer,
    );
  }
}

function parseAuthorizationMetadata(
  metadata: Record<string, unknown>,
  fallbackIssuer: string,
): OAuthDiscoverResult {
  const authorizationEndpoint = metadata.authorization_endpoint;
  const tokenEndpoint = metadata.token_endpoint;
  if (
    typeof authorizationEndpoint !== "string" ||
    typeof tokenEndpoint !== "string"
  ) {
    throw new Error("OAuth authorization server metadata is missing endpoints");
  }
  return {
    authorizationServer:
      typeof metadata.issuer === "string" ? metadata.issuer : fallbackIssuer,
    authorizationEndpoint,
    tokenEndpoint,
    ...(typeof metadata.registration_endpoint === "string"
      ? { registrationEndpoint: metadata.registration_endpoint }
      : {}),
    ...(metadata.client_id_metadata_document_supported === true
      ? { clientIdMetadataDocumentSupported: true }
      : {}),
    ...(Array.isArray(metadata.scopes_supported)
      ? {
          scopesSupported: metadata.scopes_supported.filter(
            (scope): scope is string => typeof scope === "string",
          ),
        }
      : {}),
  };
}

export async function registerOAuthClient(
  registrationEndpoint: string,
  redirectUri: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ clientId: string; clientSecret?: string }> {
  const metadata = await fetchJson(fetchFn, registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "atom-lite",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_post",
    }),
  });
  if (typeof metadata.client_id !== "string" || !metadata.client_id) {
    throw new Error("OAuth registration response is missing client_id");
  }
  return {
    clientId: metadata.client_id,
    ...(typeof metadata.client_secret === "string"
      ? { clientSecret: metadata.client_secret }
      : {}),
  };
}

export function buildAuthorizationUrl(options: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scope?: string;
  state: string;
  challenge: string;
}): string {
  const url = new URL(options.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  if (options.scope) url.searchParams.set("scope", options.scope);
  url.searchParams.set("state", options.state);
  url.searchParams.set("code_challenge", options.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.href;
}

interface TokenResponse {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt?: number;
  scope?: string;
}

async function tokenRequest(
  fetchFn: typeof fetch,
  tokenEndpoint: string,
  clientId: string,
  clientSecret: string | undefined,
  params: Record<string, string>,
): Promise<TokenResponse> {
  const body = new URLSearchParams({ ...params, client_id: clientId });
  if (clientSecret) body.set("client_secret", clientSecret);
  const metadata = await fetchJson(fetchFn, tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (typeof metadata.access_token !== "string" || !metadata.access_token) {
    throw new Error("OAuth token response is missing access_token");
  }
  const expiresIn =
    typeof metadata.expires_in === "number" ? metadata.expires_in : undefined;
  return {
    accessToken: metadata.access_token,
    ...(typeof metadata.refresh_token === "string"
      ? { refreshToken: metadata.refresh_token }
      : {}),
    ...(typeof metadata.token_type === "string"
      ? { tokenType: metadata.token_type }
      : {}),
    ...(expiresIn !== undefined
      ? { expiresAt: Date.now() + expiresIn * 1000 }
      : {}),
    ...(typeof metadata.scope === "string" ? { scope: metadata.scope } : {}),
  };
}

export function parseCallbackUrl(input: string): {
  code?: string;
  state?: string;
  error?: string;
} {
  const trimmed = input.trim();
  let search = trimmed;
  try {
    search = new URL(trimmed).search;
  } catch {
    if (!trimmed.startsWith("?")) search = `?${trimmed}`;
  }
  const params = new URLSearchParams(search);
  return {
    ...(params.get("code") ? { code: params.get("code")! } : {}),
    ...(params.get("state") ? { state: params.get("state")! } : {}),
    ...(params.get("error") ? { error: params.get("error")! } : {}),
  };
}

interface CallbackWaiter {
  promise: Promise<{ code: string; state: string }>;
  close(): void;
}

function startCallbackListener(
  port: number,
  expectedState: string,
): Promise<{ redirectUri: string; waiter: CallbackWaiter }> {
  return new Promise((resolve, reject) => {
    let settle: ((value: { code: string; state: string }) => void) | undefined;
    let fail: ((error: Error) => void) | undefined;
    const promise = new Promise<{ code: string; state: string }>((res, rej) => {
      settle = res;
      fail = rej;
    });
    promise.catch(() => {});
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const error = url.searchParams.get("error");
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Authorization received. You can return to atom-lite.\n");
      if (error) {
        fail?.(new Error(`OAuth authorization failed: ${error}`));
      } else if (code && state) {
        settle?.({ code, state });
      }
    });
    server.once("error", (error) => {
      fail?.(error instanceof Error ? error : new Error(String(error)));
      reject(error);
    });
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const actualPort =
        typeof address === "object" && address ? address.port : port;
      resolve({
        redirectUri: `http://127.0.0.1:${actualPort}/callback`,
        waiter: {
          promise,
          close: () => {
            server.closeAllConnections?.();
            server.close(() => {});
          },
        },
      });
    });
    void expectedState;
  });
}

/**
 * Run the browser sign-in flow and persist the resulting OAuth record.
 * The authorization URL is opened (or handed to the caller) and the code is
 * accepted from the loopback listener or a pasted callback URL.
 */
export async function authenticateMcpServer(
  options: AuthenticateOptions,
): Promise<McpOAuthRecord> {
  const fetchFn = options.fetchFn ?? fetch;
  const oauth = options.oauth ?? {};
  const credentialsPath = options.credentialsPath;
  const timeoutMs = options.timeoutMs ?? 600_000;
  const discovered = await discoverAuthorizationServer(
    options.serverUrl,
    oauth,
    fetchFn,
  );

  const callbackPort = oauth.callbackPort ?? 0;
  const externalRedirectUri = oauth.redirectUri;
  const pkce = createPkce();
  const state = createState();

  let listener: { redirectUri: string; waiter: CallbackWaiter } | undefined;
  if (!externalRedirectUri) {
    listener = await startCallbackListener(callbackPort, state);
  }
  const redirectUri = externalRedirectUri ?? listener!.redirectUri;

  try {
    let clientId = oauth.clientId;
    let clientSecret = oauth.clientSecret;
    if (!clientId) {
      if (
        discovered.clientIdMetadataDocumentSupported &&
        !externalRedirectUri
      ) {
        clientId = redirectUri;
      } else if (discovered.registrationEndpoint) {
        const registered = await registerOAuthClient(
          discovered.registrationEndpoint,
          redirectUri,
          fetchFn,
        );
        clientId = registered.clientId;
        clientSecret = registered.clientSecret;
      } else {
        throw new Error(
          "OAuth authorization server offers no registration endpoint; configure oauth.clientId in user config",
        );
      }
    }

    const partial: McpOAuthRecord = {
      serverUrl: options.serverUrl,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      authorizationServer: discovered.authorizationServer,
      tokenEndpoint: discovered.tokenEndpoint,
      ...(discovered.registrationEndpoint
        ? { registrationEndpoint: discovered.registrationEndpoint }
        : {}),
      ...(oauth.scope ? { scope: oauth.scope } : {}),
      codeVerifier: pkce.verifier,
    };
    saveMcpOAuth(options.serverName, partial, credentialsPath);

    const scope =
      oauth.scope ??
      (discovered.scopesSupported?.length
        ? discovered.scopesSupported.join(" ")
        : undefined);
    const authorizationUrl = buildAuthorizationUrl({
      authorizationEndpoint: discovered.authorizationEndpoint,
      clientId,
      redirectUri,
      scope,
      state,
      challenge: pkce.challenge,
    });
    options.openUrl?.(authorizationUrl);

    const manual = options.readCallbackUrl
      ? options.readCallbackUrl().then((input) => parseCallbackUrl(input))
      : undefined;
    const listenerResult = listener?.waiter.promise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const raced = await Promise.race([
      ...(listenerResult ? [listenerResult] : []),
      ...(manual
        ? [
            manual.then((parsed) => {
              if (parsed.error)
                throw new Error(`OAuth authorization failed: ${parsed.error}`);
              if (!parsed.code || !parsed.state) {
                throw new Error("Pasted callback URL is missing code or state");
              }
              return { code: parsed.code, state: parsed.state };
            }),
          ]
        : []),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error("OAuth sign-in timed out waiting for the callback"),
            ),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (raced.state !== state) {
      throw new Error("OAuth callback state mismatch; sign-in rejected");
    }

    const tokens = await tokenRequest(
      fetchFn,
      discovered.tokenEndpoint,
      clientId,
      clientSecret,
      {
        grant_type: "authorization_code",
        code: raced.code,
        redirect_uri: redirectUri,
        code_verifier: pkce.verifier,
      },
    );
    const record: McpOAuthRecord = {
      ...partial,
      accessToken: tokens.accessToken,
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      ...(tokens.tokenType ? { tokenType: tokens.tokenType } : {}),
      ...(tokens.expiresAt !== undefined
        ? { expiresAt: tokens.expiresAt }
        : {}),
      ...(tokens.scope ? { scope: tokens.scope } : {}),
    };
    saveMcpOAuth(options.serverName, record, credentialsPath);
    return record;
  } finally {
    listener?.waiter.close();
  }
}

/** Return a usable access token, refreshing it first when expired. */
export async function ensureAccessToken(
  serverName: string,
  serverUrl: string,
  options: { credentialsPath?: string; fetchFn?: typeof fetch } = {},
): Promise<string | null> {
  const record = getMcpOAuth(serverName, serverUrl, options.credentialsPath);
  if (!record) return null;
  const skewedExpiry =
    record.expiresAt !== undefined ? record.expiresAt - 30_000 : undefined;
  if (
    record.accessToken &&
    (skewedExpiry === undefined || Date.now() < skewedExpiry)
  ) {
    return record.accessToken;
  }
  return forceRefreshAccessToken(serverName, serverUrl, options);
}

/** Remove a stale access token so it is never sent again. */
function dropAccessToken(serverName: string, credentialsPath?: string): void {
  const stored = loadCredentials(credentialsPath).mcpOAuth?.[serverName];
  if (!stored) return;
  const { accessToken: _drop, ...rest } = stored;
  void _drop;
  saveMcpOAuth(serverName, rest, credentialsPath);
}

/** Force a refresh-token exchange regardless of the stored expiry. */
export async function forceRefreshAccessToken(
  serverName: string,
  serverUrl: string,
  options: { credentialsPath?: string; fetchFn?: typeof fetch } = {},
): Promise<string | null> {
  const record = getMcpOAuth(serverName, serverUrl, options.credentialsPath);
  if (!record?.refreshToken || !record.tokenEndpoint || !record.clientId) {
    return null;
  }
  try {
    const tokens = await tokenRequest(
      options.fetchFn ?? fetch,
      record.tokenEndpoint,
      record.clientId,
      record.clientSecret,
      { grant_type: "refresh_token", refresh_token: record.refreshToken },
    );
    saveMcpOAuth(
      serverName,
      {
        ...record,
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
        ...(tokens.tokenType ? { tokenType: tokens.tokenType } : {}),
        ...(tokens.expiresAt !== undefined
          ? { expiresAt: tokens.expiresAt }
          : {}),
      },
      options.credentialsPath,
    );
    return tokens.accessToken;
  } catch {
    // A rejected refresh clears the usable token; the server needs sign-in.
    dropAccessToken(serverName, options.credentialsPath);
    return null;
  }
}

export function logoutMcpServer(
  serverName: string,
  credentialsPath?: string,
): void {
  removeMcpOAuth(serverName, credentialsPath);
}
