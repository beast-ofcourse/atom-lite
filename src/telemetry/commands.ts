import { randomUUID } from "node:crypto";
import { buildAppInfo, buildBatch, buildEvent } from "./events.js";
import type { ResolvedTelemetryConfig } from "./config.js";
import type { TelemetryEmitter } from "./client.js";
import type { TelemetryIdentityStore } from "./identity.js";
import type { TelemetryQueue } from "./queue.js";
import { VERSION } from "../version.js";
import { updateUserConfig } from "../config/write.js";

export interface TelemetryCommandDeps {
  config: ResolvedTelemetryConfig;
  identity: TelemetryIdentityStore;
  emitter: TelemetryEmitter;
  queue: TelemetryQueue;
  /** Sink for command output (appendLine in the TUI). */
  write(line: string): void;
  /** User config path override for tests; defaults to the user config. */
  configPath?: string;
}

const USAGE =
  "usage: /telemetry [status|on|off|preview|reset-id|delete-data confirm]";

function endpointHost(endpoint: string | null): string {
  if (endpoint === null) return "none (sending disabled)";
  try {
    const url = new URL(endpoint);
    return url.host;
  } catch {
    return "invalid";
  }
}

export async function runTelemetryCommand(
  args: string,
  deps: TelemetryCommandDeps,
): Promise<void> {
  const [sub, ...rest] = args.trim().split(/\s+/).filter(Boolean);
  const { config, identity, emitter, queue, write } = deps;

  switch (sub ?? "status") {
    case "status": {
      write(`telemetry: ${config.enabled ? "on" : "off"}`);
      write(`  decided by: ${config.source}`);
      write(`  endpoint: ${endpointHost(config.endpoint)}`);
      if (config.reason) write(`  note: ${config.reason}`);
      write(`  install id: ${identity.peekInstallId() ? "present" : "absent"}`);
      return;
    }
    case "on":
    case "off": {
      const enabled = sub === "on";
      updateUserConfig((raw) => {
        const section =
          raw.telemetry && typeof raw.telemetry === "object"
            ? (raw.telemetry as Record<string, unknown>)
            : {};
        raw.telemetry = { ...section, enabled };
      }, deps.configPath);
      write(
        `telemetry ${enabled ? "enabled" : "disabled"} in user config; applies from the next start`,
      );
      return;
    }
    case "preview": {
      const app = buildAppInfo({ version: VERSION, surface: "cli" });
      const existing = identity.peekInstallId();
      const installId = existing ?? randomUUID();
      const sessionId = randomUUID();
      const ts = new Date().toISOString();
      const batch = buildBatch([
        buildEvent({ installId, sessionId, ts, app }, { name: "heartbeat" }),
        buildEvent(
          { installId, sessionId, ts, app },
          { name: "session_start", resumed: false },
        ),
      ]);
      if (existing === null) {
        write(
          "preview only: no install id exists yet, so a temporary one is shown; nothing was saved",
        );
      }
      write(JSON.stringify(batch, null, 2));
      return;
    }
    case "reset-id": {
      identity.resetInstallId();
      queue.clear();
      write("install id rotated and queued events dropped");
      return;
    }
    case "delete-data": {
      if (rest[0] !== "confirm") {
        write(
          "delete-data erases this install's data from the telemetry server, then rotates the local id.",
        );
        write("Run '/telemetry delete-data confirm' to proceed.");
        return;
      }
      if (identity.peekInstallId() === null) {
        write("nothing to delete: no install id on this machine");
        return;
      }
      if (!(await emitter.erase())) {
        write(
          "delete failed: server unreachable or refused; the install id was kept so you can retry",
        );
        return;
      }
      identity.resetInstallId();
      queue.clear();
      write("server data erased; install id rotated");
      return;
    }
    default:
      write(USAGE);
  }
}
