import type { ModelsClient, ProviderMap } from "@opencode-ai/models";
import snapshot from "@opencode-ai/models/snapshot";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { userCacheDir } from "../config/paths.js";
import { getRemoteProviders, setRemoteCatalog } from "./model-catalog.js";

const DEFAULT_URL = "https://models.dev";
const DEFAULT_REFRESH_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15000;
const CACHE_FILE = "models-dev-catalog.json";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

let refreshTimer: NodeJS.Timeout | undefined;
let lastRefresh = 0;

export interface RefreshOptions {
  client?: ModelsClient;
  baseUrl?: string;
  timeoutMs?: number;
  /** Catalog cache path; `null` disables disk caching. Injected clients skip the cache by default. */
  cachePath?: string | null;
}

export interface EnsureOptions {
  cachePath?: string | null;
}

export function defaultCatalogCachePath(): string {
  return join(userCacheDir(), CACHE_FILE);
}

function loadCachedCatalog(cachePath: string): ProviderMap | undefined {
  try {
    const stat = statSync(cachePath);
    if (Date.now() - stat.mtimeMs > CACHE_TTL_MS) return undefined;
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const providers = parsed as ProviderMap;
    return Object.keys(providers).length > 0 ? providers : undefined;
  } catch {
    return undefined;
  }
}

function saveCachedCatalog(cachePath: string, providers: ProviderMap): void {
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(providers), "utf8");
  } catch {
    // A cache write failure must never break a catalog refresh.
  }
}

/**
 * Seed the in-memory catalog before any provider lookup: a fresh on-disk cache
 * wins, otherwise the bundled snapshot keeps every provider usable offline.
 * Idempotent; never triggers network I/O.
 */
export function ensureRemoteCatalogLoaded(options: EnsureOptions = {}): void {
  if (getRemoteProviders()) return;
  const cachePath =
    options.cachePath === undefined
      ? defaultCatalogCachePath()
      : options.cachePath;
  const cached = cachePath ? loadCachedCatalog(cachePath) : undefined;
  setRemoteCatalog(cached ?? snapshot.providers);
}

export async function refreshRemoteCatalog(
  options: RefreshOptions = {},
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const client =
      options.client ??
      (await import("@opencode-ai/models")).Models.make({
        baseUrl: options.baseUrl ?? DEFAULT_URL,
      });
    const providers = await client.providers({ signal: controller.signal });
    if (!providers || Object.keys(providers).length === 0) return false;
    setRemoteCatalog(providers);
    const cachePath =
      options.cachePath === undefined
        ? options.client
          ? null
          : defaultCatalogCachePath()
        : options.cachePath;
    if (cachePath) saveCachedCatalog(cachePath, providers);
    lastRefresh = Date.now();
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function startRemoteCatalogRefresh(
  baseUrl?: string,
  intervalMs: number = DEFAULT_REFRESH_MS,
): void {
  ensureRemoteCatalogLoaded();
  if (refreshTimer) return;
  void refreshRemoteCatalog({ baseUrl });
  refreshTimer = setInterval(() => {
    void refreshRemoteCatalog({ baseUrl });
  }, intervalMs);
  if (typeof refreshTimer.unref === "function") refreshTimer.unref();
}

export function stopRemoteCatalogRefresh(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = undefined;
  }
}

export function getLastRefresh(): number {
  return lastRefresh;
}

export function _resetForTests(): void {
  setRemoteCatalog(undefined);
  lastRefresh = 0;
  stopRemoteCatalogRefresh();
}
