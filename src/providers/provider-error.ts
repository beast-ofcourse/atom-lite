export type ProviderErrorKind =
  | "authentication"
  | "quota"
  | "rate_limit"
  | "provider_internal"
  | "transport"
  | "invalid_request"
  | "content_policy"
  | "invalid_output"
  | "unknown";

export type ProviderDelivery =
  "not-sent" | "rejected" | "ambiguous" | "accepted";

export interface ProviderErrorOptions {
  status?: number;
  body?: string;
  retryAfterMs?: number;
  transportCode?: string;
  delivery?: ProviderDelivery;
  interruptedStream?: boolean;
  shouldRetryOverride?: boolean;
  cause?: unknown;
}

const UNREACHABLE_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
]);

const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

const AUTH_CODES = new Set([
  "authentication_error",
  "permission_error",
  "permission_denied",
  "api_key_invalid",
  "invalid_api_key",
]);

const QUOTA_CODES = new Set([
  "insufficient_quota",
  "usage_not_included",
  "billing_error",
  "gousagelimiterror",
  "budgetlimiterror",
  "freeusagelimiterror",
  "creditlimitexceeded",
]);

const INVALID_REQUEST_CODES = new Set([
  "model_not_found",
  "invalid_prompt",
  "invalid_request",
  "invalid_request_error",
  "validationexception",
]);

const CONTENT_POLICY_CODES = new Set([
  "content_filter",
  "content_moderation",
  "responsibleaipolicyviolation",
  "content_policy_violation",
  "image_content_policy_violation",
  "cyber_policy",
  "refusal",
  "datainspectionfailed",
  "moderation_blocked",
  "safety",
  "prohibited_content",
  "blocklist",
  "image_safety",
  "content_blocked",
]);

const RATE_LIMIT_TEXT =
  /rate increased too quickly|rate[-_\s]?limit|too[_\s]?many[_\s]?requests/i;
const QUOTA_TEXT =
  /insufficient[-_\s]?(?:quota|balance)|(?<!token_)quota[-_\s]?exceeded|budget exceeded|usage limit|(?<!rate[-_\s]?)limit exhausted|package has expired|plan does not yet include/i;
const AUTH_TEXT = /incorrect api key provided|invalid api key/i;
const CONTENT_POLICY_TEXT =
  /violating our usage policy|blocked by content filtering policy|content[-_\s]?policy|rejected (?:as a result of our|by the) safety system|detected potentially unsafe or sensitive content|rejected in accordance with our terms of use/i;
const SERVER_ERROR_TEXT =
  /\b(?:try again|(?:please |you can )?retry (?:the |this |your )?request|try (?:the |this |your )?request again|(?:currently |temporarily )?at capacity|overloaded|temporarily unavailable|service[-_\s]?unavailable|(?:server|internal)[-_\s]?error|server (?:is )?busy|provider returned (?:an )?error|resource[-_\s]?exhausted|upstream (?:connect|connection|request)|request buffer limit while retrying upstream)\b/i;
const CONTEXT_OVERFLOW_TEXT =
  /prompt is too long|input is too long|exceeds the context window|maximum context length|input token count.*exceeds|too many tokens|context[_ ]length[_ ]exceeded|request_too_large|context window exceeded/i;

function headerValue(
  headers: Headers | Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  const entries = Object.entries(headers as Record<string, string>);
  const match = entries.find(([key]) => key.toLowerCase() === name);
  return match?.[1];
}

export function parseRetryAfterMs(
  headers: Headers | Record<string, string> | undefined,
): number | undefined {
  const clamp = (millis: number): number =>
    Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.ceil(millis)));
  const retryAfterMs = headerValue(headers, "retry-after-ms");
  if (retryAfterMs !== undefined && retryAfterMs.trim() !== "") {
    const millis = Number(retryAfterMs);
    if (Number.isFinite(millis)) return clamp(millis);
  }
  const value = headerValue(headers, "retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return clamp(seconds * 1000);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) {
    const remaining = date - Date.now();
    return remaining > 0 ? clamp(remaining) : undefined;
  }
  return undefined;
}

function extractCodes(text: string): string[] {
  const codes: string[] = [];
  const patterns = [
    /"code"\s*:\s*"([^"]+)"/g,
    /"type"\s*:\s*"([^"]+)"/g,
    /\b(?:error|code)[_:-]\s*([A-Za-z0-9_.-]+)/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (match[1]) codes.push(match[1].toLowerCase());
    }
  }
  return codes;
}

function classifyStatusAndText(
  status: number | undefined,
  text: string,
  codes: string[],
): ProviderErrorKind {
  const clientScoped = status === undefined || (status >= 400 && status < 500);
  if (
    clientScoped &&
    (codes.includes("context_length_exceeded") ||
      codes.includes("model_context_window_exceeded") ||
      codes.includes("request_too_large") ||
      CONTEXT_OVERFLOW_TEXT.test(text))
  ) {
    return "invalid_request";
  }
  if (
    status === 413 ||
    /request entity too large|payload too large|request too large/i.test(text)
  ) {
    return "invalid_request";
  }
  if (
    codes.some((code) => CONTENT_POLICY_CODES.has(code)) ||
    (clientScoped && CONTENT_POLICY_TEXT.test(text))
  ) {
    return "content_policy";
  }
  if (
    status === 402 ||
    codes.some((code) => QUOTA_CODES.has(code)) ||
    (status === 429 && QUOTA_TEXT.test(text))
  ) {
    return "quota";
  }
  if (
    status === 401 ||
    status === 403 ||
    codes.some((code) => AUTH_CODES.has(code)) ||
    (status === 400 && AUTH_TEXT.test(text))
  ) {
    return "authentication";
  }
  if (
    status === 429 ||
    codes.some(
      (code) =>
        code.includes("rate_limit") ||
        code === "too_many_requests" ||
        code === "throttlingexception",
    ) ||
    RATE_LIMIT_TEXT.test(text)
  ) {
    return "rate_limit";
  }
  if (
    status === 408 ||
    status === 409 ||
    (status !== undefined && status >= 500) ||
    ((status === undefined || status < 400) && SERVER_ERROR_TEXT.test(text))
  ) {
    return "provider_internal";
  }
  if (codes.some((code) => INVALID_REQUEST_CODES.has(code))) {
    return "invalid_request";
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return "invalid_request";
  }
  return "unknown";
}

export function isUnreachableCode(code: string | undefined): boolean {
  return code !== undefined && UNREACHABLE_CODES.has(code);
}

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly status?: number;
  readonly body?: string;
  readonly retryAfterMs?: number;
  readonly transportCode?: string;
  readonly delivery?: ProviderDelivery;
  readonly interruptedStream?: boolean;
  readonly shouldRetryOverride?: boolean;
  readonly retryable: boolean;
  override readonly cause?: unknown;

  constructor(
    kind: ProviderErrorKind,
    message: string,
    options: ProviderErrorOptions = {},
  ) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
    this.status = options.status;
    this.body = options.body;
    this.retryAfterMs = options.retryAfterMs;
    this.transportCode = options.transportCode;
    this.delivery = options.delivery;
    this.interruptedStream = options.interruptedStream;
    this.shouldRetryOverride = options.shouldRetryOverride;
    this.cause = options.cause;
    this.retryable = this.computeRetryable();
  }

  get isRetryable(): boolean {
    return this.retryable;
  }

  get reason(): string {
    if (this.shouldRetryOverride === true) return "forced retry";
    if (this.kind === "rate_limit") return "rate limited";
    if (this.kind === "provider_internal") return "provider overloaded";
    if (this.kind === "transport") return "connection failed";
    if (this.kind === "authentication") return "authentication failed";
    if (this.kind === "quota") return "quota exceeded";
    if (this.kind === "content_policy") return "content policy";
    if (this.kind === "invalid_request") return "invalid request";
    if (this.kind === "invalid_output") return "invalid provider output";
    return "provider error";
  }

  private computeRetryable(): boolean {
    if (this.shouldRetryOverride === true) return true;
    if (this.shouldRetryOverride === false) return false;
    switch (this.kind) {
      case "rate_limit":
      case "provider_internal":
      case "unknown":
        return true;
      case "transport":
        return this.delivery !== "rejected";
      case "invalid_output":
        return this.interruptedStream === true;
      case "authentication":
      case "quota":
      case "invalid_request":
      case "content_policy":
      default:
        return false;
    }
  }
}

function statusOverride(
  status: number | undefined,
  body: string,
): ProviderErrorKind {
  return classifyStatusAndText(status, body, extractCodes(body));
}

export function providerHttpError(
  status: number,
  body: string,
  headers?: Headers | Record<string, string>,
): ProviderError {
  const kind = statusOverride(status, body);
  const message =
    status === 401 || status === 403
      ? `PROVIDER_AUTH_FAILED: ${body}`
      : status === 429
        ? `PROVIDER_RATE_LIMITED: ${body}`
        : `PROVIDER_INVALID_RESPONSE: ${status} ${body}`;
  const override = headerValue(headers, "x-should-retry");
  return new ProviderError(kind, message, {
    status,
    body,
    retryAfterMs: parseRetryAfterMs(headers),
    ...(override === "true" || override === "false"
      ? { shouldRetryOverride: override === "true" }
      : {}),
  });
}

const TRANSPORT_CODE_PATTERN =
  /\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|Timeout)\b/i;

export function extractTransportCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current === "object") {
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string" && code.length > 0) return code;
      const message = (current as { message?: unknown }).message;
      if (typeof message === "string") {
        const match = TRANSPORT_CODE_PATTERN.exec(message);
        if (match) return match[1];
      }
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return undefined;
}

export function providerConnectionError(
  cause: unknown,
  options: { timeout?: boolean; interruptedStream?: boolean } = {},
): ProviderError {
  const message = cause instanceof Error ? cause.message : String(cause);
  const code = options.timeout ? "Timeout" : extractTransportCode(cause);
  const delivery: ProviderDelivery =
    code !== undefined && NOT_SENT_CODES.has(code) ? "not-sent" : "ambiguous";
  return new ProviderError(
    "transport",
    `PROVIDER_CONNECTION_FAILED: ${message}`,
    {
      cause,
      transportCode: code,
      delivery,
      ...(options.interruptedStream ? { interruptedStream: true } : {}),
    },
  );
}

export function toProviderError(
  error: unknown,
  options: { interruptedStream?: boolean } = {},
): ProviderError {
  if (error instanceof ProviderError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = extractTransportCode(error);
  if (message.startsWith("PROVIDER_AUTH_FAILED")) {
    return new ProviderError("authentication", message, { cause: error });
  }
  if (message.startsWith("PROVIDER_RATE_LIMITED")) {
    return new ProviderError("rate_limit", message, { cause: error });
  }
  if (message.startsWith("PROVIDER_STREAM_IDLE_TIMEOUT")) {
    return new ProviderError("transport", message, {
      cause: error,
      transportCode: "Timeout",
      delivery: "accepted",
      interruptedStream: options.interruptedStream ?? true,
    });
  }
  if (message.startsWith("PROVIDER_CONNECTION_FAILED")) {
    return new ProviderError("transport", message, {
      cause: error,
      transportCode: code,
      delivery:
        code !== undefined && NOT_SENT_CODES.has(code)
          ? "not-sent"
          : "ambiguous",
      ...(options.interruptedStream ? { interruptedStream: true } : {}),
    });
  }
  if (message.startsWith("PROVIDER_INVALID_RESPONSE")) {
    const statusMatch = /^PROVIDER_INVALID_RESPONSE:\s*(\d{3})\b/.exec(message);
    const status = statusMatch ? Number(statusMatch[1]) : undefined;
    if (status !== undefined) {
      return new ProviderError(
        classifyStatusAndText(status, message, extractCodes(message)),
        message,
        {
          cause: error,
          status,
          ...(options.interruptedStream ? { interruptedStream: true } : {}),
        },
      );
    }
    return new ProviderError("unknown", message, {
      cause: error,
      ...(options.interruptedStream ? { interruptedStream: true } : {}),
    });
  }
  if (code !== undefined) {
    return new ProviderError("transport", message, {
      cause: error,
      transportCode: code,
      delivery: NOT_SENT_CODES.has(code) ? "not-sent" : "ambiguous",
      ...(options.interruptedStream ? { interruptedStream: true } : {}),
    });
  }
  return new ProviderError("unknown", message, {
    cause: error,
    ...(options.interruptedStream ? { interruptedStream: true } : {}),
  });
}
