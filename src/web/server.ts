import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  extname,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { WebSocketServer, type WebSocket } from "ws";
import {
  openTerminalProcess,
  type TerminalProcess,
} from "./terminal-process.js";
import { TerminalReplayBuffer } from "./terminal-replay.js";
import type { AgentRuntime } from "../agent/loop.js";
import type { AgentEvent } from "../agent/types.js";
import type { SubagentView } from "../runtime/subagent-view.js";
import type { SubagentTranscript } from "../runtime/subagent-transcript.js";
import { FrameCoalescer } from "../runtime/frame-coalescer.js";
import { STREAM_DELTA_EVENT_TYPES } from "../runtime/subagent-transcript.js";
import type { BackgroundTask } from "../runtime/background-tasks.js";
import {
  InMemorySession,
  type JsonlSessionStore,
  type Session,
} from "../sessions/store.js";
import type { SessionEvent } from "../sessions/events.js";
import { contentPartsText } from "../sessions/events.js";
import { renderTranscript } from "../sessions/export.js";
import { sessionTitleFromEvents } from "../sessions/search.js";
import {
  appendAttachmentSuffix,
  attachmentDirectory,
  ATTACHMENT_SUFFIX,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "../sessions/attachments.js";
import {
  providerSwitchNotice,
  sessionSelectionFromEvents,
  type SessionSelection,
} from "../sessions/history.js";
import { DEFAULT_VARIANT_ID } from "../providers/model-catalog.js";
import {
  checkApproval,
  type ApprovalContext,
  type ApprovalDecision,
  type ApprovalRequest,
} from "../runtime/approvals.js";
import {
  permissionInvocation,
  resolveToolPermission,
} from "../agents/permissions.js";
import type { QuestionContext, QuestionOutcome } from "../runtime/questions.js";
import type { GoalState } from "../runtime/goal.js";
import { UndoManager } from "../runtime/undo.js";
import { buildBtwPrompt } from "../agent/btw.js";
import { isAndroid, pickNativeDirectory } from "./native-picker.js";
import {
  clampVariant,
  legacyEffortVariant,
  parseClientMessage,
  type ClientMessage,
  type DirectoryListing,
  type ServerMessage,
  type SessionListing,
  type WebAgent,
  type WebMcpServer,
  type WebModel,
  type WebProvider,
  type WebSkill,
  type WebToolSnapshot,
  type WorkspaceDiff,
  type WorkspaceDiffEntry,
  type WorkspaceDiffHunk,
  type WorkspaceFileWriteResult,
  type WorkspaceTreeEntry,
  type WorkspaceTreeListing,
} from "./protocol.js";

export interface WebModelSwitchSuccess {
  provider: string;
  model: string;
  models?: WebModel[];
  variant?: string;
}

export type WebModelSwitchResult = WebModelSwitchSuccess | { error: string };

export type WebAgentSwitchResult =
  { agent: string; agents: WebAgent[] } | { error: string };

export interface WebServerOptions {
  runtime: AgentRuntime;
  /** Session the server starts on. */
  session: Session;
  approvals: ApprovalContext;
  /** Question bridge shared with the runtime; the server installs a handler. */
  questions?: QuestionContext;
  providerName: string;
  model: string;
  /** Durable store backing list / resume / new. */
  store?: JsonlSessionStore;
  /** Workspace that scopes session listings; defaults to the session's. */
  workspace?: string;
  /** Web colour mode; the CLI maps the resolved UI theme into this. */
  theme?: "light" | "dark";
  /** Web colour theme family id; defaults to the Atom palette. */
  themeName?: string;
  /** Provider/model pairs offered by the web picker. */
  models?: WebModel[];
  /** Switch the live runtime model; persistence belongs to the caller. */
  switchModel?: (
    provider: string,
    model: string,
  ) => WebModelSwitchResult | Promise<WebModelSwitchResult>;
  /** Active primary agent persona at startup. */
  agent?: string | null;
  /** Primary personas offered by the web agent overlay, scoped to a workspace. */
  agents?: (workspace: string) => WebAgent[];
  /** Switch the live runtime persona; refused while a turn is running. */
  switchAgent?: (
    name: string,
    workspace: string,
  ) => WebAgentSwitchResult | Promise<WebAgentSwitchResult>;
  /** Initial agent mode shown and switchable from the composer. */
  mode?: "plan" | "yolo";
  /** Initial selected variant, when the caller has a persisted choice. */
  variant?: string;
  /** Initial thinking effort shown, used as a variant fallback. */
  effort?: string;
  /** Apply a new plan/yolo mode to the live runtime. */
  setMode?: (mode: "plan" | "yolo") => void;
  /** Apply a new variant to the live runtime. */
  setVariant?: (variant: string) => void;
  /** Apply a new thinking effort to the live runtime. */
  setEffort?: (effort: string) => void;
  /** Per-model default variant for a freshly started Session. */
  defaultVariant?: (provider: string, model: string) => string | undefined;
  /** Fetch a live model list from every configured provider. */
  refreshModels?: () => Promise<WebModel[]>;
  /** Provider presets offered by the web provider overlay. */
  providers?: () => WebProvider[];
  /** Save a key and activate a provider preset; persistence belongs to the caller. */
  connectProvider?: (
    id: string,
    apiKey: string | undefined,
  ) => WebModelSwitchResult | Promise<WebModelSwitchResult>;
  /** Rewrite a composer draft through the hidden prompt-engineer model. */
  rewritePrompt?: (draft: string) => Promise<string>;
  /** Skills available to the runtime, for the /skills overlay. */
  skills?: (workspace: string) => WebSkill[];
  /** Live MCP server status, for the /mcp overlay. */
  mcpStatus?: () => WebMcpServer[];
  /** Connect or disconnect one configured MCP server for this process. */
  setMcpEnabled?: (
    name: string,
    enabled: boolean,
  ) => WebMcpServer[] | Promise<WebMcpServer[]>;
  /** Live tool inventory for the /tools overlay. */
  toolsStatus?: () => WebToolSnapshot;
  /** Enable or disable one tool for this process; returns the updated snapshot. */
  setToolEnabled?: (
    name: string,
    enabled: boolean,
  ) => WebToolSnapshot | Promise<WebToolSnapshot>;
  /** Open the OS folder picker. Null means the user cancelled. */
  pickDirectory?: () => Promise<string | null>;
  /**
   * How long a pending approval waits for its client to come back before it
   * fails safe as a denial. Zero denies immediately.
   */
  approvalGraceMs?: number;
  /** Maximum concurrent browser connections. */
  maxClients?: number;
  /** Maximum size of one client WebSocket frame. */
  maxMessageBytes?: number;
  /** Approximate cap on the active-turn replay buffer. */
  maxReplayBytes?: number;
  /** 0 (default) asks the OS for a free port. */
  port?: number;
  /** Open the default browser once the server is listening. */
  openBrowser?: boolean;
  /** Interface to bind; defaults to loopback. Share mode uses 0.0.0.0. */
  bindHost?: string;
  /** Extra hostname accepted in Host and Origin checks, for share mode. */
  allowedHost?: string;
  /** Open the shell behind a browser terminal; replaceable to control timing. */
  openTerminal?: typeof openTerminalProcess;
  /** Shared subagent roster and per-agent stop control. */
  subagents?: {
    list(): SubagentView[];
    cancel(id: string): BackgroundTask | undefined;
    cancelSubagents(): BackgroundTask[];
    subscribe(listener: (views: SubagentView[]) => void): () => void;
    setSession?(sessionId: string): void;
  };
  transcripts?: {
    get(taskId: string, childSessionId?: string): SubagentTranscript;
    subscribeEvents?(
      listener: (
        taskId: string,
        childSessionId: string | undefined,
        event: AgentEvent,
      ) => void,
    ): () => void;
  };
}

export interface WebServerHandle {
  /** Browser URL, including the run token. */
  url: string;
  /** WebSocket URL, including the run token. */
  wsUrl: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".weba": "audio/webm",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const IMAGE_EXTENSIONS = new Set(
  Object.keys(MIME).filter(
    (ext) => ext.startsWith(".") && MIME[ext].startsWith("image/"),
  ),
);

const FILE_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".jsonc",
  ".json5",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".csv",
  ".tsv",
  ".log",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".css",
  ".scss",
  ".less",
  ".html",
  ".htm",
  ".xml",
  ".svg",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".cs",
  ".php",
  ".swift",
  ".kt",
  ".kts",
  ".scala",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".bat",
  ".cmd",
  ".sql",
  ".lua",
  ".vue",
  ".svelte",
  ".astro",
  ".graphql",
  ".proto",
  ".tf",
  ".diff",
  ".patch",
  ".properties",
  ".lock",
  ".env",
  ".editorconfig",
  ".pdf",
  ...IMAGE_EXTENSIONS,
]);

const TOKEN_PLACEHOLDER = "__ATOM_LITE_TOKEN__";
const THEME_PLACEHOLDER = "__ATOM_LITE_THEME__";
const THEME_NAME_PLACEHOLDER = "__ATOM_LITE_THEME_NAME__";
const COOKIE_NAME = "atom_lite_token";
// Static client assets are immutable per server run but revalidated every
// load: a strong content ETag turns a reload into 304s, and gzip (memoized
// per file) cuts the first-load transfer by roughly two thirds. The index
// page stays no-store because it embeds the per-run token and theme.
const STATIC_CACHE_CONTROL = "private, max-age=0, must-revalidate";
const COMPRESSIBLE_EXTENSIONS = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".svg",
  ".json",
  ".txt",
]);
const STATIC_GZIP_MIN_BYTES = 1024;
interface StaticAssetEntry {
  mtimeMs: number;
  size: number;
  body: Buffer;
  etag: string;
  gzip: Buffer | null;
}
const staticAssetCache = new Map<string, StaticAssetEntry>();

function acceptsGzip(req: IncomingMessage): boolean {
  return /\bgzip\b/.test(req.headers["accept-encoding"] ?? "");
}

async function staticAsset(
  clientDir: string,
  name: string,
): Promise<StaticAssetEntry> {
  const path = join(clientDir, name);
  const stat = statSync(path);
  const cached = staticAssetCache.get(path);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached;
  }
  const body = await readFile(path);
  const entry: StaticAssetEntry = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    body,
    etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`,
    gzip:
      COMPRESSIBLE_EXTENSIONS.has(extname(name)) &&
      body.length >= STATIC_GZIP_MIN_BYTES
        ? gzipSync(body)
        : null,
  };
  staticAssetCache.set(path, entry);
  return entry;
}

function ifNoneMatchMatches(header: string, etag: string): boolean {
  return header
    .split(",")
    .map((part) => part.trim().replace(/^W\//, ""))
    .some((part) => part === "*" || part === etag);
}
const WORKSPACE_PATH_MAX_LENGTH = 4096;
const WORKSPACE_FILE_MAX_BYTES = 20 * 1024 * 1024;
const WORKSPACE_MEDIA_MAX_BYTES = 256 * 1024 * 1024;
const ENGINE_ASSET_MAX_BYTES = 64 * 1024 * 1024;
const WORKSPACE_TREE_MAX_ENTRIES = 500;
const WORKSPACE_TREE_MAX_NODES = 5_000;
const WORKSPACE_DIFF_MAX_FILES = 200;
const WORKSPACE_DIFF_MAX_LINES = 20_000;
const WORKSPACE_WRITE_BODY_MAX_BYTES = WORKSPACE_FILE_MAX_BYTES + 65_536;
const TERMINAL_MAX_SESSIONS = 4;
const TERMINAL_REPLAY_MAX_CHARS = 64_000;
const TERMINAL_INPUT_MAX_BYTES = 64 * 1024;
const TERMINAL_INPUT_FRAME_INPUT = 1;
const TERMINAL_INVOCATION = "web terminal";
const naturalCompare = new Intl.Collator("en", {
  numeric: true,
  sensitivity: "base",
}).compare;

/** Map a resolved UI theme mode onto the web surface. */
export function webThemeFor(mode: "dark" | "light" | "ansi"): "light" | "dark" {
  return mode === "light" || mode === "ansi" ? "light" : "dark";
}

const WEB_THEME_FAMILY_BY_TERMINAL_THEME: Record<string, string> = {
  dark: "atom",
  light: "atom",
  ansi: "atom",
  ayu: "ayu",
  "ayu-dark": "ayu",
  "ayu-light": "ayu",
  catppuccin: "catppuccin",
  "catppuccin-latte": "catppuccin",
  "catppuccin-mocha": "catppuccin",
  dracula: "dracula",
  everforest: "everforest",
  "everforest-dark": "everforest",
  flexoki: "flexoki",
  "flexoki-dark": "flexoki",
  "flexoki-light": "flexoki",
  github: "github",
  "github-dark": "github",
  "github-light": "github",
  gruvbox: "gruvbox",
  "gruvbox-dark": "gruvbox",
  "gruvbox-light": "gruvbox",
  "high-contrast": "high-contrast",
  "high-contrast-dark": "high-contrast",
  "high-contrast-light": "high-contrast",
  kanagawa: "kanagawa",
  material: "material",
  "material-dark": "material",
  "material-light": "material",
  min: "min",
  "min-light": "min",
  monokai: "monokai",
  "night-owl": "night-owl",
  nord: "nord",
  "nord-light": "nord",
  one: "one",
  "one-dark": "one",
  "one-light": "one",
  papercolor: "papercolor",
  "papercolor-light": "papercolor",
  "rose-pine": "rose-pine",
  "rose-pine-dawn": "rose-pine",
  solarized: "solarized",
  "solarized-dark": "solarized",
  "synthwave-84": "synthwave-84",
  "tokyo-night": "tokyo-night",
  vitesse: "vitesse",
  "vitesse-light": "vitesse",
  zenburn: "zenburn",
};

/** Map a resolved terminal theme id onto its web theme family. */
export function webThemeNameFor(terminalTheme: string): string {
  return WEB_THEME_FAMILY_BY_TERMINAL_THEME[terminalTheme] ?? "atom";
}

/** The packaged static client, resolved relative to this module. */
function defaultClientDir(): string {
  return fileURLToPath(new URL("../../web/", import.meta.url));
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key !== name) continue;
    try {
      return decodeURIComponent(rest.join("="));
    } catch {
      // A malformed percent escape is an invalid cookie, not a server error.
      return undefined;
    }
  }
  return undefined;
}

function parseRequestUrl(req: IncomingMessage, host: string): URL | null {
  try {
    return new URL(req.url ?? "/", `http://${req.headers.host ?? host}`);
  } catch {
    return null;
  }
}

function requestToken(req: IncomingMessage, url: URL): string | undefined {
  const fromQuery = url.searchParams.get("token");
  if (fromQuery) return fromQuery;
  const header = req.headers["x-atom-lite-token"];
  if (typeof header === "string" && header) return header;
  return readCookie(req, COOKIE_NAME);
}

function normalizeHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/:\d+$/, "");
}

/**
 * Only requests from the local machine or the one explicitly shared LAN
 * address may drive the agent. A foreign page must not be able to reach the
 * server (localhost CSRF), and a rebound DNS name must not slip past the Host
 * check.
 */
const NULL_ORIGIN_SUBRESOURCES = new Set([
  "/image",
  "/media",
  "/file",
  "/download",
]);

// Sandboxed frames (the HTML preview) have an opaque origin, which browsers
// serialize as "null". Their subresource loads carry the run token in the
// query string, so allow only token-bearing GETs to read-only file routes;
// every cookie-authenticated, mutating, or upgrade request stays refused.
function isNullOriginSubresource(req: IncomingMessage): boolean {
  if (req.method !== "GET") return false;
  try {
    const url = new URL(req.url ?? "", "http://127.0.0.1");
    return (
      NULL_ORIGIN_SUBRESOURCES.has(url.pathname) &&
      Boolean(url.searchParams.get("token"))
    );
  } catch {
    return false;
  }
}

function createHostCheck(allowedHost?: string) {
  const extra = allowedHost ? normalizeHost(allowedHost) : "";
  const isAllowedHost = (hostname: string): boolean =>
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    (extra !== "" && hostname === extra);
  return (req: IncomingMessage): boolean => {
    const hostHeader = req.headers.host ?? "";
    if (!isAllowedHost(normalizeHost(hostHeader))) {
      return false;
    }
    const origin = req.headers.origin;
    if (origin) {
      if (origin === "null" && isNullOriginSubresource(req)) return true;
      let parsedOrigin: URL;
      try {
        parsedOrigin = new URL(origin);
      } catch {
        return false;
      }
      if (!isAllowedHost(normalizeHost(parsedOrigin.hostname))) {
        return false;
      }
      let requestPort = "";
      try {
        requestPort = new URL(`http://${hostHeader}`).port;
      } catch {
        return false;
      }
      if (parsedOrigin.port !== requestPort) {
        return false;
      }
    }
    return true;
  };
}

function normalizedRelativePath(raw: string): string {
  return raw.replace(/^\.\//, "").replace(/\/+$/, "");
}

function resolveInWorkspace(root: string, relativePath: string): string | null {
  if (
    relativePath.length > WORKSPACE_PATH_MAX_LENGTH ||
    relativePath.includes("\0")
  ) {
    return null;
  }
  const absolute = resolve(root, relativePath || ".");
  return absolute === root || absolute.startsWith(root + sep) ? absolute : null;
}

/** Resolve symlinks before containment so a link cannot become a path escape. */
function containedRealPath(root: string, absolute: string): string | null {
  const real = realpathSync(absolute);
  return real === root || real.startsWith(root + sep) ? real : null;
}

class RequestTooLargeError extends Error {}

async function readJsonBody(
  req: IncomingMessage,
  limit: number,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  return new Promise((resolve, reject) => {
    req.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        req.pause();
        reject(new RequestTooLargeError());
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new SyntaxError("invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

/** The read and write endpoints share one allowlist and containment check. */
function workspaceFileTarget(
  workspace: string,
  relativePath: string,
): { real: string; ext: string; size: number } | null {
  const name = basename(relativePath).toLowerCase();
  const ext =
    extname(relativePath).toLowerCase() || (name.startsWith(".") ? name : "");
  if (!FILE_EXTENSIONS.has(ext)) return null;
  try {
    const root = realpathSync(workspace);
    const absolute = resolveInWorkspace(root, relativePath);
    const real = absolute ? containedRealPath(root, absolute) : null;
    const info = real ? statSync(real) : null;
    if (!real || !info || !info.isFile()) return null;
    return { real, ext, size: info.size };
  } catch {
    return null;
  }
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'",
  });
  res.end(text);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'",
  });
  res.end(payload);
}

function fileContentType(ext: string): string {
  if (ext === ".html" || ext === ".htm" || ext === ".svg") {
    return "text/plain; charset=utf-8";
  }
  return MIME[ext] ?? "text/plain; charset=utf-8";
}

const MEDIA_EXTENSIONS = new Set(
  Object.keys(MIME).filter(
    (ext) => MIME[ext].startsWith("video/") || MIME[ext].startsWith("audio/"),
  ),
);
const ENGINE_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".wasm",
  ".ttf",
  ".woff",
  ".woff2",
]);
const ENGINE_ROOTS: Record<string, readonly string[]> = {
  "@betteroffice/docx": ["dist/"],
  "@betteroffice/fonts": ["dist/", "assets/"],
  "@betteroffice/pptx": ["dist/"],
  "@betteroffice/xlsx": ["dist/"],
  "ghostty-web": ["dist/"],
};
const MEDIA_CONTENT_POLICY =
  "default-src 'none'; img-src 'self'; media-src 'self'; sandbox";

interface MediaTarget {
  real: string;
  ext: string;
  size: number;
  mtimeMs: number;
}

type MediaLookup = { target: MediaTarget } | { tooLarge: true } | null;

function workspaceMediaTarget(
  workspace: string,
  relativePath: string,
): MediaLookup {
  const ext = extname(relativePath).toLowerCase();
  if (!MEDIA_EXTENSIONS.has(ext)) return null;
  try {
    const root = realpathSync(workspace);
    const absolute = resolveInWorkspace(root, relativePath);
    const real = absolute ? containedRealPath(root, absolute) : null;
    const info = real ? statSync(real) : null;
    if (!real || !info || !info.isFile()) return null;
    if (info.size > WORKSPACE_MEDIA_MAX_BYTES) return { tooLarge: true };
    return {
      target: { real, ext, size: info.size, mtimeMs: info.mtimeMs },
    };
  } catch {
    return null;
  }
}

function workspaceDownloadTarget(
  workspace: string,
  relativePath: string,
): { real: string; size: number } | null {
  try {
    const root = realpathSync(workspace);
    const absolute = resolveInWorkspace(root, relativePath);
    const real = absolute ? containedRealPath(root, absolute) : null;
    const info = real ? statSync(real) : null;
    return real && info?.isFile() ? { real, size: info.size } : null;
  } catch {
    return null;
  }
}

interface EngineAssetTarget {
  real: string;
  ext: string;
}

function engineAssetTarget(pathname: string): EngineAssetTarget | null {
  const raw = pathname.startsWith("/engine/")
    ? pathname.slice("/engine/".length)
    : "";
  if (!raw || raw.includes("\\") || raw.includes("\0")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const segments = decoded.split("/");
  if (
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    return null;
  }
  const scoped = segments[0]?.startsWith("@") ?? false;
  const pkg = scoped ? segments.slice(0, 2).join("/") : segments[0];
  const rest = segments.slice(scoped ? 2 : 1);
  const prefixes = ENGINE_ROOTS[pkg];
  if (!prefixes || rest.length === 0) return null;
  const subpath = rest.join("/");
  if (!prefixes.some((prefix) => subpath.startsWith(prefix))) return null;
  const ext = extname(subpath).toLowerCase();
  if (!ENGINE_EXTENSIONS.has(ext)) return null;
  try {
    const modules = fileURLToPath(
      new URL("../../node_modules/", import.meta.url),
    );
    const packageRoot = realpathSync(resolve(modules, pkg));
    const real = containedRealPath(packageRoot, resolve(packageRoot, subpath));
    const info = real ? statSync(real) : null;
    if (
      !real ||
      !info ||
      !info.isFile() ||
      info.size > ENGINE_ASSET_MAX_BYTES
    ) {
      return null;
    }
    return { real, ext };
  } catch {
    return null;
  }
}

function parseByteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "unsatisfiable" | undefined {
  const match =
    header === undefined
      ? null
      : /^bytes=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header.trim());
  if (match === null || (match[1] === "" && match[2] === "")) return undefined;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(size - suffix, 0), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? size - 1 : Number(match[2]);
  if (start > end || start >= size) return "unsatisfiable";
  return { start, end: Math.min(end, size - 1) };
}

function mediaValidators(target: MediaTarget) {
  const etag = `W/"${target.size.toString(16)}-${Math.trunc(target.mtimeMs).toString(16)}"`;
  const lastModified = new Date(target.mtimeMs).toUTCString();
  return { etag, lastModified };
}

function isNotModified(
  req: IncomingMessage,
  etag: string,
  lastModified: string,
): boolean {
  const ifNoneMatch = req.headers["if-none-match"];
  if (ifNoneMatch !== undefined) {
    return ifNoneMatch
      .split(",")
      .some(
        (tag) =>
          tag.trim() === "*" ||
          tag.trim().replace(/^w\//i, "") === etag.replace(/^w\//i, ""),
      );
  }
  const ifModifiedSince = req.headers["if-modified-since"];
  return (
    ifModifiedSince !== undefined &&
    Date.parse(lastModified) <= Date.parse(ifModifiedSince)
  );
}

function matchesIfRange(
  value: string | undefined,
  etag: string,
  lastModified: string,
): boolean {
  if (value === undefined) return true;
  if (/^\s*(w\/)?"/i.test(value)) {
    return value.trim().replace(/^w\//i, "") === etag.replace(/^w\//i, "");
  }
  return Date.parse(value) === Date.parse(lastModified);
}

function parseWorkspaceDiff(output: string): WorkspaceDiff {
  const entries: WorkspaceDiffEntry[] = [];
  let totalLines = 0;
  let truncated = false;
  for (const chunk of output.split(/(?=^diff --git )/m)) {
    if (!chunk.startsWith("diff --git ")) continue;
    if (entries.length >= WORKSPACE_DIFF_MAX_FILES) {
      truncated = true;
      break;
    }
    const header = /^\+\+\+ "?b\/(.+?)"?$/m.exec(chunk);
    const fallback = /^--- "?a\/(.+?)"?$/m.exec(chunk);
    const path = (header?.[1] ?? fallback?.[1] ?? "").replace(/^"|"$/g, "");
    const entry: WorkspaceDiffEntry = {
      path,
      summary: "",
      added: 0,
      deleted: 0,
      hunks: [],
    };
    let hunk: WorkspaceDiffHunk | null = null;
    for (const line of chunk.split("\n")) {
      if (line.startsWith("@@")) {
        hunk = { header: line, lines: [] };
        entry.hunks.push(hunk);
        continue;
      }
      if (!hunk) continue;
      const kind = line.startsWith("+")
        ? "add"
        : line.startsWith("-")
          ? "del"
          : line.startsWith(" ")
            ? "context"
            : null;
      if (!kind) continue;
      if (totalLines >= WORKSPACE_DIFF_MAX_LINES) {
        truncated = true;
        break;
      }
      hunk.lines.push({ type: kind, text: line.slice(1) });
      totalLines += 1;
      if (kind === "add") entry.added += 1;
      else if (kind === "del") entry.deleted += 1;
    }
    entry.summary = `+${entry.added} -${entry.deleted}`;
    entries.push(entry);
    if (truncated) break;
  }
  return { entries, truncated };
}

function workspaceDiff(workspace: string): WorkspaceDiff {
  const env = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
  };
  const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
  let result = spawnSync("git", [...args, "HEAD", "--"], {
    cwd: workspace,
    encoding: "utf8",
    env,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0 && !result.stdout) {
    const fallback = spawnSync("git", [...args, "--"], {
      cwd: workspace,
      encoding: "utf8",
      env,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (fallback.stdout) result = fallback;
  }
  const diff = parseWorkspaceDiff(result.stdout ?? "");
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") {
    diff.truncated = true;
  }
  return diff;
}

function workspaceTree(
  rootPath: string,
  requested: string,
  recursive: boolean,
): WorkspaceTreeListing | null {
  const root = realpathSync(rootPath);
  const absolute = resolveInWorkspace(root, normalizedRelativePath(requested));
  if (!absolute) return null;
  const start = containedRealPath(root, absolute);
  if (!start || !statSync(start).isDirectory()) return null;

  const path = relative(root, start).split(sep).join("/");
  const entries: WorkspaceTreeEntry[] = [];
  const queue = [{ dir: start, path }];
  let truncated = false;
  while (queue.length > 0 && !truncated) {
    const level = queue.shift()!;
    const children = readdirSync(level.dir, { withFileTypes: true })
      .map((child) => {
        try {
          const real = containedRealPath(root, join(level.dir, child.name));
          if (!real) return null;
          const info = statSync(real);
          const type = info.isDirectory()
            ? "dir"
            : info.isFile()
              ? "file"
              : null;
          if (!type) return null;
          return {
            name: child.name,
            path: level.path ? `${level.path}/${child.name}` : child.name,
            type,
            size: type === "file" ? info.size : undefined,
            real,
            symlink: child.isSymbolicLink(),
          };
        } catch {
          return null;
        }
      })
      .filter((child): child is NonNullable<typeof child> => child !== null);
    children.sort((a, b) =>
      a.type !== b.type
        ? a.type === "dir"
          ? -1
          : 1
        : naturalCompare(a.name, b.name),
    );
    if (children.length > WORKSPACE_TREE_MAX_ENTRIES) truncated = true;
    for (const child of children.slice(0, WORKSPACE_TREE_MAX_ENTRIES)) {
      if (entries.length >= WORKSPACE_TREE_MAX_NODES) {
        truncated = true;
        break;
      }
      entries.push(
        child.type === "file" && child.size !== undefined
          ? {
              name: child.name,
              path: child.path,
              type: "file",
              size: child.size,
            }
          : { name: child.name, path: child.path, type: "dir" },
      );
      if (recursive && child.type === "dir" && !child.symlink) {
        queue.push({ dir: child.real, path: child.path });
      }
    }
  }
  return {
    path,
    parent: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null,
    entries,
    truncated,
  };
}

interface PendingApproval {
  turnId: number;
  message: ServerMessage;
  resolve: (decision: ApprovalDecision) => void;
}

interface PendingQuestion {
  turnId: number;
  message: ServerMessage;
  resolve: (outcome: QuestionOutcome) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface TerminalAttachment {
  id: string;
  socket: WebSocket;
  role: "controller" | "observer";
}

interface TerminalOwnership {
  controllerId: string | null;
  attachments: Map<string, TerminalAttachment>;
  revoked: Set<string>;
}

interface TerminalSession {
  id: string;
  process: TerminalProcess;
  cols: number;
  rows: number;
  ownership: TerminalOwnership;
  retained: TerminalReplayBuffer;
  cursor: number;
  capped: boolean;
  finished: boolean;
  exitCode: number | null;
  exited: Promise<void>;
  resolveExit: () => void;
}

export async function startWebServer(
  options: WebServerOptions,
): Promise<WebServerHandle> {
  const token = randomBytes(24).toString("base64url");
  let writeToken = randomBytes(24).toString("base64url");
  const rotateWriteToken = (): void => {
    writeToken = randomBytes(24).toString("base64url");
  };
  const host = options.bindHost ?? "127.0.0.1";
  const localHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  const isAllowedRequest = createHostCheck(options.allowedHost);
  const clientDir = defaultClientDir();
  const theme = options.theme === "light" ? "light" : "dark";
  const themeName =
    options.themeName && /^[a-z0-9-]+$/.test(options.themeName)
      ? options.themeName
      : "atom";
  const maxClients = Math.max(1, options.maxClients ?? 32);
  // Attachments travel as base64 in one frame; 20 MB of file is ~27 MB of
  // text, so the default frame budget is larger than the text-only protocol.
  const maxMessageBytes = Math.max(1024, options.maxMessageBytes ?? 33_554_432);
  const maxReplayBytes = Math.max(1024, options.maxReplayBytes ?? 4_194_304);
  let workspace = options.workspace ?? options.session.workspace;
  let providerName = options.providerName;
  let currentModel = options.model;
  let currentMode: "plan" | "yolo" = options.mode ?? "yolo";
  let activeAgent = options.agent ?? options.runtime.getPersona()?.name ?? null;
  let models: WebModel[] =
    options.models && options.models.length > 0
      ? [...options.models]
      : [{ provider: providerName, model: currentModel }];
  const currentWebModel = (): WebModel | undefined =>
    models.find(
      (item) => item.provider === providerName && item.model === currentModel,
    );
  let currentVariant =
    clampVariant(
      currentWebModel(),
      options.variant ?? options.effort ?? "medium",
    ) ?? DEFAULT_VARIANT_ID;
  const clients = new Set<WebSocket>();
  const pendingApprovals = new Map<string, PendingApproval>();
  const pendingQuestions = new Map<string, PendingQuestion>();
  const pendingBtw = new Map<
    string,
    { client: WebSocket; controller: AbortController }
  >();
  const steeringQueue: string[] = [];
  const undoManager = new UndoManager();
  let session = options.session;
  let controller: WebSocket | null = null;
  let turnRunning = false;
  let manualCompactionRunning = false;
  let agentSwitchRunning = false;
  let pickingWorkspace = false;
  let turnCounter = 0;
  let turnStartedAt = 0;
  let turnOutputTokens = 0;
  let turnModelMs = 0;
  let turnThinkingMs = 0;
  let turnModelCalls = 0;
  let turnPromptTokens = 0;
  let turnCachedInputTokens = 0;
  // Everything a client that joins mid-turn needs to rebuild the active turn.
  // Released at turn_end; completed turns live in the session history.
  let turnEvents: AgentEvent[] = [];
  let turnSessionStart = 0;
  let turnInput = "";
  let approvalTimer: NodeJS.Timeout | undefined;
  let replayBytes = 0;
  let replayTruncated = false;
  let closing = false;
  let activeAbort: AbortController | undefined;
  let turnPromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  /** Attachment paths waiting to be referenced by the next turn, per session. */
  const sessionAttachments = new Map<string, string[]>();

  options.runtime.setSteeringQueue(steeringQueue);

  const broadcast = (message: ServerMessage): void => {
    const payload = JSON.stringify(message);
    for (const client of clients) {
      if (client.readyState !== 1) continue;
      try {
        client.send(payload);
      } catch {
        continue;
      }
    }
  };

  const sendTo = (client: WebSocket, message: ServerMessage): void => {
    if (client.readyState === 1) client.send(JSON.stringify(message));
  };

  let lastSubagentsPayload = JSON.stringify(options.subagents?.list() ?? []);
  const broadcastSubagents = (): void => {
    const subagents = options.subagents?.list() ?? [];
    const payload = JSON.stringify(subagents);
    if (payload === lastSubagentsPayload) return;
    lastSubagentsPayload = payload;
    broadcast({ type: "subagents", subagents, sessionId: session.id });
  };
  const unsubscribeSubagents = options.subagents?.subscribe(() => {
    broadcastSubagents();
  });

  const transcriptFor = (taskId: string): SubagentTranscript => {
    const view = options.subagents?.list().find((item) => item.id === taskId);
    const existing = options.transcripts?.get(taskId, view?.childSessionID);
    if (existing) return existing;
    return {
      taskId,
      ...(view?.childSessionID ? { childSessionId: view.childSessionID } : {}),
      ...(view?.status ? { status: view.status } : {}),
      updatedAt: Date.now(),
      entries: [],
      truncated: false,
    };
  };

  const sendTranscript = (client: WebSocket, taskId: string): void => {
    sendTo(client, {
      type: "subagents_transcript",
      taskId,
      sessionId: session.id,
      transcript: transcriptFor(taskId),
    });
  };

  const subagentEventFrame = new FrameCoalescer();
  const pendingSubagentEvents: Array<{
    taskId: string;
    childSessionId: string | undefined;
    event: AgentEvent;
  }> = [];
  const mergeSubagentEvent = (
    taskId: string,
    childSessionId: string | undefined,
    event: AgentEvent,
  ): boolean => {
    const last = pendingSubagentEvents[pendingSubagentEvents.length - 1];
    if (
      !last ||
      last.taskId !== taskId ||
      last.childSessionId !== childSessionId ||
      last.event.type !== event.type
    ) {
      return false;
    }
    if (
      (event.type === "assistant_delta" || event.type === "thinking_delta") &&
      last.event.type === event.type
    ) {
      last.event = {
        ...last.event,
        text: last.event.text + event.text,
      };
      return true;
    }
    if (
      event.type === "tool_output" &&
      last.event.type === "tool_output" &&
      last.event.toolCallId === event.toolCallId &&
      last.event.name === event.name &&
      last.event.stream === event.stream
    ) {
      last.event = { ...last.event, text: last.event.text + event.text };
      return true;
    }
    if (
      event.type === "tool_diff" &&
      last.event.type === "tool_diff" &&
      last.event.toolCallId === event.toolCallId &&
      last.event.name === event.name
    ) {
      last.event = {
        ...last.event,
        lines: [...last.event.lines, ...event.lines],
      };
      return true;
    }
    return false;
  };
  const flushSubagentEvents = (): void => {
    subagentEventFrame.clear();
    if (pendingSubagentEvents.length === 0) return;
    const batch = pendingSubagentEvents.splice(0);
    for (const item of batch) {
      broadcast({
        type: "event",
        event: {
          type: "subagent_event",
          taskId: item.taskId,
          childSessionId: item.childSessionId,
          event: item.event,
        },
      });
    }
  };
  const unsubscribeTranscriptEvents = options.transcripts?.subscribeEvents?.(
    (taskId, childSessionId, event) => {
      if (!STREAM_DELTA_EVENT_TYPES.has(event.type)) {
        flushSubagentEvents();
        broadcast({
          type: "event",
          event: { type: "subagent_event", taskId, childSessionId, event },
        });
        return;
      }
      if (!mergeSubagentEvent(taskId, childSessionId, event)) {
        pendingSubagentEvents.push({
          taskId,
          childSessionId,
          event,
        });
      }
      subagentEventFrame.schedule(flushSubagentEvents);
    },
  );

  const emitEvent = (event: AgentEvent): void => {
    if (event.type === "usage") {
      turnOutputTokens += event.output ?? 0;
      turnModelMs += event.elapsedMs ?? 0;
      turnThinkingMs += event.thinkingMs ?? 0;
    } else if (event.type === "turn_timing") {
      turnModelCalls += event.timing.modelCalls;
      turnPromptTokens += event.timing.inputTokens;
      turnCachedInputTokens += event.timing.cachedInputTokens;
    }
    if (turnRunning) {
      // Bound the active-turn buffer: a single enormous turn must not grow
      // server memory without limit. Dropped events only affect live replay
      // detail; the session log still records messages and tool results.
      const text =
        "text" in event && typeof event.text === "string"
          ? event.text.length
          : 256;
      if (replayBytes + text <= maxReplayBytes) {
        turnEvents.push(event);
        replayBytes += text;
      } else {
        replayTruncated = true;
      }
    }
    broadcast({ type: "event", event });
    if (event.type === "background_task_complete") {
      if (event.status !== "cancelled" && !closing && !turnRunning) {
        turnPromise = runTurn(
          "Continue with the background task result.",
        ).catch((err) => {
          broadcast({ type: "error", message: errorText(err) });
        });
      }
    }
  };

  // The runtime reports everything through one event sink; the browser is the
  // consumer of it in serve mode (the TUI is the consumer in interactive mode).
  options.runtime.setEventSink(emitEvent);

  const historyOf = (target: Session): SessionEvent[] => target.events;

  /** The last durable goal snapshot, read without copying the event log. */
  const goalOf = (target: Session): GoalState | null => {
    const events = target.events;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === "goal_updated") {
        return (events[i].goal as GoalState | undefined) ?? null;
      }
    }
    return null;
  };

  /** History a joining client can render without duplicating the active turn. */
  const visibleHistory = (): SessionEvent[] =>
    turnRunning ? session.events.slice(0, turnSessionStart) : session.events;

  /**
   * Prompts that belong to the active turn. Steering messages already drained
   * are in the session log; anything still queued is appended after them.
   */
  const turnPrompts = (): string[] => {
    const prompts: string[] = [];
    for (const event of session.events.slice(turnSessionStart)) {
      if (event.type !== "user_message") continue;
      const message = event.message as { content?: unknown } | undefined;
      const text = contentPartsText(message?.content ?? event.content);
      if (text) prompts.push(text);
    }
    if (prompts.length === 0 && turnInput) prompts.push(turnInput);
    return [...prompts, ...steeringQueue];
  };

  const listSessions = (): SessionListing[] =>
    options.store?.listSessions(workspace) ?? [];

  const errorText = (err: unknown): string =>
    err instanceof Error ? err.message : String(err);

  const fail = (client: WebSocket, err: unknown): void => {
    sendTo(client, { type: "error", message: errorText(err) });
  };

  const terminals = new Map<string, TerminalSession>();
  const pendingTerminalOpens = new Set<Promise<TerminalProcess>>();
  const isTerminalViewer = (): boolean => options.approvals.mode === "deny";
  const isSessionViewer = (client: WebSocket): boolean =>
    controller !== null && client !== controller;

  const liveTerminalCount = (): number => {
    let count = 0;
    for (const session of terminals.values()) {
      if (!session.finished) count += 1;
    }
    return count;
  };

  const sendTerminalError = (
    client: WebSocket,
    message: string,
    id?: string,
  ): void => {
    sendTo(client, { type: "error", message, ...(id ? { id } : {}) });
  };

  const sendToAttachments = (
    session: TerminalSession,
    message: ServerMessage,
  ): void => {
    for (const attachment of session.ownership.attachments.values()) {
      sendTo(attachment.socket, message);
    }
  };

  const detachAttachment = (
    session: TerminalSession,
    attachmentId: string,
  ): void => {
    const attachment = session.ownership.attachments.get(attachmentId);
    if (!attachment) return;
    session.ownership.attachments.delete(attachmentId);
    if (session.ownership.controllerId === attachmentId) {
      session.ownership.controllerId = null;
    }
  };

  const detachSocket = (client: WebSocket): void => {
    for (const session of terminals.values()) {
      for (const attachment of [...session.ownership.attachments.values()]) {
        if (attachment.socket === client) {
          detachAttachment(session, attachment.id);
        }
      }
    }
  };

  const finishTerminal = (session: TerminalSession, code: number): void => {
    if (session.finished) return;
    session.finished = true;
    session.exitCode = code;
    const sockets = [...session.ownership.attachments.values()].map(
      (attachment) => attachment.socket,
    );
    session.ownership.controllerId = null;
    session.ownership.attachments.clear();
    session.resolveExit();
    for (const socket of sockets) {
      sendTo(socket, { type: "terminal_exited", id: session.id, code });
    }
    const finished = [...terminals.values()].filter((item) => item.finished);
    while (finished.length > TERMINAL_MAX_SESSIONS) {
      const oldest = finished.shift();
      if (oldest) terminals.delete(oldest.id);
    }
  };

  const terminateTerminal = (session: TerminalSession): void => {
    if (session.finished) return;
    try {
      session.process.kill();
    } catch {
      finishTerminal(session, -1);
    }
  };

  const shellPath = (): string =>
    process.platform === "win32" ? "cmd.exe" : (process.env.SHELL ?? "/bin/sh");

  const openTerminal = options.openTerminal ?? openTerminalProcess;

  const discardTerminalProcess = (child: TerminalProcess): void => {
    try {
      child.kill();
    } catch {
      // The process is already gone; there is nothing left to release.
    }
  };

  const startTerminal = async (
    client: WebSocket,
    id: string,
    cols?: number,
    rows?: number,
  ): Promise<void> => {
    if (closing) return;
    if (options.approvals.mode === "deny") {
      sendTo(client, {
        type: "error",
        message: "this viewer cannot open a terminal",
      });
      return;
    }
    const persona = options.runtime.getPersona();
    const permission = resolveToolPermission(
      persona?.permissions,
      "bash",
      permissionInvocation("bash", { command: TERMINAL_INVOCATION }),
    );
    if (permission?.decision === "deny") {
      sendTo(client, {
        type: "error",
        message: "persona permissions deny terminal access",
      });
      return;
    }
    if (liveTerminalCount() >= TERMINAL_MAX_SESSIONS) {
      sendTo(client, {
        type: "error",
        message: "at most four terminal sessions may run at once",
      });
      return;
    }
    if (terminals.has(id)) {
      sendTo(client, {
        type: "error",
        message: "terminal session already exists",
      });
      return;
    }
    let cwd: string;
    try {
      cwd = realpathSync(workspace);
    } catch (err) {
      fail(client, err);
      return;
    }
    const allowed = await checkApproval(options.approvals, {
      command: `${TERMINAL_INVOCATION} (${shellPath()})`,
      cwd,
      timeoutMs: 0,
      sandboxed: false,
      tool: "bash",
    });
    if (!allowed.allowed) {
      sendTo(client, {
        type: "error",
        message: "terminal approval was denied",
      });
      return;
    }
    if (closing || !clients.has(client)) return;
    const opening = openTerminal(shellPath(), {
      cwd,
      cols: cols ?? 80,
      rows: rows ?? 24,
      env: process.env,
    });
    pendingTerminalOpens.add(opening);
    let child: TerminalProcess;
    try {
      child = await opening;
    } catch (err) {
      fail(client, err);
      return;
    } finally {
      pendingTerminalOpens.delete(opening);
    }
    if (closing || !clients.has(client)) {
      discardTerminalProcess(child);
      return;
    }
    if (terminals.has(id)) {
      discardTerminalProcess(child);
      sendTo(client, {
        type: "error",
        message: "terminal session already exists",
      });
      return;
    }
    if (liveTerminalCount() >= TERMINAL_MAX_SESSIONS) {
      discardTerminalProcess(child);
      sendTo(client, {
        type: "error",
        message: "at most four terminal sessions may run at once",
      });
      return;
    }
    try {
      let resolveExit = (): void => {};
      const exited = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      const session: TerminalSession = {
        id,
        process: child,
        cols: cols ?? 80,
        rows: rows ?? 24,
        ownership: {
          controllerId: null,
          attachments: new Map(),
          revoked: new Set(),
        },
        retained: new TerminalReplayBuffer(TERMINAL_REPLAY_MAX_CHARS),
        cursor: 0,
        capped: false,
        finished: false,
        exitCode: null,
        exited,
        resolveExit,
      };
      terminals.set(id, session);
      child.onData((data) => {
        if (session.finished || !data) return;
        const cursor = ++session.cursor;
        session.retained.append(data);
        if (session.retained.truncated && !session.capped) {
          session.capped = true;
          sendToAttachments(session, {
            type: "error",
            message: `terminal output limit reached (${TERMINAL_REPLAY_MAX_CHARS} characters retained)`,
            id,
          });
        }
        sendToAttachments(session, {
          type: "terminal_output",
          id,
          data,
          cursor,
        });
      });
      child.onExit((exitCode) => {
        finishTerminal(session, exitCode ?? -1);
      });
      sendTo(client, { type: "terminal_started", id });
    } catch (err) {
      terminals.delete(id);
      fail(client, err);
    }
  };

  const controllableTerminal = (
    client: WebSocket,
    id: string,
  ): TerminalSession | null => {
    const session = terminals.get(id);
    if (!session || session.finished) {
      sendTerminalError(client, "unknown terminal session", id);
      return null;
    }
    if (isTerminalViewer() || isSessionViewer(client)) {
      sendTerminalError(client, "this viewer cannot control a terminal", id);
      return null;
    }
    const controllerId = session.ownership.controllerId;
    if (
      controllerId === null ||
      session.ownership.attachments.get(controllerId)?.socket !== client
    ) {
      sendTerminalError(client, "terminal session belongs to another tab", id);
      return null;
    }
    return session;
  };

  const sendReplay = (
    session: TerminalSession,
    client: WebSocket,
    cursor: number,
  ): void => {
    const text = session.retained.content;
    if (cursor < session.cursor && text) {
      const chunkSize = 8192;
      const chunks = Math.ceil(text.length / chunkSize);
      const firstCursor = Math.max(1, session.cursor - chunks + 1);
      for (let index = 0; index < chunks; index += 1) {
        const frameCursor = firstCursor + index;
        if (frameCursor <= cursor) continue;
        sendTo(client, {
          type: "terminal_output",
          id: session.id,
          data: text.slice(index * chunkSize, (index + 1) * chunkSize),
          cursor: frameCursor,
        });
      }
    }
    sendTo(client, { type: "terminal_replay_complete", id: session.id });
  };

  const attachTerminal = (
    client: WebSocket,
    id: string,
    attachmentId: string,
    cursor: number,
  ): void => {
    const session = terminals.get(id);
    if (!session) {
      sendTerminalError(client, "unknown terminal session", id);
      return;
    }
    const ownership = session.ownership;
    if (ownership.revoked.has(attachmentId)) {
      sendTerminalError(client, "stale terminal attachment", id);
      return;
    }
    const existing = ownership.attachments.get(attachmentId);
    if (existing && existing.socket !== client) {
      sendTerminalError(client, "terminal attachment already connected", id);
      return;
    }
    const role: "controller" | "observer" =
      !session.finished &&
      !isTerminalViewer() &&
      !isSessionViewer(client) &&
      (ownership.controllerId === null ||
        (ownership.controllerId === attachmentId &&
          existing?.socket === client))
        ? "controller"
        : "observer";
    if (role === "controller") ownership.controllerId = attachmentId;
    ownership.attachments.set(attachmentId, {
      id: attachmentId,
      socket: client,
      role,
    });
    sendTo(client, {
      type: "terminal_attached",
      id,
      role,
      cols: session.cols,
      rows: session.rows,
      replayFrom: session.cursor,
      capped: session.capped,
    });
    sendReplay(session, client, cursor);
    if (session.finished) {
      sendTo(client, { type: "terminal_exited", id, code: session.exitCode });
    }
  };

  const detachTerminal = (
    client: WebSocket,
    id: string,
    attachmentId: string,
  ): void => {
    const session = terminals.get(id);
    if (!session) {
      sendTerminalError(client, "unknown terminal session", id);
      return;
    }
    if (session.ownership.attachments.get(attachmentId)?.socket !== client) {
      return;
    }
    detachAttachment(session, attachmentId);
  };

  const takeoverTerminal = (
    client: WebSocket,
    id: string,
    attachmentId: string,
  ): void => {
    if (isTerminalViewer() || isSessionViewer(client)) {
      sendTerminalError(client, "this viewer cannot take over a terminal", id);
      return;
    }
    const session = terminals.get(id);
    if (!session || session.finished) {
      sendTerminalError(client, "unknown terminal session", id);
      return;
    }
    const ownership = session.ownership;
    if (ownership.revoked.has(attachmentId)) {
      sendTerminalError(client, "stale terminal attachment", id);
      return;
    }
    if (ownership.controllerId === attachmentId) return;
    const notified = new Set(
      [...ownership.attachments.values()].map(
        (attachment) => attachment.socket,
      ),
    );
    if (ownership.controllerId) {
      ownership.revoked.add(ownership.controllerId);
      ownership.attachments.delete(ownership.controllerId);
      ownership.controllerId = null;
    }
    ownership.controllerId = attachmentId;
    ownership.attachments.set(attachmentId, {
      id: attachmentId,
      socket: client,
      role: "controller",
    });
    for (const socket of notified) {
      sendTo(socket, { type: "terminal_controller_changed", id, attachmentId });
    }
  };

  const writeTerminalInput = (
    client: WebSocket,
    session: TerminalSession,
    data: string,
  ): void => {
    try {
      session.process.write(data);
    } catch (err) {
      fail(client, err);
    }
  };

  /** Expand `~`, resolve relative paths against the current workspace. */
  const expandPath = (input: string): string => {
    const trimmed = input.trim();
    if (!trimmed) return resolve(workspace);
    if (trimmed === "~") return homedir();
    if (trimmed.startsWith("~/")) {
      return resolve(join(homedir(), trimmed.slice(2)));
    }
    return resolve(workspace, trimmed);
  };

  /** One directory level for the Ctrl+O workspace explorer. */
  const browseDirectory = (input?: string): DirectoryListing => {
    const target = input?.trim() ? expandPath(input) : resolve(workspace);
    const stat = statSync(target);
    if (!stat.isDirectory()) throw new Error(`not a directory: ${target}`);
    const directories = readdirSync(target, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ name: entry.name, path: join(target, entry.name) }))
      .sort((a, b) =>
        a.name.localeCompare(b.name, undefined, {
          numeric: true,
          sensitivity: "base",
        }),
      )
      .slice(0, 500);
    const parent = dirname(target);
    return {
      path: target,
      parent: parent === target ? null : parent,
      directories,
    };
  };

  /** Flush a session's log and always release its ownership lock. */
  const retireSession = async (target: Session): Promise<void> => {
    try {
      await target.flush?.();
    } finally {
      target.releaseLock?.();
    }
  };

  /** Retire a session whose write failure was already surfaced by its turn. */
  const retireSessionQuietly = (target: Session): void => {
    void retireSession(target).catch(() => {
      // The turn already surfaced the write failure; never keep the lock.
    });
  };

  const renameSession = async (id: string, title: string): Promise<void> => {
    const trimmed = title.trim().slice(0, 120);
    if (!trimmed) throw new Error("title cannot be empty");
    if (id === session.id) {
      session.appendEvent?.({ type: "session_renamed", title: trimmed });
      await session.flush?.();
    } else {
      if (!options.store) throw new Error("sessions are disabled");
      const target = options.store.resume(id);
      if (!target) throw new Error(`no session ${id}`);
      try {
        if (target.workspace !== workspace) {
          throw new Error("session belongs to another workspace");
        }
        target.appendEvent?.({ type: "session_renamed", title: trimmed });
        await target.flush?.();
      } finally {
        target.releaseLock?.();
      }
    }
    broadcast({ type: "sessions", sessions: listSessions() });
  };

  const adoptSession = (next: Session): void => {
    session = next;
    options.approvals.resetTrust?.();
    options.subagents?.setSession?.(next.id);
    steeringQueue.length = 0;
    options.runtime.resetContextUsage?.();
  };

  const deleteSession = async (id: string): Promise<void> => {
    if (!options.store) throw new Error("sessions are disabled");
    if (!options.store.listSessions(workspace).some((item) => item.id === id)) {
      throw new Error(`no session ${id}`);
    }
    sessionAttachments.delete(id);
    removeAttachmentDirectory(id);
    if (id === session.id) {
      // The user asked for deleting the current chat to start a fresh one.
      const previous = session;
      const next = newSession();
      adoptSession(next);
      broadcast({
        type: "session_changed",
        sessionId: session.id,
        history: historyOf(session),
        goal: goalOf(session),
        contextDetails: options.runtime.getContextDetails?.(),
      });
      applyDefaultVariant();
      await retireSession(previous);
      options.store.deleteSession(id);
    } else {
      options.store.deleteSession(id);
    }
    broadcast({ type: "sessions", sessions: listSessions() });
  };

  const switchWorkspace = async (path: string): Promise<void> => {
    const target = expandPath(path);
    const stat = statSync(target);
    if (!stat.isDirectory()) throw new Error(`not a directory: ${target}`);
    const next = createSessionIn(target);
    const previous = session;
    sessionAttachments.delete(previous.id);
    removeAttachmentDirectory(previous.id);
    workspace = target;
    options.runtime.setWorkspace(target);
    adoptSession(next);
    if (options.agents && activeAgent) {
      const available = agentList();
      if (!available.some((agent) => agent.name === activeAgent)) {
        activeAgent = null;
        options.runtime.setPersona(undefined);
        broadcast({
          type: "agent_changed",
          agent: null,
          agents: available,
        });
      }
    }
    steeringQueue.length = 0;
    broadcast({
      type: "workspace_changed",
      workspace,
      sessionId: session.id,
      history: historyOf(session),
      goal: goalOf(session),
      contextDetails: options.runtime.getContextDetails?.(),
    });
    applyDefaultVariant();
    broadcast({ type: "sessions", sessions: listSessions() });
    await retireSession(previous);
  };

  const broadcastRuntimeState = (): void =>
    broadcast({
      type: "runtime_state",
      mode: currentMode,
      variant: currentVariant,
      effort: currentVariant,
    });

  const applyVariant = (variant: string): boolean => {
    const apply = options.setVariant ?? options.setEffort;
    if (!apply) return false;
    apply(variant);
    return true;
  };

  const currentSelection = (): SessionSelection => ({
    provider: providerName,
    model: currentModel,
    variant: currentVariant,
  });

  const recordVariantSelection = (variant: string): void => {
    session.appendEvent?.({
      type: "variant_selected",
      provider: providerName,
      model: currentModel,
      variant,
    });
  };

  const revalidateVariant = (): void => {
    const next =
      clampVariant(currentWebModel(), currentVariant) ?? DEFAULT_VARIANT_ID;
    if (next === currentVariant) return;
    applyVariant(next);
    currentVariant = next;
    broadcastRuntimeState();
  };

  const setRuntimeMode = (mode: "plan" | "yolo"): void => {
    if (mode === currentMode) return;
    if (!options.setMode) throw new Error("mode switching is disabled");
    options.setMode(mode);
    currentMode = mode;
    broadcastRuntimeState();
  };

  const setRuntimeVariant = (requested: string): void => {
    const variant = requested.trim().slice(0, 32);
    const next = clampVariant(currentWebModel(), variant);
    if (next === undefined) throw new Error(`unknown variant: ${variant}`);
    if (next === currentVariant) return;
    if (!applyVariant(next)) throw new Error("variant switching is disabled");
    currentVariant = next;
    recordVariantSelection(next);
    broadcastRuntimeState();
  };

  const attachmentDir = (): string =>
    attachmentDirectory(workspace, session.id);

  const removeAttachmentDirectory = (sessionId: string): void => {
    try {
      rmSync(attachmentDirectory(workspace, sessionId), {
        recursive: true,
        force: true,
      });
    } catch {
      // best effort: a stale attachment directory is harmless
    }
  };

  const attachFile = (
    id: string | undefined,
    name: string,
    mime: string,
    data: string,
  ): {
    id?: string;
    name: string;
    path: string;
    size: number;
    mime: string;
  } => {
    const safe = basename(name)
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .slice(0, 100);
    if (!safe || safe === "." || safe === "..") {
      throw new Error("invalid attachment name");
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
      throw new Error("attachment data is not valid base64");
    }
    const bytes = Buffer.from(data, "base64");
    if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new Error("attachment must be between 1 byte and 20 MB");
    }
    const directory = attachmentDir();
    mkdirSync(directory, { recursive: true });
    const path = join(
      directory,
      `${Date.now()}-${randomBytes(8).toString("hex")}-${safe}`,
    );
    writeFileSync(path, bytes);
    const paths = sessionAttachments.get(session.id) ?? [];
    if (paths.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
      unlinkSync(path);
      throw new Error("at most 10 attachments per message");
    }
    paths.push(path);
    sessionAttachments.set(session.id, paths);
    return { id, name: safe, path, size: bytes.length, mime };
  };

  const removeAttachment = (path: string): void => {
    const directory = resolve(attachmentDir());
    const resolved = resolve(path);
    if (!resolved.startsWith(directory + sep)) {
      throw new Error("attachment belongs to another session");
    }
    const paths = sessionAttachments.get(session.id) ?? [];
    const next = paths.filter((item) => item !== resolved);
    if (next.length > 0) sessionAttachments.set(session.id, next);
    else sessionAttachments.delete(session.id);
    try {
      unlinkSync(resolved);
    } catch {
      // already gone
    }
    broadcast({ type: "attachment_removed", path: resolved });
  };

  const refreshModels = async (): Promise<void> => {
    if (options.refreshModels) {
      const next = await options.refreshModels();
      if (next.length > 0) models = next;
    }
    broadcast({ type: "models", models });
    revalidateVariant();
  };

  const applySwitchResult = (result: WebModelSwitchSuccess): void => {
    providerName = result.provider;
    currentModel = result.model;
    if (result.models && result.models.length > 0) models = result.models;
    broadcast({
      type: "model_changed",
      provider: providerName,
      model: currentModel,
      models,
    });
    if (result.variant) {
      const next =
        clampVariant(currentWebModel(), result.variant) ?? DEFAULT_VARIANT_ID;
      if (next !== currentVariant && applyVariant(next)) {
        currentVariant = next;
        broadcastRuntimeState();
      }
    } else {
      revalidateVariant();
    }
  };

  const switchModel = async (
    provider: string,
    model: string,
  ): Promise<void> => {
    if (!options.switchModel) throw new Error("model switching is disabled");
    const result = await options.switchModel(provider, model);
    if ("error" in result) throw new Error(result.error);
    applySwitchResult(result);
    session.appendEvent?.({
      type: "model_switched",
      provider: providerName,
      model: currentModel,
      variant: currentVariant,
    });
  };

  const connectProvider = async (
    id: string,
    apiKey: string | undefined,
  ): Promise<void> => {
    if (!options.connectProvider) throw new Error("provider setup is disabled");
    const result = await options.connectProvider(id, apiKey);
    if ("error" in result) throw new Error(result.error);
    applySwitchResult(result);
    broadcast({ type: "providers", providers: options.providers?.() ?? [] });
  };

  const applyDefaultVariant = (): void => {
    const requested = options.defaultVariant?.(providerName, currentModel);
    const next =
      (requested && clampVariant(currentWebModel(), requested)) ??
      DEFAULT_VARIANT_ID;
    if (next !== currentVariant) {
      if (applyVariant(next)) currentVariant = next;
      broadcastRuntimeState();
    }
    session.appendEvent?.({
      type: "provider_selected",
      provider: providerName,
      model: currentModel,
      variant: currentVariant,
    });
  };

  const restoreSessionSelection = async (
    saved: SessionSelection,
  ): Promise<void> => {
    const notice = providerSwitchNotice(currentSelection(), saved);
    let restoreError: string | undefined;
    if (
      saved.provider &&
      saved.model &&
      (saved.provider !== providerName || saved.model !== currentModel)
    ) {
      try {
        await switchModel(saved.provider, saved.model);
      } catch (err) {
        restoreError = err instanceof Error ? err.message : String(err);
      }
    }
    if (saved.variant) {
      const next = clampVariant(currentWebModel(), saved.variant);
      if (next !== undefined && next !== currentVariant) {
        if (applyVariant(next)) {
          currentVariant = next;
          recordVariantSelection(next);
          broadcastRuntimeState();
        }
      }
    }
    const message = restoreError
      ? `${notice ? `${notice} ` : ""}Could not restore the session's model: ${restoreError}`
      : notice;
    if (message) broadcast({ type: "notice", message });
  };

  const agentList = (): WebAgent[] => {
    if (!options.agents) return [];
    try {
      return options.agents(workspace);
    } catch {
      return [];
    }
  };

  const switchAgent = async (name: string): Promise<void> => {
    if (turnRunning || manualCompactionRunning) {
      throw new Error(
        manualCompactionRunning
          ? "Wait for context compaction to finish before changing the agent."
          : "cannot switch agent while a turn is running",
      );
    }
    if (!options.switchAgent) throw new Error("agent switching is disabled");
    agentSwitchRunning = true;
    try {
      const result = await options.switchAgent(name, workspace);
      if (manualCompactionRunning || turnRunning) {
        throw new Error(
          manualCompactionRunning
            ? "Wait for context compaction to finish before changing the agent."
            : "cannot switch agent while a turn is running",
        );
      }
      if ("error" in result) throw new Error(result.error);
      activeAgent = result.agent;
      broadcast({
        type: "agent_changed",
        agent: activeAgent,
        agents: result.agents,
      });
    } finally {
      agentSwitchRunning = false;
    }
  };

  const denyPendingApprovals = (): void => {
    for (const pending of pendingApprovals.values()) pending.resolve("deny");
    pendingApprovals.clear();
  };

  /**
   * The last client left with an approval pending. The request stays open for
   * a grace period so a dropped connection can reconnect and answer it; if
   * nobody comes back, it fails safe as a denial.
   */
  const scheduleApprovalFailSafe = (): void => {
    if (approvalTimer) return;
    const grace = Math.max(0, options.approvalGraceMs ?? 120_000);
    approvalTimer = setTimeout(() => {
      approvalTimer = undefined;
      if (clients.size === 0) denyPendingApprovals();
    }, grace);
    approvalTimer.unref?.();
  };

  const cancelApprovalFailSafe = (): void => {
    if (!approvalTimer) return;
    clearTimeout(approvalTimer);
    approvalTimer = undefined;
  };

  /** Hand a still-pending prompt to the client that can answer it. */
  const sendPendingApprovals = (client: WebSocket): void => {
    if (controller !== client) return;
    for (const pending of pendingApprovals.values()) {
      sendTo(client, pending.message);
    }
  };

  const runTurn = async (initial: string): Promise<void> => {
    if (manualCompactionRunning) {
      throw new Error(
        "Wait for context compaction to finish before starting a turn.",
      );
    }
    turnRunning = true;
    turnEvents = [];
    replayBytes = 0;
    replayTruncated = false;
    turnStartedAt = Date.now();
    turnOutputTokens = 0;
    turnModelMs = 0;
    turnModelCalls = 0;
    turnPromptTokens = 0;
    turnCachedInputTokens = 0;
    turnSessionStart = session.events.length;
    const attachments = sessionAttachments.get(session.id) ?? [];
    sessionAttachments.delete(session.id);
    const prompt = appendAttachmentSuffix(initial, attachments);
    turnInput = prompt;
    const controllerAbort = new AbortController();
    activeAbort = controllerAbort;
    let next: string | undefined = prompt;
    let stopped = false;
    const messageCountBefore = session.messages.length;
    let beforeSnapshot: string | undefined;
    try {
      beforeSnapshot = await undoManager.captureBefore(session);
    } catch {
      // Best effort, as in the terminal: no snapshot means no rewind record.
    }
    try {
      broadcast({ type: "turn_start", turnId: ++turnCounter });
      while (next !== undefined) {
        await options.runtime.runAgentTurn(
          next,
          session,
          controllerAbort.signal,
        );
        // Flush before the next queue check: input that arrives while the
        // write is in flight is still picked up below, not stranded behind
        // turn_end.
        try {
          await session.flush?.();
        } catch (err) {
          broadcast({
            type: "error",
            message: `session flush failed: ${errorText(err)}`,
          });
        }
        // The runtime drains the steering queue between model iterations;
        // anything left arrived after the last drain. Treat it as another
        // turn so turn_end still means "everything sent belongs here".
        next = steeringQueue.shift();
      }
    } catch (err) {
      // An aborted/failed turn cannot deliver its queued steering messages;
      // keeping them would inject text into a later turn or session.
      steeringQueue.length = 0;
      if (
        controllerAbort.signal.aborted ||
        (err instanceof Error && err.message === "USER_CANCELLED")
      ) {
        // Escape is a normal outcome, not an error the browser should toast.
        // Providers may surface their own abort error (for example a fetch
        // AbortError), so the signal is the reliable marker.
        stopped = true;
      } else {
        broadcast({
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      try {
        await session.flush?.();
      } catch {}
    } finally {
      try {
        await undoManager.commitTurn(session, {
          before: beforeSnapshot,
          messageCountBefore,
          messageCountAfter: session.messages.length,
        });
      } catch {
        // Best effort, as in the terminal.
      }
      // The undo commit above is the last await before turn_end; input
      // queued during it starts a fresh turn below, never a stranded queue.
      turnRunning = false;
      activeAbort = undefined;
      broadcast({
        type: "turn_end",
        stopped,
        elapsedMs: turnStartedAt > 0 ? Date.now() - turnStartedAt : undefined,
        outputTokens: turnOutputTokens,
        modelMs: turnModelMs,
        thinkingMs: turnThinkingMs,
        modelCalls: turnModelCalls,
        promptTokens: turnPromptTokens,
        cachedInputTokens: turnCachedInputTokens,
      });
      turnStartedAt = 0;
      turnOutputTokens = 0;
      turnModelMs = 0;
      turnThinkingMs = 0;
      turnModelCalls = 0;
      turnPromptTokens = 0;
      turnCachedInputTokens = 0;
      turnEvents = [];
      replayBytes = 0;
      replayTruncated = false;
      turnSessionStart = 0;
      turnInput = "";
      // Input queued while the undo commit above was in flight belongs to a
      // fresh turn, never stranded behind this turn_end.
      if (steeringQueue.length > 0) {
        const leftovers = steeringQueue.splice(0);
        turnPromise = (async () => {
          for (const text of leftovers) await runTurn(text);
        })().catch(() => {});
      }
    }
  };

  const plainQueuedText = (entry: string): string => {
    const suffixAt = entry.indexOf(ATTACHMENT_SUFFIX);
    return suffixAt > 0 ? entry.slice(0, suffixAt) : entry;
  };

  /** Pull a still-undelivered queued message back for editing. */
  const recallInput = (client: WebSocket, text?: string): void => {
    let index = -1;
    for (let i = steeringQueue.length - 1; i >= 0; i--) {
      const entry = steeringQueue[i];
      if (
        !text ||
        entry === text ||
        entry.startsWith(`${text}${ATTACHMENT_SUFFIX}`)
      ) {
        index = i;
        break;
      }
    }
    if (index < 0) {
      sendTo(client, {
        type: "input_recall_failed",
        ...(text ? { text } : {}),
      });
      return;
    }
    const [entry] = steeringQueue.splice(index, 1);
    sendTo(client, { type: "input_recalled", text: plainQueuedText(entry) });
  };

  /** Rewind the last turn and rerun it with the edited prompt text. */
  const editLastPrompt = async (
    client: WebSocket,
    text: string,
  ): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed) {
      sendTo(client, {
        type: "error",
        message: "edited prompt must not be empty",
      });
      return;
    }
    if (turnRunning) {
      sendTo(client, {
        type: "error",
        message: "cannot edit the last prompt while a turn is running",
      });
      return;
    }
    let record;
    try {
      record = await undoManager.undo(session);
    } catch (err) {
      sendTo(client, {
        type: "error",
        message: `undo failed: ${errorText(err)}`,
      });
      return;
    }
    if (!record) {
      sendTo(client, {
        type: "error",
        message: "the last turn cannot be rewound",
      });
      return;
    }
    await session.truncateToMessageCount?.(record.messageCountBefore);
    undoManager.clearRedo(session);
    broadcast({
      type: "session_changed",
      sessionId: session.id,
      history: historyOf(session),
      goal: goalOf(session),
      contextDetails: options.runtime.getContextDetails?.(),
    });
    const stash = sessionAttachments.get(session.id);
    if (stash) sessionAttachments.delete(session.id);
    handleInput(client, trimmed);
    if (stash) sessionAttachments.set(session.id, stash);
  };

  const handleInput = (
    client: WebSocket,
    text: string,
    steer = false,
  ): void => {
    if (closing) {
      sendTo(client, { type: "error", message: "server is shutting down" });
      return;
    }
    const trimmed = text.trim();
    if (!trimmed) return;
    // Do not execute or queue a second mutation while compaction owns the
    // shared context. The user's prompt is echoed, but no provider is called.
    if (manualCompactionRunning) {
      broadcast({ type: "user_input", text: trimmed });
      sendTo(client, {
        type: "notice",
        message:
          "Wait for context compaction to finish before sending a message.",
      });
      return;
    }
    // Every tab sees the prompt, including viewer tabs that cannot send one.
    if (agentSwitchRunning) {
      fail(client, new Error("An agent switch is already in progress."));
      return;
    }
    broadcast({ type: "user_input", text: trimmed });
    if (turnRunning) {
      const attachments = sessionAttachments.get(session.id) ?? [];
      sessionAttachments.delete(session.id);
      const queued = appendAttachmentSuffix(trimmed, attachments);
      steeringQueue.push(queued);
      // Only the sender needs the pending row.
      sendTo(client, { type: "input_queued", text: trimmed, steer });
      return;
    }
    turnPromise = runTurn(trimmed).catch((err) => {
      fail(client, err);
    });
  };

  /**
   * Switch synchronously: a concurrent input after this call must start on
   * the new session, never on the outgoing one. The old log is flushed in the
   * background; every turn already flushed before turn_end.
   */
  const switchSession = (next: Session, fresh = false): void => {
    if (next.id === session.id) {
      // Re-opening the active session would drop the lock the server already
      // holds; ignore the no-op switch.
      next.releaseLock?.();
      return;
    }
    const previous = session;
    sessionAttachments.delete(previous.id);
    removeAttachmentDirectory(previous.id);
    adoptSession(next);
    // A switched session has no live context occupancy until its next turn;
    // the shared adoption helper dropped stale counters and subagent state.
    broadcast({
      type: "session_changed",
      sessionId: session.id,
      history: historyOf(session),
      goal: goalOf(session),
      contextDetails: options.runtime.getContextDetails?.(),
    });
    broadcast({ type: "sessions", sessions: listSessions() });
    if (fresh) {
      applyDefaultVariant();
    } else {
      void restoreSessionSelection(
        sessionSelectionFromEvents(next.events),
      ).catch((err) => {
        broadcast({
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      });
    }
    retireSessionQuietly(previous);
  };

  /**
   * Sessions are workspace-scoped: a browser in one workspace must never be
   * offered (or able to resume) another workspace's transcript.
   */
  const resumeSession = (
    id: string,
  ): { session: Session } | { error: string } => {
    if (!options.store) return { error: "sessions are disabled" };
    let next: Session | undefined;
    try {
      next = options.store.resume(id);
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (!next) return { error: `no session ${id}` };
    if (next.workspace !== workspace) {
      next.releaseLock?.();
      return { error: "session belongs to another workspace" };
    }
    return { session: next };
  };

  const createSessionIn = (path: string): Session =>
    options.store
      ? options.store.create(path, providerName)
      : new InMemorySession(randomUUID(), path, providerName);

  const newSession = (): Session => {
    // Trust-for-session is per conversation, matching the terminal.
    options.approvals.resetTrust?.();
    return createSessionIn(workspace);
  };

  // Approvals block the agent until a browser answers. The id matches the
  // answer; the turn id proves which waiting turn it belongs to.
  options.approvals.handler = (request: ApprovalRequest) =>
    new Promise<ApprovalDecision>((resolve) => {
      const id = randomUUID();
      const message: ServerMessage = {
        type: "approval_request",
        id,
        turnId: turnCounter,
        request: {
          command: request.command,
          cwd: request.cwd,
          timeoutMs: request.timeoutMs,
          sandboxed: request.sandboxed,
          tool: request.tool,
        },
      };
      pendingApprovals.set(id, { turnId: turnCounter, message, resolve });
      if (clients.size === 0) {
        // Nobody can answer; fail safe rather than strand the turn.
        pendingApprovals.delete(id);
        resolve("deny");
        return;
      }
      broadcast(message);
    });
  options.approvals.nonInteractive = false;

  const settleQuestion = (id: string, outcome: QuestionOutcome): boolean => {
    const pending = pendingQuestions.get(id);
    if (!pending) return false;
    pendingQuestions.delete(id);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
    pending.resolve(outcome);
    return true;
  };

  const cancelPendingQuestions = (message?: string): void => {
    for (const [id] of [...pendingQuestions]) {
      settleQuestion(id, {
        status: "cancelled",
        ...(message ? { message } : {}),
      });
      broadcast({ type: "question_resolved", id });
    }
  };

  /** Re-send a pending question to a newly controlling tab. */
  const sendPendingQuestions = (client: WebSocket): void => {
    if (controller !== client) return;
    for (const pending of pendingQuestions.values()) {
      if (pending.message.type === "question_request") {
        sendTo(client, pending.message);
      }
    }
  };

  const previousQuestionHandler = options.questions?.handler;
  const previousQuestionNonInteractive = options.questions?.nonInteractive;
  if (options.questions) {
    options.questions.nonInteractive = false;
    options.questions.handler = (request, signal) =>
      new Promise<QuestionOutcome>((resolve) => {
        const id = randomUUID();
        const message: ServerMessage = {
          type: "question_request",
          id,
          turnId: turnCounter,
          questions: request.questions,
        };
        const pending: PendingQuestion = {
          turnId: turnCounter,
          message,
          resolve,
          signal,
        };
        const onAbort = () => {
          if (!settleQuestion(id, { status: "cancelled" })) return;
          broadcast({ type: "question_resolved", id });
        };
        pending.onAbort = onAbort;
        pendingQuestions.set(id, pending);
        signal?.addEventListener("abort", onAbort, { once: true });

        if (controller) sendTo(controller, message);
        else {
          // No tab can answer. Cancel with a message so the model continues.
          settleQuestion(id, {
            status: "cancelled",
            message: "No browser is connected to answer questions.",
          });
        }
      });
  }

  const httpServer = createServer((req, res) => {
    void (async () => {
      if (!isAllowedRequest(req)) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("forbidden\n");
        return;
      }
      const url = parseRequestUrl(req, host);
      if (!url) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("bad request\n");
        return;
      }
      if (requestToken(req, url) !== token) {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("missing or invalid token\n");
        return;
      }
      if (url.pathname === "/diff") {
        sendJson(res, 200, workspaceDiff(workspace));
        return;
      }
      if (url.pathname === "/file" && req.method !== "PUT") {
        const relativePath = normalizedRelativePath(
          url.searchParams.get("path") ?? "",
        );
        const target = workspaceFileTarget(workspace, relativePath);
        if (!target) {
          sendText(res, 404, "not found\n");
          return;
        }
        if (target.size > WORKSPACE_FILE_MAX_BYTES) {
          sendText(res, 413, "file too large\n");
          return;
        }
        try {
          const bytes = await readFile(target.real);
          res.writeHead(200, {
            "content-type": fileContentType(target.ext),
            "content-length": bytes.length,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'",
            "x-file-revision": createHash("sha256").update(bytes).digest("hex"),
          });
          res.end(bytes);
        } catch {
          sendText(res, 404, "not found\n");
        }
        return;
      }
      if (url.pathname === "/file" && req.method === "PUT") {
        const relativePath = normalizedRelativePath(
          url.searchParams.get("path") ?? "",
        );
        const target = workspaceFileTarget(workspace, relativePath);
        if (!target) {
          req.resume();
          sendText(res, 404, "not found\n");
          return;
        }
        if (currentMode === "plan") {
          req.resume();
          sendText(res, 403, "plan mode does not allow file edits\n");
          return;
        }
        if (options.approvals.mode === "deny") {
          req.resume();
          sendText(res, 403, "file edits are not allowed for this viewer\n");
          return;
        }
        const writeHeader = req.headers["x-atom-lite-write-token"];
        if (typeof writeHeader !== "string" || writeHeader !== writeToken) {
          req.resume();
          sendText(res, 403, "file edits require the controlling tab\n");
          return;
        }
        const persona = options.runtime.getPersona();
        const invocation = permissionInvocation("edit", { path: relativePath });
        const permission = resolveToolPermission(
          persona?.permissions,
          "edit",
          invocation,
        );
        if (permission?.decision === "deny") {
          req.resume();
          sendText(res, 403, "persona permissions deny file edits\n");
          return;
        }
        if (permission?.decision === "ask") {
          const approved = await checkApproval(options.approvals, {
            command: `edit: ${relativePath}`,
            cwd: realpathSync(workspace),
            timeoutMs: 0,
            sandboxed: false,
            tool: "edit",
          });
          if (!approved.allowed) {
            req.resume();
            sendText(res, 403, "file edit approval was denied\n");
            return;
          }
        }
        let payload: unknown;
        try {
          payload = await readJsonBody(req, WORKSPACE_WRITE_BODY_MAX_BYTES);
        } catch (err) {
          req.resume();
          if (err instanceof RequestTooLargeError) {
            sendText(res, 413, "content too large\n");
          } else {
            sendText(res, 400, "malformed JSON body\n");
          }
          return;
        }
        if (
          !payload ||
          typeof payload !== "object" ||
          typeof (payload as { revision?: unknown }).revision !== "string" ||
          !/^[0-9a-f]{64}$/.test((payload as { revision: string }).revision) ||
          typeof (payload as { content?: unknown }).content !== "string"
        ) {
          sendText(res, 400, "revision and content are required\n");
          return;
        }
        const { revision, content } = payload as {
          revision: string;
          content: string;
        };
        const bytes = Buffer.from(content, "utf8");
        if (bytes.length > WORKSPACE_FILE_MAX_BYTES) {
          sendText(res, 413, "content too large\n");
          return;
        }
        try {
          const current = await readFile(target.real);
          if (createHash("sha256").update(current).digest("hex") !== revision) {
            sendText(res, 409, "file revision is stale\n");
            return;
          }
          writeFileSync(target.real, bytes);
        } catch {
          sendText(res, 404, "not found\n");
          return;
        }
        const result: WorkspaceFileWriteResult = {
          revision: createHash("sha256").update(bytes).digest("hex"),
        };
        sendJson(res, 200, result);
        return;
      }
      if (url.pathname === "/tree") {
        try {
          const listing = workspaceTree(
            workspace,
            url.searchParams.get("path") ?? "",
            url.searchParams.get("recursive") === "1" ||
              url.searchParams.get("recursive") === "true",
          );
          if (!listing) sendText(res, 404, "not found\n");
          else sendJson(res, 200, listing);
        } catch {
          sendText(res, 404, "not found\n");
        }
        return;
      }
      if (url.pathname === "/image") {
        const raw = url.searchParams.get("path") ?? "";
        let target = raw.trim();
        if (target === "~") target = homedir();
        else if (target.startsWith("~/"))
          target = join(homedir(), target.slice(2));
        const absolute = resolve(workspace, target);
        const type = MIME[extname(absolute).toLowerCase()] ?? "";
        if (!IMAGE_EXTENSIONS.has(extname(absolute).toLowerCase())) {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("not found\n");
          return;
        }
        try {
          // Resolve symlinks before the containment check: a link inside the
          // workspace must not become a read primitive for files outside it.
          const root = realpathSync(workspace);
          const real = realpathSync(absolute);
          if (real !== root && !real.startsWith(root + sep)) {
            res.writeHead(404, { "content-type": "text/plain" });
            res.end("not found\n");
            return;
          }
          if (statSync(real).size > WORKSPACE_FILE_MAX_BYTES) {
            res.writeHead(413, { "content-type": "text/plain" });
            res.end("file too large\n");
            return;
          }
          const bytes = await readFile(real);
          res.writeHead(200, {
            "content-type": type,
            "content-length": bytes.length,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'",
          });
          res.end(bytes);
        } catch {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("not found\n");
        }
        return;
      }

      if (url.pathname === "/media" && req.method === "GET") {
        const relativePath = normalizedRelativePath(
          url.searchParams.get("path") ?? "",
        );
        const found = workspaceMediaTarget(workspace, relativePath);
        if (!found) {
          sendText(res, 404, "not found\n");
          return;
        }
        if ("tooLarge" in found) {
          sendText(res, 413, "media too large\n");
          return;
        }
        const target = found.target;
        const { etag, lastModified } = mediaValidators(target);
        const headers: Record<string, string> = {
          "content-type": MIME[target.ext],
          "cache-control": "no-store",
          etag,
          "last-modified": lastModified,
          "accept-ranges": "bytes",
          "x-content-type-options": "nosniff",
          "content-security-policy": MEDIA_CONTENT_POLICY,
        };
        if (isNotModified(req, etag, lastModified)) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        const rangeHeader = req.headers.range;
        const ifRange = req.headers["if-range"];
        const range =
          rangeHeader !== undefined &&
          matchesIfRange(
            Array.isArray(ifRange) ? ifRange[0] : ifRange,
            etag,
            lastModified,
          )
            ? parseByteRange(rangeHeader, target.size)
            : undefined;
        if (range === "unsatisfiable") {
          res.writeHead(416, {
            "content-range": `bytes */${target.size}`,
            "accept-ranges": "bytes",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": MEDIA_CONTENT_POLICY,
          });
          res.end();
          return;
        }
        const offset = range?.start ?? 0;
        const length = range ? range.end - range.start + 1 : target.size;
        res.writeHead(range ? 206 : 200, {
          ...headers,
          "content-length": length,
          ...(range
            ? {
                "content-range": `bytes ${range.start}-${range.end}/${target.size}`,
              }
            : {}),
        });
        if (length === 0) {
          res.end();
          return;
        }
        const stream = createReadStream(target.real, {
          start: offset,
          end: offset + length - 1,
        });
        stream.on("error", () => res.destroy());
        stream.pipe(res);
        return;
      }
      if (url.pathname === "/download" && req.method === "GET") {
        const relativePath = normalizedRelativePath(
          url.searchParams.get("path") ?? "",
        );
        const target = relativePath
          ? workspaceDownloadTarget(workspace, relativePath)
          : null;
        if (!target) {
          sendText(res, 404, "not found\n");
          return;
        }
        if (target.size > WORKSPACE_MEDIA_MAX_BYTES) {
          sendText(res, 413, "file too large\n");
          return;
        }
        const filename = basename(relativePath).replace(/[^\x20-\x7e]/g, "_");
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${filename.replace(/["\\]/g, "_")}"`,
          "content-length": target.size,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
        });
        const stream = createReadStream(target.real);
        stream.on("error", () => res.destroy());
        stream.pipe(res);
        return;
      }

      if (url.pathname.startsWith("/engine/")) {
        const asset = engineAssetTarget(url.pathname);
        if (!asset) {
          sendText(res, 404, "not found\n");
          return;
        }
        try {
          const bytes = await readFile(asset.real);
          res.writeHead(200, {
            "content-type": MIME[asset.ext],
            "content-length": bytes.length,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'",
          });
          res.end(bytes);
        } catch {
          sendText(res, 404, "not found\n");
        }
        return;
      }

      const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const safeName =
        /^[A-Za-z0-9._-]+$/.test(name) ||
        /^(vendor|fonts)\/[A-Za-z0-9._-]+$/.test(name);
      if (!safeName) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found\n");
        return;
      }
      try {
        const isPage = name === "index.html";
        const contentType = MIME[extname(name)] ?? "application/octet-stream";
        if (!isPage) {
          const entry = await staticAsset(clientDir, name);
          const cacheHeaders: Record<string, string> = {
            "cache-control": STATIC_CACHE_CONTROL,
            etag: entry.etag,
            vary: "Accept-Encoding",
            "x-content-type-options": "nosniff",
          };
          const ifNoneMatch = req.headers["if-none-match"];
          if (ifNoneMatch && ifNoneMatchMatches(ifNoneMatch, entry.etag)) {
            res.writeHead(304, cacheHeaders);
            res.end();
            return;
          }
          const gzipped = acceptsGzip(req) && entry.gzip !== null;
          const payload = gzipped ? entry.gzip! : entry.body;
          res.writeHead(200, {
            ...cacheHeaders,
            "content-type": contentType,
            "content-length": payload.length,
            ...(gzipped ? { "content-encoding": "gzip" } : {}),
          });
          res.end(payload);
          return;
        }
        const file = await readFile(join(clientDir, name));
        // The page and every asset it pulls in must carry the token: the
        // browser cannot be trusted to keep a cookie, and the token is what
        // stops another page on this machine from driving the agent.
        const html = file
          .toString("utf8")
          .replaceAll(TOKEN_PLACEHOLDER, token)
          .replaceAll(THEME_PLACEHOLDER, theme)
          .replaceAll(THEME_NAME_PLACEHOLDER, themeName)
          .replace(/\b(src|href)="\/([^"?]+)"/g, `$1="/$2?token=${token}"`);
        const plain = Buffer.from(html, "utf8");
        const gzipped =
          acceptsGzip(req) && plain.length >= STATIC_GZIP_MIN_BYTES;
        const payload = gzipped ? gzipSync(plain) : plain;
        res.writeHead(200, {
          "content-type": contentType,
          "content-length": payload.length,
          "cache-control": "no-store",
          vary: "Accept-Encoding",
          "x-content-type-options": "nosniff",
          "set-cookie": `${COOKIE_NAME}=${token}; Path=/; SameSite=Strict`,
          ...(gzipped ? { "content-encoding": "gzip" } : {}),
        });
        res.end(payload);
      } catch {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found\n");
      }
    })().catch((err) => {
      console.error("web request failed:", err);
      if (res.writableEnded) return;
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain" });
      }
      res.end("internal error\n");
    });
  });

  // A socket the HTTP parser rejects is the peer's problem, never the server's.
  httpServer.on("clientError", (_err, socket) => {
    socket.destroy();
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: maxMessageBytes,
  });
  httpServer.on("upgrade", (req, socket, head) => {
    try {
      if (closing) {
        socket.destroy();
        return;
      }
      if (!isAllowedRequest(req)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      const url = parseRequestUrl(req, host);
      if (!url) {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }
      if (requestToken(req, url) !== token) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    } catch (err) {
      console.error("web upgrade failed:", err);
      if (!socket.destroyed) {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
      }
    }
  });

  const isController = (client: WebSocket): boolean =>
    controller === null || controller === client;

  /** Reject non-controlling tabs with the standard read-only error. */
  const requireController = (client: WebSocket): boolean => {
    if (isController(client)) return true;
    sendTo(client, {
      type: "error",
      message: "this tab is a read-only viewer",
    });
    return false;
  };

  /** Session switches race turns; refuse them until the turn ends. */
  const rejectWhileTurnRunning = (client: WebSocket): boolean => {
    if (turnRunning || manualCompactionRunning) {
      sendTo(client, {
        type: "error",
        message: manualCompactionRunning
          ? "Wait for context compaction to finish before changing the agent."
          : "cannot switch agent while a turn is running",
      });
      return true;
    }
    return false;
  };

  const switchSessionIfIdle = (
    client: WebSocket,
    pick: () => { session: Session } | { error: string },
    fresh = false,
  ): void => {
    if (!requireController(client)) return;
    if (rejectWhileTurnRunning(client)) return;
    const result = pick();
    if ("error" in result) {
      sendTo(client, { type: "error", message: result.error });
      return;
    }
    switchSession(result.session, fresh);
  };

  const handleBinaryFrame = (
    client: WebSocket,
    raw: WebSocket.RawData,
  ): void => {
    const frame = Array.isArray(raw)
      ? Buffer.concat(raw)
      : Buffer.isBuffer(raw)
        ? raw
        : Buffer.from(raw);
    if (frame.length < 8) {
      sendTerminalError(client, "binary input frame is too short");
      return;
    }
    if (frame[0] !== TERMINAL_INPUT_FRAME_INPUT) {
      sendTerminalError(client, "unsupported binary frame type");
      return;
    }
    const cols = frame.readUInt16BE(1);
    const rows = frame.readUInt16BE(3);
    if (cols < 1 || cols > 1000 || rows < 1 || rows > 1000) {
      sendTerminalError(
        client,
        "binary input needs cols and rows between 1 and 1000",
      );
      return;
    }
    const idLength = frame.readUInt16BE(5);
    if (idLength < 1 || idLength > 512 || 7 + idLength >= frame.length) {
      sendTerminalError(client, "binary input has an invalid shell id");
      return;
    }
    let id: string;
    try {
      id = new TextDecoder("utf-8", { fatal: true }).decode(
        frame.subarray(7, 7 + idLength),
      );
    } catch {
      sendTerminalError(client, "binary shell id must be valid utf-8");
      return;
    }
    const payload = frame.subarray(7 + idLength);
    if (payload.length === 0 || payload.length > TERMINAL_INPUT_MAX_BYTES) {
      sendTerminalError(client, "binary input payload is out of bounds");
      return;
    }
    let data: string;
    try {
      data = new TextDecoder("utf-8", { fatal: true }).decode(payload);
    } catch {
      sendTerminalError(client, "binary input payload must be valid utf-8");
      return;
    }
    const session = controllableTerminal(client, id);
    if (!session) return;
    if (cols !== session.cols || rows !== session.rows) {
      sendTerminalError(
        client,
        "input size does not match the canonical terminal size",
        id,
      );
      return;
    }
    writeTerminalInput(client, session, data);
  };

  const handleClientMessage = (
    client: WebSocket,
    message: ClientMessage,
  ): void => {
    if (closing) {
      sendTo(client, { type: "error", message: "server is shutting down" });
      return;
    }
    switch (message.type) {
      case "input":
        if (!requireController(client)) return;
        handleInput(client, message.text, message.steer === true);
        return;
      case "recall_input":
        if (!requireController(client)) return;
        if (manualCompactionRunning) {
          sendTo(client, {
            type: "error",
            message:
              "Wait for context compaction to finish before recalling input.",
          });
          return;
        }
        recallInput(client, message.text);
        return;
      case "edit_last_prompt":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        void editLastPrompt(client, message.text).catch((err) =>
          fail(client, err),
        );
        return;
      case "approval": {
        if (!requireController(client)) return;
        const pending = pendingApprovals.get(message.id);
        if (!pending) return;
        if (message.turnId !== undefined && message.turnId !== pending.turnId) {
          sendTo(client, {
            type: "error",
            message: "approval does not match the waiting turn",
          });
          return;
        }
        pendingApprovals.delete(message.id);
        pending.resolve(message.decision);
        return;
      }
      case "question_response": {
        if (!requireController(client)) return;
        const pending = pendingQuestions.get(message.id);
        if (!pending || pending.message.type !== "question_request") return;
        const answers = pending.message.questions.map((_, index) => {
          const raw = message.answers[index];
          if (!Array.isArray(raw)) return [];
          return raw
            .filter((item) => typeof item === "string")
            .map((item) => item.trim().slice(0, 4000))
            .filter(Boolean);
        });
        if (settleQuestion(message.id, { status: "answered", answers })) {
          broadcast({ type: "question_resolved", id: message.id });
        }
        return;
      }
      case "question_dismiss":
        if (!requireController(client)) return;
        if (settleQuestion(message.id, { status: "cancelled" })) {
          broadcast({ type: "question_resolved", id: message.id });
        }
        return;
      case "stop":
        if (!requireController(client)) return;
        if (!turnRunning || !activeAbort) return;
        broadcast({ type: "turn_stopping" });
        // A tool blocked on an approval would otherwise keep the turn alive
        // after the abort; deny it so the runtime can unwind.
        denyPendingApprovals();
        activeAbort.abort();
        return;
      case "list_subagents":
        sendTo(client, {
          type: "subagents",
          subagents: options.subagents?.list() ?? [],
          sessionId: session.id,
        });
        return;
      case "list_subagent_transcript":
        sendTranscript(client, message.taskId);
        return;
      case "stop_subagent":
        if (!requireController(client)) return;
        if (!options.subagents?.cancel(message.id)) {
          sendTo(client, {
            type: "error",
            message: `TASK_NOT_FOUND: no subagent "${message.id}"`,
          });
          return;
        }
        broadcastSubagents();
        return;
      case "stop_subagents":
        if (!requireController(client)) return;
        options.subagents?.cancelSubagents();
        broadcastSubagents();
        return;
      case "compact": {
        if (!requireController(client)) return;
        if (turnRunning || manualCompactionRunning) {
          sendTo(client, {
            type: "notice",
            message: manualCompactionRunning
              ? "Context compaction is already running."
              : "Wait for the current turn to finish before compacting.",
          });
          return;
        }
        // Take the guard before the first await; session switches and input are
        // rejected while the summarizer is mutating context state.
        manualCompactionRunning = true;
        const targetSession = session;
        void (async () => {
          try {
            const summary = await options.runtime.compactSession(
              targetSession,
              message.focus,
            );
            await targetSession.flush?.();
            const outcome = options.runtime.getLastCompactionOutcome() ?? {
              status: summary ? "success" : "failed",
              reason: summary
                ? undefined
                : "Summarization failed. Please try again.",
            };
            if (outcome.status === "failed") {
              throw new Error(outcome.reason ?? "Compaction failed.");
            }
            broadcast({
              type: "notice",
              message: summary
                ? "Context compacted."
                : "Nothing to compact yet.",
            });
          } catch (err) {
            fail(client, err);
          } finally {
            manualCompactionRunning = false;
          }
        })();
        return;
      }
      case "list_sessions":
        sendTo(client, { type: "sessions", sessions: listSessions() });
        return;
      case "new_session":
        switchSessionIfIdle(client, () => ({ session: newSession() }), true);
        return;
      case "resume_session":
        switchSessionIfIdle(client, () => resumeSession(message.id));
        return;
      case "rename_session":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        void renameSession(message.id, message.title).catch((err) =>
          fail(client, err),
        );
        return;
      case "delete_session":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        void deleteSession(message.id).catch((err) => fail(client, err));
        return;
      case "export_session": {
        try {
          const content = renderTranscript(
            {
              id: session.id,
              title: sessionTitleFromEvents(session.events),
              workspace,
              provider: providerName,
              messages: session.messages,
              events: session.events,
            },
            { format: message.format, redact: true },
          );
          const safeId = session.id.replace(/[^A-Za-z0-9._-]+/g, "_");
          sendTo(client, {
            type: "export",
            format: message.format,
            filename: `atom-lite-${safeId}.${message.format}`,
            content,
          });
        } catch (err) {
          fail(client, err);
        }
        return;
      }
      case "switch_model":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        void switchModel(message.provider, message.model).catch((err) =>
          fail(client, err),
        );
        return;
      case "list_providers":
        sendTo(client, {
          type: "providers",
          providers: options.providers?.() ?? [],
        });
        return;
      case "connect_provider":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        void connectProvider(message.id, message.apiKey).catch((err) =>
          fail(client, err),
        );
        return;
      case "list_agents":
        sendTo(client, {
          type: "agents",
          agents: agentList(),
          active: activeAgent,
        });
        return;
      case "switch_agent":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        void switchAgent(message.name).catch((err) => fail(client, err));
        return;
      case "browse_directory":
        if (!requireController(client)) return;
        void (async () => {
          try {
            sendTo(client, {
              type: "directory",
              listing: browseDirectory(message.path),
            });
          } catch (err) {
            fail(client, err);
          }
        })();
        return;
      case "pick_workspace":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        if (pickingWorkspace) {
          sendTo(client, {
            type: "error",
            message: "A folder picker is already open.",
          });
          return;
        }
        pickingWorkspace = true;
        void (async () => {
          try {
            const picked = await (
              options.pickDirectory ?? pickNativeDirectory
            )();
            if (!picked) {
              sendTo(client, { type: "workspace_pick_cancelled" });
              return;
            }
            if (turnRunning || manualCompactionRunning) {
              fail(
                client,
                new Error("Wait for the active turn or compaction to finish."),
              );
              return;
            }
            await switchWorkspace(picked);
          } catch (err) {
            fail(client, err);
          } finally {
            pickingWorkspace = false;
          }
        })();
        return;
      case "switch_workspace":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        void switchWorkspace(message.path).catch((err) => fail(client, err));
        return;
      case "set_variant":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        try {
          setRuntimeVariant(message.variant);
        } catch (err) {
          fail(client, err);
        }
        return;
      case "set_effort":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        try {
          setRuntimeVariant(legacyEffortVariant(message.effort));
        } catch (err) {
          fail(client, err);
        }
        return;
      case "set_mode":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        try {
          setRuntimeMode(message.mode);
        } catch (err) {
          fail(client, err);
        }
        return;
      case "rewrite_prompt": {
        if (!requireController(client)) return;
        const rewrite = options.rewritePrompt;
        if (!rewrite) {
          sendTo(client, {
            type: "prompt_rewrite_failed",
            draft: message.draft,
            message: "prompt rewrite is not configured",
          });
          return;
        }
        const draft = message.draft;
        void (async () => {
          try {
            const text = await rewrite(draft);
            sendTo(client, { type: "prompt_rewritten", draft, text });
          } catch (err) {
            sendTo(client, {
              type: "prompt_rewrite_failed",
              draft,
              message: `prompt rewrite failed: ${errorText(err)}`,
            });
          }
        })();
        return;
      }
      case "btw": {
        if (!requireController(client)) return;
        if (pendingBtw.has(message.id)) {
          sendTo(client, {
            type: "btw_error",
            id: message.id,
            question: message.question,
            message: "btw request id already in use",
          });
          return;
        }
        const abortController = new AbortController();
        const question = message.question;
        pendingBtw.set(message.id, { client, controller: abortController });
        void (async () => {
          try {
            const answer = await options.runtime.generate(
              buildBtwPrompt(question),
              session,
              abortController.signal,
            );
            if (abortController.signal.aborted) return;
            sendTo(client, {
              type: "btw_answer",
              id: message.id,
              question,
              answer,
            });
          } catch (err) {
            if (abortController.signal.aborted) return;
            sendTo(client, {
              type: "btw_error",
              id: message.id,
              question,
              message: `btw failed: ${errorText(err)}`,
            });
          } finally {
            if (pendingBtw.get(message.id)?.controller === abortController) {
              pendingBtw.delete(message.id);
            }
          }
        })();
        return;
      }
      case "cancel_btw": {
        if (!requireController(client)) return;
        const pending = pendingBtw.get(message.id);
        if (!pending || pending.client !== client) return;
        pendingBtw.delete(message.id);
        pending.controller.abort();
        return;
      }
      case "set_goal": {
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        options.runtime.setGoal(message.statement, session);
        const statement = message.statement.trim();
        if (statement && !turnRunning) {
          broadcast({ type: "user_input", text: statement });
          turnPromise = runTurn(statement).catch((err) => {
            fail(client, err);
          });
        }
        return;
      }
      case "set_goal_criteria":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        options.runtime.setGoalCriteria(message.criteria, session);
        return;
      case "set_goal_constraints":
        if (!requireController(client)) return;
        if (rejectWhileTurnRunning(client)) return;
        options.runtime.setGoalConstraints(message.constraints, session);
        return;
      case "goal_action":
        if (!requireController(client)) return;
        if (message.action === "complete") {
          if (rejectWhileTurnRunning(client)) return;
          const result = options.runtime.completeGoal(undefined, session, {
            force: message.force === true,
          });
          if (!result.ok) {
            sendTo(client, {
              type: "error",
              message:
                "goal not complete: unmet criteria: " + result.unmet.join("; "),
            });
          }
        } else if (message.action === "pause") {
          const before = goalOf(session);
          const paused = options.runtime.pauseGoal(session);
          if (!before || !paused) {
            sendTo(client, { type: "error", message: "no goal set" });
          } else if (paused.status === "paused") {
            broadcast({
              type: "notice",
              message:
                before.status === "paused"
                  ? "Goal already paused"
                  : turnRunning
                    ? "Goal paused; stopping after the current step"
                    : "Goal paused",
            });
          } else {
            broadcast({
              type: "notice",
              message: `Goal not paused (status: ${paused.status})`,
            });
          }
        } else if (message.action === "resume") {
          if (manualCompactionRunning) {
            sendTo(client, {
              type: "error",
              message:
                "Wait for context compaction to finish before resuming a goal.",
            });
            return;
          }
          const before = goalOf(session);
          options.runtime.resumeGoal(session);
          if (before?.status === "paused") {
            broadcast({ type: "notice", message: "Goal resumed" });
          } else if (before?.review?.state === "exhausted") {
            broadcast({ type: "notice", message: "Goal review rearmed" });
          } else {
            broadcast({ type: "notice", message: "Goal not paused" });
          }
          if (
            (before?.status === "paused" ||
              before?.review?.state === "exhausted") &&
            !turnRunning
          ) {
            broadcast({ type: "user_input", text: "continue" });
            turnPromise = runTurn("continue").catch((err) => {
              fail(client, err);
            });
          }
        } else {
          if (rejectWhileTurnRunning(client)) return;
          options.runtime.clearGoal(session);
        }
        return;
      case "refresh_models":
        if (!requireController(client)) return;
        void refreshModels().catch((err) => fail(client, err));
        return;
      case "attach_file":
        if (!requireController(client)) return;
        try {
          const attachment = attachFile(
            message.id,
            message.name,
            message.mime,
            message.data,
          );
          sendTo(client, { type: "attachment", ...attachment });
        } catch (err) {
          fail(client, err);
        }
        return;
      case "remove_attachment":
        if (!requireController(client)) return;
        try {
          removeAttachment(message.path);
        } catch (err) {
          fail(client, err);
        }
        return;
      case "list_skills":
        try {
          sendTo(client, {
            type: "skills",
            skills: options.skills?.(workspace) ?? [],
          });
        } catch (err) {
          fail(client, err);
        }
        return;
      case "list_mcp":
        try {
          sendTo(client, {
            type: "mcp",
            servers: options.mcpStatus?.() ?? [],
          });
        } catch (err) {
          fail(client, err);
        }
        return;
      case "set_mcp_enabled":
        if (!requireController(client)) return;
        if (turnRunning || manualCompactionRunning) {
          sendTo(client, {
            type: "error",
            message: manualCompactionRunning
              ? "Wait for context compaction to finish before changing MCP servers."
              : "cannot change MCP servers while a turn is running",
          });
          return;
        }
        void (async () => {
          try {
            if (!options.setMcpEnabled) {
              throw new Error("MCP switching is disabled");
            }
            await options.setMcpEnabled(message.name, message.enabled);
            broadcast({
              type: "mcp",
              servers: options.mcpStatus?.() ?? [],
            });
          } catch (err) {
            fail(client, err);
          }
        })();
        return;
      case "list_tools":
        try {
          sendTo(client, {
            type: "tools",
            ...(options.toolsStatus?.() ?? {
              entries: [],
              disabledCount: 0,
            }),
          });
        } catch (err) {
          fail(client, err);
        }
        return;
      case "set_tool_enabled":
        if (!requireController(client)) return;
        if (turnRunning || manualCompactionRunning) {
          sendTo(client, {
            type: "error",
            message: manualCompactionRunning
              ? "Wait for context compaction to finish before changing tools."
              : "cannot change tools while a turn is running",
          });
          return;
        }
        void (async () => {
          try {
            if (!options.setToolEnabled) {
              throw new Error("tool switching is disabled");
            }
            const snapshot = await options.setToolEnabled(
              message.name,
              message.enabled,
            );
            broadcast({ type: "tools", ...snapshot });
          } catch (err) {
            fail(client, err);
          }
        })();
        return;
      case "terminal_open":
        if (!requireController(client)) return;
        void startTerminal(
          client,
          message.id,
          message.cols,
          message.rows,
        ).catch((err) => fail(client, err));
        return;
      case "terminal_input": {
        const session = controllableTerminal(client, message.id);
        if (session) writeTerminalInput(client, session, message.data);
        return;
      }
      case "terminal_resize": {
        const session = controllableTerminal(client, message.id);
        if (!session) return;
        try {
          session.process.resize(message.cols, message.rows);
          session.cols = message.cols;
          session.rows = message.rows;
          sendToAttachments(session, {
            type: "terminal_resized",
            id: session.id,
            cols: message.cols,
            rows: message.rows,
          });
        } catch (err) {
          fail(client, err);
        }
        return;
      }
      case "terminal_close": {
        const session = controllableTerminal(client, message.id);
        if (session) terminateTerminal(session);
        return;
      }
      case "terminal_attach":
        attachTerminal(
          client,
          message.id,
          message.attachmentId,
          message.cursor,
        );
        return;
      case "terminal_detach":
        detachTerminal(client, message.id, message.attachmentId);
        return;
      case "terminal_takeover":
        takeoverTerminal(client, message.id, message.attachmentId);
        return;
    }
  };

  wss.on("connection", (ws: WebSocket) => {
    if (closing || clients.size >= maxClients) {
      ws.close(1013, "server is not accepting connections");
      return;
    }
    // A malformed or oversized frame is a socket-level error; it must not
    // become an uncaught exception that takes the server down.
    ws.on("error", () => {});
    clients.add(ws);
    if (!controller) {
      controller = ws;
      rotateWriteToken();
    }
    cancelApprovalFailSafe();
    sendTo(ws, {
      type: "hello",
      sessionId: session.id,
      provider: providerName,
      model: currentModel,
      workspace,
      models,
      mode: currentMode,
      variant: currentVariant,
      effort: currentVariant,
      agent: activeAgent,
      agents: agentList(),
      readOnly: controller !== ws,
      ...(controller === ws ? { writeToken } : {}),
      nativePicker: !isAndroid(),
      history: visibleHistory(),
      context: options.runtime.getContextUsage(),
      contextDetails: options.runtime.getContextDetails?.(),
      compacting: manualCompactionRunning,
      goal: goalOf(session),
    });
    if (turnRunning) {
      // Rebuild the in-flight turn, which is not in the session history until
      // it completes. Sent immediately after hello, before any live event.
      sendTo(ws, {
        type: "replay",
        turnId: turnCounter,
        prompts: turnPrompts(),
        events: turnEvents,
        truncated: replayTruncated,
      });
    }
    const initialSubagents = options.subagents?.list() ?? [];
    sendTo(ws, {
      type: "subagents",
      subagents: initialSubagents,
    });
    for (const view of initialSubagents) sendTranscript(ws, view.id);
    // A prompt that was pending when the previous client dropped is handed
    // to whoever controls the session now.
    sendPendingApprovals(ws);
    sendPendingQuestions(ws);

    ws.on("message", (data, isBinary) => {
      try {
        if (isBinary) {
          handleBinaryFrame(ws, data);
          return;
        }
        const parsed = parseClientMessage(data.toString());
        if ("error" in parsed) {
          sendTo(ws, { type: "error", message: parsed.error });
          return;
        }
        handleClientMessage(ws, parsed.message);
      } catch (err) {
        fail(ws, err);
      }
    });

    ws.on("close", () => {
      for (const [id, pending] of pendingBtw) {
        if (pending.client !== ws) continue;
        pendingBtw.delete(id);
        pending.controller.abort();
      }
      detachSocket(ws);
      clients.delete(ws);
      if (controller === ws) {
        controller = [...clients][0] ?? null;
        rotateWriteToken();
        for (const client of clients) {
          sendTo(client, {
            type: "control",
            readOnly: controller !== client,
            ...(controller === client ? { writeToken } : {}),
          });
        }
        // The new controller must be able to answer a request that was still
        // pending when control moved.
        if (controller) {
          sendPendingApprovals(controller);
          sendPendingQuestions(controller);
        }
      }
      if (clients.size === 0) {
        scheduleApprovalFailSafe();
        cancelPendingQuestions("No browser is connected to answer questions.");
      }
    });
  });

  const port = await listenWithFallback(httpServer, host, options.port ?? 0);
  // Presence heartbeat for long-running servers: the client checks the UTC
  // day itself, so an hourly tick is enough and stays out of turn handling.
  const heartbeatTimer = setInterval(
    () => options.runtime.maybeTelemetryHeartbeat?.(),
    60 * 60 * 1000,
  );
  heartbeatTimer.unref?.();
  const url = `http://${localHost}:${port}/?token=${token}`;
  const wsUrl = `ws://${localHost}:${port}/?token=${token}`;

  if (options.openBrowser) {
    void openBrowser(url);
  }

  return {
    url,
    wsUrl,
    port,
    token,
    close: () => {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        closing = true;
        clearInterval(heartbeatTimer);
        unsubscribeSubagents?.();
        unsubscribeTranscriptEvents?.();
        if (pendingTerminalOpens.size > 0) {
          await Promise.allSettled([...pendingTerminalOpens]);
        }
        const sessions = [...terminals.values()].filter(
          (session) => !session.finished,
        );
        for (const session of sessions) {
          terminateTerminal(session);
        }
        if (sessions.length > 0) {
          await Promise.race([
            Promise.all(sessions.map((session) => session.exited)),
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 2_000);
              timer.unref?.();
            }),
          ]);
        }
        const httpClosed = new Promise<void>((resolve) =>
          httpServer.close(() => resolve()),
        );

        // Cancel the turn before closing sockets so its final writes flush and
        // the session log stays resumable. A turn that ignores the signal is
        // bounded by a short shutdown timeout rather than blocking exit.
        activeAbort?.abort();
        for (const pending of pendingBtw.values()) {
          pending.controller.abort();
        }
        pendingBtw.clear();
        // A tool may be blocked on an approval or question; settle both so
        // the turn can unwind instead of waiting for the shutdown timeout.
        denyPendingApprovals();
        cancelPendingQuestions("The server is shutting down.");
        if (turnPromise) {
          await Promise.race([
            turnPromise.catch(() => {}),
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 5_000);
              timer.unref?.();
            }),
          ]);
        }

        const closingClients = [...clients];
        for (const client of closingClients) {
          try {
            client.close();
          } catch {
            // best effort
          }
        }
        clients.clear();
        const forceClose = setTimeout(() => {
          for (const client of closingClients) {
            try {
              client.terminate();
            } catch {
              // already gone
            }
          }
        }, 250);
        forceClose.unref?.();

        if (approvalTimer) {
          clearTimeout(approvalTimer);
          approvalTimer = undefined;
        }
        denyPendingApprovals();
        if (options.questions) {
          options.questions.handler = previousQuestionHandler;
          options.questions.nonInteractive =
            previousQuestionNonInteractive ?? true;
        }
        options.runtime.setEventSink(undefined);
        wss.close();
        await httpClosed;
        await session.flush?.();
        session.releaseLock?.();
      })();
      return closePromise;
    },
  };
}

/**
 * Listen on the requested port, walking forward when it is taken. A busy
 * port is not an error: the next free one is used and reported.
 */
async function listenWithFallback(
  server: Server,
  host: string,
  requestedPort: number,
): Promise<number> {
  const maxAttempts = requestedPort > 0 ? 20 : 1;
  let attempt = 0;
  for (;;) {
    const port = requestedPort + attempt;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server.removeListener("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
      const address = server.address();
      return typeof address === "object" && address ? address.port : port;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EADDRINUSE" || attempt + 1 >= maxAttempts) throw err;
      attempt++;
    }
  }
}

/** Best-effort browser launch; failure is not an error for the server. */
async function openBrowser(url: string): Promise<void> {
  const { spawn } = await import("node:child_process");
  const command =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // best effort
  }
}
