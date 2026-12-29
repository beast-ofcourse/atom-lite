import { hasWorkspaceDrag, readWorkspaceDrag } from "./file-drag.js";
import { FILE_KINDS, fileKind } from "./file-kind.js";
import { placeFloatingPopup } from "./popup-place.js";

const TAB_KINDS = {
  file: { icon: "i-file", title: "File" },
  pdf: { icon: "i-file", title: "PDF" },
  terminal: { icon: "i-terminal", title: "Terminal" },
  review: { icon: "i-diff", title: "Review" },
  goal: { icon: "i-goal", title: "Goal" },
  subagents: { icon: "i-agent", title: "Subagents" },
  "new-tab": { icon: "i-plus", title: "New tab" },
};

const RECENT_LIMIT = 12;
const DEFAULT_WIDTH = 520;
const MIN_WIDTH = 280;
const MAX_WIDTH = 900;
const DOCK_MOTION_MS = 200;
const PANE_FADE_MS = 140;

export function createWorkbench(deps) {
  const registry = new Map();
  const paneHosts = new Map();
  const tabs = [];
  const recent = [];
  const listeners = new AbortController();
  const { signal } = listeners;

  let activeId = null;
  let width = DEFAULT_WIDTH;
  let workspace = deps.getWorkspace();
  let returnFocus = null;
  let sequence = 0;
  let restoreGeneration = 0;
  // Tab registration runs synchronously after createWorkbench while the
  // async restore is still probing files; persisting in that window would
  // clobber the saved layout with the not-yet-restored (empty) tab list.
  let restoreSettled = false;
  let dragging = false;
  let open = false;
  let closeTimer = 0;
  let paneLeaveTimer = 0;
  let leavingPane = null;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let dropActive = false;

  const element = document.createElement("aside");
  element.className = "wb-dock";
  element.id = "wb-dock";
  element.hidden = true;
  element.setAttribute("aria-label", "Workbench");
  element.innerHTML = `
    <div class="wb-resizer" role="separator" aria-orientation="vertical"
         aria-label="Resize workbench" tabindex="0"></div>
    <div class="wb-tabs" role="tablist" aria-label="Workbench tabs"></div>
    <div class="wb-panes"></div>
  `;

  const strip = element.querySelector(".wb-tabs");
  const paneHost = element.querySelector(".wb-panes");
  const resizer = element.querySelector(".wb-resizer");

  const tabMenu = document.createElement("div");
  tabMenu.className = "wb-tab-menu-pop";
  tabMenu.hidden = true;
  tabMenu.setAttribute("role", "menu");
  tabMenu.setAttribute("aria-label", "Terminal tab actions");
  tabMenu.innerHTML = `
    <button type="button" class="wb-tab-menu-item" role="menuitem" data-action="rename">
      <svg class="icon" aria-hidden="true"><use href="#i-edit"></use></svg><span>Rename</span>
    </button>
    <button type="button" class="wb-tab-menu-item" role="menuitem" data-action="kill">
      <svg class="icon" aria-hidden="true"><use href="#i-x"></use></svg><span>Close shell</span>
    </button>
  `;
  document.body.append(tabMenu);
  let tabMenuTarget = null;

  const dropHint = document.createElement("div");
  dropHint.className = "wb-drop";
  dropHint.hidden = true;
  dropHint.setAttribute("role", "status");
  dropHint.innerHTML =
    '<svg class="icon" aria-hidden="true"><use href="#i-file"></use></svg><span>Drop to preview in workbench</span>';
  element.append(dropHint);

  function clearDrop() {
    toggle.classList.remove("is-drop-target");
    if (!dropActive) return;
    dropActive = false;
    dropHint.hidden = true;
    element.classList.remove("is-drop-target");
  }

  const plus = document.createElement("button");
  plus.type = "button";
  plus.className = "wb-plus";
  plus.title = "New tab";
  plus.setAttribute("aria-label", "New tab");
  plus.textContent = "+";
  plus.addEventListener("click", () => showNewTab(), { signal });

  const scrim = document.createElement("div");
  scrim.className = "wb-scrim";
  scrim.hidden = true;
  scrim.addEventListener("click", () => setOpen(false), { signal });
  document.body.append(scrim);

  // The page ships a static toggle so the header is complete before this
  // module loads on demand; adopt it when the host provides one and let the
  // host drive toggling through the api instead of a second listener.
  const adoptedToggle = Boolean(deps.toggleButton);
  const toggle = deps.toggleButton ?? document.createElement("button");
  if (!adoptedToggle) {
    toggle.type = "button";
    toggle.className = "icon-btn wb-toggle";
    toggle.setAttribute("aria-label", "Open workbench");
    toggle.setAttribute("aria-controls", element.id);
    toggle.setAttribute("aria-expanded", "false");
    toggle.title = "Workbench (Ctrl+Shift+R)";
    toggle.innerHTML =
      '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/></svg>';
    toggle.addEventListener("click", () => setOpen(!open), { signal });
    const toggleHost = deps.toggleHost ?? document.querySelector(".head-right");
    toggleHost?.append(toggle);
  }

  function storageKey(name) {
    return `atom-lite.workbench.${encodeURIComponent(workspace)}.${name}`;
  }

  function readJSON(name, fallback) {
    try {
      const raw = deps.storage.get(storageKey(name));
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function writeJSON(name, value) {
    try {
      deps.storage.set(storageKey(name), JSON.stringify(value));
    } catch {
      // Storage can be unavailable or full; the session still works in memory.
    }
  }

  function layout() {
    return { tabs, activeId, width };
  }

  function persist() {
    writeJSON("layout", layout());
    writeJSON("recent", recent);
  }

  function clampWidth(value) {
    return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(value)));
  }

  function setWidth(value, save = false) {
    width = clampWidth(value);
    element.style.setProperty("--wb-width", `${width}px`);
    if (save) writeJSON("layout", layout());
  }

  function isOverlay() {
    return window.matchMedia("(max-width: 1024px)").matches;
  }

  function canAnimate() {
    return !dragging && !reducedMotion.matches;
  }

  function finishClose() {
    clearTimeout(closeTimer);
    closeTimer = 0;
    element.removeEventListener("transitionend", onCloseEnd);
    element.hidden = true;
    element.dataset.presence = "closed";
    element.removeAttribute("inert");
    element.removeAttribute("aria-hidden");
    scrim.hidden = true;
    const focus = returnFocus;
    returnFocus = null;
    if (focus?.isConnected) focus.focus();
    else toggle.focus();
  }

  function onCloseEnd(event) {
    if (event.target !== element || event.propertyName !== "width" || open)
      return;
    finishClose();
  }

  function setOpen(next, { animate = true } = {}) {
    if (next === open) return;
    open = next;
    clearTimeout(closeTimer);
    closeTimer = 0;
    element.removeEventListener("transitionend", onCloseEnd);
    if (next) {
      returnFocus = document.activeElement;
      syncWorkspace();
      element.hidden = false;
      element.removeAttribute("inert");
      element.removeAttribute("aria-hidden");
      scrim.hidden = !isOverlay();
      document.body.classList.add("wb-open");
      toggle.setAttribute("aria-expanded", "true");
      toggle.setAttribute("aria-label", "Close workbench");
      writeJSON("open", true);
      if (!animate || !canAnimate()) {
        element.dataset.presence = "open";
      } else {
        element.dataset.presence = "opening";
        void element.offsetWidth;
        element.dataset.presence = "open";
      }
      focusActiveTab();
      return;
    }
    document.body.classList.remove("wb-open");
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-label", "Open workbench");
    writeJSON("open", false);
    if (!animate || !canAnimate() || element.hidden) {
      finishClose();
      return;
    }
    element.dataset.presence = "closing";
    element.setAttribute("aria-hidden", "true");
    element.setAttribute("inert", "");
    element.addEventListener("transitionend", onCloseEnd);
    closeTimer = window.setTimeout(finishClose, DOCK_MOTION_MS + 60);
  }

  function toggleOpen() {
    setOpen(!open);
  }

  function nextId() {
    sequence += 1;
    return `wb-${Date.now().toString(36)}-${sequence.toString(36)}`;
  }

  function kindInfo(kind) {
    return TAB_KINDS[kind] ?? { icon: "i-file", title: kind };
  }

  function iconElement(kind) {
    const icon = document.createElement("span");
    icon.className = "wb-tab-icon";
    icon.setAttribute("aria-hidden", "true");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "icon");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `#${kindInfo(kind).icon}`);
    svg.append(use);
    icon.append(svg);
    return icon;
  }

  function tabTitle(tab) {
    return tab.title || kindInfo(tab.kind).title;
  }

  function closeTabMenu(restoreFocus = false) {
    if (tabMenu.hidden) return;
    const button = tabMenuTarget?.button;
    tabMenu.hidden = true;
    button?.setAttribute("aria-expanded", "false");
    tabMenuTarget = null;
    if (restoreFocus) button?.focus();
  }

  function openTabMenu(button, tab) {
    const wasOpen = !tabMenu.hidden && tabMenuTarget?.tabId === tab.id;
    closeTabMenu();
    if (wasOpen) return;
    tabMenuTarget = { tabId: tab.id, button };
    button.setAttribute("aria-expanded", "true");
    tabMenu.hidden = false;
    placeFloatingPopup(tabMenu, button.getBoundingClientRect(), 6);
    tabMenu.querySelector('[data-action="rename"]')?.focus();
  }

  tabMenu
    .querySelector('[data-action="rename"]')
    ?.addEventListener("click", () => {
      const target = tabMenuTarget;
      closeTabMenu();
      if (!target) return;
      const row = strip.querySelector(
        `[data-tab-id="${CSS.escape(target.tabId)}"]`,
      );
      row?._startRename?.();
    });

  tabMenu
    .querySelector('[data-action="kill"]')
    ?.addEventListener("click", () => {
      const target = tabMenuTarget;
      closeTabMenu();
      if (!target) return;
      paneHosts.get(target.tabId)?._pane?.kill?.();
      closeTab(target.tabId, target.button);
    });

  document.addEventListener(
    "pointerdown",
    (event) => {
      if (
        tabMenu.hidden ||
        !(event.target instanceof Node) ||
        tabMenu.contains(event.target) ||
        tabMenuTarget?.button.contains(event.target)
      )
        return;
      closeTabMenu();
    },
    { capture: true, signal },
  );

  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || tabMenu.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      closeTabMenu(true);
    },
    { capture: true, signal },
  );

  function registerTabType(kind, factory) {
    if (typeof kind !== "string" || typeof factory !== "function") return;
    registry.set(kind, factory);
    for (const tab of tabs) {
      if (tab.kind !== kind) continue;
      const host = paneHosts.get(tab.id);
      if (host?.dataset.missing !== "true") continue;
      host.remove();
      paneHosts.delete(tab.id);
    }
    if (!activeId) showNewTab();
    else render();
  }

  function makePane(tab) {
    const host = document.createElement("div");
    host.className = "wb-pane";
    host.id = `wb-pane-${tab.id}`;
    host.setAttribute("role", "tabpanel");
    host.setAttribute("aria-labelledby", `wb-tab-${tab.id}`);
    host.hidden = true;

    const factory = registry.get(tab.kind);
    if (!factory) {
      host.dataset.missing = "true";
      host.className = "wb-pane wb-pane-error";
      host.textContent = `No pane available for ${tab.kind} tabs.`;
    } else {
      const pane = factory(deps, tab);
      host.append(pane?.element ?? document.createTextNode(""));
      host._pane = pane;
    }
    paneHost.append(host);
    paneHosts.set(tab.id, host);
    return host;
  }

  function ensurePane(tab) {
    return paneHosts.get(tab.id) ?? makePane(tab);
  }

  function focusActiveTab() {
    strip.querySelector('[role="tab"][aria-selected="true"]')?.focus();
  }

  function showNewTab() {
    setActive(null);
    focusActiveTab();
  }

  function resetPaneFade() {
    clearTimeout(paneLeaveTimer);
    paneLeaveTimer = 0;
    if (!leavingPane) return;
    leavingPane.hidden = true;
    leavingPane.removeAttribute("data-leaving");
    leavingPane.removeAttribute("aria-hidden");
    leavingPane = null;
  }

  function setActive(id, focusPane = false) {
    const previousId = activeId;
    activeId = tabs.some((tab) => tab.id === id) ? id : null;
    resetPaneFade();
    const fade = open && previousId !== activeId && canAnimate();
    const leaving = fade
      ? previousId === null
        ? newTabHost
        : paneHosts.get(previousId)
      : null;
    for (const tab of tabs) {
      const host = ensurePane(tab);
      delete host.dataset.entering;
      if (host === leaving) continue;
      host.hidden = tab.id !== activeId;
    }
    if (leaving !== newTabHost) newTabHost.hidden = activeId !== null;
    if (leaving && !leaving.hidden) {
      leaving.dataset.leaving = "true";
      leaving.setAttribute("aria-hidden", "true");
      leavingPane = leaving;
      paneLeaveTimer = window.setTimeout(resetPaneFade, PANE_FADE_MS);
    }
    const entering = activeId === null ? newTabHost : paneHosts.get(activeId);
    if (fade && entering && !entering.hidden) {
      void entering.offsetWidth;
      entering.dataset.entering = "true";
    }
    if (activeId !== null && focusPane)
      paneHosts.get(activeId)?._pane?.focus?.();
    renderStrip();
    if (restoreSettled) persist();
  }

  function insertTab(tab, { save = true, focusPane = false } = {}) {
    restoreGeneration += 1;
    restoreSettled = true;
    const entry = {
      id: typeof tab.id === "string" && tab.id ? tab.id : nextId(),
      kind: typeof tab.kind === "string" ? tab.kind : "file",
      title: typeof tab.title === "string" ? tab.title : "",
    };
    if (typeof tab.path === "string") entry.path = tab.path;
    if (typeof tab.terminalId === "string") entry.terminalId = tab.terminalId;
    if (tab.state && typeof tab.state === "object") entry.state = tab.state;
    tabs.push(entry);
    setActive(entry.id, focusPane);
    if (save) persist();
    return entry;
  }

  function openTab(tab = {}) {
    syncWorkspace();
    const kind = tab.kind;
    if (kind === "file" && typeof tab.path === "string") {
      const existing = tabs.find(
        (item) => item.kind === "file" && item.path === tab.path,
      );
      if (existing) {
        focusTab(existing.id);
        paneHosts.get(existing.id)?._pane?.select?.(tab.path);
        return existing;
      }
    } else if (kind === "review" || kind === "goal" || kind === "subagents") {
      const existing = tabs.find((item) => item.kind === kind);
      if (existing) {
        focusTab(existing.id);
        return existing;
      }
    }
    return insertTab(tab, { focusPane: true });
  }

  function closeTab(id, invoker = null) {
    const index = tabs.findIndex((tab) => tab.id === id);
    if (index === -1) return;
    if (tabMenuTarget?.tabId === id) closeTabMenu();
    const [tab] = tabs.splice(index, 1);
    const neighbour = tabs[index] ?? tabs[index - 1] ?? null;
    const hadFocus = strip.contains(document.activeElement);
    const paneHadFocus = Boolean(
      tab.kind === "terminal" &&
      paneHosts.get(id)?.contains(document.activeElement),
    );
    paneHosts.get(id)?._pane?.destroy?.();
    paneHosts.get(id)?.remove();
    paneHosts.delete(id);
    recent.unshift({ tab, closed: Date.now() });
    for (let i = recent.length - 1; i > 0; i -= 1) {
      if (recent[i].tab.id === id) recent.splice(i, 1);
    }
    recent.splice(RECENT_LIMIT);
    setActive(neighbour?.id ?? null);
    renderRecent();
    if (paneHadFocus) {
      if (invoker?.isConnected) invoker.focus();
      else if (strip.querySelector('[role="tab"][aria-selected="true"]'))
        focusActiveTab();
      else toggle.focus();
    } else if (hadFocus) focusActiveTab();
  }

  function focusTab(id) {
    if (!tabs.some((tab) => tab.id === id)) return null;
    setActive(id);
    focusActiveTab();
    return tabs.find((tab) => tab.id === id);
  }

  function focusTerminal() {
    if (document.activeElement?.classList?.contains("wb-tab-rename"))
      return true;
    const tab =
      tabs.find((item) => item.id === activeId && item.kind === "terminal") ??
      tabs.find((item) => item.kind === "terminal");
    if (!tab) return false;
    setOpen(true);
    focusTab(tab.id);
    paneHosts.get(tab.id)?._pane?.focus?.();
    return true;
  }

  function renameTab(id, title) {
    const tab = tabs.find((item) => item.id === id);
    if (!tab || typeof title !== "string" || tab.title === title) return;
    tab.title = title;
    renderStrip();
    persist();
  }

  function reopen(entry) {
    if (!entry?.tab) return;
    const position = recent.indexOf(entry);
    if (position !== -1) recent.splice(position, 1);
    openTab(entry.tab);
    renderRecent();
    persist();
  }

  function openGoal() {
    const existing = tabs.find((tab) => tab.kind === "goal");
    if (existing) {
      focusTab(existing.id);
      setOpen(true);
      return;
    }
    if (!registry.has("goal")) return;
    setOpen(true);
    openTab({ kind: "goal", title: "Goal" });
  }

  function openSubagents() {
    const existing = tabs.find((tab) => tab.kind === "subagents");
    if (existing) {
      focusTab(existing.id);
      setOpen(true);
      return;
    }
    if (!registry.has("subagents")) return;
    setOpen(true);
    openTab({ kind: "subagents", title: "Subagents" });
  }

  function openAction(action) {
    if (action === "review") {
      setOpen(true);
      openTab({ kind: "review", title: "Review" });
    } else if (action === "terminal") {
      const count = tabs.filter((tab) => tab.kind === "terminal").length + 1;
      setOpen(true);
      openTab({
        kind: "terminal",
        title: `Terminal ${count}`,
        terminalId: nextId(),
      });
    } else if (action === "file") {
      setOpen(true);
      openTab({ kind: "file", title: "Files" });
    }
  }

  function renderStrip() {
    closeTabMenu();
    const buttons = tabs.map((tab) => {
      const active = tab.id === activeId;
      const row = document.createElement("div");
      row.className = "wb-tab";
      row.dataset.active = String(active);
      row.dataset.tabId = tab.id;
      row.draggable = true;

      const select = document.createElement("button");
      select.type = "button";
      select.className = "wb-tab-select";
      select.id = `wb-tab-${tab.id}`;
      select.setAttribute("role", "tab");
      select.setAttribute("aria-selected", String(active));
      select.setAttribute("aria-controls", `wb-pane-${tab.id}`);
      select.tabIndex = active ? 0 : -1;
      select.title = tab.path
        ? `${tabTitle(tab)} — ${tab.path}`
        : tabTitle(tab);

      const icon = iconElement(tab.kind);

      const title = document.createElement("span");
      title.className = "wb-tab-title";
      title.textContent = tabTitle(tab);

      row._startRename = () => {
        if (row.querySelector(".wb-tab-rename")) return;
        const field = document.createElement("input");
        field.type = "text";
        field.className = "wb-tab-rename";
        field.value = tab.title;
        field.setAttribute("aria-label", `Rename ${tabTitle(tab)}`);
        let settled = false;

        const finish = (save, restoreFocus) => {
          if (settled) return;
          settled = true;
          const next = field.value.trim();
          const changed = save && next !== tab.title;
          if (changed) renameTab(tab.id, next);
          else {
            field.remove();
            title.hidden = false;
          }
          if (restoreFocus)
            document.getElementById(`wb-tab-${tab.id}`)?.focus();
        };

        for (const type of [
          "click",
          "dblclick",
          "pointerdown",
          "auxclick",
          "keydown",
          "keyup",
        ]) {
          field.addEventListener(type, (event) => event.stopPropagation());
        }
        field.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            finish(true, true);
          } else if (event.key === "Escape") {
            event.preventDefault();
            finish(false, true);
          }
        });
        field.addEventListener("blur", () => finish(true, false));
        title.hidden = true;
        row.append(field);
        field.focus();
        field.select();
      };

      const actions = [];
      if (tab.kind === "terminal") {
        const menu = document.createElement("button");
        menu.type = "button";
        menu.className = "wb-tab-menu";
        menu.setAttribute(
          "aria-label",
          `Terminal actions for ${tabTitle(tab)}`,
        );
        menu.setAttribute("aria-haspopup", "menu");
        menu.setAttribute("aria-expanded", "false");
        menu.innerHTML =
          '<svg class="icon" aria-hidden="true"><use href="#i-more"></use></svg>';
        menu.addEventListener("click", (event) => {
          event.stopPropagation();
          openTabMenu(menu, tab);
        });
        actions.push(menu);
      }

      const close = document.createElement("button");
      close.type = "button";
      close.className = "wb-tab-close";
      close.setAttribute("aria-label", `Close ${tabTitle(tab)}`);
      close.textContent = "×";
      close.addEventListener("click", (event) => {
        event.stopPropagation();
        closeTab(tab.id, close);
      });
      row.addEventListener("auxclick", (event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        closeTab(tab.id, close);
      });

      select.append(icon, title);
      select.addEventListener("click", () => focusTab(tab.id));
      row.append(select, ...actions, close);
      row.addEventListener("dragstart", (event) => {
        event.dataTransfer.setData("text/plain", tab.id);
        event.dataTransfer.effectAllowed = "move";
        row.classList.add("wb-tab-dragging");
      });
      row.addEventListener("dragend", () =>
        row.classList.remove("wb-tab-dragging"),
      );
      row.addEventListener("dragover", (event) => {
        if (
          hasWorkspaceDrag(event.dataTransfer) ||
          !event.dataTransfer.types.includes("text/plain")
        )
          return;
        event.preventDefault();
        const box = row.getBoundingClientRect();
        const after = event.clientX > box.left + box.width / 2;
        row.dataset.drop = after ? "after" : "before";
      });
      row.addEventListener("dragleave", () => delete row.dataset.drop);
      row.addEventListener("drop", (event) => {
        if (hasWorkspaceDrag(event.dataTransfer)) return;
        event.preventDefault();
        reorderTab(
          event.dataTransfer.getData("text/plain"),
          tab.id,
          row.dataset.drop === "after",
        );
        delete row.dataset.drop;
      });
      return row;
    });
    strip.replaceChildren(...buttons, plus);
  }

  strip.addEventListener(
    "mousedown",
    (event) => {
      if (event.detail !== 2 || !(event.target instanceof Element)) return;
      const row = event.target.closest(".wb-tab[data-tab-id]");
      if (!row || !event.target.closest(".wb-tab-title")) return;
      const tab = tabs.find((item) => item.id === row.dataset.tabId);
      if (tab?.kind !== "terminal") return;
      event.preventDefault();
      event.stopPropagation();
      row._startRename?.();
    },
    { capture: true, signal },
  );

  function reorderTab(id, targetId, after) {
    if (id === targetId) return;
    const from = tabs.findIndex((tab) => tab.id === id);
    if (from === -1) return;
    const [tab] = tabs.splice(from, 1);
    const target = tabs.findIndex((item) => item.id === targetId);
    tabs.splice(target + (after ? 1 : 0), 0, tab);
    renderStrip();
    persist();
  }

  function renderRecent() {
    recentList.replaceChildren();
    if (recent.length === 0) {
      const empty = document.createElement("p");
      empty.className = "wb-recent-empty";
      empty.textContent = "No recently closed tabs";
      recentList.append(empty);
      return;
    }
    for (const entry of recent) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "wb-recent-entry";
      const icon = iconElement(entry.tab.kind);
      const copy = document.createElement("span");
      copy.className = "wb-recent-copy";
      const title = document.createElement("strong");
      title.textContent = tabTitle(entry.tab);
      copy.append(title);
      if (entry.tab.path) {
        const path = document.createElement("small");
        path.textContent = entry.tab.path;
        copy.append(path);
      }
      const kind = document.createElement("span");
      kind.className = "wb-recent-kind";
      kind.textContent = kindInfo(entry.tab.kind).title;
      item.append(icon, copy, kind);
      item.addEventListener("click", () => reopen(entry));
      recentList.append(item);
    }
  }

  const newTabHost = document.createElement("div");
  newTabHost.className = "wb-pane wb-newtab";
  newTabHost.hidden = true;
  newTabHost.innerHTML = `
    <div class="wb-newtab-head">
      <h2>New tab</h2>
      <p>Review changes, run a shell, or open a file in this workspace</p>
    </div>
    <div class="wb-actions">
      <button type="button" class="wb-action" data-action="review">
        <span class="wb-action-icon" aria-hidden="true"><svg class="icon"><use href="#i-diff"></use></svg></span>
        <span class="wb-action-copy"><strong>Review</strong><small>See workspace changes</small></span>
        <kbd>Ctrl+Alt+R</kbd>
      </button>
      <button type="button" class="wb-action" data-action="terminal">
        <span class="wb-action-icon" aria-hidden="true"><svg class="icon"><use href="#i-terminal"></use></svg></span>
        <span class="wb-action-copy"><strong>Terminal</strong><small>Run a shell command</small></span>
        <kbd>Ctrl+Alt+T</kbd>
      </button>
      <button type="button" class="wb-action" data-action="file">
        <span class="wb-action-icon" aria-hidden="true"><svg class="icon"><use href="#i-file"></use></svg></span>
        <span class="wb-action-copy"><strong>Open file</strong><small>Browse the workspace</small></span>
        <kbd>Ctrl+Alt+P</kbd>
      </button>
    </div>
    <section class="wb-recent">
      <h3>Recently closed</h3>
      <div class="wb-recent-list"></div>
    </section>
  `;
  const recentList = newTabHost.querySelector(".wb-recent-list");
  for (const action of newTabHost.querySelectorAll(".wb-action")) {
    action.addEventListener("click", () => openAction(action.dataset.action));
  }
  paneHost.append(newTabHost);

  function sanitizeTabs(value) {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    return value
      .filter((tab) => {
        if (!tab || typeof tab.id !== "string" || typeof tab.kind !== "string")
          return false;
        if (seen.has(tab.id)) return false;
        seen.add(tab.id);
        return true;
      })
      .slice(0, 40)
      .map((tab) => {
        const legacyGoal = tab.kind === "tasks";
        return {
          id: tab.id,
          kind: legacyGoal ? "goal" : tab.kind,
          title: legacyGoal
            ? "Goal"
            : typeof tab.title === "string"
              ? tab.title
              : "",
          ...(typeof tab.path === "string" ? { path: tab.path } : {}),
          ...(typeof tab.terminalId === "string"
            ? { terminalId: tab.terminalId }
            : {}),
          ...(tab.state && typeof tab.state === "object"
            ? { state: tab.state }
            : {}),
        };
      });
  }

  async function fileExists(path, kind) {
    const probe = FILE_KINDS[kind]?.probe ?? FILE_KINDS.none.probe;
    try {
      const response = await deps.request(
        `/${probe.route}?path=${encodeURIComponent(path)}`,
        probe.headers ? { headers: probe.headers } : undefined,
      );
      await response.body?.cancel();
      return (
        response.ok || (probe.route === "media" && response.status === 416)
      );
    } catch {
      return false;
    }
  }

  async function restore() {
    const generation = ++restoreGeneration;
    restoreSettled = false;
    const data = readJSON("layout", {}) ?? {};
    setWidth(Number(data.width) || DEFAULT_WIDTH);
    const candidates = sanitizeTabs(data.tabs);
    const present = await Promise.all(
      candidates.map((tab) =>
        tab.kind === "file" && tab.path
          ? fileExists(tab.path, fileKind(tab.path))
          : true,
      ),
    );
    if (generation !== restoreGeneration || workspace !== deps.getWorkspace())
      return;
    restoreSettled = true;
    const kept = candidates.filter((_, index) => present[index]);
    tabs.push(...kept);
    const savedRecent = readJSON("recent", []);
    if (Array.isArray(savedRecent)) {
      for (const entry of savedRecent.slice(0, RECENT_LIMIT)) {
        const tab = sanitizeTabs([entry?.tab])[0];
        if (tab) recent.push({ tab, closed: Number(entry.closed) || 0 });
      }
    }
    activeId = tabs.some((tab) => tab.id === data.activeId)
      ? data.activeId
      : (tabs[0]?.id ?? null);
    // Persist a pruned layout once, so tabs for files that no longer exist
    // are not re-probed (and 404) on every boot.
    if (kept.length !== candidates.length) persist();
    render();
  }

  function render() {
    resetPaneFade();
    for (const tab of tabs) ensurePane(tab).hidden = tab.id !== activeId;
    newTabHost.hidden = activeId !== null;
    renderStrip();
    renderRecent();
  }

  function clearTabs() {
    for (const host of paneHosts.values()) {
      host._pane?.destroy?.();
      host.remove();
    }
    paneHosts.clear();
    tabs.length = 0;
    recent.length = 0;
    activeId = null;
  }

  function syncWorkspace() {
    const next = deps.getWorkspace();
    if (next === workspace) return;
    workspace = next;
    clearTabs();
    restore();
  }

  function baseName(path) {
    return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
  }

  function openDroppedFile(path, focus) {
    const existing = tabs.find(
      (tab) => tab.kind === "file" && tab.path === path,
    );
    if (existing) {
      if (focus) focusTab(existing.id);
      return;
    }
    const tab = {
      id: `file:${deps.getWorkspace()}:${path}`,
      kind: "file",
      title: baseName(path),
      path,
    };
    if (focus) openTab(tab);
    else insertTab(tab, { focusPane: false });
  }

  async function handleDrop(target) {
    const paths = readWorkspaceDrag(target.dataTransfer, deps);
    clearDrop();
    if (paths.length === 0) return;
    setOpen(true);
    const files = paths.filter((entry) => entry.type === "file");
    const folders = paths.filter((entry) => entry.type === "dir");
    for (const path of files.slice(1).map((entry) => entry.path)) {
      openDroppedFile(path, false);
    }
    if (files.length > 0) openDroppedFile(files[0].path, true);
    if (folders.length === 0) return;
    const existing = tabs.find((tab) => tab.kind === "file");
    if (existing) focusTab(existing.id);
    else openTab({ kind: "file", title: "Files" });
    const pane = paneHosts.get(activeId)?._pane;
    await pane?.reveal?.(folders[0].path);
  }

  element.addEventListener(
    "dragover",
    (event) => {
      if (!hasWorkspaceDrag(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      dropActive = true;
      dropHint.hidden = false;
      element.classList.add("is-drop-target");
    },
    { signal },
  );
  element.addEventListener(
    "dragleave",
    (event) => {
      if (element.contains(event.relatedTarget)) return;
      clearDrop();
    },
    { signal },
  );
  element.addEventListener(
    "drop",
    (event) => {
      if (!hasWorkspaceDrag(event.dataTransfer)) return;
      event.preventDefault();
      void handleDrop(event);
    },
    { signal },
  );
  const isComposerDrop = (target) =>
    target instanceof Element && Boolean(target.closest("#composer"));

  document.addEventListener(
    "dragover",
    (event) => {
      if (
        open ||
        isComposerDrop(event.target) ||
        !hasWorkspaceDrag(event.dataTransfer)
      )
        return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      toggle.classList.add("is-drop-target");
    },
    { signal },
  );
  document.addEventListener(
    "drop",
    (event) => {
      if (
        !open &&
        !isComposerDrop(event.target) &&
        hasWorkspaceDrag(event.dataTransfer)
      ) {
        event.preventDefault();
        toggle.classList.remove("is-drop-target");
        void handleDrop(event);
      }
    },
    { signal },
  );
  document.addEventListener("dragend", clearDrop, { signal });
  document.addEventListener("drop", clearDrop, { signal });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !dropActive) return;
      clearDrop();
      event.preventDefault();
      event.stopPropagation();
    },
    { capture: true, signal },
  );

  function onKeydown(event) {
    const modifier = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (modifier && event.shiftKey && key === "r") {
      event.preventDefault();
      toggleOpen();
      return;
    }
    if (modifier && event.shiftKey && key === "t") {
      event.preventDefault();
      reopen(recent[0]);
      return;
    }
    if (modifier && !event.shiftKey && !event.altKey && key === "j") {
      event.preventDefault();
      openGoal();
      return;
    }
    if (modifier && !event.shiftKey && !event.altKey && key === "g") {
      event.preventDefault();
      openSubagents();
      return;
    }
    if (modifier && !event.shiftKey && !event.altKey && key === "\\") {
      const pane =
        paneHosts.get(activeId)?._pane ??
        tabs
          .filter((tab) => tab.kind === "file")
          .map((tab) => paneHosts.get(tab.id)?._pane)
          .find(Boolean);
      if (pane?.toggleTree) {
        event.preventDefault();
        pane.toggleTree();
      }
      return;
    }
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && open) {
      const overlayOpen = [
        ...document.querySelectorAll(".modal-layer, [role=dialog]"),
      ].some((node) => !node.closest("[hidden]"));
      if (overlayOpen) return;
      event.preventDefault();
      setOpen(false);
      return;
    }
    if (!event.target?.closest?.(".wb-tab-select")) return;
    const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const buttons = [...strip.querySelectorAll('[role="tab"]')];
    const index = buttons.indexOf(event.target);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) %
            buttons.length;
    buttons[next]?.focus();
    buttons[next]?.click();
  }

  function endResize(event) {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove("wb-resizing");
    try {
      resizer.releasePointerCapture(event.pointerId);
    } catch {
      // The pointer may already have left the element.
    }
    setWidth(window.innerWidth - event.clientX, true);
  }

  resizer.addEventListener(
    "pointerdown",
    (event) => {
      dragging = true;
      resizer.setPointerCapture(event.pointerId);
      document.body.classList.add("wb-resizing");
      event.preventDefault();
    },
    { signal },
  );
  resizer.addEventListener(
    "pointermove",
    (event) => {
      if (dragging) setWidth(window.innerWidth - event.clientX);
    },
    { signal },
  );
  resizer.addEventListener("pointerup", endResize, { signal });
  resizer.addEventListener("pointercancel", endResize, { signal });
  resizer.addEventListener("dblclick", () => setWidth(DEFAULT_WIDTH, true), {
    signal,
  });
  resizer.addEventListener(
    "keydown",
    (event) => {
      const step = event.shiftKey ? 48 : 16;
      const delta =
        event.key === "ArrowLeft"
          ? -step
          : event.key === "ArrowRight"
            ? step
            : 0;
      if (!delta && event.key !== "Home") return;
      event.preventDefault();
      setWidth(event.key === "Home" ? DEFAULT_WIDTH : width + delta, true);
    },
    { signal },
  );

  const overlayQuery = window.matchMedia("(max-width: 1024px)");
  const syncOverlay = () => {
    scrim.hidden = !open || !overlayQuery.matches;
  };
  overlayQuery.addEventListener("change", syncOverlay, { signal });
  document.addEventListener("keydown", onKeydown, { signal });

  function destroy() {
    listeners.abort();
    clearDrop();
    clearTimeout(closeTimer);
    resetPaneFade();
    element.removeEventListener("transitionend", onCloseEnd);
    for (const host of paneHosts.values()) {
      host._pane?.destroy?.();
      host.remove();
    }
    paneHosts.clear();
    tabs.length = 0;
    recent.length = 0;
    tabMenu.remove();
    element.remove();
    if (!adoptedToggle) toggle.remove();
    scrim.remove();
    document.body.classList.remove("wb-open", "wb-resizing");
  }

  deps.registerTabType = registerTabType;

  const api = {
    element,
    destroy,
    toggleOpen,
    openTab,
    closeTab,
    focusTab,
    renameTab,
    focusTerminal,
    get activeTab() {
      return tabs.find((tab) => tab.id === activeId) ?? null;
    },
  };
  deps.openTab = api.openTab;
  deps.closeTab = api.closeTab;
  deps.focusTab = api.focusTab;
  deps.renameTab = api.renameTab;

  setWidth(width);
  restore();
  if (readJSON("open", false) === true) setOpen(true, { animate: false });
  return api;
}
