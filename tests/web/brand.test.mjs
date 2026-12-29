import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const read = (path) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const exists = (path) => existsSync(new URL(`../../${path}`, import.meta.url));

const brandDir = "assets/brand";
const svgFiles = [
  "atom-lite-mark.svg",
  "atom-lite-mark-dark.svg",
  "atom-lite-mark-simple.svg",
  "atom-lite-mark-simple-dark.svg",
  "atom-lite-wordmark.svg",
  "atom-lite-wordmark-dark.svg",
  "atom-lite-wordmark-simple.svg",
  "atom-lite-wordmark-simple-dark.svg",
  "atom-lite-lockup.svg",
  "atom-lite-lockup-dark.svg",
  "atom-lite-avatar-ink.svg",
  "atom-lite-avatar-paper.svg",
  "atom-lite-banner.svg",
  "atom-lite-banner-dark.svg",
];

test("brand kit ships every SVG asset, license, docs, and preview", () => {
  for (const name of svgFiles) {
    assert.ok(exists(`${brandDir}/${name}`), `missing ${name}`);
    assert.match(
      read(`${brandDir}/${name}`),
      /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/,
    );
  }
  for (const file of [
    `${brandDir}/BRAND.md`,
    `${brandDir}/preview.html`,
    `${brandDir}/OFL.txt`,
    `${brandDir}/atom-lite-avatar-ink-1024.png`,
    `${brandDir}/atom-lite-avatar-paper-1024.png`,
    `${brandDir}/atom-lite-banner.png`,
    "web/fonts/JetBrainsMono-Regular.woff2",
    "web/fonts/JetBrainsMono-Medium.woff2",
    "web/fonts/OFL.txt",
  ]) {
    assert.ok(exists(file), `missing ${file}`);
  }
});

test("brand assets use the flat open-orbit mark with no gradients, glows, or emoji", () => {
  for (const name of svgFiles) {
    const svg = read(`${brandDir}/${name}`);
    assert.doesNotMatch(svg, /Gradient|filter=|drop-shadow|glow/i, name);
    assert.doesNotMatch(svg, /[\u{1F300}-\u{1FAFF}\u{2728}]/u, name);
  }
  const mark = read(`${brandDir}/atom-lite-mark.svg`);
  assert.match(mark, /viewBox="0 0 96 96"/);
  assert.match(mark, /cx="48" cy="48" r="32"/);
  assert.match(mark, /stroke-width="16"/);
  assert.match(mark, /stroke-dasharray="150\.796 50\.265"/);
  assert.match(mark, /transform="rotate\(-45 48 48\)"/);
  assert.match(mark, /x="36" y="36" width="24" height="24" fill="#B4471A"/);
});

test("legacy pink gradient logo is replaced everywhere", () => {
  for (const file of [
    "assets/atom-lite-icon.svg",
    "assets/atom-lite-logo.svg",
    "assets/atom-lite-logo-dark.svg",
  ]) {
    const svg = read(file);
    assert.doesNotMatch(svg, /Gradient|#FF7AA2|#FF5391|#302A49/i, file);
    assert.match(svg, /#B4471A|#F08A55|#0D0D0D|#ECECEC/, file);
  }
});

test("web UI carries the brand mark, wordmark casing, and bundled font", () => {
  const html = read("web/index.html");
  const css = read("web/styles.css");
  const themesJs = read("web/themes.js");
  const themesCss = read("web/themes.css");
  const favicon = read("web/favicon.svg");

  assert.match(html, /<symbol id="i-atom" viewBox="0 0 96 96">/);
  assert.match(html, /stroke-dasharray="150\.796 50\.265"/);
  assert.match(
    html,
    /fill="var\(--brand-core, var\(--brand, currentColor\)\)"/,
  );
  assert.match(
    html,
    /Atom<span class="brand-hyphen">-<\/span\s*><span class="brand-lite">lite<\/span>/,
  );
  assert.doesNotMatch(html, /<h1 class="brand-name">atom-lite<\/h1>/);
  assert.match(css, /--font-mono:\s*\n?\s*"JetBrains Mono"/);
  assert.match(css, /--font-brand: var\(--font-mono\)/);
  assert.match(css, /--brand: #f08a55;/);
  assert.match(css, /--brand: #b4471a;/);
  assert.match(themesCss, /--brand: var\(--link\);/);
  assert.match(themesJs, /dark: \["#212121", "#2f2f2f", "#f08a55"\]/);
  assert.match(themesJs, /light: \["#ffffff", "#f4f4f4", "#b4471a"\]/);
  assert.match(favicon, /fill="#171717"/);
  assert.match(favicon, /stroke="#ECECEC"/);
  assert.match(favicon, /fill="#F08A55"/);
});

test("the server serves bundled fonts with the woff2 type", () => {
  const server = read("src/web/server.ts");
  assert.match(server, /"\.woff2": "font\/woff2"/);
  assert.match(server, /\^\(vendor\|fonts\)\\\//);
});
