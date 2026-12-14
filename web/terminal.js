import { loadTerminalEngine } from "./terminal-engine.js";
import { createTerminalConnection } from "./terminal-connection.js";
import { createQuoteToolbar } from "./terminal-quote.js";
import { classifyTerminalError } from "./terminal-error.js";

const RESIZE_DEBOUNCE_MS = 100;
const FONT_SIZE = 14;
const REPLAY_MAX_CHARS = 100_000;
const CAPPED_NOTICE = "Output limit reached; earlier output was dropped.";
const OPENED_KEY = "atom-lite.web.terminal.opened";
const OSC8_PATTERN = /\x1b\]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;

function trimReplay(text) {
  if (text.length <= REPLAY_MAX_CHARS) return text;
  const cut = text.length - REPLAY_MAX_CHARS;
  const esc = text.indexOf("\x1b", cut);
  return esc > cut ? text.slice(esc) : text.slice(cut);
}

const THEME_FALLBACKS = {
  dark: { fg: "#ececec", bg: "#212121", focus: "#a8c7fa" },
  light: { fg: "#0d0d0d", bg: "#ffffff", focus: "#0b57d0" },
};

let terminalCounter = 0;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createId() {
  terminalCounter += 1;
  return (
    globalThis.crypto?.randomUUID?.() ??
    `terminal-${Date.now()}-${terminalCounter}`
  );
}

function resolveToken(name, depth = 0) {
  if (depth > 8) return "";
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
  if (!raw) return "";
  const reference = /^var\(\s*(--[^)\s]+)\s*\)$/.exec(raw);
  if (reference) return resolveToken(reference[1], depth + 1);
  return /^#[0-9a-fA-F]{8}$/.test(raw) ? raw.slice(0, 7) : raw;
}

function withAlpha(color, alpha) {
  const hex = /^#([0-9a-fA-F]{6})$/.exec(color);
  if (!hex) return color;
  const value = Number.parseInt(hex[1], 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

function readTheme() {
  const dark = document.documentElement.dataset.theme !== "light";
  const fallback = dark ? THEME_FALLBACKS.dark : THEME_FALLBACKS.light;
  const foreground = resolveToken("--text") || fallback.fg;
  const focus = resolveToken("--focus") || fallback.focus;
  return {
    fontFamily: resolveToken("--font-mono") || "monospace",
    colors: {
      foreground,
      background: resolveToken("--bg") || fallback.bg,
      cursor: foreground,
      selectionBackground: withAlpha(focus, dark ? 0.25 : 0.2),
    },
  };
}

function refusalText(message) {
  const raw = typeof message === "string" ? message : "";
  switch (classifyTerminalError(message)) {
    case "empty":
      return "The terminal could not be opened.";
    case "read-only":
      return "Terminal is unavailable in read-only mode.";
    case "plan":
      return "Terminal is unavailable in plan mode.";
    case "permission":
      return "Terminal access was denied by permissions.";
    case "approval":
      return "Terminal approval was denied.";
    default:
      return raw;
  }
}

function openedTerminals(deps) {
  try {
    const value = JSON.parse(deps.storage?.get(OPENED_KEY) ?? "[]");
    return Array.isArray(value)
      ? value.filter((id) => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

function markOpened(deps, id) {
  const ids = openedTerminals(deps);
  if (ids.includes(id)) return;
  deps.storage?.set(OPENED_KEY, JSON.stringify([...ids, id].slice(-20)));
}

function trackOsc8(data, uris) {
  const text = typeof data === "string" ? data : new TextDecoder().decode(data);
  OSC8_PATTERN.lastIndex = 0;
  let match;
  while ((match = OSC8_PATTERN.exec(text)) !== null) {
    if (match[1] && !uris.includes(match[1])) uris.push(match[1]);
  }
}

function registerOsc8Links(term, uris) {
  // ghostty-web 0.4.0 keeps hyperlink URIs private, so map them to cell IDs in first-seen order.
  term.registerLinkProvider({
    provideLinks(y, callback) {
      const line = term.buffer.active.getLine(y);
      if (!line) return callback(undefined);
      const links = [];
      let id = 0;
      let start = 0;
      for (let x = 0; x <= line.length; x += 1) {
        const next =
          x < line.length ? (line.getCell(x)?.getHyperlinkId?.() ?? 0) : 0;
        if (next === id) continue;
        if (id > 0 && uris[id - 1]) {
          links.push({
            text: uris[id - 1],
            range: { start: { x: start, y }, end: { x: x - 1, y } },
            activate() {},
          });
        }
        id = next;
        start = x;
      }
      callback(links.length > 0 ? links : undefined);
    },
  });
}

function linkTarget(text) {
  if (!text || text.length > 4096 || text.trim() !== text) return "blocked";
  if (/[\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(text))
    return "blocked";
  if (!URL.canParse(text)) return "blocked";
  const url = new URL(text);
  if (url.username || url.password) return "blocked";
  if (/^https?:\/\//i.test(text) || url.protocol === "mailto:") return "open";
  return "blocked";
}

function createTerminalPane(deps, tab) {
  const terminalId =
    typeof tab?.terminalId === "string" && tab.terminalId
      ? tab.terminalId
      : createId();
  const attachmentId = createId();

  const root = element("div", "terminal-pane");
  root.dataset.terminalId = terminalId;

  const header = element("div", "terminal-header");
  const name = element("span", "terminal-name", tab?.title || "Terminal");
  header.append(name);

  const surface = element("div", "terminal-surface");
  surface.tabIndex = -1;
  surface.setAttribute("dir", "ltr");
  surface.setAttribute("aria-label", `${name.textContent} terminal`);

  const state = element("div", "terminal-state");
  const stateText = element("span", "terminal-state-text");
  const retry = element("button", "terminal-state-retry", "Retry");
  retry.type = "button";
  state.append(stateText, retry);
  state.hidden = true;

  root.append(header, surface, state);

  const cleanups = [];
  const instanceCleanups = [];
  let disposed = false;
  let loadedEngine = null;
  let term = null;
  let fit = null;
  let connection = null;
  let quote = null;
  let replayText = "";
  let unsub = null;
  let resizeObserver = null;
  let themeObserver = null;
  let measureFrame = null;
  let sizeTimer = null;
  let appliedThemeKey = null;
  let lastDpr = 1;
  let isLive = false;
  let focusTimer = null;
  let pendingDims = null;
  let measuredOnce = false;
  let wasVisible = false;
  let everAttached = false;
  let capped = false;
  const linkUris = [];

  function listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    cleanups.push(() => target.removeEventListener(type, handler, options));
  }

  function listenInstance(target, type, handler) {
    target.addEventListener(type, handler);
    instanceCleanups.push(() => target.removeEventListener(type, handler));
  }

  function showState(text, canRetry, tone = "info") {
    stateText.textContent = text;
    retry.hidden = !canRetry;
    state.dataset.tone = tone;
    state.hidden = false;
  }

  function hideState() {
    state.hidden = true;
  }

  function focus() {
    if (disposed || !term) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLInputElement &&
      active.closest('[role="tablist"]')
    )
      return;
    const apply = () => {
      if (disposed || !term) return;
      if (term.textarea) term.textarea.focus({ preventScroll: true });
      else term.focus();
    };
    apply();
    clearTimeout(focusTimer);
    focusTimer = setTimeout(apply, 0);
  }

  function applySize() {
    if (pendingDims && connection) connection.size(pendingDims);
    pendingDims = null;
  }

  function refreshRendererSharpness() {
    const dpr = window.devicePixelRatio || 1;
    if (dpr === lastDpr || !term) return;
    lastDpr = dpr;
    if (term.renderer) term.renderer.devicePixelRatio = dpr;
    term.renderer?.remeasureFont?.();
    if (term.cols > 1) {
      const { cols, rows } = term;
      term.resize(cols - 1, rows);
      term.resize(cols, rows);
    }
  }

  function measure() {
    if (disposed || !term || !fit || measureFrame !== null) return;
    measureFrame = requestAnimationFrame(() => {
      measureFrame = null;
      if (disposed || !term || !fit) return;
      const width = surface.clientWidth;
      const height = surface.clientHeight;
      const visible = width > 0 && height > 0;
      if (visible && !wasVisible) focus();
      wasVisible = visible;
      if (!visible) return;
      refreshRendererSharpness();
      const dims = fit.proposeDimensions();
      if (!dims || dims.cols < 1 || dims.rows < 1) return;
      if (isLive && (dims.cols !== term.cols || dims.rows !== term.rows)) {
        term.resize(dims.cols, dims.rows);
      }
      pendingDims = dims;
      if (!measuredOnce) {
        measuredOnce = true;
        applySize();
        return;
      }
      if (sizeTimer !== null) return;
      sizeTimer = setTimeout(() => {
        sizeTimer = null;
        applySize();
      }, RESIZE_DEBOUNCE_MS);
    });
  }

  function bindInstance() {
    const textarea = term.textarea;
    if (textarea) {
      listenInstance(textarea, "focus", () => {
        term.options.cursorBlink = true;
      });
      listenInstance(textarea, "blur", () => {
        term.options.cursorBlink = false;
      });
    }

    term.attachCustomKeyEventHandler((event) => {
      const key = event.key.toLowerCase();
      if (event.ctrlKey && event.shiftKey && !event.metaKey && key === "c") {
        if (term.hasSelection()) document.execCommand("copy");
        return true;
      }
      if (
        event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        key === "backspace"
      ) {
        term.input("\x15", true);
        return true;
      }
      if (
        event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.code !== "KeyV" &&
        event.code !== "KeyC" &&
        event.key.length === 1
      )
        return true;
      return false;
    });

    if (typeof deps.quoteTerminalText === "function") {
      quote = createQuoteToolbar({
        term,
        container: surface,
        onQuote: deps.quoteTerminalText,
      });
      instanceCleanups.push(() => quote.dispose());
    }

    const subscription = term.onData((data) => connection.input(data));
    instanceCleanups.push(() => subscription.dispose());
  }

  function createInstance(loaded, replay, size) {
    const theme = readTheme();
    appliedThemeKey = JSON.stringify(theme);
    lastDpr = window.devicePixelRatio || 1;
    term = new loaded.mod.Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      fontSize: FONT_SIZE,
      fontFamily: theme.fontFamily,
      allowTransparency: false,
      convertEol: false,
      theme: theme.colors,
      scrollback: 10_000,
      ghostty: loaded.ghostty,
    });
    fit = new loaded.mod.FitAddon();
    term.loadAddon(fit);
    term.open(surface);
    if (size) term.resize(size.cols, size.rows);
    registerOsc8Links(term, linkUris);
    if (replay) term.write(replay);
    bindInstance();
    term.options.cursorBlink = false;
    measure();
  }

  function disposeInstance() {
    for (const cleanup of instanceCleanups.splice(0).reverse()) {
      try {
        cleanup();
      } catch {
        // One failed teardown step must not block the remaining ones.
      }
    }
    try {
      term?.dispose();
    } catch {
      // A disposed emulator still releases its DOM and WASM resources.
    }
    term = null;
    fit = null;
    quote = null;
  }

  function onThemeChange() {
    if (disposed || !term || !loadedEngine) return;
    if (JSON.stringify(readTheme()) === appliedThemeKey) return;
    const size = { cols: term.cols, rows: term.rows };
    const hadFocus = surface.contains(document.activeElement);
    const viewY = Math.round(term.viewportY || 0);
    disposeInstance();
    createInstance(loadedEngine, replayText, size);
    if (viewY > 0) term.scrollLines?.(-viewY);
    if (hadFocus) focus();
  }

  function bindUi() {
    listen(
      surface,
      "copy",
      (event) => {
        const selection = term.getSelection();
        if (!selection || !event.clipboardData) return;
        event.preventDefault();
        event.clipboardData.setData("text/plain", selection);
      },
      true,
    );
    listen(
      surface,
      "paste",
      (event) => {
        const data =
          event.clipboardData?.getData("text/plain") ??
          event.clipboardData?.getData("text") ??
          "";
        if (!data) return;
        event.preventDefault();
        event.stopPropagation();
        term.paste(data);
      },
      true,
    );
    listen(surface, "pointerdown", () => {
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== surface &&
        !surface.contains(active)
      ) {
        active.blur();
      }
      connection?.interact();
      focus();
    });
    listen(
      surface,
      "click",
      (event) => {
        if (
          event.button !== 0 ||
          event.altKey ||
          (!event.ctrlKey && !event.metaKey && !event.shiftKey)
        )
          return;
        const text = term.currentHoveredLink?.text;
        if (typeof text !== "string") return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (linkTarget(text) !== "open") return;
        if (window.confirm(`Open ${text}?`)) {
          window.open(text, "_blank", "noopener,noreferrer");
        }
      },
      true,
    );

    resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(surface);
    cleanups.push(() => resizeObserver.disconnect());
    listen(window, "resize", measure);
    document.fonts?.ready.then(() => {
      term?.renderer?.remeasureFont?.();
      measure();
    });
    themeObserver = new MutationObserver(onThemeChange);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-theme-mode"],
    });
    cleanups.push(() => themeObserver.disconnect());
  }

  function open(loaded) {
    loadedEngine = loaded;
    connection = createTerminalConnection({
      id: terminalId,
      attachmentId,
      resume: openedTerminals(deps).includes(terminalId),
      readOnly: () => Boolean(deps.getReadOnly?.()),
      write(data, done) {
        if (disposed || !term) {
          done();
          return;
        }
        trackOsc8(data, linkUris);
        replayText = trimReplay(replayText + data);
        term.write(data, done);
      },
      applySize(size) {
        if (disposed || !term || !size) return;
        term.resize(size.cols, size.rows);
        measure();
      },
      sendInput({ frame, data }) {
        if (typeof deps.sendBinary === "function") deps.sendBinary(frame);
        else deps.send({ type: "terminal_input", id: terminalId, data });
      },
      sendText: (message) => deps.send(message),
      onCreated() {
        markOpened(deps, terminalId);
      },
      onState(value) {
        isLive = value === "live";
        if (value === "loading") showState("Connecting to terminal…", false);
        else if (value === "replaying") {
          everAttached = true;
          markOpened(deps, terminalId);
          showState("Restoring terminal…", false);
        } else if (value === "live") {
          measure();
          if (capped) showState(CAPPED_NOTICE, false, "warn");
          else hideState();
        }
      },
      onCapped() {
        capped = true;
        showState(CAPPED_NOTICE, false, "warn");
      },
      onRole(role) {
        surface.dataset.role = role;
      },
      onFailure(message) {
        const text = refusalText(message);
        showState(text, true, "error");
        deps.toast?.(text, "warn");
      },
      onExit(code) {
        const suffix = Number.isInteger(code) ? ` (${code})` : "";
        showState(`Process exited${suffix}.`, false);
      },
    });
    createInstance(loaded, "", null);
    bindUi();
  }

  function start() {
    if (disposed) return;
    capped = false;
    if (term && connection && loadedEngine) {
      const size = { cols: term.cols, rows: term.rows };
      replayText = "";
      linkUris.length = 0;
      disposeInstance();
      createInstance(loadedEngine, "", size);
      connection.retry();
      return;
    }
    showState("Connecting to terminal…", false);
    loadTerminalEngine(deps.token).then(
      (loaded) => {
        if (!disposed) open(loaded);
      },
      () => {
        if (!disposed)
          showState("Terminal engine failed to load.", true, "error");
      },
    );
  }

  retry.addEventListener("click", start);
  unsub = deps.onSocket((message) => connection?.handleMessage(message));
  start();

  return {
    element: root,
    focus,
    kill() {
      if (!disposed) connection?.kill();
    },
    destroy() {
      if (disposed) return;
      disposed = true;
      unsub?.();
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
      clearTimeout(sizeTimer);
      clearTimeout(focusTimer);
      if (measureFrame !== null) cancelAnimationFrame(measureFrame);
      disposeInstance();
      cleanups
        .splice(0)
        .reverse()
        .forEach((cleanup) => {
          try {
            cleanup();
          } catch {
            // A single failed listener removal must not block the rest of teardown.
          }
        });
      connection?.dispose();
      if (everAttached) {
        deps.send({ type: "terminal_detach", id: terminalId, attachmentId });
      }
      root.remove();
    },
  };
}

export function registerTerminal(deps) {
  deps.registerTabType("terminal", (paneDeps, tab) =>
    createTerminalPane(paneDeps, tab),
  );
}
