import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PREVIEW_MAX_CHARS,
  buildPreviewDocument,
  canonicalInlineTag,
  classifyFenceLanguage,
  classifyFragment,
  clampPreviewHeight,
  isPreviewMessage,
  parseXml,
  sanitizeThemeTokens,
} from "../../web/inline-preview.js";

test("fence languages classify case-insensitively", () => {
  assert.equal(classifyFenceLanguage("html"), "html");
  assert.equal(classifyFenceLanguage("HTML"), "html");
  assert.equal(classifyFenceLanguage("htm"), "html");
  assert.equal(classifyFenceLanguage("xhtml"), "html");
  assert.equal(classifyFenceLanguage("xml"), "xml");
  assert.equal(classifyFenceLanguage("svg"), "svg");
  assert.equal(classifyFenceLanguage("xml title=x"), "xml");
  assert.equal(classifyFenceLanguage("python"), null);
  assert.equal(classifyFenceLanguage(""), null);
  assert.equal(classifyFenceLanguage(undefined), null);
});

test("inline allowlist keeps the tag and strips every attribute", () => {
  assert.equal(canonicalInlineTag("<b>"), "<b>");
  assert.equal(canonicalInlineTag("</kbd>"), "</kbd>");
  assert.equal(canonicalInlineTag("<br/>"), "<br>");
  assert.equal(canonicalInlineTag("<details open>"), "<details>");
  assert.equal(
    canonicalInlineTag('<span class="x" onclick="alert(1)">'),
    "<span>",
  );
});

test("inline allowlist rejects everything else", () => {
  assert.equal(canonicalInlineTag("<script>"), null);
  assert.equal(canonicalInlineTag("<div>"), null);
  assert.equal(canonicalInlineTag('<a href="javascript:alert(1)">'), null);
  assert.equal(canonicalInlineTag("<img src=x onerror=alert(1)>"), null);
  assert.equal(canonicalInlineTag("plain text"), null);
  assert.equal(canonicalInlineTag("<b><i>"), null);
  assert.equal(canonicalInlineTag(""), null);
  assert.equal(canonicalInlineTag(undefined), null);
});

test("parseXml builds nested elements with attributes and entities", () => {
  const parsed = parseXml(
    `<note id="1" lang='en'><to>A &amp; B</to><empty/></note>`,
  );
  assert.equal(parsed.ok, true);
  const root = parsed.nodes.find((node) => node.kind === "element");
  assert.equal(root.name, "note");
  assert.deepEqual(root.attrs, [
    ["id", "1"],
    ["lang", "en"],
  ]);
  assert.equal(root.children[0].name, "to");
  assert.equal(root.children[0].children[0].text, "A & B");
  assert.deepEqual(root.children[1].children, []);
});

test("parseXml keeps CDATA, comments, and processing instructions", () => {
  const parsed = parseXml(
    `<?xml version="1.0"?><root><!-- hi --><![CDATA[<raw>]]><?pi data?></root>`,
  );
  assert.equal(parsed.ok, true);
  const root = parsed.nodes.find((node) => node.kind === "element");
  assert.deepEqual(
    root.children.map((child) => child.kind),
    ["comment", "cdata", "pi"],
  );
  assert.equal(root.children[1].text, "<raw>");
});

test("parseXml rejects malformed documents", () => {
  for (const source of [
    "<root><open></root>",
    "<root>",
    "text<root/>",
    "<a/><b/>",
    '<root a="1" a="2"/>',
    "<root>&nope;</root>",
    "<!DOCTYPE root><root/>",
    "</root>",
    "<root>&#x110000;</root>",
  ]) {
    const parsed = parseXml(source);
    assert.equal(parsed.ok, false, source);
    assert.equal(typeof parsed.error, "string");
  }
});

test("parseXml refuses oversized input", () => {
  const parsed = parseXml(`<root>${"x".repeat(PREVIEW_MAX_CHARS)}</root>`);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /too large/);
});

test("fragments classify as html, xml, or svg", () => {
  assert.equal(classifyFragment('<div class="card">hi</div>'), "html");
  assert.equal(classifyFragment("<div><b>unclosed"), "html");
  assert.equal(classifyFragment('<note id="1"><body>hi</body></note>'), "xml");
  assert.equal(classifyFragment('<svg viewBox="0 0 1 1"></svg>'), "svg");
  assert.equal(
    classifyFragment('<?xml version="1.0"?>\n<svg><circle/></svg>'),
    "svg",
  );
  assert.equal(classifyFragment(""), "html");
});

test("preview heights clamp to the supported range", () => {
  assert.equal(clampPreviewHeight(50), 120);
  assert.equal(clampPreviewHeight(300.6), 301);
  assert.equal(clampPreviewHeight(5000), 720);
  assert.equal(clampPreviewHeight(Number.NaN), null);
  assert.equal(clampPreviewHeight(Number.POSITIVE_INFINITY), null);
  assert.equal(clampPreviewHeight("abc"), null);
});

test("preview messages need the marker, a known type, and a finite height", () => {
  assert.equal(
    isPreviewMessage({
      source: "atom-inline-preview",
      type: "height",
      height: 300,
    }),
    true,
  );
  assert.equal(
    isPreviewMessage({ source: "atom-inline-preview", type: "error" }),
    true,
  );
  assert.equal(
    isPreviewMessage({ source: "other", type: "height", height: 300 }),
    false,
  );
  assert.equal(
    isPreviewMessage({
      source: "atom-inline-preview",
      type: "height",
      height: "x",
    }),
    false,
  );
  assert.equal(isPreviewMessage(null), false);
  assert.equal(isPreviewMessage("height"), false);
});

test("theme tokens are allowlisted and stripped of markup", () => {
  assert.deepEqual(sanitizeThemeTokens(null), {});
  assert.deepEqual(
    sanitizeThemeTokens({ "--bg": "#fff", "--evil": "x", "--text": 3 }),
    { "--bg": "#fff" },
  );
  const doc = buildPreviewDocument("<p>hi</p>", {
    "--bg": "red</style><script>alert(1)</script>",
  });
  assert.ok(!doc.includes("<script>alert(1)</script>"));
});

test("preview documents put the CSP meta first and install the shell", () => {
  const doc = buildPreviewDocument('<div class="card">hi</div>', {
    "--bg": "#111",
    "--text": "#eee",
  });
  assert.ok(doc.startsWith('<meta http-equiv="Content-Security-Policy"'));
  assert.ok(
    doc.indexOf("Content-Security-Policy") < doc.indexOf('<div class="card">'),
  );
  assert.ok(doc.includes("--bg:#111"));
  assert.ok(doc.includes("atom-inline-preview"));
  assert.ok(doc.includes("ResizeObserver"));
  assert.ok(doc.includes('<div class="card">hi</div>'));
});

test("full documents get the CSP in head and the shell before </body>", () => {
  const doc = buildPreviewDocument(
    "<!doctype html><html><head><title>t</title></head><body><p>hi</p></body></html>",
    {},
  );
  assert.ok(doc.indexOf("Content-Security-Policy") < doc.indexOf("<title>"));
  assert.ok(doc.indexOf("atom-inline-preview") < doc.indexOf("</body>"));
  assert.ok(doc.includes("<p>hi</p>"));
});
