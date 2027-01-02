import { createTranscriptState } from "./transcript-reducer.js";

let currentViews = [];
let selectedSubagentId = null;
const transcripts = new Map();
const rosterListeners = new Set();
const transcriptListeners = new Set();
const selectionListeners = new Set();
const transcriptCollapseState = new Map();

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
      ? Math.max(view.elapsedMs ?? 0, Date.now() - view.startedAt)
      : view.elapsedMs;
  return elapsed(ms);
}

function ensureTranscript(taskId, childSessionId) {
  let record = transcripts.get(taskId);
  if (!record) {
    record = createTranscriptState(taskId);
    transcripts.set(taskId, record);
  }
  if (childSessionId) record.setChildSessionId(childSessionId);
  return record;
}

export function setSubagentViews(views) {
  currentViews = Array.isArray(views) ? views : [];
  const liveIds = new Set(currentViews.map((view) => view.id));
  for (const taskId of [...transcripts.keys()]) {
    if (!liveIds.has(taskId)) {
      transcripts.delete(taskId);
      transcriptCollapseState.delete(taskId);
    }
  }
  if (selectedSubagentId && !liveIds.has(selectedSubagentId)) {
    selectedSubagentId = null;
  }
  for (const listener of rosterListeners) listener(currentViews);
  for (const listener of selectionListeners) listener(selectedSubagentId);
}

export function clearSubagentTranscripts() {
  currentViews = [];
  transcripts.clear();
  transcriptCollapseState.clear();
  selectedSubagentId = null;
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
  const record = ensureTranscript(transcript.taskId, transcript.childSessionId);
  record.loadSnapshot(transcript);
  for (const listener of transcriptListeners) listener(record);
}

export function applySubagentEvent(taskId, childSessionId, event) {
  if (typeof taskId !== "string" || !event) return;
  const record = ensureTranscript(taskId, childSessionId);
  if (!record.recordEvent(event, childSessionId)) return;
  for (const listener of transcriptListeners) listener(record);
}

export function selectSubagent(taskId) {
  if (selectedSubagentId === taskId) return;
  selectedSubagentId = taskId;
  for (const listener of selectionListeners) listener(selectedSubagentId);
}

export function formatSubagentElapsed(view) {
  return elapsedFor(view);
}

export function getSubagentViews() {
  return currentViews;
}

export function getRunningSubagentViews() {
  return currentViews.filter((view) => view.status === "running");
}

export function getSubagentTranscript(taskId) {
  return transcripts.get(taskId) ?? null;
}

export function subscribeSubagentTranscripts(listener) {
  transcriptListeners.add(listener);
  return () => transcriptListeners.delete(listener);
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

/**
 * Reconcile keyed live UI instead of replacing focused controls on each update.
 * Entry identity stays stable; text and attributes change in place. Open
 * details are deliberately owned by the user / explicit expansion state.
 */
export function reconcileStableChildren(container, incomingChildren) {
  const existing = [...container.children].filter(
    (child) => child.dataset?.stableKey,
  );
  const retained = new Set();

  function merge(current, incoming) {
    if (current.nodeType !== incoming.nodeType) return false;
    if (current.nodeType === 3) {
      if (current.nodeValue !== incoming.nodeValue) {
        current.nodeValue = incoming.nodeValue;
      }
      return true;
    }
    if (current.nodeType !== 1 || current.tagName !== incoming.tagName) {
      return false;
    }
    for (const attr of incoming.attributes) {
      if (attr.name === "open") continue;
      if (current.getAttribute(attr.name) !== attr.value) {
        current.setAttribute(attr.name, attr.value);
      }
    }
    for (const attr of [...current.attributes]) {
      if (attr.name === "open" || incoming.hasAttribute(attr.name)) continue;
      current.removeAttribute(attr.name);
    }
    const before = [...current.childNodes];
    const desired = [...incoming.childNodes];
    for (let index = 0; index < desired.length; index++) {
      const wanted = desired[index];
      let candidate = before[index];
      if (wanted.nodeType === 1 && wanted.dataset?.stableKey) {
        candidate = before.find(
          (node) =>
            node.nodeType === 1 &&
            node.dataset?.stableKey === wanted.dataset.stableKey,
        );
      }
      if (!candidate || !merge(candidate, wanted)) {
        current.insertBefore(wanted, before[index] ?? null);
        continue;
      }
      if (current.childNodes[index] !== candidate) {
        current.insertBefore(candidate, current.childNodes[index] ?? null);
      }
    }
    for (const child of [...current.childNodes].slice(desired.length)) {
      child.remove();
    }
    return true;
  }

  for (let index = 0; index < incomingChildren.length; index++) {
    const wanted = incomingChildren[index];
    const key = wanted.dataset?.stableKey;
    if (!key) throw new Error("live children require a stableKey");
    const current = existing.find((child) => child.dataset.stableKey === key);
    if (current && merge(current, wanted)) {
      retained.add(current);
      if (container.children[index] !== current) {
        container.insertBefore(current, container.children[index] ?? null);
      }
    } else {
      container.insertBefore(wanted, container.children[index] ?? null);
      retained.add(wanted);
    }
  }
  for (const child of [...container.children]) {
    if (!retained.has(child)) child.remove();
  }
}

function statusClass(status) {
  if (status === "running") return "running";
  if (status === "completed") return "done";
  return "error";
}

export function renderSubagentEntries(container, handle, deps, expandedTools) {
  const entries = handle?.state.entries ?? [];
  const taskId = handle?.state?.taskId ?? handle?.taskId ?? "";
  for (const details of container.querySelectorAll(
    "details[data-collapse-key]",
  )) {
    const key = details.dataset.collapseKey;
    if (details.open) expandedTools.add(key);
    else expandedTools.delete(key);
  }
  if (entries.length === 0) {
    const empty = element("div", "sa-empty", "Waiting for subagent output…");
    empty.dataset.stableKey = `${taskId}:empty`;
    reconcileStableChildren(container, [empty]);
    return;
  }
  const nodes = [];
  for (const [index, entry] of entries.entries()) {
    if (entry.kind === "truncated") {
      nodes.push(
        element(
          "div",
          "sa-entry sa-truncated",
          `… ${entry.dropped} earlier entries truncated`,
        ),
      );
    } else if (entry.kind === "user") {
      const promptEl = element("div", "sa-entry sa-prompt");
      promptEl.textContent = entry.text ?? "";
      nodes.push(promptEl);
    } else if (entry.kind === "thinking") {
      const details = element("details", "sa-thinking-block");
      const collapseKey = `thinking:${taskId}:${index}`;
      details.dataset.collapseKey = collapseKey;
      details.open = expandedTools.has(collapseKey);
      details.addEventListener("toggle", () => {
        if (details.open) expandedTools.add(collapseKey);
        else expandedTools.delete(collapseKey);
      });
      const summary = element("summary", "sa-thinking-summary", "Thinking");
      const body = element("div", "sa-thinking-body", entry.text ?? "");
      details.append(summary, body);
      nodes.push(details);
    } else if (entry.kind === "error") {
      nodes.push(
        element("div", "sa-entry sa-error", `Error: ${entry.text ?? ""}`),
      );
    } else if (entry.kind === "tool") {
      const details = element("details", `sa-tool sa-tool-${entry.status}`);
      details.dataset.toolCallId = entry.toolCallId;
      details.dataset.stableKey = `tool:${entry.toolCallId}`;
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
      output.textContent =
        entry.status === "running"
          ? entry.output || "waiting for output…"
          : entry.content || entry.output || "(no output)";
      details.append(output);
      if (Array.isArray(entry.diff) && entry.diff.length > 0) {
        const diff = element("pre", "sa-tool-diff");
        for (const line of entry.diff) {
          diff.append(
            element(
              "span",
              line.startsWith("+")
                ? "sa-diff-add"
                : line.startsWith("-")
                  ? "sa-diff-del"
                  : "",
              `${line}\n`,
            ),
          );
        }
        details.append(diff);
      }
      details.addEventListener("toggle", () => {
        if (details.open) expandedTools.add(entry.toolCallId);
        else expandedTools.delete(entry.toolCallId);
      });
      nodes.push(details);
    } else {
      const node = element("div", "sa-entry sa-assistant");
      if (typeof deps?.renderMarkdown === "function") {
        node.innerHTML = deps.renderMarkdown(entry.text ?? "");
      } else {
        node.textContent = entry.text ?? "";
      }
      nodes.push(node);
    }
  }
  for (const [index, node] of nodes.entries()) {
    const entry = entries[index];
    node.dataset.stableKey =
      entry.kind === "tool"
        ? `${taskId}:tool:${entry.toolCallId}`
        : `${taskId}:${entry.kind ?? "assistant"}:${index}`;
  }
  reconcileStableChildren(container, nodes);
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
    const atBottom =
      transcriptEl.scrollHeight -
        transcriptEl.scrollTop -
        transcriptEl.clientHeight <
      8;
    if (following === atBottom) return;
    following = atBottom;
    followBtn.textContent = `Follow: ${following ? "on" : "off"}`;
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
    item.dataset.stableKey = `row:${view.id}`;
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
    details.dataset.stableKey = `tool:${entry.toolCallId}`;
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

  function renderTranscript(handle) {
    const previousScrollTop = transcriptEl.scrollTop;
    for (const details of transcriptEl.querySelectorAll(
      "details[data-collapse-key]",
    )) {
      transcriptCollapseState.set(details.dataset.collapseKey, details.open);
    }
    const entries = handle?.state.entries ?? [];
    if (entries.length === 0) {
      const empty = element("div", "sa-empty", "No subagent activity yet");
      empty.dataset.stableKey = `${selectedId}:empty`;
      reconcileStableChildren(transcriptEl, [empty]);
      return;
    }
    const nodes = [];
    for (const [index, entry] of entries.entries()) {
      if (entry.kind === "truncated") {
        nodes.push(
          element(
            "div",
            "sa-entry sa-truncated",
            `… ${entry.dropped} earlier entries truncated`,
          ),
        );
      } else if (entry.kind === "user") {
        nodes.push(element("div", "sa-entry sa-prompt", `▶ ${entry.text}`));
      } else if (entry.kind === "thinking") {
        const details = element("details", "sa-thinking-block");
        const open =
          transcriptCollapseState.get(`${selectedId}:thinking:${index}`) !==
          false;
        details.open = open;
        details.dataset.collapseKey = `${selectedId}:thinking:${index}`;
        const summary = element("summary", "sa-thinking-summary", "Thinking");
        const body = element("div", "sa-thinking-body", entry.text ?? "");
        details.append(summary, body);
        nodes.push(details);
      } else if (entry.kind === "error") {
        nodes.push(element("div", "sa-entry sa-error", `Error: ${entry.text}`));
      } else if (entry.kind === "tool") {
        nodes.push(toolDetails(entry));
      } else {
        const node = element("div", "sa-entry sa-assistant");
        if (typeof deps.renderMarkdown === "function") {
          node.innerHTML = deps.renderMarkdown(entry.text ?? "");
        } else {
          node.textContent = entry.text ?? "";
        }
        nodes.push(node);
      }
    }
    for (const [index, node] of nodes.entries()) {
      const entry = entries[index];
      node.dataset.stableKey =
        entry.kind === "tool"
          ? `${selectedId}:tool:${entry.toolCallId}`
          : `${selectedId}:${entry.kind ?? "assistant"}:${index}`;
    }
    reconcileStableChildren(transcriptEl, nodes);
    transcriptEl.scrollTop = following
      ? transcriptEl.scrollHeight
      : previousScrollTop;
  }

  function render() {
    const readOnly = deps.getReadOnly();
    const views = currentViews.filter((view) => view.status === "running");
    if (!selectedId || !views.some((view) => view.id === selectedId)) {
      selectedId = views[0]?.id ?? null;
    }
    const running = views.length;
    summary.textContent =
      running > 0 ? `Subagents (${running} active)` : "Subagents";
    stopAll.disabled = readOnly || running === 0;
    stopAll.hidden = running === 0;

    reconcileStableChildren(
      list,
      views.map((view) => row(view)),
    );
    empty.textContent = "No active subagents";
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
    following = true;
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
