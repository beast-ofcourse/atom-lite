// Contract: mermaid fences render as terminal art, matching the live stream,
// so a resumed transcript shows the diagram instead of the raw source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMermaidBlocks } from "../../dist/cli/mermaid.js";

test("mermaid fences become rendered art", () => {
  const source = "before\n```mermaid\nflowchart LR\n  A --> B\n```\nafter";
  const rendered = renderMermaidBlocks(source);
  assert.doesNotMatch(rendered, /```mermaid/);
  assert.match(rendered, /before/);
  assert.match(rendered, /after/);
  assert.match(rendered, /A/);
  assert.match(rendered, /B/);
});

test("text without mermaid fences is untouched", () => {
  const source = "plain text\n```ts\nconst a = 1;\n```";
  assert.equal(renderMermaidBlocks(source), source);
});
