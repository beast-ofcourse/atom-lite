import type { IncomingMessage, ServerResponse } from "node:http";
import type { DaemonRouteDeps } from "../interfaces.js";
import { decodeSegment, sendApiError, sendJson } from "../http.js";

const PAIRING_CONNECT_RE = /^\/auth\/connect\/([^/]+)$/;

const PAIRING_EXPIRED_MESSAGE =
  "This pairing link expired or was already used. Run `atom-lite service pair` to get a new one.";

function acceptsHtml(req: IncomingMessage): boolean {
  const accept = req.headers.accept;
  const header = Array.isArray(accept) ? accept.join(",") : (accept ?? "");
  return header.toLowerCase().includes("text/html");
}

/** Handle unauthenticated `GET /auth/connect/:code` pairing exchange. */
export async function handlePairingConnect(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DaemonRouteDeps,
): Promise<boolean> {
  if ((req.method ?? "GET").toUpperCase() !== "GET") return false;
  const match = PAIRING_CONNECT_RE.exec(url.pathname);
  if (!match) return false;

  const code = decodeSegment(match[1]);
  const isBrowser = acceptsHtml(req);
  const consumed = deps.pairing.consume(code);

  if (!consumed) {
    if (isBrowser) {
      const payload = Buffer.from(PAIRING_EXPIRED_MESSAGE, "utf8");
      res.writeHead(401, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "content-length": String(payload.byteLength),
      });
      res.end(payload);
    } else {
      sendApiError(res, 401, "unauthorized", PAIRING_EXPIRED_MESSAGE);
    }
    return true;
  }

  const token = deps.auth.issueSessionToken();
  if (isBrowser) {
    res.writeHead(302, {
      location: "/",
      "set-cookie": deps.auth.sessionCookieHeader(req.headers.host, token),
      "cache-control": "no-store",
    });
    res.end();
  } else {
    sendJson(res, 200, { token });
  }
  return true;
}

/** Handle `/api/event` and `/api/server/*` endpoints. */
export async function handleServerRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DaemonRouteDeps,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  if (method === "GET" && pathname === "/api/event") {
    const sessionId = url.searchParams.get("sessionId") || undefined;
    const subscriberId = url.searchParams.get("subscriberId") || undefined;
    const parsedTypes = url.searchParams
      .getAll("types")
      .flatMap((entry) => entry.split(","))
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const types = parsedTypes.length > 0 ? parsedTypes : undefined;

    deps.events.attach(req, res, { sessionId, types, subscriberId });
    return true;
  }

  if (method === "POST" && pathname === "/api/server/pair") {
    const issued = deps.pairing.issue();
    sendJson(res, 200, issued);
    return true;
  }

  if (method === "POST" && pathname === "/api/server/shutdown") {
    deps.requestShutdown();
    sendJson(res, 202, { stopping: true });
    return true;
  }

  if (method === "POST" && pathname === "/api/server/pty/handoff") {
    const handoff = await deps.preparePtyHandoff();
    sendJson(res, 200, { handoff });
    return true;
  }

  if (method === "POST" && pathname === "/api/server/pty/shutdown") {
    await deps.shutdownPty();
    res.writeHead(204, { "cache-control": "no-store" });
    res.end();
    return true;
  }

  return false;
}
