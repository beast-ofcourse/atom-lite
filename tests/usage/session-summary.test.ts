import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildSessionUsageSummary,
  formatSessionUsage,
} from "../../dist/usage/session-summary.js";
import type { ProviderUsageState } from "../../dist/providers/quota.js";
import {
  Markdown,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { darkTheme, markdownThemeFor } from "../../dist/cli/theme.js";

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

test("formats the sample as Markdown tables", () => {
  const summary = buildSessionUsageSummary(SAMPLE_EVENTS, {
    currentProvider: "subq",
    includeProvider: "subq",
  });
  const markdown = formatSessionUsage(summary, {
    currentProvider: "subq",
    quotas: { subq: { status: "unsupported" } },
    now: NOW,
  });
  assert.equal(
    markdown,
    [
      "## Usage",
      "",
      "**Session total**",
      "",
      "| In | Out | Cache read | Cache write | Hit | Total | Cost |",
      "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      "| 38.3k | 3.1k | 99.6k | 0 | 72.2% | 141.0k | $0.006 |",
      "",
      "### SubQ (active)",
      "",
      "| Quota | Value |",
      "| --- | --- |",
      "| Status | no usage endpoint |",
      "",
      "#### This session",
      "",
      "| Model | In | Out | Cache | Hit | Total | Cost |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
      "| subq-savant-1.5 | 38.3k | 3.1k | 99.6k | 72.2% | 141.0k | 0.006 |",
    ].join("\n"),
  );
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
  const markdown = formatSessionUsage(summary, {
    currentProvider: "openai",
    quotas: {},
    now: NOW,
  });
  assert.match(markdown, /^### OpenAI \(active\)$/m);
  assert.match(markdown, /^### Anthropic$/m);
  assert.ok(!markdown.includes("### Anthropic (active)"));
  const unpricedRow = markdown
    .split("\n")
    .find((line) => line.startsWith("| claude-sonnet-4-5 "));
  assert.match(unpricedRow ?? "", /\|\s*-\s*\|$/);
  assert.ok(markdown.includes("$0.012"));
});

test("a provider with no recorded rows still renders its quota table", () => {
  const summary = buildSessionUsageSummary([], {
    currentProvider: "subq",
    includeProvider: "subq",
  });
  const markdown = formatSessionUsage(summary, {
    currentProvider: "subq",
    quotas: { subq: { status: "unsupported" } },
    now: NOW,
  });
  assert.equal(
    markdown,
    [
      "## Usage",
      "",
      "**Session total**",
      "",
      "| In | Out | Cache read | Cache write | Hit | Total | Cost |",
      "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      "| 0 | 0 | 0 | 0 | - | 0 | - |",
      "",
      "### SubQ (active)",
      "",
      "| Quota | Value |",
      "| --- | --- |",
      "| Status | no usage endpoint |",
    ].join("\n"),
  );
});

test("ready quota rows render plan, percentages and reset", () => {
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
  const markdown = formatSessionUsage(summary, {
    currentProvider: "subq",
    quotas: { subq: state },
    now: NOW,
  });
  assert.ok(
    markdown.includes(
      [
        "| Quota | Value |",
        "| --- | --- |",
        "| Plan | lite |",
        "| 5-hour | 16% used · Resets in 2 hr 30 min |",
        "| Weekly | 4% used |",
      ].join("\n"),
    ),
  );
});

test("error quota state is shown verbatim under quota", () => {
  const summary = buildSessionUsageSummary(SAMPLE_EVENTS, {
    currentProvider: "subq",
  });
  const markdown = formatSessionUsage(summary, {
    currentProvider: "subq",
    quotas: { subq: { status: "error", message: "HTTP 429" } },
    now: NOW,
  });
  assert.ok(markdown.includes("| Status | HTTP 429 |"));
});

test("usage table cells escape pipes and newlines", () => {
  const summary = buildSessionUsageSummary(
    [
      {
        type: "usage",
        provider: "subq",
        model: "model|name",
        input: 10,
      },
    ],
    { currentProvider: "subq" },
  );
  const markdown = formatSessionUsage(summary, {
    currentProvider: "subq",
    quotas: { subq: { status: "error", message: "bad | line\ndetail" } },
    now: NOW,
  });
  assert.ok(markdown.includes("| model\\|name |"));
  assert.ok(markdown.includes("| Status | bad \\| line detail |"));
});

test("formatted usage renders as a width-bounded Markdown table", () => {
  const summary = buildSessionUsageSummary(SAMPLE_EVENTS, {
    currentProvider: "subq",
    includeProvider: "subq",
  });
  const markdown = new Markdown(
    formatSessionUsage(summary, {
      currentProvider: "subq",
      quotas: { subq: { status: "unsupported" } },
      now: NOW,
    }),
    0,
    0,
    markdownThemeFor(darkTheme),
    { color: darkTheme.tokens.text },
  );
  for (const width of [80, 60]) {
    const lines = markdown.render(width);
    const plain = lines.map(stripTerminalSequences).join("\n");
    assert.ok(plain.includes("Session total"));
    assert.ok(plain.includes("│"));
    if (width === 80) assert.ok(plain.includes("subq-savant-1.5"));
    for (const line of lines) assert.ok(visibleWidth(line) <= width);
  }
});

test("loading quota state renders while the endpoint resolves", () => {
  const summary = buildSessionUsageSummary([], {
    currentProvider: "zai",
    includeProvider: "zai",
  });
  const markdown = formatSessionUsage(summary, {
    currentProvider: "zai",
    quotas: { zai: { status: "loading" } },
    now: NOW,
  });
  assert.equal(
    markdown,
    [
      "## Usage",
      "",
      "**Session total**",
      "",
      "| In | Out | Cache read | Cache write | Hit | Total | Cost |",
      "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      "| 0 | 0 | 0 | 0 | - | 0 | - |",
      "",
      "### Z.ai (active)",
      "",
      "| Quota | Value |",
      "| --- | --- |",
      "| Status | loading… |",
    ].join("\n"),
  );
});
