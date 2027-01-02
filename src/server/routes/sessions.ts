import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApprovalDecision } from "../../runtime/approvals.js";
import { DaemonHttpError, type DaemonRouteDeps } from "../interfaces.js";
import type { CreateSessionBody } from "../protocol.js";
import {
  decodeSegment,
  optionalBoolean,
  optionalFiniteNumber,
  optionalString,
  optionalStringArray,
  readJsonBody,
  requireString,
  sendApiError,
  sendJson,
} from "../http.js";

const SESSION_ID_RE = /^\/api\/sessions\/([^/]+)$/;
const SESSION_EVENTS_RE = /^\/api\/sessions\/([^/]+)\/events$/;
const SESSION_TREE_RE = /^\/api\/sessions\/([^/]+)\/tree$/;
const SESSION_INPUT_RE = /^\/api\/sessions\/([^/]+)\/input$/;
const SESSION_EDIT_LAST_PROMPT_RE =
  /^\/api\/sessions\/([^/]+)\/edit-last-prompt$/;
const SESSION_RECALL_RE = /^\/api\/sessions\/([^/]+)\/recall$/;
const SESSION_STOP_RE = /^\/api\/sessions\/([^/]+)\/stop$/;
const SESSION_HANDOFF_SHELLS_RE = /^\/api\/sessions\/([^/]+)\/handoff-shells$/;
const SESSION_APPROVAL_RE =
  /^\/api\/sessions\/([^/]+)\/approvals\/([^/]+)$/;
const SESSION_QUESTION_RE =
  /^\/api\/sessions\/([^/]+)\/questions\/([^/]+)$/;
const SESSION_EXTENSION_UI_RE =
  /^\/api\/sessions\/([^/]+)\/extension-ui\/([^/]+)$/;

const VALID_APPROVAL_DECISIONS = new Set<ApprovalDecision>([
  "approve",
  "deny",
  "trust-session",
]);

function parseCreateSessionBody(
  body: Record<string, unknown>,
): CreateSessionBody {
  const input: CreateSessionBody = {};
  const id = optionalString(body, "id");
  if (id !== undefined) input.id = id;
  const workspace = optionalString(body, "workspace");
  if (workspace !== undefined) input.workspace = workspace;
  const title = optionalString(body, "title");
  if (title !== undefined) input.title = title;
  const provider = optionalString(body, "provider");
  if (provider !== undefined) input.provider = provider;
  const model = optionalString(body, "model");
  if (model !== undefined) input.model = model;
  const variant = optionalString(body, "variant");
  if (variant !== undefined) input.variant = variant;

  if (body.mode !== undefined) {
    if (body.mode !== "plan" && body.mode !== "yolo") {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        'Field "mode" must be "plan" or "yolo"',
      );
    }
    input.mode = body.mode;
  }

  const agent = optionalString(body, "agent");
  if (agent !== undefined) input.agent = agent;
  const tools = optionalStringArray(body, "tools");
  if (tools !== undefined) input.tools = tools;
  const noTools = optionalBoolean(body, "noTools");
  if (noTools !== undefined) input.noTools = noTools;
  const appendSystemPrompt = optionalString(body, "appendSystemPrompt");
  if (appendSystemPrompt !== undefined) {
    input.appendSystemPrompt = appendSystemPrompt;
  }
  const timeBudgetSec = optionalFiniteNumber(body, "timeBudgetSec");
  if (timeBudgetSec !== undefined) {
    if (timeBudgetSec < 0) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        'Field "timeBudgetSec" must be non-negative',
      );
    }
    input.timeBudgetSec = timeBudgetSec;
  }
  const ephemeral = optionalBoolean(body, "ephemeral");
  if (ephemeral !== undefined) input.ephemeral = ephemeral;

  if (body.extensions !== undefined) {
    if (
      typeof body.extensions !== "object" ||
      body.extensions === null ||
      Array.isArray(body.extensions)
    ) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        'Field "extensions" must be an object',
      );
    }
    const extObj = body.extensions as Record<string, unknown>;
    const ext: NonNullable<CreateSessionBody["extensions"]> = {};
    const paths = optionalStringArray(extObj, "paths");
    if (paths !== undefined) ext.paths = paths;
    const npm = optionalStringArray(extObj, "npm");
    if (npm !== undefined) ext.npm = npm;
    const git = optionalStringArray(extObj, "git");
    if (git !== undefined) ext.git = git;
    input.extensions = ext;
  }

  return input;
}

function parseQuestionAnswers(value: unknown): string[][] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new DaemonHttpError(
      400,
      "invalid_request",
      'Field "answers" must be an array of string arrays',
    );
  }
  const answers: string[][] = [];
  for (const row of value) {
    if (!Array.isArray(row) || row.some((cell) => typeof cell !== "string")) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        'Field "answers" must be an array of string arrays',
      );
    }
    answers.push(row.slice());
  }
  return answers;
}

/** Handle `/api/sessions` CRUD, events/tree, prompt input, stop, and interactive replies. */
export async function handleSessionRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DaemonRouteDeps,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  // GET /api/sessions
  if (method === "GET" && pathname === "/api/sessions") {
    const workspace = url.searchParams.get("workspace") || undefined;
    const query = url.searchParams.get("query") || undefined;
    const sessions = deps.sessions.list(workspace, query);
    sendJson(res, 200, { sessions });
    return true;
  }

  // POST /api/sessions
  if (method === "POST" && pathname === "/api/sessions") {
    const body = await readJsonBody(req);
    const input = parseCreateSessionBody(body);
    const { host, created } = await deps.sessions.create(input);
    sendJson(res, created ? 201 : 200, { session: host.info() });
    return true;
  }

  // /api/sessions/:id (GET, PATCH, DELETE)
  const idMatch = SESSION_ID_RE.exec(pathname);
  if (idMatch) {
    const id = decodeSegment(idMatch[1]);
    if (method === "GET") {
      const host = await deps.sessions.getOrOpen(id);
      sendJson(res, 200, host.getWithReplay());
      return true;
    }
    if (method === "PATCH") {
      const body = await readJsonBody(req);
      const title = requireString(body, "title", { nonEmpty: true });
      const host = await deps.sessions.getOrOpen(id);
      const session = await host.rename(title);
      sendJson(res, 200, { session });
      return true;
    }
    if (method === "DELETE") {
      const deleted = await deps.sessions.delete(id);
      sendJson(res, 200, { deleted });
      return true;
    }
    return false;
  }

  // GET /api/sessions/:id/events
  if (method === "GET") {
    const eventsMatch = SESSION_EVENTS_RE.exec(pathname);
    if (eventsMatch) {
      const id = decodeSegment(eventsMatch[1]);
      const host = await deps.sessions.getOrOpen(id);
      sendJson(res, 200, { events: host.history() });
      return true;
    }

    const treeMatch = SESSION_TREE_RE.exec(pathname);
    if (treeMatch) {
      const id = decodeSegment(treeMatch[1]);
      const host = await deps.sessions.getOrOpen(id);
      sendJson(res, 200, host.tree());
      return true;
    }

    return false;
  }

  if (method !== "POST") return false;

  // POST /api/sessions/:id/input
  const inputMatch = SESSION_INPUT_RE.exec(pathname);
  if (inputMatch) {
    const id = decodeSegment(inputMatch[1]);
    const body = await readJsonBody(req);
    const text = requireString(body, "text");
    const steer = optionalBoolean(body, "steer");
    const allowEmpty = optionalBoolean(body, "allowEmpty");
    const host = await deps.sessions.getOrOpen(id);
    const result = await host.input({
      text,
      ...(steer !== undefined ? { steer } : {}),
      ...(allowEmpty === true ? { allowEmpty: true } : {}),
    });
    sendJson(res, 200, result);
    return true;
  }

  // POST /api/sessions/:id/handoff-shells
  const handoffShellsMatch = SESSION_HANDOFF_SHELLS_RE.exec(pathname);
  if (handoffShellsMatch) {
    const id = decodeSegment(handoffShellsMatch[1]);
    const host = await deps.sessions.getOrOpen(id);
    const outcome = host.handoffForegroundShells?.() ?? {
      backgrounded: 0,
      failed: 0,
    };
    sendJson(res, 200, outcome);
    return true;
  }

  // POST /api/sessions/:id/edit-last-prompt
  const editMatch = SESSION_EDIT_LAST_PROMPT_RE.exec(pathname);
  if (editMatch) {
    const id = decodeSegment(editMatch[1]);
    const body = await readJsonBody(req);
    const text = requireString(body, "text", { nonEmpty: true });
    const host = await deps.sessions.getOrOpen(id);
    const session = await host.editLastPrompt(text);
    sendJson(res, 200, { session });
    return true;
  }

  // POST /api/sessions/:id/recall
  const recallMatch = SESSION_RECALL_RE.exec(pathname);
  if (recallMatch) {
    const id = decodeSegment(recallMatch[1]);
    const body = await readJsonBody(req);
    const text = optionalString(body, "text");
    const host = await deps.sessions.getOrOpen(id);
    const recalled = host.recall(text);
    if (!recalled) {
      sendApiError(res, 404, "not_found", "No queued input to recall");
      return true;
    }
    sendJson(res, 200, { text: recalled.text });
    return true;
  }

  // POST /api/sessions/:id/stop
  const stopMatch = SESSION_STOP_RE.exec(pathname);
  if (stopMatch) {
    const id = decodeSegment(stopMatch[1]);
    const host = await deps.sessions.getOrOpen(id);
    const result = await host.stop();
    sendJson(res, 200, result);
    return true;
  }

  // POST /api/sessions/:id/approvals/:requestId
  const approvalMatch = SESSION_APPROVAL_RE.exec(pathname);
  if (approvalMatch) {
    const id = decodeSegment(approvalMatch[1]);
    const requestId = decodeSegment(approvalMatch[2]);
    const body = await readJsonBody(req);
    const decision = body.decision;
    if (
      typeof decision !== "string" ||
      !VALID_APPROVAL_DECISIONS.has(decision as ApprovalDecision)
    ) {
      throw new DaemonHttpError(
        400,
        "invalid_request",
        'Field "decision" must be "approve", "deny", or "trust-session"',
      );
    }
    const turnId = optionalString(body, "turnId");
    const host = await deps.sessions.getOrOpen(id);
    host.answerApproval(requestId, decision as ApprovalDecision, turnId);
    sendJson(res, 200, { ok: true });
    return true;
  }

  // POST /api/sessions/:id/questions/:requestId
  const questionMatch = SESSION_QUESTION_RE.exec(pathname);
  if (questionMatch) {
    const id = decodeSegment(questionMatch[1]);
    const requestId = decodeSegment(questionMatch[2]);
    const body = await readJsonBody(req);
    const answers = parseQuestionAnswers(body.answers);
    const dismiss = optionalBoolean(body, "dismiss");
    const message = optionalString(body, "message");
    const host = await deps.sessions.getOrOpen(id);
    host.answerQuestion(requestId, {
      ...(answers !== undefined ? { answers } : {}),
      ...(dismiss !== undefined ? { dismiss } : {}),
      ...(message !== undefined ? { message } : {}),
    });
    sendJson(res, 200, { ok: true });
    return true;
  }

  // POST /api/sessions/:id/extension-ui/:requestId
  const extUiMatch = SESSION_EXTENSION_UI_RE.exec(pathname);
  if (extUiMatch) {
    const id = decodeSegment(extUiMatch[1]);
    const requestId = decodeSegment(extUiMatch[2]);
    const body = await readJsonBody(req);
    const cancelled = optionalBoolean(body, "cancelled");
    const host = await deps.sessions.getOrOpen(id);
    host.answerExtensionUi(requestId, {
      ...("value" in body ? { value: body.value } : {}),
      ...(cancelled !== undefined ? { cancelled } : {}),
    });
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}
