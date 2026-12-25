import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import {
  installMath,
  isMathFence,
  renderMath,
  renderMathBlock,
  renderMathInline,
} from "../../web/math.js";

function loadVendored(file, globalName) {
  const sandbox = {};
  vm.runInNewContext(
    readFileSync(new URL(`../../web/vendor/${file}`, import.meta.url), "utf8"),
    sandbox,
  );
  return sandbox[globalName];
}

const markdownit = loadVendored("markdown-it.min.js", "markdownit");
const katex = loadVendored("katex.min.js", "katex");

function renderer(html = true) {
  const md = markdownit({ html, linkify: true, breaks: true });
  installMath(md, katex);
  return md;
}

test("isMathFence recognizes math fence languages", () => {
  assert.equal(isMathFence("math"), true);
  assert.equal(isMathFence("LaTeX"), true);
  assert.equal(isMathFence("tex"), true);
  assert.equal(isMathFence("math title=x"), true);
  assert.equal(isMathFence("mermaid"), false);
  assert.equal(isMathFence(""), false);
  assert.equal(isMathFence(undefined), false);
});

test("renderMath handles missing katex, empty input, display mode, and errors", () => {
  assert.equal(renderMath(null, "x"), null);
  assert.equal(renderMath(katex, "   "), null);
  assert.match(renderMath(katex, "x^2", false), /class="katex"/);
  assert.match(renderMath(katex, "x^2", true), /class="katex-display"/);
  assert.match(renderMath(katex, "\\frac{1}{", true), /class="katex-error"/);
});

test("renderMath disables trust commands and escapes markup", () => {
  const link = renderMath(katex, "\\href{https://evil.test}{click}", false);
  assert.ok(!link.includes("<a "));
  assert.ok(!link.includes("href="));
  const markup = renderMath(katex, "\\text{<script>alert(1)</script>}", false);
  assert.ok(!markup.includes("<script>"));
});

test("inline dollar, paren, and display dollar math render", () => {
  const md = renderer();
  assert.match(md.render("$a^2 + b^2 = c^2$"), /class="katex"/);
  assert.match(md.render("value \\(x + 1\\)"), /class="katex"/);
  assert.match(md.render("$$\\sum_{i=1}^n i$$"), /class="katex-display"/);
  assert.match(md.render("\\[\\int_0^1 x dx\\]"), /class="katex-display"/);
  assert.ok(md.render("$a^2$").includes("math-block") === false);
});

test("multiline display math becomes a math block", () => {
  const md = renderer();
  const html = md.render("$$\n\\frac{a}{b}\n$$");
  assert.match(html, /class="math-block"/);
  assert.match(html, /class="katex-display"/);
  const bracket = md.render("\\[\na + b\n\\]");
  assert.match(bracket, /class="math-block"/);
  assert.match(bracket, /class="katex-display"/);
});

test("math skips currency, code spans, escapes, and unclosed delimiters", () => {
  const md = renderer();
  for (const text of [
    "It costs $5 and $10.",
    "Use `$x^2$` in code.",
    "Escaped \\$x\\$ stays text.",
    "Unclosed $x^2 stays text.",
    "$$ unclosed display",
  ]) {
    assert.ok(!md.render(text).includes("katex"), text);
  }
});

test("stream tail keeps math as escaped pending text", () => {
  const md = renderer();
  const env = { streamTail: true };
  const html = md.render("$\\frac{1}{2}$", env);
  assert.ok(!html.includes("katex"));
  assert.match(html, /math-pending/);
});

test("math works in html-disabled previews and escapes raw markup", () => {
  const md = renderer(false);
  const html = md.render("$\\text{<b>x</b>}$");
  assert.match(html, /class="katex"/);
  assert.ok(!html.includes("<b>x</b>"));
});

test("renderMathBlock and renderMathInline fall back when katex is absent", () => {
  assert.match(renderMathBlock(null, "x^2"), /class="math-block/);
  assert.match(renderMathBlock(null, "x^2"), /x\^2/);
  assert.match(renderMathInline(null, "x^2"), /math-pending/);
  assert.match(renderMathBlock(katex, "x^2"), /class="katex-display"/);
  assert.match(renderMathInline(katex, "x^2"), /class="katex"/);
});

test("installMath ignores a missing markdown instance", () => {
  assert.doesNotThrow(() => installMath(null, katex));
});
