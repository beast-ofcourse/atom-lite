import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  createReadStream,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { LOGIN_COOKIE } from "../service/protocol.js";
import type { AuthorizedRequest, WebSurfaceHandler } from "./interfaces.js";
import type {
  WorkspaceDiff,
  WorkspaceDiffEntry,
  WorkspaceDiffHunk,
  WorkspaceFileWriteResult,
  WorkspaceTreeEntry,
  WorkspaceTreeListing,
} from "./protocol.js";

export interface WebSurfaceOptions {
  /** Fallback workspace directory when `?workspace=` is omitted or empty. */
  defaultWorkspace: () => string;
  /** Initial web colour mode (`"light"` or `"dark"`, defaults to `"dark"`). */
  theme?: "light" | "dark";
  /** Initial web colour theme family id (defaults to `"atom"`). */
  themeName?: string;
  /** Static `web/` asset directory override (defaults to packaged `web/`). */
  webDir?: string;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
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

const MEDIA_EXTENSIONS = new Set(
  Object.keys(MIME).filter(
    (ext) => MIME[ext].startsWith("video/") || MIME[ext].startsWith("audio/"),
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

/** Binary preview formats allowed in `GET /file` but rejected for text `PUT /file`. */
const BINARY_PREVIEW_EXTENSIONS = new Set([
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".bmp",
]);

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

const TOKEN_PLACEHOLDER = "__ATOM_LITE_TOKEN__";
const THEME_PLACEHOLDER = "__ATOM_LITE_THEME__";
const THEME_NAME_PLACEHOLDER = "__ATOM_LITE_THEME_NAME__";

// Static client assets are immutable per server run but revalidated every
// load: a strong content ETag turns a reload into 304s, and gzip (memoized
// per file) cuts the first-load transfer by roughly two thirds. The index
// page stays no-store because it embeds the per-request page token and theme.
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
const MEDIA_CONTENT_POLICY =
  "default-src 'none'; img-src 'self'; media-src 'self'; sandbox";

const WORKSPACE_PATH_MAX_LENGTH = 4096;
const WORKSPACE_FILE_MAX_BYTES = 20 * 1024 * 1024;
const WORKSPACE_MEDIA_MAX_BYTES = 256 * 1024 * 1024;
const ENGINE_ASSET_MAX_BYTES = 64 * 1024 * 1024;
const WORKSPACE_TREE_MAX_ENTRIES = 500;
const WORKSPACE_TREE_MAX_NODES = 5_000;
const WORKSPACE_DIFF_MAX_FILES = 200;
const WORKSPACE_DIFF_MAX_LINES = 20_000;
const WORKSPACE_WRITE_BODY_MAX_BYTES = WORKSPACE_FILE_MAX_BYTES + 65_536;
const BINARY_SNIFF_BYTES = 8192;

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

function defaultWebDir(): string {
  return fileURLToPath(new URL("../../web/", import.meta.url));
}

interface StaticAssetEntry {
  mtimeMs: number;
  size: number;
  body: Buffer;
  etag: string;
  gzip: Buffer | null;
}

function acceptsGzip(req: IncomingMessage): boolean {
  return /\bgzip\b/i.test(req.headers["accept-encoding"] ?? "");
}

function ifNoneMatchMatches(header: string, etag: string): boolean {
  return header
    .split(",")
    .map((part) => part.trim().replace(/^W\//i, ""))
    .some((part) => part === "*" || part === etag);
}

function isWithinRoot(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return candidate.startsWith(prefix);
}

function normalizedRelativePath(raw: string): string {
  if (/^\/+$/.test(raw)) return "/";
  return raw.replace(/^\.\//, "").replace(/\/+$/, "");
}

/**
 * Resolve `relativePath` inside `workspace` with strict lexical and symlink
 * containment. Escapes (lexical `..`, absolute paths outside root, symlinks
 * resolving outside root, null bytes, overlong paths) return `status: 403`;
 * genuinely missing paths inside the workspace return `status: 404`.
 */
function resolveContainedPath(
  workspace: string,
  relativePath: string,
):
  | { ok: true; root: string; absolute: string; real: string }
  | { ok: false; status: 403 | 404 } {
  if (
    relativePath.length > WORKSPACE_PATH_MAX_LENGTH ||
    relativePath.includes("\0")
  ) {
    return { ok: false, status: 403 };
  }
  let root: string;
  try {
    root = realpathSync(workspace);
  } catch {
    return { ok: false, status: 404 };
  }
  const absolute = resolve(root, relativePath || ".");
  if (!isWithinRoot(root, absolute)) {
    return { ok: false, status: 403 };
  }
  try {
    const real = realpathSync(absolute);
    if (!isWithinRoot(root, real)) {
      return { ok: false, status: 403 };
    }
    return { ok: true, root, absolute, real };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EACCES" || code === "EPERM") {
      return { ok: false, status: 403 };
    }
    // Check whether the missing path traverses a symlink (dangling or live)
    // whose target escapes the workspace root.
    if (hasEscapingSymlinkAncestor(root, absolute)) {
      return { ok: false, status: 403 };
    }
    return { ok: false, status: 404 };
  }
}

function hasEscapingSymlinkAncestor(root: string, absolute: string): boolean {
  let probe = absolute;
  while (probe !== root && isWithinRoot(root, probe)) {
    try {
      const info = lstatSync(probe);
      if (info.isSymbolicLink()) {
        try {
          const resolved = realpathSync(probe);
          if (!isWithinRoot(root, resolved)) return true;
        } catch {
          const linkTarget = resolve(dirname(probe), readlinkSync(probe));
          if (!isWithinRoot(root, linkTarget)) return true;
        }
      }
    } catch {
      // Segment does not exist; continue walking up toward root.
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return false;
}

function containedRealPath(root: string, absolute: string): string | null {
  try {
    const real = realpathSync(absolute);
    return isWithinRoot(root, real) ? real : null;
  } catch {
    return null;
  }
}

class RequestTooLargeError extends Error {}

async function readJsonBody(
  req: IncomingMessage,
  limit: number,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        req.pause();
        finish(() => reject(new RequestTooLargeError()));
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => {
      finish(() => {
        try {
          resolvePromise(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(new SyntaxError("invalid JSON"));
        }
      });
    });
    req.on("error", (err) => finish(() => reject(err)));
  });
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

function fileExtensionFor(relativePath: string): string {
  const name = basename(relativePath).toLowerCase();
  return (
    extname(relativePath).toLowerCase() || (name.startsWith(".") ? name : "")
  );
}

function fileContentType(ext: string): string {
  if (ext === ".html" || ext === ".htm" || ext === ".svg") {
    return "text/plain; charset=utf-8";
  }
  return MIME[ext] ?? "text/plain; charset=utf-8";
}

function serializeJsString(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function renderIndexHtml(
  template: string,
  pageToken: string,
  theme: "light" | "dark",
  themeName: string,
): string {
  const jsLiteralToken = serializeJsString(pageToken);
  const encodedToken = encodeURIComponent(pageToken);
  return template.replace(
    /\b(src|href)="\/([^"?]+)"|"__ATOM_LITE_TOKEN__"|__ATOM_LITE_TOKEN__|__ATOM_LITE_THEME_NAME__|__ATOM_LITE_THEME__/g,
    (match, attr?: string, assetPath?: string) => {
      if (attr && assetPath !== undefined) {
        return `${attr}="/${assetPath}?token=${encodedToken}"`;
      }
      if (match === `"${TOKEN_PLACEHOLDER}"`) return jsLiteralToken;
      if (match === TOKEN_PLACEHOLDER) return encodedToken;
      if (match === THEME_NAME_PLACEHOLDER) return themeName;
      if (match === THEME_PLACEHOLDER) return theme;
      return match;
    },
  );
}

function resolveRequestWorkspace(
  url: URL,
  defaultWorkspace: () => string,
): { ok: true; workspace: string } | { ok: false; raw: string } {
  const raw = url.searchParams.get("workspace");
  if (raw === null || raw === "") {
    return { ok: true, workspace: defaultWorkspace() };
  }
  if (!isAbsolute(raw) || raw.includes("\0")) {
    return { ok: false, raw };
  }
  try {
    const resolved = realpathSync(raw);
    if (!statSync(resolved).isDirectory()) {
      return { ok: false, raw };
    }
    return { ok: true, workspace: resolved };
  } catch {
    return { ok: false, raw };
  }
}

interface MediaTarget {
  real: string;
  ext: string;
  size: number;
  mtimeMs: number;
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

function workspaceDiff(workspace: string, pathFilter?: string): WorkspaceDiff {
  try {
    if (!statSync(workspace).isDirectory()) {
      return { entries: [], truncated: false };
    }
  } catch {
    return { entries: [], truncated: false };
  }
  const env = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
  };
  const baseArgs = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
  const pathArgs = pathFilter ? [pathFilter] : [];
  let result = spawnSync("git", [...baseArgs, "HEAD", "--", ...pathArgs], {
    cwd: workspace,
    encoding: "utf8",
    env,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0 && !result.stdout) {
    const fallback = spawnSync("git", [...baseArgs, "--", ...pathArgs], {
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
  maxDepth: number,
):
  | { ok: true; listing: WorkspaceTreeListing }
  | { ok: false; status: 403 | 404 } {
  const resolved = resolveContainedPath(
    rootPath,
    normalizedRelativePath(requested),
  );
  if (!resolved.ok) return resolved;

  const { root, real: start } = resolved;
  let startInfo;
  try {
    startInfo = statSync(start);
  } catch {
    return { ok: false, status: 404 };
  }
  if (!startInfo.isDirectory()) return { ok: false, status: 404 };

  const path = relative(root, start).split(sep).join("/");
  const entries: WorkspaceTreeEntry[] = [];
  const queue = [{ dir: start, path, depth: 0 }];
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
      if (
        child.type === "dir" &&
        !child.symlink &&
        level.depth + 1 < maxDepth
      ) {
        queue.push({
          dir: child.real,
          path: child.path,
          depth: level.depth + 1,
        });
      }
    }
  }
  return {
    ok: true,
    listing: {
      path,
      parent: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null,
      entries,
      truncated,
    },
  };
}

function resolveTreeMaxDepth(url: URL): number {
  const rawRecursive = url.searchParams.get("recursive");
  const recursiveExplicitFalse =
    rawRecursive === "0" || rawRecursive === "false";
  const recursive = rawRecursive === "1" || rawRecursive === "true";
  const rawDepth = url.searchParams.get("depth");
  if (rawDepth !== null && rawDepth !== "") {
    const parsed = Number(rawDepth);
    if (Number.isInteger(parsed) && parsed >= 1) {
      return recursiveExplicitFalse ? 1 : parsed;
    }
  }
  return recursive ? Number.POSITIVE_INFINITY : 1;
}

/**
 * Create the daemon's Web UI static asset, engine asset, and workspace file
 * surface handler. Returns `true` when the request was handled and `false`
 * when the path does not belong to the web surface.
 */
export function createWebSurface(
  options: WebSurfaceOptions,
): WebSurfaceHandler {
  const clientDir = options.webDir ?? defaultWebDir();
  const theme: "light" | "dark" = options.theme === "light" ? "light" : "dark";
  const themeName =
    options.themeName && /^[a-z0-9-]+$/.test(options.themeName)
      ? options.themeName
      : "atom";
  const staticAssetCache = new Map<string, StaticAssetEntry>();

  const loadStaticAsset = async (
    filePath: string,
    name: string,
  ): Promise<StaticAssetEntry> => {
    const stat = statSync(filePath);
    const cached = staticAssetCache.get(filePath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return cached;
    }
    const body = await readFile(filePath);
    const entry: StaticAssetEntry = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      body,
      etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`,
      gzip:
        COMPRESSIBLE_EXTENSIONS.has(extname(name).toLowerCase()) &&
        body.length >= STATIC_GZIP_MIN_BYTES
          ? gzipSync(body)
          : null,
    };
    staticAssetCache.set(filePath, entry);
    return entry;
  };

  return async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    auth: AuthorizedRequest,
  ): Promise<boolean> => {
    const method = req.method ?? "GET";

    if (url.pathname === "/diff" && method === "GET") {
      const ws = resolveRequestWorkspace(url, options.defaultWorkspace);
      if (!ws.ok) {
        sendText(res, 400, `workspace does not exist: ${ws.raw}\n`);
        return true;
      }
      const rawPath = url.searchParams.get("path");
      let pathFilter: string | undefined;
      if (rawPath !== null && rawPath !== "") {
        const relInput = normalizedRelativePath(rawPath);
        if (
          relInput.length > WORKSPACE_PATH_MAX_LENGTH ||
          relInput.includes("\0")
        ) {
          sendText(res, 403, "forbidden\n");
          return true;
        }
        let root: string;
        try {
          root = realpathSync(ws.workspace);
        } catch {
          sendJson(res, 200, { entries: [], truncated: false });
          return true;
        }
        const absolute = resolve(root, relInput || ".");
        if (!isWithinRoot(root, absolute)) {
          sendText(res, 403, "forbidden\n");
          return true;
        }
        if (hasEscapingSymlinkAncestor(root, absolute)) {
          sendText(res, 403, "forbidden\n");
          return true;
        }
        const canonical = relative(root, absolute).split(sep).join("/");
        pathFilter = canonical || undefined;
      }
      sendJson(res, 200, workspaceDiff(ws.workspace, pathFilter));
      return true;
    }

    if (url.pathname === "/tree" && method === "GET") {
      const ws = resolveRequestWorkspace(url, options.defaultWorkspace);
      if (!ws.ok) {
        sendText(res, 400, `workspace does not exist: ${ws.raw}\n`);
        return true;
      }
      try {
        const result = workspaceTree(
          ws.workspace,
          url.searchParams.get("path") ?? "",
          resolveTreeMaxDepth(url),
        );
        if (!result.ok) {
          sendText(
            res,
            result.status,
            result.status === 403 ? "forbidden\n" : "not found\n",
          );
        } else {
          sendJson(res, 200, result.listing);
        }
      } catch {
        sendText(res, 404, "not found\n");
      }
      return true;
    }

    if (url.pathname === "/file" && method === "GET") {
      const ws = resolveRequestWorkspace(url, options.defaultWorkspace);
      if (!ws.ok) {
        sendText(res, 400, `workspace does not exist: ${ws.raw}\n`);
        return true;
      }
      const relativePath = normalizedRelativePath(
        url.searchParams.get("path") ?? "",
      );
      const resolved = resolveContainedPath(ws.workspace, relativePath);
      if (!resolved.ok) {
        sendText(
          res,
          resolved.status,
          resolved.status === 403 ? "forbidden\n" : "not found\n",
        );
        return true;
      }
      let info;
      try {
        info = statSync(resolved.real);
      } catch {
        sendText(res, 404, "not found\n");
        return true;
      }
      if (!info.isFile()) {
        sendText(res, 404, "not found\n");
        return true;
      }
      const ext = fileExtensionFor(relativePath);
      if (!FILE_EXTENSIONS.has(ext)) {
        sendText(res, 415, "unsupported file type\n");
        return true;
      }
      if (info.size > WORKSPACE_FILE_MAX_BYTES) {
        sendText(res, 413, "file too large\n");
        return true;
      }
      try {
        const bytes = await readFile(resolved.real);
        res.writeHead(200, {
          "content-type": fileContentType(ext),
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
      return true;
    }

    if (url.pathname === "/file" && method === "PUT") {
      const ws = resolveRequestWorkspace(url, options.defaultWorkspace);
      if (!ws.ok) {
        req.resume();
        sendText(res, 400, `workspace does not exist: ${ws.raw}\n`);
        return true;
      }
      const relativePath = normalizedRelativePath(
        url.searchParams.get("path") ?? "",
      );
      const resolved = resolveContainedPath(ws.workspace, relativePath);
      if (!resolved.ok) {
        req.resume();
        sendText(
          res,
          resolved.status,
          resolved.status === 403 ? "forbidden\n" : "not found\n",
        );
        return true;
      }
      let info;
      try {
        info = statSync(resolved.real);
      } catch {
        req.resume();
        sendText(res, 404, "not found\n");
        return true;
      }
      if (!info.isFile()) {
        req.resume();
        sendText(res, 404, "not found\n");
        return true;
      }
      const ext = fileExtensionFor(relativePath);
      if (!FILE_EXTENSIONS.has(ext) || BINARY_PREVIEW_EXTENSIONS.has(ext)) {
        req.resume();
        sendText(res, 415, "binary or unsupported file type\n");
        return true;
      }
      if (info.size > WORKSPACE_FILE_MAX_BYTES) {
        req.resume();
        sendText(res, 413, "file too large\n");
        return true;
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
        return true;
      }
      if (
        !payload ||
        typeof payload !== "object" ||
        typeof (payload as { revision?: unknown }).revision !== "string" ||
        !/^[0-9a-f]{64}$/.test((payload as { revision: string }).revision) ||
        typeof (payload as { content?: unknown }).content !== "string"
      ) {
        sendText(res, 400, "revision and content are required\n");
        return true;
      }
      const { revision, content } = payload as {
        revision: string;
        content: string;
      };
      const bytes = Buffer.from(content, "utf8");
      if (bytes.length > WORKSPACE_FILE_MAX_BYTES) {
        sendText(res, 413, "content too large\n");
        return true;
      }
      try {
        const current = await readFile(resolved.real);
        if (current.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
          sendText(res, 415, "binary file cannot be edited\n");
          return true;
        }
        if (createHash("sha256").update(current).digest("hex") !== revision) {
          sendText(res, 409, "file revision is stale\n");
          return true;
        }
        writeFileSync(resolved.real, bytes);
      } catch {
        sendText(res, 404, "not found\n");
        return true;
      }
      const result: WorkspaceFileWriteResult = {
        revision: createHash("sha256").update(bytes).digest("hex"),
      };
      sendJson(res, 200, result);
      return true;
    }

    if (url.pathname === "/image" && method === "GET") {
      const ws = resolveRequestWorkspace(url, options.defaultWorkspace);
      if (!ws.ok) {
        sendText(res, 400, `workspace does not exist: ${ws.raw}\n`);
        return true;
      }
      const raw = url.searchParams.get("path") ?? "";
      let targetPath = raw.trim();
      if (targetPath === "~") targetPath = homedir();
      else if (targetPath.startsWith("~/")) {
        targetPath = join(homedir(), targetPath.slice(2));
      }
      const resolved = resolveContainedPath(ws.workspace, targetPath);
      if (!resolved.ok) {
        sendText(
          res,
          resolved.status,
          resolved.status === 403 ? "forbidden\n" : "not found\n",
        );
        return true;
      }
      let info;
      try {
        info = statSync(resolved.real);
      } catch {
        sendText(res, 404, "not found\n");
        return true;
      }
      if (!info.isFile()) {
        sendText(res, 404, "not found\n");
        return true;
      }
      const ext = extname(resolved.absolute).toLowerCase();
      if (!IMAGE_EXTENSIONS.has(ext)) {
        sendText(res, 415, "unsupported media type\n");
        return true;
      }
      if (info.size > WORKSPACE_FILE_MAX_BYTES) {
        sendText(res, 413, "file too large\n");
        return true;
      }
      res.writeHead(200, {
        "content-type": MIME[ext],
        "content-length": info.size,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
      });
      if (info.size === 0) {
        res.end();
        return true;
      }
      const stream = createReadStream(resolved.real);
      stream.on("error", () => res.destroy());
      stream.pipe(res);
      return true;
    }

    if (url.pathname === "/media" && method === "GET") {
      const ws = resolveRequestWorkspace(url, options.defaultWorkspace);
      if (!ws.ok) {
        sendText(res, 400, `workspace does not exist: ${ws.raw}\n`);
        return true;
      }
      const relativePath = normalizedRelativePath(
        url.searchParams.get("path") ?? "",
      );
      const resolved = resolveContainedPath(ws.workspace, relativePath);
      if (!resolved.ok) {
        sendText(
          res,
          resolved.status,
          resolved.status === 403 ? "forbidden\n" : "not found\n",
        );
        return true;
      }
      let info;
      try {
        info = statSync(resolved.real);
      } catch {
        sendText(res, 404, "not found\n");
        return true;
      }
      if (!info.isFile()) {
        sendText(res, 404, "not found\n");
        return true;
      }
      const ext = extname(relativePath).toLowerCase();
      if (!MEDIA_EXTENSIONS.has(ext)) {
        sendText(res, 415, "unsupported media type\n");
        return true;
      }
      if (info.size > WORKSPACE_MEDIA_MAX_BYTES) {
        sendText(res, 413, "media too large\n");
        return true;
      }
      const target: MediaTarget = {
        real: resolved.real,
        ext,
        size: info.size,
        mtimeMs: info.mtimeMs,
      };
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
        return true;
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
        return true;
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
        return true;
      }
      const stream = createReadStream(target.real, {
        start: offset,
        end: offset + length - 1,
      });
      stream.on("error", () => res.destroy());
      stream.pipe(res);
      return true;
    }

    if (url.pathname === "/download" && method === "GET") {
      const ws = resolveRequestWorkspace(url, options.defaultWorkspace);
      if (!ws.ok) {
        sendText(res, 400, `workspace does not exist: ${ws.raw}\n`);
        return true;
      }
      const relativePath = normalizedRelativePath(
        url.searchParams.get("path") ?? "",
      );
      if (!relativePath) {
        sendText(res, 404, "not found\n");
        return true;
      }
      const resolved = resolveContainedPath(ws.workspace, relativePath);
      if (!resolved.ok) {
        sendText(
          res,
          resolved.status,
          resolved.status === 403 ? "forbidden\n" : "not found\n",
        );
        return true;
      }
      let info;
      try {
        info = statSync(resolved.real);
      } catch {
        sendText(res, 404, "not found\n");
        return true;
      }
      if (!info.isFile()) {
        sendText(res, 404, "not found\n");
        return true;
      }
      if (info.size > WORKSPACE_MEDIA_MAX_BYTES) {
        sendText(res, 413, "file too large\n");
        return true;
      }
      const filename = basename(relativePath).replace(/[^\x20-\x7e]/g, "_");
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="${filename.replace(/["\\]/g, "_")}"`,
        "content-length": info.size,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      });
      if (info.size === 0) {
        res.end();
        return true;
      }
      const stream = createReadStream(resolved.real);
      stream.on("error", () => res.destroy());
      stream.pipe(res);
      return true;
    }

    if (url.pathname.startsWith("/engine/") && method === "GET") {
      const asset = engineAssetTarget(url.pathname);
      if (!asset) {
        sendText(res, 404, "not found\n");
        return true;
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
      return true;
    }

    if (method !== "GET") {
      return false;
    }

    const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const safeName =
      /^[A-Za-z0-9._-]+$/.test(name) ||
      /^(vendor|fonts)\/[A-Za-z0-9._-]+$/.test(name);
    if (!safeName) {
      return false;
    }
    const baseSegment = name.includes("/")
      ? name.slice(name.indexOf("/") + 1)
      : name;
    if (baseSegment === "." || baseSegment === "..") {
      return false;
    }

    let realWebDir: string;
    try {
      realWebDir = realpathSync(clientDir);
    } catch {
      if (name === "index.html") {
        sendText(res, 404, "not found\n");
        return true;
      }
      return false;
    }

    const candidate = resolve(realWebDir, name);
    if (!isWithinRoot(realWebDir, candidate)) {
      return false;
    }
    let realAsset: string;
    try {
      realAsset = realpathSync(candidate);
    } catch {
      if (hasEscapingSymlinkAncestor(realWebDir, candidate)) {
        sendText(res, 403, "forbidden\n");
        return true;
      }
      if (name === "index.html") {
        sendText(res, 404, "not found\n");
        return true;
      }
      return false;
    }
    if (!isWithinRoot(realWebDir, realAsset)) {
      sendText(res, 403, "forbidden\n");
      return true;
    }
    let assetStat;
    try {
      assetStat = statSync(realAsset);
    } catch {
      return false;
    }
    if (!assetStat.isFile()) {
      return false;
    }

    const isPage = name === "index.html";
    const contentType =
      MIME[extname(name).toLowerCase()] ?? "application/octet-stream";

    if (!isPage) {
      const entry = await loadStaticAsset(realAsset, name);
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
        return true;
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
      return true;
    }

    const pageToken = auth.pageToken;
    const rawHtml = (await readFile(realAsset)).toString("utf8");
    const html = renderIndexHtml(rawHtml, pageToken, theme, themeName);
    const plain = Buffer.from(html, "utf8");
    const gzipped = acceptsGzip(req) && plain.length >= STATIC_GZIP_MIN_BYTES;
    const payload = gzipped ? gzipSync(plain) : plain;
    res.writeHead(200, {
      "content-type": contentType,
      "content-length": payload.length,
      "cache-control": "no-store",
      vary: "Accept-Encoding",
      "x-content-type-options": "nosniff",
      "set-cookie": `${LOGIN_COOKIE}=${encodeURIComponent(pageToken)}; Path=/; SameSite=Strict`,
      ...(gzipped ? { "content-encoding": "gzip" } : {}),
    });
    res.end(payload);
    return true;
  };
}
