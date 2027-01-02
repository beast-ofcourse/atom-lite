import type {
  TunnelConnector,
  TunnelHandle,
  TunnelRunOptions,
} from "./interfaces.js";

export type TunnelErrorKind = "fatal" | "retriable";

export interface TunnelEnsureOptions {
  connector?: TunnelConnector;
  proxy?: string;
  timeoutMs?: number;
  stderr?: (text: string) => void;
}

export interface TunnelHostnameOptions {
  connector?: TunnelConnector;
}

export interface TunnelSupervisorOptions extends TunnelRunOptions {
  connector?: TunnelConnector;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const DEFAULT_ENSURE_TIMEOUT_MS = 300_000;
const DEFAULT_INITIAL_BACKOFF_MS = 1000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;

const PROXY_FATAL_RE = /unsupported proxy scheme|not a valid proxy URL/i;
const CERT_FATAL_PREFIX = "Certificate issuance failed";

interface OpenTunnelConnection {
  url: string;
  closed: Promise<void>;
  close(): Promise<void> | void;
}

interface OpenTunnelModuleShape {
  ensure?: (options?: { proxy?: string; timeoutMs?: number }) => Promise<void>;
  hostname?: (route?: string) => Promise<string> | string;
  connect?: (options: {
    route: string;
    target: string;
    proxy?: string;
    signal?: AbortSignal;
  }) => Promise<OpenTunnelConnection>;
  Tunnel?: OpenTunnelModuleShape;
  default?: OpenTunnelModuleShape;
}

function asError(err: unknown): Error {
  if (err instanceof Error) return err;
  return new Error(typeof err === "string" ? err : String(err));
}

function readErrorMeta(err: unknown): {
  name?: string;
  message: string;
  cause?: unknown;
} {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message,
      cause: (err as { cause?: unknown }).cause,
    };
  }
  if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    return {
      name: typeof record.name === "string" ? record.name : undefined,
      message:
        typeof record.message === "string" ? record.message : String(err),
      cause: record.cause,
    };
  }
  return { message: typeof err === "string" ? err : String(err) };
}

function isFatalMessage(message: string): boolean {
  return message.startsWith(CERT_FATAL_PREFIX) || PROXY_FATAL_RE.test(message);
}

/**
 * Classify a tunnel error as fatal (stop the tunnel supervisor without crashing
 * the local daemon) or retriable (reconnect with exponential backoff).
 */
export function classifyTunnelError(err: unknown): TunnelErrorKind {
  const meta = readErrorMeta(err);

  if (meta.name === "OpenTunnelUnavailableError") {
    return "fatal";
  }

  if (
    meta.name === "OpenTunnelClientError" &&
    meta.cause &&
    typeof meta.cause === "object" &&
    (meta.cause as { name?: unknown }).name === "OpenTunnelAttachError"
  ) {
    return "fatal";
  }

  if (isFatalMessage(meta.message)) {
    return "fatal";
  }

  if (meta.cause !== undefined) {
    const causeMeta = readErrorMeta(meta.cause);
    if (isFatalMessage(causeMeta.message)) {
      return "fatal";
    }
  }

  return "retriable";
}

export function resolveTunnelProxy(
  explicitProxy?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw =
    explicitProxy !== undefined
      ? explicitProxy
      : env.HTTPS_PROXY || env.HTTP_PROXY || env.https_proxy || env.http_proxy;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Compute the loopback target address that the tunnel should forward to when
 * the local daemon binds to `hostname:port`.
 */
export function tunnelTargetForBind(hostname: string, port: number): string {
  const trimmed = hostname.trim();
  if (
    !trimmed ||
    trimmed === "0.0.0.0" ||
    trimmed === "::" ||
    trimmed === "[::]"
  ) {
    return `127.0.0.1:${port}`;
  }
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]:${port}`;
  }
  return `${trimmed}:${port}`;
}

async function loadOpenTunnelModule(): Promise<OpenTunnelModuleShape> {
  const pkg: string = "@opentunnel/client";
  let loaded: unknown;
  try {
    loaded = await import(pkg);
  } catch (err) {
    const code =
      err && typeof err === "object"
        ? (err as { code?: unknown }).code
        : undefined;
    if (
      code === "ERR_MODULE_NOT_FOUND" ||
      code === "MODULE_NOT_FOUND" ||
      (err instanceof Error && err.message.includes(pkg))
    ) {
      const missing = new Error(
        `Remote tunnel support requires the optional "@opentunnel/client" package. ` +
          `Install it with "npm install @opentunnel/client" or pass a custom TunnelConnector.`,
        { cause: err },
      );
      missing.name = "OpenTunnelUnavailableError";
      throw missing;
    }
    throw err;
  }

  const root = loaded as OpenTunnelModuleShape;
  const candidate =
    root.connect || root.ensure || root.hostname
      ? root
      : root.Tunnel
        ? root.Tunnel
        : root.default?.Tunnel
          ? root.default.Tunnel
          : (root.default ?? root);

  if (
    !candidate ||
    typeof candidate.ensure !== "function" ||
    typeof candidate.hostname !== "function" ||
    typeof candidate.connect !== "function"
  ) {
    const invalid = new Error(
      `Loaded "@opentunnel/client" does not expose ensure/hostname/connect functions. ` +
        `Update "@opentunnel/client" or pass a custom TunnelConnector.`,
    );
    invalid.name = "OpenTunnelUnavailableError";
    throw invalid;
  }

  return candidate;
}

/**
 * Default tunnel connector backed by a lazy dynamic import of `@opentunnel/client`.
 * Local runs never import `@opentunnel/client`.
 */
export function defaultOpenTunnelConnector(): TunnelConnector {
  return {
    async ensure(options) {
      const mod = await loadOpenTunnelModule();
      const proxy = resolveTunnelProxy(options?.proxy);
      await mod.ensure!({
        ...(proxy !== undefined ? { proxy } : {}),
        ...(options?.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
      });
    },
    async hostname(route) {
      const mod = await loadOpenTunnelModule();
      return await mod.hostname!(route);
    },
    async connect(options) {
      const mod = await loadOpenTunnelModule();
      const proxy = resolveTunnelProxy(options.proxy);
      const connection = await mod.connect!({
        route: options.route,
        target: options.target,
        ...(proxy !== undefined ? { proxy } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      return {
        url: connection.url,
        closed: connection.closed,
        close: async () => {
          await connection.close();
        },
      };
    },
  };
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) {
    return Promise.resolve({ aborted: true });
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false, value });
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function ensure(options: TunnelEnsureOptions = {}): Promise<void> {
  const connector = options.connector ?? defaultOpenTunnelConnector();
  const timeoutMs = options.timeoutMs ?? DEFAULT_ENSURE_TIMEOUT_MS;
  const proxy = resolveTunnelProxy(options.proxy);
  const stderr =
    options.stderr ??
    ((text: string) => {
      process.stderr.write(text);
    });

  stderr("Setting up remote access; this can take a minute...\n");

  let timer: ReturnType<typeof setTimeout> | undefined;
  const ensurePromise = connector.ensure({
    ...(proxy !== undefined ? { proxy } : {}),
    timeoutMs,
  });
  // Suppress unhandled rejection if timeout settles first.
  ensurePromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          "Timed out creating the remote access tunnel; run the command again to resume",
        ),
      );
    }, timeoutMs);
  });

  try {
    await Promise.race([ensurePromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function hostname(
  route: string,
  options: TunnelHostnameOptions = {},
): Promise<string> {
  const connector = options.connector ?? defaultOpenTunnelConnector();
  const raw = (await connector.hostname(route))
    .trim()
    .replace(/^\.+|\.+$/g, "");
  if (!raw) {
    throw new Error("Remote tunnel connector returned an empty hostname");
  }
  const normalizedRoute = route.trim();
  if (raw.toLowerCase().startsWith(`${normalizedRoute.toLowerCase()}.`)) {
    return raw;
  }
  return `${normalizedRoute}.${raw}`;
}

function run(options: TunnelSupervisorOptions): TunnelHandle {
  const connector = options.connector ?? defaultOpenTunnelConnector();
  const initialBackoffMs = Math.max(
    0,
    options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS,
  );
  const maxBackoffMs = Math.max(
    initialBackoffMs,
    options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
  );
  const sleep = options.sleep ?? abortableSleep;

  const stopController = new AbortController();
  let stopped = false;
  let activeUrl: string | undefined;
  let activeClose: (() => Promise<void>) | undefined;

  const setUrl = (next: string | undefined) => {
    if (next === activeUrl) return;
    activeUrl = next;
    try {
      options.onURL(next);
    } catch {
      // Observer errors must not crash the supervisor loop.
    }
  };

  const reportError = (err: Error, fatal: boolean) => {
    try {
      options.onError?.(err, fatal);
    } catch {
      // Observer errors must not crash the supervisor loop.
    }
  };

  const closeActive = async () => {
    const close = activeClose;
    activeClose = undefined;
    if (!close) return;
    try {
      await close();
    } catch {
      // Best-effort close on disconnect/shutdown.
    }
  };

  const onExternalAbort = () => {
    if (stopped) return;
    stopped = true;
    stopController.abort();
    setUrl(undefined);
    void closeActive();
  };

  if (options.signal) {
    if (options.signal.aborted) {
      stopped = true;
      stopController.abort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const loop = (async () => {
    let backoffMs = initialBackoffMs;

    try {
      while (!stopped && !stopController.signal.aborted) {
        const proxy = resolveTunnelProxy(options.proxy);
        let connectResult: Awaited<ReturnType<TunnelConnector["connect"]>>;

        try {
          let abortedBeforeHandoff = false;
          const connectPromise = connector.connect({
            route: options.route,
            target: options.target,
            ...(proxy !== undefined ? { proxy } : {}),
            signal: stopController.signal,
          });
          // Ensure a late-resolving or late-rejecting connect never leaks or throws unhandled.
          connectPromise.then(
            (lateSession) => {
              if (abortedBeforeHandoff) {
                void lateSession.close().catch(() => {});
              }
            },
            () => {},
          );

          const raced = await raceWithAbort(
            connectPromise,
            stopController.signal,
          );
          if (raced.aborted) {
            abortedBeforeHandoff = true;
            break;
          }
          connectResult = raced.value;
        } catch (err) {
          if (stopped || stopController.signal.aborted) break;
          const error = asError(err);
          const fatal = classifyTunnelError(error) === "fatal";
          setUrl(undefined);
          reportError(error, fatal);
          if (fatal) break;
          await sleep(backoffMs, stopController.signal);
          backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
          continue;
        }

        if (stopped || stopController.signal.aborted) {
          await connectResult.close().catch(() => {});
          break;
        }

        // Successful connection resets exponential backoff.
        backoffMs = initialBackoffMs;
        let closedOnce = false;
        const closeSession = async () => {
          if (closedOnce) return;
          closedOnce = true;
          await connectResult.close().catch(() => {});
        };
        activeClose = closeSession;
        setUrl(connectResult.url);

        // Suppress unhandled rejection if stop() aborts while closed is still pending.
        connectResult.closed.catch(() => {});

        let disconnectErr: unknown = undefined;
        let hadDisconnectError = false;
        try {
          const racedClose = await raceWithAbort(
            connectResult.closed,
            stopController.signal,
          );
          if (racedClose.aborted || stopped || stopController.signal.aborted) {
            setUrl(undefined);
            await closeActive();
            break;
          }
        } catch (err) {
          disconnectErr = err;
          hadDisconnectError = true;
        }

        activeClose = undefined;
        setUrl(undefined);
        await closeSession();

        if (stopped || stopController.signal.aborted) break;

        if (hadDisconnectError) {
          const error = asError(disconnectErr);
          const fatal = classifyTunnelError(error) === "fatal";
          reportError(error, fatal);
          if (fatal) break;
        }

        await sleep(backoffMs, stopController.signal);
        backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
      }
    } finally {
      setUrl(undefined);
      await closeActive();
      if (options.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  })();

  // Supervisor must never produce an unhandled rejection that crashes the daemon.
  loop.catch(() => {});

  return {
    async stop(): Promise<void> {
      if (!stopped) {
        stopped = true;
        stopController.abort();
        setUrl(undefined);
      }
      await closeActive();
      await loop;
    },
    currentUrl(): string | undefined {
      return activeUrl;
    },
  };
}

export const RemoteTunnel = {
  ensure,
  hostname,
  run,
} as const;
