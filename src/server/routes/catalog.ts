import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DaemonHttpError,
  type DaemonRouteDeps,
  type SessionHostLike,
} from "../interfaces.js";
import {
  decodeSegment,
  optionalString,
  parseBooleanQuery,
  readJsonBody,
  requireBoolean,
  requireString,
  sendJson,
} from "../http.js";

const MCP_ENABLED_RE = /^\/api\/mcp\/([^/]+)\/enabled$/;
const MCP_RECONNECT_RE = /^\/api\/mcp\/([^/]+)\/reconnect$/;
const TOOL_ENABLED_RE = /^\/api\/tools\/([^/]+)\/enabled$/;
const SUBAGENT_TRANSCRIPT_RE = /^\/api\/subagents\/([^/]+)\/transcript$/;
const SUBAGENT_STOP_RE = /^\/api\/subagents\/([^/]+)\/stop$/;

const VALID_TRUST_DECISIONS = new Set(["allow", "deny", "reset"]);

function mostRecentOpenSession(
  deps: DaemonRouteDeps,
): SessionHostLike | undefined {
  const open = deps.sessions.allOpen();
  if (open.length === 0) return undefined;
  return open.reduce((best, candidate) =>
    candidate.lastActiveAt > best.lastActiveAt ? candidate : best,
  );
}

/** Handle catalog, provider, MCP, extension, workspace, diagnostics, tools, LSP, and subagent routes. */
export async function handleCatalogRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DaemonRouteDeps,
): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  if (method === "GET") {
    switch (pathname) {
      case "/api/models": {
        const workspace = url.searchParams.get("workspace") || undefined;
        const refresh = parseBooleanQuery(url.searchParams.get("refresh"));
        const models = await deps.listModels(workspace, refresh);
        sendJson(res, 200, { models });
        return true;
      }

      case "/api/providers": {
        const providers = deps.listProviders();
        sendJson(res, 200, { providers });
        return true;
      }

      case "/api/agents": {
        const workspace = url.searchParams.get("workspace") || undefined;
        const agents = deps.listAgents(workspace);
        sendJson(res, 200, { agents });
        return true;
      }

      case "/api/skills": {
        const workspace = url.searchParams.get("workspace") || undefined;
        const skills = deps.listSkills(workspace);
        sendJson(res, 200, { skills });
        return true;
      }

      case "/api/commands": {
        const workspace = url.searchParams.get("workspace") || undefined;
        const catalog = await deps.listCommands(workspace);
        sendJson(res, 200, catalog);
        return true;
      }

      case "/api/mcp": {
        const servers = deps.listMcp();
        sendJson(res, 200, { servers });
        return true;
      }

      case "/api/mcp/prompts": {
        const prompts = deps.listMcpPrompts?.() ?? [];
        sendJson(res, 200, { prompts });
        return true;
      }

      case "/api/extensions": {
        const workspace = url.searchParams.get("workspace") || undefined;
        const format = url.searchParams.get("format") || undefined;
        const result = await deps.extensionsReport(workspace, format);
        sendJson(res, 200, result);
        return true;
      }

      case "/api/doctor": {
        const sessionId = url.searchParams.get("sessionId") || undefined;
        const text = await deps.doctor(sessionId);
        sendJson(res, 200, { text });
        return true;
      }

      case "/api/directories": {
        const path = url.searchParams.get("path") || undefined;
        const listing = deps.browseDirectories(path);
        sendJson(res, 200, { listing });
        return true;
      }

      case "/api/usage": {
        const breakdown = deps.usageBreakdown();
        sendJson(res, 200, { breakdown });
        return true;
      }

      case "/api/tools": {
        const sessionId = url.searchParams.get("sessionId") || undefined;
        if (sessionId) {
          const host = await deps.sessions.getOrOpen(sessionId);
          sendJson(res, 200, host.toolsStatus());
          return true;
        }
        const host = mostRecentOpenSession(deps);
        sendJson(
          res,
          200,
          host ? host.toolsStatus() : { entries: [], disabledCount: 0 },
        );
        return true;
      }

      case "/api/lsp": {
        sendJson(res, 200, { enabled: deps.lspStatus() });
        return true;
      }

      case "/api/subagents": {
        const sessionId = url.searchParams.get("sessionId") || undefined;
        if (sessionId) {
          const host = await deps.sessions.getOrOpen(sessionId);
          sendJson(res, 200, { subagents: host.subagents() });
          return true;
        }
        const subagents = deps.sessions
          .allOpen()
          .flatMap((host) => host.subagents());
        sendJson(res, 200, { subagents });
        return true;
      }

      default:
        break;
    }

    // GET /api/subagents/:taskId/transcript?sessionId=
    const transcriptMatch = SUBAGENT_TRANSCRIPT_RE.exec(pathname);
    if (transcriptMatch) {
      const taskId = decodeSegment(transcriptMatch[1]);
      const sessionId = url.searchParams.get("sessionId") || undefined;
      if (sessionId) {
        const host = await deps.sessions.getOrOpen(sessionId);
        const transcript = host.subagentsTranscript(taskId);
        if (!transcript) {
          throw new DaemonHttpError(
            404,
            "not_found",
            `Subagent transcript not found: ${taskId}`,
          );
        }
        sendJson(res, 200, { transcript });
        return true;
      }
      const open = [...deps.sessions.allOpen()].sort(
        (a, b) => b.lastActiveAt - a.lastActiveAt,
      );
      for (const host of open) {
        const transcript = host.subagentsTranscript(taskId);
        if (transcript) {
          sendJson(res, 200, { transcript });
          return true;
        }
      }
      throw new DaemonHttpError(
        404,
        "not_found",
        `Subagent transcript not found: ${taskId}`,
      );
    }

    return false;
  }

  if (method !== "POST") return false;

  switch (pathname) {
    case "/api/providers/connect": {
      const body = await readJsonBody(req);
      const id = requireString(body, "id", { nonEmpty: true });
      const apiKey = optionalString(body, "apiKey");
      const result = await deps.connectProvider(id, apiKey);
      sendJson(res, 200, result);
      return true;
    }

    case "/api/extensions/reload": {
      await deps.reloadExtensions();
      sendJson(res, 200, { ok: true });
      return true;
    }

    case "/api/workspaces/trust": {
      const body = await readJsonBody(req);
      const workspace = requireString(body, "workspace", { nonEmpty: true });
      const decision = body.decision;
      if (
        typeof decision !== "string" ||
        !VALID_TRUST_DECISIONS.has(decision)
      ) {
        throw new DaemonHttpError(
          400,
          "invalid_request",
          'Field "decision" must be "allow", "deny", or "reset"',
        );
      }
      await deps.trustWorkspace(
        workspace,
        decision as "allow" | "deny" | "reset",
      );
      sendJson(res, 200, { ok: true });
      return true;
    }

    case "/api/workspace/pick": {
      const path = await deps.pickWorkspace();
      sendJson(res, 200, { path });
      return true;
    }

    case "/api/mcp/prompts/invoke": {
      const body = await readJsonBody(req);
      const server = requireString(body, "server");
      const name = requireString(body, "name");
      const args = optionalString(body, "args") ?? "";
      if (!deps.invokeMcpPrompt) {
        throw new DaemonHttpError(
          404,
          "not_found",
          "MCP prompt invocation is not available",
        );
      }
      const text = await deps.invokeMcpPrompt(server, name, args);
      sendJson(res, 200, { text });
      return true;
    }

    case "/api/telemetry": {
      const body = await readJsonBody(req);
      const args = requireString(body, "args");
      const lines = await deps.runTelemetry(args);
      sendJson(res, 200, { lines });
      return true;
    }

    case "/api/lsp": {
      const body = await readJsonBody(req);
      const enabled = requireBoolean(body, "enabled");
      if (deps.sessions.allOpen().some((host) => host.running)) {
        throw new DaemonHttpError(
          409,
          "turn_running",
          "cannot change LSP while a turn is running",
        );
      }
      const next = await deps.setLspEnabled(enabled);
      sendJson(res, 200, { enabled: next });
      return true;
    }

    case "/api/subagents/stop": {
      const sessionId = url.searchParams.get("sessionId") || undefined;
      if (sessionId) {
        const host = await deps.sessions.getOrOpen(sessionId);
        host.stopSubagents();
      } else {
        for (const host of deps.sessions.allOpen()) {
          host.stopSubagents();
        }
      }
      sendJson(res, 200, { ok: true });
      return true;
    }

    default:
      break;
  }

  // POST /api/mcp/:name/enabled
  const mcpEnabledMatch = MCP_ENABLED_RE.exec(pathname);
  if (mcpEnabledMatch) {
    const name = decodeSegment(mcpEnabledMatch[1]);
    const body = await readJsonBody(req);
    const enabled = requireBoolean(body, "enabled");
    const servers = await deps.setMcpEnabled(name, enabled);
    sendJson(res, 200, { servers });
    return true;
  }

  // POST /api/mcp/:name/reconnect
  const mcpReconnectMatch = MCP_RECONNECT_RE.exec(pathname);
  if (mcpReconnectMatch) {
    const name = decodeSegment(mcpReconnectMatch[1]);
    const servers = await deps.reconnectMcp(name);
    sendJson(res, 200, { servers });
    return true;
  }

  // POST /api/tools/:name/enabled
  const toolEnabledMatch = TOOL_ENABLED_RE.exec(pathname);
  if (toolEnabledMatch) {
    const name = decodeSegment(toolEnabledMatch[1]);
    const body = await readJsonBody(req);
    const enabled = requireBoolean(body, "enabled");
    const bodySessionId = optionalString(body, "sessionId");
    const sessionId =
      bodySessionId || url.searchParams.get("sessionId") || undefined;
    const host = sessionId
      ? await deps.sessions.getOrOpen(sessionId)
      : mostRecentOpenSession(deps);
    if (!host) {
      throw new DaemonHttpError(404, "not_found", "No active session found");
    }
    const snapshot = host.setToolEnabled(name, enabled);
    sendJson(res, 200, snapshot);
    return true;
  }

  // POST /api/subagents/:taskId/stop?sessionId=
  const subagentStopMatch = SUBAGENT_STOP_RE.exec(pathname);
  if (subagentStopMatch) {
    const taskId = decodeSegment(subagentStopMatch[1]);
    const sessionId = url.searchParams.get("sessionId") || undefined;
    if (sessionId) {
      const host = await deps.sessions.getOrOpen(sessionId);
      host.stopSubagent(taskId);
    } else {
      const open = deps.sessions.allOpen();
      const matching = open.find((host) =>
        host.subagents().some((view) => view.id === taskId),
      );
      if (matching) {
        matching.stopSubagent(taskId);
      } else {
        for (const host of open) {
          host.stopSubagent(taskId);
        }
      }
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}
