import { randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { openUrl } from "../cli/open-url.js";
import type { ServeRunOptions, TunnelHandle } from "../service/interfaces.js";
import {
  filterReservedServiceEnv,
  readServiceConfig,
  writeServiceConfig,
} from "../service/config.js";
import { incumbent } from "../service/lifecycle.js";
import {
  describePortOwner,
  formatPortConflictMessage,
} from "../service/port-owner.js";
import {
  DEFAULT_SERVICE_HOSTNAME,
  DEFAULT_SERVICE_PORT,
  PASSWORD_ENV,
  PROTOCOL_VERSION,
  PTY_HANDOFF_ENV,
  SURFACE_ENV,
  type PtyHandoffDescriptor,
  type ServiceRegistration,
} from "../service/protocol.js";
import {
  clientBaseUrl,
  createRegistrationWatcher,
  removeRegistrationIfOwned,
  writeRegistration,
} from "../service/registration.js";
import { RemoteTunnel, tunnelTargetForBind } from "../service/tunnel.js";
import { VERSION } from "../version.js";
import { findLanAddress } from "../web/lan.js";
import { startDaemon } from "./daemon.js";
import type { DaemonHandle } from "./interfaces.js";

const EADDRINUSE_INCUMBENT_WAIT_MS = 15_000;
const EADDRINUSE_POLL_MS = 100;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function parsePtyHandoff(
  raw: string | undefined,
): PtyHandoffDescriptor | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<PtyHandoffDescriptor>;
    if (
      typeof parsed.instanceId === "string" &&
      parsed.instanceId.length > 0 &&
      typeof parsed.ticket === "string" &&
      parsed.ticket.length > 0 &&
      typeof parsed.expiresAt === "number" &&
      Number.isFinite(parsed.expiresAt)
    ) {
      return {
        instanceId: parsed.instanceId,
        ticket: parsed.ticket,
        expiresAt: parsed.expiresAt,
      };
    }
  } catch {
    // Ignore malformed handoff JSON; service will start a fresh PTY daemon.
  }
  return undefined;
}

function consumeInternalEnv(): {
  passwordEnv: string | undefined;
  ptyHandoff: PtyHandoffDescriptor | undefined;
  surface: "cli" | "headless" | undefined;
} {
  const passwordEnv = process.env[PASSWORD_ENV];
  const rawHandoff = process.env[PTY_HANDOFF_ENV];
  const rawSurface = process.env[SURFACE_ENV];

  // Immediately strip internal env variables before any runtime, tool, extension,
  // or MCP child process can inherit them.
  delete process.env[PASSWORD_ENV];
  delete process.env[PTY_HANDOFF_ENV];
  delete process.env[SURFACE_ENV];

  const surface =
    rawSurface === "cli" || rawSurface === "headless" ? rawSurface : undefined;
  return {
    passwordEnv: passwordEnv || undefined,
    ptyHandoff: parsePtyHandoff(rawHandoff),
    surface,
  };
}

/**
 * Entry point for all three server process modes:
 * - `"service"`: managed background daemon (`atom-lite serve --service`)
 * - `"stdio"`: standalone private server for one client (`atom-lite serve --stdio`)
 * - `"default"`: foreground server + web UI (`atom-lite serve` / `atom-lite --serve`)
 */
export async function runServerProcess(
  options: ServeRunOptions,
): Promise<void> {
  const { passwordEnv, ptyHandoff, surface } = consumeInternalEnv();

  if (options.mode === "stdio") {
    await runStdioMode(options, passwordEnv, surface);
    return;
  }

  if (options.mode === "service") {
    await runServiceMode(options, ptyHandoff);
    return;
  }

  await runForegroundMode(options, passwordEnv);
}

async function runStdioMode(
  options: ServeRunOptions,
  passwordEnv: string | undefined,
  surface: "cli" | "headless" | undefined,
): Promise<void> {
  if (!passwordEnv) {
    process.stderr.write(
      `atom-lite: ${PASSWORD_ENV} is required for serve --stdio\n`,
    );
    process.exitCode = 1;
    return;
  }

  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? 0;
  let shutdownResolve: (() => void) | undefined;
  const shutdownSignal = new Promise<void>((res) => {
    shutdownResolve = res;
  });

  const handle = await startDaemon({
    mode: "stdio",
    hostname,
    port,
    password: passwordEnv,
    workspace: options.workspace ?? process.cwd(),
    cors: options.cors,
    ptyDaemon: false,
    resumeTurns: false,
    telemetrySurface: surface ?? "headless",
    onShutdownRequested: () => shutdownResolve?.(),
  });

  // Announce endpoint on stdout as a single JSON line.
  process.stdout.write(`${JSON.stringify({ url: handle.url })}\n`);

  const triggerShutdown = () => shutdownResolve?.();
  process.once("SIGINT", triggerShutdown);
  process.once("SIGTERM", triggerShutdown);
  process.stdin.resume();
  process.stdin.once("end", triggerShutdown);
  process.stdin.once("close", triggerShutdown);

  try {
    await shutdownSignal;
  } finally {
    process.off("SIGINT", triggerShutdown);
    process.off("SIGTERM", triggerShutdown);
    process.stdin.off("end", triggerShutdown);
    process.stdin.off("close", triggerShutdown);
    await handle.close();
  }
}

async function runServiceMode(
  options: ServeRunOptions,
  ptyHandoff: PtyHandoffDescriptor | undefined,
): Promise<void> {
  try {
    process.chdir(homedir());
  } catch {
    // Best effort on unusual environments.
  }

  const config = readServiceConfig();
  const safeEnv = filterReservedServiceEnv(config.env);
  for (const [k, v] of Object.entries(safeEnv)) {
    process.env[k] = v;
  }

  const hostname =
    options.hostname ?? config.hostname ?? DEFAULT_SERVICE_HOSTNAME;
  const port = options.port ?? config.port ?? DEFAULT_SERVICE_PORT;
  const cors = [...(config.cors ?? []), ...(options.cors ?? [])];
  const expectedUrl = clientBaseUrl(hostname, port);

  // If another contender already won and is answering at this URL, exit 0 cleanly.
  const existing = await incumbent({ url: expectedUrl });
  if (existing) {
    return;
  }

  const generatedPassword = !config.password;
  const password = config.password || randomBytes(32).toString("base64url");

  let shutdownResolve: (() => void) | undefined;
  const shutdownSignal = new Promise<void>((res) => {
    shutdownResolve = res;
  });
  const triggerShutdown = () => shutdownResolve?.();

  let handle: DaemonHandle;
  try {
    handle = await startDaemon({
      mode: "service",
      hostname,
      port,
      password,
      workspace: options.workspace ?? homedir(),
      cors,
      ptyDaemon: true,
      ptyHandoff,
      resumeTurns: true,
      deferReady: true,
      telemetrySurface: "web",
      onShutdownRequested: triggerShutdown,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EADDRINUSE") {
      // Another contender may be binding the port right now; wait up to 15 s.
      const deadline = Date.now() + EADDRINUSE_INCUMBENT_WAIT_MS;
      while (Date.now() < deadline) {
        const winner = await incumbent({ url: expectedUrl });
        if (winner) return;
        await sleep(EADDRINUSE_POLL_MS);
      }
      const owner = describePortOwner(port, hostname);
      process.stderr.write(
        `${formatPortConflictMessage(port, hostname, owner)}\n`,
      );
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  const registration: ServiceRegistration = {
    id: randomUUID(),
    version: VERSION,
    protocol: PROTOCOL_VERSION,
    url: handle.url,
    pid: process.pid,
    password,
    startedAt: new Date().toISOString(),
  };

  let watcher: { stop(): void } | undefined;
  let tunnel: TunnelHandle | undefined;

  try {
    if (generatedPassword) {
      const latest = readServiceConfig();
      if (!latest.password) {
        writeServiceConfig({ ...latest, password });
      }
    }
    writeRegistration(registration);

    watcher = createRegistrationWatcher(registration, () => {
      process.stderr.write(
        "atom-lite: service registration replaced; shutting down\n",
      );
      triggerShutdown();
    });

    if (config.remote?.route) {
      const target = tunnelTargetForBind(hostname, handle.port);
      tunnel = RemoteTunnel.run({
        route: config.remote.route,
        target,
        onURL: (url) => {
          handle.setTunnelUrl(url);
        },
        onError: (err, fatal) => {
          process.stderr.write(
            `atom-lite: remote tunnel ${fatal ? "fatal " : ""}error: ${err.message}\n`,
          );
        },
      });
    }

    handle.status.ready();

    // Asynchronous boot sweep: never blocks /api/info readiness.
    void handle.sessions.resumeInterruptedTurns().catch((err) => {
      process.stderr.write(
        `atom-lite: interrupted-turn resume sweep error: ${
          err instanceof Error ? err.message : String(err)
        }\n`,
      );
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`atom-lite: service boot failed: ${msg}\n`);
    handle.status.fail(msg);
  }

  process.once("SIGINT", triggerShutdown);
  process.once("SIGTERM", triggerShutdown);

  try {
    await shutdownSignal;
  } finally {
    process.off("SIGINT", triggerShutdown);
    process.off("SIGTERM", triggerShutdown);
    watcher?.stop();
    if (tunnel) {
      await tunnel.stop().catch(() => {});
    }
    await handle.close();
    removeRegistrationIfOwned(registration);
  }
}

async function runForegroundMode(
  options: ServeRunOptions,
  passwordEnv: string | undefined,
): Promise<void> {
  const share = Boolean(options.share);
  let lanAddress: string | undefined;
  if (share) {
    lanAddress = findLanAddress();
    if (!lanAddress) {
      process.stderr.write("atom-lite: no LAN IPv4 address found\n");
      process.exitCode = 1;
      return;
    }
  }

  const hostname = share ? "0.0.0.0" : (options.hostname ?? "127.0.0.1");
  const port = options.port ?? DEFAULT_SERVICE_PORT;
  const password = passwordEnv || randomBytes(24).toString("base64url");
  const workspace = options.workspace
    ? resolve(options.workspace)
    : process.cwd();

  let shutdownResolve: (() => void) | undefined;
  const shutdownSignal = new Promise<void>((res) => {
    shutdownResolve = res;
  });
  const triggerShutdown = () => shutdownResolve?.();

  const handle = await startDaemon({
    mode: "foreground",
    hostname,
    port,
    password,
    workspace,
    cors: options.cors,
    allowedHost: lanAddress,
    webTheme: options.theme,
    webThemeName: options.themeName,
    ptyDaemon: false,
    resumeTurns: false,
    portScanFallback: port === 0 ? 0 : 20,
    telemetrySurface: "web",
    onShutdownRequested: triggerShutdown,
  });

  const encodedToken = encodeURIComponent(password);
  const localUrl = `${handle.url}/?token=${encodedToken}`;

  if (share && lanAddress) {
    const sharedUrl = `http://${lanAddress}:${handle.port}/?token=${encodedToken}`;
    process.stdout.write(`atom-lite: local web UI at ${localUrl}\n`);
    process.stdout.write(`atom-lite: shared UI at ${sharedUrl}\n`);
    if (options.showQr !== false) {
      try {
        const { default: QRCode } = await import("qrcode");
        const qr = await QRCode.toString(sharedUrl, {
          type: "terminal",
          small: true,
        });
        process.stdout.write(`${qr.endsWith("\n") ? qr : `${qr}\n`}`);
      } catch {
        // Best effort QR rendering.
      }
    }
  } else {
    process.stdout.write(`atom-lite: web UI at ${localUrl}\n`);
    if (!options.noBrowser) {
      openUrl(localUrl);
    }
  }

  process.once("SIGINT", triggerShutdown);
  process.once("SIGTERM", triggerShutdown);

  try {
    await shutdownSignal;
  } finally {
    process.off("SIGINT", triggerShutdown);
    process.off("SIGTERM", triggerShutdown);
    await handle.close();
  }
}
