const MAX_ENTRIES = 200;
const MAX_CHARS = 64_000;
const MAX_ENTRY_CHARS = 16_000;
const MAX_TOOL_OUTPUT_CHARS = 8_000;

let currentViews = [];
let selectedSubagentId = null;
const transcripts = new Map();
const rosterListeners = new Set();
const transcriptListeners = new Set();
const selectionListeners = new Set();

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function elapsed(ms) {
  const total = Math.max(0, Math.floor((ms ?? 0) / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return `${minutes}m${seconds}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

function elapsedFor(view) {
  const ms =
    view.status === "running"
      ? Math.max(view.elapsedMs, Date.now() - view.startedAt)
      : view.elapsedMs;
  return elapsed(ms);
}

function boundHead(text, max) {
  const value = String(text ?? "");
  return value.length <= max
    ? value
    : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function boundTail(text, max) {
  const value = String(text ?? "");
  return value.length <= max ? value : value.slice(value.length - max);
}

function boundDiff(lines, maxChars) {
  const kept = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const size = String(lines[i] ?? "").length + 1;
    if (kept.length > 0 && total + size > maxChars) break;
    kept.unshift(lines[i]);
    total += size;
  }
  return kept;
}

function cloneEntry(entry) {
  if (entry.kind === "tool") {
    return {
      ...entry,
      args: { ...(entry.args ?? {}) },
      ...(entry.diff ? { diff: [...entry.diff] } : {}),
    };
  }
  return { ...entry };
}

function entryChars(entry) {
  switch (entry.kind) {
    case "user":
    case "assistant":
    case "thinking":
    case "final":
    case "error":
      return String(entry.text ?? "").length;
    case "tool":
      return (
        String(entry.name ?? "").length +
        String(entry.output ?? "").length +
        String(entry.content ?? "").length +
        (entry.diff ? entry.diff.join("\n").length : 0)
      );
    default:
      return 0;
  }
}

function rebuildTools(record) {
  record.tools = new Map();
  for (const entry of record.entries) {
    if (entry.kind === "tool") record.tools.set(entry.toolCallId, entry);
  }
}

function enforceBounds(record) {
  const content = record.entries.filter((entry) => entry.kind !== "truncated");
  let dropped = 0;
  const dropOldest = () => {
    if (content.shift()) dropped++;
  };
  while (content.length > MAX_ENTRIES) dropOldest();
  let total = content.reduce((sum, entry) => sum + entryChars(entry), 0);
  while (total > MAX_CHARS && content.length > 1) {
    const removed = content[0];
    dropOldest();
    total -= entryChars(removed);
  }
  if (total > MAX_CHARS && content.length === 1) {
    const only = content[0];
    if (only.kind === "tool") {
      only.output = "";
      only.content = "";
      only.diff = undefined;
    } else {
      only.text = String(only.text ?? "").slice(0, MAX_CHARS);
    }
  }
  const existingDropped =
    record.entries.find((entry) => entry.kind === "truncated")?.dropped ?? 0;
  const totalDropped = existingDropped + dropped;
  record.entries =
    totalDropped > 0
      ? [
          { id: "truncated", kind: "truncated", dropped: totalDropped },
          ...content,
        ]
      : content;
  record.truncated = totalDropped > 0;
  rebuildTools(record);
}

function ensureTranscript(taskId, childSessionId) {
  let record = transcripts.get(taskId);
  if (!record) {
    record = {
      taskId,
      ...(childSessionId ? { childSessionId } : {}),
      updatedAt: Date.now(),
      entries: [],
      truncated: false,
      nextId: 0,
      tools: new Map(),
    };
    transcripts.set(taskId, record);
  } else if (childSessionId && !record.childSessionId) {
    record.childSessionId = childSessionId;
  }
  return record;
}

function newId(record) {
  record.nextId += 1;
  return `e${record.nextId}`;
}

function pushEntry(record, entry) {
  const withId = { ...entry, id: newId(record) };
  record.entries.push(withId);
  if (withId.kind === "tool") record.tools.set(withId.toolCallId, withId);
  return withId;
}

function lastEntry(record) {
  return record.entries[record.entries.length - 1];
}

function ensureTool(record, toolCallId, name) {
  let existing = record.tools.get(toolCallId);
  if (existing) return existing;
  existing = pushEntry(record, {
    kind: "tool",
    toolCallId,
    name: name || "tool",
    args: {},
    status: "running",
    output: "",
  });
  return existing;
}

function applyEventToRecord(record, event) {
  switch (event.type) {
    case "assistant_delta": {
      if (!event.text) return false;
      const last = lastEntry(record);
      if (last && last.kind === "assistant") {
        last.text = boundHead((last.text ?? "") + event.text, MAX_ENTRY_CHARS);
      } else {
        pushEntry(record, {
          kind: "assistant",
          text: boundHead(event.text, MAX_ENTRY_CHARS),
        });
      }
      return true;
    }
    case "assistant_text": {
      const last = lastEntry(record);
      if (last && last.kind === "assistant") {
        last.text = boundHead(event.text, MAX_ENTRY_CHARS);
      } else {
        pushEntry(record, {
          kind: "assistant",
          text: boundHead(event.text, MAX_ENTRY_CHARS),
        });
      }
      return true;
    }
    case "thinking_delta": {
      if (!event.text) return false;
      const last = lastEntry(record);
      if (last && last.kind === "thinking") {
        last.text = boundHead(
          (last.text ?? "") + event.text,
          MAX_ENTRY_CHARS / 2,
        );
      } else {
        pushEntry(record, {
          kind: "thinking",
          text: boundHead(event.text, MAX_ENTRY_CHARS / 2),
        });
      }
      return true;
    }
    case "tool_call": {
      const existing = record.tools.get(event.id);
      if (existing) {
        existing.name = event.name;
        existing.args = { ...(event.args ?? {}) };
      } else {
        pushEntry(record, {
          kind: "tool",
          toolCallId: event.id,
          name: event.name,
          args: { ...(event.args ?? {}) },
          status: "running",
          output: "",
        });
      }
      return true;
    }
    case "tool_output": {
      if (!event.text) return false;
      const tool = ensureTool(record, event.toolCallId, event.name);
      tool.output = boundTail(
        (tool.output ?? "") + event.text,
        MAX_TOOL_OUTPUT_CHARS,
      );
      return true;
    }
    case "tool_diff": {
      if (!Array.isArray(event.lines) || event.lines.length === 0) return false;
      const tool = ensureTool(record, event.toolCallId, event.name);
      tool.diff = boundDiff(
        [...(tool.diff ?? []), ...event.lines],
        MAX_TOOL_OUTPUT_CHARS,
      );
      return true;
    }
    case "tool_result": {
      const tool = ensureTool(record, event.toolCallId, event.name);
      tool.name = event.name;
      tool.status = event.isError ? "error" : "done";
      tool.isError = event.isError ? true : undefined;
      tool.content = boundHead(event.content ?? "", MAX_TOOL_OUTPUT_CHARS);
      if (event.diff) tool.diff = boundDiff(event.diff, MAX_TOOL_OUTPUT_CHARS);
      return true;
    }
    case "final": {
      if (!event.text) return false;
      const bounded = boundHead(event.text, MAX_ENTRY_CHARS);
      const last = lastEntry(record);
      if (last && last.kind === "assistant" && last.text === bounded) {
        return false;
      }
      pushEntry(record, { kind: "final", text: bounded });
      return true;
    }
    case "error": {
      pushEntry(record, {
        kind: "error",
        text: boundHead(event.message, MAX_ENTRY_CHARS),
      });
      return true;
    }
    default:
      return false;
  }
}

export function setSubagentViews(views) {
  currentViews = Array.isArray(views) ? views : [];
  const liveIds = new Set(currentViews.map((view) => view.id));
  for (const taskId of [...transcripts.keys()]) {
    if (!liveIds.has(taskId)) transcripts.delete(taskId);
  }
  if (selectedSubagentId && !liveIds.has(selectedSubagentId)) {
    selectedSubagentId = null;
  }
  for (const listener of rosterListeners) listener(currentViews);
  for (const listener of selectionListeners) listener(selectedSubagentId);
}

export function refreshSubagents() {
  for (const listener of rosterListeners) listener(currentViews);
}

export function subscribeSubagents(listener) {
  rosterListeners.add(listener);
  listener(currentViews);
  return () => rosterListeners.delete(listener);
}

export function setSubagentTranscript(transcript) {
  if (!transcript || typeof transcript.taskId !== "string") return;
  const entries = Array.isArray(transcript.entries)
    ? transcript.entries.map(cloneEntry)
    : [];
  const nextId = entries.reduce((max, entry) => {
    const match = /^e(\d+)$/.exec(entry.id ?? "");
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  const record = {
    taskId: transcript.taskId,
    ...(transcript.childSessionId
      ? { childSessionId: transcript.childSessionId }
      : {}),
    ...(transcript.status ? { status: transcript.status } : {}),
    updatedAt: transcript.updatedAt ?? Date.now(),
    entries,
    truncated: transcript.truncated === true,
    nextId,
    tools: new Map(),
  };
  rebuildTools(record);
  transcripts.set(transcript.taskId, record);
  for (const listener of transcriptListeners) listener(record);
}

export function applySubagentEvent(taskId, childSessionId, event) {
  if (typeof taskId !== "string" || !event) return;
  const record = ensureTranscript(taskId, childSessionId);
  if (childSessionId && !record.childSessionId) {
    record.childSessionId = childSessionId;
  }
  if (!applyEventToRecord(record, event)) return;
  record.updatedAt = Date.now();
  enforceBounds(record);
  for (const listener of transcriptListeners) listener(record);
}

export function selectSubagent(taskId) {
  if (selectedSubagentId === taskId) return;
  selectedSubagentId = taskId;
  for (const listener of selectionListeners) listener(selectedSubagentId);
}

export function getSelectedSubagent() {
  return selectedSubagentId;
}

function runningCount(views) {
  return views.filter((view) => view.status === "running").length;
}

export function registerSubagents() {
  const toggle = document.getElementById("subagents-toggle");
  const badge = document.getElementById("subagents-badge");
  return subscribeSubagents((views) => {
    const running = runningCount(views);
    if (badge) {
      badge.textContent = running > 0 ? String(running) : "";
      badge.hidden = running === 0;
    }
    toggle?.classList.toggle("has-running", running > 0);
  });
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object") return "";
  if (typeof args.command === "string") return `$ ${args.command}`;
  if (typeof args.path === "string") return args.path;
  const text = JSON.stringify(args);
  return text === "{}" ? "" : text.slice(0, 120);
}

function statusClass(status) {
  if (status === "running") return "running";
  if (status === "completed") return "done";
  return "error";
}

export function createSubagentsPane(deps) {
  const root = element("div", "wb-subagents-pane");
  const header = element("div", "sa-header");
  const summary = element("div", "sa-summary", "Subagents");
  const stopAll = element("button", "wb-action sa-stop-all", "Stop all");
  stopAll.type = "button";
  header.append(summary, stopAll);

  const body = element("div", "sa-body");
  const roster = element("div", "sa-roster");
  const list = element("div", "sa-list");
  const empty = element("div", "sa-empty", "No subagents yet");
  roster.append(list, empty);

  const detail = element("div", "sa-detail");
  const detailHead = element("div", "sa-detail-head");
  const detailTitle = element("div", "sa-detail-title", "Select a subagent");
  const detailMeta = element("div", "sa-detail-meta", "");
  const detailSummary = element("div", "sa-detail-summary", "");
  const detailActions = element("div", "sa-detail-actions");
  const followBtn = element("button", "wb-action sa-follow", "Follow: on");
  followBtn.type = "button";
  const stopSelected = element("button", "wb-action sa-stop-selected", "Stop");
  stopSelected.type = "button";
  detailActions.append(followBtn, stopSelected);
  detailHead.append(detailTitle, detailMeta, detailSummary, detailActions);
  const transcriptEl = element("div", "sa-transcript");
  const detailEmpty = element(
    "div",
    "sa-empty",
    "Select a subagent to view its transcript",
  );
  detail.append(detailHead, transcriptEl, detailEmpty);
  body.append(roster, detail);
  root.append(header, body);

  const expandedTools = new Set();
  let following = true;
  let selectedId = getSelectedSubagent();
  let renderTimer = null;

  stopAll.addEventListener("click", () => {
    if (deps.getReadOnly()) return;
    deps.send({ type: "stop_subagents" });
  });
  followBtn.addEventListener("click", () => {
    following = !following;
    followBtn.textContent = `Follow: ${following ? "on" : "off"}`;
    if (following) transcriptEl.scrollTop = transcriptEl.scrollHeight;
  });
  stopSelected.addEventListener("click", () => {
    if (deps.getReadOnly() || !selectedId) return;
    const view = currentViews.find((item) => item.id === selectedId);
    if (!view || view.status !== "running") return;
    deps.send({ type: "stop_subagent", id: selectedId });
  });
  transcriptEl.addEventListener("scroll", () => {
    following =
      transcriptEl.scrollHeight -
        transcriptEl.scrollTop -
        transcriptEl.clientHeight <
      8;
  });

  function select(id) {
    selectedId = id;
    selectSubagent(id);
    if (id && !transcripts.has(id)) {
      deps.send({ type: "list_subagent_transcript", taskId: id });
    }
    scheduleRender();
  }

  function scheduleRender() {
    if (renderTimer !== null) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      render();
    }, 30);
  }

  function row(view) {
    const item = element("div", "sa-row");
    item.dataset.id = view.id;
    item.dataset.status = view.status;
    item.classList.toggle("is-selected", view.id === selectedId);

    const main = element("div", "sa-row-main");
    const dot = element("span", `tool-status ${statusClass(view.status)}`);
    dot.setAttribute("aria-hidden", "true");
    const rowBody = element("div", "sa-row-body");
    const meta = element("div", "sa-row-meta");
    const metaParts = [view.agent, view.model, view.status].filter(Boolean);
    if (metaParts.length > 0) {
      meta.append(document.createTextNode(`${metaParts.join(" · ")} · `));
    }
    meta.append(element("span", "sa-row-elapsed", elapsedFor(view)));
    rowBody.append(
      element("div", "sa-row-title", view.title || view.description || view.id),
      meta,
    );
    main.append(dot, rowBody);

    const stop = element("button", "wb-action sa-stop", "Stop");
    stop.type = "button";
    stop.disabled = deps.getReadOnly() || view.status !== "running";
    stop.hidden = view.status !== "running";
    stop.addEventListener("click", (event) => {
      event.stopPropagation();
      if (deps.getReadOnly() || view.status !== "running") return;
      deps.send({ type: "stop_subagent", id: view.id });
    });
    main.append(stop);
    item.append(main);
    main.addEventListener("click", () => select(view.id));
    return item;
  }

  function toolDetails(entry) {
    const details = element("details", `sa-tool sa-tool-${entry.status}`);
    details.dataset.toolCallId = entry.toolCallId;
    details.open =
      expandedTools.has(entry.toolCallId) || entry.status === "running";
    const summary = element("summary", "sa-tool-summary");
    const dot = element(
      "span",
      `tool-status ${statusClass(entry.status === "done" ? "completed" : entry.status === "error" ? "failed" : "running")}`,
    );
    dot.setAttribute("aria-hidden", "true");
    summary.append(
      dot,
      element("span", "sa-tool-name", entry.name),
      element("span", "sa-tool-args", summarizeArgs(entry.args)),
      element("span", "sa-tool-status", entry.status),
    );
    details.append(summary);
    const output = element("pre", "sa-tool-output");
    const text =
      entry.status === "running"
        ? entry.output || "waiting for output…"
        : entry.content || entry.output || "(no output)";
    output.textContent = text;
    details.append(output);
    if (Array.isArray(entry.diff) && entry.diff.length > 0) {
      const diff = element("pre", "sa-tool-diff");
      for (const line of entry.diff) {
        const span = element(
          "span",
          line.startsWith("+")
            ? "sa-diff-add"
            : line.startsWith("-")
              ? "sa-diff-del"
              : "",
          `${line}\n`,
        );
        diff.append(span);
      }
      details.append(diff);
    }
    details.addEventListener("toggle", () => {
      if (details.open) expandedTools.add(entry.toolCallId);
      else expandedTools.delete(entry.toolCallId);
    });
    return details;
  }

  function renderTranscript(record) {
    transcriptEl.replaceChildren();
    if (!record || record.entries.length === 0) {
      transcriptEl.append(
        element("div", "sa-empty", "No subagent activity yet"),
      );
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const entry of record.entries) {
      if (entry.kind === "truncated") {
        fragment.append(
          element(
            "div",
            "sa-entry sa-truncated",
            `… ${entry.dropped} earlier entries truncated`,
          ),
        );
      } else if (entry.kind === "user") {
        fragment.append(
          element("div", "sa-entry sa-prompt", `▶ ${entry.text}`),
        );
      } else if (entry.kind === "thinking") {
        fragment.append(
          element("div", "sa-entry sa-thinking", `Thinking: ${entry.text}`),
        );
      } else if (entry.kind === "error") {
        fragment.append(
          element("div", "sa-entry sa-error", `Error: ${entry.text}`),
        );
      } else if (entry.kind === "tool") {
        fragment.append(toolDetails(entry));
      } else {
        const node = element("div", "sa-entry sa-assistant");
        if (typeof deps.renderMarkdown === "function") {
          node.innerHTML = deps.renderMarkdown(entry.text ?? "");
        } else {
          node.textContent = entry.text ?? "";
        }
        fragment.append(node);
      }
    }
    transcriptEl.append(fragment);
    if (following) transcriptEl.scrollTop = transcriptEl.scrollHeight;
  }

  function render() {
    const readOnly = deps.getReadOnly();
    const views = currentViews;
    if (!selectedId || !views.some((view) => view.id === selectedId)) {
      selectedId = views[0]?.id ?? null;
    }
    const running = runningCount(views);
    summary.textContent = `Subagents (${running} running)`;
    stopAll.disabled = readOnly || running === 0;
    stopAll.hidden = running === 0;

    list.replaceChildren(...views.map((view) => row(view)));
    empty.hidden = views.length > 0;

    const view = views.find((item) => item.id === selectedId);
    detailEmpty.hidden = Boolean(view);
    detailHead.hidden = !view;
    transcriptEl.hidden = !view;
    if (!view) {
      detailEmpty.hidden = false;
      return;
    }
    detailTitle.textContent = view.title || view.description || view.id;
    detailTitle.dataset.status = view.status;
    detailMeta.textContent = [
      view.agent,
      view.model,
      view.status,
      elapsedFor(view),
      view.childSessionID ? `session ${view.childSessionID}` : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    detailSummary.textContent = view.summary
      ? `Summary: ${view.summary}`
      : view.errorCode
        ? `Error: ${view.errorCode}`
        : "";
    detailSummary.hidden = !detailSummary.textContent;
    followBtn.textContent = `Follow: ${following ? "on" : "off"}`;
    stopSelected.hidden = view.status !== "running";
    stopSelected.disabled = readOnly || view.status !== "running";
    renderTranscript(transcripts.get(view.id));
  }

  const onSelection = (id) => {
    selectedId = id;
    if (id && !transcripts.has(id)) {
      deps.send({ type: "list_subagent_transcript", taskId: id });
    }
    scheduleRender();
  };
  const onTranscript = () => scheduleRender();
  const unsubRoster = subscribeSubagents(() => scheduleRender());
  transcriptListeners.add(onTranscript);
  selectionListeners.add(onSelection);
  scheduleRender();
  if (selectedId) {
    deps.send({ type: "list_subagent_transcript", taskId: selectedId });
  }

  const ticker = setInterval(() => {
    if (currentViews.some((view) => view.status === "running")) {
      scheduleRender();
    }
  }, 1000);

  return {
    element: root,
    destroy: () => {
      unsubRoster();
      transcriptListeners.delete(onTranscript);
      selectionListeners.delete(onSelection);
      if (renderTimer !== null) clearTimeout(renderTimer);
      clearInterval(ticker);
    },
  };
}
