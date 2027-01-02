import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_JSON_BODY_BYTES } from "../service/protocol.js";
import { SessionLockError } from "../sessions/lock.js";
import { DaemonHttpError } from "./interfaces.js";
import type { ApiErrorBody, ApiErrorCode } from "./protocol.js";

export { DaemonHttpError } from "./interfaces.js";

export type HttpHeaderMap = Record<
  string,
  string | string[] | number | undefined
>;

function mergeHeaders(
  defaults: Record<string, string | number>,
  extra?: HttpHeaderMap,
): Record<string, string | string[] | number> {
  const out: Record<string, string | string[] | number> = { ...defaults };
  if (!extra) return out;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    for (const existing of Object.keys(out)) {
      if (existing.toLowerCase() === lower && existing !== key) {
        delete out[existing];
      }
    }
    out[key] = value;
  }
  return out;
}

/** Write a JSON response with standard no-store/nosniff security headers. */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: HttpHeaderMap,
): void {
  if (res.headersSent) {
    if (!res.writableEnded && !res.destroyed) res.end();
    return;
  }
  const payload = JSON.stringify(body);
  const headers = mergeHeaders(
    {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-length": Buffer.byteLength(payload, "utf8"),
    },
    extraHeaders,
  );
  res.writeHead(status, headers);
  res.end(payload);
}

/** Write a structured daemon API error response (`{ error: { code, message, action? } }`). */
export function sendApiError(
  res: ServerResponse,
  status: number,
  code: ApiErrorCode,
  message: string,
  extraHeaders?: HttpHeaderMap,
  action?: string,
): void {
  const body: ApiErrorBody = {
    error: {
      code,
      message,
      ...(action !== undefined ? { action } : {}),
    },
  };
  sendJson(res, status, body, extraHeaders);
}

/**
 * Send a 401 Unauthorized response.
 * - API routes receive JSON plus `WWW-Authenticate: Basic realm="atom-lite"`
 *   except for non-navigation browser fetches (where a Basic prompt disrupts SPAs).
 * - Non-API routes receive a plain-text 401 body.
 */
export function sendUnauthorized(
  req: IncomingMessage,
  res: ServerResponse,
  isApiRoute: boolean,
): void {
  if (res.headersSent) {
    if (!res.writableEnded && !res.destroyed) res.end();
    return;
  }
  if (isApiRoute) {
    const secFetchMode = req.headers["sec-fetch-mode"];
    const isBrowserFetch =
      typeof secFetchMode === "string" &&
      secFetchMode.length > 0 &&
      secFetchMode.toLowerCase() !== "navigate";
    const extraHeaders: HttpHeaderMap | undefined = isBrowserFetch
      ? undefined
      : { "WWW-Authenticate": 'Basic realm="atom-lite"' };
    sendApiError(
      res,
      401,
      "unauthorized",
      "Authentication required",
      extraHeaders,
    );
    return;
  }

  const payload = "missing or invalid token\n";
  res.writeHead(401, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

/** Send a 403 Forbidden plain-text response. */
export function sendForbidden(res: ServerResponse): void {
  if (res.headersSent) {
    if (!res.writableEnded && !res.destroyed) res.end();
    return;
  }
  const payload = "forbidden\n";
  res.writeHead(403, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

/** Apply standard daemon CORS response headers for a validated origin. */
export function applyCorsHeaders(
  res: ServerResponse,
  corsOrigin: string | undefined,
): void {
  if (!corsOrigin) return;
  res.setHeader("Access-Control-Allow-Origin", corsOrigin);

  const existingVary = res.getHeader("vary");
  if (!existingVary) {
    res.setHeader("Vary", "Origin");
  } else {
    const existingStr = Array.isArray(existingVary)
      ? existingVary.join(", ")
      : String(existingVary);
    const tokens = existingStr.split(",").map((s) => s.trim().toLowerCase());
    if (!tokens.includes("origin")) {
      res.setHeader("Vary", `${existingStr}, Origin`);
    }
  }

  res.setHeader(
    "Access-Control-Allow-Headers",
    "authorization, content-type, x-atom-lite-token",
  );
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  );
  res.setHeader("Access-Control-Max-Age", "86400");
}

/**
 * Read and parse a JSON request body bounded by `maxBytes`.
 * - Empty body resolves to `{}`.
 * - Bodies exceeding `maxBytes` reject with `DaemonHttpError(413, "payload_too_large", ...)`.
 * - Malformed JSON rejects with `DaemonHttpError(400, "invalid_request", ...)`.
 */
export async function readJsonBody<T = Record<string, unknown>>(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<T> {
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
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

  return new Promise<T>((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };

    const fail = (err: DaemonHttpError): void => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      rejectPromise(err);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf =
        typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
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
      const raw = Buffer.concat(chunks, total).toString("utf8").trim();
      if (raw.length === 0) {
        resolvePromise({} as T);
        return;
      }
      try {
        resolvePromise(JSON.parse(raw) as T);
      } catch {
        rejectPromise(
          new DaemonHttpError(
            400,
            "invalid_request",
            "Malformed JSON request body",
          ),
        );
      }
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
      fail(new DaemonHttpError(400, "invalid_request", "Request body aborted"));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

/** Map route exceptions into structured daemon API error responses. */
export function handleRouteError(res: ServerResponse, err: unknown): void {
  if (res.headersSent) {
    if (!res.writableEnded && !res.destroyed) res.end();
    return;
  }
  if (err instanceof DaemonHttpError) {
    sendApiError(res, err.status, err.code, err.message, undefined, err.action);
    return;
  }
  if (err instanceof SessionLockError) {
    sendApiError(res, 409, "session_locked", err.message);
    return;
  }
  const message =
    err instanceof Error && err.message ? err.message : "Internal server error";
  sendApiError(res, 500, "internal_error", message);
}
