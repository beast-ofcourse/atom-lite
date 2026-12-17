export const DEFAULT_TELEMETRY_ENDPOINT =
  "https://atom-lite-telemetry.beastcreates46.workers.dev";

export interface TelemetryConfigInput {
  enabled?: boolean;
  endpoint?: string | null;
}

export type TelemetryConfigSource =
  "do-not-track" | "env" | "automated" | "config" | "default";

export type TelemetryEndpointSource = "env" | "config" | "default";

export interface ResolvedTelemetryConfig {
  enabled: boolean;
  endpoint: string | null;
  source: TelemetryConfigSource;
  endpointSource: TelemetryEndpointSource;
  reason?: string;
}

function truthySignal(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false";
}

export function isAutomatedRun(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    truthySignal(env.CI) ||
    truthySignal(env.CONTINUOUS_INTEGRATION) ||
    env.NODE_ENV === "test" ||
    env.NODE_TEST_CONTEXT !== undefined ||
    env.ATOM_LITE_EVAL === "1"
  );
}

function parseEndpoint(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function validateEndpoint(url: URL): string | null {
  const where = `${url.protocol}//${url.host}`;
  if (url.username || url.password)
    return `invalid telemetry endpoint ${where}: credentials are not allowed`;
  if (url.search || url.hash)
    return `invalid telemetry endpoint ${where}: query and fragment are not allowed`;
  if (url.protocol === "https:" && url.hostname) return null;
  if (
    url.protocol === "http:" &&
    (url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]" ||
      url.hostname === "::1")
  )
    return null;
  return `invalid telemetry endpoint ${where}: https is required (http allowed only on loopback)`;
}

export function resolveTelemetryConfig(
  config: TelemetryConfigInput | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTelemetryConfig {
  let enabled: boolean;
  let source: TelemetryConfigSource;
  if (env.DO_NOT_TRACK === "1") {
    enabled = false;
    source = "do-not-track";
  } else if (env.ATOM_LITE_TELEMETRY === "0") {
    enabled = false;
    source = "env";
  } else if (env.ATOM_LITE_TELEMETRY === "1") {
    enabled = true;
    source = "env";
  } else if (isAutomatedRun(env)) {
    enabled = false;
    source = "automated";
  } else if (typeof config?.enabled === "boolean") {
    enabled = config.enabled;
    source = "config";
  } else {
    enabled = true;
    source = "default";
  }

  let endpointSource: TelemetryEndpointSource = "default";
  let chosen: URL | null = null;
  let reason: string | undefined;

  const envEndpoint = env.ATOM_LITE_TELEMETRY_ENDPOINT;
  if (envEndpoint !== undefined && envEndpoint.trim() !== "") {
    const parsed = parseEndpoint(envEndpoint);
    // Empty or unparseable env values are ignored; a parseable env endpoint
    // is authoritative and is validated below with no silent fallback.
    if (parsed) {
      chosen = parsed;
      endpointSource = "env";
    }
  }
  if (!chosen) {
    if (config?.endpoint != null) {
      const parsed = parseEndpoint(config.endpoint);
      if (parsed) {
        chosen = parsed;
        endpointSource = "config";
      } else {
        endpointSource = "config";
        reason = "invalid telemetry endpoint: not a valid URL";
      }
    } else {
      chosen = parseEndpoint(DEFAULT_TELEMETRY_ENDPOINT);
    }
  }

  if (chosen && !reason) reason = validateEndpoint(chosen) ?? undefined;

  if (reason) {
    return { enabled: false, endpoint: null, source, endpointSource, reason };
  }
  return {
    enabled,
    endpoint: chosen ? chosen.href.replace(/\/+$/, "") : null,
    source,
    endpointSource,
  };
}
