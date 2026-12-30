import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ProviderError,
  parseRetryAfterMs,
  providerHttpError,
} from "../../dist/providers/provider-error.js";
import {
  ProviderRetryPolicy,
  retryDelayMs,
  retryOneShot,
  withProviderRetry,
} from "../../dist/providers/retry.js";

test("provider HTTP failures classify like OpenCode", () => {
  const auth = providerHttpError(403, "Forbidden");
  assert.equal(auth.kind, "authentication");
  assert.equal(auth.isRetryable, false);
  assert.match(auth.message, /^PROVIDER_AUTH_FAILED:/);

  const quota = providerHttpError(402, "payment required");
  assert.equal(quota.kind, "quota");
  assert.equal(quota.isRetryable, false);

  const rate = providerHttpError(429, "too many requests");
  assert.equal(rate.kind, "rate_limit");
  assert.equal(rate.isRetryable, true);
  assert.match(rate.message, /^PROVIDER_RATE_LIMITED:/);

  const internal = providerHttpError(503, "service unavailable");
  assert.equal(internal.kind, "provider_internal");
  assert.equal(internal.isRetryable, true);

  for (const status of [400, 413]) {
    const invalid = providerHttpError(status, "invalid request");
    assert.equal(invalid.kind, "invalid_request");
    assert.equal(invalid.isRetryable, false);
  }
});

test("x-should-retry header overrides classification", () => {
  const forceAuth = providerHttpError(
    403,
    "Forbidden",
    new Headers({ "x-should-retry": "true" }),
  );
  assert.equal(forceAuth.kind, "authentication");
  assert.equal(forceAuth.isRetryable, true);

  const stopRate = providerHttpError(
    429,
    "slow down",
    new Headers({ "x-should-retry": "false" }),
  );
  assert.equal(stopRate.kind, "rate_limit");
  assert.equal(stopRate.isRetryable, false);
});

test("parseRetryAfterMs supports retry-after-ms, seconds, and HTTP dates", () => {
  assert.equal(
    parseRetryAfterMs(new Headers({ "retry-after-ms": "125" })),
    125,
  );
  assert.equal(parseRetryAfterMs(new Headers({ "retry-after": "3" })), 3000);
  const future = new Date(Date.now() + 10_000).toUTCString();
  const parsed = parseRetryAfterMs(new Headers({ "retry-after": future }));
  assert.ok(parsed !== undefined && parsed >= 0 && parsed <= 10_000);
});

test("ProviderRetryPolicy follows OpenCode general backoff and retry count", () => {
  const policy = new ProviderRetryPolicy({ jitter: false, now: () => 0 });
  const error = providerHttpError(503, "overloaded");
  const delays: number[] = [];
  let last;
  for (let index = 0; index < 11; index++) {
    last = policy.decide(error, { allowRetry: true });
    if (last.retry) delays.push(last.delayMs);
  }
  assert.deepEqual(
    delays,
    [2000, 4000, 8000, 10000, 10000, 10000, 10000, 10000, 10000, 10000],
  );
  assert.equal(last?.retry, false);
  assert.equal(last?.exhausted, true);
});

test("ProviderRetryPolicy applies the 429 floor and caps it at 60 seconds", () => {
  const policy = new ProviderRetryPolicy({
    jitter: false,
    now: () => 0,
  });
  const error = providerHttpError(429, "slow down");
  const delays = Array.from(
    { length: 7 },
    () => policy.decide(error, { allowRetry: true }).delayMs,
  );
  assert.deepEqual(delays, [5000, 10000, 20000, 40000, 60000, 60000, 60000]);
});

test("retryDelayMs caps the 429 floor at 60 seconds", () => {
  const response = {
    status: 429,
    headers: new Headers(),
  } as Parameters<typeof retryDelayMs>[0];
  assert.equal(retryDelayMs(response, 4, 500), 60000);
});

test("parseRetryAfterMs ignores an HTTP date in the past", () => {
  const past = new Date(Date.now() - 5000).toUTCString();
  assert.equal(
    parseRetryAfterMs(new Headers({ "retry-after": past })),
    undefined,
  );
});

test("ProviderRetryPolicy caps ETIMEDOUT transport timeouts at three retries", () => {
  const policy = new ProviderRetryPolicy({ jitter: false, now: () => 0 });
  const timeout = new ProviderError("transport", "connect ETIMEDOUT", {
    transportCode: "ETIMEDOUT",
    delivery: "ambiguous",
  });
  const decisions = Array.from(
    { length: 4 },
    () => policy.decide(timeout, { allowRetry: true }).retry,
  );
  assert.deepEqual(decisions, [true, true, true, false]);
});

test("ProviderRetryPolicy honors Retry-After up to 15 minutes", () => {
  const policy = new ProviderRetryPolicy({ jitter: false, now: () => 0 });
  const error = providerHttpError(
    429,
    "slow down",
    new Headers({ "retry-after": "99999" }),
  );
  const decision = policy.decide(error, { allowRetry: true });
  assert.equal(decision.retry, true);
  assert.equal(decision.delayMs, 15 * 60_000);
});

test("ProviderRetryPolicy caps transport timeouts at three retries", () => {
  const policy = new ProviderRetryPolicy({ jitter: false, now: () => 0 });
  const timeout = new ProviderError("transport", "timeout", {
    transportCode: "Timeout",
  });
  const decisions = Array.from(
    { length: 4 },
    () => policy.decide(timeout, { allowRetry: true }).retry,
  );
  assert.deepEqual(decisions, [true, true, true, false]);
});

test("ProviderRetryPolicy keeps unreachable hosts on a separate one-hour budget", () => {
  let now = 0;
  const policy = new ProviderRetryPolicy({
    jitter: false,
    now: () => now,
  });
  const dns = new ProviderError("transport", "getaddrinfo ENOTFOUND", {
    transportCode: "ENOTFOUND",
    delivery: "not-sent",
  });
  const decisions = Array.from({ length: 12 }, () => {
    now += 1000;
    return policy.decide(dns, { allowRetry: true });
  });
  assert.ok(decisions.every((decision) => decision.retry));
  assert.ok(decisions.every((decision) => decision.delayMs <= 30_000));
  now += 60 * 60_000;
  const expired = policy.decide(dns, { allowRetry: true });
  assert.equal(expired.retry, false);
  assert.equal(expired.exhausted, true);
});

test("withProviderRetry retries then succeeds", async () => {
  let calls = 0;
  const retries: Array<{ attempt: number; delayMs: number; status?: number }> =
    [];
  const result = await withProviderRetry(
    async () => {
      calls++;
      if (calls < 3) throw providerHttpError(503, "busy");
      return "ok";
    },
    {
      jitter: false,
      sleep: async () => {},
      onRetry: (info) => {
        retries.push(info);
      },
    },
  );
  assert.equal(result, "ok");
  assert.equal(calls, 3);
  assert.deepEqual(
    retries.map((info) => [info.attempt, info.delayMs, info.status]),
    [
      [1, 2000, 503],
      [2, 4000, 503],
    ],
  );
});

test("retryOneShot retries only failures the provider did not run", async () => {
  let calls = 0;
  await assert.rejects(
    retryOneShot(
      async () => {
        calls++;
        throw providerHttpError(401, "unauthorized");
      },
      { jitter: false, sleep: async () => {} },
    ),
  );
  assert.equal(calls, 1);

  calls = 0;
  const result = await retryOneShot(
    async () => {
      calls++;
      if (calls < 3) throw providerHttpError(429, "rate limited");
      return "ok";
    },
    { jitter: false, sleep: async () => {} },
  );
  assert.equal(result, "ok");
  assert.equal(calls, 3);
});

test("retryOneShot retries no-route transport failures", async () => {
  for (const transportCode of ["ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"]) {
    let calls = 0;
    const result = await retryOneShot(
      async () => {
        calls++;
        if (calls === 1) {
          throw new ProviderError("transport", "network unreachable", {
            transportCode,
            delivery: "ambiguous",
          });
        }
        return "ok";
      },
      { jitter: false, sleep: async () => {} },
    );
    assert.equal(result, "ok", transportCode);
    assert.equal(calls, 2, transportCode);
  }
});

test("retryOneShot does not retry a generic 500", async () => {
  let calls = 0;
  await assert.rejects(
    retryOneShot(
      async () => {
        calls++;
        throw providerHttpError(500, "internal error");
      },
      { jitter: false, sleep: async () => {} },
    ),
  );
  assert.equal(calls, 1);
});
