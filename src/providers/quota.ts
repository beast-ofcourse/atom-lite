export interface ProviderUsageLimit {
  label: string;
  percentage?: number;
  detail?: string;
  /** Epoch milliseconds when this limit resets, when the provider reports it. */
  resetAt?: number;
}

export interface ProviderUsage {
  plan?: string;
  limits: ProviderUsageLimit[];
}

export type ProviderUsageState =
  | { status: "loading" }
  | { status: "unsupported" }
  | { status: "ready"; usage: ProviderUsage }
  | { status: "error"; message: string };

const DEFAULT_TIMEOUT_MS = 3000;
const PERCENT_MAX = 100;
const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";
const OPENAI_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const EMPTY_OPENAI_USAGE_ERROR =
  "OpenAI usage response contained no plan or rate limits; the endpoint schema likely changed";
const MILLIS_PER_SECOND = 1000;
const SECONDS_PER_HOUR = 60 * 60;
const SECONDS_PER_DAY = 24 * SECONDS_PER_HOUR;
const SECONDS_PER_WEEK = 7 * SECONDS_PER_DAY;
const MONEY_EXPONENT = 2;

interface QuotaEndpoint {
  url: string;
  parse: (body: unknown) => ProviderUsage;
  headers?: Record<string, string>;
}

function clampPercent(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(PERCENT_MAX, Math.max(0, Math.round(value)));
}

function parseResetAt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

interface QuotaWindow {
  percent?: number;
  resetsAt?: number | string;
  status?: string;
}

const GO_RATE_LIMITED_STATUS = "rate-limited";
const GO_RATE_LIMITED_DETAIL = "rate limited";

function parseOpenCodeGoUsage(body: unknown): ProviderUsage {
  const usage = (body as { usage?: Record<string, QuotaWindow | undefined> })
    ?.usage;
  const windows: Array<[string, QuotaWindow | undefined]> = [
    ["5-hour", usage?.rolling],
    ["Weekly", usage?.weekly],
    ["Monthly", usage?.monthly],
  ];
  const limits: ProviderUsageLimit[] = [];
  for (const [label, window] of windows) {
    if (!window) continue;
    const percentage = clampPercent(window.percent);
    const resetAt = parseResetAt(window.resetsAt);
    limits.push({
      label,
      ...(percentage !== undefined ? { percentage } : {}),
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(window.status === GO_RATE_LIMITED_STATUS
        ? { detail: GO_RATE_LIMITED_DETAIL }
        : {}),
    });
  }
  return { limits };
}

function zaiLimitLabel(kind: string, unit: number): string {
  if (kind === "TOKENS_LIMIT" && unit === 3) return "5-hour tokens";
  if (kind === "TOKENS_LIMIT" && unit === 6) return "Weekly tokens";
  if (kind === "TIME_LIMIT") return "Subscription time";
  return `${kind} #${unit}`;
}

function parseZaiUsage(body: unknown): ProviderUsage {
  const data = (
    body as {
      data?: {
        limits?: Array<{
          type?: string;
          unit?: number;
          percentage?: number;
          nextResetTime?: number | string;
        }>;
        level?: string;
      };
    }
  )?.data;
  const limits: ProviderUsageLimit[] = (data?.limits ?? []).map((limit) => {
    const resetAt = parseResetAt(limit.nextResetTime);
    const percentage = clampPercent(limit.percentage);
    return {
      label: zaiLimitLabel(limit.type ?? "", limit.unit ?? 0),
      ...(percentage !== undefined ? { percentage } : {}),
      ...(resetAt !== undefined ? { resetAt } : {}),
    };
  });
  return {
    ...(data?.level ? { plan: data.level } : {}),
    limits,
  };
}

interface AnthropicApiLimit {
  kind?: string;
  percent?: number;
  resets_at?: string;
  scope?: { model?: { display_name?: string } };
}

interface AnthropicUsageWindow {
  utilization?: number;
  resets_at?: string;
}

interface AnthropicMoney {
  amount_minor?: number;
  currency?: string;
  exponent?: number;
}

interface AnthropicSpend {
  enabled?: boolean;
  percent?: number;
  used?: AnthropicMoney;
}

interface AnthropicExtraUsage {
  is_enabled?: boolean;
  utilization?: number;
  used_credits?: number;
  currency?: string;
  decimal_places?: number;
}

interface AnthropicQuotaBody {
  limits?: AnthropicApiLimit[];
  spend?: AnthropicSpend;
  five_hour?: AnthropicUsageWindow;
  seven_day?: AnthropicUsageWindow;
  seven_day_sonnet?: AnthropicUsageWindow;
  seven_day_opus?: AnthropicUsageWindow;
  extra_usage?: AnthropicExtraUsage;
}

const ANTHROPIC_LABEL_SESSION = "Current session";
const ANTHROPIC_LABEL_WEEK_ALL = "Current week (all models)";

function spent(
  amountMinor: number,
  exponent: number | undefined,
  currency: string | undefined,
): string {
  const amount = amountMinor / 10 ** (exponent ?? MONEY_EXPONENT);
  if (currency === undefined || currency === "USD") {
    return `$${amount.toFixed(2)} spent`;
  }
  return `${amount.toFixed(2)} ${currency} spent`;
}

function anthropicLimitLabel(limit: AnthropicApiLimit): string {
  switch (limit.kind) {
    case "session":
      return ANTHROPIC_LABEL_SESSION;
    case "weekly_all":
      return ANTHROPIC_LABEL_WEEK_ALL;
    case "weekly_scoped": {
      const name = limit.scope?.model?.display_name;
      return name ? `Current week (${name})` : "Current week";
    }
    default:
      return limit.kind ?? "limit";
  }
}

function parseAnthropicQuota(body: unknown): ProviderUsage {
  const raw = (body ?? {}) as AnthropicQuotaBody;
  const limits: ProviderUsageLimit[] = [];
  for (const limit of raw.limits ?? []) {
    const percentage = clampPercent(limit.percent);
    if (percentage === undefined) continue;
    const resetAt = limit.resets_at ? parseResetAt(limit.resets_at) : undefined;
    limits.push({
      label: anthropicLimitLabel(limit),
      percentage,
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }
  if (limits.length === 0) {
    const windows: Array<[string, AnthropicUsageWindow | undefined]> = [
      [ANTHROPIC_LABEL_SESSION, raw.five_hour],
      [ANTHROPIC_LABEL_WEEK_ALL, raw.seven_day],
      ["Current week (Sonnet)", raw.seven_day_sonnet],
      ["Current week (Opus)", raw.seven_day_opus],
    ];
    for (const [label, window] of windows) {
      if (!window) continue;
      const percentage = clampPercent(window.utilization);
      if (percentage === undefined) continue;
      const resetAt = window.resets_at
        ? parseResetAt(window.resets_at)
        : undefined;
      limits.push({
        label,
        percentage,
        ...(resetAt !== undefined ? { resetAt } : {}),
      });
    }
  }
  const spend = raw.spend;
  const extra = raw.extra_usage;
  if (spend?.enabled) {
    limits.push({
      label: "Usage credits",
      percentage: clampPercent(spend.percent ?? 0) ?? 0,
      ...(spend.used
        ? {
            detail: spent(
              spend.used.amount_minor ?? 0,
              spend.used.exponent,
              spend.used.currency,
            ),
          }
        : {}),
    });
  } else if (
    extra?.is_enabled &&
    typeof extra.utilization === "number" &&
    Number.isFinite(extra.utilization)
  ) {
    limits.push({
      label: "Usage credits",
      percentage: clampPercent(extra.utilization) ?? 0,
      ...(typeof extra.used_credits === "number"
        ? {
            detail: spent(
              extra.used_credits,
              extra.decimal_places,
              extra.currency,
            ),
          }
        : {}),
    });
  }
  return { limits };
}

interface OpenAIQuotaWindow {
  used_percent?: number;
  limit_window_seconds?: number;
  reset_at?: number;
}

interface OpenAIQuotaBody {
  plan_type?: string;
  rate_limit?: {
    primary_window?: OpenAIQuotaWindow;
    secondary_window?: OpenAIQuotaWindow;
  };
}

function openAIUsageLabel(seconds: number): string {
  if (seconds === SECONDS_PER_WEEK) return "Weekly usage";
  if (seconds === SECONDS_PER_DAY) return "Daily usage";
  if (seconds % SECONDS_PER_DAY === 0) {
    return `${seconds / SECONDS_PER_DAY}-day usage`;
  }
  if (seconds % SECONDS_PER_HOUR === 0) {
    return `${seconds / SECONDS_PER_HOUR}-hour usage`;
  }
  return `${seconds}-second usage`;
}

function parseOpenAIQuota(body: unknown): ProviderUsage {
  const raw = (body ?? {}) as OpenAIQuotaBody;
  const windows: Array<OpenAIQuotaWindow | undefined> = [
    raw.rate_limit?.primary_window,
    raw.rate_limit?.secondary_window,
  ];
  const limits: ProviderUsageLimit[] = [];
  for (const window of windows) {
    if (!window) continue;
    const percentage = clampPercent(window.used_percent);
    const seconds = window.limit_window_seconds;
    if (
      percentage === undefined ||
      typeof seconds !== "number" ||
      !Number.isFinite(seconds) ||
      seconds <= 0
    ) {
      continue;
    }
    const resetAt =
      typeof window.reset_at === "number" && Number.isFinite(window.reset_at)
        ? window.reset_at * MILLIS_PER_SECOND
        : undefined;
    limits.push({
      label: openAIUsageLabel(seconds),
      percentage,
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }
  if (!raw.plan_type && limits.length === 0) {
    throw new Error(EMPTY_OPENAI_USAGE_ERROR);
  }
  return {
    ...(raw.plan_type ? { plan: raw.plan_type } : {}),
    limits,
  };
}

const QUOTA_ENDPOINTS: Record<string, QuotaEndpoint> = {
  "opencode-go": {
    url: "https://opencode.ai/zen/go/v1/usage",
    parse: parseOpenCodeGoUsage,
  },
  zai: {
    url: "https://api.z.ai/api/monitor/usage/quota/limit",
    parse: parseZaiUsage,
  },
  "zai-coding-plan": {
    url: "https://api.z.ai/api/monitor/usage/quota/limit",
    parse: parseZaiUsage,
  },
  anthropic: {
    url: ANTHROPIC_USAGE_URL,
    headers: {
      "anthropic-beta": ANTHROPIC_OAUTH_BETA,
      "anthropic-version": "2023-06-01",
    },
    parse: parseAnthropicQuota,
  },
  openai: {
    url: OPENAI_USAGE_URL,
    parse: parseOpenAIQuota,
  },
};

export function hasQuotaEndpoint(provider: string): boolean {
  return Object.prototype.hasOwnProperty.call(QUOTA_ENDPOINTS, provider);
}

export interface FetchUsageOptions {
  apiKey?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Ask a provider's quota endpoint for live usage. Returns `unsupported` when
 * the provider exposes no endpoint, which the UI shows as "no usage endpoint".
 */
export async function fetchProviderUsage(
  provider: string,
  options: FetchUsageOptions = {},
): Promise<ProviderUsageState> {
  const endpoint = QUOTA_ENDPOINTS[provider];
  if (!endpoint) return { status: "unsupported" };
  if (!options.apiKey) {
    return { status: "error", message: "no API key" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const response = await fetchImpl(endpoint.url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        Accept: "application/json",
        ...(endpoint.headers ?? {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return { status: "error", message: `HTTP ${response.status}` };
    }
    const body = (await response.json()) as unknown;
    return { status: "ready", usage: endpoint.parse(body) };
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
