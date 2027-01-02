import {
  PROTOCOL_VERSION,
  SERVICE_USERNAME,
  type Endpoint,
  type ServiceRegistration,
} from "./protocol.js";
import type { VersionMatcher } from "./interfaces.js";

export type ServiceProbeState = "ready" | "waiting" | "failed";

export interface ProbedService {
  info: ServiceRegistration;
  endpoint: Endpoint;
  version: string | undefined;
  state: ServiceProbeState;
  compatible: boolean;
}

export interface ProbeResult {
  service: ProbedService | undefined;
  timedOut: boolean;
}

export type ServiceDecision =
  | { tag: "reuse" }
  | { tag: "wait" }
  | { tag: "replace"; terminals: "handoff" | "clear" }
  | { tag: "fail"; error: Error };

/** Build an HTTP Basic Authorization header value for the service password. */
export function basicAuthHeader(
  password: string,
  username = SERVICE_USERNAME,
): string {
  const credentials = Buffer.from(`${username}:${password}`, "utf8").toString(
    "base64",
  );
  return `Basic ${credentials}`;
}

/** Build HTTP authentication headers for a service endpoint. */
export function authHeaders(endpoint: Endpoint): Record<string, string> {
  if (endpoint.auth?.type === "basic") {
    return {
      Authorization: basicAuthHeader(
        endpoint.auth.password,
        endpoint.auth.username,
      ),
    };
  }
  return {};
}

/** Construct an authenticated `Endpoint` from a `ServiceRegistration`. */
export function endpointFromRegistration(info: ServiceRegistration): Endpoint {
  return {
    url: info.url,
    auth: {
      type: "basic",
      username: SERVICE_USERNAME,
      password: info.password,
    },
  };
}

/** Check whether a reported service version satisfies an optional matcher. */
export function matchesVersion(
  version: string | undefined,
  matcher?: VersionMatcher,
): boolean {
  if (matcher === undefined) return true;
  if (version === undefined) return false;
  if (typeof matcher === "string") return version === matcher;
  return Boolean(matcher(version));
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

/** Probe a registered service via `GET /api/info` and validate its identity and protocol. */
export async function probeResult(
  info: ServiceRegistration,
  timeoutMs = 2000,
  fetchImpl: typeof fetch = fetch,
): Promise<ProbeResult> {
  const endpoint = endpointFromRegistration(info);
  const signal = AbortSignal.timeout(timeoutMs);
  const infoUrl = `${info.url.replace(/\/+$/, "")}/api/info`;

  let response: Response;
  try {
    response = await fetchImpl(infoUrl, {
      method: "GET",
      headers: authHeaders(endpoint),
      signal,
    });
  } catch (err) {
    return {
      service: undefined,
      timedOut: signal.aborted || isAbortOrTimeoutError(err),
    };
  }

  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return {
      service: {
        info,
        endpoint,
        version: info.version,
        state: "ready",
        compatible: false,
      },
      timedOut: false,
    };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (err) {
    return {
      service: undefined,
      timedOut: signal.aborted || isAbortOrTimeoutError(err),
    };
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { service: undefined, timedOut: false };
  }

  const record = body as Record<string, unknown>;
  if (
    typeof record.version !== "string" ||
    typeof record.pid !== "number" ||
    !Number.isInteger(record.pid) ||
    record.pid < 0 ||
    typeof record.protocol !== "number" ||
    !Number.isFinite(record.protocol)
  ) {
    return { service: undefined, timedOut: false };
  }

  if (
    record.pid !== info.pid ||
    (info.version !== undefined && record.version !== info.version)
  ) {
    return { service: undefined, timedOut: false };
  }

  const compatible = record.protocol === PROTOCOL_VERSION;
  const state: ServiceProbeState = response.ok
    ? "ready"
    : response.status === 500
      ? "failed"
      : "waiting";

  return {
    service: {
      info,
      endpoint,
      version: record.version,
      state,
      compatible,
    },
    timedOut: false,
  };
}

/** Decide whether to reuse, wait for, replace, or fail on a probed service. */
export function decideService(
  service: ProbedService,
  options: { version?: VersionMatcher } = {},
): ServiceDecision {
  if (
    options.version !== undefined &&
    !matchesVersion(service.version, options.version)
  ) {
    return {
      tag: "replace",
      terminals: service.state === "ready" ? "handoff" : "clear",
    };
  }

  if (!service.compatible) {
    return {
      tag: "fail",
      error: new Error(
        "Background service uses an incompatible protocol. Update this client or explicitly restart the service.",
      ),
    };
  }

  if (service.state === "ready") {
    return { tag: "reuse" };
  }

  if (service.state === "failed") {
    return {
      tag: "fail",
      error: new Error("Background service failed to start"),
    };
  }

  return { tag: "wait" };
}
