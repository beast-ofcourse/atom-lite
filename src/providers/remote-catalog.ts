import type { ModelsClient } from "@opencode-ai/models";
import { setRemoteCatalog } from "./model-catalog.js";

const DEFAULT_URL = "https://models.dev";
const DEFAULT_REFRESH_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 4000;

let refreshTimer: NodeJS.Timeout | undefined;
let lastRefresh = 0;

export interface RefreshOptions {
  client?: ModelsClient;
  baseUrl?: string;
  timeoutMs?: number;
}

export async function refreshRemoteCatalog(
  options: RefreshOptions = {},
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  try {
    const client =
      options.client ??
      (await import("@opencode-ai/models")).Models.make({
        baseUrl: options.baseUrl ?? DEFAULT_URL,
      });
    const providers = await client.providers({ signal: controller.signal });
    if (!providers || Object.keys(providers).length === 0) return false;
    setRemoteCatalog(providers);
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
