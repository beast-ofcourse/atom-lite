import { DomUtils, parseDocument } from "htmlparser2";
import { createBoundedCache } from "./web-cache.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";
import type { ToolCall } from "../types.js";
import { z } from "zod";

const ArgsSchema = z
  .object({
    query: z.string(),
    num_results: z.number().int().positive().optional(),
    freshness: z.enum(["fast", "fresh", "strict"]).optional(),
  })
  .strict();

type Freshness = "fast" | "fresh" | "strict";
type KeyedProvider = "tavily" | "brave" | "exa" | "serper";
type HtmlProvider = "ddg" | "bing";
type ProviderId = KeyedProvider | HtmlProvider;
type ProviderSelection = ProviderId | "auto";

const KEYED_PROVIDERS: readonly KeyedProvider[] = [
  "tavily",
  "brave",
  "exa",
  "serper",
];
const PROVIDER_KEYS: Record<KeyedProvider, string> = {
  tavily: "TAVILY_API_KEY",
  brave: "BRAVE_API_KEY",
  exa: "EXA_API_KEY",
  serper: "SERPER_API_KEY",
};

const CACHE_MAX_ENTRIES = 64;
const DEFAULT_COOLDOWN_MS = 60_000;
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_CONSECUTIVE_EMPTY_RESULTS = 3;
const EMPTY_CIRCUIT_COOLDOWN_MS = 60_000;
const EMPTY_CIRCUIT_MESSAGE =
  "WEBSEARCH_CONSECUTIVE_EMPTY_RESULTS: search returned no results repeatedly; provider may be unavailable. Try webfetch or another source.";
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

interface SearchResult {
  title: string;
  url: string;
  content: string;
  published?: string;
}

interface SearchCacheEntry {
  content: string;
  structured: Record<string, string>[];
  createdAt: number;
}

interface ProviderOutcome {
  ok: boolean;
  results?: SearchResult[];
  rateLimited?: boolean;
  retryAfter?: string | null;
}

const searchCache = createBoundedCache<SearchCacheEntry>(CACHE_MAX_ENTRIES);
const refreshing = new Set<string>();
const cooldowns = new Map<KeyedProvider, number>();

function cacheKey(
  query: string,
  provider: ProviderSelection,
  limit: number,
): string {
  return `search\n${provider}\n${limit}\n${query.trim().toLowerCase()}`;
}

function canonicalUrl(
  raw: string,
  base = "https://duckduckgo.com",
): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw, base);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    return undefined;
  parsed.hash = "";
  parsed.host = parsed.host.toLowerCase();
  for (const key of [...parsed.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith("utm_") ||
      ["fbclid", "gclid", "ref", "ref_src", "source"].includes(lower)
    ) {
      parsed.searchParams.delete(key);
    }
  }
  return parsed.href;
}

function ddgTarget(href: string | undefined): string | undefined {
  if (!href) return undefined;
  let direct: URL;
  try {
    direct = new URL(href, "https://duckduckgo.com");
  } catch {
    return undefined;
  }
  return canonicalUrl(direct.searchParams.get("uddg") ?? href);
}

function parseDdg(html: string): SearchResult[] {
  const doc = parseDocument(html);
  const links = DomUtils.getElementsByClassName(
    "result__a",
    doc.children,
    true,
  );
  const snippets = DomUtils.getElementsByClassName(
    "result__snippet",
    doc.children,
    true,
  );
  const results: SearchResult[] = [];
  links.forEach((link, index) => {
    const url = ddgTarget(DomUtils.getAttributeValue(link, "href"));
    if (!url) return;
    const snippet = snippets[index];
    results.push({
      title: DomUtils.textContent(link).trim(),
      url,
      content: snippet ? DomUtils.textContent(snippet).trim() : "",
    });
  });
  return results;
}

/** Bing wraps result links in /ck/a?u=a1<base64url>; unwrap when possible. */
function bingTarget(href: string | undefined): string | undefined {
  if (!href) return undefined;
  let direct: URL;
  try {
    direct = new URL(href, "https://www.bing.com");
  } catch {
    return undefined;
  }
  const wrapped = direct.searchParams.get("u");
  if (wrapped?.startsWith("a1")) {
    try {
      return canonicalUrl(
        Buffer.from(wrapped.slice(2), "base64url").toString("utf8"),
      );
    } catch {
      // Fall through to the raw href.
    }
  }
  return canonicalUrl(direct.href);
}

function parseBing(html: string): SearchResult[] {
  const doc = parseDocument(html);
  const results: SearchResult[] = [];
  for (const item of DomUtils.getElementsByClassName(
    "b_algo",
    doc.children,
    true,
  )) {
    const heading = DomUtils.getElementsByTagName("h2", item.children, true)[0];
    const link = heading
      ? DomUtils.getElementsByTagName("a", heading.children, true)[0]
      : undefined;
    const url = bingTarget(
      link ? DomUtils.getAttributeValue(link, "href") : undefined,
    );
    if (!url) continue;
    const paragraph = DomUtils.getElementsByTagName(
      "p",
      item.children,
      true,
    )[0];
    results.push({
      title: link ? DomUtils.textContent(link).trim() : "",
      url,
      content: paragraph ? DomUtils.textContent(paragraph).trim() : "",
    });
  }
  return results;
}

const HTML_HEADERS: Record<string, string> = {
  "User-Agent": BROWSER_USER_AGENT,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

const HTML_PROVIDERS: Record<
  HtmlProvider,
  { url: (query: string) => string; parse: (html: string) => SearchResult[] }
> = {
  ddg: {
    url: (query) =>
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    parse: parseDdg,
  },
  bing: {
    url: (query) =>
      `https://www.bing.com/search?q=${encodeURIComponent(query)}`,
    parse: parseBing,
  },
};

function dedupeResults(results: SearchResult[]): SearchResult[] {
  const unique = new Map<string, SearchResult>();
  for (const result of results) {
    const key = canonicalUrl(result.url) ?? result.url;
    if (!unique.has(key)) unique.set(key, result);
  }
  return [...unique.values()];
}

function compareScore(
  a: { score: number; url: string },
  b: { score: number; url: string },
): number {
  if (a.score !== b.score) return b.score - a.score;
  return a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
}

function rankResults(results: SearchResult[], query: string): SearchResult[] {
  const terms = query.toLowerCase().split(/\W+/).filter(Boolean);
  const scored = results.map((result) => {
    const title = result.title.toLowerCase();
    const content = result.content.toLowerCase();
    const titleHits = terms.filter((term) => title.includes(term)).length;
    const contentHits = terms.filter((term) => content.includes(term)).length;
    return { result, url: result.url, score: titleHits * 2 + contentHits };
  });
  scored.sort(compareScore);
  const domains = new Map<string, number>();
  const diverse = scored.map((entry) => {
    let domain: string;
    try {
      domain = new URL(entry.url).hostname;
    } catch {
      domain = entry.url;
    }
    const seen = domains.get(domain) ?? 0;
    domains.set(domain, seen + 1);
    return { ...entry, score: entry.score - 0.75 * seen };
  });
  diverse.sort(compareScore);
  return diverse.map((entry) => entry.result);
}

function toStructuredContent(result: SearchResult): Record<string, string> {
  return {
    title: result.title,
    url: result.url,
    content: result.content,
    ...(result.published === undefined ? {} : { published: result.published }),
  };
}

/** Read a response with a hard byte bound, even when chunked. */
async function readBoundedText(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; tooLarge: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) {
    const buf = await res.arrayBuffer();
    return buf.byteLength > maxBytes
      ? { text: "", tooLarge: true }
      : { text: new TextDecoder().decode(buf), tooLarge: false };
  }
  const decoder = new TextDecoder();
  const pieces: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        return { text: "", tooLarge: true };
      }
      pieces.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
  return { text: pieces.join("") + decoder.decode(), tooLarge: false };
}

function parseRetryAfter(value: string | null): number {
  if (value?.trim()) {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return DEFAULT_COOLDOWN_MS;
}

function asResults(
  rows: unknown,
  fields: { title: string; url: string; content: string; published?: string },
): SearchResult[] {
  if (!Array.isArray(rows)) return [];
  const out: SearchResult[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const title = item[fields.title];
    const url = item[fields.url];
    const content = item[fields.content];
    const published = fields.published ? item[fields.published] : undefined;
    if (typeof title !== "string" || typeof url !== "string") continue;
    out.push({
      title,
      url,
      content: typeof content === "string" ? content : "",
      ...(typeof published === "string" ? { published } : {}),
    });
  }
  return out;
}

function providerRequest(
  id: KeyedProvider,
  query: string,
  limit: number,
  apiKey: string,
): { url: string; init: RequestInit } {
  switch (id) {
    case "tavily":
      return {
        url: "https://api.tavily.com/search",
        init: {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query,
            search_depth: "basic",
            chunks_per_source: 3,
            max_results: limit,
          }),
        },
      };
    case "brave": {
      const params = new URLSearchParams({ q: query, count: String(limit) });
      return {
        url: `https://api.search.brave.com/res/v1/web/search?${params}`,
        init: { headers: { "X-Subscription-Token": apiKey } },
      };
    }
    case "exa":
      return {
        url: "https://api.exa.ai/search",
        init: {
          method: "POST",
          headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({ query, numResults: limit }),
        },
      };
    case "serper":
      return {
        url: "https://google.serper.dev/search",
        init: {
          method: "POST",
          headers: { "X-API-KEY": apiKey, "Content-Type": "application/json" },
          body: JSON.stringify({ q: query, num: limit }),
        },
      };
  }
}

function providerResults(
  id: KeyedProvider,
  payload: Record<string, unknown>,
): SearchResult[] {
  switch (id) {
    case "tavily":
      return asResults(payload.results, {
        title: "title",
        url: "url",
        content: "content",
      });
    case "brave":
      return asResults(
        (payload.web as Record<string, unknown> | undefined)?.results,
        { title: "title", url: "url", content: "description" },
      );
    case "exa":
      return asResults(payload.results, {
        title: "title",
        url: "url",
        content: "text",
      });
    case "serper":
      return asResults(payload.organic, {
        title: "title",
        url: "link",
        content: "snippet",
        published: "date",
      });
  }
}

async function executeProvider(
  id: KeyedProvider,
  query: string,
  limit: number,
  apiKey: string | undefined,
  signal: AbortSignal,
  maxBytes: number,
): Promise<ProviderOutcome> {
  if (!apiKey) return { ok: false };
  const { url, init } = providerRequest(id, query, limit, apiKey);
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal });
  } catch {
    return { ok: false };
  }
  const retryAfter = res.headers.get("retry-after");
  if (res.status === 429) {
    await res.body?.cancel();
    return { ok: false, rateLimited: true, retryAfter };
  }
  if (!res.ok) {
    await res.body?.cancel();
    return { ok: false };
  }
  const body = await readBoundedText(res, maxBytes);
  if (body.tooLarge) return { ok: false };
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(body.text) as Record<string, unknown>;
  } catch {
    return { ok: false };
  }
  return { ok: true, results: providerResults(id, payload) };
}

async function executeHtmlProvider(
  id: HtmlProvider,
  query: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<ProviderOutcome> {
  const provider = HTML_PROVIDERS[id];
  let res: Response;
  try {
    res = await fetch(provider.url(query), { headers: HTML_HEADERS, signal });
  } catch {
    return { ok: false };
  }
  if (!res.ok) {
    await res.body?.cancel();
    return { ok: false };
  }
  const body = await readBoundedText(res, maxBytes);
  if (body.tooLarge) return { ok: false };
  const results = provider.parse(body.text);
  if (results.length === 0 && HTML_OUTAGE_PATTERN.test(body.text)) {
    return { ok: false };
  }
  return { ok: true, results };
}

const HTML_OUTAGE_PATTERN =
  /attention required|checking your browser|verify you are human|enable javascript and cookies|access denied|unusual traffic|captcha|cloudflare|security check/i;

/** Configured provider first, then fallbacks ending with the keyless HTML scrapers. */
function candidateProviders(ctx: ToolContext): ProviderId[] {
  const configured = (ctx.web?.search.provider ?? "auto") as ProviderSelection;
  const fallback = ctx.web?.search.fallback ?? true;
  const keyed = KEYED_PROVIDERS.filter((id) => process.env[PROVIDER_KEYS[id]]);
  const candidates: ProviderId[] =
    configured === "auto" ? [...keyed] : [configured];
  if (configured === "auto" && candidates.length === 0) candidates.push("ddg");
  if (fallback) {
    for (const id of keyed) if (!candidates.includes(id)) candidates.push(id);
    for (const id of ["ddg", "bing"] as const) {
      if (!candidates.includes(id)) candidates.push(id);
    }
  }
  // Without fallback, auto means exactly one attempt.
  if (configured === "auto" && !fallback && candidates.length > 1) {
    candidates.length = 1;
  }
  return candidates;
}

async function searchWithProviders(
  query: string,
  limit: number,
  ctx: ToolContext,
  signal: AbortSignal,
): Promise<{ results: SearchResult[]; error?: string }> {
  const maxBytes = ctx.web?.fetch.maxBytes ?? MAX_RESPONSE_BYTES;
  let sawRateLimit = false;
  for (const id of candidateProviders(ctx)) {
    if (signal.aborted) return { results: [], error: "USER_CANCELLED" };
    if (id !== "ddg" && id !== "bing") {
      const until = cooldowns.get(id);
      if (until !== undefined && until > Date.now()) continue;
    }
    const outcome =
      id === "ddg" || id === "bing"
        ? await executeHtmlProvider(id, query, maxBytes, signal)
        : await executeProvider(
            id,
            query,
            limit,
            process.env[PROVIDER_KEYS[id]],
            signal,
            maxBytes,
          );
    if (signal.aborted) return { results: [], error: "USER_CANCELLED" };
    if (outcome.ok) return { results: outcome.results ?? [] };
    if (id !== "ddg" && id !== "bing") {
      if (outcome.rateLimited) sawRateLimit = true;
      cooldowns.set(
        id,
        Date.now() +
          parseRetryAfter(
            outcome.rateLimited ? (outcome.retryAfter ?? null) : null,
          ),
      );
    }
  }
  return {
    results: [],
    error: sawRateLimit
      ? "WEBSEARCH_PROVIDER_RATE_LIMITED"
      : "WEBSEARCH_PROVIDER_UNAVAILABLE",
  };
}

const websearchDefinition = {
  name: "websearch",
  description:
    "Search the web using the configured provider. Use this for current information beyond knowledge cutoff.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string" },
      num_results: { type: "integer", minimum: 1 },
      freshness: { type: "string", enum: ["fast", "fresh", "strict"] },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

export function createWebsearchTool(): Tool {
  let emptyStreak = 0;
  let circuitUntil = 0;
  return {
    definition: websearchDefinition,
    async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
      const parsed = ArgsSchema.safeParse(call.arguments);
      if (!parsed.success) {
        return {
          toolCallId: call.id,
          name: "websearch",
          content: "TOOL_ARGUMENT_INVALID: " + parsed.error.message,
          isError: true,
        };
      }
      if (circuitUntil > 0 && Date.now() >= circuitUntil) {
        circuitUntil = 0;
        emptyStreak = 0;
      } else if (circuitUntil > 0) {
        return {
          toolCallId: call.id,
          name: "websearch",
          content: EMPTY_CIRCUIT_MESSAGE,
          isError: true,
        };
      }
      const { query } = parsed.data;
      const freshness: Freshness = parsed.data.freshness ?? "fast";
      const configured = Math.min(
        ctx.web?.search.maxResults ?? DEFAULT_LIMIT,
        MAX_LIMIT,
      );
      const limit = Math.min(parsed.data.num_results ?? configured, configured);
      const selection = (ctx.web?.search.provider ??
        "auto") as ProviderSelection;
      const key = cacheKey(query, selection, limit);
      const ttlMs = (ctx.web?.search.cacheTtlSeconds ?? 120) * 1000;
      const cached = freshness === "strict" ? undefined : searchCache.get(key);

      const cachedResult = (entry: SearchCacheEntry): ToolResult => ({
        toolCallId: call.id,
        name: "websearch",
        content: entry.content,
        structuredContent: entry.structured,
      });

      const performSearch = async (): Promise<ToolResult> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        const onAbort = () => controller.abort();
        if (ctx.signal.aborted) controller.abort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const search = await searchWithProviders(
            query,
            limit,
            ctx,
            controller.signal,
          );
          if (search.error) {
            return {
              toolCallId: call.id,
              name: "websearch",
              content: search.error,
              isError: true,
            };
          }
          const ranked = rankResults(
            dedupeResults(search.results),
            query,
          ).slice(0, limit);
          if (ranked.length === 0) {
            emptyStreak += 1;
            if (emptyStreak >= MAX_CONSECUTIVE_EMPTY_RESULTS) {
              circuitUntil = Date.now() + EMPTY_CIRCUIT_COOLDOWN_MS;
              return {
                toolCallId: call.id,
                name: "websearch",
                content: EMPTY_CIRCUIT_MESSAGE,
                isError: true,
              };
            }
            return {
              toolCallId: call.id,
              name: "websearch",
              content: "No results found.",
              structuredContent: [],
            };
          }
          emptyStreak = 0;
          circuitUntil = 0;
          const lines = ranked.map(
            (r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.content}`,
          );
          const cap = Math.min(30_000, ctx.maxToolOutputBytes ?? 30_000);
          let output = `Search: ${query}\n\n${lines.join("\n\n")}`;
          if (output.length > cap)
            output = output.slice(0, cap) + "\nOUTPUT_TRUNCATED";
          return {
            toolCallId: call.id,
            name: "websearch",
            content: output,
            structuredContent: ranked.map(toStructuredContent),
          };
        } finally {
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
        }
      };

      const storeResult = (target: string, result: ToolResult): void => {
        if (result.isError) return;
        if (
          !Array.isArray(result.structuredContent) ||
          result.structuredContent.length === 0
        ) {
          return;
        }
        searchCache.put(target, {
          content: result.content,
          structured: (result.structuredContent ?? []) as Record<
            string,
            string
          >[],
          createdAt: Date.now(),
        });
      };

      if (freshness === "fast" && cached) {
        const age = Date.now() - cached.createdAt;
        if (age <= ttlMs) return cachedResult(cached);
        if (age <= 10 * ttlMs) {
          if (!refreshing.has(key)) {
            refreshing.add(key);
            void (async () => {
              try {
                storeResult(key, await performSearch());
              } catch {
                // Background refresh failures never disturb stale results.
              } finally {
                refreshing.delete(key);
              }
            })();
          }
          return cachedResult(cached);
        }
      }

      const result = await performSearch();
      if (freshness !== "strict") storeResult(key, result);
      return result;
    },
  };
}

export const websearchTool = createWebsearchTool();
