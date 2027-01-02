import type {
  Endpoint,
  EnsureTiming,
  ServerInfo,
  ServiceConfigData,
} from "./protocol.js";

export type ServiceStartReason = "missing" | "version-mismatch";

export type VersionMatcher = string | ((version: string) => boolean);

export interface DiscoverOptions {
  file?: string;
  version?: VersionMatcher;
  timeoutMs?: number;
}

export interface EnsureOptions {
  file?: string;
  version?: VersionMatcher;
  command?: string[];
  env?: Record<string, string | undefined>;
  timing?: Partial<EnsureTiming>;
  onStart?: (reason: ServiceStartReason, previousVersion?: string) => void;
}

export interface StopOptions {
  file?: string;
  terminals?: "clear" | "handoff";
  timing?: Partial<EnsureTiming>;
}

export interface StandaloneOptions {
  surface?: "cli" | "headless";
  port?: number;
  cwd?: string;
  command?: string[];
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export interface StandaloneHandle {
  endpoint: Endpoint;
  pid?: number;
  close(): Promise<void>;
}

export interface ServiceLifecycleDeps {
  discover(options?: DiscoverOptions): Promise<Endpoint | undefined>;
  ensure(options?: EnsureOptions): Promise<Endpoint>;
  stop(options?: StopOptions): Promise<void>;
  startStandalone(options?: StandaloneOptions): Promise<StandaloneHandle>;
  readServiceConfig(path?: string): ServiceConfigData;
}

export interface TunnelRunOptions {
  route: string;
  target: string;
  proxy?: string;
  signal?: AbortSignal;
  onURL: (url: string | undefined) => void;
  onError?: (err: Error, fatal: boolean) => void;
}

export interface TunnelConnector {
  ensure(options?: { proxy?: string; timeoutMs?: number }): Promise<void>;
  hostname(route: string): Promise<string>;
  connect(options: {
    route: string;
    target: string;
    proxy?: string;
    signal?: AbortSignal;
  }): Promise<{
    url: string;
    closed: Promise<void>;
    close(): Promise<void>;
  }>;
}

export interface TunnelHandle {
  stop(): Promise<void>;
  currentUrl(): string | undefined;
}

export interface ServiceCommandDeps {
  readConfig(): ServiceConfigData;
  writeConfig(config: ServiceConfigData): void;
  ensurePassword(): string;
  readLogs(lines: number): string;
  discover(options?: DiscoverOptions): Promise<Endpoint | undefined>;
  ensure(options?: EnsureOptions): Promise<Endpoint>;
  stop(options?: StopOptions): Promise<void>;
  fetchInfo(endpoint: Endpoint, timeoutMs?: number): Promise<ServerInfo>;
  requestPair(
    endpoint: Endpoint,
    timeoutMs?: number,
  ): Promise<{ code: string; expires_in: number }>;
  listSessions?(endpoint: Endpoint): Promise<unknown[]>;
  ensureRemoteTunnel?(): Promise<void>;
  remoteTunnelHostname?(route: string): Promise<string>;
  confirmInteractive?(prompt: string): Promise<boolean>;
  isInteractive?(): boolean;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  version?: string;
  remotePollIntervalMs?: number;
  remoteWaitTimeoutMs?: number;
}

export interface ServeRunOptions {
  mode: "default" | "service" | "stdio";
  hostname?: string;
  port?: number;
  cors?: string[];
  noBrowser?: boolean;
  share?: boolean;
  showQr?: boolean;
  workspace?: string;
  theme?: "light" | "dark";
  themeName?: string;
}

export interface ServeCommandDeps {
  runServerProcess(options: ServeRunOptions): Promise<void>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}
