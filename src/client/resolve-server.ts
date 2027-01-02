import type {
  ServiceLifecycleDeps,
  ServiceStartReason,
  StandaloneHandle,
} from "../service/interfaces.js";
import {
  PASSWORD_ENV,
  SERVICE_USERNAME,
  STANDALONE_ENV,
  type Endpoint,
  type ServerInfo,
} from "../service/protocol.js";
import { VERSION } from "../version.js";
import { AtomLiteApiError, AtomLiteClient } from "./client.js";

export interface ResolveServerOptions {
  server?: string;
  standalone?: boolean;
  autostart?: boolean;
  surface?: "cli" | "headless";
  password?: string;
  version?: string;
  stderr?: (text: string) => void;
  fetch?: typeof fetch;
  deps?: Partial<ServiceLifecycleDeps>;
  env?: NodeJS.ProcessEnv;
  onStart?: (reason: ServiceStartReason, previousVersion?: string) => void;
}

export interface ResolvedServiceControls {
  reconnect(): Promise<Endpoint>;
  restart(): Promise<Endpoint>;
}

export interface ResolvedServer {
  endpoint: Endpoint;
  mode: "remote" | "service" | "standalone";
  standalone?: StandaloneHandle;
  service?: ResolvedServiceControls;
  close(): Promise<void>;
}

const REMOTE_PROBE_TIMEOUT_MS = 5_000;

async function dynamicImportRelative<T>(relativePath: string): Promise<T> {
  const specifier = new URL(relativePath, import.meta.url).href;
  return (await import(specifier)) as T;
}

async function resolveDiscover(
  deps?: Partial<ServiceLifecycleDeps>,
): Promise<ServiceLifecycleDeps["discover"]> {
  if (deps?.discover) return deps.discover;
  const mod = await dynamicImportRelative<Pick<ServiceLifecycleDeps, "discover">>(
    "../service/lifecycle.js",
  );
  return mod.discover;
}

async function resolveEnsure(
  deps?: Partial<ServiceLifecycleDeps>,
): Promise<ServiceLifecycleDeps["ensure"]> {
  if (deps?.ensure) return deps.ensure;
  const mod = await dynamicImportRelative<Pick<ServiceLifecycleDeps, "ensure">>(
    "../service/lifecycle.js",
  );
  return mod.ensure;
}

async function resolveStop(
  deps?: Partial<ServiceLifecycleDeps>,
): Promise<ServiceLifecycleDeps["stop"]> {
  if (deps?.stop) return deps.stop;
  const mod = await dynamicImportRelative<Pick<ServiceLifecycleDeps, "stop">>(
    "../service/lifecycle.js",
  );
  return mod.stop;
}

async function resolveStartStandalone(
  deps?: Partial<ServiceLifecycleDeps>,
): Promise<ServiceLifecycleDeps["startStandalone"]> {
  if (deps?.startStandalone) return deps.startStandalone;
  const mod = await dynamicImportRelative<
    Pick<ServiceLifecycleDeps, "startStandalone">
  >("../service/standalone.js");
  return mod.startStandalone;
}

async function resolveReadServiceConfig(
  deps?: Partial<ServiceLifecycleDeps>,
): Promise<ServiceLifecycleDeps["readServiceConfig"]> {
  if (deps?.readServiceConfig) return deps.readServiceConfig;
  const mod = await dynamicImportRelative<
    Pick<ServiceLifecycleDeps, "readServiceConfig">
  >("../service/config.js");
  return mod.readServiceConfig;
}

function validateAndNormalizeServerUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Invalid server URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Invalid server URL");
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    raw.includes("?") ||
    raw.includes("#") ||
    /^https?:\/\/[^/]*@/.test(raw.trim())
  ) {
    throw new Error("Invalid server URL");
  }
  return parsed.toString().replace(/\/+$/, "");
}

export async function resolveServer(
  options: ResolveServerOptions = {},
): Promise<ResolvedServer> {
  const env = options.env ?? process.env;
  const writeStderr =
    options.stderr ??
    ((text: string) => {
      process.stderr.write(text);
    });
  const clientVersion = options.version ?? VERSION;

  // 1. Mutually exclusive flags.
  if (options.server !== undefined && options.standalone) {
    throw new Error("--server and --standalone cannot be combined");
  }

  // 2. Explicit remote server URL (never spawns).
  if (options.server !== undefined) {
    const url = validateAndNormalizeServerUrl(options.server);
    const rawPassword = options.password ?? env[PASSWORD_ENV];
    const password =
      rawPassword !== undefined && rawPassword !== "" ? rawPassword : undefined;

    const client = new AtomLiteClient({
      baseUrl: url,
      password,
      fetch: options.fetch,
    });

    let info: ServerInfo;
    try {
      info = await client.info(REMOTE_PROBE_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof AtomLiteApiError) {
        if (err.status === 401) {
          if (!password) {
            throw new Error(
              `Server at ${url} requires a password; set ${PASSWORD_ENV}`,
            );
          }
          throw new Error(`Server at ${url} rejected the password`);
        }
        throw new Error(`Could not reach server at ${url}: ${err.message}`);
      }
      const msg =
        err instanceof Error &&
        err.cause instanceof Error &&
        err.cause.message &&
        err.cause.message !== err.message
          ? `${err.message} (${err.cause.message})`
          : err instanceof Error
            ? err.message
            : String(err);
      throw new Error(`Could not reach server at ${url}: ${msg}`);
    }

    if (
      typeof info?.version === "string" &&
      clientVersion &&
      info.version !== clientVersion
    ) {
      writeStderr(
        `Warning: Server at ${url} has version ${info.version}; this client is ${clientVersion}. Continuing anyway.\n`,
      );
    }

    const endpoint: Endpoint = password
      ? {
          url,
          auth: {
            type: "basic",
            username: SERVICE_USERNAME,
            password,
          },
        }
      : { url };

    return {
      endpoint,
      mode: "remote",
      close: async () => {},
    };
  }

  // 3. Standalone mode (explicit flag, env var, or disabled service config).
  let serviceDisabled = false;
  if (!options.standalone && env[STANDALONE_ENV] !== "1") {
    const readServiceConfig = await resolveReadServiceConfig(options.deps);
    serviceDisabled = readServiceConfig().disabled === true;
  }

  if (options.standalone || env[STANDALONE_ENV] === "1" || serviceDisabled) {
    const startStandalone = await resolveStartStandalone(options.deps);
    const handle = await startStandalone({ surface: options.surface });
    return {
      endpoint: handle.endpoint,
      standalone: handle,
      mode: "standalone",
      close: () => handle.close(),
    };
  }

  // 4. Headless / no-autostart mode: reuse running service if ready, else standalone.
  if (options.autostart === false) {
    const discover = await resolveDiscover(options.deps);
    const existing = await discover({ version: undefined });
    if (existing) {
      return {
        endpoint: existing,
        mode: "service",
        close: async () => {},
      };
    }
    const startStandalone = await resolveStartStandalone(options.deps);
    const handle = await startStandalone({
      surface: options.surface ?? "headless",
    });
    return {
      endpoint: handle.endpoint,
      standalone: handle,
      mode: "standalone",
      close: () => handle.close(),
    };
  }

  // 5. Default (TUI): ensure managed background service.
  const ensure = await resolveEnsure(options.deps);
  const onStart =
    options.onStart ??
    ((reason: ServiceStartReason) => {
      if (reason === "missing") {
        writeStderr("Starting background server...\n");
      } else if (reason === "version-mismatch") {
        writeStderr("Restarting background server (version mismatch)...\n");
      }
    });

  const endpoint = await ensure({
    version: clientVersion,
    onStart,
  });

  return {
    endpoint,
    mode: "service",
    service: {
      reconnect: () => ensure({ version: clientVersion }),
      restart: async () => {
        const stop = await resolveStop(options.deps);
        await stop({ terminals: "handoff" });
        return ensure({ version: clientVersion });
      },
    },
    close: async () => {},
  };
}
