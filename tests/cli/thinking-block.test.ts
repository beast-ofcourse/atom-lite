import { test } from "node:test";
import assert from "node:assert/strict";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { darkTheme } from "../../dist/cli/theme.js";
import { ThinkingBlock } from "../../dist/cli/thinking-block.js";

const sep = darkTheme.tokens.dim("│ ");
const header = darkTheme.tokens.dim("💭 thinking");

function expected(text: string, width: number): string[] {
  return [
    header,
    ...wrapTextWithAnsi(text, Math.max(1, width - 2)).map(
      (line) => sep + darkTheme.tokens.dim(line),
    ),
  ];
}

function feed(block: ThinkingBlock, chunks: string[]): void {
  for (const chunk of chunks) block.append(chunk);
}

// Median per-frame cost: intrinsic cost is ~1-2 ms while a full re-wrap of the
// unbounded tail is >100 ms. The median keeps parallel-suite preemption from
// failing the bound without hiding an algorithmic regression.
const PER_FRAME_BUDGET_MS = 10;

function medianPerFrame(
  block: ThinkingBlock,
  frames: number,
  width: number,
  appendText: string,
): number {
  const samples: number[] = [];
  for (let i = 0; i < frames; i++) {
    const started = performance.now();
    block.append(appendText);
    block.render(width);
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

const chunks = [
  "First short line\n",
  "A much longer line of thinking text that has to wrap ",
  "across the terminal width and then continues here\n",
  "third line\n",
  "partial tail",
];

test("thinking block matches a full re-wrap across incremental deltas", () => {
  const block = new ThinkingBlock(darkTheme);
  feed(block, chunks);
  assert.deepEqual(block.render(40), expected(chunks.join(""), 40));
});

test("thinking block seals complete lines when a delta spans several", () => {
  const block = new ThinkingBlock(darkTheme);
  block.append("one\ntwo\nthree");
  assert.deepEqual(block.render(40), expected("one\ntwo\nthree", 40));
  block.append("\nfour\n");
  assert.deepEqual(block.render(40), expected("one\ntwo\nthree\nfour\n", 40));
});

test("thinking block re-wraps on width and theme changes", () => {
  const block = new ThinkingBlock(darkTheme);
  feed(block, chunks);
  assert.deepEqual(block.render(40), expected(chunks.join(""), 40));
  assert.deepEqual(block.render(80), expected(chunks.join(""), 80));

  const plain = {
    ...darkTheme,
    tokens: Object.fromEntries(
      Object.keys(darkTheme.tokens).map((key) => [key, (t: string) => t]),
    ),
  } as typeof darkTheme;
  block.setTheme(plain);
  const lines = block.render(80).join("\n");
  assert.ok(lines.includes("First short line"));
  assert.ok(!lines.includes("\x1b["));
});

test("thinking block bounds an unfinished single-line tail", () => {
  const block = new ThinkingBlock(darkTheme);
  block.append("word ".repeat(100_000));
  block.render(120);
  const perFrame = medianPerFrame(block, 20, 120, "word ");
  assert.ok(
    perFrame < PER_FRAME_BUDGET_MS,
    `per-frame cost grew to ${perFrame.toFixed(2)}ms`,
  );
  assert.ok(block.render(120).join("").includes("word"));
});

test("thinking block stays cheap as the sealed buffer grows", () => {
  const block = new ThinkingBlock(darkTheme);
  const line = "reasoning line with enough words to wrap across the pane\n";
  for (let i = 0; i < 4000; i++) block.append(line);
  block.render(120);

  const perFrame = medianPerFrame(block, 50, 120, "more thinking ");
  assert.ok(
    perFrame < PER_FRAME_BUDGET_MS,
    `per-frame cost grew to ${perFrame.toFixed(2)}ms`,
  );
});
