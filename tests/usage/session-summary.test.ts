import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildSessionUsageSummary,
  formatSessionUsage,
} from "../../dist/usage/session-summary.js";
import type { ProviderUsageState } from "../../dist/providers/quota.js";

const SAMPLE_USAGE = {
  input: 38300,
  output: 3100,
  cacheRead: 99600,
  cacheWrite: 0,
};

const SAMPLE_EVENTS = [
  {
    type: "usage",
    provider: "subq",
    model: "subq-savant-1.5",
    ...SAMPLE_USAGE,
    cost: 0.006376,
  },
];

const NOW = 1_700_000_000_000;

test("session total computes context total and cache hit rate like Maki", () => {
  const summary = buildSessionUsageSummary(SAMPLE_EVENTS, {
    currentProvider: "subq",
  });
  assert.equal(summary.total.input, 38300);
  assert.equal(summary.total.output, 3100);
  assert.equal(summary.total.cacheRead, 99600);
  assert.equal(summary.total.cacheWrite, 0);
  assert.equal(summary.total.total, 141000);
  assert.ok(Math.abs((summary.total.hitRate ?? 0) - 72.225) < 0.01);
  assert.equal(summary.total.cost, 0.006376);
});

test("formats the exact Maki-style block for the pasted sample", () => {
  const summary = buildSessionUsageSummary(SAMPLE_EVENTS, {
    currentProvider: "subq",
    includeProvider: "subq",
  });
  const lines = formatSessionUsage(summary, {
    currentProvider: "subq",
    quotas: { subq: { status: "unsupported" } },
    now: NOW,
  });
  assert.deepEqual(lines, [
    "  Session total",
    "  in 38.3k   out 3.1k    cache read 99.6k   cache write 0       total 141.0k  hit 72.2%  $0.006",
    "",
    "  SubQ (active)",
    "  quota   no usage endpoint",
    "",
    "  this session",
    "  model                  in      out    cache      hit    total    cost",
    "  subq-savant-1.5     38.3k     3.1k    99.6k    72.2%   141.0k   0.006",
  ]);
});

test("groups rows per provider, marks only the active provider, sorts rows by total", () => {
  const summary = buildSessionUsageSummary(
    [
      {
        type: "usage",
        provider: "openai",
        model: "gpt-4o",
        input: 1000,
        output: 1000,
        cost: 0.01,
      },
      {
        type: "usage",
        provider: "openai",
        model: "gpt-4o-mini",
        input: 500,
        output: 500,
        cost: 0.002,
      },
      {
        type: "usage",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        input: 2000,
        output: 2000,
      },
    ],
    { currentProvider: "openai" },
  );
  const openai = summary.providers.find((p) => p.provider === "openai");
  assert.deepEqual(
    openai?.rows.map((r) => r.model),
    ["gpt-4o", "gpt-4o-mini"],
  );
  const lines = formatSessionUsage(summary, {
    currentProvider: "openai",
    quotas: {},
    now: NOW,
  });
  assert.ok(lines.includes("  OpenAI (active)"));
  assert.ok(lines.includes("  Anthropic"));
  assert.ok(!lines.includes("  Anthropic (active)"));
  const unpricedRow = lines.find((line) =>
    line.trim().startsWith("claude-sonnet-4-5"),
  );
  assert.match(unpricedRow ?? "", /\s-\s*$/);
  assert.ok(lines.some((line) => line.includes("$0.012")));
});

test("a provider with no recorded rows still renders its quota block", () => {
  const summary = buildSessionUsageSummary([], {
    currentProvider: "subq",
    includeProvider: "subq",
  });
  const lines = formatSessionUsage(summary, {
    currentProvider: "subq",
    quotas: { subq: { status: "unsupported" } },
    now: NOW,
  });
  assert.deepEqual(lines, [
    "  Session total",
    "  in 0       out 0       cache read 0       cache write 0       total 0       hit -",
    "",
    "  SubQ (active)",
    "  quota   no usage endpoint",
  ]);
});

test("ready quota lines render plan, percentages and reset", () => {
  const state: ProviderUsageState = {
    status: "ready",
    usage: {
      plan: "lite",
      limits: [
        {
          label: "5-hour",
          percentage: 16,
          resetAt: NOW + 2.5 * 3600 * 1000,
        },
        { label: "Weekly", percentage: 4 },
      ],
    },
  };
  const summary = buildSessionUsageSummary(SAMPLE_EVENTS, {
    currentProvider: "subq",
  });
  const lines = formatSessionUsage(summary, {
    currentProvider: "subq",
    quotas: { subq: state },
    now: NOW,
  });
  assert.deepEqual(lines.slice(3, 7), [
    "  SubQ (active)",
    "  quota   plan: lite",
    "          5-hour     16% used    Resets in 2 hr 30 min",
    "          Weekly      4% used",
  ]);
});

test("error quota state is shown verbatim under quota", () => {
  const summary = buildSessionUsageSummary(SAMPLE_EVENTS, {
    currentProvider: "subq",
  });
  const lines = formatSessionUsage(summary, {
    currentProvider: "subq",
    quotas: { subq: { status: "error", message: "HTTP 429" } },
    now: NOW,
  });
  assert.ok(lines.includes("  quota   HTTP 429"));
});

test("loading quota state renders while the endpoint resolves", () => {
  const summary = buildSessionUsageSummary([], {
    currentProvider: "zai",
    includeProvider: "zai",
  });
  const lines = formatSessionUsage(summary, {
    currentProvider: "zai",
    quotas: { zai: { status: "loading" } },
    now: NOW,
  });
  assert.deepEqual(lines, [
    "  Session total",
    "  in 0       out 0       cache read 0       cache write 0       total 0       hit -",
    "",
    "  Z.ai (active)",
    "  quota   loading…",
  ]);
});
