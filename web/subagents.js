let currentViews = [];
const listeners = new Set();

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

export function setSubagentViews(views) {
  currentViews = Array.isArray(views) ? views : [];
  for (const listener of listeners) listener(currentViews);
}

export function getSubagentViews() {
  return currentViews;
}

export function subscribeSubagents(listener) {
  listeners.add(listener);
  listener(currentViews);
  return () => listeners.delete(listener);
}

export function registerSubagents() {
  const toggle = document.getElementById("subagents-toggle");
  const badge = document.getElementById("subagents-badge");
  return subscribeSubagents((views) => {
    const running = views.filter((view) => view.status === "running").length;
    if (badge) {
      badge.textContent = running > 0 ? String(running) : "";
      badge.hidden = running === 0;
    }
    toggle?.classList.toggle("has-running", running > 0);
  });
}

export function createSubagentsPane(deps) {
  const root = element("div", "wb-subagents-pane");
  const header = element("div", "sa-header");
  const summary = element("div", "sa-summary", "Subagents");
  const stopAll = element("button", "wb-action sa-stop-all", "Stop all");
  stopAll.type = "button";
  header.append(summary, stopAll);

  const list = element("div", "sa-list");
  const empty = element("div", "sa-empty", "No subagents yet");
  root.append(header, list, empty);

  const expanded = new Set();
  stopAll.addEventListener("click", () => {
    if (deps.getReadOnly()) return;
    deps.send({ type: "stop_subagents" });
  });

  function row(view, readOnly) {
    const item = element("div", "sa-row");
    item.dataset.id = view.id;
    item.dataset.status = view.status;

    const main = element("div", "sa-row-main");
    const dot = element("span", `tool-status ${view.status === "running" ? "running" : view.status === "completed" ? "done" : "error"}`);
    dot.setAttribute("aria-hidden", "true");
    const body = element("div", "sa-row-body");
    body.append(
      element(
        "div",
        "sa-row-title",
        view.title || view.description || view.id,
      ),
      element(
        "div",
        "sa-row-meta",
        [view.agent, view.model, view.status, elapsed(view.elapsedMs)]
          .filter(Boolean)
          .join(" · "),
      ),
    );
    main.append(dot, body);

    const stop = element("button", "wb-action sa-stop", "Stop");
    stop.type = "button";
    stop.disabled = readOnly || view.status !== "running";
    stop.hidden = view.status !== "running";
    stop.addEventListener("click", (event) => {
      event.stopPropagation();
      if (deps.getReadOnly() || view.status !== "running") return;
      deps.send({ type: "stop_subagent", id: view.id });
    });
    main.append(stop);
    item.append(main);

    const details = element("div", "sa-row-details");
    details.hidden = !expanded.has(view.id);
    const lines = [
      `id: ${view.id}`,
      ...(view.childSessionID ? [`session: ${view.childSessionID}`] : []),
      ...(view.worktreeState ? [`worktree: ${view.worktreeState}`] : []),
      ...(view.errorCode ? [`error: ${view.errorCode}`] : []),
      ...(view.summary ? [`summary: ${view.summary}`] : []),
    ];
    for (const line of lines) details.append(element("div", "sa-detail-line", line));
    item.append(details);

    main.addEventListener("click", () => {
      if (expanded.has(view.id)) expanded.delete(view.id);
      else expanded.add(view.id);
      details.hidden = !expanded.has(view.id);
      item.classList.toggle("is-expanded", !details.hidden);
    });
    return item;
  }

  function render(views) {
    const readOnly = deps.getReadOnly();
    const running = views.filter((view) => view.status === "running").length;
    summary.textContent = `Subagents (${running} running)`;
    stopAll.disabled = readOnly || running === 0;
    stopAll.hidden = running === 0;
    list.replaceChildren(...views.map((view) => row(view, readOnly)));
    empty.hidden = views.length > 0;
  }

  const unsubscribe = subscribeSubagents(render);
  return { element: root, destroy: unsubscribe };
}
