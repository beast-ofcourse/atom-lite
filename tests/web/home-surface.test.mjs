import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) =>
  readFileSync(new URL(`../../web/${path}`, import.meta.url), "utf8");

const indexHtml = read("index.html");
const appJs = read("app.js");
const stylesCss = read("styles.css");
const themesCss = read("themes.css");
const workbenchCss = read("workbench.css");

test("home state shows the kernel mark and mode hint instead of a generic headline", () => {
  assert.doesNotMatch(
    indexHtml,
    /What can I help with|Ask anything|Local agent, ready in/,
  );
  assert.doesNotMatch(appJs, /homeTitleEl|home-workspace/);
  assert.match(indexHtml, /id="home-kernel"/);
  assert.match(indexHtml, /id="kernel-mark"/);
  assert.match(indexHtml, /id="kernel-electron"/);
  assert.match(indexHtml, /id="kernel-mode"/);
  assert.match(indexHtml, /placeholder="Describe a coding task"/);
});

test("typing atom or pressing the kernel mark reveals the hidden kernel secret", () => {
  assert.match(indexHtml, /id="kernel-secret"[\s\S]*?hidden/);
  assert.match(
    indexHtml,
    /critical mass · small core · strong primitives · 12 tools ·\s+1 loop/,
  );
  assert.match(appJs, /function setKernelSecret\(open\)/);
  assert.match(appJs, /kernelMarkEl\.addEventListener\("click"/);
  assert.match(appJs, /inputEl\.value\.trim\(\)\.toLowerCase\(\) === "atom"/);
  assert.match(appJs, /syncKernelSecretFromInput\(\)/);
  assert.match(
    appJs,
    /kernelModeEl\.textContent =[\s\S]*?writes and edits blocked, shell asks first[\s\S]*?writes, edits, and shell run without asking/,
  );
});

test("the kernel electron follows the pointer around the orbit", () => {
  assert.match(appJs, /const KERNEL_ORBIT_RADIUS = 56 \* \(32 \/ 96\)/);
  assert.match(appJs, /Math\.atan2\(dy, dx\)/);
  assert.match(appJs, /prefers-reduced-motion: reduce/);
  assert.match(
    appJs,
    /mainEl\.addEventListener\("pointermove", placeKernelElectron\)/,
  );
});

test("document ids are unique", () => {
  const ids = [...indexHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.match(indexHtml, /aria-labelledby="settings-mode-label"/);
});

test("web surfaces use opaque neutral grounds without glass decoration", () => {
  const css = stylesCss + themesCss + workbenchCss;
  assert.doesNotMatch(css, /--glass-|--aurora-|--separation-|backdrop-filter/);
  assert.match(
    stylesCss,
    /\.composer \{[^}]*border-radius: var\(--radius-composer\)/,
  );
});

test("interface copy has no emoji status marks and mode labels use one formatter", () => {
  assert.doesNotMatch(appJs, /💭|✓ /);
  assert.match(
    appJs,
    /const modeText = \(mode\) => \(mode === "plan" \? "Plan" : "YOLO"\)/,
  );
  assert.match(appJs, /modeLabel\.textContent = modeText\(currentMode\)/);
  assert.match(appJs, /buildChoiceMenu\(modeMenu, MODES, modeText, setMode\)/);
});

test("motion avoids animated layout properties", () => {
  const css = [stylesCss, workbenchCss, read("files.css")].join("\n");
  assert.doesNotMatch(
    css,
    /transition:\s*[^;]*\b(width|flex-basis|min-width)\b/,
  );
});

test("light and dark switches wash in from the bottom-left corner", () => {
  assert.match(appJs, /document\.startViewTransition\(commit\)/);
  assert.match(appJs, /const x = 0;/);
  assert.match(appJs, /const y = window\.innerHeight;/);
  assert.match(appJs, /circle\(0px at \$\{x\}px \$\{y\}px\)/);
  assert.match(appJs, /pseudoElement: "::view-transition-new\(root\)"/);
  assert.match(appJs, /!reduceMotion\.matches/);
  assert.match(appJs, /applyTheme\(button\.dataset\.themeMode, true, true\)/);
  assert.match(
    stylesCss,
    /::view-transition-old\(root\),\s*::view-transition-new\(root\)/,
  );
});
