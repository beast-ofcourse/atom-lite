import path from "node:path";
import type { Config } from "../config/schema.js";
import type { LspServerInfo } from "./types.js";

type LspClient = InstanceType<typeof import("./client.js").LspClient>;
type ServerModule = typeof import("./server.js");

let enabled = false;
let generation = 0;
let workspace = process.cwd();
const registeredWorkspaces = new Set<string>();
const workspaceConfigs = new Map<string, Config["lsp"]>();
const servers: LspServerInfo[] = [];
const clients = new Map<string, LspClient>();
const broken = new Set<string>();
const inFlight = new Map<string, Promise<LspClient | undefined>>();

// The server definitions and client machinery load on first enabled use so
// importing this module (as the agent loop and tools do) stays cheap.
let lspConfig: Config["lsp"];
let serverModule: ServerModule | undefined;
let serverLoad: Promise<void> | undefined;
let clientModule: typeof import("./client.js") | undefined;

function buildServersForConfig(
  module: ServerModule,
  cfg: Config["lsp"],
): LspServerInfo[] {
  const result: LspServerInfo[] = [];
  for (const server of module.builtinServers()) {
    if (!cfg?.servers?.[server.id]?.disabled) result.push(server);
  }
  for (const [id, entry] of Object.entries(cfg?.servers ?? {})) {
    if (entry.disabled) continue;
    const existing = result.findIndex((s) => s.id === id);
    const converted = module.configToServer(id, entry);
    if (existing >= 0) result[existing] = converted;
    else result.push(converted);
  }
  return result;
}

function populateServers(module: ServerModule): void {
  servers.length = 0;
  servers.push(...buildServersForConfig(module, lspConfig));
}

async function ensureServers(): Promise<ServerModule | undefined> {
  if (!serverModule) {
    serverLoad ??= import("./server.js")
      .then((module) => {
        serverModule = module;
      })
      .catch(() => {
        // Do not memoize the failure: the next use retries the import.
        serverLoad = undefined;
      });
    await serverLoad;
  }
  if (serverModule) populateServers(serverModule);
  return serverModule;
}

async function ensureClientModule(): Promise<
  typeof import("./client.js") | undefined
> {
  if (!clientModule) {
    try {
      clientModule = await import("./client.js");
    } catch {
      return undefined;
    }
  }
  return clientModule;
}

export function initLsp(config: Config, ws: string): void {
  generation++;
  // Best-effort cleanup of any previously started clients.
  for (const client of clients.values()) {
    void client.shutdown().catch(() => {});
  }
  clients.clear();
  broken.clear();
  inFlight.clear();
  servers.length = 0;
  enabled = Boolean(config.lsp?.enabled);
  workspace = path.resolve(ws || process.cwd());
  registeredWorkspaces.clear();
  registeredWorkspaces.add(workspace);
  workspaceConfigs.clear();
  workspaceConfigs.set(workspace, config.lsp);
  lspConfig = config.lsp;
  if (enabled) void ensureServers();
}

/**
 * Configure daemon-wide or workspace-scoped LSP settings without clearing
 * registered multi-workspace roots.
 */
export function configureLsp(config: Config, ws?: string): void {
  const nextEnabled = Boolean(config.lsp?.enabled);
  if (ws) {
    const resolvedWs = path.resolve(ws);
    registeredWorkspaces.add(resolvedWs);
    workspaceConfigs.set(resolvedWs, config.lsp);
  } else {
    lspConfig = config.lsp;
  }
  if (!nextEnabled) {
    if (!ws && enabled) {
      enabled = false;
      generation++;
      for (const client of clients.values()) {
        void client.shutdown().catch(() => {});
      }
      clients.clear();
      broken.clear();
      inFlight.clear();
      servers.length = 0;
    }
    return;
  }
  enabled = true;
  if (!ws) {
    broken.clear();
    if (serverModule) populateServers(serverModule);
    else void ensureServers();
  } else if (!serverModule) {
    void ensureServers();
  }
}

/** Register an additional workspace root for multi-workspace daemon LSP lookups. */
export function registerLspWorkspace(ws: string, config?: Config): void {
  if (!ws) return;
  const resolvedWs = path.resolve(ws);
  registeredWorkspaces.add(resolvedWs);
  if (config) {
    workspaceConfigs.set(resolvedWs, config.lsp);
  }
}

function workspaceForFile(resolvedPath: string): string {
  const norm =
    process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
  let best: string | undefined;
  for (const root of registeredWorkspaces) {
    const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
    const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
    if (norm === normRoot || norm.startsWith(prefix)) {
      if (!best || root.length > best.length) best = root;
    }
  }
  return best ?? workspace;
}

export function lspEnabled(): boolean {
  return enabled;
}

/** Toggle LSP at runtime; disabling shuts down every running client. */
export async function setLspEnabled(next: boolean): Promise<void> {
  if (enabled === next) return;
  if (next) {
    enabled = true;
    broken.clear();
    for (const [root, cfg] of workspaceConfigs.entries()) {
      if (cfg) {
        workspaceConfigs.set(root, { ...cfg, enabled: true });
      }
    }
    if (lspConfig) {
      lspConfig = { ...lspConfig, enabled: true };
    }
    void ensureServers();
    return;
  }
  enabled = false;
  generation++;
  for (const [root, cfg] of workspaceConfigs.entries()) {
    if (cfg) {
      workspaceConfigs.set(root, { ...cfg, enabled: false });
    }
  }
  if (lspConfig) {
    lspConfig = { ...lspConfig, enabled: false };
  }
  await shutdownLsp();
}

function clientKey(serverId: string, root: string): string {
  return `${serverId}:${root}`;
}

async function getClient(filePath: string): Promise<LspClient | undefined> {
  if (!enabled) return undefined;
  const generationAtStart = generation;
  const serverApi = await ensureServers();
  if (!serverApi || !enabled || generation !== generationAtStart) {
    return undefined;
  }
  const resolvedPath = path.resolve(filePath);
  const fileWorkspace = workspaceForFile(resolvedPath);
  const wsCfg = workspaceConfigs.get(fileWorkspace);
  if (wsCfg && wsCfg.enabled === false) return undefined;
  const activeServers = wsCfg
    ? buildServersForConfig(serverApi, wsCfg)
    : servers;
  for (const server of activeServers) {
    if (!serverApi.matchesExtension(server, resolvedPath)) continue;
    const root = serverApi.resolveRoot(server, resolvedPath, fileWorkspace);
    if (!root) continue;
    const key = clientKey(server.id, root);
    if (broken.has(key)) continue;
    const existing = clients.get(key);
    if (existing) return existing;
    const running = inFlight.get(key);
    if (running) return running;
    const task = (async () => {
      try {
        const clientApi = await ensureClientModule();
        if (!clientApi) {
          broken.add(key);
          return undefined;
        }
        if (!enabled || generation !== generationAtStart) return undefined;
        const client = new clientApi.LspClient(server, root);
        await client.ready.catch(() => {});
        await client.touchFile(resolvedPath).catch(() => {});
        if (!enabled || generation !== generationAtStart) {
          await client.shutdown().catch(() => {});
          return undefined;
        }
        if (!client.readyResolved) {
          broken.add(key);
          await client.shutdown().catch(() => {});
          return undefined;
        }
        clients.set(key, client);
        return client;
      } catch {
        broken.add(key);
        return undefined;
      } finally {
        if (generation === generationAtStart) inFlight.delete(key);
      }
    })();
    inFlight.set(key, task);
    return task;
  }
  return undefined;
}

export async function touchFile(filePath: string): Promise<void> {
  if (!enabled) return;
  await getClient(filePath);
}

export async function getDiagnostics(
  filePath?: string,
): Promise<Map<string, any[]>> {
  if (!enabled) return new Map();
  if (filePath) {
    const client = await getClient(filePath);
    if (!client) return new Map();
    await client.touchFile(filePath);
    await client.waitForDiagnostics(filePath, 300);
    return client.diagnostics(filePath);
  }
  const out = new Map<string, any[]>();
  for (const client of clients.values()) {
    for (const [file, diags] of client.diagnostics()) {
      out.set(file, diags);
    }
  }
  return out;
}

export async function definition(
  filePath: string,
  line: number,
  character: number,
): Promise<unknown> {
  const client = await getClient(filePath);
  if (!client) return null;
  await client.touchFile(filePath);
  return client.definition(filePath, line, character);
}

export async function references(
  filePath: string,
  line: number,
  character: number,
): Promise<unknown> {
  const client = await getClient(filePath);
  if (!client) return null;
  await client.touchFile(filePath);
  return client.references(filePath, line, character);
}

export async function documentSymbols(filePath: string): Promise<unknown> {
  const client = await getClient(filePath);
  if (!client) return null;
  await client.touchFile(filePath);
  return client.documentSymbols(filePath);
}

export async function workspaceSymbols(query: string): Promise<unknown> {
  const responses: unknown[] = [];
  for (const client of clients.values()) {
    try {
      const r = await client.workspaceSymbols(query);
      if (r != null) responses.push(r);
    } catch {
      // Best effort.
    }
  }
  if (responses.length === 0) return null;
  if (responses.length === 1) return responses[0];
  // Aggregate arrays across multiple servers.
  const flat: unknown[] = [];
  for (const r of responses) {
    if (Array.isArray(r)) flat.push(...r);
    else flat.push(r);
  }
  return flat;
}

/** Synchronous kill for process-exit handlers: async cleanup cannot run there. */
export function killLsp(): void {
  for (const client of clients.values()) client.kill();
  clients.clear();
  broken.clear();
  inFlight.clear();
}

export async function shutdownLsp(): Promise<void> {
  for (const client of clients.values()) {
    await client.shutdown().catch(() => {});
  }
  clients.clear();
  broken.clear();
  inFlight.clear();
}
