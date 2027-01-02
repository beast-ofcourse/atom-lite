import type { IncomingMessage, ServerResponse } from "node:http";
import { TERMINAL_INPUT_MAX_BYTES } from "../../service/protocol.js";
import { DaemonHttpError, type DaemonRouteDeps } from "../interfaces.js";
import {
  decodeSegment,
  readJsonBody,
  requireString,
  sendJson,
} from "../http.js";

const TERMINALS_COLLECTION_RE = /^\/api\/sessions\/([^/]+)\/terminals$/;
const TERMINAL_ITEM_RE =
  /^\/api\/sessions\/([^/]+)\/terminals\/([^/]+)$/;
const TERMINAL_ACTION_RE =
  /^\/api\/sessions\/([^/]+)\/terminals\/([^/]+)\/(input|resize|attach|detach|takeover)$/;

function defaultShell(): string {
  if (process.platform === "win32") {
    return process.env.COMSPEC || "cmd.exe";
  }
  return process.env.SHELL || "/bin/sh";
}

function parseDimension(
  value: unknown,
  field: "cols" | "rows",
  required: true,
): number;
function parseDimension(
  value: unknown,
  field: "cols" | "rows",
  required: false,
): number | undefined;
function parseDimension(
  value: unknown,
  field: "cols" | "rows",
  required: boolean,
): number | undefined {
  if (value === undefined) {
    if (required) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `Field "${field}" must be an integer between 1 and 1000`,
      );
    }
    return undefined;
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 1000
  ) {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `Field "${field}" must be an integer between 1 and 1000`,
    );
  }
  return value;
}

function parseCursor(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      'Field "cursor" must be a non-negative integer',
    );
  }
  return value;
}

function mapTerminalError(err: unknown): DaemonHttpError {
  if (err instanceof DaemonHttpError) return err;

  const message =
    err instanceof Error && err.message ? err.message : "Terminal error";
  const rawCode =
    err instanceof Error && "code" in err && typeof err.code === "string"
      ? err.code.toLowerCase()
      : "";

  if (rawCode === "not_found" || rawCode === "unknown_terminal") {
    return new DaemonHttpError(404, "not_found", message);
  }
  if (rawCode === "forbidden" || rawCode === "denied") {
    return new DaemonHttpError(403, "forbidden", message);
  }
  if (
    rawCode === "conflict" ||
    rawCode === "already_exists" ||
    rawCode === "not_controller" ||
    rawCode === "limit_reached" ||
    rawCode === "stale_attachment"
  ) {
    return new DaemonHttpError(409, "conflict", message);
  }
  if (rawCode === "invalid_request" || rawCode === "bad_request") {
    return new DaemonHttpError(400, "invalid_request", message);
  }
  if (rawCode === "payload_too_large") {
    return new DaemonHttpError(413, "payload_too_large", message);
  }

  const lower = message.toLowerCase();
  if (lower.includes("unknown terminal") || lower.includes("not found")) {
    return new DaemonHttpError(404, "not_found", message);
  }
  if (
    lower.includes("denied") ||
    lower.includes("deny") ||
    lower.includes("forbidden") ||
    lower.includes("permission") ||
    lower.includes("cannot open") ||
    lower.includes("cannot control") ||
    lower.includes("cannot take over")
  ) {
    return new DaemonHttpError(403, "forbidden", message);
  }
  if (
    lower.includes("already exists") ||
    lower.includes("belongs to another") ||
    lower.includes("not controller") ||
    lower.includes("not the controller") ||
    lower.includes("only the controller") ||
    lower.includes("observer") ||
    lower.includes("stale") ||
    lower.includes("already connected") ||
    lower.includes("at most") ||
    lower.includes("limit") ||
    lower.includes("conflict") ||
    lower.includes("finished") ||
    lower.includes("exited")
  ) {
    return new DaemonHttpError(409, "conflict", message);
  }
  if (
    lower.includes("invalid") ||
    lower.includes("must be") ||
    lower.includes("out of bounds") ||
    lower.includes("needs ") ||
    lower.includes("canonical terminal size")
  ) {
    return new DaemonHttpError(400, "invalid_request", message);
  }

  return new DaemonHttpError(500, "internal_error", message);
}

function failTerminal(
  deps: DaemonRouteDeps,
  sessionId: string,
  terminalId: string,
  err: unknown,
  publishEvent: boolean,
): never {
  const mapped = mapTerminalError(err);
  if (publishEvent) {
    deps.events.publish(
      "error",
      { sessionId, id: terminalId, message: mapped.message },
      sessionId,
    );
  }
  throw mapped;
}

async function assertTerminalBelongsToSession(
  deps: DaemonRouteDeps,
  sessionId: string,
  terminalId: string,
): Promise<void> {
  const info = await deps.terminals.get(terminalId);
  if (info && info.sessionId !== undefined && info.sessionId !== sessionId) {
    throw new DaemonHttpError(404, "not_found", "Unknown terminal session");
  }
}

/** Handle `/api/sessions/:id/terminals*` endpoints. */
export async function handleTerminalRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DaemonRouteDeps,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  // Collection: GET/POST /api/sessions/:id/terminals
  const collectionMatch = TERMINALS_COLLECTION_RE.exec(pathname);
  if (collectionMatch) {
    const sessionId = decodeSegment(collectionMatch[1]);
    if (method === "GET") {
      await deps.sessions.getOrOpen(sessionId);
      const terminals = await deps.terminals.list(sessionId);
      sendJson(res, 200, { terminals });
      return true;
    }

    if (method === "POST") {
      const body = await readJsonBody(req);
      const terminalId = requireString(body, "id", { nonEmpty: true });
      let cols: number | undefined;
      let rows: number | undefined;
      try {
        cols = parseDimension(body.cols, "cols", false);
        rows = parseDimension(body.rows, "rows", false);
      } catch (err) {
        failTerminal(deps, sessionId, terminalId, err, true);
      }
      const host = await deps.sessions.getOrOpen(sessionId);
      try {
        await host.checkTerminalAccess(defaultShell());
        const terminal = await deps.terminals.create({
          id: terminalId,
          sessionId,
          cwd: host.workspace,
          ...(cols !== undefined ? { cols } : {}),
          ...(rows !== undefined ? { rows } : {}),
        });
        sendJson(res, 201, { terminal });
        return true;
      } catch (err) {
        failTerminal(deps, sessionId, terminalId, err, true);
      }
    }

    return false;
  }

  // Item: DELETE /api/sessions/:id/terminals/:terminalId
  const itemMatch = TERMINAL_ITEM_RE.exec(pathname);
  if (itemMatch && method === "DELETE") {
    const sessionId = decodeSegment(itemMatch[1]);
    const terminalId = decodeSegment(itemMatch[2]);
    await deps.sessions.getOrOpen(sessionId);
    try {
      await assertTerminalBelongsToSession(deps, sessionId, terminalId);
      await deps.terminals.terminate(terminalId);
      sendJson(res, 200, { ok: true });
      return true;
    } catch (err) {
      failTerminal(deps, sessionId, terminalId, err, false);
    }
  }

  // Actions: POST /api/sessions/:id/terminals/:terminalId/{input|resize|attach|detach|takeover}
  const actionMatch = TERMINAL_ACTION_RE.exec(pathname);
  if (!actionMatch || method !== "POST") return false;

  const sessionId = decodeSegment(actionMatch[1]);
  const terminalId = decodeSegment(actionMatch[2]);
  const action = actionMatch[3] as
    | "input"
    | "resize"
    | "attach"
    | "detach"
    | "takeover";

  const body = await readJsonBody(req);

  switch (action) {
    case "input": {
      let subscriberId: string;
      let attachmentId: string;
      let data: string;
      let cols: number | undefined;
      let rows: number | undefined;
      try {
        subscriberId = requireString(body, "subscriberId", { nonEmpty: true });
        attachmentId = requireString(body, "attachmentId", { nonEmpty: true });
        data = requireString(body, "data");
        if (Buffer.byteLength(data, "utf8") > TERMINAL_INPUT_MAX_BYTES) {
          throw new DaemonHttpError(
            413,
            "payload_too_large",
            `Terminal input exceeds limit of ${TERMINAL_INPUT_MAX_BYTES} bytes`,
          );
        }
        cols = parseDimension(body.cols, "cols", false);
        rows = parseDimension(body.rows, "rows", false);
      } catch (err) {
        failTerminal(deps, sessionId, terminalId, err, true);
      }
      await deps.sessions.getOrOpen(sessionId);
      try {
        await assertTerminalBelongsToSession(deps, sessionId, terminalId);
        await deps.terminals.write(terminalId, {
          subscriberId,
          attachmentId,
          data,
          ...(cols !== undefined ? { cols } : {}),
          ...(rows !== undefined ? { rows } : {}),
        });
        sendJson(res, 200, { ok: true });
        return true;
      } catch (err) {
        failTerminal(deps, sessionId, terminalId, err, true);
      }
    }

    case "resize": {
      let subscriberId: string;
      let attachmentId: string;
      let cols: number;
      let rows: number;
      try {
        subscriberId = requireString(body, "subscriberId", { nonEmpty: true });
        attachmentId = requireString(body, "attachmentId", { nonEmpty: true });
        cols = parseDimension(body.cols, "cols", true);
        rows = parseDimension(body.rows, "rows", true);
      } catch (err) {
        failTerminal(deps, sessionId, terminalId, err, true);
      }
      await deps.sessions.getOrOpen(sessionId);
      try {
        await assertTerminalBelongsToSession(deps, sessionId, terminalId);
        await deps.terminals.resize(terminalId, {
          subscriberId,
          attachmentId,
          cols,
          rows,
        });
        sendJson(res, 200, { ok: true });
        return true;
      } catch (err) {
        failTerminal(deps, sessionId, terminalId, err, true);
      }
    }

    case "attach": {
      let subscriberId: string;
      let attachmentId: string;
      let cursor: number;
      try {
        subscriberId = requireString(body, "subscriberId", { nonEmpty: true });
        attachmentId = requireString(body, "attachmentId", { nonEmpty: true });
        cursor = parseCursor(body.cursor);
      } catch (err) {
        failTerminal(deps, sessionId, terminalId, err, true);
      }
      await deps.sessions.getOrOpen(sessionId);
      try {
        await assertTerminalBelongsToSession(deps, sessionId, terminalId);
        const result = await deps.terminals.attach(terminalId, {
          subscriberId,
          attachmentId,
          cursor,
        });
        sendJson(res, 200, result);
        return true;
      } catch (err) {
        failTerminal(deps, sessionId, terminalId, err, true);
      }
    }

    case "detach": {
      const subscriberId = requireString(body, "subscriberId", {
        nonEmpty: true,
      });
      const attachmentId = requireString(body, "attachmentId", {
        nonEmpty: true,
      });
      await deps.sessions.getOrOpen(sessionId);
      try {
        await assertTerminalBelongsToSession(deps, sessionId, terminalId);
        await deps.terminals.detach(terminalId, { subscriberId, attachmentId });
        sendJson(res, 200, { ok: true });
        return true;
      } catch (err) {
        failTerminal(deps, sessionId, terminalId, err, false);
      }
    }

    case "takeover": {
      const subscriberId = requireString(body, "subscriberId", {
        nonEmpty: true,
      });
      const attachmentId = requireString(body, "attachmentId", {
        nonEmpty: true,
      });
      await deps.sessions.getOrOpen(sessionId);
      try {
        await assertTerminalBelongsToSession(deps, sessionId, terminalId);
        await deps.terminals.takeover(terminalId, {
          subscriberId,
          attachmentId,
        });
        sendJson(res, 200, { ok: true });
        return true;
      } catch (err) {
        failTerminal(deps, sessionId, terminalId, err, true);
      }
    }
  }
}
