import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_ATTACHMENT_BODY_BYTES } from "../../service/protocol.js";
import { DaemonHttpError, type DaemonRouteDeps } from "../interfaces.js";
import type { AttachmentUploadBody, GoalMutationBody } from "../protocol.js";
import type { GoalCriterionInput } from "../../runtime/goal.js";
import {
  decodeSegment,
  optionalBoolean,
  optionalString,
  optionalStringArray,
  readJsonBody,
  requireBoolean,
  requireString,
  sendJson,
} from "../http.js";

const SESSION_COMMAND_RE = /^\/api\/sessions\/([^/]+)\/commands\/([^/]+)$/;
const SESSION_SUBPATH_RE = /^\/api\/sessions\/([^/]+)\/(.+)$/;

const VALID_GOAL_ACTIONS = new Set<GoalMutationBody["action"]>([
  "set",
  "start",
  "criteria",
  "add_criterion",
  "remove_criterion",
  "constraints",
  "pause",
  "resume",
  "verify",
  "clear",
  "complete",
]);

const VALID_EXPORT_FORMATS = new Set(["md", "json", "html"]);

function parseCriterionInput(
  raw: unknown,
  fieldLabel: string,
): string | GoalCriterionInput {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `${fieldLabel} entries must be strings or { text, check? } objects`,
    );
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.text !== "string") {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `${fieldLabel} entry requires a string "text"`,
    );
  }
  const out: GoalCriterionInput = {
    text: rec.text,
    ...(typeof rec.id === "string" && rec.id.trim()
      ? { id: rec.id.trim() }
      : {}),
  };
  if (rec.check !== undefined) {
    if (
      !rec.check ||
      typeof rec.check !== "object" ||
      Array.isArray(rec.check) ||
      typeof (rec.check as Record<string, unknown>).command !== "string"
    ) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `${fieldLabel} check must be { kind: "command", command: string }`,
      );
    }
    const checkRec = rec.check as Record<string, unknown>;
    out.check = {
      kind: "command",
      command: String(checkRec.command),
      ...(typeof checkRec.timeoutMs === "number" &&
      Number.isFinite(checkRec.timeoutMs) &&
      checkRec.timeoutMs > 0
        ? { timeoutMs: Math.floor(checkRec.timeoutMs) }
        : {}),
    };
  }
  return out;
}

function optionalCriteriaArray(
  body: Record<string, unknown>,
  field: string,
): (string | GoalCriterionInput)[] | undefined {
  const val = body[field];
  if (val === undefined) return undefined;
  if (!Array.isArray(val)) {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `Field "${field}" must be an array`,
    );
  }
  return val.map((entry) => parseCriterionInput(entry, field));
}

function optionalStringRecord(
  body: Record<string, unknown>,
  field: string,
): Record<string, string> | undefined {
  const val = body[field];
  if (val === undefined) return undefined;
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `Field "${field}" must be a string map`,
    );
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (typeof v !== "string") {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        `Field "${field}.${k}" must be a string`,
      );
    }
    out[k] = v;
  }
  return out;
}

function parseGoalBody(body: Record<string, unknown>): GoalMutationBody {
  const action = body.action;
  if (
    typeof action !== "string" ||
    !VALID_GOAL_ACTIONS.has(action as GoalMutationBody["action"])
  ) {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      `Field "action" must be one of ${[...VALID_GOAL_ACTIONS].join(", ")}`,
    );
  }
  const statement = optionalString(body, "statement");
  const criteria = optionalCriteriaArray(body, "criteria");
  const criterion =
    body.criterion !== undefined
      ? parseCriterionInput(body.criterion, "criterion")
      : undefined;
  const criterionId = optionalString(body, "criterionId");
  const constraints = optionalString(body, "constraints");
  const draft = optionalBoolean(body, "draft");
  const autoStart = optionalBoolean(body, "autoStart");
  const force = optionalBoolean(body, "force");
  const evidence = optionalString(body, "evidence");
  const criteriaEvidence = optionalStringRecord(body, "criteriaEvidence");
  return {
    action: action as GoalMutationBody["action"],
    ...(statement !== undefined ? { statement } : {}),
    ...(criteria !== undefined ? { criteria } : {}),
    ...(criterion !== undefined ? { criterion } : {}),
    ...(criterionId !== undefined ? { criterionId } : {}),
    ...(constraints !== undefined ? { constraints } : {}),
    ...(draft !== undefined ? { draft } : {}),
    ...(autoStart !== undefined ? { autoStart } : {}),
    ...(force !== undefined ? { force } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    ...(criteriaEvidence !== undefined ? { criteriaEvidence } : {}),
  };
}

function parseAttachmentBody(
  body: Record<string, unknown>,
): AttachmentUploadBody {
  const id = optionalString(body, "id");
  const name = requireString(body, "name", { nonEmpty: true });
  const mime = optionalString(body, "mime") ?? "application/octet-stream";
  const data = requireString(body, "data");
  return {
    ...(id !== undefined ? { id } : {}),
    name,
    mime,
    data,
  };
}

/** Handle `/api/sessions/:id/*` control and mutation endpoints. */
export async function handleSessionControlRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DaemonRouteDeps,
): Promise<boolean> {
  if ((req.method ?? "GET").toUpperCase() !== "POST") return false;
  const pathname = url.pathname;

  // POST /api/sessions/:id/commands/:name
  const commandMatch = SESSION_COMMAND_RE.exec(pathname);
  if (commandMatch) {
    const id = decodeSegment(commandMatch[1]);
    const name = decodeSegment(commandMatch[2]);
    const body = await readJsonBody(req);
    const args = optionalString(body, "args");
    const host = await deps.sessions.getOrOpen(id);
    const result = await host.runCommand(name, args);
    sendJson(res, 200, result);
    return true;
  }

  const subMatch = SESSION_SUBPATH_RE.exec(pathname);
  if (!subMatch) return false;

  const rawId = subMatch[1];
  const subpath = subMatch[2];

  switch (subpath) {
    case "model": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const provider = requireString(body, "provider", { nonEmpty: true });
      const model = requireString(body, "model", { nonEmpty: true });
      const host = await deps.sessions.getOrOpen(id);
      const session = await host.setModel(provider, model);
      sendJson(res, 200, { session });
      return true;
    }

    case "agent": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const rawName = body.name;
      if (rawName !== null && typeof rawName !== "string") {
        throw new DaemonHttpError(
          400,
          "invalid_request",
          'Field "name" must be a string or null',
        );
      }
      const host = await deps.sessions.getOrOpen(id);
      const session = await host.setAgent(rawName);
      sendJson(res, 200, { session });
      return true;
    }

    case "mode": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const mode = body.mode;
      if (mode !== "plan" && mode !== "yolo") {
        throw new DaemonHttpError(
          400,
          "invalid_request",
          'Field "mode" must be "plan" or "yolo"',
        );
      }
      const host = await deps.sessions.getOrOpen(id);
      const session = host.setMode(mode);
      sendJson(res, 200, { session });
      return true;
    }

    case "variant": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const variant = requireString(body, "variant", { nonEmpty: true });
      const host = await deps.sessions.getOrOpen(id);
      const session = host.setVariant(variant);
      sendJson(res, 200, { session });
      return true;
    }

    case "codemode": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const mode = body.mode;
      if (mode !== "direct" && mode !== "hybrid" && mode !== "execute") {
        throw new DaemonHttpError(
          400,
          "invalid_request",
          'Field "mode" must be "direct", "hybrid", or "execute"',
        );
      }
      const host = await deps.sessions.getOrOpen(id);
      const session = host.setCodeMode(mode);
      sendJson(res, 200, { session });
      return true;
    }

    case "bash-only": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const enabled = requireBoolean(body, "enabled");
      const host = await deps.sessions.getOrOpen(id);
      const session = host.setBashOnly(enabled);
      sendJson(res, 200, { session });
      return true;
    }

    case "goal": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const goalBody = parseGoalBody(body);
      const host = await deps.sessions.getOrOpen(id);
      const result = await host.goal(goalBody);
      sendJson(res, 200, result);
      return true;
    }

    case "compact": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const focus = optionalString(body, "focus");
      const host = await deps.sessions.getOrOpen(id);
      const result = await host.compact(focus);
      sendJson(res, 200, result);
      return true;
    }

    case "rewrite-prompt": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const draft = requireString(body, "draft", { nonEmpty: true });
      const host = await deps.sessions.getOrOpen(id);
      const result = await host.rewritePrompt(draft);
      sendJson(res, 200, result);
      return true;
    }

    case "btw": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const question = requireString(body, "question", { nonEmpty: true });
      const host = await deps.sessions.getOrOpen(id);
      const result = await host.btw(question);
      sendJson(res, 200, result);
      return true;
    }

    case "undo": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const keepFiles = optionalBoolean(body, "keepFiles");
      const host = await deps.sessions.getOrOpen(id);
      const result = await host.undo(
        keepFiles !== undefined ? { keepFiles } : undefined,
      );
      sendJson(res, 200, result);
      return true;
    }

    case "redo": {
      const id = decodeSegment(rawId);
      const host = await deps.sessions.getOrOpen(id);
      const result = await host.redo();
      sendJson(res, 200, result);
      return true;
    }

    case "tree/navigate": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const entryId = requireString(body, "entryId", { nonEmpty: true });
      const summarize = optionalBoolean(body, "summarize");
      const instructions = optionalString(body, "instructions");
      const host = await deps.sessions.getOrOpen(id);
      const session = await host.navigateTree({
        entryId,
        ...(summarize !== undefined ? { summarize } : {}),
        ...(instructions !== undefined ? { instructions } : {}),
      });
      sendJson(res, 200, { session });
      return true;
    }

    case "tree/label": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const entryId = requireString(body, "entryId", { nonEmpty: true });
      const label = requireString(body, "label");
      const host = await deps.sessions.getOrOpen(id);
      const session = await host.label(entryId, label);
      sendJson(res, 200, { session });
      return true;
    }

    case "fork": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const entryId = requireString(body, "entryId", { nonEmpty: true });
      const host = await deps.sessions.getOrOpen(id);
      const session = await host.fork(entryId);
      sendJson(res, 201, { session });
      return true;
    }

    case "clone": {
      const id = decodeSegment(rawId);
      const host = await deps.sessions.getOrOpen(id);
      const session = await host.clone();
      sendJson(res, 201, { session });
      return true;
    }

    case "workspace": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const path = requireString(body, "path", { nonEmpty: true });
      const host = await deps.sessions.getOrOpen(id);
      const session = await host.setWorkspace(path);
      sendJson(res, 200, { session });
      return true;
    }

    case "resume": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const from = optionalString(body, "from");
      const host = await deps.sessions.getOrOpen(id);
      const result = await host.resume(from);
      sendJson(res, 200, result);
      return true;
    }

    case "attachments": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req, MAX_ATTACHMENT_BODY_BYTES);
      const upload = parseAttachmentBody(body);
      const host = await deps.sessions.getOrOpen(id);
      const attachment = host.attachFile(upload);
      sendJson(res, 200, { attachment });
      return true;
    }

    case "attachments/remove": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const path = requireString(body, "path", { nonEmpty: true });
      const host = await deps.sessions.getOrOpen(id);
      host.removeAttachment(path);
      sendJson(res, 200, { ok: true });
      return true;
    }

    case "skill": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const name = requireString(body, "name", { nonEmpty: true });
      const extra = optionalString(body, "extra");
      const host = await deps.sessions.getOrOpen(id);
      const session = await host.loadSkill(name, extra);
      sendJson(res, 200, { session });
      return true;
    }

    case "diff": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      const stat = optionalBoolean(body, "stat");
      const path = optionalString(body, "path");
      const host = await deps.sessions.getOrOpen(id);
      const options =
        stat !== undefined || path !== undefined
          ? {
              ...(stat !== undefined ? { stat } : {}),
              ...(path !== undefined ? { path } : {}),
            }
          : undefined;
      const result = await host.diff(options);
      sendJson(res, 200, result);
      return true;
    }

    case "export": {
      const id = decodeSegment(rawId);
      const body = await readJsonBody(req);
      let format: "md" | "json" | "html" | undefined;
      if (body.format !== undefined) {
        if (
          typeof body.format !== "string" ||
          !VALID_EXPORT_FORMATS.has(body.format)
        ) {
          throw new DaemonHttpError(
            400,
            "invalid_request",
            'Field "format" must be "md", "json", or "html"',
          );
        }
        format = body.format as "md" | "json" | "html";
      }
      const redact = optionalBoolean(body, "redact");
      const force = optionalBoolean(body, "force");
      const host = await deps.sessions.getOrOpen(id);
      const options =
        format !== undefined || redact !== undefined || force !== undefined
          ? {
              ...(format !== undefined ? { format } : {}),
              ...(redact !== undefined ? { redact } : {}),
              ...(force !== undefined ? { force } : {}),
            }
          : undefined;
      const result = host.exportSession(options);
      sendJson(res, 200, result);
      return true;
    }

    default:
      return false;
  }
}
