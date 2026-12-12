#!/usr/bin/env node
/**
 * Time-to-first-token probe for streaming adapters. Non-gating.
 *
 * A local server emits the first delta immediately, then paces the rest so the
 * gap between first delta and completion is unmistakable. Each adapter gets
 * one warmup call plus MEASURED_RUNS measured calls; the report carries
 * median and p95 per kind. Run with:
 *   node scripts/bench-ttft.mjs
 */
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { GeminiAdapter } from "../dist/providers/gemini.js";
import { OpenAICompatibleAdapter } from "../dist/providers/openai-compatible.js";

const CHUNKS = 20;
const CHUNK_DELAY_MS = 20;
const MEASURED_RUNS = 5;
const request = {
  model: "m",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
};

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function p95(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
}
const round = (v) => Number(v.toFixed(2));

async function withServer(kind, makeAdapter) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (text, done) => {
      const payload =
        kind === "gemini"
          ? {
              candidates: [
                {
                  content: { parts: [{ text }] },
                  ...(done ? { finishReason: "STOP" } : {}),
                },
              ],
            }
          : { choices: [{ delta: { content: text } }] };
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    send("w", false);
    let i = 1;
    const tick = setInterval(() => {
      send("x", i === CHUNKS - 1);
      if (++i >= CHUNKS) {
        clearInterval(tick);
        if (kind === "openai") res.write("data: [DONE]\n\n");
        res.end();
      }
    }, CHUNK_DELAY_MS);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    // First call warms the HTTP connection pool; measure the rest so cold
    // socket setup is not mistaken for adapter latency.
    await measure(makeAdapter(port));
    const ttftSamples = [];
    const totalSamples = [];
    for (let i = 0; i < MEASURED_RUNS; i++) {
      const sample = await measure(makeAdapter(port));
      ttftSamples.push(sample.ttft);
      totalSamples.push(sample.total);
    }
    return {
      ttftMs: round(median(ttftSamples)),
      ttftMedianMs: round(median(ttftSamples)),
      ttftP95Ms: round(p95(ttftSamples)),
      totalMs: round(median(totalSamples)),
      totalMedianMs: round(median(totalSamples)),
      totalP95Ms: round(p95(totalSamples)),
      runs: MEASURED_RUNS,
      ttftSamplesMs: ttftSamples.map(round),
      totalSamplesMs: totalSamples.map(round),
    };
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

async function measure(adapter) {
  const started = performance.now();
  let ttft;
  let text = "";
  for await (const event of adapter.stream(request)) {
    if (event.type === "text") {
      if (ttft === undefined) ttft = performance.now() - started;
      text += event.text;
    }
  }
  return { ttft, total: performance.now() - started, chars: text.length };
}

const gemini = await withServer(
  "gemini",
  (port) =>
    new GeminiAdapter({
      id: "g",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "m",
      apiKey: "key",
    }),
);
const openai = await withServer(
  "openai",
  (port) =>
    new OpenAICompatibleAdapter({
      id: "o",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "m",
    }),
);

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ gemini, openai }, null, 2));
} else {
  for (const [label, result] of [
    ["gemini", gemini],
    ["openai-compatible", openai],
  ]) {
    console.log(
      `${label.padEnd(20)} ttft median ${String(result.ttftMedianMs).padStart(7)} ms  ` +
        `p95 ${String(result.ttftP95Ms).padStart(7)} ms  ` +
        `total median ${String(result.totalMedianMs).padStart(7)} ms  ` +
        `p95 ${String(result.totalP95Ms).padStart(7)} ms  runs ${result.runs}`,
    );
  }
  console.log(
    `\nfirst-delta gap: gemini ${(gemini.totalMedianMs - gemini.ttftMedianMs).toFixed(1)} ms, ` +
      `openai ${(openai.totalMedianMs - openai.ttftMedianMs).toFixed(1)} ms (paced body length)`,
  );
}
