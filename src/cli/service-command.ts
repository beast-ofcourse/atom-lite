import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import type { ServiceCommandDeps } from "../service/interfaces.js";
import {
  RESERVED_SERVICE_ENV_VARS,
  type Endpoint,
  type ServerInfo,
  type ServiceConfigData,
} from "../service/protocol.js";
import { RemoteTunnel } from "../service/tunnel.js";
import { VERSION } from "../version.js";

export const SERVICE_HELP_TEXT =
  [
    "Usage: atom-lite service <subcommand> [options]",
    "",
    "Subcommands:",
    "  start                       Start (or ensure) the background service",
    "  stop                        Stop the background service and clear terminals",
    "  restart                     Restart the background service with terminal handoff",
    "  status [--json]             Show background service status",
    "  health                      Fetch full health info JSON from the running service",
    "  sessions [--json]           List live sessions on the running service",
    "  logs [--lines N]            Print the last N lines of service logs (default: 50)",
    "  get [key] [name]            Read service configuration",
    "  set <key> <value> [nested]  Update service configuration",
    "  unset <key> [name]          Remove a service configuration value",
    "  pair [--remote] [--url URL] [--yes]",
    "                              Generate a one-time browser pairing link",
    "",
    "Config keys: disabled, hostname, port, password, cors, env, remote",
    "Options: --help, -h, --version",
  ].join("\n") + "\n";

const DEFAULT_LOG_LINES = 50;
const DEFAULT_REMOTE_POLL_INTERVAL_MS = 1000;
const DEFAULT_REMOTE_WAIT_TIMEOUT_MS = 180_000;

export const CORS_VALIDATION_ERROR =
  "CORS must be a comma-separated list of HTTP(S) origins without paths or trailing slashes";

/** Validate a single HTTP(S) CORS origin without paths, queries, fragments, credentials, or trailing slashes. */
export function isValidCorsOrigin(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  if (!parsed.hostname) return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    return false;
  }
  if (raw.endsWith("/") || raw.includes("?") || raw.includes("#")) {
    return false;
  }
  return true;
}

/** Parse and validate a comma-separated list of HTTP(S) origins. */
export function parseCorsOrigins(
  raw: string,
): { ok: true; origins: string[] } | { ok: false; error: string } {
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => !part)) {
    return { ok: false, error: CORS_VALIDATION_ERROR };
  }
  const origins: string[] = [];
  for (const part of parts) {
    if (!isValidCorsOrigin(part)) {
      return { ok: false, error: CORS_VALIDATION_ERROR };
    }
    origins.push(new URL(part).origin);
  }
  return { ok: true, origins };
}

export function isLoopbackHostname(hostname: string): boolean {
  const bare = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  if (!bare) return false;
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  if (bare === "::1" || bare === "::ffff:127.0.0.1") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)) {
    const octets = bare.split(".").map(Number);
    return octets.every((octet) => octet >= 0 && octet <= 255);
  }
  return false;
}

export function isLoopbackUrl(urlString: string): boolean {
  try {
    return isLoopbackHostname(new URL(urlString).hostname);
  } catch {
    return false;
  }
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function parsePositiveInt(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) return undefined;
  return n;
}

function parsePortStrict(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return undefined;
  return n;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function defaultConfirmInteractive(prompt: string): Promise<boolean> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await rl.question(prompt);
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  } finally {
    rl.close();
  }
}

async function fetchSessionsHttp(endpoint: Endpoint): Promise<unknown[]> {
  const headers: Record<string, string> = {};
  if (endpoint.auth?.type === "basic") {
    const token = Buffer.from(
      `${endpoint.auth.username}:${endpoint.auth.password}`,
      "utf8",
    ).toString("base64");
    headers.Authorization = `Basic ${token}`;
  }
  const url = `${stripTrailingSlash(endpoint.url)}/api/sessions`;
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`Failed to fetch sessions (HTTP ${response.status})`);
  }
  const data = (await response.json()) as unknown;
  if (Array.isArray(data)) return data;
  if (
    data &&
    typeof data === "object" &&
    Array.isArray((data as { sessions?: unknown }).sessions)
  ) {
    return (data as { sessions: unknown[] }).sessions;
  }
  return [];
}

function formatSessionLine(item: unknown): string {
  if (!item || typeof item !== "object") {
    return String(item);
  }
  const record = item as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : undefined;
  const title = typeof record.title === "string" ? record.title : undefined;
  const workspace =
    typeof record.workspace === "string" ? record.workspace : undefined;
  const running = record.running === true;
  if (!id) return JSON.stringify(item);
  const parts = [id];
  if (title) parts.push(title);
  if (workspace) parts.push(`(${workspace})`);
  if (running) parts.push("[running]");
  return parts.join("  ");
}

function sanitizeConfigForDisplay(
  config: ServiceConfigData,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (key === "password" || value === undefined) continue;
    if (key === "remote") {
      result.remote = {};
    } else {
      result[key] = value;
    }
  }
  return result;
}

function findMatchingRemoteUrl(
  info: ServerInfo,
  expectedHost: string,
): string | undefined {
  const target = expectedHost.trim().toLowerCase();
  for (const candidate of info.urls) {
    try {
      const parsed = new URL(candidate);
      if (parsed.hostname.toLowerCase() === target) {
        return stripTrailingSlash(candidate);
      }
    } catch {
      // Ignore malformed URL entries.
    }
  }
  return undefined;
}

async function defaultServiceCommandDeps(
  out: (text: string) => void,
  err: (text: string) => void,
): Promise<ServiceCommandDeps> {
  const [configMod, lifecycleMod, clientMod] = await Promise.all([
    import("../service/config.js"),
    import("../service/lifecycle.js"),
    import("../client/client.js"),
  ]);
  const makeClient = (endpoint: Endpoint) =>
    new clientMod.AtomLiteClient({
      baseUrl: endpoint.url,
      password: endpoint.auth?.password,
    });
  return {
    readConfig: () => configMod.readServiceConfig(),
    writeConfig: (cfg) => configMod.writeServiceConfig(cfg),
    ensurePassword: () => configMod.ensureServicePassword(),
    readLogs: (lines) => configMod.readServiceLogs(lines),
    discover: (opts) => lifecycleMod.discover(opts),
    ensure: (opts) => lifecycleMod.ensure(opts),
    stop: (opts) => lifecycleMod.stop(opts),
    fetchInfo: (endpoint, timeoutMs) => makeClient(endpoint).info(timeoutMs),
    requestPair: (endpoint) => makeClient(endpoint).pair(),
    listSessions: async (endpoint) => makeClient(endpoint).listSessions(),
    ensureRemoteTunnel: () => RemoteTunnel.ensure({ stderr: err }),
    remoteTunnelHostname: (route) => RemoteTunnel.hostname(route),
    stdout: out,
    stderr: err,
    version: VERSION,
  };
}

export async function runServiceCommand(
  args: string[],
  deps?: ServiceCommandDeps,
): Promise<number> {
  const out =
    deps?.stdout ??
    ((text: string) => {
      process.stdout.write(text);
    });
  const err =
    deps?.stderr ??
    ((text: string) => {
      process.stderr.write(text);
    });

  const fail = (message: string): number => {
    err(`atom-lite: ${message}\n`);
    return 1;
  };

  if (args.length === 0) {
    out(SERVICE_HELP_TEXT);
    return 0;
  }

  const subcommand = args[0];
  const rest = args.slice(1);

  if (subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    out(SERVICE_HELP_TEXT);
    return 0;
  }

  if (subcommand === "--version" || subcommand === "-v") {
    out(`${deps?.version ?? VERSION}\n`);
    return 0;
  }

  const resolvedDeps = deps ?? (await defaultServiceCommandDeps(out, err));
  deps = resolvedDeps;

  try {
    switch (subcommand) {
      case "start": {
        for (const arg of rest) {
          if (arg === "--help" || arg === "-h") {
            out(SERVICE_HELP_TEXT);
            return 0;
          }
          return fail(`Unknown option: ${arg}`);
        }
        const endpoint = await deps.ensure({ version: deps.version });
        out(`${endpoint.url}\n`);
        return 0;
      }

      case "stop": {
        for (const arg of rest) {
          if (arg === "--help" || arg === "-h") {
            out(SERVICE_HELP_TEXT);
            return 0;
          }
          return fail(`Unknown option: ${arg}`);
        }
        await deps.stop({ terminals: "clear" });
        return 0;
      }

      case "restart": {
        for (const arg of rest) {
          if (arg === "--help" || arg === "-h") {
            out(SERVICE_HELP_TEXT);
            return 0;
          }
          return fail(`Unknown option: ${arg}`);
        }
        await deps.stop({ terminals: "handoff" });
        const endpoint = await deps.ensure({ version: deps.version });
        out(`${endpoint.url}\n`);
        return 0;
      }

      case "status": {
        let json = false;
        for (const arg of rest) {
          if (arg === "--help" || arg === "-h") {
            out(SERVICE_HELP_TEXT);
            return 0;
          }
          if (arg === "--json") {
            json = true;
          } else {
            return fail(`Unknown option: ${arg}`);
          }
        }
        const endpoint = await deps.discover({ version: undefined });
        if (!endpoint) {
          out(json ? '{"status":"stopped"}\n' : "stopped\n");
          return 0;
        }
        if (json) {
          const info = await deps.fetchInfo(endpoint);
          out(JSON.stringify(info, null, 2) + "\n");
        } else {
          out(`${endpoint.url}\n`);
        }
        return 0;
      }

      case "health": {
        for (const arg of rest) {
          if (arg === "--help" || arg === "-h") {
            out(SERVICE_HELP_TEXT);
            return 0;
          }
          return fail(`Unknown option: ${arg}`);
        }
        const endpoint = await deps.discover({ version: undefined });
        if (!endpoint) {
          return fail("stopped");
        }
        const info = await deps.fetchInfo(endpoint);
        out(JSON.stringify(info, null, 2) + "\n");
        return 0;
      }

      case "sessions": {
        let json = false;
        for (const arg of rest) {
          if (arg === "--help" || arg === "-h") {
            out(SERVICE_HELP_TEXT);
            return 0;
          }
          if (arg === "--json") {
            json = true;
          } else {
            return fail(`Unknown option: ${arg}`);
          }
        }
        const endpoint = await deps.discover({ version: undefined });
        if (!endpoint) {
          return fail("stopped");
        }
        const sessions = deps.listSessions
          ? await deps.listSessions(endpoint)
          : await fetchSessionsHttp(endpoint);
        if (json) {
          out(JSON.stringify(sessions, null, 2) + "\n");
        } else if (sessions.length === 0) {
          out("No sessions.\n");
        } else {
          for (const session of sessions) {
            out(`${formatSessionLine(session)}\n`);
          }
        }
        return 0;
      }

      case "logs": {
        let lines = DEFAULT_LOG_LINES;
        for (let i = 0; i < rest.length; i++) {
          const arg = rest[i];
          if (arg === "--help" || arg === "-h") {
            out(SERVICE_HELP_TEXT);
            return 0;
          }
          if (arg === "--lines" || arg === "-n") {
            const raw = rest[++i];
            if (raw === undefined) {
              return fail("Lines must be a positive integer");
            }
            const parsed = parsePositiveInt(raw);
            if (parsed === undefined) {
              return fail("Lines must be a positive integer");
            }
            lines = parsed;
          } else if (arg.startsWith("--lines=")) {
            const raw = arg.slice("--lines=".length);
            const parsed = parsePositiveInt(raw);
            if (parsed === undefined) {
              return fail("Lines must be a positive integer");
            }
            lines = parsed;
          } else if (arg.startsWith("-n=")) {
            const raw = arg.slice("-n=".length);
            const parsed = parsePositiveInt(raw);
            if (parsed === undefined) {
              return fail("Lines must be a positive integer");
            }
            lines = parsed;
          } else {
            return fail(`Unknown option: ${arg}`);
          }
        }
        const content = deps.readLogs(lines);
        if (content.length > 0) {
          out(content.endsWith("\n") ? content : `${content}\n`);
        }
        return 0;
      }

      case "get": {
        if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
          out(SERVICE_HELP_TEXT);
          return 0;
        }
        const config = deps.readConfig();
        if (rest.length === 0) {
          out(JSON.stringify(sanitizeConfigForDisplay(config), null, 2) + "\n");
          return 0;
        }

        const key = rest[0];
        if (key !== "env" && rest.length > 1) {
          return fail("Usage: atom-lite service get <key>");
        }
        if (key === "env" && rest.length > 2) {
          return fail("Usage: atom-lite service get env [key]");
        }

        switch (key) {
          case "disabled":
            out(`${config.disabled === true ? "true" : "false"}\n`);
            return 0;
          case "hostname":
            out(`${config.hostname ?? ""}\n`);
            return 0;
          case "port":
            out(`${config.port !== undefined ? String(config.port) : ""}\n`);
            return 0;
          case "password":
            out(`${deps.ensurePassword()}\n`);
            return 0;
          case "cors":
            out(`${JSON.stringify(config.cors ?? [])}\n`);
            return 0;
          case "env": {
            const envName = rest[1];
            if (envName !== undefined) {
              out(`${config.env?.[envName] ?? ""}\n`);
            } else {
              out(JSON.stringify(config.env ?? {}, null, 2) + "\n");
            }
            return 0;
          }
          case "remote":
            out(`${config.remote ? "true" : "false"}\n`);
            return 0;
          default:
            return fail(`Unknown service config key: ${key}`);
        }
      }

      case "set": {
        if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
          out(SERVICE_HELP_TEXT);
          return 0;
        }
        if (rest.length === 0) {
          return fail("Usage: atom-lite service set <key> <value>");
        }
        const key = rest[0];
        if (key === "env") {
          if (rest.length !== 3) {
            return fail("Usage: atom-lite service set env <key> <value>");
          }
          const envKey = rest[1];
          const envVal = rest[2];
          if (!envKey || envKey.includes("=")) {
            return fail(`Invalid environment variable name: ${envKey}`);
          }
          if (RESERVED_SERVICE_ENV_VARS.has(envKey)) {
            return fail(
              `Cannot override reserved environment variable: ${envKey}`,
            );
          }
          const config = deps.readConfig();
          await deps.stop();
          deps.writeConfig({
            ...config,
            env: {
              ...(config.env ?? {}),
              [envKey]: envVal,
            },
          });
          return 0;
        }

        if (rest.length !== 2) {
          return fail("Usage: atom-lite service set <key> <value>");
        }

        const value = rest[1];
        const config = deps.readConfig();

        switch (key) {
          case "disabled": {
            if (value !== "true" && value !== "false") {
              return fail("Disabled must be true or false");
            }
            const disabled = value === "true";
            if (disabled) {
              await deps.stop({ terminals: "clear" });
            }
            deps.writeConfig({ ...config, disabled });
            return 0;
          }

          case "hostname": {
            const trimmed = value.trim();
            if (!trimmed) {
              return fail("Hostname cannot be empty");
            }
            await deps.stop();
            deps.writeConfig({ ...config, hostname: trimmed });
            return 0;
          }

          case "port": {
            const port = parsePortStrict(value);
            if (port === undefined) {
              return fail("Port must be between 1 and 65535");
            }
            await deps.stop();
            deps.writeConfig({ ...config, port });
            return 0;
          }

          case "password": {
            if (!value) {
              return fail("Password cannot be empty");
            }
            await deps.stop();
            deps.writeConfig({ ...config, password: value });
            return 0;
          }

          case "cors": {
            const parsed = parseCorsOrigins(value);
            if (!parsed.ok) {
              return fail(parsed.error);
            }
            await deps.stop();
            deps.writeConfig({ ...config, cors: parsed.origins });
            return 0;
          }

          case "remote": {
            if (value !== "true" && value !== "false") {
              return fail("Remote must be true or false");
            }
            if (value === "true") {
              await deps.ensureRemoteTunnel?.();
              await deps.stop();
              const route =
                config.remote?.route ?? randomBytes(8).toString("hex");
              deps.writeConfig({
                ...config,
                remote: { route },
                remoteAccepted: true,
              });
            } else {
              await deps.stop();
              const next: ServiceConfigData = {
                ...config,
                remoteAccepted: true,
              };
              delete next.remote;
              deps.writeConfig(next);
            }
            return 0;
          }

          default:
            return fail(`Unknown service config key: ${key}`);
        }
      }

      case "unset": {
        if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
          out(SERVICE_HELP_TEXT);
          return 0;
        }
        if (rest.length === 0) {
          return fail("Usage: atom-lite service unset <key>");
        }
        const key = rest[0];
        if (key === "env") {
          if (rest.length !== 2) {
            return fail("Usage: atom-lite service unset env <key>");
          }
          const envKey = rest[1];
          const config = deps.readConfig();
          await deps.stop();
          const next: ServiceConfigData = { ...config };
          if (config.env) {
            const nextEnv = { ...config.env };
            delete nextEnv[envKey];
            if (Object.keys(nextEnv).length === 0) {
              delete next.env;
            } else {
              next.env = nextEnv;
            }
          }
          deps.writeConfig(next);
          return 0;
        }

        if (rest.length !== 1) {
          return fail("Usage: atom-lite service unset <key>");
        }

        const config = deps.readConfig();
        switch (key) {
          case "disabled": {
            const next: ServiceConfigData = { ...config };
            delete next.disabled;
            deps.writeConfig(next);
            return 0;
          }

          case "hostname":
          case "port":
          case "password":
          case "cors": {
            await deps.stop();
            const next: ServiceConfigData = { ...config };
            delete next[key];
            deps.writeConfig(next);
            return 0;
          }

          case "remote": {
            await deps.stop();
            const next: ServiceConfigData = {
              ...config,
              remoteAccepted: true,
            };
            delete next.remote;
            deps.writeConfig(next);
            return 0;
          }

          default:
            return fail(`Unknown service config key: ${key}`);
        }
      }

      case "pair": {
        let remote = false;
        let yes = false;
        let customUrl: string | undefined;

        for (let i = 0; i < rest.length; i++) {
          const arg = rest[i];
          if (arg === "--help" || arg === "-h") {
            out(SERVICE_HELP_TEXT);
            return 0;
          }
          if (arg === "--remote") {
            remote = true;
          } else if (arg === "--yes" || arg === "-y") {
            yes = true;
          } else if (arg === "--url") {
            const value = rest[++i];
            if (!value) {
              return fail("--url requires a value");
            }
            customUrl = value;
          } else if (arg.startsWith("--url=")) {
            const value = arg.slice("--url=".length);
            if (!value) {
              return fail("--url requires a value");
            }
            customUrl = value;
          } else {
            return fail(`Unknown option: ${arg}`);
          }
        }

        let config = deps.readConfig();
        if (config.disabled === true) {
          return fail(
            "Pairing requires the background service; run `atom-lite service unset disabled` first",
          );
        }

        if (remote && customUrl !== undefined) {
          return fail("--remote cannot be combined with --url");
        }

        let normalizedCustomUrl: string | undefined;
        if (customUrl !== undefined) {
          let parsed: URL;
          try {
            parsed = new URL(customUrl);
          } catch {
            return fail(`Invalid URL: ${customUrl}`);
          }
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return fail(`URL must use http or https: ${customUrl}`);
          }
          normalizedCustomUrl = stripTrailingSlash(customUrl);
        }

        let route = config.remote?.route;
        if (remote && !config.remote) {
          if (!config.remoteAccepted) {
            err(
              "This will expose your Atom-lite server to the internet.\n" +
                "Traffic is end-to-end encrypted, and access requires your server password.\n" +
                "To pair locally instead, run `atom-lite service pair` without the --remote flag.\n",
            );
            if (!yes) {
              const interactive = deps.isInteractive
                ? deps.isInteractive()
                : Boolean(process.stdin.isTTY && process.stdout.isTTY);
              if (!interactive) {
                err("Run interactively or pass --yes to continue.\n");
                return 1;
              }
              const confirm =
                deps.confirmInteractive ?? defaultConfirmInteractive;
              const accepted = await confirm("Continue? [y/N] ");
              if (!accepted) {
                return 1;
              }
            }
          }

          await deps.ensureRemoteTunnel?.();
          await deps.stop();
          route = randomBytes(8).toString("hex");
          config = {
            ...config,
            remote: { route },
            remoteAccepted: true,
          };
          deps.writeConfig(config);
        }

        const endpoint = await deps.ensure({ version: deps.version });

        let targetUrls: string[];
        if (normalizedCustomUrl !== undefined) {
          targetUrls = [normalizedCustomUrl];
        } else if (remote) {
          const activeRoute = route!;
          const expectedHost = deps.remoteTunnelHostname
            ? await deps.remoteTunnelHostname(activeRoute)
            : await RemoteTunnel.hostname(activeRoute);

          const pollIntervalMs =
            deps.remotePollIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS;
          const waitTimeoutMs =
            deps.remoteWaitTimeoutMs ?? DEFAULT_REMOTE_WAIT_TIMEOUT_MS;
          const deadline = Date.now() + waitTimeoutMs;

          let matchedUrl: string | undefined;
          for (;;) {
            try {
              const info = await deps.fetchInfo(endpoint);
              matchedUrl = findMatchingRemoteUrl(info, expectedHost);
            } catch {
              // Daemon may still be initializing tunnel; retry until deadline.
            }
            if (matchedUrl !== undefined) break;
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            await sleepMs(Math.min(pollIntervalMs, remaining));
          }

          if (matchedUrl === undefined) {
            err(
              "Timed out waiting for the remote tunnel; run `atom-lite service pair --remote` again to retry.\n" +
                "Behind an HTTP proxy, give the background service its address with `atom-lite service set env HTTPS_PROXY <url>` (and `NODE_USE_ENV_PROXY=1` on Node 22, or `NO_PROXY` for hosts to reach directly).\n",
            );
            return 1;
          }
          targetUrls = [matchedUrl];
        } else {
          const info = await deps.fetchInfo(endpoint);
          const rawUrls = info.urls.length > 0 ? info.urls : [endpoint.url];
          targetUrls = [...new Set(rawUrls.map(stripTrailingSlash))];
        }

        const { code } = await deps.requestPair(endpoint);
        const encodedCode = encodeURIComponent(code);
        const links = targetUrls.map(
          (base) => `${base}/auth/connect/${encodedCode}`,
        );

        out(
          "Open a link to connect. Links work once and expire in 5 minutes.\n",
        );
        for (const link of links) {
          out(`${link}\n`);
        }

        const nonLoopback = links.filter((link) => !isLoopbackUrl(link));
        if (nonLoopback.length > 0) {
          const { default: QRCode } = await import("qrcode");
          for (const link of nonLoopback) {
            const qr = await QRCode.toString(link, {
              type: "terminal",
              small: true,
            });
            if (nonLoopback.length > 1) {
              out(`\n${link}\n`);
            } else {
              out("\n");
            }
            out(qr.endsWith("\n") ? qr : `${qr}\n`);
          }
        } else if (links.length > 0) {
          const parsed = new URL(links[0]);
          const port =
            parsed.port || (parsed.protocol === "https:" ? "443" : "80");
          const bindHost = parsed.hostname;
          out(
            `\nThis service is only reachable on loopback. From another machine, forward the port over SSH:\n` +
              `  ssh -L ${port}:${bindHost}:${port} <host>\n` +
              `Or listen on all interfaces with \`atom-lite service set hostname 0.0.0.0\`.\n`,
          );
        }

        return 0;
      }

      default:
        return fail(`Unknown service subcommand: ${subcommand}`);
    }
  } catch (thrown) {
    return fail(thrown instanceof Error ? thrown.message : String(thrown));
  }
}
