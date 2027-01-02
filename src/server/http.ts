import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_JSON_BODY_BYTES } from "../service/protocol.js";
import { SessionLockError } from "../sessions/lock.js";
import { DaemonHttpError, type DaemonRouteDeps } from "./interfaces.js";
import type { ApiErrorBody, ApiErrorCode } from "./protocol.js";
import { handleCatalogRoutes } from "./routes/catalog.js";
import { handlePairingConnect, handleServerRoutes } from "./routes/server.js";
import { handleSessionControlRoutes } from "./routes/session-controls.js";
import { handleSessionRoutes } from "./routes/sessions.js";
import { handleTerminalRoutes } from "./routes/terminals.js";

const NULL_ORIGIN_PATHS = new Set(["/image", "/media", "/file", "/download"]);

const SERVICE_FAILED_ACTION =
  "Run `atom-lite service restart` after checking the service logs.";

const CORS_ALLOW_HEADERS = "authorization, content-type, x-atom-lite-token";
const CORS_ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const CORS_MAX_AGE = "86400";

/** Decode a single URL path segment, throwing a 400 DaemonHttpError if malformed. */
export function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      "Invalid percent-encoding in URL path",
    );
  }
}

/** Write a JSON response with UTF-8 content type and no-store cache policy. */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(payload.byteLength),
    ...headers,
  });
  res.end(payload);
}

/** Write a structured API error envelope `{ error: { code, message, action? } }`. */
export function sendApiError(
  res: ServerResponse,
  status: number,
  code: ApiErrorCode,
  message: string,
  headers?: Record<string, string>,
  action?: string,
): void {
  const body: ApiErrorBody = {
    error: action ? { code, message, action } : { code, message },
  };
  sendJson(res, status, body, headers);
}

function sendPlain(res: ServerResponse, status: number, text: string): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = Buffer.from(text, "utf8");
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(payload.byteLength),
  });
  res.end(payload);
}

/**
 * Read and parse a JSON object request body with a strict byte limit.
 * Empty bodies resolve to `{}`. Oversized payloads throw 413 `payload_too_large`;
 * malformed JSON or non-object roots throw 400 `invalid_request`.
 */
export async function readJsonBody<T = Record<string, unknown>>(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<T> {
  const contentLengthHeader = req.headers["content-length"];
  if (
    typeof contentLengthHeader === "string" &&
    contentLengthHeader.trim() !== ""
  ) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.pause();
      throw new DaemonHttpError(
        413,
        "payload_too_large",
        `Request body exceeds limit of ${maxBytes} bytes`,
      );
    }
  }

  if (req.readableEnded) {
    return {} as T;
  }

  const raw = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf =
        typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        req.pause();
        fail(
          new DaemonHttpError(
            413,
            "payload_too_large",
            `Request body exceeds limit of ${maxBytes} bytes`,
          ),
        );
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(
        chunks.length === 0
          ? Buffer.alloc(0)
          : Buffer.concat(chunks, totalBytes),
      );
    };

    const onError = (): void => {
      fail(
        new DaemonHttpError(
          400,
          "invalid_request",
          "Failed to read request body",
        ),
      );
    };

    const onAborted = (): void => {
      fail(
        new DaemonHttpError(
          400,
          "invalid_request",
          "Request body stream was aborted",
        ),
      );
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });

  if (raw.byteLength === 0) {
    return {} as T;
  }

  const text = raw.toString("utf8").trim();
  if (text.length === 0) {
    return {} as T;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DaemonHttpError(400, "invalid_request", "Invalid JSON body");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      "Request body must be a JSON object",
    );
  }

  return parsed as T;
}

export function requireString(
  body: Record<string, unknown>,
  field: string,
  options: { nonEmpty?: boolean } = {},
): string {
  const value = body[field];
  if (typeof value !== "string") {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `Field "${field}" must be a string`,
    );
  }
  if (options.nonEmpty && value.trim().length === 0) {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `Field "${field}" must be a non-empty string`,
    );
  }
  return value;
}

export function optionalString(
  body: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `Field "${field}" must be a string`,
    );
  }
  return value;
}

export function requireBoolean(
  body: Record<string, unknown>,
  field: string,
): boolean {
  const value = body[field];
  if (typeof value !== "boolean") {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `Field "${field}" must be a boolean`,
    );
  }
  return value;
}

export function optionalBoolean(
  body: Record<string, unknown>,
  field: string,
): boolean | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `Field "${field}" must be a boolean`,
    );
  }
  return value;
}

export function optionalStringArray(
  body: Record<string, unknown>,
  field: string,
): string[] | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `Field "${field}" must be an array of strings`,
    );
  }
  return value as string[];
}

export function optionalFiniteNumber(
  body: Record<string, unknown>,
  field: string,
): number | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `Field "${field}" must be a finite number`,
    );
  }
  return value;
}

export function parseBooleanQuery(value: string | null): boolean | undefined {
  if (value === null || value === "") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  return undefined;
}

function isBrowserFetchRequest(req: IncomingMessage): boolean {
  const header = req.headers["sec-fetch-mode"];
  const mode = Array.isArray(header) ? header[0] : header;
  return typeof mode === "string" && mode.length > 0 && mode !== "navigate";
}

function isSessionLockError(err: unknown): err is Error {
  return (
    err instanceof SessionLockError ||
    (err instanceof Error && err.name === "SessionLockError")
  );
}

/** Build the daemon HTTP request handler dispatching auth, readiness, API routes, and web surface. */
export function createDaemonRequestHandler(
  deps: DaemonRouteDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // 1. Parse request URL safely.
    let url: URL;
    try {
      const host = req.headers.host ?? "127.0.0.1";
      url = new URL(req.url ?? "/", `http://${host}`);
    } catch {
      sendPlain(res, 400, "bad request\n");
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    // 2. Determine whether this is an API route.
    const isApi = url.pathname.startsWith("/api/") || url.pathname === "/api";
    // 3. Determine allowNullOrigin for read-only subresource routes.
    const allowNullOrigin =
      method === "GET" && NULL_ORIGIN_PATHS.has(url.pathname);

    try {
      // 4. Host & Origin validation + CORS headers + preflight shortcut.
      const guard = deps.auth.checkHostAndOrigin(req, url, { allowNullOrigin });
      if (!guard.ok) {
        sendPlain(res, 403, "forbidden\n");
        return;
      }
      if (guard.corsOrigin) {
        res.setHeader("Access-Control-Allow-Origin", guard.corsOrigin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
        res.setHeader("Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
        res.setHeader("Access-Control-Max-Age", CORS_MAX_AGE);
      }
      if (guard.isPreflight) {
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
        return;
      }

      // 5. Special unauthenticated pairing route BEFORE auth.
      if (
        method === "GET" &&
        url.pathname.startsWith("/auth/connect/") &&
        (await handlePairingConnect(req, res, url, deps))
      ) {
        return;
      }

      // 6. Authenticate request.
      const auth = deps.auth.authorize(req, url);
      if (!auth) {
        if (isApi) {
          const headers = isBrowserFetchRequest(req)
            ? undefined
            : { "www-authenticate": 'Basic realm="atom-lite"' };
          sendApiError(
            res,
            401,
            "unauthorized",
            "Authentication required",
            headers,
          );
        } else {
          sendPlain(res, 401, "missing or invalid token\n");
        }
        return;
      }

      // 7. GET /api/info is allowed in ALL server statuses after auth.
      if (method === "GET" && url.pathname === "/api/info") {
        const status = deps.status.current();
        const info = deps.getServerInfo();
        if (status === "ready") {
          sendJson(res, 200, info);
        } else if (status === "starting" || status === "stopping") {
          sendJson(res, 503, info, { "retry-after": "1" });
        } else {
          sendJson(res, 500, info);
        }
        return;
      }

      // 8. Readiness gate for all other /api/* routes.
      if (isApi) {
        const status = deps.status.current();
        if (status === "starting") {
          sendApiError(
            res,
            503,
            "service_starting",
            "Background service is starting.",
            { "retry-after": "1" },
          );
          return;
        }
        if (status === "stopping") {
          sendApiError(
            res,
            503,
            "service_stopping",
            "Background service is stopping.",
            { "retry-after": "1" },
          );
          return;
        }
        if (status === "failed") {
          sendApiError(
            res,
            500,
            "service_failed",
            "The background service could not start.",
            undefined,
            SERVICE_FAILED_ACTION,
          );
          return;
        }

        // 9. Dispatch /api/* routes in order.
        if (await handleServerRoutes(req, res, url, deps)) return;
        if (await handleTerminalRoutes(req, res, url, deps)) return;
        if (await handleSessionControlRoutes(req, res, url, deps)) return;
        if (await handleSessionRoutes(req, res, url, deps)) return;
        if (await handleCatalogRoutes(req, res, url, deps)) return;

        sendApiError(res, 404, "not_found", "Route not found");
        return;
      }

      // 10. Non-/api/* routes delegate to webSurface.
      const handled = await deps.webSurface(req, res, url, auth);
      if (!handled && !res.writableEnded) {
        sendPlain(res, 404, "not found\n");
      }
    } catch (err) {
      // 11. Catch any thrown error cleanly without leaking internals.
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof DaemonHttpError) {
        const headers =
          err.status === 413 && !req.complete
            ? { connection: "close" }
            : undefined;
        sendApiError(
          res,
          err.status,
          err.code,
          err.message,
          headers,
          err.action,
        );
        return;
      }
      if (isSessionLockError(err)) {
        sendApiError(
          res,
          409,
          "session_locked",
          err.message || "Session is locked by another process",
        );
        return;
      }
      sendApiError(res, 500, "internal_error", "Internal server error");
    }
  };
}
