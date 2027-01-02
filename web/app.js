// Browser client for the Atom-lite web surface.
//
// Protocol (HTTP JSON + SSE via web/transport.js), backed by the daemon API:
//   server -> hello | event | replay | turn_start | turn_stopping | turn_end
//             | input_queued | approval_request | approval_resolved
//             | question_request | question_resolved
//             | workspace_pick_cancelled | sessions
//             | session_changed | workspace_changed
//             | model_changed | runtime_state | models | notice
//             | prompt_rewritten | prompt_rewrite_failed
//             | btw_answer | btw_error | goal_state
//             | agents | agent_changed | attachment | attachment_removed
//             | skills | mcp | tools | subagents | subagents_transcript
//             | directory | control | error
//             | terminal_started | terminal_output | terminal_exited
//   client -> input | stop | list_subagents | list_subagent_transcript
//             | stop_subagent | stop_subagents
//             | approval | question_response | question_dismiss
//   event -> ... | subagent_event
//             | list_sessions | new_session | resume_session
//             | rename_session | delete_session | switch_model | list_agents
//             | switch_agent | pick_workspace | browse_directory
//             | switch_workspace | set_variant | set_effort | set_mode
//             | rewrite_prompt | btw | cancel_btw
//             | set_goal | set_goal_criteria | set_goal_constraints
//             | goal_action | refresh_models | attach_file | remove_attachment
//             | list_skills | list_mcp | set_mcp_enabled
//             | list_tools | set_tool_enabled
//             | terminal_open | terminal_input | terminal_resize | terminal_close
//
// HTTP (token + workspace in the query string), used by the workbench tabs:
//   GET /tree?path=… | GET /file?path=… | PUT /file?path=… | GET /diff
//   plus the existing tokenized /image, /media, /download, and /vendor routes.

import { buildDiffModel } from "./diff.js";
import { isTypeToFocusKey } from "./dom.js";
import { imageUrl, setWorkspace } from "./file-urls.js";
import { createDaemonTransport } from "./transport.js";
import { installMath, isMathFence, renderMathBlock } from "./math.js";
import { createPacedText, firstChangedBlock } from "./stream-text.js";
import {
  PREVIEW_MAX_CHARS,
  PREVIEW_MESSAGE_SOURCE,
  THEME_TOKENS,
  buildPreviewDocument,
  canonicalInlineTag,
  classifyFenceLanguage,
  classifyFragment,
  clampPreviewHeight,
  isPreviewMessage,
  parseXml,
  sanitizeThemeTokens,
} from "./inline-preview.js";
import { replaceSpeechSegment, speechSegment } from "./speech-text.js";
import { TERMINAL_QUOTE_MAX_CHARS } from "./terminal-quote.js";
import {
  DEFAULT_WEB_THEME,
  WEB_THEME_NAME_STORAGE_KEY,
  WEB_THEME_STORAGE_KEY,
  WEB_THEMES,
  isWebThemeId,
  isWebThemeMode,
} from "./themes.js";
import {
  applySubagentEvent,
  createSubagentsPane,
  formatSubagentElapsed,
  getRunningSubagentViews,
  getSubagentTranscript,
  getSubagentViews,
  refreshSubagents,
  registerSubagents,
  renderSubagentEntries,
  reconcileStableChildren,
  selectSubagent,
  setSubagentTranscript,
  setSubagentViews,
  clearSubagentTranscripts,
  subscribeSubagentTranscripts,
  subscribeSubagents,
} from "./subagents.js";
// The workbench bundle (workbench, files, office/pdf/review/terminal panes)
// and the @ mention picker load on demand via ensureWorkbench() /
// ensureMentionPicker() below, so a chat-only session never parses them.

const TOKEN = window.__ATOM_TOKEN__ || "";
const transcriptEl = document.getElementById("transcript");
const jumpLatestEl = document.getElementById("jump-latest");
let renderTarget = transcriptEl;
const metaEl = document.getElementById("meta");
const modelNameEl = document.getElementById("model-name");
const roleEl = document.getElementById("role");
const sessionsEl = document.getElementById("sessions");
const sessionSearchEl = document.getElementById("session-search");
const newSessionEl = document.getElementById("new-session");
const composerEl = document.getElementById("composer");
const inputEl = document.getElementById("input");
const sendEl = document.getElementById("send");
const sendIcon = sendEl.querySelector("use");
const queuedEl = document.getElementById("queued");
const contextButton = document.getElementById("context-button");
const contextRingArc = document.getElementById("context-ring-arc");
const contextPctEl = document.getElementById("context-pct");
const contextPopover = document.getElementById("context-popover");
const subagentStrip = document.getElementById("subagent-strip");
const subagentBackMain = document.getElementById("subagent-back-main");
const subagentStripPills = document.getElementById("subagent-strip-pills");
const subagentStripMeta = document.getElementById("subagent-strip-meta");
const subagentStripStop = document.getElementById("subagent-strip-stop");
const subagentStage = document.getElementById("subagent-stage");
const subagentStageInner = document.getElementById("subagent-stage-inner");
const subagentComposerHint = document.getElementById("subagent-composer-hint");
const subagentHintText = document.getElementById("subagent-hint-text");
const subagentComposerReturn = document.getElementById(
  "subagent-composer-return",
);
const compactionNoticeEl = document.getElementById("compaction-notice");
const sidebarToggle = document.getElementById("sidebar-toggle");
const sidebarClose = document.getElementById("sidebar-close");
const sidebarScrim = document.getElementById("sidebar-scrim");
const sidebarResizer = document.getElementById("sidebar-resizer");
const approvalLayer = document.getElementById("approval-layer");
const approvalTool = document.getElementById("approval-tool");
const approvalCommand = document.getElementById("approval-command");
const approvalCwd = document.getElementById("approval-cwd");
const questionModal = document.getElementById("question-modal");
const questionFields = document.getElementById("question-fields");
const questionDesc = document.getElementById("question-desc");
const questionClose = document.getElementById("question-close");
const questionCancel = document.getElementById("question-cancel");
const questionSubmit = document.getElementById("question-submit");
const questionProgress = document.getElementById("question-progress");
const btwModal = document.getElementById("btw-modal");
const btwQuestionEl = document.getElementById("btw-question");
const btwForm = document.getElementById("btw-form");
const btwInput = document.getElementById("btw-input");
const btwLoadingEl = document.getElementById("btw-loading");
const btwAnswerEl = document.getElementById("btw-answer");
const btwErrorEl = document.getElementById("btw-error");
const btwDismiss = document.getElementById("btw-dismiss");
const toastEl = document.getElementById("toast");
const modelButton = document.getElementById("model-button");
const modelModal = document.getElementById("model-modal");
const modelSearch = document.getElementById("model-search");
const modelRefresh = document.getElementById("model-refresh");
const modelList = document.getElementById("model-list");
const agentButton = document.getElementById("agent-button");
const agentNameEl = document.getElementById("agent-name");
const agentModal = document.getElementById("agent-modal");
const agentList = document.getElementById("agent-list");
const skillsModal = document.getElementById("skills-modal");
const skillsList = document.getElementById("skills-list");
const mcpModal = document.getElementById("mcp-modal");
const mcpList = document.getElementById("mcp-list");
const mcpRefresh = document.getElementById("mcp-refresh");
const toolsModal = document.getElementById("tools-modal");
const toolsList = document.getElementById("tools-list");
const toolsRefresh = document.getElementById("tools-refresh");
const toolsCount = document.getElementById("tools-count");
const providerModal = document.getElementById("provider-modal");
const providerList = document.getElementById("provider-list");
const providerRefresh = document.getElementById("provider-refresh");
const providerKeyForm = document.getElementById("provider-key-form");
const providerKeyTitle = document.getElementById("provider-key-title");
const providerKeyLink = document.getElementById("provider-key-link");
const providerKeyInput = document.getElementById("provider-key-input");
const providerKeyHint = document.getElementById("provider-key-hint");
const providerKeyError = document.getElementById("provider-key-error");
const providerKeyCancel = document.getElementById("provider-key-cancel");
const providerKeySave = document.getElementById("provider-key-save");
const attachButton = document.getElementById("attach-button");
const rewriteButton = document.getElementById("rewrite-button");
const fileInput = document.getElementById("file-input");
const attachmentsEl = document.getElementById("attachments");
const workspacePathEl = document.getElementById("workspace-path");
const workspacePathText = document.getElementById("workspace-path-text");
const homeKernelEl = document.getElementById("home-kernel");
const kernelMarkEl = document.getElementById("kernel-mark");
const kernelElectronEl = document.getElementById("kernel-electron");
const kernelModeEl = document.getElementById("kernel-mode");
const kernelSecretEl = document.getElementById("kernel-secret");
const settingsToggle = document.getElementById("settings-toggle");
const settingsModal = document.getElementById("settings-modal");
const suppressedToggle = document.getElementById("suppressed-toggle");
const modeControl = document.getElementById("mode-control");
const themeGrid = document.getElementById("theme-grid");
const sessionMenu = document.getElementById("session-menu");
const sessionPinLabel = document.getElementById("session-pin-label");
const slashMenu = document.getElementById("slash-menu");
const renameModal = document.getElementById("rename-modal");
const renameForm = document.getElementById("rename-form");
const renameInput = document.getElementById("rename-input");
const deleteModal = document.getElementById("delete-modal");
const deleteDesc = document.getElementById("delete-desc");
const deleteConfirm = document.getElementById("delete-confirm");
const workspaceModal = document.getElementById("workspace-modal");
const workspacePathInput = document.getElementById("workspace-path-input");
const workspaceUp = document.getElementById("workspace-up");
const workspaceGo = document.getElementById("workspace-go");
const dirList = document.getElementById("dir-list");
const workspaceUse = document.getElementById("workspace-use");
const paletteModal = document.getElementById("palette-modal");
const paletteInput = document.getElementById("palette-input");
const paletteList = document.getElementById("palette-list");
const effortButton = document.getElementById("effort-button");
const effortLabel = document.getElementById("effort-label");
const effortMenu = document.getElementById("effort-menu");
const modeButton = document.getElementById("mode-button");
const modeLabel = document.getElementById("mode-label");
const modeMenu = document.getElementById("mode-menu");
const imageModal = document.getElementById("image-modal");
const imagePreview = document.getElementById("image-preview");
const imageCaption = document.getElementById("image-caption");
const micButton = document.getElementById("mic-button");
const micIcon = micButton.querySelector("use");
const goalPanel = document.getElementById("goal-panel");
const goalToggle = document.getElementById("goal-toggle");
const subagentsToggle = document.getElementById("subagents-toggle");
const goalSection = document.getElementById("goal-section");
const goalStatement = document.getElementById("goal-statement");
const goalStatus = document.getElementById("goal-status");
const goalCriteria = document.getElementById("goal-criteria");
const goalConstraints = document.getElementById("goal-constraints");
const goalReview = document.getElementById("goal-review");
const goalFindings = document.getElementById("goal-findings");
const goalActions = document.getElementById("goal-actions");
const goalHistoryEl = document.getElementById("goal-history");
const goalComposeOpenBtn = document.getElementById("goal-compose-open");
const goalComposerForm = document.getElementById("goal-composer-form");
const goalComposerStatement = document.getElementById(
  "goal-composer-statement",
);
const goalComposerCriteria = document.getElementById("goal-composer-criteria");
const goalComposerConstraints = document.getElementById(
  "goal-composer-constraints",
);
const goalComposerDraftBtn = document.getElementById("goal-composer-draft");
const goalComposerCancelBtn = document.getElementById("goal-composer-cancel");
const goalReviewNoticeEl = document.getElementById("goal-review-notice");

// Tool cards cap the visible tail, like the terminal caps live output. The
// full text stays in the card's data until the card is rebuilt.
const MAX_TOOL_OUTPUT_CHARS = 60_000;
const MAX_TOOL_OUTPUT_LINES = 400;
const MAX_INPUT_HEIGHT = 200;
const PINNED_SESSIONS_KEY = "atom-lite.web.pinned";
const WORKSPACE_KEY = "atom-lite.web.workspace";
const SIDEBAR_KEY = "atom-lite.web.sidebar";
const SIDEBAR_WIDTH_KEY = "atom-lite.web.sidebar-width";
const SIDEBAR_DEFAULT_WIDTH = 260;
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 420;
const SUPPRESSED_KEY = "atom-lite.web.suppressed-chat";
const MARKDOWN_CACHE_LIMIT = 300;
const MARKDOWN_CACHE_MAX_CHARS = 20_000;
const HISTORY_PAGE_EVENTS = 80;

const hljs = window.hljs ?? null;
const katex = window.katex ?? null;
const markdown = window.markdownit
  ? window.markdownit({
      html: false,
      linkify: true,
      breaks: true,
    })
  : null;
// Chat assistant text gets its own instance: raw HTML tokens reach the
// preview rules below instead of being escaped, while file previews keep
// the html:false instance above.
const chatMarkdown = window.markdownit
  ? window.markdownit({
      html: true,
      linkify: true,
      breaks: true,
    })
  : null;

const mobileQuery = window.matchMedia("(max-width: 768px)");

let transport = null;
const socketListeners = new Set();
let workbench = null;
let readOnly = false;
let compacting = false;
let writeToken = null;
let pendingApproval = null;
let lastApproval = null;
let pendingQuestion = null;
let questionDraft = [];
let questionBusy = false;
let assistantNode = null;
let lastAssistantActions = null;
let thinkingNode = null;
let currentSessionId = null;
let sessionsCache = [];
const pinnedSessions = loadPinnedSessions();
let queuedMessages = [];
let approvalReturnFocus = null;
let toastTimer = null;
let currentProvider = "";
let currentModel = "";
let modelsCache = [];
let agentsCache = [];
let activeAgent = null;
let workspacePath = storageGet(WORKSPACE_KEY) ?? "";
if (workspacePath) setWorkspace(workspacePath);
let nativePickerAvailable = true;
let sessionMenuTarget = null;
let renameTargetId = null;
let deleteTargetId = null;
let directoryListing = null;
let modalReturnFocus = null;
let slashItems = [];
let slashIndex = 0;
let paletteItems = [];
let paletteIndex = 0;
let sessionRenderTimer = null;
let scrollFrame = null;
let scrollSettleFrames = 0;
let lastScrollTop = 0;
let themeMode = "system";
let themeName = DEFAULT_WEB_THEME;
let currentVariant = "default";
let currentMode = "yolo";
let mermaidPromise = null;
let mermaidSequence = 0;
let attachments = [];
const cancelledUploads = new Set();
let modelIndex = 0;
let providersCache = [];
let providerTarget = null;
let providerBusy = false;
let pendingRename = null;
let pendingDelete = null;
let turnActive = false;
let viewToken = 0;
let stickToBottom = true;
const streamSinks = new WeakMap();
const toolCards = new Map();
let suppressedChat = false;
let suppressedLive = null;
let turnSuppressedOwners = [];
let clusterStartedAt = null;
let historySuppressedOwners = [];
const markdownCache = new Map();
const chatMarkdownCache = new Map();
let historyEvents = [];
let historyLimit = HISTORY_PAGE_EVENTS;
let contextUsed;
let contextWindow;
let contextDetails = null;
let activeSubagentThreadId = null;
let activeSubagentFollowing = true;
const activeSubagentExpandedTools = new Set();
let subagentElapsedTimer = null;
let lastRunningSubagentIds = new Set();

const SpeechRecognitionCtor =
  window.SpeechRecognition || window.webkitSpeechRecognition || null;
let recognition = null;
let listening = false;
let rewriting = false;
let btwRequest = null;
let rewriteFlashTimer = null;
let lastUserWrap = null;
let editingLastPrompt = false;
let speechAnchor = 0;
let speechSegmentLength = 0;
let speechDetached = false;
let speechFinal = "";
let speechInterim = "";

/* ---------------- icons ---------------- */

function icon(name, className = "icon") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

/* ---------------- storage, theme, popovers ---------------- */

function storageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode or disabled storage: the choice lasts for this page */
  }
}

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

function resolveTheme(mode) {
  if (mode === "system") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }
  return mode;
}

function resolvedThemeMode() {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function applyTheme(mode, persist = true, animate = false) {
  if (!isWebThemeMode(mode)) return;
  const resolved = resolveTheme(mode);
  const commit = () => {
    themeMode = mode;
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themeMode = mode;
    document.documentElement.style.colorScheme = resolved;
    if (persist) storageSet(WEB_THEME_STORAGE_KEY, mode);
    for (const button of modeControl.querySelectorAll("[data-theme-mode]")) {
      const selected = button.dataset.themeMode === mode;
      button.setAttribute("aria-checked", String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    updateThemeSwatches();
    resetMermaidBlocks();
    updateInlinePreviewTheme();
  };
  const wash =
    animate &&
    resolved !== resolvedThemeMode() &&
    typeof document.startViewTransition === "function" &&
    !reduceMotion.matches;
  if (!wash) {
    commit();
    return;
  }
  const transition = document.startViewTransition(commit);
  const x = 0;
  const y = window.innerHeight;
  const radius = Math.hypot(window.innerWidth, window.innerHeight);
  transition.ready
    .then(() => {
      document.documentElement.animate(
        {
          clipPath: [
            `circle(0px at ${x}px ${y}px)`,
            `circle(${radius}px at ${x}px ${y}px)`,
          ],
        },
        {
          duration: 520,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          pseudoElement: "::view-transition-new(root)",
        },
      );
    })
    .catch(() => {
      /* the view transition was skipped; the theme still committed */
    });
}

function applyThemeName(name, persist = true) {
  const next = isWebThemeId(name) ? name : DEFAULT_WEB_THEME;
  themeName = next;
  document.documentElement.dataset.themeName = next;
  if (persist) storageSet(WEB_THEME_NAME_STORAGE_KEY, next);
  for (const card of themeGrid.querySelectorAll("[data-theme-option]")) {
    const selected = card.dataset.themeOption === next;
    card.setAttribute("aria-checked", String(selected));
    card.classList.toggle("is-selected", selected);
    card.tabIndex = selected ? 0 : -1;
  }
  resetMermaidBlocks();
  updateInlinePreviewTheme();
}

function updateThemeSwatches() {
  const mode = resolvedThemeMode();
  for (const card of themeGrid.querySelectorAll("[data-theme-option]")) {
    const theme = WEB_THEMES.find(
      (item) => item.id === card.dataset.themeOption,
    );
    if (!theme) continue;
    const [bg, surface, accent] = theme.swatch[mode];
    card.style.setProperty("--swatch-bg", bg);
    card.style.setProperty("--swatch-surface", surface);
    card.style.setProperty("--swatch-accent", accent);
  }
}

function renderThemeGrid() {
  themeGrid.replaceChildren();
  for (const theme of WEB_THEMES) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "theme-card";
    button.dataset.themeOption = theme.id;
    button.setAttribute("role", "radio");
    button.setAttribute("aria-checked", "false");
    button.tabIndex = -1;

    const swatch = document.createElement("span");
    swatch.className = "theme-swatch";
    swatch.setAttribute("aria-hidden", "true");
    const surface = document.createElement("span");
    surface.className = "theme-swatch-surface";
    const accent = document.createElement("span");
    accent.className = "theme-swatch-accent";
    swatch.append(surface, accent);

    const label = document.createElement("span");
    label.className = "theme-card-label";
    label.textContent = theme.label;

    const check = icon("check", "icon theme-card-check");
    button.append(swatch, label, check);
    button.addEventListener("click", () => applyThemeName(theme.id));
    themeGrid.append(button);
  }
  bindRadioKeys(themeGrid, "[data-theme-option]", (card) =>
    applyThemeName(card.dataset.themeOption),
  );
}

function bindRadioKeys(container, selector, choose) {
  container.addEventListener("keydown", (event) => {
    const current = event.target.closest(selector);
    if (!current) return;
    const items = [...container.querySelectorAll(selector)];
    const index = items.indexOf(current);
    let next = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = items[(index + 1) % items.length];
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = items[(index - 1 + items.length) % items.length];
    } else if (event.key === "Home") {
      next = items[0];
    } else if (event.key === "End") {
      next = items[items.length - 1];
    }
    if (!next) return;
    event.preventDefault();
    choose(next);
    next.focus();
  });
}

function applySuppressedChat(on, persist = true) {
  suppressedChat = on;
  document.body.classList.toggle("suppressed-chat", on);
  suppressedToggle.setAttribute("aria-checked", String(on));
  settingsToggle.classList.toggle("is-active", on);
  settingsToggle.setAttribute(
    "aria-label",
    on ? "Settings (suppressed chat on)" : "Settings",
  );
  if (persist) storageSet(SUPPRESSED_KEY, on ? "1" : "0");
}

renderThemeGrid();
const storedTheme = storageGet(WEB_THEME_STORAGE_KEY);
const storedThemeName = storageGet(WEB_THEME_NAME_STORAGE_KEY);
applyTheme(
  isWebThemeMode(storedTheme)
    ? storedTheme
    : document.documentElement.dataset.theme === "light"
      ? "light"
      : "dark",
  false,
);
applyThemeName(
  isWebThemeId(storedThemeName)
    ? storedThemeName
    : isWebThemeId(document.documentElement.dataset.themeName)
      ? document.documentElement.dataset.themeName
      : DEFAULT_WEB_THEME,
  false,
);
window
  .matchMedia("(prefers-color-scheme: dark)")
  .addEventListener("change", () => {
    if (themeMode === "system") applyTheme("system", false);
  });

applySuppressedChat(storageGet(SUPPRESSED_KEY) === "1", false);

function allPopovers() {
  return [sessionMenu, slashMenu, effortMenu, modeMenu, contextPopover].filter(
    Boolean,
  );
}

function closePopovers(except = null) {
  for (const popover of allPopovers()) {
    if (popover !== except && !popover.hidden) popover.hidden = true;
  }
  if (sessionMenuTarget && sessionMenu.hidden) {
    sessionMenuTarget.button
      ?.closest(".session-row")
      ?.classList.remove("menu-open");
    sessionMenuTarget = null;
  }
  effortButton.setAttribute("aria-expanded", String(!effortMenu.hidden));
  modeButton.setAttribute("aria-expanded", String(!modeMenu.hidden));
  contextButton?.setAttribute(
    "aria-expanded",
    String(Boolean(contextPopover && !contextPopover.hidden)),
  );
}

/** Position a popover next to an anchor, flipping above when needed. */
function placePopover(popover, anchor, preferAbove = false) {
  const rect = anchor.getBoundingClientRect();
  const width = popover.offsetWidth || 240;
  const height = popover.offsetHeight || 180;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  let top = preferAbove ? rect.top - height - 6 : rect.bottom + 6;
  if (top + height > window.innerHeight - 8) {
    top = Math.max(8, rect.top - height - 6);
  }
  if (top < 8) top = Math.min(rect.bottom + 6, window.innerHeight - height - 8);
  popover.style.left = `${Math.max(8, left)}px`;
  popover.style.top = `${Math.max(8, top)}px`;
}

/* ---------------- markdown ---------------- */

function escapeHtml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function highlightCode(code, language) {
  if (!hljs || !language) return "";
  try {
    if (!hljs.getLanguage(language)) return "";
    return hljs.highlight(code, {
      language,
      ignoreIllegals: true,
    }).value;
  } catch {
    // markdown-it escapes the code when highlighting returns nothing.
    return "";
  }
}

function renderFence(tokens, idx, options, env, chat = false) {
  const token = tokens[idx];
  const info = (token.info ?? "").trim().split(/\s+/)[0] ?? "";
  const language = info || "text";
  if (isMathFence(info)) {
    return renderMathBlock(katex, token.content, Boolean(env?.streamTail));
  }
  const previewKind = chat ? classifyFenceLanguage(info) : null;
  if (
    previewKind &&
    !env?.streamTail &&
    token.content.trim() &&
    token.content.length <= PREVIEW_MAX_CHARS
  ) {
    return previewCardHtml(previewKind, token.content);
  }
  if (info.toLowerCase() === "mermaid") {
    const source = escapeHtml(token.content);
    return (
      '<div class="mermaid-block" data-mermaid="' +
      source +
      '">' +
      '<div class="code-head">' +
      '<span class="code-lang">mermaid</span>' +
      '<button class="code-copy" type="button" data-code-copy>Copy</button>' +
      "</div>" +
      `<pre class="mermaid-source"><code>${source}</code></pre>` +
      "</div>"
    );
  }
  // The tail fence is still growing; highlighting it every paint is wasted
  // work, so it stays plain until it closes and becomes a stable block.
  const highlighted = env?.streamTail ? "" : highlightCode(token.content, info);
  const code = highlighted || escapeHtml(token.content);
  return (
    '<div class="code-block">' +
    '<div class="code-head">' +
    `<span class="code-lang">${escapeHtml(language)}</span>` +
    '<button class="code-copy" type="button" data-code-copy>Copy</button>' +
    "</div>" +
    `<pre><code class="hljs">${code}</code></pre>` +
    "</div>"
  );
}

function configureMarkdown(md, chat) {
  if (!md) return;
  const renderToken =
    md.renderer.rules.link_open ??
    ((tokens, idx, options, env, self) =>
      self.renderToken(tokens, idx, options));
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    tokens[idx].attrSet("target", "_blank");
    tokens[idx].attrSet("rel", "noreferrer noopener");
    return renderToken(tokens, idx, options, env, self);
  };
  const renderImage =
    md.renderer.rules.image ??
    ((tokens, idx, options, env, self) =>
      self.renderToken(tokens, idx, options));
  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const src = token.attrGet("src") ?? "";
    if (src && !/^(https?:\/\/|data:|blob:)/i.test(src)) {
      const relative = src.replace(/^sandbox:\/?\/?/i, "");
      const local = imageUrl(relative, TOKEN);
      token.attrSet("src", local);
    }
    token.attrSet("loading", "lazy");
    token.attrSet("decoding", "async");
    token.attrSet("referrerpolicy", "no-referrer");
    token.attrSet("class", "md-image");
    return renderImage(tokens, idx, options, env, self);
  };
  md.renderer.rules.fence = (tokens, idx, options, env) =>
    renderFence(tokens, idx, options, env, chat);
  if (chat) {
    md.renderer.rules.html_block = (tokens, idx, options, env) =>
      renderChatHtmlBlock(tokens[idx].content, env);
    md.renderer.rules.html_inline = (tokens, idx) => {
      const allowed = canonicalInlineTag(tokens[idx].content);
      return allowed ?? escapeHtml(tokens[idx].content);
    };
  }
}

configureMarkdown(markdown, false);
configureMarkdown(chatMarkdown, true);
installMath(markdown, katex);
installMath(chatMarkdown, katex);

function renderWithCache(text, md, cache) {
  if (text.length > MARKDOWN_CACHE_MAX_CHARS) {
    return md ? md.render(text) : escapeHtml(text).replaceAll("\n", "<br>");
  }
  const cached = cache.get(text);
  if (cached !== undefined) return cached;
  const html = md ? md.render(text) : escapeHtml(text).replaceAll("\n", "<br>");
  if (cache.size >= MARKDOWN_CACHE_LIMIT) {
    cache.delete(cache.keys().next().value);
  }
  cache.set(text, html);
  return html;
}

function renderMarkdown(text) {
  return renderWithCache(text, markdown, markdownCache);
}

function renderChatMarkdown(text) {
  return renderWithCache(text, chatMarkdown ?? markdown, chatMarkdownCache);
}

const STREAM_PAINT_MS = 80;
const STREAM_PAINT_SLOW_MS = 180;
const STREAM_PAINT_SLOW_CHARS = 20_000;
const STREAM_VOID_TAGS = new Set([
  "BR",
  "HR",
  "IMG",
  "INPUT",
  "VIDEO",
  "AUDIO",
  "IFRAME",
  "CANVAS",
  "SVG",
]);

/**
 * Top-level Markdown blocks as HTML. A stream parses the whole answer each
 * tick, but finished blocks compare equal and stay in the DOM untouched.
 */
function markdownBlocks(text, final = false) {
  const md = chatMarkdown ?? markdown;
  if (!md) return [escapeHtml(text).replaceAll("\n", "<br>")];
  const env = {};
  const tokens = md.parse(text, env);
  const blocks = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (depth === 0) start = index;
    depth += token.nesting;
    if (depth === 0) {
      env.streamTail = !final && index === tokens.length - 1;
      blocks.push(
        md.renderer.render(tokens.slice(start, index + 1), md.options, env),
      );
    }
  }
  return blocks.filter(Boolean);
}

/** Paints streamed Markdown, replacing only the blocks that changed. */
function createMarkdownPainter(body) {
  const caret = document.createElement("span");
  caret.className = "stream-caret";
  caret.setAttribute("aria-hidden", "true");
  const template = document.createElement("template");
  let blocks = [];
  let nodes = [];
  let pendingSource = "";
  let timer = null;
  let lastPaint = 0;

  function placeCaret() {
    const last = nodes.at(-1)?.at(-1) ?? null;
    if (!last) {
      body.append(caret);
      return;
    }
    if (last.nodeType !== Node.ELEMENT_NODE) {
      last.after(caret);
      return;
    }
    let target = last;
    while (target.lastElementChild) target = target.lastElementChild;
    if (
      STREAM_VOID_TAGS.has(target.tagName) ||
      target.tagName === "BUTTON" ||
      target.tagName === "A"
    ) {
      target.after(caret);
    } else {
      target.append(caret);
    }
  }

  function paint(source, final = false) {
    lastPaint = performance.now();
    const next = markdownBlocks(source, final);
    const from = firstChangedBlock(blocks, next);
    if (from === blocks.length && next.length === blocks.length) return;
    for (let index = from; index < nodes.length; index += 1) {
      for (const node of nodes[index]) node.remove();
    }
    nodes.length = from;
    caret.remove();
    const fragment = document.createDocumentFragment();
    for (let index = from; index < next.length; index += 1) {
      template.innerHTML = next[index];
      const added = [...template.content.childNodes];
      for (const node of added) fragment.append(node);
      nodes.push(added);
    }
    body.append(fragment);
    blocks = next;
    placeCaret();
  }

  function paintInterval() {
    return pendingSource.length > STREAM_PAINT_SLOW_CHARS
      ? STREAM_PAINT_SLOW_MS
      : STREAM_PAINT_MS;
  }

  return {
    push(source) {
      pendingSource = source;
      if (timer !== null) return;
      if (nodes.length === 0) {
        paint(source);
        return;
      }
      const wait = Math.max(
        0,
        paintInterval() - (performance.now() - lastPaint),
      );
      timer = setTimeout(() => {
        timer = null;
        paint(pendingSource);
      }, wait);
    },
    finalize(source) {
      pendingSource = source;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      paint(pendingSource, true);
      caret.remove();
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      blocks = [];
      nodes = [];
      caret.remove();
    },
  };
}

/* ---------------- mermaid ---------------- */

function initializeMermaid(mermaid) {
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme:
      document.documentElement.dataset.theme === "light" ? "default" : "dark",
    fontFamily: getComputedStyle(document.body).fontFamily,
  });
}

function loadMermaid() {
  if (window.mermaid) return Promise.resolve(window.mermaid);
  if (!mermaidPromise) {
    mermaidPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = `/vendor/mermaid.min.js?token=${encodeURIComponent(TOKEN)}`;
      script.onload = () => {
        try {
          initializeMermaid(window.mermaid);
          resolve(window.mermaid);
        } catch (error) {
          reject(error);
        }
      };
      script.onerror = () => reject(new Error("mermaid failed to load"));
      document.head.append(script);
    }).catch((error) => {
      mermaidPromise = null;
      throw error;
    });
  }
  return mermaidPromise;
}

let mermaidObserver = null;

function renderMermaidBlock(block) {
  const source = block.dataset.mermaid ?? "";
  if (!source.trim() || block.dataset.rendering === "1" || !block.isConnected) {
    return;
  }
  block.dataset.rendering = "1";
  void loadMermaid()
    .then((mermaid) => {
      if (!block.isConnected) return;
      const id = `atom-mermaid-${++mermaidSequence}`;
      const result = mermaid.render(id, source);
      if (result && typeof result.then === "function") {
        void result
          .then((value) => applyMermaidSvg(block, value?.svg ?? value))
          .catch(() => {
            block.classList.add("failed");
            delete block.dataset.rendering;
          });
      } else {
        applyMermaidSvg(block, result?.svg ?? result);
      }
    })
    .catch(() => {
      if (!block.isConnected) return;
      block.classList.add("failed");
      delete block.dataset.rendering;
    });
}

function renderMermaidBlocks() {
  const blocks = [
    ...transcriptEl.querySelectorAll(
      ".mermaid-block:not([data-rendered]):not([data-rendering])",
    ),
  ];
  if (blocks.length === 0) return;
  if (!("IntersectionObserver" in window)) {
    for (const block of blocks) renderMermaidBlock(block);
    return;
  }
  if (!mermaidObserver) {
    mermaidObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          mermaidObserver.unobserve(entry.target);
          renderMermaidBlock(entry.target);
        }
      },
      { root: transcriptEl, rootMargin: "600px 0px" },
    );
  }
  for (const block of blocks) mermaidObserver.observe(block);
}

function applyMermaidSvg(block, svg) {
  if (!block.isConnected || typeof svg !== "string") return;
  block.querySelector(".mermaid-svg")?.remove();
  const holder = document.createElement("div");
  holder.className = "mermaid-svg";
  holder.innerHTML = svg;
  block.append(holder);
  block.dataset.rendered = "1";
  delete block.dataset.rendering;
  block.classList.add("rendered");
  block.classList.remove("failed");
}

function resetMermaidBlocks() {
  if (window.mermaid) initializeMermaid(window.mermaid);
  for (const block of transcriptEl.querySelectorAll(".mermaid-block")) {
    block.querySelector(".mermaid-svg")?.remove();
    delete block.dataset.rendered;
    delete block.dataset.rendering;
    block.classList.remove("rendered", "failed");
  }
  renderMermaidBlocks();
}

/* ---------------- inline HTML/XML/SVG previews ---------------- */

let inlinePreviewObserver = null;
const inlinePreviewFrames = new Map();
let inlinePreviewListenerBound = false;

function previewCardHtml(kind, source) {
  const isXml = kind === "xml";
  const primaryLabel = isXml ? "Tree" : "Preview";
  const primary = isXml
    ? '<div class="xml-tree" data-preview-tree></div>'
    : '<div class="html-preview-stage" data-preview-stage></div>';
  return (
    `<div class="${isXml ? "xml-block" : "html-preview-block"} inline-preview-block" data-preview-kind="${kind}">` +
    '<div class="code-head">' +
    `<span class="code-lang">${kind}</span>` +
    `<span class="preview-toggle" role="group" aria-label="${isXml ? "XML view" : "Preview view"}">` +
    `<button type="button" data-preview-toggle="primary" aria-pressed="true">${primaryLabel}</button>` +
    '<button type="button" data-preview-toggle="source" aria-pressed="false">Source</button>' +
    "</span>" +
    '<button class="code-copy" type="button" data-code-copy>Copy</button>' +
    "</div>" +
    primary +
    `<pre class="inline-source" hidden><code>${escapeHtml(source)}</code></pre>` +
    "</div>"
  );
}

function renderChatHtmlBlock(content, env) {
  if (env?.streamTail || content.length > PREVIEW_MAX_CHARS) {
    return escapeHtml(content).replaceAll("\n", "<br>");
  }
  return previewCardHtml(classifyFragment(content), content);
}

function previewSourceOf(block) {
  return block.querySelector(".inline-source code")?.textContent ?? "";
}

function currentThemeTokens() {
  const styles = getComputedStyle(document.documentElement);
  const tokens = {};
  for (const name of THEME_TOKENS) {
    tokens[name] = styles.getPropertyValue(name).trim();
  }
  return sanitizeThemeTokens(tokens);
}

function updateInlinePreviewTheme() {
  const tokens = currentThemeTokens();
  for (const frame of transcriptEl.querySelectorAll(
    "iframe[data-inline-preview]",
  )) {
    try {
      frame.contentWindow?.postMessage(
        { source: PREVIEW_MESSAGE_SOURCE, type: "theme", tokens },
        "*",
      );
    } catch {
      /* detached frame */
    }
  }
}

function ensureInlinePreviewListener() {
  if (inlinePreviewListenerBound) return;
  inlinePreviewListenerBound = true;
  window.addEventListener("message", (event) => {
    if (!isPreviewMessage(event.data)) return;
    const block = inlinePreviewFrames.get(event.source);
    if (!block) return;
    if (!block.isConnected) {
      inlinePreviewFrames.delete(event.source);
      return;
    }
    if (event.data.type === "error") {
      failInlinePreview(block, "The preview failed to render.");
      return;
    }
    const height = clampPreviewHeight(event.data.height);
    const frame = block.querySelector("iframe[data-inline-preview]");
    if (height !== null && frame && event.source === frame.contentWindow) {
      frame.style.height = `${height}px`;
    }
  });
}

function activatePreviewMode(block, mode) {
  const primary = block.querySelector(
    "[data-preview-stage], [data-preview-tree]",
  );
  const source = block.querySelector(".inline-source");
  if (!primary || !source) return;
  primary.hidden = mode === "source";
  source.hidden = mode !== "source";
  for (const button of block.querySelectorAll("[data-preview-toggle]")) {
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.previewToggle === mode),
    );
  }
}

function failInlinePreview(block, message) {
  const frame = block.querySelector("iframe[data-inline-preview]");
  if (frame?.contentWindow) inlinePreviewFrames.delete(frame.contentWindow);
  frame?.remove();
  if (!block.querySelector(".preview-fallback")) {
    const row = document.createElement("div");
    row.className = "preview-fallback";
    row.textContent = message;
    block.querySelector("[data-preview-stage]")?.append(row);
  }
  block.classList.add("preview-failed");
  activatePreviewMode(block, "source");
}

function mountHtmlPreview(block) {
  const stage = block.querySelector("[data-preview-stage]");
  const source = previewSourceOf(block);
  if (!stage || !source.trim()) return;
  ensureInlinePreviewListener();
  const frame = document.createElement("iframe");
  frame.className = "html-preview-frame";
  frame.dataset.inlinePreview = "1";
  frame.title =
    block.dataset.previewKind === "svg" ? "SVG preview" : "HTML preview";
  frame.setAttribute("sandbox", "allow-scripts");
  frame.referrerPolicy = "no-referrer";
  let loads = 0;
  frame.addEventListener("load", () => {
    loads += 1;
    if (loads > 1 && block.isConnected) {
      failInlinePreview(
        block,
        "The preview navigated and was stopped. Use Source to view the markup.",
      );
    }
  });
  frame.srcdoc = buildPreviewDocument(source, currentThemeTokens());
  stage.replaceChildren(frame);
  if (frame.contentWindow) inlinePreviewFrames.set(frame.contentWindow, block);
}

function xmlSpan(className, text, title) {
  const span = document.createElement("span");
  span.className = className;
  span.textContent = text;
  if (title) span.title = title;
  return span;
}

function truncateXmlText(text, limit = 500) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function appendXmlAttrs(row, node) {
  for (const [name, value] of node.attrs) {
    row.append(xmlSpan("xml-attr", ` ${name}=`));
    row.append(
      xmlSpan(
        "xml-attr-value",
        JSON.stringify(truncateXmlText(value, 200)),
        value.length > 200 ? value : undefined,
      ),
    );
  }
}

function xmlRow(className, depth) {
  const row = document.createElement("div");
  row.className = className;
  row.style.setProperty("--xml-depth", String(depth));
  return row;
}

function buildXmlNodes(nodes, depth) {
  const fragment = document.createDocumentFragment();
  for (const node of nodes) {
    if (node.kind === "text") {
      const text = node.text.replace(/\s+/g, " ").trim();
      if (!text) continue;
      const row = xmlRow("xml-line xml-text", depth);
      row.textContent = truncateXmlText(text);
      if (text.length > 500) row.title = text;
      fragment.append(row);
      continue;
    }
    if (node.kind === "cdata") {
      const row = xmlRow("xml-line xml-meta", depth);
      row.textContent = `<![CDATA[${truncateXmlText(node.text.trim(), 200)}]]>`;
      fragment.append(row);
      continue;
    }
    if (node.kind === "comment") {
      const row = xmlRow("xml-line xml-meta", depth);
      row.textContent = `<!-- ${truncateXmlText(node.text.trim(), 200)} -->`;
      fragment.append(row);
      continue;
    }
    if (node.kind === "pi") {
      if (node.target.toLowerCase() === "xml") continue;
      const row = xmlRow("xml-line xml-meta", depth);
      row.textContent = `<?${node.target}${node.text ? ` ${truncateXmlText(node.text, 200)}` : ""}?>`;
      fragment.append(row);
      continue;
    }
    const structural = node.children.some((child) => child.kind !== "text");
    if (!structural) {
      const text = node.children
        .map((child) => child.text)
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      const row = xmlRow("xml-line", depth);
      row.append(xmlSpan("xml-tag", `<${node.name}`));
      appendXmlAttrs(row, node);
      row.append(xmlSpan("xml-tag", ">"));
      if (text) {
        row.append(document.createTextNode(truncateXmlText(text)));
        if (text.length > 500) row.title = text;
      }
      row.append(xmlSpan("xml-tag", `</${node.name}>`));
      fragment.append(row);
      continue;
    }
    const details = document.createElement("details");
    details.className = "xml-details";
    details.open = true;
    const summary = document.createElement("summary");
    summary.className = "xml-line xml-summary";
    summary.style.setProperty("--xml-depth", String(depth));
    summary.append(xmlSpan("xml-tag", `<${node.name}`));
    appendXmlAttrs(summary, node);
    summary.append(xmlSpan("xml-tag", ">"));
    details.append(summary, buildXmlNodes(node.children, depth + 1));
    const close = xmlRow("xml-line", depth);
    close.append(xmlSpan("xml-tag", `</${node.name}>`));
    details.append(close);
    fragment.append(details);
  }
  return fragment;
}

function mountXmlPreview(block) {
  const tree = block.querySelector("[data-preview-tree]");
  if (!tree) return;
  const parsed = parseXml(previewSourceOf(block));
  if (!parsed.ok) {
    block.classList.add("preview-failed");
    const note = document.createElement("span");
    note.className = "preview-note";
    note.textContent = "not well-formed XML";
    block.querySelector(".code-head")?.append(note);
    activatePreviewMode(block, "source");
    return;
  }
  tree.replaceChildren(buildXmlNodes(parsed.nodes, 0));
}

function mountInlinePreview(block) {
  if (!block || block.dataset.previewMounted === "1" || !block.isConnected) {
    return;
  }
  block.dataset.previewMounted = "1";
  if (block.dataset.previewKind === "xml") mountXmlPreview(block);
  else mountHtmlPreview(block);
}

function renderInlinePreviews() {
  const blocks = [
    ...transcriptEl.querySelectorAll(
      ".inline-preview-block:not([data-preview-mounted])",
    ),
  ];
  if (blocks.length === 0) return;
  if (!("IntersectionObserver" in window)) {
    for (const block of blocks) mountInlinePreview(block);
    return;
  }
  if (!inlinePreviewObserver) {
    inlinePreviewObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          inlinePreviewObserver.unobserve(entry.target);
          mountInlinePreview(entry.target);
        }
      },
      { root: transcriptEl, rootMargin: "600px 0px" },
    );
  }
  for (const block of blocks) inlinePreviewObserver.observe(block);
}

/* ---------------- clipboard ---------------- */

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.append(area);
      area.select();
      const copied = document.execCommand("copy");
      area.remove();
      return copied;
    } catch {
      return false;
    }
  }
}

function flashCopy(button, doneIcon, doneLabel) {
  const use = button.querySelector("use");
  const previous = use?.getAttribute("href") ?? "";
  if (use && doneIcon) use.setAttribute("href", `#i-${doneIcon}`);
  button.classList.add("copied");
  const label = button.getAttribute("aria-label");
  if (doneLabel) button.setAttribute("aria-label", doneLabel);
  setTimeout(() => {
    if (use && previous) use.setAttribute("href", previous);
    button.classList.remove("copied");
    if (label) button.setAttribute("aria-label", label);
  }, 1200);
}

/* ---------------- home / empty state ---------------- */

function setHome(visible) {
  document.body.classList.toggle("is-empty", visible);
}

function syncSendState() {
  const running = turnActive && !readOnly;
  sendEl.disabled =
    readOnly ||
    attachments.some((item) => item.pending) ||
    (!running && inputEl.value.trim().length === 0);
  sendEl.classList.toggle("running", running);
  sendIcon?.setAttribute("href", running ? "#i-stop" : "#i-arrow-up");
  sendEl.setAttribute(
    "aria-label",
    running ? "Stop the agent" : "Send message",
  );
  sendEl.title = running ? "Stop the agent (Esc)" : "Send message";
  micButton.disabled = readOnly || !SpeechRecognitionCtor;
  micButton.classList.toggle("listening", listening);
  micIcon?.setAttribute("href", listening ? "#i-stop" : "#i-mic");
  micButton.setAttribute(
    "aria-label",
    listening ? "Stop voice input" : "Start voice input",
  );
  micButton.setAttribute("aria-pressed", String(listening));
  micButton.title = SpeechRecognitionCtor
    ? listening
      ? "Stop voice input"
      : "Voice input"
    : "Voice input unavailable in this browser";
  rewriteButton.disabled =
    readOnly || rewriting || inputEl.value.trim().length === 0;
  rewriteButton.setAttribute("aria-busy", String(rewriting));
  rewriteButton.classList.toggle("rewriting", rewriting);
  if (
    !rewriteButton.classList.contains("rewrite-ok") &&
    !rewriteButton.classList.contains("rewrite-failed")
  ) {
    const label = rewriting ? "Rewriting prompt" : "Rewrite prompt";
    rewriteButton.setAttribute("aria-label", label);
    rewriteButton.title = rewriting
      ? "Rewriting prompt…"
      : "Rewrite prompt (Shift+Tab)";
  }
}

function clearRewriteFlash() {
  if (rewriteFlashTimer) {
    clearTimeout(rewriteFlashTimer);
    rewriteFlashTimer = null;
  }
  rewriteButton.classList.remove("rewrite-ok", "rewrite-failed");
}

function flashRewrite(kind) {
  clearRewriteFlash();
  const failed = kind === "failed";
  rewriteButton.classList.toggle("rewrite-ok", !failed);
  rewriteButton.classList.toggle("rewrite-failed", failed);
  const label = failed ? "Rewrite failed" : "Prompt rewritten";
  rewriteButton.setAttribute("aria-label", label);
  rewriteButton.title = failed ? "Rewrite failed — try again" : label;
  rewriteFlashTimer = setTimeout(
    () => {
      rewriteFlashTimer = null;
      rewriteButton.classList.remove("rewrite-ok", "rewrite-failed");
      syncSendState();
    },
    failed ? 1200 : 900,
  );
}

function requestRewrite() {
  const draft = inputEl.value;
  if (readOnly || rewriting || draft.trim().length === 0) return;
  clearRewriteFlash();
  rewriting = true;
  syncSendState();
  send({ type: "rewrite_prompt", draft });
}

/* ---------------- /btw side questions ---------------- */

function newBtwRequestId() {
  return (
    window.crypto?.randomUUID?.() ??
    `btw-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

function resetBtwView() {
  btwQuestionEl.textContent = "";
  btwQuestionEl.hidden = true;
  btwForm.hidden = true;
  btwLoadingEl.hidden = true;
  btwAnswerEl.replaceChildren();
  btwAnswerEl.hidden = true;
  btwErrorEl.textContent = "";
  btwErrorEl.hidden = true;
  btwDismiss.textContent = "Cancel";
}

function startBtwRequest(question) {
  if (readOnly) {
    showToast("This tab is a read-only viewer.", "warn");
    return;
  }
  const id = newBtwRequestId();
  btwRequest = { id, loading: true };
  btwQuestionEl.textContent = question;
  btwQuestionEl.hidden = false;
  btwForm.hidden = true;
  btwLoadingEl.hidden = false;
  btwAnswerEl.replaceChildren();
  btwAnswerEl.hidden = true;
  btwErrorEl.textContent = "";
  btwErrorEl.hidden = true;
  btwDismiss.textContent = "Cancel";
  send({ type: "btw", id, question });
}

function openBtwModal(question = "") {
  const trimmed = String(question ?? "").trim();
  resetBtwView();
  openModal(btwModal);
  if (!trimmed) {
    btwForm.hidden = false;
    btwInput.value = "";
    btwInput.focus();
    return;
  }
  startBtwRequest(trimmed);
}

function cancelActiveBtw() {
  if (!btwRequest?.loading) return;
  send({ type: "cancel_btw", id: btwRequest.id });
}

function settleBtwRequest(id) {
  if (!btwRequest || btwRequest.id !== id) return false;
  btwRequest = { ...btwRequest, loading: false };
  btwLoadingEl.hidden = true;
  btwDismiss.textContent = "Close";
  return true;
}

function resizeInput() {
  inputEl.style.height = "auto";
  inputEl.style.height = `${Math.min(inputEl.scrollHeight, MAX_INPUT_HEIGHT)}px`;
}

/* ---------------- rendering ---------------- */

/**
 * One central reset for every transcript view. Incrementing the token makes
 * queued stream frames and late event handlers from the outgoing session
 * inert before their DOM nodes are removed.
 */
function beginTranscriptView() {
  viewToken += 1;
  renderTarget = transcriptEl;
  cancelAssistantStream();
  if (thinkingNode) {
    streamSinks.get(thinkingNode)?.cancel();
    thinkingNode = null;
  }
  mermaidObserver?.disconnect();
  mermaidObserver = null;
  inlinePreviewObserver?.disconnect();
  inlinePreviewObserver = null;
  inlinePreviewFrames.clear();
  if (scrollFrame) {
    cancelAnimationFrame(scrollFrame);
    scrollFrame = null;
  }
  closePopovers();
  lastUserWrap = null;
  editingLastPrompt = false;
  rewriting = false;
  clearRewriteFlash();
  syncSendState();
  transcriptEl.replaceChildren();
  lastScrollTop = transcriptEl.scrollTop;
  toolCards.clear();
  stopSuppressedLiveLine();
  turnSuppressedOwners = [];
  clusterStartedAt = null;
  historySuppressedOwners = [];
  setHome(true);
  clearQueued();
  stickToBottom = true;
  syncJumpLatest();
  return viewToken;
}

function resetTranscript() {
  beginTranscriptView();
}

function clearQueued() {
  queuedMessages = [];
  renderQueued();
}

function renderQueued() {
  queuedEl.replaceChildren();
  if (queuedMessages.length === 0) {
    queuedEl.hidden = true;
    return;
  }
  queuedEl.hidden = false;
  for (const entry of queuedMessages) {
    const item = document.createElement("div");
    item.className = "queued-item";
    const label = document.createElement("span");
    label.className = "queued-label";
    label.textContent = entry.steer ? "Steering" : "Queued";
    const text = document.createElement("span");
    text.className = "queued-text";
    text.textContent = ` · ${entry.text}`;
    const revert = document.createElement("button");
    revert.type = "button";
    revert.className = "queued-revert";
    revert.title = "Edit queued message (Alt+X)";
    revert.setAttribute("aria-label", "Edit queued message");
    revert.append(icon("revert"));
    revert.addEventListener("click", () => recallQueued(entry.text));
    item.append(label, text, revert);
    queuedEl.append(item);
  }
}

function recallQueued(text) {
  if (readOnly) return;
  send({ type: "recall_input", ...(text ? { text } : {}) });
}

function dropQueued(text) {
  let index = -1;
  for (let i = queuedMessages.length - 1; i >= 0; i--) {
    if (!text || queuedMessages[i].text === text) {
      index = i;
      break;
    }
  }
  if (index >= 0) queuedMessages.splice(index, 1);
  renderQueued();
}

function restoreRecalled(text) {
  const draft = inputEl.value;
  inputEl.value = draft.trim() ? `${text}\n\n${draft}` : text;
  resizeInput();
  syncSendState();
  inputEl.focus();
  if (inputEl.value.trimStart().startsWith("/")) updateSlashMenu();
  else slashMenu.hidden = true;
}

/* ---------------- turn state ---------------- */

function formatElapsed(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function setTurnActive(active) {
  turnActive = active;
  if (active && agentModal && !agentModal.hidden) closeModal(agentModal);
  syncSendState();
  updateSessionControls();
  refreshLastPromptEdit();
  if (contextPopover && !contextPopover.hidden) renderContextPopover();
}

/** Ask the server to cancel the running turn. Returns false when idle. */
function stopAgent() {
  if (readOnly || !turnActive) return false;
  send({ type: "stop" });
  return true;
}

function textFromMessage(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => part && part.type === "text")
    .map((part) => part.text ?? "")
    .join("");
}

function addUserMessage(text, forceScroll = false) {
  setHome(false);
  const wrap = document.createElement("div");
  wrap.className = "msg msg-user";
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = displayText(text);
  wrap.append(body);
  renderTarget.append(wrap);
  if (renderTarget === transcriptEl) lastUserWrap = wrap;
  refreshLastPromptEdit();
  scrollToEnd(forceScroll);
}

function refreshLastPromptEdit() {
  transcriptEl.querySelectorAll(".edit-last-prompt").forEach((b) => b.remove());
  if (!lastUserWrap || !transcriptEl.contains(lastUserWrap)) {
    const all = transcriptEl.querySelectorAll(".msg-user");
    lastUserWrap = all[all.length - 1] ?? null;
  }
  if (readOnly || turnActive || editingLastPrompt || !lastUserWrap) return;
  const body = lastUserWrap.querySelector(".msg-body");
  if (!body) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "edit-last-prompt";
  button.textContent = "Edit";
  button.title = "Edit and rerun this prompt";
  button.setAttribute("aria-label", "Edit and rerun last prompt");
  button.addEventListener("click", openLastPromptEditor);
  body.append(button);
}

function openLastPromptEditor() {
  const wrap = lastUserWrap;
  const body = wrap?.querySelector(".msg-body");
  if (!wrap || !body || editingLastPrompt) return;
  editingLastPrompt = true;
  refreshLastPromptEdit();
  const original = body.textContent ?? "";
  body.replaceChildren();
  const editor = document.createElement("div");
  editor.className = "edit-prompt-editor";
  const textarea = document.createElement("textarea");
  textarea.value = original;
  textarea.rows = Math.min(8, Math.max(2, original.split("\n").length));
  textarea.setAttribute("aria-label", "Edit last prompt");
  const actions = document.createElement("div");
  actions.className = "edit-prompt-actions";
  const save = document.createElement("button");
  save.type = "button";
  save.className = "edit-prompt-save";
  save.textContent = "Save and rerun";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "edit-prompt-cancel";
  cancel.textContent = "Cancel";
  actions.append(save, cancel);
  editor.append(textarea, actions);
  body.append(editor);
  const close = (sendText) => {
    editingLastPrompt = false;
    body.textContent = original;
    refreshLastPromptEdit();
    if (sendText) send({ type: "edit_last_prompt", text: sendText });
    else transcriptEl.querySelector(".edit-last-prompt")?.focus();
  };
  save.addEventListener("click", () => {
    const text = textarea.value.trim();
    if (!text) {
      showToast("Edited prompt must not be empty.", "warn");
      textarea.focus();
      return;
    }
    close(text);
  });
  cancel.addEventListener("click", () => close(null));
  textarea.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      save.click();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(null);
    }
  });
  textarea.focus();
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
}

function formatDuration(ms) {
  const elapsed = Math.max(0, Number(ms) || 0);
  // A sub-second turn is real work; show the measured fraction instead of a
  // rounded "0s" that reads like a placeholder.
  if (elapsed > 0 && elapsed < 1000) return `${(elapsed / 1000).toFixed(1)}s`;
  const total = Math.floor(elapsed / 1000);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function formatTokenCount(count) {
  if (!Number.isFinite(count) || count < 0) return "0";
  const n = Math.floor(count);
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
    const rounded = Math.round(n / 1000);
    return rounded >= 1000 ? "1M" : `${rounded}k`;
  }
  if (n < 10_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  return `${Math.round(n / 1_000_000)}M`;
}

function formatTokensPerSecond(outputTokens, modelMs) {
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) return "";
  if (!Number.isFinite(modelMs) || modelMs <= 0) return "";
  return `${Math.round(outputTokens / (modelMs / 1000))} tok/s`;
}

function formatThinkingTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  if (ms > 0 && ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  // coarse format: seconds/minutes
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return s ? `${m}m ${s}s` : `${m}m`;
}

/** Append the measured duration and generation speed to the finished reply. */
function finishTurnStats(message) {
  if (!lastAssistantActions) return;
  if (!Number.isFinite(message.elapsedMs)) return;
  const parts = [formatDuration(message.elapsedMs)];
  const rate = formatTokensPerSecond(message.outputTokens, message.modelMs);
  if (rate) parts.push(rate);
  if (Number.isFinite(message.modelCalls) && message.modelCalls > 0) {
    parts.push(
      `${message.modelCalls} ${message.modelCalls === 1 ? "call" : "calls"}`,
    );
  }
  if (Number.isFinite(message.promptTokens) && message.promptTokens > 0) {
    parts.push(`${formatTokenCount(message.promptTokens)} prompt`);
  }
  if (
    Number.isFinite(message.cachedInputTokens) &&
    message.cachedInputTokens > 0 &&
    Number.isFinite(message.promptTokens) &&
    message.promptTokens > 0
  ) {
    parts.push(
      `${Math.round((message.cachedInputTokens / message.promptTokens) * 100)}% cached`,
    );
  }
  const think = formatThinkingTime(message.thinkingMs);
  if (think) parts.push(`think ${think}`);
  let stats = lastAssistantActions.querySelector(".msg-stats");
  if (!stats) {
    stats = document.createElement("span");
    stats.className = "msg-stats";
    lastAssistantActions.prepend(stats);
  }
  stats.textContent = parts.join(" · ");
  lastAssistantActions.classList.add("has-stats");
}

const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * 8.5;

function resolvedContextWindow() {
  if (Number.isFinite(contextWindow) && contextWindow > 0) return contextWindow;
  if (Number.isFinite(contextDetails?.window) && contextDetails.window > 0) {
    return contextDetails.window;
  }
  const modelWindow = currentModelInfo()?.contextWindow;
  if (Number.isFinite(modelWindow) && modelWindow > 0) return modelWindow;
  return undefined;
}

function formatUsdCost(cost) {
  if (!Number.isFinite(cost) || cost <= 0) return "—";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

function renderContextUsage() {
  if (!contextButton || !contextRingArc || !contextPctEl) return;
  const used =
    Number.isFinite(contextUsed) && contextUsed >= 0
      ? contextUsed
      : Number.isFinite(contextDetails?.used) && contextDetails.used >= 0
        ? contextDetails.used
        : undefined;
  const win = resolvedContextWindow();
  const knownUsed = Number.isFinite(used) && used >= 0;
  const knownWindow = Number.isFinite(win) && win > 0;
  const rawPercent = knownUsed && knownWindow ? (used / win) * 100 : null;
  const clamped =
    rawPercent === null ? 0 : Math.min(100, Math.max(0, rawPercent));
  const offset = CONTEXT_RING_CIRCUMFERENCE * (1 - clamped / 100);

  contextRingArc.style.strokeDasharray = CONTEXT_RING_CIRCUMFERENCE.toFixed(3);
  contextRingArc.style.strokeDashoffset = offset.toFixed(3);

  contextPctEl.textContent =
    rawPercent !== null
      ? `${Math.round(rawPercent)}%`
      : knownUsed
        ? formatTokenCount(used)
        : "—";

  contextButton.classList.toggle("is-empty", !knownUsed);
  contextButton.classList.toggle(
    "is-warn",
    rawPercent !== null && rawPercent >= 65 && rawPercent < 85,
  );
  contextButton.classList.toggle(
    "is-hot",
    rawPercent !== null && rawPercent >= 85 && rawPercent < 95,
  );
  contextButton.classList.toggle(
    "is-danger",
    rawPercent !== null && rawPercent >= 95,
  );

  const summary =
    rawPercent !== null
      ? `Context: ${Math.round(rawPercent)}% (${formatTokenCount(used)} / ${formatTokenCount(win)})`
      : knownUsed
        ? `Context: ${formatTokenCount(used)} tokens (window unknown)`
        : knownWindow
          ? `Context: 0 / ${formatTokenCount(win)} tokens`
          : "Context: no usage yet";
  contextButton.title = `${summary} — click for details`;
  contextButton.setAttribute("aria-label", summary);

  if (contextPopover && !contextPopover.hidden) {
    renderContextPopover();
  }
}

function renderContextPopover() {
  if (!contextPopover) return;
  const used =
    Number.isFinite(contextUsed) && contextUsed >= 0
      ? contextUsed
      : Number.isFinite(contextDetails?.used) && contextDetails.used >= 0
        ? contextDetails.used
        : undefined;
  const win = resolvedContextWindow();
  const knownUsed = Number.isFinite(used) && used >= 0;
  const knownWindow = Number.isFinite(win) && win > 0;
  const rawPercent = knownUsed && knownWindow ? (used / win) * 100 : null;
  const remaining =
    knownUsed && knownWindow ? Math.max(0, win - used) : undefined;
  const effectiveInputBudget = Number(
    contextDetails?.compaction?.inputBudgetTokens,
  );
  const compactAt =
    Number.isFinite(effectiveInputBudget) &&
    effectiveInputBudget > 0 &&
    knownWindow
      ? (effectiveInputBudget / win) * 100
      : null;
  const breakdown = contextDetails?.breakdown ?? null;
  const cumulative = contextDetails?.cumulative ?? null;

  contextPopover.replaceChildren();

  const head = document.createElement("div");
  head.className = "ctx-pop-head";
  const title = document.createElement("span");
  title.className = "ctx-pop-title";
  title.textContent = "Context window";
  const total = document.createElement("span");
  total.className = "ctx-pop-total";
  total.textContent =
    rawPercent !== null
      ? `${Math.round(rawPercent)}% · ${formatTokenCount(used)} / ${formatTokenCount(win)}`
      : knownUsed
        ? `${formatTokenCount(used)} · window unknown`
        : knownWindow
          ? `0 / ${formatTokenCount(win)}`
          : "No usage yet";
  head.append(title, total);
  contextPopover.append(head);

  const bar = document.createElement("div");
  bar.className = "ctx-stack-bar";
  bar.setAttribute("aria-hidden", "true");

  const systemTotal = breakdown
    ? (breakdown.systemPrompt ?? 0) + (breakdown.projectInstructions ?? 0)
    : 0;
  const toolDefs = breakdown?.toolDefinitions ?? 0;
  const memoryTokens = breakdown?.sessionMemory ?? 0;
  const historyTokens = breakdown?.history ?? 0;
  const reserveTokens = breakdown?.reserveOutput ?? 0;
  const breakdownSum =
    systemTotal + toolDefs + memoryTokens + historyTokens + reserveTokens;

  if (breakdown && knownWindow && breakdownSum > 0) {
    const segs = [
      ["ctx-seg-sys", systemTotal],
      ["ctx-seg-tools", toolDefs],
      ["ctx-seg-mem", memoryTokens],
      ["ctx-seg-chat", historyTokens],
      ["ctx-seg-reserve", reserveTokens],
    ];
    for (const [cls, val] of segs) {
      if (val <= 0) continue;
      const seg = document.createElement("span");
      seg.className = cls;
      seg.style.width = `${Math.min(100, Math.max(0.8, (val / win) * 100)).toFixed(2)}%`;
      bar.append(seg);
    }
  } else {
    const fill = document.createElement("span");
    fill.className = "ctx-seg-chat";
    fill.style.width = `${rawPercent === null ? 0 : Math.min(100, rawPercent).toFixed(1)}%`;
    bar.append(fill);
  }
  contextPopover.append(bar);

  if (breakdown) {
    const note = document.createElement("p");
    note.className = "ctx-pop-footnote";
    note.textContent =
      "Prompt categories are estimates. Output reserve is unused capacity.";
    contextPopover.append(note);
  }

  if (breakdown && breakdownSum > 0) {
    const rows = document.createElement("div");
    rows.className = "ctx-pop-rows";
    const items = [
      ["ctx-seg-sys", "System and instructions", systemTotal],
      ["ctx-seg-tools", "Tool definitions", toolDefs],
      ...(memoryTokens > 0
        ? [["ctx-seg-mem", "Compacted memory", memoryTokens]]
        : []),
      ["ctx-seg-chat", "Messages and tool outputs", historyTokens],
      ["ctx-seg-reserve", "Output reserve", reserveTokens],
    ];
    for (const [cls, label, val] of items) {
      const row = document.createElement("div");
      row.className = "ctx-pop-row";
      const left = document.createElement("span");
      left.className = "ctx-pop-row-label";
      const swatch = document.createElement("span");
      swatch.className = `ctx-swatch ${cls}`;
      swatch.setAttribute("aria-hidden", "true");
      left.append(swatch, document.createTextNode(label));
      const right = document.createElement("span");
      right.className = "ctx-pop-row-val";
      right.textContent = formatTokenCount(val);
      row.append(left, right);
      rows.append(row);
    }
    contextPopover.append(rows);
  }

  const stats = document.createElement("div");
  stats.className = "ctx-pop-grid";
  const cacheRate = Number.isFinite(cumulative?.cacheHitRate)
    ? `${Math.round(cumulative.cacheHitRate)}%`
    : Number.isFinite(cumulative?.cumulativeCacheHitRate)
      ? `${Math.round(cumulative.cumulativeCacheHitRate)}%`
      : "—";
  const statPairs = [
    ["Remaining", remaining !== undefined ? formatTokenCount(remaining) : "—"],
    ["Cache hit", cacheRate],
    ["Session cost", formatUsdCost(cumulative?.cost)],
  ];
  for (const [label, value] of statPairs) {
    const cell = document.createElement("div");
    cell.className = "ctx-pop-stat";
    const l = document.createElement("div");
    l.className = "ctx-pop-stat-label";
    l.textContent = label;
    const v = document.createElement("div");
    v.className = "ctx-pop-stat-val";
    v.textContent = value;
    cell.append(l, v);
    stats.append(cell);
  }
  contextPopover.append(stats);

  if (
    cumulative &&
    ((cumulative.input ?? 0) > 0 ||
      (cumulative.output ?? 0) > 0 ||
      (cumulative.cacheRead ?? 0) > 0)
  ) {
    const totals = document.createElement("div");
    totals.className = "ctx-pop-totals";
    const parts = [];
    if (cumulative.input > 0)
      parts.push(`${formatTokenCount(cumulative.input)} in`);
    if (cumulative.output > 0)
      parts.push(`${formatTokenCount(cumulative.output)} out`);
    if (cumulative.cacheRead > 0)
      parts.push(`${formatTokenCount(cumulative.cacheRead)} cached`);
    totals.textContent = `Session totals: ${parts.join(" · ")}`;
    contextPopover.append(totals);
  }

  if (typeof compactionNotice === "string" && compactionNotice) {
    const note = document.createElement("div");
    note.className = `ctx-pop-notice${compactionNotice.startsWith("compaction failed") ? " is-warning" : ""}`;
    note.textContent = compactionNotice;
    contextPopover.append(note);
  }

  const actions = document.createElement("div");
  actions.className = "ctx-pop-actions";
  const compactBtn = document.createElement("button");
  compactBtn.type = "button";
  compactBtn.className = "ctx-compact-btn";
  compactBtn.id = "context-compact-btn";
  compactBtn.textContent = compacting ? "Compacting…" : "Compact context";
  compactBtn.disabled = readOnly || turnActive || compacting || !knownUsed;
  compactBtn.addEventListener("click", () => {
    if (compacting || readOnly || turnActive) return;
    compacting = true;
    closePopovers();
    send({ type: "compact" });
  });
  const threshold = document.createElement("span");
  threshold.className = "ctx-pop-threshold";
  threshold.textContent =
    compactAt === null
      ? "Auto-compaction depends on the model context budget"
      : `Input limit ${Math.round(compactAt)}% · ${formatTokenCount(effectiveInputBudget)} tokens. Background summaries may run earlier.`;
  actions.append(compactBtn, threshold);
  contextPopover.append(actions);
}

function openContextPopover() {
  if (!contextPopover || !contextButton) return;
  closePopovers(contextPopover);
  renderContextPopover();
  contextPopover.hidden = false;
  placePopover(contextPopover, contextButton, true);
  contextButton.setAttribute("aria-expanded", "true");
}

function resetContextUsage() {
  contextUsed = undefined;
  contextWindow = undefined;
  contextDetails = null;
  renderContextUsage();
}

function assistantBlock() {
  setHome(false);
  if (!assistantNode) {
    const wrap = document.createElement("div");
    wrap.className = "msg msg-assistant live";

    const content = document.createElement("div");
    content.className = "msg-content";

    const body = document.createElement("div");
    body.className = "msg-body msg-markdown streaming";
    body.dataset.raw = "";
    body.setAttribute("aria-busy", "true");
    const token = viewToken;
    const painter = createMarkdownPainter(body);
    streamSinks.set(
      body,
      createPacedText({
        onUpdate(visible) {
          if (token !== viewToken || !body.isConnected) return;
          painter.push(visible);
          scrollToEnd();
        },
        onFinalize(raw) {
          if (token !== viewToken || !body.isConnected) return;
          painter.finalize(raw);
          body.classList.remove("streaming");
          body.removeAttribute("aria-busy");
          wrap.classList.remove("live");
          renderMermaidBlocks();
          renderInlinePreviews();
          scrollToEnd();
        },
        onCancel: () => painter.cancel(),
      }),
    );

    const actions = document.createElement("div");
    actions.className = "msg-actions";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "icon-btn msg-copy";
    copy.setAttribute("aria-label", "Copy response");
    copy.append(icon("copy"));
    copy.addEventListener("click", async () => {
      const ok = await copyText(body.dataset.raw ?? body.textContent ?? "");
      if (ok) flashCopy(copy, "check", "Copied");
    });
    actions.append(copy);
    lastAssistantActions = actions;

    content.append(body, actions);
    wrap.append(content);
    renderTarget.append(wrap);
    assistantNode = body;
  }
  return assistantNode;
}

function appendAssistantText(text) {
  if (!assistantNode) collapseSuppressedCluster();
  const body = assistantBlock();
  body.dataset.raw = (body.dataset.raw ?? "") + text;
  streamSinks.get(body)?.push(text);
}

function finishSuppressedHistoryCluster() {
  const owners = historySuppressedOwners.filter((el) => el.isConnected);
  historySuppressedOwners = [];
  if (!owners.length) return;
  const parts = createSuppressedLineElement();
  parts.line.classList.add("suppressed-history-line", "is-done");
  paintSuppressedLine(parts, nextSuppressedWord(), "", SUPPRESSED_BAR_CELLS);
  owners[0].before(parts.line);
}

function endAssistantBlock() {
  if (assistantNode) streamSinks.get(assistantNode)?.finalize();
  assistantNode = null;
}

function cancelAssistantStream() {
  if (assistantNode) streamSinks.get(assistantNode)?.cancel();
  assistantNode = null;
}

/* ---------------- suppressed chat lines ---------------- */

// Mirrors the TUI activity verbs (src/cli/activity.ts), expanded.
const SUPPRESSED_WORKING_WORDS = [
  "working",
  "cooking",
  "crafting",
  "building",
  "brewing",
  "churning",
  "flabberghasting",
  "bombing",
  "eating",
  "checking",
  "gobbling",
  "munching",
  "tinkering",
  "conjuring",
  "simmering",
  "whisking",
  "hustling",
  "shuffling",
  "burrowing",
  "digging",
  "sleuthing",
  "foraging",
  "gallivanting",
  "meandering",
  "spelunking",
  "excavating",
  "wrangling",
  "juggling",
];

const SUPPRESSED_WORD_MS = 2000;
const SUPPRESSED_TICK_MS = 200;
const SUPPRESSED_BAR_CELLS = 10;

const suppressedDecks = new Map();

function nextSuppressedWord(words = SUPPRESSED_WORKING_WORDS) {
  let deck = suppressedDecks.get(words);
  if (!deck || deck.index >= deck.cards.length) {
    const cards = [...words];
    for (let i = cards.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [cards[i], cards[j]] = [cards[j], cards[i]];
    }
    if (deck?.last && cards[0] === deck.last) {
      [cards[0], cards[1]] = [cards[1], cards[0]];
    }
    deck = { cards, index: 0, last: null };
    suppressedDecks.set(words, deck);
  }
  const word = deck.cards[deck.index++];
  deck.last = word;
  return word;
}

function suppressedElapsedText(ms) {
  const seconds = Math.floor(ms / 1000);
  return seconds >= 1 ? `${seconds}s` : "";
}

function createSuppressedLineElement() {
  const line = document.createElement("div");
  line.className = "suppressed-line";
  line.setAttribute("aria-hidden", "true");
  const dots = document.createElement("span");
  dots.className = "suppressed-dots";
  const word = document.createElement("span");
  word.className = "suppressed-word";
  const elapsedEl = document.createElement("span");
  elapsedEl.className = "suppressed-elapsed";
  const bar = document.createElement("span");
  bar.className = "suppressed-bar";
  const cells = [];
  for (let i = 0; i < SUPPRESSED_BAR_CELLS; i++) {
    const cell = document.createElement("span");
    cell.className = "suppressed-bar-cell";
    cells.push(cell);
    bar.append(cell);
  }
  line.append(dots, word, elapsedEl, bar);
  return { line, word, elapsedEl, cells };
}

function paintSuppressedLine(parts, raw, elapsedText, filled) {
  const wordText = `${raw.charAt(0).toUpperCase()}${raw.slice(1)}…`;
  if (parts.word.textContent !== wordText) parts.word.textContent = wordText;
  if (parts.elapsedEl.textContent !== elapsedText) {
    parts.elapsedEl.textContent = elapsedText;
  }
  parts.cells.forEach((cell, i) => cell.classList.toggle("is-on", i < filled));
}

function ensureSuppressedLiveLine(owner, after = false) {
  if (suppressedLive) return;
  if (clusterStartedAt === null) clusterStartedAt = Date.now();
  const parts = createSuppressedLineElement();
  parts.line.classList.add("suppressed-live-line");
  let current = nextSuppressedWord();
  let step = 0;
  const startedAt = Date.now();
  const render = () => {
    if (!parts.line.isConnected && owner.isConnected) {
      if (after) owner.after(parts.line);
      else owner.before(parts.line);
    }
    const elapsed = Date.now() - startedAt;
    const nextStep = Math.floor(elapsed / SUPPRESSED_WORD_MS);
    if (nextStep > step) {
      while (step < nextStep) {
        current = nextSuppressedWord();
        step += 1;
      }
      parts.word.classList.remove("suppressed-word-pop");
      void parts.word.offsetWidth;
      parts.word.classList.add("suppressed-word-pop");
    }
    paintSuppressedLine(
      parts,
      current,
      suppressedElapsedText(elapsed),
      Math.floor(
        ((elapsed % SUPPRESSED_WORD_MS) / SUPPRESSED_WORD_MS) *
          SUPPRESSED_BAR_CELLS,
      ),
    );
  };
  render();
  queueMicrotask(render);
  const timer = setInterval(render, SUPPRESSED_TICK_MS);
  suppressedLive = { parts, timer };
}

function stopSuppressedLiveLine() {
  if (!suppressedLive) return;
  clearInterval(suppressedLive.timer);
  suppressedLive.parts.line.remove();
  suppressedLive = null;
}

function trackSuppressedOwner(owner) {
  if (clusterStartedAt === null) clusterStartedAt = Date.now();
  turnSuppressedOwners.push(owner);
  ensureSuppressedLiveLine(owner);
}

function collapseSuppressedCluster() {
  const owners = turnSuppressedOwners.filter((el) => el.isConnected);
  turnSuppressedOwners = [];
  const startedAt = clusterStartedAt;
  clusterStartedAt = null;
  stopSuppressedLiveLine();
  if (!owners.length) return;

  const duration = startedAt ? Date.now() - startedAt : 0;

  const summary = document.createElement("div");
  summary.className = "suppressed-summary";
  summary.textContent =
    duration > 0 ? `Worked for ${formatThinkingTime(duration)}` : "Worked";
  owners[0].before(summary);
}

/** One builder for live, restored, and replayed thinking blocks. */
function createThinkingBlock(
  text,
  { open = true, live = false, elapsed = 0 } = {},
) {
  const wrap = document.createElement("div");
  wrap.className = "thinking";
  wrap.dataset.state = live ? "live" : "done";
  if (live) trackSuppressedOwner(wrap);
  else historySuppressedOwners.push(wrap);
  const details = document.createElement("details");
  details.open = open;
  const summary = document.createElement("summary");
  summary.append(icon("thought", "icon thinking-mark"));
  const label = document.createElement("span");
  label.className = "thinking-label";
  label.textContent =
    !live && elapsed > 0
      ? `Thought for ${formatThinkingTime(elapsed)}`
      : "Thinking";
  summary.append(label);
  const body = document.createElement("div");
  body.className = "thinking-body";
  body.textContent = text ?? "";
  details.append(summary, body);
  wrap.append(details);
  return { wrap, details, body, label };
}

function showThinking(text) {
  setHome(false);
  if (!thinkingNode) {
    const token = viewToken;
    const startedAt = Date.now();
    const { wrap, body, label } = createThinkingBlock("", {
      open: true,
      live: true,
    });
    transcriptEl.append(wrap);
    thinkingNode = body;
    let shownChars = 0;
    streamSinks.set(
      body,
      createPacedText({
        onUpdate(visible) {
          if (token !== viewToken || !body.isConnected) return;
          if (visible.length < shownChars) {
            body.textContent = visible;
          } else if (visible.length > shownChars) {
            body.append(document.createTextNode(visible.slice(shownChars)));
          }
          shownChars = visible.length;
          scrollToEnd();
        },
        onFinalize(raw) {
          if (token !== viewToken || !body.isConnected) return;
          body.textContent = raw;
          const elapsed = Date.now() - startedAt;
          label.textContent =
            elapsed > 0
              ? `Thought for ${formatThinkingTime(elapsed)}`
              : "Thinking";
          wrap.dataset.state = "done";
          scrollToEnd();
        },
      }),
    );
  }
  streamSinks.get(thinkingNode)?.push(text);
}

function endThinkingBlock() {
  if (thinkingNode) {
    streamSinks.get(thinkingNode)?.finalize();
    thinkingNode = null;
  }
}

function toolStatusText(status) {
  if (status === "done") return "Done";
  if (status === "error") return "Failed";
  return "Running";
}

function toolStatusClass(status) {
  if (status === "done") return "done";
  if (status === "error") return "error";
  return "running";
}

function toolPath(args) {
  if (!args || typeof args !== "object") return "";
  for (const key of ["path", "file_path", "file"]) {
    if (typeof args[key] === "string" && args[key]) return args[key];
  }
  return "";
}

function toolCard(toolCallId, name, args, status = "running") {
  setHome(false);
  const card = document.createElement("div");
  card.className = "tool tool-collapsed";
  card.dataset.toolCallId = toolCallId;
  card.dataset.outputText = "";
  card.dataset.outputExtra = "";
  card.dataset.toolName = name;
  card.dataset.toolPath = toolPath(args);

  const live = status === "running";
  if (live) trackSuppressedOwner(card);
  else historySuppressedOwners.push(card);

  const head = document.createElement("button");
  head.className = "tool-head";
  head.type = "button";
  head.setAttribute("aria-expanded", "false");
  head.append(icon(name === "bash" ? "terminal" : "tool"));

  const toolName = document.createElement("span");
  toolName.className = "tool-name";
  toolName.textContent = name;

  const summary = document.createElement("span");
  summary.className = "tool-summary";
  summary.textContent = summarizeArgs(args);

  const statusEl = document.createElement("span");
  statusEl.className = `tool-status ${toolStatusClass(status)}`;
  statusEl.textContent = toolStatusText(status);

  head.append(toolName, summary, statusEl);

  const body = document.createElement("div");
  body.className = "tool-body";
  const inner = document.createElement("div");
  inner.className = "tool-body-inner";
  const output = document.createElement("pre");
  output.className = "tool-output";
  inner.append(output);
  body.append(inner);

  head.addEventListener("click", () => {
    if (card.dataset.subagentTaskId) {
      openSubagentsTabFor(card.dataset.subagentTaskId);
      return;
    }
    const collapsed = card.classList.toggle("tool-collapsed");
    head.setAttribute("aria-expanded", String(!collapsed));
    if (!collapsed) renderToolOutput(card);
  });
  card.append(head, body);
  renderTarget.append(card);
  toolCards.set(toolCallId, card);
  scrollToEnd();
  return card;
}

function findToolCard(toolCallId) {
  const tracked = toolCards.get(toolCallId);
  if (tracked?.isConnected) return tracked;
  return (
    renderTarget.querySelector(
      `[data-tool-call-id="${CSS.escape(toolCallId)}"]`,
    ) ?? null
  );
}

function renderToolOutput(card) {
  if (card.classList.contains("tool-collapsed")) return;
  const output = card.querySelector(".tool-output");
  if (!output) return;
  let text = card.dataset.outputText ?? "";
  let prefix = "";
  const lines = text.split("\n");
  if (lines.length > MAX_TOOL_OUTPUT_LINES) {
    prefix += `… ${lines.length - MAX_TOOL_OUTPUT_LINES} earlier lines\n`;
    text = lines.slice(-MAX_TOOL_OUTPUT_LINES).join("\n");
  }
  if (text.length > MAX_TOOL_OUTPUT_CHARS) {
    prefix += "… earlier output truncated\n";
    text = text.slice(-MAX_TOOL_OUTPUT_CHARS);
  }
  output.textContent = prefix + text;
}

const toolOutputFrames = new WeakMap();

function appendToolOutput(card, text) {
  const combined = (card.dataset.outputText ?? "") + text;
  card.dataset.outputText =
    combined.length > MAX_TOOL_OUTPUT_CHARS
      ? combined.slice(-MAX_TOOL_OUTPUT_CHARS)
      : combined;
  if (!toolOutputFrames.has(card)) {
    const frame = requestAnimationFrame(() => {
      toolOutputFrames.delete(card);
      renderToolOutput(card);
    });
    toolOutputFrames.set(card, frame);
  }
  scrollToEnd();
}

function appendDiffSegments(code, segments, text) {
  if (!segments?.length) {
    code.textContent = text;
    return;
  }
  for (const part of segments) {
    if (part.changed) {
      const mark = document.createElement("mark");
      mark.className = "diff-word";
      mark.textContent = part.text;
      code.append(mark);
    } else {
      code.append(document.createTextNode(part.text));
    }
  }
}

/** Render a runtime `string[]` diff as an inline unified block. */
function appendToolDiff(card, lines) {
  card.dataset.outputExtra = Array.isArray(lines)
    ? lines.join("\n")
    : String(lines ?? "");
  const model = buildDiffModel(lines, { path: card.dataset.toolPath });
  let block = card.querySelector(".diff-block");
  if (!block) {
    block = document.createElement("div");
    block.className = "diff-block";
    card.querySelector(".tool-body-inner")?.append(block);
  }
  block.replaceChildren();

  const head = document.createElement("div");
  head.className = "diff-head";
  const label = document.createElement("span");
  label.className = "diff-label";
  label.textContent = "diff";
  const path = document.createElement("span");
  path.className = "diff-path";
  path.textContent = model.path || "changes";
  path.title = path.textContent;
  const stat = document.createElement("span");
  stat.className = "diff-stat";
  const added = document.createElement("span");
  added.className = "diff-stat-add";
  added.textContent = `+${model.added}`;
  const removed = document.createElement("span");
  removed.className = "diff-stat-del";
  removed.textContent = `−${model.removed}`;
  stat.append(added, removed);
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "code-copy";
  copy.dataset.diffCopy = "";
  copy.textContent = "Copy";
  head.append(label, path, stat, copy);

  const body = document.createElement("div");
  body.className = "diff-body";
  for (const row of model.rows) {
    const line = document.createElement("div");
    line.className = `diff-line diff-${row.kind}`;
    if (row.kind === "add" || row.kind === "del") {
      line.setAttribute(
        "aria-label",
        `${row.kind === "add" ? "Added" : "Removed"}: ${row.text}`,
      );
    }
    const sign = document.createElement("span");
    sign.className = "diff-sign";
    sign.setAttribute("aria-hidden", "true");
    sign.textContent =
      row.kind === "add" ? "+" : row.kind === "del" ? "−" : " ";
    const code = document.createElement("code");
    code.className = "diff-text";
    appendDiffSegments(code, row.segments, row.text);
    line.append(sign, code);
    body.append(line);
  }
  if (model.truncated) {
    const meta = document.createElement("div");
    meta.className = "diff-line diff-meta";
    meta.textContent = `… ${model.total - model.rows.length} more lines (Copy for the full diff)`;
    body.append(meta);
  }
  block.append(head, body);
}

function finishToolCard(card, result) {
  const outputFrame = toolOutputFrames.get(card);
  if (outputFrame !== undefined) {
    cancelAnimationFrame(outputFrame);
    toolOutputFrames.delete(card);
  }
  if (!card.dataset.outputText && typeof result.content === "string") {
    card.dataset.outputText = result.content;
  }
  renderToolOutput(card);
  if (Array.isArray(result.diff) && result.diff.length > 0) {
    appendToolDiff(card, result.diff);
  }
  if (card.dataset.toolName === "task" && typeof result.content === "string") {
    try {
      const parsed = JSON.parse(result.content);
      if (parsed && typeof parsed.task_id === "string") {
        card.dataset.subagentTaskId = parsed.task_id;
        card.classList.add("tool-subagent-link");
        const head = card.querySelector(".tool-head");
        if (head) head.title = "Open subagent transcript";
      }
    } catch {
      // A non-JSON task result carries no subagent link.
    }
  }
  const status = card.querySelector(".tool-status");
  if (status) {
    const state = result.isError ? "error" : "done";
    status.className = `tool-status ${toolStatusClass(state)}`;
    status.textContent = toolStatusText(state);
  }
  scrollToEnd();
}

/** True when the reader has scrolled away from the tail. */
function awayFromEnd() {
  return (
    transcriptEl.scrollHeight -
      transcriptEl.scrollTop -
      transcriptEl.clientHeight >
    200
  );
}

function syncJumpLatest() {
  if (!jumpLatestEl) return;
  jumpLatestEl.hidden = stickToBottom || !awayFromEnd();
}

let settleTimer = null;
let settleUntil = 0;

/** Keeps following late layout (lazy blocks, images) for a moment after a pin. */
function settleScrollToEnd(duration = 800) {
  settleUntil = performance.now() + duration;
  if (settleTimer !== null) return;
  const tick = () => {
    settleTimer = null;
    if (!stickToBottom || performance.now() > settleUntil) return;
    if (
      transcriptEl.scrollTop + transcriptEl.clientHeight <
      transcriptEl.scrollHeight - 1
    ) {
      transcriptEl.scrollTop = transcriptEl.scrollHeight;
    }
    settleTimer = setTimeout(tick, 100);
  };
  settleTimer = setTimeout(tick, 100);
}

function scrollToEnd(force = false) {
  if (renderTarget !== transcriptEl) return;
  if (force) {
    stickToBottom = true;
    scrollSettleFrames = 0;
    settleScrollToEnd();
  }
  if (!stickToBottom) return;
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = null;
    if (!stickToBottom) return;
    const height = transcriptEl.scrollHeight;
    transcriptEl.scrollTop = height;
    // Blocks that measure after paint grow the box; follow them next frame.
    if (transcriptEl.scrollHeight !== height && scrollSettleFrames < 30) {
      scrollSettleFrames += 1;
      scrollToEnd();
    } else {
      scrollSettleFrames = 0;
    }
    syncJumpLatest();
  });
}

if (jumpLatestEl) {
  jumpLatestEl.addEventListener("click", () => {
    scrollToEnd(true);
    syncJumpLatest();
  });
}

/** Session events come in two shapes: a `message` object or a plain string. */
function messageOf(event) {
  if (typeof event.message === "string") return { content: event.message };
  return (
    event.message ?? { content: event.content, toolCalls: event.toolCalls }
  );
}

function appendHistoryEvents(events, closeTail = false) {
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "user_message") {
      finishSuppressedHistoryCluster();
      const text = textFromMessage(messageOf(event));
      if (text) addUserMessage(text, true);
    } else if (event.type === "assistant_message") {
      const message = messageOf(event);
      const thinking =
        typeof message.thinking === "string" ? message.thinking.trim() : "";
      if (thinking) {
        renderTarget.append(createThinkingBlock(thinking).wrap);
      }
      const text = textFromMessage(message);
      if (text) {
        finishSuppressedHistoryCluster();
        const body = assistantBlock();
        streamSinks.get(body)?.cancel();
        body.dataset.raw = text;
        body.innerHTML = renderChatMarkdown(text);
        body.classList.remove("streaming");
        body.removeAttribute("aria-busy");
        body.closest(".msg-assistant")?.classList.remove("live");
        assistantNode = null;
      }
      const calls = Array.isArray(message.toolCalls) ? message.toolCalls : [];
      for (const call of calls) {
        toolCard(call.id, call.name, call.arguments, "done");
      }
    } else if (event.type === "tool_result") {
      let card = findToolCard(event.toolCallId);
      if (!card) card = toolCard(event.toolCallId, event.name, {}, "done");
      finishToolCard(card, event);
    }
  }
  if (closeTail) finishSuppressedHistoryCluster();
}

function loadEarlierHistory() {
  if (historyLimit >= historyEvents.length) return;
  const oldHeight = transcriptEl.scrollHeight;
  const oldTop = transcriptEl.scrollTop;
  const oldLimit = historyLimit;
  historyLimit = Math.min(
    historyLimit + HISTORY_PAGE_EVENTS,
    historyEvents.length,
  );
  const older = historyEvents.slice(
    historyEvents.length - historyLimit,
    historyEvents.length - oldLimit,
  );
  const container = document.createElement("div");
  renderTarget = container;
  try {
    appendHistoryEvents(older);
  } finally {
    renderTarget = transcriptEl;
  }
  transcriptEl.querySelector(".load-earlier-row")?.remove();
  const fragment = document.createDocumentFragment();
  while (container.firstChild) fragment.append(container.firstChild);
  transcriptEl.insertBefore(fragment, transcriptEl.firstChild);
  const boundary = loadEarlierBoundary();
  if (boundary) transcriptEl.insertBefore(boundary, transcriptEl.firstChild);
  stickToBottom = false;
  syncJumpLatest();
  renderMermaidBlocks();
  renderInlinePreviews();
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      transcriptEl.scrollTop = oldTop + (transcriptEl.scrollHeight - oldHeight);
    });
  });
}

function loadEarlierBoundary() {
  const remaining = historyEvents.length - historyLimit;
  if (remaining <= 0) return null;
  const row = document.createElement("div");
  row.className = "load-earlier-row";
  const button = document.createElement("button");
  button.className = "load-earlier";
  button.type = "button";
  const count = Math.min(HISTORY_PAGE_EVENTS, remaining);
  button.textContent = `Load ${count} earlier message${count === 1 ? "" : "s"}`;
  button.addEventListener("click", loadEarlierHistory);
  row.append(button);
  return row;
}

function renderHistoryPage() {
  beginTranscriptView();
  const boundary = loadEarlierBoundary();
  if (boundary) transcriptEl.append(boundary);
  appendHistoryEvents(historyEvents.slice(-historyLimit), true);
  endAssistantBlock();
  endThinkingBlock();
  setHome(!transcriptEl.querySelector(".msg, .tool, .thinking"));
  renderMermaidBlocks();
  renderInlinePreviews();
  scrollToEnd(true);
}

function renderHistory(events) {
  historyEvents = Array.isArray(events) ? events : [];
  historyLimit = Math.min(HISTORY_PAGE_EVENTS, historyEvents.length);
  renderHistoryPage();
}

/** Rebuild the active turn after a reconnect; hello already rendered history. */
function renderReplay(message) {
  const events = message.events ?? [];
  // The replay is the only signal that a turn is still running after a
  // reconnect, so mark the turn active before rebuilding its events.
  setTurnActive(true);
  if (message.truncated) {
    showToast(
      "Reconnect replay was truncated; some live output may be missing.",
      "warn",
    );
  }
  for (const prompt of message.prompts ?? []) addUserMessage(prompt, true);
  for (const event of events) handleEvent(event);
  scrollToEnd(true);
}

/* ---------------- sessions ---------------- */

function formatUpdatedAt(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function groupLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Earlier";
  date.setHours(0, 0, 0, 0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = Math.round((today.getTime() - date.getTime()) / 86_400_000);
  if (diff <= 0) return "Today";
  if (diff === 1) return "Yesterday";
  if (diff <= 7) return "Previous 7 days";
  if (diff <= 30) return "Previous 30 days";
  return date.toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });
}

function loadPinnedSessions() {
  const raw = storageGet(PINNED_SESSIONS_KEY);
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw);
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((id) => typeof id === "string" && id)
        : [],
    );
  } catch {
    return new Set();
  }
}

function persistPinnedSessions() {
  storageSet(PINNED_SESSIONS_KEY, JSON.stringify([...pinnedSessions]));
}

function togglePinnedSession(id) {
  if (pinnedSessions.has(id)) pinnedSessions.delete(id);
  else pinnedSessions.add(id);
  persistPinnedSessions();
  renderSessions(sessionsCache);
}

function sessionRows() {
  const rows = [...sessionsCache];
  if (
    currentSessionId &&
    !rows.some((session) => session.id === currentSessionId)
  ) {
    rows.push({
      id: currentSessionId,
      title: "New chat",
      messageCount: 0,
      updatedAt: new Date().toISOString(),
    });
  }
  const query = sessionSearchEl?.value.trim().toLowerCase() ?? "";
  const runningSubs = getRunningSubagentViews();
  const filtered = query
    ? rows.filter((session) => {
        if (
          (session.title || "Untitled session").toLowerCase().includes(query)
        ) {
          return true;
        }
        return (
          session.id === currentSessionId &&
          runningSubs.some((sub) =>
            (sub.title || sub.description || sub.id)
              .toLowerCase()
              .includes(query),
          )
        );
      })
    : rows;
  return filtered.sort((a, b) => {
    const at = new Date(a.updatedAt ?? 0).getTime() || 0;
    const bt = new Date(b.updatedAt ?? 0).getTime() || 0;
    return bt - at;
  });
}

function renderSessions(sessions) {
  sessionsCache = Array.isArray(sessions) ? sessions : [];
  sessionsEl.replaceChildren();

  const rows = sessionRows();
  const groups = new Map();
  const pinned = rows.filter((session) => pinnedSessions.has(session.id));
  if (pinned.length > 0) groups.set("Pinned", pinned);
  for (const session of rows) {
    if (pinnedSessions.has(session.id)) continue;
    const label = groupLabel(session.updatedAt);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(session);
  }

  if (groups.size === 0) {
    const empty = document.createElement("div");
    empty.className = "session-empty";
    empty.textContent = "No chats found";
    sessionsEl.append(empty);
  }

  for (const [label, rows] of groups) {
    const group = document.createElement("div");
    group.className = "session-group";
    const title = document.createElement("div");
    title.className = "session-group-title";
    title.textContent = label;
    group.append(title);

    for (const session of rows) {
      const wrapper = document.createElement("div");
      wrapper.className = "session-row";

      const row = document.createElement("button");
      row.type = "button";
      row.className = "session-item";
      row.dataset.sessionId = session.id;
      row.disabled = readOnly;
      row.title = `${session.messageCount ?? 0} messages${
        formatUpdatedAt(session.updatedAt)
          ? ` · ${formatUpdatedAt(session.updatedAt)}`
          : ""
      }`;
      if (session.id === currentSessionId && !activeSubagentThreadId) {
        row.classList.add("active");
        row.setAttribute("aria-current", "page");
      }
      const text = document.createElement("span");
      text.className = "session-title";
      text.textContent = session.title || "Untitled session";
      row.append(text);

      const liveSubs =
        session.id === currentSessionId ? getRunningSubagentViews() : [];
      if (liveSubs.length > 0) {
        const badge = document.createElement("span");
        badge.className = "session-sub-count";
        badge.textContent = `${liveSubs.length} live`;
        badge.title = `${liveSubs.length} running subagent${liveSubs.length === 1 ? "" : "s"}`;
        row.append(badge);
      }

      row.addEventListener("click", () => {
        if (readOnly) return;
        if (session.id === currentSessionId) {
          if (activeSubagentThreadId) {
            exitSubagentThread();
            closeMobileSidebar();
          }
          return;
        }
        exitSubagentThread(false);
        send({ type: "resume_session", id: session.id });
        closeMobileSidebar();
      });

      const menuButton = document.createElement("button");
      menuButton.type = "button";
      menuButton.className = "session-menu-btn";
      menuButton.setAttribute("aria-label", `Options for ${text.textContent}`);
      menuButton.setAttribute("aria-haspopup", "menu");
      menuButton.disabled = readOnly;
      menuButton.append(icon("more"));
      menuButton.addEventListener("click", (event) => {
        event.stopPropagation();
        if (readOnly) return;
        const isOpen =
          !sessionMenu.hidden && sessionMenuTarget?.id === session.id;
        closePopovers();
        if (isOpen) return;
        sessionMenuTarget = {
          id: session.id,
          title: text.textContent,
          button: menuButton,
        };
        wrapper.classList.add("menu-open");
        sessionPinLabel.textContent = pinnedSessions.has(session.id)
          ? "Unpin"
          : "Pin";
        sessionMenu.hidden = false;
        placePopover(sessionMenu, menuButton, true);
        sessionMenu.querySelector("button")?.focus();
      });

      wrapper.append(row, menuButton);
      group.append(wrapper);

      if (liveSubs.length > 0) {
        const subList = document.createElement("div");
        subList.className = "session-subagents";
        subList.setAttribute("aria-label", "Active subagent threads");
        for (const sub of liveSubs) {
          const subBtn = document.createElement("button");
          subBtn.type = "button";
          subBtn.className = "session-subagent-item";
          subBtn.dataset.subagentId = sub.id;
          if (activeSubagentThreadId === sub.id) {
            subBtn.classList.add("active");
            subBtn.setAttribute("aria-current", "page");
          }
          const dot = document.createElement("span");
          dot.className = "session-subagent-dot";
          dot.setAttribute("aria-hidden", "true");
          const copy = document.createElement("span");
          copy.className = "session-subagent-copy";
          const name = document.createElement("span");
          name.className = "session-subagent-name";
          name.textContent = sub.title || sub.description || sub.id;
          const meta = document.createElement("span");
          meta.className = "session-subagent-meta";
          meta.textContent = [
            sub.agent || "subagent",
            formatSubagentElapsed(sub),
          ]
            .filter(Boolean)
            .join(" · ");
          copy.append(name, meta);
          subBtn.append(dot, copy);
          subBtn.addEventListener("click", () => {
            openSubagentThread(sub.id);
            closeMobileSidebar();
          });
          subList.append(subBtn);
        }
        group.append(subList);
      }
    }
    sessionsEl.append(group);
  }

  updateSessionControls();
}

function updateSessionControls() {
  newSessionEl.disabled = readOnly;
  modelButton.disabled = readOnly;
  agentButton.disabled = readOnly || turnActive;
  effortButton.disabled = readOnly || variantValues().length === 0;
  modeButton.disabled = readOnly;
  attachButton.disabled = readOnly;
  for (const row of sessionsEl.querySelectorAll(".session-item")) {
    row.disabled = readOnly;
  }
  for (const button of sessionsEl.querySelectorAll(".session-menu-btn")) {
    button.disabled = readOnly;
  }
  syncMcpControls();
  syncToolsControls();
}

function scheduleSessionRender() {
  if (sessionRenderTimer) return;
  sessionRenderTimer = setTimeout(() => {
    sessionRenderTimer = null;
    renderSessions(sessionsCache);
  }, 60);
}

function applySession(message) {
  if (listening) stopVoiceInput();
  currentSessionId = message.sessionId;
  clearAttachments();
  renderHistory(message.history ?? []);
  currentGoal = message.goal ?? null;
  renderGoal();
  renderSessions(sessionsCache);
}

/* ---------------- sidebar ---------------- */

function isMobile() {
  return mobileQuery.matches;
}

let sidebarWidth = SIDEBAR_DEFAULT_WIDTH;

function applySidebarWidth(value, persist = true) {
  sidebarWidth = clampPanelWidth(value, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
  document.documentElement.style.setProperty(
    "--sidebar-width",
    `${sidebarWidth}px`,
  );
  if (persist) storageSet(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
}

function closeMobileSidebar() {
  if (!document.body.classList.contains("sidebar-open")) return;
  document.body.classList.remove("sidebar-open");
  syncSidebar();
  inputEl.focus();
}

function syncSidebar() {
  const mobile = isMobile();
  const collapsed = document.body.classList.contains("sidebar-collapsed");
  const open = document.body.classList.contains("sidebar-open");
  const expanded = mobile ? open : !collapsed;
  sidebarScrim.hidden = !(mobile && open);
  sidebarToggle.setAttribute("aria-expanded", String(expanded));
  sidebarToggle.setAttribute(
    "aria-label",
    expanded ? "Close sidebar" : "Open sidebar",
  );
  sidebarClose.setAttribute(
    "aria-label",
    mobile ? "Close sidebar" : "Collapse sidebar",
  );
}

function toggleSidebar() {
  if (isMobile()) {
    document.body.classList.toggle("sidebar-open");
  } else {
    const collapsed = document.body.classList.toggle("sidebar-collapsed");
    try {
      localStorage.setItem(SIDEBAR_KEY, collapsed ? "collapsed" : "open");
    } catch {
      // storage can be unavailable; the state still applies for this page.
    }
  }
  syncSidebar();
}

function collapseSidebar() {
  if (isMobile()) {
    closeMobileSidebar();
    return;
  }
  document.body.classList.add("sidebar-collapsed");
  try {
    localStorage.setItem(SIDEBAR_KEY, "collapsed");
  } catch {
    // best effort
  }
  syncSidebar();
}

try {
  if (localStorage.getItem(SIDEBAR_KEY) === "collapsed") {
    document.body.classList.add("sidebar-collapsed");
  }
} catch {
  // default to the expanded sidebar
}

sidebarToggle.addEventListener("click", toggleSidebar);
sidebarClose.addEventListener("click", collapseSidebar);
sidebarScrim.addEventListener("click", closeMobileSidebar);
mobileQuery.addEventListener("change", () => {
  document.body.classList.remove("sidebar-open");
  syncSidebar();
});
applySidebarWidth(
  Number(storageGet(SIDEBAR_WIDTH_KEY)) || SIDEBAR_DEFAULT_WIDTH,
  false,
);
syncSidebar();
bindPanelResizer({
  resizer: sidebarResizer,
  min: SIDEBAR_MIN_WIDTH,
  max: SIDEBAR_MAX_WIDTH,
  defaultWidth: SIDEBAR_DEFAULT_WIDTH,
  getWidth: () => sidebarWidth,
  setWidth: applySidebarWidth,
  direction: "left",
  canResize: () =>
    !isMobile() && !document.body.classList.contains("sidebar-collapsed"),
});

/* ---------------- goal panel ---------------- */

let currentGoal = null;
let compactionNotice = null;
let goalReviewNotice = null;

function clampPanelWidth(value, min, max) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Drag and keyboard resize for the sidebar separator. */
function bindPanelResizer({
  resizer,
  min,
  max,
  defaultWidth,
  getWidth,
  setWidth,
  direction = "right",
  canResize = () => true,
}) {
  const sign = direction === "left" ? 1 : -1;
  let dragging = false;
  let startX = 0;
  let startWidth = 0;

  const syncValue = () =>
    resizer.setAttribute("aria-valuenow", String(getWidth()));
  resizer.setAttribute("aria-valuemin", String(min));
  resizer.setAttribute("aria-valuemax", String(max));
  syncValue();

  resizer.addEventListener("pointerdown", (event) => {
    if (!canResize() || event.button !== 0) return;
    dragging = true;
    startX = event.clientX;
    startWidth = getWidth();
    document.body.classList.add("panel-resizing");
    resizer.setPointerCapture(event.pointerId);
    event.preventDefault();
  });

  resizer.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    setWidth(startWidth + (event.clientX - startX) * sign, false);
    syncValue();
  });

  function endResize(event) {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove("panel-resizing");
    try {
      resizer.releasePointerCapture(event.pointerId);
    } catch {
      // the pointer already left; nothing to release
    }
    setWidth(getWidth(), true);
  }

  resizer.addEventListener("pointerup", endResize);
  resizer.addEventListener("pointercancel", endResize);
  resizer.addEventListener("dblclick", () => {
    if (!canResize()) return;
    setWidth(defaultWidth);
    syncValue();
  });
  resizer.addEventListener("keydown", (event) => {
    if (!canResize()) return;
    const step = event.shiftKey ? 32 : 8;
    const delta =
      event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
    if (delta === 0 && event.key !== "Home") return;
    event.preventDefault();
    setWidth(event.key === "Home" ? defaultWidth : getWidth() + delta * sign);
    syncValue();
  });
}

function goalTabOpen() {
  return Boolean(
    workbench &&
    !workbench.element.hidden &&
    workbench.activeTab?.kind === "goal",
  );
}

function syncGoalToggle() {
  const open = goalTabOpen();
  goalToggle.setAttribute("aria-expanded", String(open));
  goalToggle.setAttribute("aria-label", open ? "Close goal" : "Open goal");
  goalToggle.title = `${open ? "Close" : "Open"} goal (Ctrl+J)`;
}

function openGoalComposerWeb() {
  if (!goalComposerForm) return;
  if (typeof openGoalTab === "function") openGoalTab();
  if (goalComposerStatement) {
    goalComposerStatement.value = currentGoal?.statement ?? "";
  }
  if (goalComposerCriteria) {
    const items = Array.isArray(currentGoal?.items)
      ? currentGoal.items
      : (currentGoal?.criteria ?? []).map((t) => ({ text: t }));
    goalComposerCriteria.value = items
      .map((item) =>
        item.check?.command
          ? `${item.text} [cmd: ${item.check.command}]`
          : item.text,
      )
      .join("\n");
  }
  if (goalComposerConstraints) {
    goalComposerConstraints.value = currentGoal?.constraints ?? "";
  }
  goalComposerForm.hidden = false;
  goalComposerStatement?.focus();
}

function submitGoalComposerWeb(draft) {
  const statement = (goalComposerStatement?.value ?? "").trim();
  if (!statement) {
    showToast("Goal statement is required", "warn");
    return;
  }
  const criteriaRaw = (goalComposerCriteria?.value ?? "")
    .split(/\r?\n|;/)
    .map((s) => s.trim())
    .filter(Boolean);
  const constraints = (goalComposerConstraints?.value ?? "").trim();
  send({
    type: "goal",
    body: {
      action: "set",
      statement,
      ...(criteriaRaw.length ? { criteria: criteriaRaw } : {}),
      ...(constraints ? { constraints } : {}),
      ...(draft ? { draft: true } : {}),
    },
  });
  if (goalComposerForm) goalComposerForm.hidden = true;
}

goalComposeOpenBtn?.addEventListener("click", () => {
  if (goalComposerForm && !goalComposerForm.hidden) {
    goalComposerForm.hidden = true;
  } else {
    openGoalComposerWeb();
  }
});
goalComposerForm?.addEventListener("submit", (e) => {
  e.preventDefault();
  submitGoalComposerWeb(false);
});
goalComposerDraftBtn?.addEventListener("click", () => {
  submitGoalComposerWeb(true);
});
goalComposerCancelBtn?.addEventListener("click", () => {
  if (goalComposerForm) goalComposerForm.hidden = true;
});
goalActions?.addEventListener("click", (e) => {
  const btn = e.target?.closest?.("[data-goal-btn]");
  if (!btn) return;
  const action = btn.dataset.goalBtn;
  if (!action) return;
  if (action === "complete") {
    send({ type: "goal", body: { action: "complete", force: true } });
  } else {
    send({ type: "goal", body: { action } });
  }
});

function renderGoal() {
  if (!goalSection) return;
  goalSection.hidden = !currentGoal;
  if (!currentGoal) return;
  const phase = currentGoal.phase ?? currentGoal.status ?? "active";
  goalStatement.textContent =
    currentGoal.statement || "(draft — no statement yet)";
  goalStatus.textContent = `Status: ${phase}`;
  goalStatus.dataset.status = phase;
  const items =
    Array.isArray(currentGoal.items) && currentGoal.items.length > 0
      ? currentGoal.items
      : (Array.isArray(currentGoal.criteria) ? currentGoal.criteria : []).map(
          (text, idx) => ({
            id: `c${idx + 1}`,
            text: String(text),
            status: currentGoal.status === "complete" ? "passed" : "pending",
          }),
        );
  goalCriteria.replaceChildren();
  const goalDone = phase === "complete" || currentGoal.status === "complete";
  for (const item of items) {
    const st = goalDone ? "completed" : (item.status ?? "pending");
    const met = st === "completed" || st === "passed";
    const row = document.createElement("li");
    row.className = "goal-criterion";
    row.dataset.status = st;
    row.setAttribute(
      "aria-label",
      `${met ? "Met" : st === "failed" ? "Failed" : "Not met"}: ${item.text}`,
    );
    const mark = document.createElement("span");
    mark.className = "goal-mark";
    mark.setAttribute("aria-hidden", "true");
    if (met) mark.append(icon("check", "icon"));
    const text = document.createElement("span");
    text.className = "goal-criterion-text";
    text.textContent = String(item.text);
    if (item.check?.command) {
      const chip = document.createElement("span");
      chip.className = "goal-criterion-check";
      chip.textContent = `cmd: ${item.check.command}`;
      text.append(chip);
    }
    row.append(mark, text);
    goalCriteria.append(row);
  }
  goalConstraints.textContent = currentGoal.constraints
    ? `Constraints: ${currentGoal.constraints}`
    : "";
  goalConstraints.hidden = !currentGoal.constraints;
  const review = currentGoal.review;
  if (goalReview) {
    if (review) {
      const label =
        review.state === "passed" && review.provenance === "deterministic"
          ? "deterministic checks passed"
          : review.state === "armed" && review.lastVerdict
            ? `failed (${review.lastVerdict})`
            : review.state;
      const parts = [label];
      if (
        review.state !== "armed" &&
        review.lastVerdict &&
        review.provenance !== "deterministic"
      )
        parts.push(review.lastVerdict);
      if (review.attempts > 0) parts.push(`attempts ${review.attempts}`);
      goalReview.textContent =
        `Review: ${parts.join(" · ")}` +
        (review.lastSummary ? `\n${review.lastSummary}` : "");
      goalReview.dataset.state = review.state;
      goalReview.hidden = false;
    } else {
      goalReview.textContent = "";
      goalReview.hidden = true;
    }
  }
  if (goalFindings) {
    const lastRound = review?.rounds?.[review.rounds.length - 1];
    const open =
      lastRound && lastRound.verdict !== "PROMISE-DONE"
        ? (lastRound.findings ?? [])
        : [];
    goalFindings.replaceChildren();
    goalFindings.hidden = open.length === 0;
    for (const f of open.slice(0, 6)) {
      const li = document.createElement("li");
      li.className = "goal-finding";
      li.dataset.severity = f.severity ?? "P2";
      const where = f.file
        ? `${f.file}${f.line ? `:${f.line}` : ""}`
        : "workspace";
      li.textContent = `[${f.severity}] ${where}: ${f.issue}${f.fix ? ` — Fix: ${f.fix}` : ""}`;
      goalFindings.append(li);
    }
  }
  if (goalActions) {
    const startBtn = goalActions.querySelector('[data-goal-btn="start"]');
    const pauseBtn = goalActions.querySelector('[data-goal-btn="pause"]');
    const resumeBtn = goalActions.querySelector('[data-goal-btn="resume"]');
    const verifyBtn = goalActions.querySelector('[data-goal-btn="verify"]');
    if (startBtn) startBtn.hidden = phase !== "draft";
    if (pauseBtn)
      pauseBtn.hidden =
        phase === "paused" || phase === "complete" || phase === "draft";
    if (resumeBtn)
      resumeBtn.hidden = phase !== "paused" && phase !== "needs_attention";
    if (verifyBtn) verifyBtn.hidden = phase === "complete" || phase === "draft";
  }
  if (goalHistoryEl) {
    const hist = currentGoal.history ?? [];
    goalHistoryEl.textContent =
      hist.length > 0 ? `History: ${hist.length} completed in session` : "";
    goalHistoryEl.hidden = hist.length === 0;
  }
}

function renderGoalReviewNotice() {
  if (!goalReviewNoticeEl) return;
  const text = typeof goalReviewNotice === "string" ? goalReviewNotice : "";
  goalReviewNoticeEl.textContent = text;
  goalReviewNoticeEl.hidden = !text;
}

function clearGoalReviewNotice() {
  goalReviewNotice = null;
  renderGoalReviewNotice();
}

function renderCompactionNotice() {
  if (!compactionNoticeEl) return;
  const text = typeof compactionNotice === "string" ? compactionNotice : "";
  compactionNoticeEl.textContent = text;
  compactionNoticeEl.hidden = !text;
  compactionNoticeEl.classList.toggle(
    "is-warning",
    text.startsWith("compaction failed"),
  );
  if (contextPopover && !contextPopover.hidden) renderContextPopover();
}

function clearCompactionNotice() {
  compactionNotice = null;
  renderCompactionNotice();
  renderContextUsage();
}

const goalInner = goalPanel.querySelector(".goal-inner");

let workbenchPromise = null;

function ensureWorkbench() {
  if (workbench) return Promise.resolve(workbench);
  if (!workbenchPromise) {
    workbenchPromise = (async () => {
      const [wb, files, office, pdf, review, terminal] = await Promise.all([
        import("./workbench.js"),
        import("./files.js"),
        import("./office-view.js"),
        import("./pdf-view.js"),
        import("./review.js"),
        import("./terminal.js"),
      ]);
      workbench = wb.createWorkbench(deps);
      document.getElementById("app").append(workbench.element);
      files.registerFiles(deps);
      office.registerOfficePreviews(deps);
      pdf.registerPdfPreview(deps);
      review.registerReview(deps);
      terminal.registerTerminal(deps);
      deps.registerTabType("goal", createGoalPane);
      deps.registerTabType("subagents", createSubagentsPane);
      workbench.element
        .querySelector(".wb-tabs")
        ?.addEventListener("click", () => {
          syncGoalToggle();
          syncSubagentsToggle();
        });
      return workbench;
    })().catch((error) => {
      workbenchPromise = null;
      showToast(`Workbench failed to load: ${error.message}`, "error");
      return null;
    });
  }
  return workbenchPromise;
}

let mentionPickerPromise = null;

function ensureMentionPicker() {
  if (mentionPickerPromise) return mentionPickerPromise;
  mentionPickerPromise = import("./mention.js")
    .then((mod) => {
      mod.createMentionPicker(deps, inputEl);
      // The keystroke that triggered the load predates the picker's listener;
      // replay one input event so it sees the current value.
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    })
    .catch(() => {
      mentionPickerPromise = null;
    });
  return mentionPickerPromise;
}

function ensureWorkbenchOpen() {
  if (!workbench) {
    void ensureWorkbench().then((wb) => {
      if (wb) ensureWorkbenchOpen();
    });
    return;
  }
  if (workbench.element.hidden) workbench.toggleOpen();
}

function openGoalTab() {
  if (!workbench) {
    void ensureWorkbench().then((wb) => {
      if (wb) openGoalTab();
    });
    return;
  }
  ensureWorkbenchOpen();
  workbench.openTab({ id: "goal", kind: "goal", title: "Goal" });
  syncGoalToggle();
}

function closeGoalTab() {
  const tab = workbench?.activeTab;
  if (tab?.kind === "goal") workbench.closeTab(tab.id);
  syncGoalToggle();
}

function toggleGoalTab() {
  if (goalTabOpen()) closeGoalTab();
  else openGoalTab();
}

function createGoalPane() {
  const pane = document.createElement("div");
  pane.className = "wb-goal-pane";
  pane.append(goalInner);
  return { element: pane };
}

syncGoalToggle();
goalToggle.addEventListener("click", toggleGoalTab);

function subagentsTabOpen() {
  return Boolean(
    workbench &&
    !workbench.element.hidden &&
    workbench.activeTab?.kind === "subagents",
  );
}

function syncSubagentsToggle() {
  const open = subagentsTabOpen();
  subagentsToggle?.setAttribute("aria-expanded", String(open));
  subagentsToggle?.setAttribute(
    "aria-label",
    open ? "Close subagents" : "Open subagents",
  );
  if (subagentsToggle) {
    subagentsToggle.title = `${open ? "Close" : "Open"} subagents (Ctrl+G)`;
  }
}

function openSubagentsTab() {
  if (!workbench) {
    void ensureWorkbench().then((wb) => {
      if (wb) openSubagentsTab();
    });
    return;
  }
  ensureWorkbenchOpen();
  workbench.openTab({ id: "subagents", kind: "subagents", title: "Subagents" });
  syncSubagentsToggle();
}

function openSubagentsTabFor(taskId) {
  if (
    typeof taskId === "string" &&
    taskId &&
    getRunningSubagentViews().some((view) => view.id === taskId)
  ) {
    openSubagentThread(taskId);
    return;
  }
  if (typeof taskId === "string" && taskId) selectSubagent(taskId);
  openSubagentsTab();
}

function renderActiveSubagentStage() {
  if (!subagentStrip || !subagentStage || !subagentStageInner) return;
  const running = getRunningSubagentViews();
  const active = activeSubagentThreadId
    ? running.find((view) => view.id === activeSubagentThreadId)
    : null;

  if (!active) {
    activeSubagentThreadId = null;
    document.body.classList.remove("viewing-subagent");
    subagentStrip.hidden = true;
    subagentStage.hidden = true;
    transcriptEl.hidden = false;
    if (subagentComposerHint) subagentComposerHint.hidden = true;
    syncJumpLatest();
    return;
  }

  document.body.classList.add("viewing-subagent");
  subagentStrip.hidden = false;
  subagentStage.hidden = false;
  transcriptEl.hidden = true;
  if (jumpLatestEl) jumpLatestEl.hidden = true;
  if (subagentComposerHint) {
    subagentComposerHint.hidden = false;
    if (subagentHintText) {
      subagentHintText.textContent = `Viewing ${active.title || active.id} — messages send to main thread`;
    }
  }

  const pills = [];
  const mainPill = document.createElement("button");
  mainPill.dataset.stableKey = "main";
  mainPill.type = "button";
  mainPill.className = "subagent-strip-pill";
  mainPill.textContent = "Main";
  mainPill.addEventListener("click", () => exitSubagentThread());
  pills.push(mainPill);

  for (const view of running) {
    const pill = document.createElement("button");
    pill.type = "button";
    pill.dataset.stableKey = `task:${view.id}`;
    pill.className = `subagent-strip-pill${view.id === active.id ? " is-active" : ""}`;
    pill.setAttribute("role", "tab");
    pill.setAttribute("aria-selected", String(view.id === active.id));
    const dot = document.createElement("span");
    dot.className = "session-subagent-dot";
    dot.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.textContent = view.title || view.description || view.id;
    pill.append(dot, label);
    pill.addEventListener("click", () => openSubagentThread(view.id));
    pills.push(pill);
  }
  reconcileStableChildren(subagentStripPills, pills);

  subagentStripMeta.textContent = [
    active.agent,
    active.model,
    formatSubagentElapsed(active),
  ]
    .filter(Boolean)
    .join(" · ");
  subagentStripMeta.dataset.subagentElapsedId = active.id;

  subagentStripStop.disabled = readOnly;
  subagentStripStop.hidden = false;

  const prevScroll = subagentStage.scrollTop;
  renderSubagentEntries(
    subagentStageInner,
    getSubagentTranscript(active.id),
    { renderMarkdown },
    activeSubagentExpandedTools,
  );
  if (activeSubagentFollowing) {
    subagentStage.scrollTop = subagentStage.scrollHeight;
  } else {
    subagentStage.scrollTop = prevScroll;
  }
}

function openSubagentThread(taskId) {
  if (!taskId) return;
  const running = getRunningSubagentViews();
  if (!running.some((view) => view.id === taskId)) return;
  activeSubagentThreadId = taskId;
  activeSubagentFollowing = true;
  selectSubagent(taskId);
  if (!getSubagentTranscript(taskId)) {
    send({ type: "list_subagent_transcript", taskId });
  }
  renderActiveSubagentStage();
  renderSessions(sessionsCache);
}

function exitSubagentThread(reRenderSessions = true) {
  if (!activeSubagentThreadId) return;
  activeSubagentThreadId = null;
  renderActiveSubagentStage();
  if (reRenderSessions) renderSessions(sessionsCache);
}

function syncSubagentElapsedTicker(runningCount) {
  if (runningCount > 0 && !subagentElapsedTimer) {
    subagentElapsedTimer = setInterval(() => {
      const running = getRunningSubagentViews();
      if (running.length === 0) {
        clearInterval(subagentElapsedTimer);
        subagentElapsedTimer = null;
        return;
      }
      renderSessions(sessionsCache);
      const active = getRunningSubagentViews().find(
        (view) => view.id === activeSubagentThreadId,
      );
      if (active && subagentStripMeta) {
        subagentStripMeta.textContent = [
          active.agent,
          active.model,
          formatSubagentElapsed(active),
        ]
          .filter(Boolean)
          .join(" · ");
      }
      for (const label of document.querySelectorAll(
        "[data-subagent-elapsed-id]",
      )) {
        const view = running.find(
          (item) => item.id === label.dataset.subagentElapsedId,
        );
        if (view) label.textContent = formatSubagentElapsed(view);
      }
    }, 1000);
  } else if (runningCount === 0 && subagentElapsedTimer) {
    clearInterval(subagentElapsedTimer);
    subagentElapsedTimer = null;
  }
}

subagentBackMain?.addEventListener("click", () => exitSubagentThread());
subagentComposerReturn?.addEventListener("click", () => exitSubagentThread());
subagentStripStop?.addEventListener("click", () => {
  if (readOnly || !activeSubagentThreadId) return;
  send({ type: "stop_subagent", id: activeSubagentThreadId });
});
subagentStage?.addEventListener(
  "scroll",
  () => {
    const atBottom =
      subagentStage.scrollHeight -
        subagentStage.scrollTop -
        subagentStage.clientHeight <
      24;
    activeSubagentFollowing = atBottom;
  },
  { passive: true },
);

subscribeSubagents((views) => {
  const running = views.filter((view) => view.status === "running");
  const nextIds = new Set(running.map((view) => view.id));
  if (activeSubagentThreadId && !nextIds.has(activeSubagentThreadId)) {
    const finished = views.find((view) => view.id === activeSubagentThreadId);
    const name = finished?.title || finished?.description || "Subagent";
    activeSubagentThreadId = null;
    renderActiveSubagentStage();
    showToast(`${name} finished — returned to main thread`, "info");
  } else if (activeSubagentThreadId) {
    scheduleSubagentStageRender();
  }
  const changed =
    nextIds.size !== lastRunningSubagentIds.size ||
    [...nextIds].some((id) => !lastRunningSubagentIds.has(id));
  lastRunningSubagentIds = nextIds;
  syncSubagentElapsedTicker(running.length);
  if (changed) renderSessions(sessionsCache);
});

let scheduledSubagentFrame = null;
function scheduleSubagentStageRender() {
  if (scheduledSubagentFrame !== null) return;
  scheduledSubagentFrame = requestAnimationFrame(() => {
    scheduledSubagentFrame = null;
    renderActiveSubagentStage();
  });
}

subscribeSubagentTranscripts((record) => {
  const id = record?.state?.taskId ?? record?.taskId;
  if (activeSubagentThreadId && id === activeSubagentThreadId) {
    scheduleSubagentStageRender();
  }
});

function closeSubagentsTab() {
  const tab = workbench?.activeTab;
  if (tab?.kind === "subagents") workbench.closeTab(tab.id);
  syncSubagentsToggle();
}

function toggleSubagentsTab() {
  if (subagentsTabOpen()) closeSubagentsTab();
  else openSubagentsTab();
}

syncSubagentsToggle();
registerSubagents();
subagentsToggle?.addEventListener("click", toggleSubagentsTab);

/* ---------------- toast ---------------- */

function showToast(message, tone = "info", persistent = false) {
  toastEl.textContent = message;
  toastEl.dataset.tone = tone;
  toastEl.hidden = false;
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (!persistent) {
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
      toastTimer = null;
    }, 5000);
  }
}

function hideToast() {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  toastEl.hidden = true;
}

/* ---------------- model, workspace, theme controls ---------------- */

function renderModelLabel() {
  const label = currentModel
    ? `${currentProvider} · ${currentModel}`
    : currentProvider || "Atom-lite";
  modelNameEl.textContent = label;
  modelButton.title = `Switch model · ${label}`;
}

function renderWorkspaceLabel() {
  workspacePathText.textContent = workspacePath || "Select a folder";
  workspacePathEl.title = workspacePath
    ? `Working directory: ${workspacePath} (Ctrl+O to change)`
    : "Choose a working directory (Ctrl+O)";
}

function setKernelSecret(open) {
  kernelSecretEl.hidden = !open;
  homeKernelEl.dataset.hot = String(open);
  kernelMarkEl.setAttribute("aria-expanded", String(open));
}

function syncKernelSecretFromInput() {
  if (inputEl.value.trim().toLowerCase() === "atom") setKernelSecret(true);
}

const KERNEL_ORBIT_RADIUS = 56 * (32 / 96);

function placeKernelElectron(event) {
  if (!document.body.classList.contains("is-empty")) return;
  if (reduceMotion.matches) return;
  const rect = kernelMarkEl.getBoundingClientRect();
  const dx = event.clientX - (rect.left + rect.width / 2);
  const dy = event.clientY - (rect.top + rect.height / 2);
  const angle = Math.atan2(dy, dx);
  const x = Math.cos(angle) * KERNEL_ORBIT_RADIUS;
  const y = Math.sin(angle) * KERNEL_ORBIT_RADIUS;
  kernelElectronEl.style.transform = `translate(-50%, -50%) translate(${x.toFixed(2)}px, ${y.toFixed(2)}px)`;
}

function resetKernelElectron() {
  kernelElectronEl.style.transform = "";
}

function filteredModels() {
  const query = modelSearch.value.trim().toLowerCase();
  if (!query) return modelsCache;
  return modelsCache.filter(
    (item) =>
      item.provider.toLowerCase().includes(query) ||
      item.model.toLowerCase().includes(query) ||
      (item.label ?? "").toLowerCase().includes(query),
  );
}

function renderModelList() {
  modelList.replaceChildren();
  const filtered = filteredModels();
  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "overlay-empty";
    empty.textContent = "No models match this search.";
    modelList.append(empty);
    return;
  }
  let group = "";
  for (const option of filtered) {
    if (option.provider !== group) {
      group = option.provider;
      const title = document.createElement("div");
      title.className = "popover-group-title";
      title.textContent = option.label || group;
      modelList.append(title);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "overlay-item";
    button.setAttribute(
      "aria-selected",
      String(
        option.provider === currentProvider && option.model === currentModel,
      ),
    );
    const main = document.createElement("div");
    main.className = "overlay-item-main";
    const title = document.createElement("div");
    title.className = "overlay-item-title";
    title.textContent = option.model;
    const sub = document.createElement("div");
    sub.className = "overlay-item-sub";
    const facts = [];
    if (Number.isFinite(option.contextWindow) && option.contextWindow > 0) {
      facts.push(formatTokenCount(option.contextWindow));
    }
    const reasoning = reasoningLabel(option);
    if (reasoning) facts.push(reasoning);
    sub.textContent = facts.length
      ? `${option.provider} · ${facts.join(" · ")}`
      : option.provider;
    main.append(title, sub);
    button.append(main, icon("check", "icon popover-check"));
    button.addEventListener("click", () => {
      closeModal(modelModal);
      switchToModel(option);
    });
    modelList.append(button);
  }
  modelIndex = 0;
  modelList.querySelector(".overlay-item")?.classList.add("selected");
}

function refreshModelsLive() {
  modelRefresh.disabled = true;
  modelRefresh.textContent = "Refreshing…";
  send({ type: "refresh_models" });
}

function openModelModal() {
  if (readOnly) {
    showToast("This tab is a read-only viewer.", "warn");
    return;
  }
  closePopovers();
  modelSearch.value = "";
  renderModelList();
  openModal(modelModal);
  modelButton.setAttribute("aria-expanded", "true");
  modelSearch.focus();
  refreshModelsLive();
}

function moveModelSelection(delta) {
  const items = [...modelList.querySelectorAll(".overlay-item")];
  if (items.length === 0) return;
  items[modelIndex]?.classList.remove("selected");
  modelIndex = (modelIndex + delta + items.length) % items.length;
  items[modelIndex]?.classList.add("selected");
  items[modelIndex]?.scrollIntoView({ block: "nearest" });
}

function switchToModel(option) {
  if (readOnly) return;
  modelButton.disabled = true;
  showToast(`Switching to ${option.provider} · ${option.model}…`);
  send({
    type: "switch_model",
    provider: option.provider,
    model: option.model,
  });
}

/* ---------------- agent profile ---------------- */

function agentLabel(name) {
  return name || "default";
}

function agentSourceLabel(source) {
  switch (source) {
    case "bundled":
      return "built-in";
    case "global":
      return "user";
    case "opencode":
      return ".opencode";
    default:
      return source;
  }
}

function renderAgentLabel() {
  const label = agentLabel(activeAgent);
  agentNameEl.textContent = label;
  agentButton.setAttribute("aria-label", `Agent profile: ${label}`);
  agentButton.title = `Agent profile: ${label}`;
}

function renderAgentList() {
  agentList.replaceChildren();
  if (agentsCache.length === 0) {
    const empty = document.createElement("div");
    empty.className = "overlay-empty";
    empty.textContent = "No primary agents are available in this workspace.";
    agentList.append(empty);
    return;
  }

  for (const agent of agentsCache) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "overlay-item";
    button.setAttribute("aria-selected", String(agent.name === activeAgent));
    button.disabled = turnActive || readOnly;

    const main = document.createElement("div");
    main.className = "overlay-item-main";
    const title = document.createElement("div");
    title.className = "overlay-item-title";
    title.textContent = agent.name;
    const sub = document.createElement("div");
    sub.className = "overlay-item-sub";
    sub.textContent = agent.description || agentSourceLabel(agent.source);
    main.append(title, sub);

    const meta = document.createElement("div");
    meta.className = "overlay-item-meta";
    meta.textContent = agentSourceLabel(agent.source);

    button.append(main, meta, icon("check", "icon popover-check"));
    button.addEventListener("click", () => {
      if (turnActive || readOnly) return;
      closeModal(agentModal);
      if (agent.name === activeAgent) return;
      showToast(`Switching to ${agentLabel(agent.name)}…`);
      send({ type: "switch_agent", name: agent.name });
    });
    agentList.append(button);
  }
}

function openAgentModal() {
  if (readOnly) {
    showToast("This tab is a read-only viewer.", "warn");
    return;
  }
  if (turnActive) {
    showToast("Stop the current turn before switching agents.", "warn");
    return;
  }
  closePopovers();
  renderAgentList();
  openModal(agentModal);
  agentButton.setAttribute("aria-expanded", "true");
  send({ type: "list_agents" });
}

function openSettingsModal() {
  closePopovers();
  openModal(settingsModal);
  settingsToggle.setAttribute("aria-expanded", String(!settingsModal.hidden));
}

/* ---------------- variant and mode ---------------- */

const MODES = ["plan", "yolo"];
let renderedVariants = "";

function reasoningLabel(model) {
  if (model?.reasoning === true) return "Reasoning";
  if (model?.reasoning === false) return "No reasoning";
  return undefined;
}

function currentModelInfo() {
  return modelsCache.find(
    (item) => item.provider === currentProvider && item.model === currentModel,
  );
}

function variantValues() {
  const info = currentModelInfo();
  return Array.isArray(info?.variants) ? info.variants : [];
}

function variantText(value) {
  return value ? value[0].toUpperCase() + value.slice(1) : "Default";
}

const VARIANT_DESCRIPTIONS = {
  default: "Model default",
  none: "No extended reasoning",
  minimal: "Fastest replies",
  low: "Light reasoning for quick edits",
  medium: "Balanced everyday coding",
  high: "Deeper multi-file reasoning",
  xhigh: "Extended reasoning for complex bugs",
  max: "Maximum reasoning budget",
  thinking: "Model thinking enabled",
};

const MODE_DESCRIPTIONS = {
  plan: "Read-only, blocks file writes",
  yolo: "Runs writes, edits, and shell without asking",
};

function choiceDescription(menu, value) {
  if (menu === effortMenu) return VARIANT_DESCRIPTIONS[value] || "";
  if (menu === modeMenu) return MODE_DESCRIPTIONS[value] || "";
  return "";
}

function buildChoiceMenu(menu, values, label, onSelect) {
  menu.replaceChildren();
  for (const value of values) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "popover-item choice-item";
    button.dataset.value = value;
    button.setAttribute("role", "menuitemradio");
    const copy = document.createElement("span");
    copy.className = "choice-copy";
    const text = document.createElement("span");
    text.className = "popover-item-label";
    text.textContent = label(value);
    copy.append(text);
    const descText = choiceDescription(menu, value);
    if (descText) {
      const desc = document.createElement("span");
      desc.className = "choice-desc";
      desc.textContent = descText;
      copy.append(desc);
    }
    button.append(copy, icon("check", "icon popover-check"));
    button.addEventListener("click", () => {
      closePopovers();
      onSelect(value);
    });
    menu.append(button);
  }
}

function renderVariantMenu() {
  const values = variantValues();
  const signature = values.join("\u0000");
  if (signature === renderedVariants) return;
  renderedVariants = signature;
  buildChoiceMenu(effortMenu, values, variantText, setVariant);
}

const modeText = (mode) => (mode === "plan" ? "Plan" : "YOLO");

function renderRuntimeState() {
  const values = variantValues();
  renderVariantMenu();
  const noReasoning =
    reasoningLabel(currentModelInfo()) === "No reasoning" ||
    values.length === 0;
  effortLabel.textContent = noReasoning
    ? "No reasoning"
    : variantText(currentVariant);
  modeLabel.textContent = modeText(currentMode);
  kernelModeEl.textContent =
    currentMode === "plan"
      ? "plan mode · writes and edits blocked, shell asks first"
      : "yolo mode · writes, edits, and shell run without asking";
  modeButton.classList.toggle("mode-plan", currentMode === "plan");
  effortButton.setAttribute(
    "aria-label",
    values.length
      ? `Variant: ${currentVariant} — change`
      : "No reasoning available for this model",
  );
  modeButton.setAttribute("aria-label", `Mode: ${currentMode} — change`);
  effortButton.disabled = readOnly || values.length === 0;
  for (const item of effortMenu.querySelectorAll("[data-value]")) {
    item.setAttribute(
      "aria-checked",
      String(item.dataset.value === currentVariant),
    );
  }
  for (const item of modeMenu.querySelectorAll("[data-value]")) {
    item.setAttribute(
      "aria-checked",
      String(item.dataset.value === currentMode),
    );
  }
}

function openEffortMenu() {
  if (readOnly || variantValues().length === 0) return;
  closePopovers(effortMenu);
  effortMenu.hidden = false;
  placePopover(effortMenu, effortButton, true);
  effortButton.setAttribute("aria-expanded", "true");
  renderRuntimeState();
  effortMenu.querySelector(`[data-value="${currentVariant}"]`)?.focus();
}

function openModeMenu() {
  if (readOnly) return;
  closePopovers(modeMenu);
  modeMenu.hidden = false;
  placePopover(modeMenu, modeButton, true);
  modeButton.setAttribute("aria-expanded", "true");
  renderRuntimeState();
  modeMenu.querySelector(`[data-value="${currentMode}"]`)?.focus();
}

function setVariant(value) {
  if (readOnly || !variantValues().includes(value)) return;
  send({ type: "set_variant", variant: value });
}

function setEffort(value) {
  if (readOnly) return;
  send({ type: "set_effort", effort: value });
}

function setMode(value) {
  if (readOnly || !MODES.includes(value)) return;
  send({ type: "set_mode", mode: value });
}

buildChoiceMenu(modeMenu, MODES, modeText, setMode);
renderRuntimeState();

/* ---------------- session row actions and dialogs ---------------- */

function currentTitle() {
  return (
    sessionsCache.find((session) => session.id === currentSessionId)?.title ||
    "Untitled session"
  );
}

function hideLayer(layer) {
  layer.hidden = true;
  if (layer === modelModal) {
    modelButton.setAttribute("aria-expanded", "false");
  }
  if (layer === agentModal) {
    agentButton.setAttribute("aria-expanded", "false");
  }
  if (layer === settingsModal) {
    settingsToggle.setAttribute("aria-expanded", "false");
  }
  if (
    layer === skillsModal ||
    layer === mcpModal ||
    layer === toolsModal ||
    layer === providerModal
  ) {
    delete layer.dataset.pending;
  }
  if (layer === providerModal) hideProviderKey();
}

function openModal(layer) {
  if (!layer.hidden) return;
  // A pending question owns the screen until it is answered or dismissed.
  if (pendingQuestion && layer !== questionModal) return;
  const otherLayers = [...document.querySelectorAll(".modal-layer")].filter(
    (open) => open !== layer && !open.hidden,
  );
  if (otherLayers.length === 0) modalReturnFocus = document.activeElement;
  for (const open of otherLayers) {
    if (open === btwModal) {
      cancelActiveBtw();
      btwRequest = null;
    }
    hideLayer(open);
  }
  layer.hidden = false;
  layer.querySelector(".modal")?.focus();
}

function closeModal(layer) {
  if (layer.hidden) return;
  if (layer === btwModal) {
    cancelActiveBtw();
    btwRequest = null;
  }
  hideLayer(layer);
  const stillOpen = [...document.querySelectorAll(".modal-layer")].some(
    (open) => !open.hidden,
  );
  if (stillOpen) return;
  const target = modalReturnFocus;
  modalReturnFocus = null;
  if (target && typeof target.focus === "function") target.focus();
}

function openRenameModal(id, title) {
  renameTargetId = id;
  renameInput.value = title;
  openModal(renameModal);
  renameInput.focus();
  renameInput.select();
}

function openDeleteModal(id, title) {
  deleteTargetId = id;
  deleteDesc.textContent = `“${title}” will be permanently removed.`;
  openModal(deleteModal);
  deleteConfirm.focus();
}

/* ---------------- workspace explorer ---------------- */

function browseDirectory(path) {
  send({ type: "browse_directory", path });
}

function renderDirectory(listing) {
  directoryListing = listing;
  workspacePathInput.value = listing.path;
  workspaceUp.disabled = !listing.parent;
  dirList.replaceChildren();

  for (const entry of listing.directories) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "popover-item";
    const label = document.createElement("span");
    label.className = "popover-item-label";
    label.textContent = entry.name;
    button.append(icon("folder"), label);
    button.addEventListener("click", () => browseDirectory(entry.path));
    dirList.append(button);
  }

  if (listing.directories.length === 0) {
    const empty = document.createElement("div");
    empty.className = "dir-empty";
    empty.textContent = "No subfolders here.";
    dirList.append(empty);
  }
}

function pickWorkspaceNative() {
  if (readOnly) {
    showToast("This tab is a read-only viewer.", "warn");
    return;
  }
  showToast("Opening the system folder picker…", "info", true);
  send({ type: "pick_workspace" });
}

function openWorkspaceModal(path) {
  if (readOnly) {
    showToast("This tab is a read-only viewer.", "warn");
    return;
  }
  openModal(workspaceModal);
  dirList.replaceChildren();
  const loading = document.createElement("div");
  loading.className = "dir-empty";
  loading.textContent = "Loading folders…";
  dirList.append(loading);
  browseDirectory(path || workspacePath || undefined);
  workspacePathInput.focus();
}

function useWorkspace() {
  const path = directoryListing?.path ?? workspacePathInput.value.trim();
  if (!path) return;
  closeModal(workspaceModal);
  showToast(`Switching to ${path}…`);
  send({ type: "switch_workspace", path });
}

/* ---------------- attachments ---------------- */

const ATTACHMENT_MARKER = "\n\n[Attached local files]";
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;

function displayText(text) {
  const index = text.indexOf(ATTACHMENT_MARKER);
  return index >= 0 ? text.slice(0, index) : text;
}

function fileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderAttachments() {
  attachmentsEl.replaceChildren();
  if (attachments.length === 0) {
    attachmentsEl.hidden = true;
    return;
  }
  attachmentsEl.hidden = false;
  for (const item of attachments) {
    const chip = document.createElement("div");
    chip.className = `attachment${item.pending ? " pending" : ""}${
      item.error ? " failed" : ""
    }`;
    chip.append(icon("file"));
    const name = document.createElement("span");
    name.className = "attachment-name";
    name.textContent = item.name;
    name.title = item.name;
    const size = document.createElement("span");
    size.className = "attachment-size";
    size.textContent = item.error ? "too large" : fileSize(item.size);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attachment-remove";
    remove.setAttribute("aria-label", `Remove ${item.name}`);
    remove.append(icon("x"));
    remove.addEventListener("click", () => removeAttachment(item));
    chip.append(name, size, remove);
    attachmentsEl.append(chip);
  }
}

function removeAttachment(item) {
  if (item.reference) {
    const at = inputEl.value.indexOf(item.reference);
    if (at >= 0) {
      inputEl.value =
        inputEl.value.slice(0, at) +
        inputEl.value.slice(at + item.reference.length);
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
  if (item.path) send({ type: "remove_attachment", path: item.path });
  else if (item.pending && item.id) cancelledUploads.add(item.id);
  attachments = attachments.filter((entry) => entry !== item);
  renderAttachments();
  syncSendState();
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(file);
  });
}

async function attachFiles(files, reference) {
  for (const file of files) {
    if (attachments.length >= MAX_ATTACHMENTS) {
      showToast(`At most ${MAX_ATTACHMENTS} attachments per message.`, "warn");
      break;
    }
    const entry = {
      id: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`,
      name: file.name,
      size: file.size,
      mime: file.type || "application/octet-stream",
      pending: true,
      error: file.size > MAX_ATTACHMENT_BYTES,
      reference: files.length === 1 ? reference : undefined,
    };
    attachments.push(entry);
    renderAttachments();
    syncSendState();
    if (entry.error) {
      entry.pending = false;
      renderAttachments();
      syncSendState();
      continue;
    }
    try {
      const data = await fileToBase64(file);
      send({
        type: "attach_file",
        id: entry.id,
        name: entry.name,
        mime: entry.mime,
        data,
      });
    } catch {
      entry.pending = false;
      entry.error = true;
      renderAttachments();
      syncSendState();
    }
  }
}

function applyAttachment(message) {
  if (message.id && cancelledUploads.has(message.id)) {
    // The session may have already cleaned this directory; the late response
    // is only a tombstone, never a reason to reopen or error.
    cancelledUploads.delete(message.id);
    return;
  }
  const entry =
    (message.id
      ? attachments.find((item) => item.id === message.id)
      : undefined) ??
    attachments.find((item) => item.pending && item.name === message.name) ??
    attachments.find((item) => item.pending);
  if (!entry) return;
  entry.pending = false;
  entry.error = false;
  entry.path = message.path;
  entry.size = message.size;
  entry.mime = message.mime;
  renderAttachments();
  syncSendState();
}

function clearAttachments() {
  for (const item of attachments) {
    if (item.pending && item.id) cancelledUploads.add(item.id);
  }
  attachments = [];
  renderAttachments();
  syncSendState();
}

/* ---------------- skills and MCP overlays ---------------- */

function overlayEmpty(text) {
  const empty = document.createElement("div");
  empty.className = "overlay-empty";
  empty.textContent = text;
  return empty;
}

function renderSkills(skills) {
  skillsList.replaceChildren();
  if (!Array.isArray(skills) || skills.length === 0) {
    skillsList.append(overlayEmpty("No skills discovered in this workspace."));
  } else {
    for (const skill of skills) {
      const item = document.createElement("button");
      item.className = "overlay-item";
      item.type = "button";
      const main = document.createElement("div");
      main.className = "overlay-item-main";
      const title = document.createElement("div");
      title.className = "overlay-item-title";
      title.textContent = skill.name;
      const description = document.createElement("div");
      description.className = "overlay-item-sub";
      description.textContent = skill.description || "No description";
      main.append(title, description);
      const meta = document.createElement("span");
      meta.className = "overlay-item-meta";
      meta.textContent = skill.scope ?? "";
      item.append(main, meta);
      item.addEventListener("click", () => {
        closeModal(skillsModal);
        insertIntoComposer(`/${skill.name} `);
      });
      skillsList.append(item);
    }
  }
  const pending = skillsModal.dataset.pending === "1";
  delete skillsModal.dataset.pending;
  if (pending) openModal(skillsModal);
}

function openSkillsModal() {
  closePopovers();
  skillsModal.dataset.pending = "1";
  skillsList.replaceChildren(overlayEmpty("Loading skills…"));
  openModal(skillsModal);
  send({ type: "list_skills" });
}

function mcpStateLabel(state) {
  switch (state) {
    case "ready":
      return "connected";
    case "needs_auth":
      return "needs auth";
    case "idle":
    case "disabled":
      return "disconnected";
    default:
      return state;
  }
}

function mcpAction(server) {
  const connected = server.state === "ready" || server.state === "connecting";
  const busy = server.state === "connecting";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "mcp-toggle";
  button.dataset.action = connected ? "disconnect" : "connect";
  button.dataset.busy = busy ? "1" : "0";
  button.disabled = busy || readOnly || turnActive;
  button.textContent = busy
    ? "Connecting…"
    : connected
      ? "Disconnect"
      : "Connect";
  button.addEventListener("click", () => {
    if (button.disabled || readOnly || turnActive) return;
    const next = !connected;
    button.dataset.busy = "1";
    button.disabled = true;
    button.textContent = next ? "Connecting…" : "Disconnecting…";
    send({ type: "set_mcp_enabled", name: server.name, enabled: next });
  });
  return button;
}

function syncMcpControls() {
  for (const button of mcpList.querySelectorAll(".mcp-toggle")) {
    button.disabled = readOnly || turnActive || button.dataset.busy === "1";
  }
}

function renderMcp(servers) {
  mcpList.replaceChildren();
  if (!Array.isArray(servers) || servers.length === 0) {
    mcpList.append(overlayEmpty("No MCP servers configured."));
  } else {
    for (const server of servers) {
      const item = document.createElement("div");
      item.className = "overlay-item mcp-row";
      const state = document.createElement("span");
      state.className = `mcp-state ${server.state}`;
      const main = document.createElement("div");
      main.className = "overlay-item-main";
      const title = document.createElement("div");
      title.className = "overlay-item-title";
      title.textContent = server.name;
      const description = document.createElement("div");
      description.className = "overlay-item-sub";
      const tools = Array.isArray(server.tools) ? server.tools : [];
      description.textContent = server.lastError
        ? server.lastError
        : tools.length
          ? tools.join(", ")
          : "No tools exposed";
      main.append(title, description);
      const meta = document.createElement("span");
      meta.className = "overlay-item-meta";
      meta.textContent = `${mcpStateLabel(server.state)}${
        server.transport ? ` · ${server.transport}` : ""
      }${server.protocolVersion ? ` · ${server.protocolVersion}` : ""} · ${
        server.toolCount
      } tool${server.toolCount === 1 ? "" : "s"}`;
      item.append(state, main, meta, mcpAction(server));
      mcpList.append(item);
    }
  }
  mcpRefresh.disabled = false;
  mcpRefresh.textContent = "Refresh";
  const pending = mcpModal.dataset.pending === "1";
  delete mcpModal.dataset.pending;
  if (pending) openModal(mcpModal);
}

function refreshMcp() {
  if (mcpRefresh.disabled) return;
  mcpRefresh.disabled = true;
  mcpRefresh.textContent = "Refreshing…";
  send({ type: "list_mcp" });
}

function openMcpModal() {
  closePopovers();
  mcpModal.dataset.pending = "1";
  mcpList.replaceChildren(overlayEmpty("Loading MCP servers…"));
  mcpRefresh.disabled = false;
  openModal(mcpModal);
  refreshMcp();
}

function toolOriginLabel(origin) {
  if (origin?.kind === "extension") return `Extension ${origin.id}`;
  if (origin?.kind === "mcp") return `MCP ${origin.server}`;
  return "Built-in";
}

function syncToolsControls() {
  for (const input of toolsList.querySelectorAll(".tool-check")) {
    input.disabled = readOnly || turnActive || input.dataset.locked === "1";
  }
}

let lastToolsSnapshot = null;

function renderTools(entries, disabledCount, noTools) {
  toolsList.replaceChildren();
  const list = Array.isArray(entries) ? entries : [];
  lastToolsSnapshot = {
    entries: list,
    disabledCount: Number(disabledCount) || 0,
    noTools: noTools === true,
  };
  if (noTools) {
    toolsList.append(overlayEmpty("tools are disabled (--no-tools)"));
  } else if (list.length === 0) {
    toolsList.append(overlayEmpty("No tools available."));
  } else {
    let currentGroup = "";
    for (const entry of list) {
      const group = toolOriginLabel(entry.origin);
      if (group !== currentGroup) {
        currentGroup = group;
        const heading = document.createElement("div");
        heading.className = "tool-group";
        heading.textContent = group;
        toolsList.append(heading);
      }
      const item = document.createElement("label");
      item.className = "overlay-item tool-row";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "tool-check";
      checkbox.checked = entry.state === "on";
      checkbox.dataset.locked = entry.state === "locked" ? "1" : "0";
      checkbox.disabled = readOnly || turnActive || entry.state === "locked";
      checkbox.addEventListener("change", () => {
        if (readOnly || turnActive || entry.state === "locked") return;
        checkbox.disabled = true;
        send({
          type: "set_tool_enabled",
          name: entry.name,
          enabled: checkbox.checked,
        });
      });
      const main = document.createElement("div");
      main.className = "overlay-item-main";
      const title = document.createElement("div");
      title.className = "overlay-item-title";
      title.textContent = entry.name;
      const description = document.createElement("div");
      description.className = "overlay-item-sub";
      const parts = [toolOriginLabel(entry.origin)];
      if (entry.exposure && entry.exposure !== "direct") {
        parts.push(`[${entry.exposure}]`);
      }
      const firstLine = String(entry.description ?? "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (firstLine) parts.push(firstLine);
      if (entry.state === "locked") {
        parts.push(`locked: ${entry.reason ?? "unavailable"}`);
      }
      description.textContent = parts.join(" · ");
      main.append(title, description);
      const meta = document.createElement("span");
      meta.className = "overlay-item-meta";
      meta.textContent =
        entry.state === "on" ? "on" : entry.state === "off" ? "off" : "locked";
      item.append(checkbox, main, meta);
      toolsList.append(item);
    }
  }
  toolsCount.textContent = `${Number(disabledCount) || 0} disabled`;
  toolsRefresh.disabled = false;
  toolsRefresh.textContent = "Refresh";
  const pending = toolsModal.dataset.pending === "1";
  delete toolsModal.dataset.pending;
  if (pending) openModal(toolsModal);
}

function refreshTools() {
  if (toolsRefresh.disabled) return;
  toolsRefresh.disabled = true;
  toolsRefresh.textContent = "Refreshing…";
  send({ type: "list_tools" });
}

function openToolsModal() {
  closePopovers();
  toolsModal.dataset.pending = "1";
  toolsList.replaceChildren(overlayEmpty("Loading tools…"));
  toolsRefresh.disabled = false;
  openModal(toolsModal);
  refreshTools();
}

/* ---------------- providers ---------------- */

function providerStatus(provider) {
  if (!provider.requiresKey)
    return provider.local ? "local · no key" : "no key";
  if (provider.hasKey) return "key saved";
  return provider.keyEnv ? `needs key (${provider.keyEnv})` : "needs key";
}

function renderProviders() {
  providerList.replaceChildren();
  if (!Array.isArray(providersCache) || providersCache.length === 0) {
    providerList.append(overlayEmpty("Loading providers…"));
  } else {
    for (const provider of providersCache) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "overlay-item";
      button.disabled = providerBusy || readOnly || turnActive;
      const main = document.createElement("div");
      main.className = "overlay-item-main";
      const title = document.createElement("div");
      title.className = "overlay-item-title";
      if (provider.configured) {
        title.append(icon("check", "icon provider-check"));
      }
      title.append(provider.label);
      const sub = document.createElement("div");
      sub.className = "overlay-item-sub";
      sub.textContent = `${provider.description} · ${providerStatus(provider)}`;
      main.append(title, sub);
      const meta = document.createElement("span");
      meta.className = "overlay-item-meta";
      meta.textContent = provider.id;
      button.append(main, meta);
      button.addEventListener("click", () => selectProvider(provider));
      providerList.append(button);
    }
  }
  providerRefresh.disabled = providerBusy;
  providerRefresh.textContent = providerBusy ? "Connecting…" : "Refresh";
  const pending = providerModal.dataset.pending === "1";
  delete providerModal.dataset.pending;
  if (pending) openModal(providerModal);
}

function refreshProviders() {
  if (providerBusy) return;
  send({ type: "list_providers" });
}

function openProviderModal() {
  if (readOnly) {
    showToast("This tab is a read-only viewer.", "warn");
    return;
  }
  closePopovers();
  providerModal.dataset.pending = "1";
  providerList.replaceChildren(overlayEmpty("Loading providers…"));
  providerRefresh.disabled = false;
  openModal(providerModal);
  refreshProviders();
}

function hideProviderKey() {
  providerTarget = null;
  providerKeyForm.hidden = true;
  providerKeyInput.value = "";
  providerKeyError.hidden = true;
  providerKeyError.textContent = "";
}

function showProviderKey(provider) {
  providerTarget = provider;
  providerKeyForm.hidden = false;
  providerKeyTitle.textContent = `${provider.label} API key`;
  if (provider.keyUrl) {
    providerKeyLink.hidden = false;
    providerKeyLink.href = provider.keyUrl;
    providerKeyLink.textContent = "create one";
  } else {
    providerKeyLink.hidden = true;
    providerKeyLink.removeAttribute("href");
  }
  providerKeyHint.textContent = provider.hasKey
    ? "A key is already saved. Leave it empty and press Connect to keep it."
    : provider.keyEnv
      ? `Saved for this server. The ${provider.keyEnv} environment variable also works.`
      : "Saved for this server.";
  providerKeyError.hidden = true;
  providerKeyError.textContent = "";
  providerKeyInput.value = "";
  providerKeyInput.focus();
}

function selectProvider(provider) {
  if (providerBusy || readOnly) return;
  if (turnActive) {
    showToast("Wait for the running turn to finish.", "warn");
    return;
  }
  if (provider.requiresKey) {
    showProviderKey(provider);
    return;
  }
  connectProvider(provider, undefined);
}

function connectProvider(provider, apiKey) {
  providerBusy = true;
  providerKeySave.disabled = true;
  providerKeySave.textContent = "Connecting…";
  renderProviders();
  send({
    type: "connect_provider",
    id: provider.id,
    ...(apiKey ? { apiKey } : {}),
  });
}

function submitProviderKey(event) {
  event.preventDefault();
  if (!providerTarget || providerBusy) return;
  const key = providerKeyInput.value.trim();
  if (!key && !providerTarget.hasKey) {
    providerKeyError.hidden = false;
    providerKeyError.textContent = "Enter an API key.";
    return;
  }
  connectProvider(providerTarget, key || undefined);
}

/* ---------------- slash commands and palette ---------------- */

const COMMANDS = [
  {
    name: "new",
    aliases: ["clear", "n"],
    description: "Start a new chat",
    run() {
      sessionSearchEl.value = "";
      send({ type: "new_session" });
      closeMobileSidebar();
    },
  },
  {
    name: "help",
    description: "Show available commands",
    run() {
      openPalette();
    },
  },
  {
    name: "subagents",
    description: "Show running subagents and stop selected workers",
    run() {
      openSubagentsTab();
    },
  },
  {
    name: "stop",
    aliases: ["cancel"],
    description: "Stop the running turn",
    run() {
      if (!stopAgent()) showToast("Nothing is running.", "warn");
    },
  },
  {
    name: "steer",
    description: "Send a message to the running turn",
    run(args) {
      const text = String(args ?? "").trim();
      if (!text) {
        showToast("Usage: /steer <message>", "warn");
        return;
      }
      clearAttachments();
      send({ type: "input", text, steer: true });
    },
  },
  {
    name: "btw",
    description: "Ask a side question (not added to history)",
    run(args) {
      openBtwModal(args);
    },
  },
  {
    name: "model",
    aliases: ["m"],
    description: "Switch provider or model",
    run(args) {
      if (!args) {
        openModelModal();
        return;
      }
      const target =
        modelsCache.find(
          (item) =>
            `${item.provider}/${item.model}` === args || item.model === args,
        ) ?? modelsCache.find((item) => item.provider === args);
      if (target) switchToModel(target);
      else showToast(`No model matches “${args}”`, "error");
    },
  },
  {
    name: "cwd",
    aliases: ["workspace", "w"],
    description: "Change working directory",
    run(args) {
      if (args) {
        showToast(`Switching to ${args}…`);
        send({ type: "switch_workspace", path: args });
      } else {
        openWorkspaceModal();
      }
    },
  },
  {
    name: "rename",
    aliases: ["r"],
    description: "Rename this chat",
    run(args) {
      if (args)
        send({ type: "rename_session", id: currentSessionId, title: args });
      else openRenameModal(currentSessionId, currentTitle());
    },
  },
  {
    name: "delete",
    aliases: ["d"],
    description: "Delete this chat",
    run() {
      openDeleteModal(currentSessionId, currentTitle());
    },
  },
  {
    name: "search",
    aliases: ["find"],
    description: "Filter chat history",
    run(args) {
      sessionSearchEl.value = args;
      scheduleSessionRender();
      sessionSearchEl.focus();
    },
  },
  {
    name: "export",
    description: "Download this transcript (/export [md|html])",
    run(args) {
      const format = (args || "md").trim().toLowerCase();
      if (format !== "md" && format !== "html") {
        showToast("usage: /export [md|html]", "warn");
        return;
      }
      send({ type: "export_session", format });
    },
  },
  {
    name: "effort",
    description: "Set effort: low, medium, high",
    run(args) {
      if (args) setEffort(args.toLowerCase());
      else openEffortMenu();
    },
  },
  {
    name: "variants",
    aliases: ["variant"],
    description: "Change the model's reasoning variant",
    run(args) {
      if (args) setVariant(args.toLowerCase());
      else openEffortMenu();
    },
  },
  {
    name: "mode",
    description: "Set mode: plan or yolo",
    run(args) {
      if (args) setMode(args.toLowerCase());
      else openModeMenu();
    },
  },
  {
    name: "goal",
    description:
      'Goal: /goal <statement> [--criteria "a;b"] [--check "cmd"] [--draft] | pause | resume | start | verify | complete | clear | new',
    run(args) {
      const rest = String(args ?? "").trim();
      const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
      const first = (match?.[1] ?? "status").toLowerCase();
      const value = (match?.[2] ?? "").trim();
      const singleWord = !value;

      const parseSetArgs = (raw, forcedDraft) => {
        const tokens = [];
        let i = 0;
        while (i < raw.length) {
          while (i < raw.length && /\s/.test(raw[i])) i++;
          if (i >= raw.length) break;
          if (raw[i] === '"' || raw[i] === "'") {
            const q = raw[i++];
            let buf = "";
            while (i < raw.length && raw[i] !== q) {
              if (raw[i] === "\\" && raw[i + 1] === q) {
                buf += q;
                i += 2;
              } else buf += raw[i++];
            }
            if (raw[i] === q) i++;
            tokens.push({ v: buf, q: true });
          } else {
            let buf = "";
            while (i < raw.length && !/\s/.test(raw[i])) buf += raw[i++];
            tokens.push({ v: buf, q: false });
          }
        }
        const stmt = [];
        const criteria = [];
        let constraints;
        let draft = forcedDraft;
        for (let t = 0; t < tokens.length; t++) {
          const tok = tokens[t];
          if (!tok.q && tok.v === "--draft") {
            draft = true;
            continue;
          }
          if (!tok.q && tok.v === "--criteria" && t + 1 < tokens.length) {
            for (const c of tokens[++t].v.split(/\r?\n|;/)) {
              const s = c.trim();
              if (s) criteria.push(s);
            }
            continue;
          }
          if (!tok.q && tok.v === "--check" && t + 1 < tokens.length) {
            const cmd = tokens[++t].v.trim();
            if (cmd) {
              criteria.push({
                text: cmd,
                check: { kind: "command", command: cmd },
              });
            }
            continue;
          }
          if (!tok.q && tok.v === "--constraints" && t + 1 < tokens.length) {
            constraints = tokens[++t].v.trim();
            continue;
          }
          stmt.push(tok.v);
        }
        return {
          statement: stmt.join(" ").trim(),
          criteria,
          constraints,
          draft,
        };
      };

      if (singleWord && (first === "new" || first === "edit")) {
        openGoalComposerWeb();
        return;
      }
      if (singleWord && first === "status") {
        showToast(
          currentGoal
            ? `Goal: ${currentGoal.statement} (${currentGoal.phase ?? currentGoal.status})`
            : "No goal set.",
        );
        return;
      }
      if (singleWord && first === "history") {
        const hist = currentGoal?.history ?? [];
        showToast(
          hist.length
            ? `Completed goals: ${hist.map((h) => h.statement).join("; ")}`
            : "No completed goals in this session.",
        );
        return;
      }
      if (
        singleWord &&
        (first === "pause" ||
          first === "resume" ||
          first === "start" ||
          first === "verify" ||
          first === "clear")
      ) {
        send({ type: "goal", body: { action: first } });
        return;
      }
      if (first === "criteria") {
        const criteria = value
          .split(/\r?\n|;/)
          .map((item) => item.trim())
          .filter(Boolean);
        if (!criteria.length) {
          showToast("Usage: /goal criteria <a; b>", "warn");
          return;
        }
        send({ type: "goal", body: { action: "criteria", criteria } });
        return;
      }
      if (first === "constraints") {
        send({
          type: "goal",
          body: { action: "constraints", constraints: value },
        });
        return;
      }
      if (first === "complete") {
        const force = value === "--force" || value.startsWith("--force ");
        const evidence = force ? value.slice("--force".length).trim() : value;
        send({
          type: "goal",
          body: {
            action: "complete",
            ...(force ? { force: true } : {}),
            ...(evidence ? { evidence } : {}),
          },
        });
        return;
      }
      const rawBody =
        first === "set" || first === "draft" || first === "--" ? value : rest;
      const parsed = parseSetArgs(rawBody, first === "draft");
      if (!parsed.statement) {
        showToast(
          'Usage: /goal <statement> [--criteria "a;b"] [--check "cmd"]',
          "warn",
        );
        return;
      }
      send({
        type: "goal",
        body: {
          action: "set",
          statement: parsed.statement,
          ...(parsed.criteria.length ? { criteria: parsed.criteria } : {}),
          ...(parsed.constraints !== undefined
            ? { constraints: parsed.constraints }
            : {}),
          ...(parsed.draft ? { draft: true } : {}),
        },
      });
    },
  },
  {
    name: "skills",
    description: "Show available skills",
    run() {
      openSkillsModal();
    },
  },
  {
    name: "mcp",
    description: "Show connected MCP servers",
    run() {
      openMcpModal();
    },
  },
  {
    name: "tools",
    description: "Show and toggle tools",
    run() {
      openToolsModal();
    },
  },
  {
    name: "compact",
    description: "Compact older history to free context",
    run(args) {
      const focus = String(args ?? "").trim();
      send({ type: "compact", ...(focus ? { focus } : {}) });
    },
  },
  {
    name: "provider",
    description: "Connect an API provider",
    run() {
      openProviderModal();
    },
  },
];

const READ_ONLY_COMMANDS = [
  "help",
  "search",
  "export",
  "skills",
  "mcp",
  "tools",
  "subagents",
];

function availableCommands() {
  return readOnly
    ? COMMANDS.filter((command) => READ_ONLY_COMMANDS.includes(command.name))
    : COMMANDS;
}

function findCommand(name) {
  return COMMANDS.find(
    (command) =>
      command.name === name || (command.aliases ?? []).includes(name),
  );
}

function parseSlash(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return { name: match[1].toLowerCase(), args: (match[2] ?? "").trim() };
}

function runCommand(command, args = "") {
  if (readOnly && !READ_ONLY_COMMANDS.includes(command.name)) {
    showToast("This tab is a read-only viewer.", "warn");
    return;
  }
  command.run(args);
}

function placeSlashMenu() {
  const rect = composerEl.getBoundingClientRect();
  const gap = 6;
  const roomAbove = rect.top - gap - 8;
  const roomBelow = window.innerHeight - rect.bottom - gap - 8;
  const above = roomAbove >= roomBelow;
  const room = above ? roomAbove : roomBelow;
  slashMenu.style.width = `${rect.width}px`;
  slashMenu.style.left = `${rect.left}px`;
  slashMenu.style.maxHeight = `${Math.min(420, Math.max(80, room))}px`;
  const height = slashMenu.offsetHeight;
  const top = above ? rect.top - height - gap : rect.bottom + gap;
  slashMenu.style.top = `${Math.max(8, top)}px`;
}

function updateSlashMenu() {
  const value = inputEl.value;
  const firstLine = value.split("\n")[0];
  if (
    !firstLine.startsWith("/") ||
    value.includes("\n") ||
    value.trim().split(/\s+/).length > 1
  ) {
    slashMenu.hidden = true;
    return;
  }
  const query = firstLine.slice(1).toLowerCase();
  slashItems = availableCommands()
    .filter(
      (command) =>
        command.name.startsWith(query) ||
        (command.aliases ?? []).some((alias) => alias.startsWith(query)),
    )
    .slice(0, 13);
  if (slashItems.length === 0) {
    slashMenu.hidden = true;
    return;
  }
  slashIndex = Math.min(slashIndex, slashItems.length - 1);
  slashMenu.replaceChildren();
  for (const [index, command] of slashItems.entries()) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `popover-item${index === slashIndex ? " selected" : ""}`;
    const name = document.createElement("span");
    name.className = "palette-name";
    name.textContent = `/${command.name}`;
    const description = document.createElement("span");
    description.className = "palette-desc";
    description.textContent = command.description;
    button.append(name, description);
    button.addEventListener("click", () => {
      const chosen = command;
      inputEl.value = "";
      syncSendState();
      slashMenu.hidden = true;
      runCommand(chosen);
    });
    slashMenu.append(button);
  }
  slashMenu.hidden = false;
  placeSlashMenu();
}

function renderPalette() {
  const query = paletteInput.value.trim().toLowerCase();
  paletteItems = availableCommands().filter(
    (command) =>
      command.name.includes(query) ||
      command.description.toLowerCase().includes(query) ||
      (command.aliases ?? []).some((alias) => alias.includes(query)),
  );
  paletteIndex = 0;
  paletteList.replaceChildren();
  for (const [index, command] of paletteItems.entries()) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `palette-item${index === paletteIndex ? " selected" : ""}`;
    const name = document.createElement("span");
    name.className = "palette-name";
    name.textContent = `/${command.name}`;
    const description = document.createElement("span");
    description.className = "palette-desc";
    description.textContent = command.description;
    button.append(name, description);
    button.addEventListener("click", () => {
      const chosen = command;
      closeModal(paletteModal);
      runCommand(chosen);
    });
    paletteList.append(button);
  }
  if (paletteItems.length === 0) {
    const empty = document.createElement("div");
    empty.className = "popover-empty";
    empty.textContent = "No commands match.";
    paletteList.append(empty);
  }
}

function openPalette() {
  if (!paletteModal.hidden) return;
  modalReturnFocus = document.activeElement;
  paletteInput.value = "";
  renderPalette();
  paletteModal.hidden = false;
  paletteInput.focus();
}

/* ---------------- protocol ---------------- */

function send(message) {
  transport?.send(message);
}

function sendBinary(frame) {
  if (frame instanceof ArrayBuffer || ArrayBuffer.isView(frame)) {
    transport?.sendBinary(frame);
  }
}

function handleEvent(event) {
  switch (event.type) {
    case "subagent_event":
      applySubagentEvent(event.taskId, event.childSessionId, event.event);
      break;
    case "assistant_delta":
    case "assistant_text":
      appendAssistantText(event.text);
      scrollToEnd();
      break;
    case "thinking_delta":
      showThinking(event.text);
      break;
    case "tool_call": {
      // Assistant prose before a tool call is a finished block; later text
      // must appear after the card, not above it.
      endAssistantBlock();
      endThinkingBlock();
      toolCard(event.id, event.name, event.args, "running");
      break;
    }
    case "tool_output": {
      const card = findToolCard(event.toolCallId);
      if (card) appendToolOutput(card, event.text);
      break;
    }
    case "tool_result": {
      const card = findToolCard(event.toolCallId);
      if (card) finishToolCard(card, event);
      break;
    }
    case "goal_state":
      currentGoal = event.goal ?? null;
      renderGoal();
      break;
    case "goal_review_started":
      goalReviewNotice =
        event.tier === "checks"
          ? "Running deterministic goal checks…"
          : "Background CodeMode reviewer agent running — do not interrupt";
      renderGoalReviewNotice();
      break;
    case "goal_review_verdict":
      goalReviewNotice = event.exhausted
        ? `goal review exhausted: goal needs attention — /goal resume to re-verify, /goal verify to re-check, /goal complete to accept, /goal clear to drop`
        : event.verdict === "PROMISE-DONE"
          ? event.deterministic
            ? `goal verified (deterministic): ${event.summary || "all checks passed"}`
            : `goal review: PROMISE-DONE (round ${event.round})${event.summary ? ` — ${event.summary}` : ""}`
          : event.verdict === "NOT-YET"
            ? event.deterministic
              ? `goal checks failed (round ${event.round}) — output returned to agent`
              : `goal review: NOT-YET (round ${event.round}) — findings returned to agent`
            : `goal review: inconclusive (round ${event.round})${event.reason ? ` — ${event.reason}` : ""}`;
      renderGoalReviewNotice();
      break;
    case "context_compaction_started":
      compacting = true;
      renderContextUsage();
      compactionNotice = `compacting with ${event.model} (${event.strategy})`;
      renderCompactionNotice();
      break;
    case "context_compaction_failed":
      compacting = false;
      renderContextUsage();
      compactionNotice = null;
      renderCompactionNotice();
      break;
    case "context_compaction_completed":
      compacting = false;
      renderContextUsage();
      clearCompactionNotice();
      break;
    case "compaction_continuation":
      clearCompactionNotice();
      break;
    case "context_usage":
      contextUsed = event.used;
      contextWindow = event.window;
      if (event.details) contextDetails = event.details;
      renderContextUsage();
      break;
    case "response_truncated":
      showToast(
        `Response truncated: ${event.model} hit its output token limit`,
        "warn",
      );
      break;
    case "model_error":
      showToast(
        `Model call failed (${event.provider}/${event.model}): ${event.message}${event.retry ? " (retrying)" : ""}`,
        "error",
      );
      break;
    case "error":
      showToast(event.message, "error");
      break;
    default:
      break;
  }
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object") return "";
  if (typeof args.command === "string") return `$ ${args.command}`;
  if (Array.isArray(args.questions) && args.questions.length > 0) {
    const first = args.questions[0];
    const text =
      typeof first?.question === "string"
        ? first.question.replace(/\s+/g, " ").trim()
        : "";
    return args.questions.length === 1
      ? text || "question"
      : `${args.questions.length} questions${text ? `: ${text}` : ""}`;
  }
  for (const key of ["path", "file_path", "file", "url", "pattern", "query"]) {
    if (typeof args[key] === "string" && args[key]) return args[key];
  }
  try {
    const json = JSON.stringify(args);
    return json && json !== "{}" ? json : "";
  } catch {
    return "";
  }
}

function setReadOnly(_next, nextWriteToken) {
  // Multi-tab daemon clients are equal peers: never enter read-only mode.
  readOnly = false;
  if (typeof nextWriteToken === "string") writeToken = nextWriteToken;
  roleEl.hidden = true;
  roleEl.classList.remove("role-control");
  roleEl.textContent = "";
  inputEl.disabled = false;
  syncSendState();
  updateSessionControls();
  refreshLastPromptEdit();
  refreshSubagents();
}

function handleMessage(message) {
  switch (message.type) {
    case "hello":
      setReadOnly(false, message.writeToken);
      compacting = Boolean(message.compacting);
      renderContextUsage();
      nativePickerAvailable = message.nativePicker !== false;
      currentProvider = message.provider;
      currentModel = message.model;
      modelsCache = Array.isArray(message.models) ? message.models : [];
      agentsCache = Array.isArray(message.agents) ? message.agents : [];
      activeAgent = typeof message.agent === "string" ? message.agent : null;
      renderAgentLabel();
      workspacePath = message.workspace ?? workspacePath;
      setWorkspace(workspacePath);
      storageSet(WORKSPACE_KEY, workspacePath);
      currentMode = message.mode ?? "yolo";
      currentVariant = message.variant ?? message.effort ?? "default";
      renderRuntimeState();
      const label = `${message.provider} · ${message.model}`;
      metaEl.textContent = label;
      renderModelLabel();
      renderWorkspaceLabel();
      if (!modelModal.hidden) renderModelList();
      hideToast();
      setTurnActive(false);
      applySession(message);
      currentGoal = message.goal ?? null;
      renderGoal();
      clearCompactionNotice();
      contextUsed = message.context?.used;
      contextWindow = message.context?.window;
      contextDetails = message.contextDetails ?? null;
      renderContextUsage();
      send({ type: "list_sessions" });
      break;
    case "control":
      setReadOnly(false, message.writeToken);
      break;
    case "event":
      handleEvent(message.event);
      break;
    case "subagents":
      if (message.sessionId && message.sessionId !== displayedSessionId) break;
      setSubagentViews(message.subagents);
      syncSubagentsToggle();
      break;
    case "subagents_transcript":
      if (message.sessionId && message.sessionId !== displayedSessionId) break;
      setSubagentTranscript(message.transcript);
      syncSubagentsToggle();
      break;
    case "replay":
      renderReplay(message);
      break;
    case "user_input": {
      addUserMessage(message.text, true);
      if (suppressedChat) {
        const lastMsg = transcriptEl.lastElementChild;
        if (lastMsg) ensureSuppressedLiveLine(lastMsg, true);
      }
      break;
    }
    case "turn_start":
      endAssistantBlock();
      endThinkingBlock();
      if (turnSuppressedOwners.length) {
        stopSuppressedLiveLine();
        turnSuppressedOwners = [];
        clusterStartedAt = null;
      }
      lastAssistantActions = null;
      setTurnActive(true);
      clearCompactionNotice();
      clearGoalReviewNotice();
      break;
    case "turn_stopping":
      pendingApproval = null;
      lastApproval = null;
      approvalLayer.hidden = true;
      break;
    case "turn_end":
      endAssistantBlock();
      endThinkingBlock();
      collapseSuppressedCluster();
      finishTurnStats(message);
      if (pendingQuestion) closeQuestion();
      clearQueued();
      renderMermaidBlocks();
      renderInlinePreviews();
      setTurnActive(false);
      clearCompactionNotice();
      clearGoalReviewNotice();
      send({ type: "list_sessions" });
      break;
    case "input_queued":
      queuedMessages.push({
        text: message.text,
        steer: message.steer === true,
      });
      renderQueued();
      break;
    case "input_recalled":
      dropQueued(message.text);
      restoreRecalled(message.text);
      break;
    case "input_recall_failed":
      dropQueued(message.text);
      showToast("Already delivered — cannot edit it.", "warn");
      break;
    case "approval_request":
      lastApproval = message;
      if (!readOnly) openApproval(message);
      break;
    case "approval_resolved":
      if (lastApproval?.id === message.id) lastApproval = null;
      if (pendingApproval?.id === message.id) dismissApprovalModal();
      break;
    case "question_request":
      if (!readOnly) openQuestion(message);
      break;
    case "question_resolved":
      if (pendingQuestion?.id === message.id) closeQuestion();
      break;
    case "goal_state":
      currentGoal = message.goal ?? null;
      renderGoal();
      break;
    case "sessions":
      // Session refreshes arrive at turn_end; keep a slash menu the user is
      // already typing into instead of closing it under them.
      closePopovers(slashMenu.hidden ? null : slashMenu);
      renderSessions(message.sessions);
      if (
        pendingRename &&
        message.sessions.some(
          (session) =>
            session.id === pendingRename.id &&
            session.title === pendingRename.title,
        )
      ) {
        pendingRename = null;
        showToast("Chat renamed.");
      }
      if (
        pendingDelete &&
        !message.sessions.some((session) => session.id === pendingDelete)
      ) {
        if (pinnedSessions.delete(pendingDelete)) persistPinnedSessions();
        pendingDelete = null;
        showToast("Chat deleted.");
      }
      break;
    case "session_changed":
      closePopovers();
      compacting = Boolean(message.compacting);
      renderContextUsage();
      clearSubagentTranscripts();
      clearCompactionNotice();
      exitSubagentThread(false);
      if (typeof message.workspace === "string" && message.workspace) {
        workspacePath = message.workspace;
        storageSet(WORKSPACE_KEY, workspacePath);
        renderWorkspaceLabel();
      }
      setWorkspace(workspacePath);
      setTurnActive(false);
      applySession(message);
      resetContextUsage();
      if (message.contextDetails) {
        contextDetails = message.contextDetails;
        contextUsed = message.contextDetails.used;
        contextWindow = message.contextDetails.window;
        renderContextUsage();
      }
      break;
    case "workspace_pick_cancelled":
      showToast("No folder selected.", "warn");
      break;
    case "workspace_changed": {
      const sameSessionAndWorkspace =
        message.workspace === workspacePath &&
        message.sessionId === currentSessionId;
      workspacePath = message.workspace ?? workspacePath;
      setWorkspace(workspacePath);
      storageSet(WORKSPACE_KEY, workspacePath);
      renderWorkspaceLabel();
      if (!sameSessionAndWorkspace) {
        exitSubagentThread(false);
        setTurnActive(false);
        applySession(message);
        resetContextUsage();
        if (message.contextDetails) {
          contextDetails = message.contextDetails;
          contextUsed = message.contextDetails.used;
          contextWindow = message.contextDetails.window;
          renderContextUsage();
        }
        closeModal(workspaceModal);
        showToast(`Workspace: ${workspacePath}`);
        send({ type: "list_sessions" });
      }
      break;
    }
    case "model_changed":
      currentProvider = message.provider;
      currentModel = message.model;
      modelsCache = Array.isArray(message.models) ? message.models : [];
      metaEl.textContent = `${currentProvider} · ${currentModel}`;
      renderModelLabel();
      renderRuntimeState();
      renderContextUsage();
      if (!modelModal.hidden) renderModelList();
      modelButton.disabled = readOnly;
      providerBusy = false;
      providerKeySave.disabled = false;
      providerKeySave.textContent = "Connect";
      if (!providerModal.hidden) {
        hideProviderKey();
        closeModal(providerModal);
      }
      showToast(`Using ${currentProvider} · ${currentModel}`);
      break;
    case "directory":
      renderDirectory(message.listing);
      break;
    case "compaction_state":
      compacting = Boolean(message.compacting);
      if (compacting) clearCompactionNotice();
      renderContextUsage();
      break;
    case "runtime_state":
      currentMode = message.mode;
      currentVariant = message.variant ?? message.effort ?? "default";
      renderRuntimeState();
      break;
    case "notice":
      compacting = false;
      clearCompactionNotice();
      renderContextUsage();
      showToast(message.message, "info");
      break;
    case "prompt_rewritten": {
      rewriting = false;
      const applied = inputEl.value === message.draft;
      if (applied) {
        inputEl.value = message.text;
        resizeInput();
        inputEl.focus();
        flashRewrite("ok");
      }
      syncSendState();
      break;
    }
    case "prompt_rewrite_failed":
      rewriting = false;
      flashRewrite("failed");
      syncSendState();
      showToast(message.message, "error");
      break;
    case "btw_answer":
      if (!settleBtwRequest(message.id)) break;
      btwAnswerEl.innerHTML = renderChatMarkdown(
        message.answer.trim() || "(no answer)",
      );
      btwAnswerEl.hidden = false;
      btwAnswerEl.closest(".modal")?.focus();
      break;
    case "btw_error":
      if (!settleBtwRequest(message.id)) break;
      btwErrorEl.textContent = message.message;
      btwErrorEl.hidden = false;
      break;
    case "models":
      modelsCache = Array.isArray(message.models) ? message.models : [];
      modelRefresh.disabled = false;
      modelRefresh.textContent = "Refresh";
      renderRuntimeState();
      if (!modelModal.hidden) renderModelList();
      break;
    case "providers":
      providersCache = Array.isArray(message.providers)
        ? message.providers
        : [];
      providerBusy = false;
      providerKeySave.disabled = false;
      providerKeySave.textContent = "Connect";
      renderProviders();
      break;
    case "agents":
      agentsCache = Array.isArray(message.agents) ? message.agents : [];
      activeAgent = typeof message.active === "string" ? message.active : null;
      renderAgentLabel();
      if (!agentModal.hidden) renderAgentList();
      break;
    case "agent_changed":
      agentsCache = Array.isArray(message.agents) ? message.agents : [];
      activeAgent = typeof message.agent === "string" ? message.agent : null;
      renderAgentLabel();
      if (!agentModal.hidden) renderAgentList();
      showToast(`Agent: ${agentLabel(activeAgent)}`);
      break;
    case "attachment":
      applyAttachment(message);
      break;
    case "attachment_removed":
      attachments = attachments.filter((item) => item.path !== message.path);
      renderAttachments();
      break;
    case "export": {
      const mime =
        message.format === "html"
          ? "text/html;charset=utf-8"
          : "text/markdown;charset=utf-8";
      const url = URL.createObjectURL(
        new Blob([message.content ?? ""], { type: mime }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = message.filename || `atom-lite.${message.format || "md"}`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("Transcript exported.");
      break;
    }
    case "skills":
      renderSkills(message.skills);
      break;
    case "mcp":
      renderMcp(message.servers);
      break;
    case "tools":
      renderTools(message.entries, message.disabledCount, message.noTools);
      break;
    case "error":
      modelButton.disabled = readOnly;
      pendingRename = null;
      pendingDelete = null;
      if (!modelModal.hidden) {
        modelRefresh.disabled = false;
        modelRefresh.textContent = "Refresh";
      }
      if (!mcpModal.hidden) {
        mcpRefresh.disabled = false;
        mcpRefresh.textContent = "Refresh";
      }
      if (!toolsModal.hidden) {
        toolsRefresh.disabled = false;
        toolsRefresh.textContent = "Refresh";
        if (lastToolsSnapshot) {
          renderTools(
            lastToolsSnapshot.entries,
            lastToolsSnapshot.disabledCount,
            lastToolsSnapshot.noTools,
          );
        }
      }
      providerBusy = false;
      providerKeySave.disabled = false;
      providerKeySave.textContent = "Connect";
      renderProviders();
      if (!providerKeyForm.hidden) {
        providerKeyError.hidden = false;
        providerKeyError.textContent = message.message;
      }
      if (pendingQuestion) {
        setQuestionBusy(false);
        questionSubmit.textContent =
          pendingQuestion.questions.length === 1
            ? "Submit answer"
            : "Submit answers";
      }
      showToast(message.message, "error");
      break;
    default:
  }
}

function openApproval(message) {
  if (readOnly) return;
  if (approvalLayer.hidden) {
    approvalReturnFocus = document.activeElement;
  }
  pendingApproval = { id: message.id, turnId: message.turnId };
  approvalTool.textContent = message.request.tool
    ? `tool · ${message.request.tool}`
    : "";
  approvalCommand.textContent = message.request.command ?? "";
  approvalCwd.textContent = message.request.cwd ?? "";
  approvalLayer.hidden = false;
  approvalLayer.querySelector(".approval")?.focus();
}

function dismissApprovalModal() {
  pendingApproval = null;
  lastApproval = null;
  approvalLayer.hidden = true;
  const target = approvalReturnFocus ?? inputEl;
  approvalReturnFocus = null;
  if (target && typeof target.focus === "function") target.focus();
}

function closeApproval(decision) {
  if (pendingApproval) {
    send({
      type: "approval",
      id: pendingApproval.id,
      turnId: pendingApproval.turnId,
      decision,
    });
  }
  dismissApprovalModal();
}

approvalLayer.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    closeApproval("deny");
    return;
  }
  if (event.key !== "Tab") return;
  // A modal keeps keyboard focus inside it.
  const buttons = [...approvalLayer.querySelectorAll("[data-decision]")];
  if (buttons.length === 0) return;
  const first = buttons[0];
  const last = buttons[buttons.length - 1];
  const active = document.activeElement;
  if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  } else if (
    event.shiftKey &&
    (active === first || active?.classList.contains("approval"))
  ) {
    event.preventDefault();
    last.focus();
  }
});

for (const button of approvalLayer.querySelectorAll("[data-decision]")) {
  button.addEventListener("click", () =>
    closeApproval(button.dataset.decision),
  );
}

/* ---------------- question form ---------------- */

function questionAnswers() {
  if (!pendingQuestion) return [];
  return pendingQuestion.questions.map((_, index) => {
    const draft = questionDraft[index] ?? { selected: [], custom: "" };
    const answers = [...draft.selected];
    const custom = draft.custom.trim();
    if (custom) answers.push(custom);
    return answers;
  });
}

function setQuestionBusy(busy, label) {
  questionBusy = busy;
  questionSubmit.disabled = busy;
  questionCancel.disabled = busy;
  questionClose.disabled = busy;
  for (const control of questionFields.querySelectorAll("button, input")) {
    control.disabled = busy;
  }
  if (label) questionSubmit.textContent = label;
}

function isQuestionAnswered(index) {
  const draft = questionDraft[index];
  return Boolean(
    draft && (draft.selected.length > 0 || draft.custom.trim() !== ""),
  );
}

function updateQuestionProgress() {
  if (!pendingQuestion) return;
  const total = pendingQuestion.questions.length;
  const answered = pendingQuestion.questions.reduce(
    (sum, _, index) => sum + (isQuestionAnswered(index) ? 1 : 0),
    0,
  );
  questionProgress.textContent = `${answered} of ${total} answered`;
}

function syncQuestionField(field, index) {
  const question = pendingQuestion?.questions[index];
  const draft = questionDraft[index];
  if (!question || !draft) return;
  for (const button of field.querySelectorAll(".question-option")) {
    const pressed = draft.selected.includes(button.dataset.label);
    button.setAttribute("aria-pressed", String(pressed));
    const mark = button.querySelector(".question-mark");
    if (mark) {
      mark.replaceChildren(pressed ? icon("check", "icon") : "");
    }
  }
  const custom = field.querySelector(".question-custom-input");
  if (custom && custom.value !== draft.custom) custom.value = draft.custom;
  const answered = isQuestionAnswered(index);
  field.classList.toggle("is-answered", answered);
  const step = field.querySelector(".question-step");
  if (step) {
    step.replaceChildren();
    if (answered) step.append(icon("check", "icon"));
    else step.textContent = String(index + 1);
  }
  updateQuestionProgress();
}

function renderQuestionFields() {
  questionFields.replaceChildren();
  if (!pendingQuestion) return;
  const count = pendingQuestion.questions.length;
  questionDesc.textContent =
    count === 1
      ? "The agent needs your input to continue. Dismissing stops the turn."
      : `${count} questions from the agent. Dismissing stops the turn.`;

  pendingQuestion.questions.forEach((question, index) => {
    const draft = questionDraft[index];
    const hasOptions = question.options.length > 0;
    const field = document.createElement("section");
    field.className = hasOptions
      ? "question-field question-field--choices"
      : "question-field";
    const textId = `question-text-${index}`;
    field.setAttribute("role", "group");
    field.setAttribute("aria-labelledby", textId);

    const step = document.createElement("span");
    step.className = "question-step";
    step.setAttribute("aria-hidden", "true");
    step.textContent = String(index + 1);

    const head = document.createElement("div");
    head.className = "question-head";
    const text = document.createElement("p");
    text.className = "question-text";
    text.id = textId;
    text.textContent = question.question;
    const context = document.createElement("span");
    context.className = "question-context";
    context.textContent = question.header || `Question ${index + 1}`;
    head.append(text, context);
    field.append(step, head);

    if (hasOptions) {
      const options = document.createElement("div");
      options.className = "question-options";
      for (const option of question.options) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "question-option";
        button.dataset.label = option.label;
        button.dataset.multiple = String(question.multiple === true);
        button.setAttribute(
          "aria-pressed",
          String(draft.selected.includes(option.label)),
        );
        const mark = document.createElement("span");
        mark.className = "question-mark";
        mark.setAttribute("aria-hidden", "true");
        if (draft.selected.includes(option.label)) {
          mark.append(icon("check", "icon"));
        }
        const copy = document.createElement("span");
        copy.className = "question-option-copy";
        const optionLabel = document.createElement("span");
        optionLabel.className = "question-option-label";
        optionLabel.textContent = option.label;
        const description = document.createElement("span");
        description.className = "question-option-desc";
        description.textContent = option.description || "";
        copy.append(optionLabel, description);
        button.append(mark, copy);
        button.addEventListener("click", () => {
          if (questionBusy) return;
          if (question.multiple) {
            draft.selected = draft.selected.includes(option.label)
              ? draft.selected.filter((item) => item !== option.label)
              : [...draft.selected, option.label];
          } else {
            draft.selected = [option.label];
            draft.custom = "";
          }
          syncQuestionField(field, index);
        });
        button.addEventListener("keydown", (event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          const buttons = [...options.querySelectorAll(".question-option")];
          const current = buttons.indexOf(button);
          const delta = event.key === "ArrowDown" ? 1 : -1;
          buttons[(current + delta + buttons.length) % buttons.length].focus();
          event.preventDefault();
        });
        options.append(button);
      }
      field.append(options);
    }

    const custom = document.createElement("label");
    custom.className = "question-custom";
    const customLabel = document.createElement("span");
    customLabel.className = "question-custom-label";
    customLabel.textContent = hasOptions
      ? "Or type your own answer"
      : "Your answer";
    const input = document.createElement("input");
    input.className = "field question-custom-input";
    input.type = "text";
    input.value = draft.custom;
    input.placeholder = hasOptions
      ? "Type your own answer"
      : "Type your answer";
    input.setAttribute(
      "aria-label",
      `${hasOptions ? "Custom answer" : "Answer"} for ${question.header || `question ${index + 1}`}`,
    );
    input.autocomplete = "off";
    input.addEventListener("input", () => {
      draft.custom = input.value;
      if (!question.multiple && input.value.trim()) {
        draft.selected = [];
      }
      syncQuestionField(field, index);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submitQuestion();
      }
    });
    custom.append(customLabel, input);
    field.append(custom);

    questionFields.append(field);
    syncQuestionField(field, index);
  });
  updateQuestionProgress();
}

function openQuestion(message) {
  if (readOnly) return;
  pendingQuestion = {
    id: message.id,
    turnId: message.turnId,
    questions: message.questions,
  };
  questionDraft = message.questions.map(() => ({ selected: [], custom: "" }));
  questionBusy = false;
  questionSubmit.textContent =
    message.questions.length === 1 ? "Submit answer" : "Submit answers";
  renderQuestionFields();
  setQuestionBusy(false);
  openModal(questionModal);
  questionFields.querySelector("button, input")?.focus();
}

function closeQuestion() {
  pendingQuestion = null;
  questionDraft = [];
  questionBusy = false;
  if (!questionModal.hidden) closeModal(questionModal);
}

function submitQuestion() {
  if (!pendingQuestion || questionBusy) return;
  const answers = questionAnswers();
  setQuestionBusy(true, "Submitting…");
  send({
    type: "question_response",
    id: pendingQuestion.id,
    answers,
  });
}

function dismissQuestion() {
  if (!pendingQuestion || questionBusy) return;
  const id = pendingQuestion.id;
  setQuestionBusy(true, "Dismissing…");
  send({ type: "question_dismiss", id });
}

questionSubmit.addEventListener("click", submitQuestion);
questionCancel.addEventListener("click", dismissQuestion);
questionClose.addEventListener("click", dismissQuestion);

/* ---------------- transcript actions ---------------- */

transcriptEl.addEventListener(
  "error",
  (event) => {
    const target = event.target;
    if (!(target instanceof HTMLImageElement)) return;
    if (target.classList.contains("image-error")) return;
    target.classList.add("image-error");
    const fallback = document.createElement("div");
    fallback.className = "image-fallback";
    fallback.append(
      icon("image"),
      document.createTextNode(`Image unavailable: ${target.alt || "image"}`),
    );
    target.after(fallback);
  },
  true,
);

transcriptEl.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const image = target.closest("img.md-image");
  if (!image || image.classList.contains("image-error")) return;
  imagePreview.src = image.src;
  imagePreview.alt = image.alt || "Image";
  imageCaption.textContent = image.alt || "";
  openModal(imageModal);
});

transcriptEl.addEventListener("click", async (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest("[data-diff-copy]")) {
    const card = target.closest(".tool");
    const text = card?.dataset.outputExtra ?? "";
    if (!text) return;
    const ok = await copyText(text);
    if (!ok) return;
    const previous = target.textContent;
    target.textContent = "Copied";
    setTimeout(() => {
      target.textContent = previous;
    }, 1200);
    return;
  }
  const previewToggle = target.closest("[data-preview-toggle]");
  if (previewToggle) {
    const previewBlock = previewToggle.closest(".inline-preview-block");
    if (previewBlock) {
      activatePreviewMode(previewBlock, previewToggle.dataset.previewToggle);
    }
    return;
  }
  const copy = target.closest("[data-code-copy]");
  if (!copy) return;
  const block = copy.closest(
    ".code-block, .mermaid-block, .inline-preview-block",
  );
  const code = block?.querySelector("pre code")?.textContent ?? "";
  if (!code) return;
  const ok = await copyText(code);
  if (!ok) return;
  const previous = copy.textContent;
  copy.textContent = "Copied";
  setTimeout(() => {
    copy.textContent = previous;
  }, 1200);
});

/* ---------------- connection ---------------- */

function connect() {
  transport?.close();
  transport = createDaemonTransport({
    token: TOKEN,
    onMessage(message) {
      handleMessage(message);
      for (const listener of [...socketListeners]) listener(message);
    },
    onConnectionState(state) {
      if (state === "reconnecting" || state === "disconnected") {
        metaEl.textContent = "disconnected — retrying…";
        showToast("Disconnected — retrying…", "warn", true);
      } else if (state === "connected") {
        if (currentProvider || currentModel) {
          metaEl.textContent = `${currentProvider} · ${currentModel}`;
        }
        hideToast();
      }
    },
  });
  transport.connect().catch(() => {
    metaEl.textContent = "disconnected — retrying…";
    showToast("Disconnected — retrying…", "warn", true);
    pendingApproval = null;
    lastApproval = null;
    approvalLayer.hidden = true;
    setTurnActive(false);
    setTimeout(connect, 1000);
  });
}

composerEl.addEventListener("submit", (event) => {
  event.preventDefault();
  if (listening) stopVoiceInput();
  const text = inputEl.value.trim();
  if (!text || readOnly) return;
  if (attachments.some((item) => item.pending)) {
    showToast("Waiting for attachments to finish uploading…", "warn");
    return;
  }
  const slash = parseSlash(text);
  inputEl.value = "";
  inputEl.style.height = "auto";
  slashMenu.hidden = true;
  syncSendState();
  if (slash) {
    const command = findCommand(slash.name);
    if (!command) {
      showToast(`Unknown command /${slash.name} — type /help`, "error");
      return;
    }
    runCommand(command, slash.args);
    return;
  }
  if (activeSubagentThreadId) exitSubagentThread();
  clearAttachments();
  send({ type: "input", text });
});

sessionSearchEl.addEventListener("input", scheduleSessionRender);

attachButton.addEventListener("click", () => {
  if (!readOnly) fileInput.click();
});

rewriteButton.addEventListener("click", () => {
  requestRewrite();
});

sendEl.addEventListener("click", (event) => {
  if (!turnActive || readOnly) return;
  event.preventDefault();
  event.stopPropagation();
  stopAgent();
});

function applySpeechText() {
  if (speechDetached) return;
  const composed = replaceSpeechSegment(
    inputEl.value,
    speechAnchor,
    speechSegmentLength,
    speechSegment(speechFinal, speechInterim),
  );
  inputEl.value = composed.value;
  speechSegmentLength = composed.segmentLength;
  const caret = speechAnchor + composed.segmentLength;
  inputEl.selectionStart = caret;
  inputEl.selectionEnd = caret;
  resizeInput();
  syncSendState();
  if (inputEl.value.trimStart().startsWith("/")) updateSlashMenu();
  else slashMenu.hidden = true;
}

function stopVoiceInput() {
  if (!recognition) return;
  try {
    recognition.stop();
  } catch {
    /* already stopped */
  }
}

function startVoiceInput() {
  if (!SpeechRecognitionCtor || readOnly) return;
  recognition = new SpeechRecognitionCtor();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = navigator.language || "en-US";
  speechAnchor = inputEl.selectionStart ?? inputEl.value.length;
  speechSegmentLength = 0;
  speechDetached = false;
  speechFinal = "";
  speechInterim = "";
  listening = true;
  syncSendState();

  recognition.onresult = (event) => {
    let finalText = "";
    let interimText = "";
    for (let index = event.resultIndex; index < event.results.length; index++) {
      const result = event.results[index];
      const text = result[0]?.transcript ?? "";
      if (result.isFinal) finalText += text;
      else interimText += text;
    }
    if (finalText) speechFinal += `${finalText} `;
    speechInterim = interimText;
    applySpeechText();
  };
  recognition.onerror = (event) => {
    const message =
      event.error === "not-allowed"
        ? "Microphone permission denied."
        : `Voice input failed: ${event.error}`;
    showToast(message, "error");
  };
  recognition.onend = () => {
    listening = false;
    recognition = null;
    speechAnchor = 0;
    speechSegmentLength = 0;
    speechDetached = false;
    speechFinal = "";
    speechInterim = "";
    syncSendState();
  };

  try {
    recognition.start();
  } catch {
    listening = false;
    recognition = null;
    syncSendState();
    showToast("Could not start voice input.", "error");
  }
}

micButton.addEventListener("click", () => {
  if (listening) stopVoiceInput();
  else startVoiceInput();
});

fileInput.addEventListener("change", () => {
  const files = [...(fileInput.files ?? [])];
  fileInput.value = "";
  if (files.length > 0) void attachFiles(files);
});

modelSearch.addEventListener("input", renderModelList);
modelSearch.addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    moveModelSelection(event.key === "ArrowDown" ? 1 : -1);
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    const selected = modelList.querySelectorAll(".overlay-item")[modelIndex];
    selected?.click();
  }
});
modelRefresh.addEventListener("click", refreshModelsLive);
mcpRefresh.addEventListener("click", refreshMcp);
toolsRefresh.addEventListener("click", refreshTools);
providerRefresh.addEventListener("click", refreshProviders);
providerKeyForm.addEventListener("submit", submitProviderKey);
providerKeyCancel.addEventListener("click", hideProviderKey);

newSessionEl.addEventListener("click", () => {
  if (readOnly) return;
  sessionSearchEl.value = "";
  send({ type: "new_session" });
  closeMobileSidebar();
});

function moveSelection(container, selector, index, delta) {
  const buttons = [...container.querySelectorAll(selector)];
  if (buttons.length === 0) return index;
  buttons[index]?.classList.remove("selected");
  const next = (index + delta + buttons.length) % buttons.length;
  buttons[next]?.classList.add("selected");
  buttons[next]?.scrollIntoView({ block: "nearest" });
  return next;
}

const mainEl = document.querySelector(".main");
kernelMarkEl.addEventListener("click", () => {
  setKernelSecret(kernelSecretEl.hidden);
});
mainEl.addEventListener("pointermove", placeKernelElectron);
mainEl.addEventListener("pointerleave", resetKernelElectron);

inputEl.addEventListener("input", () => {
  if (listening) {
    speechDetached = true;
    stopVoiceInput();
  }
  resizeInput();
  syncSendState();
  syncKernelSecretFromInput();
  const caret = inputEl.selectionStart;
  if (caret !== null && /(^|\s)@[^\s@]*$/.test(inputEl.value.slice(0, caret))) {
    void ensureMentionPicker();
  }
  updateSlashMenu();
});

inputEl.addEventListener("keydown", (event) => {
  if (event.altKey && event.code === "KeyX") {
    event.preventDefault();
    if (queuedMessages.length > 0) recallQueued();
    return;
  }
  if (!slashMenu.hidden) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      slashIndex = moveSelection(
        slashMenu,
        ".popover-item",
        slashIndex,
        event.key === "ArrowDown" ? 1 : -1,
      );
      return;
    }
    if (event.key === "Tab") {
      const command = slashItems[slashIndex];
      if (command) {
        event.preventDefault();
        inputEl.value = `/${command.name} `;
        slashMenu.hidden = true;
        syncSendState();
      }
      return;
    }
    if (event.key === "Enter") {
      const command = slashItems[slashIndex];
      if (command) {
        event.preventDefault();
        inputEl.value = "";
        slashMenu.hidden = true;
        syncSendState();
        runCommand(command);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      slashMenu.hidden = true;
      return;
    }
  }
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    composerEl.requestSubmit();
  } else if (event.key === "Tab" && event.shiftKey) {
    event.preventDefault();
    requestRewrite();
  }
});

/* ---------------- control events ---------------- */

modelButton.addEventListener("click", (event) => {
  event.stopPropagation();
  openModelModal();
});

agentButton.addEventListener("click", (event) => {
  event.stopPropagation();
  openAgentModal();
});

settingsToggle.addEventListener("click", (event) => {
  event.stopPropagation();
  if (settingsModal.hidden) openSettingsModal();
  else closeModal(settingsModal);
});

suppressedToggle.addEventListener("click", () => {
  applySuppressedChat(!suppressedChat);
});

workspacePathEl.addEventListener("click", (event) => {
  event.stopPropagation();
  if (nativePickerAvailable) pickWorkspaceNative();
  else openWorkspaceModal();
});

effortButton.addEventListener("click", (event) => {
  event.stopPropagation();
  if (effortMenu.hidden) openEffortMenu();
  else closePopovers();
});

modeButton.addEventListener("click", (event) => {
  event.stopPropagation();
  if (modeMenu.hidden) openModeMenu();
  else closePopovers();
});

contextButton?.addEventListener("click", (event) => {
  event.stopPropagation();
  if (contextPopover?.hidden) openContextPopover();
  else closePopovers();
});

for (const button of modeControl.querySelectorAll("[data-theme-mode]")) {
  button.addEventListener("click", () =>
    applyTheme(button.dataset.themeMode, true, true),
  );
}
bindRadioKeys(modeControl, "[data-theme-mode]", (button) =>
  applyTheme(button.dataset.themeMode, true, true),
);

sessionMenu
  .querySelector('[data-session-action="pin"]')
  ?.addEventListener("click", () => {
    const target = sessionMenuTarget;
    closePopovers();
    if (target) togglePinnedSession(target.id);
  });

sessionMenu
  .querySelector('[data-session-action="rename"]')
  ?.addEventListener("click", () => {
    const target = sessionMenuTarget;
    closePopovers();
    if (target) openRenameModal(target.id, target.title);
  });

sessionMenu
  .querySelector('[data-session-action="delete"]')
  ?.addEventListener("click", () => {
    const target = sessionMenuTarget;
    closePopovers();
    if (target) openDeleteModal(target.id, target.title);
  });

btwForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const question = btwInput.value.trim();
  if (!question) {
    btwInput.focus();
    return;
  }
  btwInput.value = "";
  startBtwRequest(question);
});

btwDismiss.addEventListener("click", () => closeModal(btwModal));

for (const button of document.querySelectorAll("[data-close-modal]")) {
  button.addEventListener("click", () => {
    const layer = document.getElementById(button.dataset.closeModal);
    if (layer) closeModal(layer);
  });
}

for (const layer of document.querySelectorAll(".modal-layer")) {
  layer.addEventListener("click", (event) => {
    if (event.target === layer) closeModal(layer);
  });
}

renameForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const title = renameInput.value.trim();
  if (!title || !renameTargetId) return;
  pendingRename = { id: renameTargetId, title };
  send({ type: "rename_session", id: renameTargetId, title });
  closeModal(renameModal);
});

deleteConfirm.addEventListener("click", () => {
  if (!deleteTargetId) return;
  pendingDelete = deleteTargetId;
  send({ type: "delete_session", id: deleteTargetId });
  closeModal(deleteModal);
});

workspaceGo.addEventListener("click", () =>
  browseDirectory(workspacePathInput.value.trim()),
);
workspacePathInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    browseDirectory(workspacePathInput.value.trim());
  }
});
workspaceUp.addEventListener("click", () => {
  if (directoryListing?.parent) browseDirectory(directoryListing.parent);
});
workspaceUse.addEventListener("click", useWorkspace);

paletteInput.addEventListener("input", renderPalette);
paletteInput.addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    paletteIndex = moveSelection(
      paletteList,
      ".palette-item",
      paletteIndex,
      event.key === "ArrowDown" ? 1 : -1,
    );
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    const command = paletteItems[paletteIndex];
    if (command) {
      closeModal(paletteModal);
      runCommand(command);
    }
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    closeModal(paletteModal);
  }
});

document.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  if (event.target.closest(".popover")) return;
  if (
    event.target.closest(
      "#model-button, #settings-toggle, #workspace-path, #input, .session-menu-btn, #effort-button, #mode-button, #context-button",
    )
  ) {
    return;
  }
  closePopovers();
});

let viewportFrame = null;

/**
 * iOS keeps the layout viewport under the keyboard. While an editable field
 * is focused, follow the visual viewport so the composer and sheets stay
 * reachable; Android resizes the layout viewport itself and needs nothing.
 */
function syncViewportHeight() {
  if (viewportFrame) return;
  viewportFrame = requestAnimationFrame(() => {
    viewportFrame = null;
    const viewport = window.visualViewport;
    if (!viewport) return;
    const active = document.activeElement;
    const editing =
      active instanceof HTMLElement &&
      (active.tagName === "INPUT" || active.tagName === "TEXTAREA");
    const shrunk = viewport.height < window.innerHeight - 80;
    const sameWidth = Math.abs(viewport.width - window.innerWidth) <= 2;
    if (editing && shrunk && sameWidth) {
      document.documentElement.style.setProperty(
        "--app-height",
        `${Math.round(viewport.height)}px`,
      );
    } else {
      document.documentElement.style.removeProperty("--app-height");
    }
  });
}

window.visualViewport?.addEventListener("resize", syncViewportHeight);
document.addEventListener("focusin", syncViewportHeight);
document.addEventListener("focusout", syncViewportHeight);

window.addEventListener("resize", () => {
  closePopovers(slashMenu.hidden ? null : slashMenu);
  if (!slashMenu.hidden) placeSlashMenu();
  if (stickToBottom) scrollToEnd();
});
transcriptEl.addEventListener(
  "scroll",
  () => {
    // Streaming follows the tail by setting scrollTop, and that fires this
    // handler every frame. The slash menu belongs to the composer, so it must
    // survive transcript scrolling instead of flickering shut.
    if (allPopovers().some((popover) => !popover.hidden)) {
      closePopovers(slashMenu.hidden ? null : slashMenu);
    }
    // Content growth never fires this handler, so only an upward move means
    // the reader left the tail; a programmatic pin always moves down.
    const top = transcriptEl.scrollTop;
    const remaining =
      transcriptEl.scrollHeight - top - transcriptEl.clientHeight;
    if (remaining <= 120) stickToBottom = true;
    else if (top < lastScrollTop - 1) stickToBottom = false;
    lastScrollTop = top;
    syncJumpLatest();
  },
  { passive: true },
);
sessionsEl.addEventListener(
  "scroll",
  () => {
    if (allPopovers().some((popover) => !popover.hidden)) {
      closePopovers(slashMenu.hidden ? null : slashMenu);
    }
  },
  { passive: true },
);

document.addEventListener("keydown", (event) => {
  const modifier = event.metaKey || event.ctrlKey;
  if (modifier && event.key.toLowerCase() === "k") {
    event.preventDefault();
    openPalette();
    return;
  }
  if (modifier && event.key.toLowerCase() === "o") {
    event.preventDefault();
    openWorkspaceModal();
    return;
  }
  // Workbench shortcuts live in the lazily loaded workbench module; until it
  // has loaded once, load it here and replay the intent.
  if (
    !workbench &&
    modifier &&
    event.shiftKey &&
    event.key.toLowerCase() === "r"
  ) {
    event.preventDefault();
    void ensureWorkbench().then((wb) => {
      if (wb) ensureWorkbenchOpen();
    });
    return;
  }
  if (
    !workbench &&
    modifier &&
    event.shiftKey &&
    event.key.toLowerCase() === "t"
  ) {
    event.preventDefault();
    void ensureWorkbench().then((wb) => {
      if (!wb) return;
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "T",
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    return;
  }
  if (
    !workbench &&
    modifier &&
    !event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "j"
  ) {
    event.preventDefault();
    void ensureWorkbench().then((wb) => {
      if (wb) openGoalTab();
    });
    return;
  }
  if (
    modifier &&
    !event.shiftKey &&
    !event.altKey &&
    event.code === "Backquote"
  ) {
    event.preventDefault();
    if (!workbench?.focusTerminal()) openTerminalTab();
    return;
  }
  if (modifier && event.altKey && !event.shiftKey) {
    const key = event.key.toLowerCase();
    if (key === "p") {
      event.preventDefault();
      openFileTab();
      return;
    }
    if (key === "t") {
      event.preventDefault();
      openTerminalTab();
      return;
    }
    if (key === "r") {
      event.preventDefault();
      openReviewTab();
      return;
    }
  }
  if (!approvalLayer.hidden) return;

  const key = event.key.toLowerCase();
  const focusComposer =
    (modifier && !event.shiftKey && !event.altKey && key === "l") ||
    (event.altKey && !modifier && !event.shiftKey && key === "l");
  const modalOpen = [...document.querySelectorAll(".modal-layer")].some(
    (layer) => !layer.hidden,
  );
  if (focusComposer && questionModal.hidden && !modalOpen) {
    event.preventDefault();
    inputEl.focus();
    return;
  }

  if (
    isTypeToFocusKey(event) &&
    !readOnly &&
    questionModal.hidden &&
    !modalOpen
  ) {
    event.preventDefault();
    const start = inputEl.selectionStart ?? inputEl.value.length;
    const end = inputEl.selectionEnd ?? start;
    inputEl.focus({ preventScroll: true });
    inputEl.setRangeText(event.key, start, end, "end");
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }

  if (event.key === "Escape" && !questionModal.hidden) {
    event.preventDefault();
    dismissQuestion();
    return;
  }

  const openLayer = [...document.querySelectorAll(".modal-layer")].find(
    (layer) => !layer.hidden,
  );

  if (event.key === "Tab" && openLayer) {
    const focusables = [
      ...openLayer.querySelectorAll(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ].filter((item) => item.offsetParent !== null);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    } else if (
      event.shiftKey &&
      (document.activeElement === first ||
        document.activeElement === openLayer.querySelector(".modal"))
    ) {
      event.preventDefault();
      last.focus();
    }
    return;
  }

  if (
    event.altKey &&
    !modifier &&
    !event.shiftKey &&
    (event.key === "ArrowDown" || event.key === "ArrowUp")
  ) {
    const running = getRunningSubagentViews();
    if (running.length > 0) {
      event.preventDefault();
      const order = [null, ...running.map((view) => view.id)];
      const curIdx = order.indexOf(activeSubagentThreadId);
      const nextIdx =
        (curIdx + (event.key === "ArrowDown" ? 1 : -1) + order.length) %
        order.length;
      const target = order[nextIdx];
      if (target === null) exitSubagentThread();
      else openSubagentThread(target);
      return;
    }
  }

  if (event.key !== "Escape") return;
  if (openLayer) {
    event.preventDefault();
    closeModal(openLayer);
    return;
  }
  if (allPopovers().some((popover) => !popover.hidden)) {
    event.preventDefault();
    closePopovers();
    return;
  }
  if (document.body.classList.contains("sidebar-open")) {
    event.preventDefault();
    closeMobileSidebar();
    return;
  }
  if (activeSubagentThreadId) {
    event.preventDefault();
    exitSubagentThread();
    return;
  }
  // This listener runs before the workbench's, so Escape here must consume the
  // key or an active turn would also be stopped.
  if (workbench && !workbench.element.hidden) {
    event.preventDefault();
    workbench.toggleOpen();
    return;
  }
  if (turnActive && !readOnly) {
    event.preventDefault();
    stopAgent();
  }
});

/* ---------------- workbench ---------------- */

const WORKSPACE_ROUTES = new Set([
  "/tree",
  "/file",
  "/diff",
  "/image",
  "/media",
  "/download",
]);

function requestWithToken(path, init = {}) {
  const qIndex = path.indexOf("?");
  const pathname = qIndex === -1 ? path : path.slice(0, qIndex);
  const query = qIndex === -1 ? "" : path.slice(qIndex + 1);
  const existingParams = new URLSearchParams(query);
  let url = path;
  const append = (key, value) => {
    url += `${url.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value)}`;
  };
  if (!existingParams.has("token")) {
    append("token", TOKEN);
  }
  if (
    workspacePath &&
    WORKSPACE_ROUTES.has(pathname) &&
    !existingParams.has("workspace")
  ) {
    append("workspace", workspacePath);
  }
  const headers = new Headers(init.headers || {});
  if (TOKEN && !headers.has("x-atom-lite-token")) {
    headers.set("x-atom-lite-token", TOKEN);
  }
  if (writeToken && (init.method || "GET").toUpperCase() !== "GET") {
    headers.set("x-atom-lite-write-token", writeToken);
  }
  return fetch(url, {
    ...init,
    headers,
  });
}

async function attachWorkspaceFile(path, reference) {
  try {
    const response = await requestWithToken(
      `/file?path=${encodeURIComponent(path)}`,
    );
    if (!response.ok) {
      showToast(`File not found: ${path}`, "error");
      return;
    }
    const name = path.split("/").pop() || path;
    const file = new File([await response.blob()], name, {
      type: response.headers.get("content-type") || "application/octet-stream",
    });
    await attachFiles([file], reference);
  } catch (error) {
    showToast(`Could not attach ${path}: ${error.message}`, "error");
  }
}

function openFileTab() {
  if (!workbench) {
    void ensureWorkbench().then((wb) => {
      if (wb) openFileTab();
    });
    return;
  }
  ensureWorkbenchOpen();
  if (document.getElementById("wb-pane-files")) workbench.focusTab("files");
  else workbench.openTab({ id: "files", kind: "file", title: "Files" });
  requestAnimationFrame(() => {
    document.querySelector(".wb-pane:not([hidden]) .files-filter")?.focus();
  });
}

function openTerminalTab() {
  if (!workbench) {
    void ensureWorkbench().then((wb) => {
      if (wb) openTerminalTab();
    });
    return;
  }
  ensureWorkbenchOpen();
  const count = [...workbench.element.querySelectorAll(".wb-tab-title")].filter(
    (label) => label.textContent.startsWith("Terminal"),
  ).length;
  workbench.openTab({
    kind: "terminal",
    title: `Terminal ${count + 1}`,
    terminalId:
      crypto.randomUUID?.() ??
      `terminal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  });
}

function openReviewTab() {
  if (!workbench) {
    void ensureWorkbench().then((wb) => {
      if (wb) openReviewTab();
    });
    return;
  }
  ensureWorkbenchOpen();
  workbench.openTab({ id: "review", kind: "review", title: "Review" });
}

function insertIntoComposer(text) {
  const start = inputEl.selectionStart ?? inputEl.value.length;
  const end = inputEl.selectionEnd ?? start;
  inputEl.setRangeText(text, start, end, "end");
  inputEl.dispatchEvent(new Event("input", { bubbles: true }));
  inputEl.focus();
}

function quoteTerminalText(text) {
  if (typeof text !== "string") return;
  const bounded = text.slice(0, TERMINAL_QUOTE_MAX_CHARS);
  if (!bounded) return;
  insertIntoComposer(
    bounded
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n"),
  );
}

const deps = {
  token: TOKEN,
  getWorkspace: () => workspacePath,
  getReadOnly: () => readOnly,
  getMode: () => currentMode,
  request: requestWithToken,
  send,
  sendBinary,
  quoteTerminalText,
  onSocket(listener) {
    socketListeners.add(listener);
    return () => socketListeners.delete(listener);
  },
  attachFile: attachWorkspaceFile,
  attachFiles,
  toast: showToast,
  copyText,
  renderMarkdown,
  renderMermaidBlock,
  storage: { get: storageGet, set: storageSet },
  toggleHost: document.querySelector(".head-right"),
};

deps.toggleButton = document.getElementById("wb-toggle");
deps.toggleButton?.addEventListener("click", () => {
  void ensureWorkbench().then((wb) => wb?.toggleOpen());
});
// A dock left open in a previous visit loads now, mirroring the old eager
// boot; a closed dock stays unloaded until first use.
if (
  storageGet(
    `atom-lite.workbench.${encodeURIComponent(workspacePath)}.open`,
  ) === "true"
) {
  void ensureWorkbench();
}

renderAgentLabel();
syncSendState();
connect();
