// Browser transport for the Atom-lite daemon HTTP JSON + SSE protocol.
//
// Translates the legacy browser message vocabulary used by web/app.js and its
// workbench panes onto the daemon's REST endpoints and /api/event SSE stream.

const decoder = new TextDecoder();

const SSE_EVENT_TYPES = [
  "server.connected",
  "session.created",
  "session.updated",
  "session.deleted",
  "session.event",
  "turn.started",
  "turn.stopping",
  "turn.completed",
  "input.accepted",
  "input.queued",
  "input.recalled",
  "input.recall_failed",
  "agent.event",
  "message.end",
  "approval.requested",
  "approval.resolved",
  "question.requested",
  "question.resolved",
  "extension.ui.requested",
  "extension.ui.resolved",
  "extension.notice",
  "terminal.started",
  "terminal.attached",
  "terminal.output",
  "terminal.replay_complete",
  "terminal.resized",
  "terminal.controller_changed",
  "terminal.exited",
  "subagents",
  "subagents_transcript",
  "tools",
  "notice",
  "error",
];

function fallbackRandomUUID() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const part = () => Math.random().toString(16).slice(2, 10).padStart(8, "0");
  return `${part()}-${part().slice(0, 4)}-4${part().slice(1, 4)}-a${part().slice(1, 4)}-${part()}${part().slice(0, 4)}`;
}

async function readJsonBody(response) {
  if (!response || response.status === 204) return undefined;
  if (typeof response.text === "function") {
    const raw = await response.text();
    if (!raw) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (typeof response.json === "function") {
    try {
      return await response.json();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function extractList(payload, key) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload[key])) return payload[key];
  return [];
}

function extractMcpServers(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.servers)) return payload.servers;
  if (payload && Array.isArray(payload.mcp)) return payload.mcp;
  return [];
}

function extractEvents(payload) {
  return extractList(payload, "events");
}

function normalizeHeaders(input) {
  const out = {};
  if (!input) return out;
  if (typeof input.forEach === "function") {
    input.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(input)) {
    for (const [key, value] of input) out[key] = value;
    return out;
  }
  return { ...input };
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

/**
 * Decode a legacy binary terminal input frame:
 * [type=1][cols u16BE][rows u16BE][idLen u16BE][id UTF-8][data UTF-8]
 */
export function decodeTerminalInputFrame(frame) {
  let bytes;
  if (frame instanceof Uint8Array) {
    bytes = frame;
  } else if (ArrayBuffer.isView(frame)) {
    bytes = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength);
  } else if (frame instanceof ArrayBuffer) {
    bytes = new Uint8Array(frame);
  } else {
    return null;
  }
  if (bytes.byteLength < 7 || bytes[0] !== 1) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cols = view.getUint16(1, false);
  const rows = view.getUint16(3, false);
  const idLen = view.getUint16(5, false);
  if (idLen === 0 || 7 + idLen > bytes.byteLength) return null;
  const id = decoder.decode(bytes.subarray(7, 7 + idLen));
  const data = decoder.decode(bytes.subarray(7 + idLen));
  return { id, cols, rows, data };
}

/**
 * Translate a daemon SSE event (type + payload data) into a browser message
 * handled by web/app.js and workbench panes, or null when ignored.
 */
export function translateSseEvent(type, data, sessionId) {
  if (!data || typeof data !== "object") return null;
  switch (type) {
    case "agent.event":
      return { type: "event", event: data.event };
    case "turn.started":
      return { type: "turn_start", turnId: data.turnId };
    case "turn.stopping":
      return { type: "turn_stopping" };
    case "turn.completed":
      return {
        type: "turn_end",
        stopped: data.outcome === "aborted",
        elapsedMs: data.elapsedMs,
        outputTokens: data.outputTokens,
        modelMs: data.modelMs,
        thinkingMs: data.thinkingMs,
        modelCalls: data.modelCalls,
        promptTokens: data.promptTokens,
        cachedInputTokens: data.cachedInputTokens,
      };
    case "input.accepted":
      return { type: "user_input", text: data.text };
    case "input.queued":
      return { type: "input_queued", text: data.text, steer: data.steer };
    case "input.recalled":
      return { type: "input_recalled", text: data.text };
    case "input.recall_failed":
      return { type: "input_recall_failed", text: data.text };
    case "approval.requested":
      return {
        type: "approval_request",
        id: data.id,
        turnId: data.turnId,
        request: data.request,
      };
    case "approval.resolved":
      return {
        type: "approval_resolved",
        id: data.id,
        decision: data.decision,
      };
    case "question.requested":
      return {
        type: "question_request",
        id: data.id,
        turnId: data.turnId,
        questions: data.questions,
      };
    case "question.resolved":
      return { type: "question_resolved", id: data.id };
    case "terminal.started":
      return { type: "terminal_started", id: data.id };
    case "terminal.attached":
      return {
        type: "terminal_attached",
        id: data.id,
        role: data.role,
        cols: data.cols,
        rows: data.rows,
        replayFrom: data.replayFrom,
        capped: data.capped,
      };
    case "terminal.output":
      return {
        type: "terminal_output",
        id: data.id,
        data: data.data,
        cursor: data.cursor,
      };
    case "terminal.replay_complete":
      return { type: "terminal_replay_complete", id: data.id };
    case "terminal.resized":
      return {
        type: "terminal_resized",
        id: data.id,
        cols: data.cols,
        rows: data.rows,
      };
    case "terminal.controller_changed":
      return {
        type: "terminal_controller_changed",
        id: data.id,
        attachmentId: data.attachmentId,
      };
    case "terminal.exited":
      return { type: "terminal_exited", id: data.id, code: data.code };
    case "subagents":
      return {
        type: "subagents",
        subagents: data.subagents,
        ...(sessionId ? { sessionId } : {}),
      };
    case "subagents_transcript":
      return {
        type: "subagents_transcript",
        taskId: data.taskId,
        ...(sessionId ? { sessionId } : {}),
        transcript: data.transcript,
      };
    case "tools":
      return {
        type: "tools",
        entries: data.entries,
        disabledCount: data.disabledCount,
        noTools: data.noTools,
      };
    case "notice":
    case "extension.notice":
      return { type: "notice", message: data.message };
    case "error":
      return data.id !== undefined
        ? { type: "error", message: data.message, id: data.id }
        : { type: "error", message: data.message };
    case "extension.ui.requested":
    case "extension.ui.resolved":
      // Ignored in browser clients per ADR 0025.
      return null;
    default:
      return null;
  }
}

export function createDaemonTransport(options = {}) {
  const token = options.token ?? "";
  const onMessage = options.onMessage ?? (() => {});
  const onConnectionState = options.onConnectionState ?? null;
  const fetchImpl =
    options.fetchImpl ??
    ((...args) => globalThis.fetch.apply(globalThis, args));
  const EventSourceImpl = options.EventSourceImpl ?? globalThis.EventSource;
  const locationSearch =
    options.locationSearch ?? globalThis.location?.search ?? "";
  const randomUUID = options.randomUUID ?? fallbackRandomUUID;
  const baseUrl = options.baseUrl ?? "";
  const reconnectDelayMs = options.reconnectDelayMs ?? 1000;

  const subscriberId = randomUUID();
  const terminalAttachments = new Map();
  const terminalWriteQueues = new Map();
  const pendingBtw = new Map();

  let currentSessionId = null;
  let currentWorkspace = "";
  let currentSession = null;
  let modelsCache = [];
  let agentsCache = [];
  let eventSource = null;
  let reconnectTimer = null;
  let connected = false;
  let closed = false;
  let suppressNextSseRecallCount = 0;
  let suppressNextSseRecallFailCount = 0;

  const emit = (message) => {
    if (!closed && message) onMessage(message);
  };

  const setConnectionState = (state) => {
    connected = state === "connected";
    if (!closed) onConnectionState?.(state);
  };

  async function apiFetch(path, init = {}) {
    const method = (init.method || "GET").toUpperCase();
    const headers = normalizeHeaders(init.headers);
    if (token) {
      if (!hasHeader(headers, "authorization")) {
        headers["Authorization"] = `Bearer ${token}`;
      }
      if (!hasHeader(headers, "x-atom-lite-token")) {
        headers["x-atom-lite-token"] = token;
      }
    }
    if (!hasHeader(headers, "accept")) {
      headers["Accept"] = "application/json";
    }
    let body = init.body;
    if (
      body !== undefined &&
      typeof body !== "string" &&
      !(body instanceof Uint8Array) &&
      !(body instanceof ArrayBuffer)
    ) {
      body = JSON.stringify(body);
    }
    if (
      (body !== undefined || (method !== "GET" && method !== "HEAD")) &&
      !hasHeader(headers, "content-type")
    ) {
      headers["Content-Type"] = "application/json";
    }

    const response = await fetchImpl(`${baseUrl}${path}`, {
      ...init,
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });

    const parsed = await readJsonBody(response);
    if (!response.ok) {
      const code =
        parsed?.error?.code ?? parsed?.code ?? `http_${response.status}`;
      const message =
        parsed?.error?.message ??
        parsed?.message ??
        (typeof parsed === "string" && parsed.trim() ? parsed.trim() : null) ??
        response.statusText ??
        `Request failed (${response.status})`;
      const error = new Error(message);
      error.status = response.status;
      error.code = code;
      if (parsed?.error?.action) error.action = parsed.error.action;
      throw error;
    }
    return parsed;
  }

  function dispatchPending(session) {
    const approvals = session?.pending?.approvals;
    if (Array.isArray(approvals)) {
      for (const item of approvals) {
        emit({
          type: "approval_request",
          id: item.id,
          turnId: item.turnId,
          request: item.request,
        });
      }
    }
    const questions = session?.pending?.questions;
    if (Array.isArray(questions)) {
      for (const item of questions) {
        emit({
          type: "question_request",
          id: item.id,
          turnId: item.turnId,
          questions: item.questions,
        });
      }
    }
    // session.pending.extensionUi is intentionally ignored per ADR 0025.
  }

  function emitReplay(replay) {
    if (!replay) return;
    emit({
      type: "replay",
      turnId: replay.turnId,
      prompts: replay.prompts ?? [],
      events: replay.events ?? [],
      truncated: Boolean(replay.truncated),
    });
  }

  async function refreshSubagents(sid = currentSessionId) {
    if (!sid) return;
    const requestSessionId = sid;
    try {
      const res = await apiFetch(
        `/api/subagents?sessionId=${encodeURIComponent(requestSessionId)}`,
      );
      if (closed || currentSessionId !== requestSessionId) return;
      emit({
        type: "subagents",
        sessionId: requestSessionId,
        subagents: extractList(res, "subagents"),
      });
    } catch (err) {
      if (!closed && currentSessionId === requestSessionId) {
        emit({ type: "error", message: err?.message ?? String(err) });
      }
    }
  }

  async function resyncCurrentSession() {
    const sid = currentSessionId;
    if (!sid || closed) return;
    try {
      const [sessionResp, eventsResp] = await Promise.all([
        apiFetch(`/api/sessions/${encodeURIComponent(sid)}`),
        apiFetch(`/api/sessions/${encodeURIComponent(sid)}/events`),
      ]);
      if (closed || currentSessionId !== sid) return;
      const session = sessionResp?.session ?? sessionResp;
      const replay = sessionResp?.replay ?? null;
      const history = extractEvents(eventsResp);
      currentSession = session;
      if (session?.workspace) currentWorkspace = session.workspace;
      emit({
        type: "session_changed",
        sessionId: session.id,
        workspace: currentWorkspace,
        history,
        goal: session.goal ?? null,
        compacting: Boolean(session.compacting),
        context: session.context ?? {},
        ...(session.contextDetails
          ? { contextDetails: session.contextDetails }
          : {}),
      });
      emitReplay(replay);
      dispatchPending(session);
      await refreshSubagents(sid);
    } catch (err) {
      if (!closed && currentSessionId === sid) {
        emit({ type: "error", message: err?.message ?? String(err) });
      }
    }
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer || !currentSessionId) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (closed || !currentSessionId) return;
      openEventStream(currentSessionId, { triggerResyncOnConnect: true });
    }, reconnectDelayMs);
  }

  function parseSsePayload(namedEvent, rawEvent) {
    let parsed;
    try {
      parsed =
        typeof rawEvent?.data === "string"
          ? JSON.parse(rawEvent.data)
          : rawEvent?.data;
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    // Unwrap DaemonEvent envelope { id, type, sessionId, data, timestamp } when present.
    if (
      typeof parsed.type === "string" &&
      parsed.data !== null &&
      typeof parsed.data === "object"
    ) {
      return {
        type: namedEvent || parsed.type,
        data: parsed.data,
        sessionId: parsed.sessionId ?? parsed.data.sessionId,
      };
    }
    return {
      type: namedEvent || parsed.type,
      data: parsed,
      sessionId: parsed.sessionId,
    };
  }

  function openEventStream(sessionId, { triggerResyncOnConnect = false } = {}) {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (eventSource) {
      try {
        eventSource.close?.();
      } catch {
        /* ignore close errors */
      }
      eventSource = null;
    }
    if (closed || !sessionId || !EventSourceImpl) return;

    const url = `${baseUrl}/api/event?token=${encodeURIComponent(token)}&sessionId=${encodeURIComponent(sessionId)}&subscriberId=${encodeURIComponent(subscriberId)}`;
    const es = new EventSourceImpl(url);
    eventSource = es;
    let seenConnected = triggerResyncOnConnect;

    const handleRawEvent = (namedEvent, rawEvent) => {
      if (es !== eventSource || closed) return;
      const envelope = parseSsePayload(namedEvent, rawEvent);
      if (!envelope || !envelope.type) return;

      if (envelope.type === "server.connected") {
        setConnectionState("connected");
        if (seenConnected) {
          void resyncCurrentSession();
        } else {
          seenConnected = true;
        }
        return;
      }

      if (envelope.type === "session.updated") {
        const updated = envelope.data?.session;
        if (updated && updated.id === currentSessionId) {
          const prev = currentSession;
          currentSession = updated;
          if (updated.workspace) currentWorkspace = updated.workspace;
          if (prev) {
            if (Boolean(prev.compacting) !== Boolean(updated.compacting)) {
              emit({
                type: "compaction_state",
                compacting: Boolean(updated.compacting),
              });
            }
            if (
              prev.provider !== updated.provider ||
              prev.model !== updated.model
            ) {
              emit({
                type: "model_changed",
                provider: updated.provider,
                model: updated.model,
                variant: updated.variant,
              });
            }
            if (prev.agent !== updated.agent) {
              emit({
                type: "agent_changed",
                agent: updated.agent,
              });
            }
            if (
              prev.mode !== updated.mode ||
              prev.variant !== updated.variant
            ) {
              emit({
                type: "runtime_state",
                mode: updated.mode,
                variant: updated.variant,
                effort: updated.variant,
              });
            }
          }
        }
        return;
      }

      if (
        envelope.type === "input.recalled" &&
        suppressNextSseRecallCount > 0
      ) {
        suppressNextSseRecallCount -= 1;
        return;
      }
      if (
        envelope.type === "input.recall_failed" &&
        suppressNextSseRecallFailCount > 0
      ) {
        suppressNextSseRecallFailCount -= 1;
        return;
      }

      if (
        envelope.sessionId &&
        currentSessionId &&
        envelope.sessionId !== currentSessionId
      ) {
        return;
      }

      const translated = translateSseEvent(
        envelope.type,
        envelope.data,
        currentSessionId,
      );
      if (translated) emit(translated);
    };

    es.addEventListener("message", (ev) => handleRawEvent(null, ev));
    for (const eventName of SSE_EVENT_TYPES) {
      if (eventName === "error") continue;
      es.addEventListener(eventName, (ev) => handleRawEvent(eventName, ev));
    }

    es.addEventListener("error", (ev) => {
      if (es !== eventSource || closed) return;
      // Named SSE `event: error` carries a data payload; connection errors do not.
      if (ev && ev.data !== undefined) {
        handleRawEvent("error", ev);
        return;
      }
      const closedState = EventSourceImpl.CLOSED ?? 2;
      if (es.readyState === closedState) {
        setConnectionState("disconnected");
        try {
          es.close?.();
        } catch {
          /* ignore */
        }
        eventSource = null;
        scheduleReconnect();
      } else {
        setConnectionState("reconnecting");
      }
    });
  }

  function switchStreamToSession(session) {
    const previousId = currentSessionId;
    currentSessionId = session.id;
    currentSession = session;
    if (session.workspace) currentWorkspace = session.workspace;
    if (previousId !== currentSessionId) {
      terminalAttachments.clear();
    }
    openEventStream(currentSessionId, { triggerResyncOnConnect: false });
  }

  async function refreshSessionsList() {
    const res = await apiFetch(
      `/api/sessions?workspace=${encodeURIComponent(currentWorkspace)}`,
    );
    emit({ type: "sessions", sessions: extractList(res, "sessions") });
  }

  async function switchWorkspaceTo(path) {
    const res = await apiFetch("/api/sessions", {
      method: "POST",
      body: { workspace: path },
    });
    const session = res?.session ?? res;
    currentWorkspace = session.workspace || path;
    switchStreamToSession(session);
    emit({
      type: "workspace_changed",
      workspace: currentWorkspace,
      sessionId: session.id,
      history: [],
      goal: session.goal ?? null,
    });
    emit({
      type: "session_changed",
      sessionId: session.id,
      workspace: currentWorkspace,
      history: [],
      goal: session.goal ?? null,
    });
  }

  function enqueueTerminalWrite(tid, task) {
    const prev = terminalWriteQueues.get(tid) ?? Promise.resolve();
    const next = prev.then(task, task);
    const cleanup = next.finally(() => {
      if (terminalWriteQueues.get(tid) === cleanup) {
        terminalWriteQueues.delete(tid);
      }
    });
    terminalWriteQueues.set(tid, cleanup);
    return next;
  }

  async function connect() {
    closed = false;
    setConnectionState("connecting");

    const info = await apiFetch("/api/info");
    const defaultWorkspace = info?.workspace ?? "";
    const nativePicker = info?.capabilities?.nativePicker !== false;

    const searchParams = new URLSearchParams(locationSearch);
    const requestedId = searchParams.get("session")?.trim() || "";

    let sessionResp;
    if (requestedId) {
      try {
        sessionResp = await apiFetch(
          `/api/sessions/${encodeURIComponent(requestedId)}`,
        );
      } catch (err) {
        if (err && err.status === 404) {
          sessionResp = await apiFetch("/api/sessions", {
            method: "POST",
            body: { workspace: defaultWorkspace },
          });
        } else {
          throw err;
        }
      }
    } else {
      sessionResp = await apiFetch("/api/sessions", {
        method: "POST",
        body: { workspace: defaultWorkspace },
      });
    }

    if (closed) return;

    const session = sessionResp?.session ?? sessionResp;
    const replay = sessionResp?.replay ?? null;
    currentSessionId = session.id;
    currentWorkspace = session.workspace || defaultWorkspace;
    currentSession = session;

    const eventsResp = await apiFetch(
      `/api/sessions/${encodeURIComponent(currentSessionId)}/events`,
    );
    if (closed || currentSessionId !== session.id || currentSession !== session)
      return;
    const history = extractEvents(eventsResp);

    const wsQuery = `workspace=${encodeURIComponent(currentWorkspace)}`;
    const sidQuery = `sessionId=${encodeURIComponent(currentSessionId)}`;
    const [
      modelsRes,
      providersRes,
      agentsRes,
      skillsRes,
      mcpRes,
      toolsRes,
      subagentsRes,
      sessionsRes,
    ] = await Promise.allSettled([
      apiFetch(`/api/models?${wsQuery}`),
      apiFetch("/api/providers"),
      apiFetch(`/api/agents?${wsQuery}`),
      apiFetch(`/api/skills?${wsQuery}`),
      apiFetch("/api/mcp"),
      apiFetch(`/api/tools?${sidQuery}`),
      apiFetch(`/api/subagents?${sidQuery}`),
      apiFetch(`/api/sessions?${wsQuery}`),
    ]);

    if (closed || currentSessionId !== session.id || currentSession !== session)
      return;

    modelsCache =
      modelsRes.status === "fulfilled"
        ? extractList(modelsRes.value, "models")
        : [];
    agentsCache =
      agentsRes.status === "fulfilled"
        ? extractList(agentsRes.value, "agents")
        : [];

    openEventStream(currentSessionId, { triggerResyncOnConnect: false });

    const variant = session.variant ?? "default";
    emit({
      type: "hello",
      sessionId: session.id,
      provider: session.provider ?? "",
      model: session.model ?? "",
      workspace: currentWorkspace,
      models: modelsCache,
      mode: session.mode ?? "yolo",
      variant,
      effort: variant,
      agent: session.agent ?? null,
      agents: agentsCache,
      readOnly: false,
      nativePicker,
      history,
      context: session.context ?? {},
      ...(session.contextDetails
        ? { contextDetails: session.contextDetails }
        : {}),
      goal: session.goal ?? null,
      compacting: Boolean(session.compacting),
    });
    emit({
      type: "subagents",
      sessionId: session.id,
      subagents:
        subagentsRes.status === "fulfilled"
          ? extractList(subagentsRes.value, "subagents")
          : [],
    });

    emitReplay(replay);

    if (sessionsRes.status === "fulfilled") {
      emit({
        type: "sessions",
        sessions: extractList(sessionsRes.value, "sessions"),
      });
    }
    if (providersRes.status === "fulfilled") {
      emit({
        type: "providers",
        providers: extractList(providersRes.value, "providers"),
      });
    }
    if (skillsRes.status === "fulfilled") {
      emit({
        type: "skills",
        skills: extractList(skillsRes.value, "skills"),
      });
    }
    if (mcpRes.status === "fulfilled") {
      emit({
        type: "mcp",
        servers: extractMcpServers(mcpRes.value),
      });
    }
    if (toolsRes.status === "fulfilled") {
      const snapshot = toolsRes.value ?? {};
      emit({
        type: "tools",
        entries: snapshot.entries ?? [],
        disabledCount: snapshot.disabledCount ?? 0,
        noTools: snapshot.noTools,
      });
    }
    dispatchPending(session);
  }

  async function dispatchMessage(message) {
    if (!message || typeof message !== "object" || closed) return;
    const sid = currentSessionId;
    const encSid = sid ? encodeURIComponent(sid) : "";

    switch (message.type) {
      case "input":
        if (!sid) return;
        await apiFetch(`/api/sessions/${encSid}/input`, {
          method: "POST",
          body: {
            text: message.text,
            ...(message.steer === true ? { steer: true } : {}),
          },
        });
        return;

      case "recall_input":
        if (!sid) return;
        try {
          if (connected) suppressNextSseRecallCount += 1;
          const res = await apiFetch(`/api/sessions/${encSid}/recall`, {
            method: "POST",
            body: message.text !== undefined ? { text: message.text } : {},
          });
          if (res && typeof res.text === "string") {
            emit({ type: "input_recalled", text: res.text });
          } else {
            if (connected) {
              suppressNextSseRecallCount = Math.max(
                0,
                suppressNextSseRecallCount - 1,
              );
              suppressNextSseRecallFailCount += 1;
            }
            emit({ type: "input_recall_failed", text: message.text });
          }
        } catch (err) {
          if (connected) {
            suppressNextSseRecallCount = Math.max(
              0,
              suppressNextSseRecallCount - 1,
            );
          }
          if (err && err.status === 404) {
            if (connected) suppressNextSseRecallFailCount += 1;
            emit({ type: "input_recall_failed", text: message.text });
            return;
          }
          throw err;
        }
        return;

      case "edit_last_prompt":
        if (!sid) return;
        await apiFetch(`/api/sessions/${encSid}/edit-last-prompt`, {
          method: "POST",
          body: { text: message.text },
        });
        return;

      case "stop":
        if (!sid) return;
        await apiFetch(`/api/sessions/${encSid}/stop`, {
          method: "POST",
          body: {},
        });
        return;

      case "approval":
        if (!sid) return;
        await apiFetch(
          `/api/sessions/${encSid}/approvals/${encodeURIComponent(message.id)}`,
          {
            method: "POST",
            body: {
              decision: message.decision,
              ...(message.turnId !== undefined
                ? { turnId: message.turnId }
                : {}),
            },
          },
        );
        return;

      case "list_sessions":
        await refreshSessionsList();
        return;

      case "new_session": {
        const res = await apiFetch("/api/sessions", {
          method: "POST",
          body: { workspace: currentWorkspace },
        });
        const session = res?.session ?? res;
        switchStreamToSession(session);
        emit({
          type: "session_changed",
          sessionId: session.id,
          workspace: currentWorkspace,
          history: [],
          goal: session.goal ?? null,
        });
        emit({
          type: "workspace_changed",
          workspace: currentWorkspace,
          sessionId: session.id,
          history: [],
          goal: session.goal ?? null,
        });
        await refreshSubagents(session.id);
        return;
      }

      case "resume_session": {
        const targetId = encodeURIComponent(message.id);
        const [sessionResp, eventsResp] = await Promise.all([
          apiFetch(`/api/sessions/${targetId}`),
          apiFetch(`/api/sessions/${targetId}/events`),
        ]);
        const session = sessionResp?.session ?? sessionResp;
        const replay = sessionResp?.replay ?? null;
        const history = extractEvents(eventsResp);
        switchStreamToSession(session);
        emit({
          type: "session_changed",
          sessionId: session.id,
          workspace: currentWorkspace,
          history,
          goal: session.goal ?? null,
          context: session.context ?? {},
          ...(session.contextDetails
            ? { contextDetails: session.contextDetails }
            : {}),
        });
        emitReplay(replay);
        dispatchPending(session);
        await refreshSubagents(session.id);
        return;
      }

      case "rename_session":
        await apiFetch(`/api/sessions/${encodeURIComponent(message.id)}`, {
          method: "PATCH",
          body: { title: message.title },
        });
        await refreshSessionsList();
        return;

      case "delete_session": {
        await apiFetch(`/api/sessions/${encodeURIComponent(message.id)}`, {
          method: "DELETE",
        });
        if (message.id === currentSessionId) {
          const res = await apiFetch("/api/sessions", {
            method: "POST",
            body: { workspace: currentWorkspace },
          });
          const session = res?.session ?? res;
          switchStreamToSession(session);
          emit({
            type: "session_changed",
            sessionId: session.id,
            workspace: currentWorkspace,
            history: [],
            goal: session.goal ?? null,
          });
        }
        await refreshSessionsList();
        return;
      }

      case "export_session": {
        if (!sid) return;
        const res = await apiFetch(`/api/sessions/${encSid}/export`, {
          method: "POST",
          body: { format: message.format },
        });
        emit({
          type: "export",
          format: message.format,
          filename: res.filename,
          content: res.content,
        });
        return;
      }

      case "switch_model": {
        if (!sid) return;
        const res = await apiFetch(`/api/sessions/${encSid}/model`, {
          method: "POST",
          body: { provider: message.provider, model: message.model },
        });
        const session = res?.session ?? (res?.id ? res : null);
        if (session) currentSession = session;
        if (Array.isArray(res?.models)) modelsCache = res.models;
        emit({
          type: "model_changed",
          provider: res?.provider ?? session?.provider ?? message.provider,
          model: res?.model ?? session?.model ?? message.model,
          models: Array.isArray(res?.models) ? res.models : modelsCache,
        });
        return;
      }

      case "list_agents": {
        const res = await apiFetch(
          `/api/agents?workspace=${encodeURIComponent(currentWorkspace)}`,
        );
        const agents = extractList(res, "agents");
        agentsCache = agents;
        emit({
          type: "agents",
          agents,
          active: res?.active ?? currentSession?.agent ?? null,
        });
        return;
      }

      case "switch_agent": {
        if (!sid) return;
        const res = await apiFetch(`/api/sessions/${encSid}/agent`, {
          method: "POST",
          body: { name: message.name },
        });
        const session = res?.session ?? (res?.id ? res : null);
        if (session) currentSession = session;
        const agent =
          res?.agent !== undefined
            ? res.agent
            : session?.agent !== undefined
              ? session.agent
              : message.name || null;
        if (currentSession && !session) {
          currentSession = { ...currentSession, agent };
        }
        const agents = Array.isArray(res?.agents) ? res.agents : agentsCache;
        agentsCache = agents;
        emit({ type: "agent_changed", agent, agents });
        return;
      }

      case "pick_workspace": {
        const res = await apiFetch("/api/workspace/pick", {
          method: "POST",
          body: {},
        });
        if (res?.path) {
          await switchWorkspaceTo(res.path);
        } else {
          emit({ type: "workspace_pick_cancelled" });
        }
        return;
      }

      case "question_response":
        if (!sid) return;
        await apiFetch(
          `/api/sessions/${encSid}/questions/${encodeURIComponent(message.id)}`,
          {
            method: "POST",
            body: { answers: message.answers },
          },
        );
        return;

      case "question_dismiss":
        if (!sid) return;
        await apiFetch(
          `/api/sessions/${encSid}/questions/${encodeURIComponent(message.id)}`,
          {
            method: "POST",
            body: { dismiss: true },
          },
        );
        return;

      case "browse_directory": {
        const query = message.path
          ? `?path=${encodeURIComponent(message.path)}`
          : "";
        const res = await apiFetch(`/api/directories${query}`);
        emit({ type: "directory", listing: res?.listing ?? res });
        return;
      }

      case "switch_workspace":
        await switchWorkspaceTo(message.path);
        return;

      case "set_variant": {
        if (!sid) return;
        const res = await apiFetch(`/api/sessions/${encSid}/variant`, {
          method: "POST",
          body: { variant: message.variant },
        });
        const session = res?.session ?? (res?.id ? res : null);
        if (session) currentSession = session;
        const mode =
          res?.mode ?? session?.mode ?? currentSession?.mode ?? "yolo";
        const variant = res?.variant ?? session?.variant ?? message.variant;
        emit({ type: "runtime_state", mode, variant, effort: variant });
        return;
      }

      case "set_effort": {
        if (!sid) return;
        const mapped = message.effort === "off" ? "none" : message.effort;
        const res = await apiFetch(`/api/sessions/${encSid}/variant`, {
          method: "POST",
          body: { variant: mapped },
        });
        const session = res?.session ?? (res?.id ? res : null);
        if (session) currentSession = session;
        const mode =
          res?.mode ?? session?.mode ?? currentSession?.mode ?? "yolo";
        const variant = res?.variant ?? session?.variant ?? mapped;
        emit({ type: "runtime_state", mode, variant, effort: variant });
        return;
      }

      case "set_mode": {
        if (!sid) return;
        const res = await apiFetch(`/api/sessions/${encSid}/mode`, {
          method: "POST",
          body: { mode: message.mode },
        });
        const session = res?.session ?? (res?.id ? res : null);
        if (session) currentSession = session;
        const mode = res?.mode ?? session?.mode ?? message.mode;
        const variant =
          res?.variant ??
          session?.variant ??
          currentSession?.variant ??
          "default";
        emit({ type: "runtime_state", mode, variant, effort: variant });
        return;
      }

      case "compact": {
        if (!sid) return;
        try {
          emit({ type: "compaction_state", compacting: true });
          const res = await apiFetch(`/api/sessions/${encSid}/compact`, {
            method: "POST",
            body: message.focus ? { focus: message.focus } : {},
          });
          if (closed || currentSessionId !== sid) return;
          const session = res?.session ?? null;
          if (res?.status === "failed") {
            emit({ type: "compaction_state", compacting: false });
            emit({
              type: "error",
              message:
                res.error || "Could not compact context. Please try again.",
            });
            return;
          }
          if (session) {
            currentSession = session;
            emit({
              type: "event",
              event: {
                type: "context_usage",
                used: session.context?.used,
                window: session.context?.window,
                tokens: session.context?.tokens ?? null,
                contextWindow: session.context?.contextWindow ?? null,
                percent: session.context?.percent ?? null,
                details: session.contextDetails,
              },
            });
          }
          emit({
            type: "compaction_state",
            compacting: false,
          });
          emit({
            type: "notice",
            message: res?.summary
              ? "Context compacted."
              : "Nothing to compact yet.",
          });
        } catch (err) {
          if (closed || currentSessionId !== sid) return;
          emit({ type: "compaction_state", compacting: false });
          emit({
            type: "error",
            message: errorMessage(err, "Compaction failed"),
          });
        }
        return;
      }

      case "rewrite_prompt": {
        if (!sid) return;
        try {
          const res = await apiFetch(`/api/sessions/${encSid}/rewrite-prompt`, {
            method: "POST",
            body: { draft: message.draft },
          });
          emit({
            type: "prompt_rewritten",
            draft: message.draft,
            text: res.text,
          });
        } catch (err) {
          emit({
            type: "prompt_rewrite_failed",
            draft: message.draft,
            message: err?.message ?? String(err),
          });
        }
        return;
      }

      case "btw": {
        if (!sid) return;
        const controller = new AbortController();
        pendingBtw.set(message.id, controller);
        try {
          const res = await apiFetch(`/api/sessions/${encSid}/btw`, {
            method: "POST",
            body: { question: message.question },
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          emit({
            type: "btw_answer",
            id: message.id,
            question: message.question,
            answer: res?.answer ?? res?.text ?? "",
          });
        } catch (err) {
          if (controller.signal.aborted) return;
          emit({
            type: "btw_error",
            id: message.id,
            question: message.question,
            message: err?.message ?? String(err),
          });
        } finally {
          if (pendingBtw.get(message.id) === controller) {
            pendingBtw.delete(message.id);
          }
        }
        return;
      }

      case "cancel_btw": {
        const controller = pendingBtw.get(message.id);
        if (controller) {
          pendingBtw.delete(message.id);
          controller.abort();
        }
        return;
      }

      case "goal":
      case "set_goal":
      case "set_goal_criteria":
      case "set_goal_constraints":
      case "goal_action": {
        if (!sid) return;
        let body;
        if (message.type === "goal" && message.body) {
          body = message.body;
        } else if (message.type === "set_goal") {
          body = {
            action: "set",
            statement: message.statement,
            ...(message.criteria !== undefined
              ? { criteria: message.criteria }
              : {}),
            ...(message.constraints !== undefined
              ? { constraints: message.constraints }
              : {}),
            ...(message.draft ? { draft: true } : {}),
          };
        } else if (message.type === "set_goal_criteria") {
          body = { action: "criteria", criteria: message.criteria };
        } else if (message.type === "set_goal_constraints") {
          body = { action: "constraints", constraints: message.constraints };
        } else {
          body = {
            action: message.action,
            ...(message.force ? { force: true } : {}),
            ...(message.evidence ? { evidence: message.evidence } : {}),
            ...(message.criterion ? { criterion: message.criterion } : {}),
            ...(message.criterionId
              ? { criterionId: message.criterionId }
              : {}),
          };
        }
        const res = await apiFetch(`/api/sessions/${encSid}/goal`, {
          method: "POST",
          body,
        });
        if (res?.session) currentSession = res.session;
        const goal = res?.session?.goal ?? res?.goal ?? null;
        emit({
          type: "goal_state",
          goal,
          ...(res?.session?.goalHistory
            ? { goalHistory: res.session.goalHistory }
            : {}),
          ...(res?.verification ? { verification: res.verification } : {}),
        });
        return;
      }

      case "refresh_models": {
        const res = await apiFetch(
          `/api/models?workspace=${encodeURIComponent(currentWorkspace)}&refresh=1`,
        );
        const models = extractList(res, "models");
        modelsCache = models;
        emit({ type: "models", models });
        return;
      }

      case "list_providers": {
        const res = await apiFetch("/api/providers");
        emit({ type: "providers", providers: extractList(res, "providers") });
        return;
      }

      case "connect_provider": {
        const res = await apiFetch("/api/providers/connect", {
          method: "POST",
          body: {
            id: message.id,
            ...(message.apiKey !== undefined ? { apiKey: message.apiKey } : {}),
          },
        });
        const models = Array.isArray(res?.models) ? res.models : modelsCache;
        modelsCache = models;
        if (currentSession) {
          currentSession = {
            ...currentSession,
            provider: res.provider,
            model: res.model,
            ...(res.variant ? { variant: res.variant } : {}),
          };
        }
        emit({
          type: "model_changed",
          provider: res.provider,
          model: res.model,
          models,
        });
        emit({ type: "models", models });
        return;
      }

      case "attach_file": {
        if (!sid) return;
        const res = await apiFetch(`/api/sessions/${encSid}/attachments`, {
          method: "POST",
          body: {
            ...(message.id !== undefined ? { id: message.id } : {}),
            name: message.name,
            mime: message.mime,
            data: message.data,
          },
        });
        const att = res?.attachment ?? res;
        emit({
          type: "attachment",
          id: att.id ?? message.id,
          name: att.name,
          path: att.path,
          size: att.size,
          mime: att.mime,
        });
        return;
      }

      case "remove_attachment":
        if (!sid) return;
        await apiFetch(`/api/sessions/${encSid}/attachments/remove`, {
          method: "POST",
          body: { path: message.path },
        });
        emit({ type: "attachment_removed", path: message.path });
        return;

      case "list_skills": {
        const res = await apiFetch(
          `/api/skills?workspace=${encodeURIComponent(currentWorkspace)}`,
        );
        emit({ type: "skills", skills: extractList(res, "skills") });
        return;
      }

      case "list_mcp": {
        const res = await apiFetch("/api/mcp");
        emit({ type: "mcp", servers: extractMcpServers(res) });
        return;
      }

      case "set_mcp_enabled": {
        const res = await apiFetch(
          `/api/mcp/${encodeURIComponent(message.name)}/enabled`,
          {
            method: "POST",
            body: { enabled: Boolean(message.enabled) },
          },
        );
        emit({ type: "mcp", servers: extractMcpServers(res) });
        return;
      }

      case "list_tools": {
        if (!sid) return;
        const res = await apiFetch(`/api/tools?sessionId=${encSid}`);
        emit({
          type: "tools",
          entries: res?.entries ?? [],
          disabledCount: res?.disabledCount ?? 0,
          noTools: res?.noTools,
        });
        return;
      }

      case "set_tool_enabled": {
        if (!sid) return;
        const res = await apiFetch(
          `/api/tools/${encodeURIComponent(message.name)}/enabled?sessionId=${encSid}`,
          {
            method: "POST",
            body: { sessionId: sid, enabled: Boolean(message.enabled) },
          },
        );
        emit({
          type: "tools",
          entries: res?.entries ?? [],
          disabledCount: res?.disabledCount ?? 0,
          noTools: res?.noTools,
        });
        return;
      }

      case "list_subagents":
        if (!sid) return;
        await refreshSubagents(sid);
        return;

      case "list_subagent_transcript": {
        if (!sid) return;
        const res = await apiFetch(
          `/api/subagents/${encodeURIComponent(message.taskId)}/transcript?sessionId=${encSid}`,
        );
        if (closed || currentSessionId !== sid) return;
        emit({
          type: "subagents_transcript",
          taskId: res?.taskId ?? message.taskId,
          sessionId: sid,
          transcript: res?.transcript ?? res,
        });
        return;
      }

      case "stop_subagent": {
        if (!sid) return;
        const res = await apiFetch(
          `/api/subagents/${encodeURIComponent(message.id)}/stop?sessionId=${encSid}`,
          {
            method: "POST",
            body: { sessionId: sid },
          },
        );
        if (Array.isArray(res?.subagents)) {
          if (closed || currentSessionId !== sid) return;
          emit({ type: "subagents", sessionId: sid, subagents: res.subagents });
        }
        return;
      }

      case "stop_subagents": {
        if (!sid) return;
        const res = await apiFetch(`/api/subagents/stop?sessionId=${encSid}`, {
          method: "POST",
          body: { sessionId: sid },
        });
        if (Array.isArray(res?.subagents)) {
          if (closed || currentSessionId !== sid) return;
          emit({ type: "subagents", sessionId: sid, subagents: res.subagents });
        }
        return;
      }

      case "terminal_open":
        if (!sid) return;
        await apiFetch(`/api/sessions/${encSid}/terminals`, {
          method: "POST",
          body: {
            id: message.id,
            ...(message.cols !== undefined ? { cols: message.cols } : {}),
            ...(message.rows !== undefined ? { rows: message.rows } : {}),
          },
        });
        return;

      case "terminal_attach":
        if (!sid) return;
        if (message.attachmentId) {
          terminalAttachments.set(message.id, message.attachmentId);
        }
        await apiFetch(
          `/api/sessions/${encSid}/terminals/${encodeURIComponent(message.id)}/attach`,
          {
            method: "POST",
            body: {
              subscriberId,
              attachmentId:
                message.attachmentId ??
                terminalAttachments.get(message.id) ??
                "",
              cursor: message.cursor ?? 0,
            },
          },
        );
        return;

      case "terminal_input": {
        if (!sid) return;
        const tid = message.id;
        const attachmentId =
          message.attachmentId ?? terminalAttachments.get(tid) ?? "";
        await enqueueTerminalWrite(tid, () =>
          apiFetch(
            `/api/sessions/${encSid}/terminals/${encodeURIComponent(tid)}/input`,
            {
              method: "POST",
              body: {
                subscriberId,
                attachmentId,
                data: message.data,
              },
            },
          ),
        );
        return;
      }

      case "terminal_resize":
        if (!sid) return;
        await apiFetch(
          `/api/sessions/${encSid}/terminals/${encodeURIComponent(message.id)}/resize`,
          {
            method: "POST",
            body: {
              subscriberId,
              attachmentId:
                message.attachmentId ??
                terminalAttachments.get(message.id) ??
                "",
              cols: message.cols,
              rows: message.rows,
            },
          },
        );
        return;

      case "terminal_takeover":
        if (!sid) return;
        if (message.attachmentId) {
          terminalAttachments.set(message.id, message.attachmentId);
        }
        await apiFetch(
          `/api/sessions/${encSid}/terminals/${encodeURIComponent(message.id)}/takeover`,
          {
            method: "POST",
            body: {
              subscriberId,
              attachmentId:
                message.attachmentId ??
                terminalAttachments.get(message.id) ??
                "",
            },
          },
        );
        return;

      case "terminal_detach": {
        if (!sid) return;
        const attachmentId =
          message.attachmentId ?? terminalAttachments.get(message.id) ?? "";
        if (terminalAttachments.get(message.id) === attachmentId) {
          terminalAttachments.delete(message.id);
        }
        await apiFetch(
          `/api/sessions/${encSid}/terminals/${encodeURIComponent(message.id)}/detach`,
          {
            method: "POST",
            body: { subscriberId, attachmentId },
          },
        );
        return;
      }

      case "terminal_close":
        if (!sid) return;
        terminalAttachments.delete(message.id);
        await apiFetch(
          `/api/sessions/${encSid}/terminals/${encodeURIComponent(message.id)}`,
          {
            method: "DELETE",
          },
        );
        return;

      default:
        return;
    }
  }

  function send(message) {
    return dispatchMessage(message).catch((err) => {
      if (closed) return;
      const isTerminal =
        typeof message?.type === "string" &&
        message.type.startsWith("terminal_") &&
        typeof message.id === "string";
      emit(
        isTerminal
          ? {
              type: "error",
              id: message.id,
              message: err?.message ?? String(err),
            }
          : { type: "error", message: err?.message ?? String(err) },
      );
    });
  }

  function sendBinary(frame) {
    if (closed || !currentSessionId) return Promise.resolve();
    const decoded = decodeTerminalInputFrame(frame);
    if (!decoded) return Promise.resolve();
    const sid = currentSessionId;
    const encSid = encodeURIComponent(sid);
    const attachmentId = terminalAttachments.get(decoded.id) ?? "";
    return enqueueTerminalWrite(decoded.id, () =>
      apiFetch(
        `/api/sessions/${encSid}/terminals/${encodeURIComponent(decoded.id)}/input`,
        {
          method: "POST",
          body: {
            subscriberId,
            attachmentId,
            data: decoded.data,
            cols: decoded.cols,
            rows: decoded.rows,
          },
        },
      ),
    ).catch((err) => {
      if (closed) return;
      emit({
        type: "error",
        id: decoded.id,
        message: err?.message ?? String(err),
      });
    });
  }

  function close() {
    closed = true;
    connected = false;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (eventSource) {
      try {
        eventSource.close?.();
      } catch {
        /* ignore */
      }
      eventSource = null;
    }
    for (const controller of pendingBtw.values()) {
      controller.abort();
    }
    pendingBtw.clear();
  }

  return {
    connect,
    send,
    sendBinary,
    close,
    apiFetch,
    get subscriberId() {
      return subscriberId;
    },
    get sessionId() {
      return currentSessionId;
    },
    get workspace() {
      return currentWorkspace;
    },
    get connected() {
      return connected;
    },
  };
}
