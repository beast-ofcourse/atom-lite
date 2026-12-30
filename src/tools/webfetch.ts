import {
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { DomUtils, parseDocument, Parser } from "htmlparser2";
import { userCacheDir } from "../config/paths.js";
import { resolveToolPermission } from "../agents/permissions.js";
import { createBoundedCache } from "./web-cache.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";
import { z } from "zod";

type Format = "text" | "markdown" | "html";
type Freshness = "fast" | "fresh" | "strict";
type ExtractMode = "auto" | "main" | "full";

const ArgsSchema = z
  .object({
    url: z.string(),
    format: z.enum(["text", "markdown", "html"]).optional(),
    timeout: z.number().int().positive().optional(),
    freshness: z.enum(["fast", "fresh", "strict"]).optional(),
    extract: z.enum(["auto", "main", "full"]).optional(),
  })
  .strict();

const MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT = 30;
const MAX_TIMEOUT = 120;
const MAX_FETCH_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 500;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const CACHE_MAX_ENTRIES = 64;
const ARTIFACT_MAX_ENTRIES = 32;
const ARTIFACT_TTL_MS = 24 * 60 * 60 * 1000;
const MAIN_TEXT_MIN = 200;

const SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "iframe",
  "object",
  "embed",
]);
const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

// Turndown drags in a DOM implementation used only for HTML-to-markdown
// conversion. Load it on the first conversion so plain fetches and every
// startup that never fetches a page skip it.
const requireFromHere = createRequire(import.meta.url);

interface MarkdownConverter {
  turndown(html: string): string;
}

let turndownService: MarkdownConverter | undefined;

function markdownConverter(): MarkdownConverter {
  if (turndownService) return turndownService;
  const Turndown = requireFromHere("turndown") as new (options: {
    headingStyle: "atx";
    codeBlockStyle: "fenced";
  }) => MarkdownConverter & { remove(tags: string[]): void };
  const service = new Turndown({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
  });
  service.remove(["script", "style", "meta", "link", "noscript"]);
  turndownService = service;
  return service;
}

interface CacheEntry {
  content: string;
  contentType?: string;
  title?: string;
  description?: string;
  etag?: string;
  lastModified?: string;
  createdAt: number;
}

const fetchCache = createBoundedCache<CacheEntry>(CACHE_MAX_ENTRIES);
const refreshing = new Set<string>();

function cacheKey(url: string, format: Format, extract: ExtractMode): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return `${format}\n${extract}\n${parsed.href}`;
  } catch {
    return `${format}\n${extract}\n${url}`;
  }
}

function acceptHeader(format: Format): string {
  switch (format) {
    case "markdown":
      return "text/markdown, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1";
    case "text":
      return "text/plain, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1";
    case "html":
      return "text/html, application/xhtml+xml;q=0.9, text/plain;q=0.8, */*;q=0.1";
  }
}

function requestHeaders(
  format: Format,
  userAgent = "atom-lite/0.1",
): Record<string, string> {
  return {
    "User-Agent": userAgent,
    Accept: acceptHeader(format),
    "Accept-Language": "en-US,en;q=0.9",
  };
}

/** Validate a fetch URL and strip its fragment, which is never sent. */
function validateFetchUrl(raw: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    return undefined;
  if (parsed.username || parsed.password) return undefined;
  parsed.hash = "";
  return parsed.href;
}

/** Re-check persona policy for a hop, since a redirect can change the resource. */
function permissionErrorFor(ctx: ToolContext, url: string): string | undefined {
  const match = resolveToolPermission(ctx.agentPermissions, "webfetch", url);
  if (!match || match.decision === "allow") return undefined;
  return `PERSONA_PERMISSION_DENIED: webfetch matched "${match.pattern}"`;
}

function effectiveOutputCap(ctx: ToolContext): number {
  return Math.min(
    ctx.web?.fetch.maxOutputChars ?? 30_000,
    ctx.maxToolOutputBytes ?? 30_000,
  );
}

/** Read only as much of the response as needed, cancelling on either limit. */
async function readBounded(
  res: Response,
  maxBytes: number,
  usefulTextLimit: number,
): Promise<{ text: string; tooLarge: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) return { text: "", tooLarge: true };
    return { text: new TextDecoder().decode(buf), tooLarge: false };
  }
  const decoder = new TextDecoder();
  const pieces: string[] = [];
  let bytes = 0;
  let useful = 0;
  let skipDepth = 0;
  const parser = new Parser({
    onopentag(name) {
      if (skipDepth > 0) {
        if (!VOID_TAGS.has(name)) skipDepth++;
        return;
      }
      if (SKIP_TAGS.has(name)) skipDepth++;
    },
    ontext(text) {
      if (skipDepth === 0) useful += text.length;
    },
    onclosetag(name) {
      if (skipDepth > 0 && !VOID_TAGS.has(name)) skipDepth--;
    },
  });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        return { text: "", tooLarge: true };
      }
      const text = decoder.decode(value, { stream: true });
      pieces.push(text);
      parser.write(text);
      if (useful >= usefulTextLimit) {
        await reader.cancel();
        break;
      }
    }
  } finally {
    parser.end();
    reader.releaseLock();
  }
  return { text: pieces.join("") + decoder.decode(), tooLarge: false };
}

function isHtmlResponse(contentType: string, text?: string): boolean {
  return (
    contentType.includes("text/html") ||
    (text !== undefined && text.trimStart().startsWith("<"))
  );
}

interface HtmlAnalysis {
  title?: string;
  description?: string;
  mainHtml?: string;
}

/** One parse serves both page metadata and main-content extraction. */
function analyzeHtml(html: string, extract: ExtractMode): HtmlAnalysis {
  const doc = parseDocument(html);
  const titleNode = DomUtils.getElementsByTagName(
    "title",
    doc.children,
    true,
  )[0];
  const title = titleNode ? DomUtils.textContent(titleNode).trim() : "";
  const descriptionNode = DomUtils.getElementsByTagName(
    "meta",
    doc.children,
    true,
  ).find(
    (node) =>
      DomUtils.getAttributeValue(node, "name")?.toLowerCase() === "description",
  );
  const description = descriptionNode
    ? DomUtils.getAttributeValue(descriptionNode, "content")?.trim()
    : undefined;
  let mainHtml: string | undefined;
  if (extract !== "full") {
    const main = DomUtils.getElementsByTagName(
      (name) => name === "main" || name === "article",
      doc.children,
      true,
    )[0];
    if (
      main &&
      (extract === "main" ||
        DomUtils.textContent(main).trim().length >= MAIN_TEXT_MIN)
    ) {
      mainHtml = DomUtils.getInnerHTML(main);
    }
  }
  return {
    title: title || undefined,
    description: description || undefined,
    mainHtml,
  };
}

function convertBody(
  text: string,
  format: Format,
  contentType: string,
  mainHtml: string | undefined,
): string {
  if (format === "html" || !isHtmlResponse(contentType, text)) return text;
  const selected = mainHtml ?? text;
  if (format === "markdown") {
    try {
      return markdownConverter().turndown(selected);
    } catch {
      return stripHtml(selected);
    }
  }
  return stripHtml(selected);
}

/** Remove expired artifacts and keep the directory bounded. */
function pruneArtifacts(dir: string): void {
  try {
    const now = Date.now();
    const entries = readdirSync(dir)
      .map((name) => {
        const path = join(dir, name);
        try {
          return { path, mtime: statSync(path).mtimeMs };
        } catch {
          return undefined;
        }
      })
      .filter((entry): entry is { path: string; mtime: number } => !!entry)
      .sort((a, b) => a.mtime - b.mtime);
    const expired = entries.filter(
      (entry) => now - entry.mtime > ARTIFACT_TTL_MS,
    );
    const survivors = entries.filter(
      (entry) => now - entry.mtime <= ARTIFACT_TTL_MS,
    );
    const excess = Math.max(0, survivors.length - (ARTIFACT_MAX_ENTRIES - 1));
    for (const entry of [...expired, ...survivors.slice(0, excess)]) {
      try {
        unlinkSync(entry.path);
      } catch {
        // Best effort cleanup.
      }
    }
  } catch {
    // Cleanup must never block a fetch.
  }
}

/** Write oversized output as a bounded artifact, never reused as a cache. */
function writeArtifact(
  content: string,
  id: string,
  url: string,
  format: Format,
): string {
  const dir = join(userCacheDir(), "web-output");
  mkdirSync(dir, { recursive: true });
  pruneArtifacts(dir);
  const hash = createHash("sha256")
    .update(`${url}\n${format}`)
    .digest("hex")
    .slice(0, 16);
  const safeId = id.replace(/[^A-Za-z0-9_-]/g, "_");
  const path = join(dir, `${safeId}-${hash}.txt`);
  writeFileSync(path, content, "utf8");
  return path;
}

interface FetchOutcome {
  ok: boolean;
  content?: string;
  preview?: string;
  artifactPath?: string;
  contentType?: string;
  title?: string;
  description?: string;
  notModified?: boolean;
  noStore?: boolean;
  etag?: string;
  lastModified?: string;
  error?: string;
}

type HopResult =
  { ok: true; response: Response } | { ok: false; error: string };

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1000, 5000);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
  return promise;
}

/**
 * Fetch a URL, following redirects manually so every hop can be re-checked
 * against the persona policy. Connection errors and transient HTTP statuses
 * are retried with exponential backoff, bounded by the request signal.
 */
async function fetchFollowingRedirects(
  target: string,
  headers: Record<string, string>,
  format: Format,
  ctx: ToolContext,
  signal: AbortSignal,
): Promise<HopResult> {
  let lastError = "PROVIDER_CONNECTION_FAILED: request failed";
  for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt++) {
    let current = target;
    let hops = 0;
    let wait: number | undefined;
    for (;;) {
      let response: Response;
      try {
        response = await fetch(current, {
          headers: { ...headers },
          signal,
          redirect: "manual",
        });
        if (response.status === 403) {
          await response.body?.cancel();
          try {
            response = await fetch(current, {
              headers: requestHeaders(format, "atom-lite/0.1 (compatible)"),
              signal,
              redirect: "manual",
            });
          } catch {
            // keep the original 403 response
          }
        }
      } catch (err) {
        if (signal.aborted) {
          return {
            ok: false,
            error: ctx.signal.aborted
              ? "USER_CANCELLED"
              : "PROVIDER_CONNECTION_FAILED: request timed out",
          };
        }
        lastError = `PROVIDER_CONNECTION_FAILED: ${err instanceof Error ? err.message : String(err)}`;
        wait = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
        break;
      }
      const location = response.headers.get("location");
      if (location && [301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        if (hops >= 5) {
          return {
            ok: false,
            error: "PROVIDER_INVALID_RESPONSE: too many redirects",
          };
        }
        let nextHref: string;
        try {
          nextHref = new URL(location, current).href;
        } catch {
          return {
            ok: false,
            error: "TOOL_ARGUMENT_INVALID: invalid redirect target",
          };
        }
        const next = validateFetchUrl(nextHref);
        if (!next) {
          return {
            ok: false,
            error:
              "TOOL_ARGUMENT_INVALID: redirect target must be http(s) without credentials",
          };
        }
        const denied = permissionErrorFor(ctx, next);
        if (denied) return { ok: false, error: denied };
        current = next;
        hops++;
        continue;
      }
      if (RETRYABLE_STATUS.has(response.status)) {
        lastError = `PROVIDER_INVALID_RESPONSE: ${response.status}`;
        wait =
          retryAfterMs(response.headers.get("retry-after")) ??
          RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
        await response.body?.cancel();
        break;
      }
      return { ok: true, response };
    }
    if (attempt < MAX_FETCH_ATTEMPTS) {
      await sleep(wait ?? RETRY_BASE_DELAY_MS, signal);
      if (signal.aborted) {
        return {
          ok: false,
          error: ctx.signal.aborted
            ? "USER_CANCELLED"
            : "PROVIDER_CONNECTION_FAILED: request timed out",
        };
      }
    }
  }
  return { ok: false, error: lastError };
}

export const webfetchTool: Tool = {
  definition: {
    name: "webfetch",
    description:
      "Fetch content from an HTTP or HTTPS URL and return it as text, markdown, or HTML.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        format: { type: "string", enum: ["text", "markdown", "html"] },
        timeout: { type: "integer", minimum: 1 },
        freshness: { type: "string", enum: ["fast", "fresh", "strict"] },
        extract: { type: "string", enum: ["auto", "main", "full"] },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const parsed = ArgsSchema.safeParse(call.arguments);
    if (!parsed.success) {
      return {
        toolCallId: call.id,
        name: "webfetch",
        content: "TOOL_ARGUMENT_INVALID: " + parsed.error.message,
        isError: true,
      };
    }
    const { url } = parsed.data;
    const format = parsed.data.format ?? "markdown";
    const freshness = parsed.data.freshness ?? "fast";
    const extract = parsed.data.extract ?? ctx.web?.fetch.extract ?? "auto";
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      return {
        toolCallId: call.id,
        name: "webfetch",
        content:
          "TOOL_ARGUMENT_INVALID: URL must start with http:// or https://",
        isError: true,
      };
    }
    const target = validateFetchUrl(url);
    if (!target) {
      return {
        toolCallId: call.id,
        name: "webfetch",
        content: "TOOL_ARGUMENT_INVALID: URL must not include credentials",
        isError: true,
      };
    }
    if (ctx.signal.aborted) {
      return {
        toolCallId: call.id,
        name: "webfetch",
        content: "USER_CANCELLED",
        isError: true,
      };
    }
    const key = cacheKey(target, format, extract);
    const ttlMs = (ctx.web?.fetch.cacheTtlSeconds ?? 300) * 1000;
    const cached = freshness === "strict" ? undefined : fetchCache.get(key);
    const cachedResult = (): ToolResult => ({
      toolCallId: call.id,
      name: "webfetch",
      content: cached?.content ?? "",
      structuredContent: {
        contentType: cached?.contentType,
        title: cached?.title,
        description: cached?.description,
        truncated: false,
      },
    });

    const fetchAndRender = async (
      conditional?: Pick<CacheEntry, "etag" | "lastModified">,
    ): Promise<FetchOutcome> => {
      const timeoutMs = Math.min(
        (parsed.data.timeout ?? DEFAULT_TIMEOUT) * 1000,
        MAX_TIMEOUT * 1000,
      );
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const onAbort = () => controller.abort();
      if (ctx.signal.aborted) controller.abort();
      else ctx.signal.addEventListener("abort", onAbort, { once: true });
      const headers = requestHeaders(format);
      if (conditional?.etag) headers["If-None-Match"] = conditional.etag;
      if (conditional?.lastModified)
        headers["If-Modified-Since"] = conditional.lastModified;
      try {
        const fetched = await fetchFollowingRedirects(
          target,
          headers,
          format,
          ctx,
          controller.signal,
        );
        if (!fetched.ok) return fetched;
        const res = fetched.response;
        if (res.status === 304) {
          return {
            ok: true,
            notModified: true,
            etag: res.headers.get("etag") ?? undefined,
            lastModified: res.headers.get("last-modified") ?? undefined,
          };
        }
        if (!res.ok) {
          return {
            ok: false,
            error: `PROVIDER_INVALID_RESPONSE: ${res.status}`,
          };
        }
        const cap = effectiveOutputCap(ctx);
        const maxBytes = ctx.web?.fetch.maxBytes ?? MAX_BYTES;
        const contentType = res.headers.get("content-type") ?? "";
        const rawLength = res.headers.get("content-length");
        const contentLength =
          rawLength === null ? Number.NaN : Number(rawLength);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          await res.body?.cancel();
          return { ok: false, error: "OUTPUT_TRUNCATED: response too large" };
        }
        const canEarlyExit =
          isHtmlResponse(contentType) ||
          (Number.isFinite(contentLength) && contentLength <= maxBytes);
        const earlyExitLimit = canEarlyExit
          ? 2 * cap
          : Number.POSITIVE_INFINITY;
        let body: { text: string; tooLarge: boolean };
        try {
          body = await readBounded(res, maxBytes, earlyExitLimit);
        } catch (err) {
          return {
            ok: false,
            error: ctx.signal.aborted
              ? "USER_CANCELLED"
              : controller.signal.aborted
                ? "PROVIDER_CONNECTION_FAILED: request timed out"
                : `PROVIDER_CONNECTION_FAILED: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        if (body.tooLarge) {
          return { ok: false, error: "OUTPUT_TRUNCATED: response too large" };
        }
        const analysis = isHtmlResponse(contentType, body.text)
          ? analyzeHtml(body.text, extract)
          : {};
        const output = convertBody(
          body.text,
          format,
          contentType,
          analysis.mainHtml,
        );
        const cacheControl = res.headers.get("cache-control") ?? "";
        const base = {
          ok: true as const,
          contentType,
          title: analysis.title,
          description: analysis.description,
          noStore: /(?:^|,)\s*no-store\s*(?:,|$)/i.test(cacheControl),
          etag: res.headers.get("etag") ?? undefined,
          lastModified: res.headers.get("last-modified") ?? undefined,
        };
        if (output.length > cap) {
          try {
            const path = writeArtifact(output, call.id, target, format);
            return {
              ...base,
              preview: output.slice(0, cap),
              artifactPath: path,
            };
          } catch {
            return {
              ...base,
              content: output.slice(0, cap) + "\nOUTPUT_TRUNCATED",
            };
          }
        }
        return { ...base, content: output };
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
      }
    };

    const refreshMetadata = (outcome: FetchOutcome): void => {
      if (!cached) return;
      cached.createdAt = Date.now();
      if (outcome.etag) cached.etag = outcome.etag;
      if (outcome.lastModified) cached.lastModified = outcome.lastModified;
    };

    if (freshness === "fast" && cached) {
      const age = Date.now() - cached.createdAt;
      if (age <= ttlMs) {
        return cachedResult();
      }
      if (age <= 10 * ttlMs) {
        if (!refreshing.has(key)) {
          refreshing.add(key);
          void (async () => {
            try {
              const outcome = await fetchAndRender(cached);
              if (outcome.ok && outcome.notModified) refreshMetadata(outcome);
              else if (outcome.ok && outcome.content && !outcome.noStore) {
                fetchCache.put(key, {
                  content: outcome.content,
                  contentType: outcome.contentType,
                  title: outcome.title,
                  description: outcome.description,
                  etag: outcome.etag,
                  lastModified: outcome.lastModified,
                  createdAt: Date.now(),
                });
              }
            } catch {
              // Background refresh failures never disturb the stale body.
            } finally {
              refreshing.delete(key);
            }
          })();
        }
        return cachedResult();
      }
    }

    const outcome = await fetchAndRender(cached);
    if (!outcome.ok) {
      return {
        toolCallId: call.id,
        name: "webfetch",
        content: outcome.error ?? "PROVIDER_CONNECTION_FAILED",
        isError: true,
      };
    }
    if (outcome.notModified) {
      if (!cached) {
        return {
          toolCallId: call.id,
          name: "webfetch",
          content: "PROVIDER_INVALID_RESPONSE: 304 without a cached body",
          isError: true,
        };
      }
      refreshMetadata(outcome);
      return cachedResult();
    }
    const structuredContent = {
      contentType: outcome.contentType,
      title: outcome.title,
      description: outcome.description,
      truncated: !!outcome.artifactPath,
      ...(outcome.artifactPath ? { outputPath: outcome.artifactPath } : {}),
    };
    if (outcome.artifactPath) {
      return {
        toolCallId: call.id,
        name: "webfetch",
        content: `${outcome.preview ?? ""}\nOUTPUT_TRUNCATED: full output at ${outcome.artifactPath}`,
        structuredContent,
      };
    }
    const content = outcome.content ?? "";
    if (freshness !== "strict" && !outcome.noStore) {
      fetchCache.put(key, {
        content,
        contentType: outcome.contentType,
        title: outcome.title,
        description: outcome.description,
        etag: outcome.etag,
        lastModified: outcome.lastModified,
        createdAt: Date.now(),
      });
    }
    return {
      toolCallId: call.id,
      name: "webfetch",
      content,
      structuredContent,
    };
  },
};

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
