import { readFileSync, unlinkSync } from "node:fs";
import {
  PTY_HANDOFF_ENV,
  PTY_HANDOFF_TTL_MS,
  type PtyHandoffDescriptor,
  type PtyHandoffSidecar,
  type ServiceRegistration,
} from "./protocol.js";
import { atomicWriteJson, ptyHandoffSidecarPath } from "./paths.js";
import { authHeaders, endpointFromRegistration } from "./probe.js";

function parseDescriptor(raw: unknown): PtyHandoffDescriptor | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.instanceId !== "string" ||
    record.instanceId.length === 0 ||
    typeof record.ticket !== "string" ||
    record.ticket.length === 0 ||
    typeof record.expiresAt !== "number" ||
    !Number.isFinite(record.expiresAt)
  ) {
    return undefined;
  }
  return {
    instanceId: record.instanceId,
    ticket: record.ticket,
    expiresAt: record.expiresAt,
  };
}

function parseSidecar(raw: unknown): PtyHandoffSidecar | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const source = record.source;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return undefined;
  }
  const sourceRecord = source as Record<string, unknown>;
  if (
    typeof sourceRecord.id !== "string" ||
    sourceRecord.id.length === 0 ||
    typeof sourceRecord.pid !== "number" ||
    !Number.isInteger(sourceRecord.pid) ||
    sourceRecord.pid < 0 ||
    typeof sourceRecord.url !== "string" ||
    sourceRecord.url.length === 0
  ) {
    return undefined;
  }
  if (
    typeof record.expiresAt !== "number" ||
    !Number.isFinite(record.expiresAt)
  ) {
    return undefined;
  }

  let handoff: PtyHandoffDescriptor | null;
  if (record.handoff === null) {
    handoff = null;
  } else {
    const parsed = parseDescriptor(record.handoff);
    if (!parsed) return undefined;
    handoff = parsed;
  }

  return {
    source: {
      id: sourceRecord.id,
      pid: sourceRecord.pid,
      url: sourceRecord.url,
    },
    handoff,
    expiresAt: record.expiresAt,
  };
}

/** Remove the PTY handoff sidecar file if it exists. */
export function clearPtyHandoff(registrationFile?: string): void {
  try {
    unlinkSync(ptyHandoffSidecarPath(registrationFile));
  } catch {
    // Ignore when already absent.
  }
}

/**
 * Request a PTY handoff ticket from an outgoing service and persist the sidecar
 * file atomically (`0600`). On error, logs a warning, best-effort shuts down
 * the outgoing PTY daemon, and returns `null`.
 */
export async function preparePtyHandoff(
  registrationFile: string | undefined,
  info: ServiceRegistration,
  timeoutMs = 2000,
  fetchImpl: typeof fetch = fetch,
): Promise<PtyHandoffDescriptor | null> {
  const endpoint = endpointFromRegistration(info);
  const baseUrl = info.url.replace(/\/+$/, "");
  const headers = authHeaders(endpoint);
  const sidecarPath = ptyHandoffSidecarPath(registrationFile);

  try {
    const response = await fetchImpl(`${baseUrl}/api/server/pty/handoff`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `PTY handoff request failed with status ${response.status}`,
      );
    }

    const body = (await response.json()) as unknown;
    const rawHandoff =
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      "handoff" in body
        ? (body as Record<string, unknown>).handoff
        : body;

    let handoff: PtyHandoffDescriptor | null;
    if (rawHandoff === null) {
      handoff = null;
    } else {
      const parsed = parseDescriptor(rawHandoff);
      if (!parsed) {
        throw new Error("Invalid PTY handoff descriptor returned by server");
      }
      handoff = parsed;
    }

    const sidecar: PtyHandoffSidecar = {
      source: {
        id: info.id,
        pid: info.pid,
        url: info.url,
      },
      handoff,
      expiresAt: handoff ? handoff.expiresAt : Date.now() + PTY_HANDOFF_TTL_MS,
    };

    atomicWriteJson(sidecarPath, sidecar);
    return handoff;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `Failed to prepare PTY handoff; shutting down persistent terminals: ${message}`,
    );
    clearPtyHandoff(registrationFile);
    try {
      const shutdownRes = await fetchImpl(
        `${baseUrl}/api/server/pty/shutdown`,
        {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      await shutdownRes.body?.cancel().catch(() => {});
    } catch {
      // Best effort: outgoing server shutdown will clean up if reachable.
    }
    return null;
  }
}

/** Read and validate the PTY handoff sidecar, deleting it if expired. */
export function readPtyHandoffSidecar(
  registrationFile?: string,
): PtyHandoffSidecar | undefined {
  const sidecarPath = ptyHandoffSidecarPath(registrationFile);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(sidecarPath, "utf8")) as unknown;
  } catch {
    return undefined;
  }

  const sidecar = parseSidecar(raw);
  if (!sidecar) return undefined;

  const now = Date.now();
  if (
    sidecar.expiresAt <= now ||
    (sidecar.handoff !== null && sidecar.handoff.expiresAt <= now)
  ) {
    clearPtyHandoff(registrationFile);
    return undefined;
  }

  return sidecar;
}

/** Return an environment object including `ATOM_LITE_PTY_HANDOFF` when a valid unexpired handoff exists. */
export function ptyHandoffEnvironment(
  registrationFile?: string,
  baseEnv?: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv };
  const sidecar = readPtyHandoffSidecar(registrationFile);
  if (sidecar?.handoff) {
    env[PTY_HANDOFF_ENV] = JSON.stringify(sidecar.handoff);
  }
  return env;
}

/** Remove the PTY handoff sidecar once a newer service has taken over or the sidecar has expired. */
export function completePtyHandoff(
  registrationFile: string | undefined,
  currentInfo: ServiceRegistration,
): void {
  const sidecar = readPtyHandoffSidecar(registrationFile);
  if (!sidecar) return;
  if (
    sidecar.source.id !== currentInfo.id ||
    sidecar.source.pid !== currentInfo.pid
  ) {
    clearPtyHandoff(registrationFile);
  }
}
